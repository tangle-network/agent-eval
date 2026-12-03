import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import {
  asha,
  type JudgeConfig,
  openSearchLedger,
  type ProposeContext,
  runOptimization,
  type Scenario,
  type SearchLedgerEvent,
  verifySearchClaim,
} from '../../src/campaign'
import { openFinalEvidenceLedger } from '../../src/experiment'
import { hashCanonical } from '../../src/ledger-core/canonical'

interface TestScenario extends Scenario {
  id: string
  kind: 'search-options'
  index: number
}
interface TestArtifact {
  text: string
}

const scenarios = (prefix: string, count: number, offset: number): TestScenario[] =>
  Array.from({ length: count }, (_, position) => ({
    id: `${prefix}-${String(position).padStart(2, '0')}`,
    kind: 'search-options',
    index: offset + position,
  }))
const train = scenarios('train', 3, 0)
const selection = scenarios('selection', 8, 3)
const test = scenarios('test', 24, 11)

const LIFT: Record<string, number> = { BASE: 0, WINNER: 0.5, LOSER: -0.2 }

/** A fixed lift per surface, with a per-scenario and a per-cell spread so paired deltas vary. */
const judge: JudgeConfig<TestArtifact, TestScenario> = {
  name: 'score',
  dimensions: [{ key: 'quality', description: 'quality' }],
  score: ({ artifact, scenario }) => {
    const value =
      0.3 +
      LIFT[artifact.text]! +
      (((scenario.index * 37) % 11) - 5) / 100 +
      ((((scenario.index + 1) * (artifact.text.length + 5) * 2) % 13) - 6) / 200
    return { composite: value, dimensions: { quality: value }, notes: '' }
  },
}

const source = (name: string) => ({ uri: `fixture:${name}`, revision: hashCanonical(name) })

let runDir: string
beforeEach(() => {
  runDir = mkdtempSync(join(tmpdir(), 'optimization-search-options-'))
})
afterEach(() => {
  rmSync(runDir, { recursive: true, force: true })
})

const ledgerEvents = (path: string): SearchLedgerEvent[] =>
  readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => (JSON.parse(line) as { event: SearchLedgerEvent }).event)

it('opens the search it always opened when no search option is set', async () => {
  const result = await runOptimization<TestScenario, TestArtifact>({
    scenarios: train,
    baselineSurface: 'BASE',
    dispatchWithSurface: async (surface) => ({ text: String(surface) }),
    judges: [judge],
    proposer: { kind: 'defaults-probe', propose: async () => ['WINNER'] },
    populationSize: 1,
    maxGenerations: 1,
    expectUsage: 'off',
    runDir,
  })
  expect(result.winnerSurface).toBe('WINNER')
  expect(result.searchClaim).toBeUndefined()
  expect(result.searchClaimVerification).toBeUndefined()

  const events = ledgerEvents(join(runDir, 'search', 'ledger.jsonl'))
  const header = events[0]!
  if (header.kind !== 'search-opened') throw new Error('the ledger does not start with its header')
  expect(header.process.name).toBe('runOptimization')
  expect(header.process.executionRef.uri).toBe('npm:@tangle-network/agent-eval#runSearch')
  expect(header.artifacts).toEqual([])
  expect(header.policy.allocation).toBe('uniform')
  expect(header.splits.train.tasks.map((task) => task.taskId)).toEqual(train.map(({ id }) => id))
  expect(header.splits.selection.tasks).toEqual([])
  expect(header.splits.test.tasks).toEqual([])
  expect(header.splits.heldOutUnits).toBe(true)
  expect(header.budget).toEqual({
    maxUsd: null,
    maxCells: null,
    maxNodes: 2,
    deadline: null,
    maxConcurrency: null,
    reservedClaimUsd: 0,
  })
  // Every node ran every scenario: the uniform plan.
  const allocated = events.flatMap((event) => (event.kind === 'cell-allocated' ? [event] : []))
  expect(allocated).toHaveLength(2 * train.length)
  expect(allocated.every((cell) => cell.split === 'train')).toBe(true)
})

it('runs a selection split, asha and a sealed claim when the options turn them on', async () => {
  const seen: string[][] = []
  const finalEvidence = {
    ledger: openFinalEvidenceLedger({ path: join(runDir, 'final-evidence.jsonl') }),
    requestId: 'search-options',
    evaluatorDigest: source('judge').revision,
  }
  const fullPath = (dir: string) => ({
    scenarios: train,
    baselineSurface: 'BASE',
    dispatchWithSurface: async (surface: unknown) => ({ text: String(surface) }),
    judges: [judge],
    proposer: {
      kind: 'full-path-probe',
      async propose(ctx: ProposeContext) {
        seen.push((ctx.baselineOutcome?.scenarios ?? []).map((entry) => entry.scenarioId))
        return ['WINNER', 'LOSER']
      },
    },
    populationSize: 2,
    maxGenerations: 1,
    expectUsage: 'off' as const,
    runDir: dir,
    costCeiling: 5,
    searchLedger: {
      ledger: openSearchLedger({
        path: join(dir, 'search', 'ledger.jsonl'),
        searchId: 'search-options',
      }),
      identity: {
        agent: source('agent'),
        proposer: { kind: 'deterministic' as const, source: source('proposer') },
        search: source('search-kernel'),
        model: { provider: 'fixture', alias: 'no-model', unknown: 'deterministic scoring' },
        judge: source('judge'),
        claim: {
          use: 'comparison' as const,
          population: { id: 'search-options', description: 'synthetic scenarios' },
          samplingFrame: 'every synthetic scenario',
          independentUnit: 'id',
          generalization: 'new-units' as const,
          minimumEffect: 0.2,
        },
      },
    },
    search: {
      allocation: asha({ units: 4, eta: 2 }),
      selectionScenarios: selection,
      testScenarios: test,
      reservedClaimUsd: 1,
      finalEvidence,
    },
  })

  // A sealed comparison reserves its test scenarios in the operator's shared
  // record; without that record the search is refused before it opens.
  mkdirSync(join(runDir, 'unprotected'))
  const unprotected = fullPath(join(runDir, 'unprotected'))
  await expect(
    runOptimization<TestScenario, TestArtifact>({
      ...unprotected,
      search: { ...unprotected.search, finalEvidence: undefined },
    }),
  ).rejects.toThrow('needs the shared final evidence policy')

  const ledgerPath = join(runDir, 'search', 'ledger.jsonl')
  const result = await runOptimization<TestScenario, TestArtifact>(fullPath(runDir))

  expect(result.winnerSurface).toBe('WINNER')
  expect(result.searchClaim?.decision).toBe('ship')
  expect(result.searchClaimVerification).toEqual({ status: 'verified' })

  // The proposer read train cells only: the two feedback scenarios the
  // allocator gave the baseline, never a selection or test scenario.
  expect(seen).toHaveLength(1)
  expect(seen[0]).toHaveLength(2)
  expect(seen[0]!.every((id) => id.startsWith('train-'))).toBe(true)
  expect(result.baselineCampaign.cells.every((cell) => cell.scenarioId.startsWith('train-'))).toBe(
    true,
  )

  const events = ledgerEvents(ledgerPath)
  const header = events[0]!
  if (header.kind !== 'search-opened') throw new Error('the ledger does not start with its header')
  expect(header.policy.allocation).toBe('asha(units=4,eta=2,train=2,reps=1)')
  expect(header.splits.selection.tasks.map((task) => task.taskId)).toEqual(
    selection.map(({ id }) => id),
  )
  expect(header.splits.test.tasks.map((task) => task.taskId)).toEqual(test.map(({ id }) => id))
  expect(header.splits.heldOutUnits).toBe(true)
  expect(header.budget.maxUsd).toBe(5)
  expect(header.budget.reservedClaimUsd).toBe(1)

  // The claim is made again from the ledger alone, and the test split was
  // run only by the baseline and the one finalist.
  const state = await openSearchLedger({ path: ledgerPath, searchId: 'search-options' }).state()
  expect(verifySearchClaim(state)).toEqual({ status: 'verified' })
  const claim = state.closed!.claim!
  expect(claim.finalists.map((entry) => entry.nodeId)).toEqual([claim.selected])
  const testCells = state.cells().filter((cell) => cell.split === 'test')
  expect(testCells).toHaveLength(2 * test.length)
  expect(new Set(testCells.map((cell) => cell.nodeId))).toEqual(
    new Set([state.rootNodeId, claim.selected]),
  )
  const shared = await finalEvidence.ledger.read()
  if (!shared.succeeded) throw new Error(shared.error.message)
  expect(shared.value.map((record) => record.reservation.unitIds)).toEqual([
    test.map(({ id }) => id),
  ])
  expect(shared.value[0]!.exposure?.measurement.candidateDigests).toHaveLength(2)
  // asha screened both candidates on 4 selection scenarios and measured only
  // the better one on all 8.
  const selectionUnits = state
    .nodes()
    .slice(1)
    .map((node) => state.unitScores(node.nodeId, 'selection').length)
    .sort((left, right) => left - right)
  expect(selectionUnits).toEqual([4, 8])
})

it('refuses an allocator whose repeats differ from the run and a scenario listed in two splits', async () => {
  const base = {
    scenarios: train,
    baselineSurface: 'BASE',
    dispatchWithSurface: async (surface: unknown) => ({ text: String(surface) }),
    judges: [judge],
    proposer: { kind: 'refusal-probe', propose: async () => [] },
    populationSize: 1,
    maxGenerations: 1,
    expectUsage: 'off' as const,
    runDir,
  }
  await expect(
    runOptimization<TestScenario, TestArtifact>({
      ...base,
      search: { allocation: asha({ reps: 2 }) },
    }),
  ).rejects.toThrow("the run's reps is 1")
  await expect(
    runOptimization<TestScenario, TestArtifact>({
      ...base,
      search: { selectionScenarios: [train[0]!] },
    }),
  ).rejects.toThrow('appears twice')
})
