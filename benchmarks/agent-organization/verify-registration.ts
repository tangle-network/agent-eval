import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { verifySealedExperiment } from '../../src/experiment/define'

interface SoloPilot {
  producingTurnUsd: number
  wholeRun?: {
    totalUsd: number
    completeNativeAgents: number
    expectedAgents: number
    nativeInputTokens: number
    nativeOutputTokens: number
    terminalInputTokens: number
    terminalOutputTokens: number
    nativeResponses: number
    requestNanodollars: number[]
    independentTotalUsd: number
  }
}

function completeSoloCost(cell: SoloPilot): number | null {
  const receipt = cell.wholeRun
  if (!receipt || receipt.expectedAgents !== 1 || receipt.completeNativeAgents !== receipt.expectedAgents) return null
  assert.equal(receipt.nativeInputTokens, receipt.terminalInputTokens)
  assert.equal(receipt.nativeOutputTokens, receipt.terminalOutputTokens)
  assert.ok(receipt.nativeResponses > 0)
  assert.equal(receipt.requestNanodollars.length, receipt.nativeResponses)
  assert.ok(receipt.requestNanodollars.every(cost => Number.isSafeInteger(cost) && cost >= 0))
  const totalUsd = receipt.requestNanodollars.reduce((sum, value) => sum + value, 0) / 1e9
  assert.equal(receipt.totalUsd, totalUsd)
  assert.equal(receipt.independentTotalUsd, totalUsd)
  assert.ok(totalUsd >= cell.producingTurnUsd)
  return totalUsd
}

async function verify() {
  const dir = new URL('./', import.meta.url)
  const read = (file: string) => readFileSync(new URL(file, dir))
  const aaDir = 'real-work-development-aa/'
  const aa = JSON.parse(read(aaDir + 'protocol.json').toString())
  const aaHistory = read(aaDir + 'protocol-amendments.jsonl').toString().trim().split('\n').map(line => JSON.parse(line))
  assert.equal(await verifySealedExperiment(aa), true)
  assert.deepEqual(aaHistory.map(change => change.digest), [
    aa.initialDigest, ...aa.amendments.map((change: {digest: string}) => change.digest),
  ])
  assert.deepEqual(aaHistory.map(change => change.previousDigest), [null, ...aaHistory.slice(0, -1).map(change => change.digest)])
  assert.equal(aaHistory.at(-1).digest, aa.digest)
  assert.deepEqual(aaHistory.at(-1).spec, aa.spec)
  const policy = JSON.parse(read(aaDir + 'budget-policy.json').toString())
  assert.equal(policy.requestBoundSource, 'seat-meter')
  assert.deepEqual(policy.configuredSends, { lone: 1, peers: 'member-count-including-convener' })
  assert.equal(policy.unconfirmedSendCost, 'one-reference-bound-per-unconfirmed-send')
  assert.equal(policy.reserveRetriesContinuationsChildren, false)
  assert.equal(aa.spec.arms.length, 3)
  for (const { pins } of aa.spec.arms) {
    assert.equal(pins.cellCapUsd, policy.cellCapUsd)
    assert.equal(pins.campaignCapUsd, policy.campaignCapUsd)
    for (const [file, expected] of Object.entries({
      'protocol.md': pins.protocolSha256, 'budget-policy.json': pins.budgetPolicySha256,
      'preregistration.json': pins.frameSha256,
    })) {
      assert.equal(createHash('sha256').update(read(aaDir + file)).digest('hex'), expected, aaDir + file)
    }
  }
  const coding = JSON.parse(read('real-work-calibration/protocol.json').toString())
  assert.equal(await verifySealedExperiment(coding), true)
  const codingPins = coding.spec.arms[0].pins
  assert.equal(createHash('sha256').update(read('real-work-calibration/protocol.md')).digest('hex'), codingPins.protocolSha256)
  assert.equal(codingPins.solverCells, 1)
  const replacementDir = 'real-work-calibration/transport-amendment/'
  const replacement = JSON.parse(read(replacementDir + 'protocol.json').toString())
  const changes = read(replacementDir + 'protocol-amendments.jsonl').toString().trim().split('\n').map(line => JSON.parse(line))
  assert.equal(await verifySealedExperiment(replacement), true)
  assert.equal(replacement.initialDigest, coding.digest)
  assert.deepEqual(changes.map(change => [change.previousDigest, change.digest]), [
    [null, coding.digest], [coding.digest, replacement.digest],
  ])
  const replacementPins = replacement.spec.arms[0].pins
  assert.equal(createHash('sha256').update(read(replacementDir + 'protocol.md')).digest('hex'), replacementPins.protocolSha256)
  for (const pin of ['trainingDrawSha256', 'privateScorerSha256', 'driverSha256', 'usageReaderSha256',
    'solverProtocolSha256', 'solverModel', 'seat', 'solverCells', 'routerCardSha256']) {
    assert.equal(replacementPins[pin], codingPins[pin], pin)
  }
  const math = JSON.parse(read('math-calibration.json').toString())
  const solos: SoloPilot[] = math.solo
  assert.equal(solos.length, 2)
  const [firstTotal, secondTotal] = solos.map(completeSoloCost)
  const largerSolo = firstTotal == null || secondTotal == null ? null : Math.max(firstTotal, secondTotal)
  const median = largerSolo !== null && math.peers.observedTotalUsdLowerBound >= largerSolo ? largerSolo : null
  assert.equal(math.identifiedMedianUsd, median, 'The calibration median requires complete solo totals and a sufficient peer lower bound.')
  const cutoff = median === null ? null : Math.ceil(4 * median) / 4
  assert.equal(math.identifiedRoundedCutoffUsd, cutoff)
  if (cutoff !== null) {
    assert.deepEqual(math.qualifiedAtIdentifiedCutoff.solo, solos.map(cell => cell.producingTurnUsd <= cutoff))
    assert.ok(math.peers.firstCorrectProducingTurnUsdLowerBound > cutoff)
    assert.equal(math.qualifiedAtIdentifiedCutoff.peers, false)
  }
  const initial = JSON.parse(read('initial/protocol.json').toString())
  const current = JSON.parse(read('protocol.json').toString())
  const journal = read('protocol-amendments.jsonl').toString().trim().split('\n').map(line => JSON.parse(line))
  const previous = ['amendments/01/', 'amendments/02/'].map(prefix => ({
    prefix, protocol: JSON.parse(read(prefix + 'protocol.json').toString()),
  }))
  const revisions = [initial, ...previous.map(x => x.protocol), current]
  assert.equal(journal.length, revisions.length)
  for (const [index, revision] of revisions.entries()) {
    assert.equal(await verifySealedExperiment(revision), true)
    assert.equal(journal[index].digest, revision.digest)
    if (index > 0) assert.equal(journal[index].previousDigest, revisions[index - 1].digest)
  }
  for (const { prefix, protocol } of previous) {
    const pins = protocol.spec.arms[0].pins
    assert.equal(createHash('sha256').update(read(prefix + 'protocol.md')).digest('hex'), pins.protocolSha256)
    assert.equal(createHash('sha256').update(read('amendments/02/assignments.jsonl')).digest('hex'), pins.assignmentsSha256)
  }
  assert.equal(current.initialDigest, initial.digest)
  for (const [prefix, protocol] of [['initial/', initial], ['', current]] as const) {
    assert.equal(await verifySealedExperiment(protocol), true)
    const pins = protocol.spec.arms[0].pins
    for (const [file, digest] of Object.entries({
      'protocol.md': pins.protocolSha256, 'assignments.jsonl': pins.assignmentsSha256, 'roster.json': pins.rosterSha256,
    })) {
      assert.equal(createHash('sha256').update(read(prefix + file)).digest('hex'), digest, prefix + file)
    }
  }
  assert.equal(createHash('sha256').update(read('objective.py')).digest('hex'), current.spec.arms[0].pins.objectiveGraderSha256)
  const originalReplay = execFileSync('python3', ['prepare-assignments.py'], { cwd: fileURLToPath(new URL('initial/', dir)) })
  assert.deepEqual(originalReplay, read('initial/assignments.jsonl'))
  const schedule = read('assignments.jsonl').toString().trim().split('\n').map(line => JSON.parse(line))
  const roster = JSON.parse(read('roster.json').toString())
  const noise = schedule.filter(row => row.phase === 'noise')
  assert.equal(noise.length, 2)
  assert.equal(noise[0].case, noise[1].case)
  assert.notEqual(noise[0].seed, noise[1].seed)
  assert.ok(noise.every(row => row.arm === 'solo'))
  const calibration = schedule.filter(row => row.phase === 'cost-calibration')
  assert.equal(calibration.length, 1)
  assert.deepEqual(calibration[0], { ...noise[0], arm: 'peers-4', order: 2, phase: 'cost-calibration' })
  assert.equal(schedule.indexOf(calibration[0]), 2)
  assert.equal(schedule.length, noise.length + calibration.length + roster.length * 3 * 2)
  assert.equal(current.spec.arms[0].pins.commonCapUsd, null)
  assert.ok(current.spec.arms.every((arm: { pins: { capUnit: string } }) => arm.pins.capUnit === 'estimated list USD for configured model'))
  for (const problem of roster) {
    for (const repeat of [1, 2, 3]) {
      const pair = schedule.filter(row => row.phase === 'paired' && row.case === problem.case && row.repeat === repeat)
      assert.deepEqual(pair.map(row => row.arm).sort(), ['peers-4', 'solo'])
      assert.deepEqual(pair.map(row => row.order), [1, 2])
      assert.equal(pair[0].seed, pair[1].seed)
    }
  }
  console.log('Verified the registration history, two solo and one team cost pilots, and the paired roster', current.digest)
}
verify().catch(error => {
  console.error(error)
  process.exitCode = 1
})
