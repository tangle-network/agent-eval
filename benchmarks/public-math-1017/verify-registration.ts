import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { verifySealedExperiment } from '../../src/experiment/define'

const read = (file: string) => readFileSync(new URL(file, import.meta.url))
const sha = (file: string) => createHash('sha256').update(read(file)).digest('hex')

async function verify() {
  const protocol = JSON.parse(read('protocol.json').toString())
  assert.ok(await verifySealedExperiment(protocol))
  assert.equal(protocol.initialDigest, protocol.digest)
  assert.deepEqual(protocol.amendments, [])
  const pins = protocol.spec.arms[0].pins
  assert.equal(sha('roster.json'), pins.rosterSha256)
  assert.equal(sha('assignments.json'), pins.assignmentsSha256)
  assert.equal(sha('model-card.json'), pins.modelCardSha256)
  assert.equal(sha('../agent-organization/objective.py'), pins.checkerSha256)
  const card = JSON.parse(read('model-card.json').toString())
  assert.equal(card.canonical_id, pins.canonicalId)
  assert.equal('opencode/opencode/' + card.id, pins.endpoint)
  assert.equal(card.cost.text.input.price, 0)
  assert.equal(card.cost.text.output.price, 0)

  const roster = JSON.parse(read('roster.json').toString()) as {
    caseId: string
    questionSha256: string
    historical: { color: string }
  }[]
  const assignments = JSON.parse(read('assignments.json').toString()) as {
    caseId: string
    questionSha256: string
    repeat: number
    seed: number
  }[]
  assert.equal(roster.length, 22)
  assert.deepEqual(protocol.spec.sealedSubsets.historicalReds, roster.map(row => row.caseId))
  assert.equal(new Set(roster.map(row => row.caseId)).size, roster.length)
  assert.equal(new Set(roster.map(row => row.questionSha256)).size, roster.length)
  assert.equal(assignments.length, 66)
  assert.equal(new Set(assignments.map(row => row.seed)).size, assignments.length)
  for (const row of roster) {
    assert.equal(row.historical.color, 'red')
    const slots = assignments.filter(slot => slot.caseId === row.caseId)
    assert.deepEqual(slots.map(slot => slot.repeat).sort(), [1, 2, 3])
    assert.ok(slots.every(slot => slot.questionSha256 === row.questionSha256))
    assert.ok(slots.every(slot => Number.isInteger(slot.seed) && slot.seed >= 0 && slot.seed < 2 ** 31))
  }
  console.log('Verified registration', protocol.digest, 'for', assignments.length, 'assignments')
}

void verify()
