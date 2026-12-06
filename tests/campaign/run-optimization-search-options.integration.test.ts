import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'
import {
  asha,
  campaignSplitDigest,
  createRunCostLedger,
  crowdedFrontierParent,
  developmentClaim,
  emitLoopProvenance,
  fsCampaignStorage,
  type Gate,
  inMemoryCampaignStorage,
  type JudgeConfig,
  openSearchLedger,
  type ProposeContext,
  runImprovementLoop,
  runOptimization,
  type Scenario,
  SEARCH_KERNEL_SOURCE,
  type SearchLedgerEvent,
  type SearchTask,
  searchTaskSetDigest,
  verifySearchClaim,
} from '../../src/campaign'
import { loopProvenanceArgsFromResult } from '../../src/campaign/provenance'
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

/** runOptimization with no search option: one proposal of one candidate. */
const defaults = {
  scenarios: train,
  baselineSurface: 'BASE',
  dispatchWithSurface: async (surface: unknown) => ({ text: String(surface) }),
  judges: [judge],
  proposer: { kind: 'defaults-probe', propose: async () => ['WINNER'] },
  populationSize: 1,
  maxGenerations: 1,
  expectUsage: 'off' as const,
}

/** The identity a search with a sealed claim records: the judge is pinned. */
const sealedIdentity = {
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
}

it('opens the search it always opened when no search option is set', async () => {
  const evidenceJudge: typeof judge = {
    ...judge,
    async score(input) {
      const score = await judge.score(input)
      const bytes = Buffer.from(
        JSON.stringify({
          task: input.scenario.id,
          surface: input.artifact.text,
          quality: score.composite,
        }),
      )
      const sha256 = `sha256:${createHash('sha256').update(bytes).digest('hex')}` as const
      const file = join(runDir, `${sha256.slice(7)}.json`)
      writeFileSync(file, bytes)
      return {
        ...score,
        artifacts: [
          {
            role: 'judge-receipt',
            uri: pathToFileURL(file).href,
            sha256,
            byteLength: bytes.length,
          },
        ],
      }
    },
  }
  const result = await runOptimization<TestScenario, TestArtifact>({
    ...defaults,
    runDir,
    judges: [evidenceJudge],
  })
  expect(result.winnerSurface).toBe('WINNER')
  expect(result.searchClaim).toBeUndefined()
  expect(result.searchClaimVerification).toBeUndefined()
  expect(result.heldOutCells).toBeUndefined()
  expect(result.generations[0]!.record.promotedOn).toBeUndefined()

  const events = ledgerEvents(join(runDir, 'search', 'ledger.jsonl'))
  const header = events[0]!
  if (header.kind !== 'search-opened') throw new Error('the ledger does not start with its header')
  // The whole header, field by field: every value is what the run's options
  // and defaults give, and only the clock is left out. Its one artifact is the
  // plan the loop states before its first cell, which a resume keeps and never
  // compares.
  const trainTasks: SearchTask[] = train.map((scenario) => ({
    taskId: scenario.id,
    unitId: scenario.id,
    source: { uri: `scenario://${scenario.id}`, revision: hashCanonical(scenario) },
  }))
  const splitDigest = campaignSplitDigest(train, 1)
  const { occurredAt: _occurredAt, ...opened } = header
  expect(opened).toEqual({
    kind: 'search-opened',
    eventId: 'search-opened',
    artifacts: [expect.objectContaining({ role: 'search-plan' })],
    subject: 'defaults-probe',
    process: { name: 'runOptimization', executionRef: SEARCH_KERNEL_SOURCE },
    artifactKind: 'prompt',
    objective: {
      metric: 'composite',
      direction: 'maximize',
      judge: {
        unknown: 'runOptimization receives its judges as functions without a pinned source',
      },
      claim: developmentClaim(splitDigest),
    },
    splits: {
      train: { taskSetDigest: searchTaskSetDigest(trainTasks), tasks: trainTasks },
      selection: { taskSetDigest: searchTaskSetDigest([]), tasks: [] },
      test: { taskSetDigest: searchTaskSetDigest([]), tasks: [] },
      heldOutUnits: true,
    },
    policy: { expansion: 'incumbent', allocation: 'uniform', seed: 42 },
    budget: {
      maxUsd: null,
      maxCells: null,
      maxNodes: 2,
      deadline: null,
      maxConcurrency: null,
      reservedClaimUsd: 0,
    },
    containment: null,
    derivedFrom: null,
    identity: {
      model: {
        provider: 'unspecified',
        alias: 'unspecified',
        unknown: 'runOptimization was not told which model the agent runs',
      },
      agent: {
        uri: 'dispatch-ref:anonymous',
        revision: hashCanonical({ dispatchRef: 'anonymous' }),
      },
      benchmark: { uri: 'campaign://scenarios', revision: splitDigest },
    },
  })
  expect(SEARCH_KERNEL_SOURCE.uri).toBe('npm:@tangle-network/agent-eval#runSearch')
  // Every node ran every scenario: the uniform plan.
  const allocated = events.flatMap((event) => (event.kind === 'cell-allocated' ? [event] : []))
  expect(allocated).toHaveLength(2 * train.length)
  expect(allocated.every((cell) => cell.split === 'train')).toBe(true)
  const tasks = new Map(allocated.map((cell) => [cell.cellId, cell]))
  const settled = events.filter((event) => event.kind === 'cell-settled')
  expect(settled).toHaveLength(allocated.length)
  for (const cell of settled) {
    expect(cell.artifacts).toHaveLength(1)
    const artifact = cell.artifacts[0]!
    const bytes = readFileSync(new URL(artifact.uri))
    expect(artifact.role).toBe('judge-receipt')
    expect(artifact.byteLength).toBe(bytes.length)
    expect(artifact.sha256).toBe(`sha256:${createHash('sha256').update(bytes).digest('hex')}`)
    const allocation = tasks.get(cell.cellId)!
    if (cell.outcome.status !== 'passed') throw new Error('cell was not scored')
    expect(JSON.parse(bytes.toString())).toEqual({
      task: allocation.taskId,
      surface: allocation.stage === 'root' ? 'BASE' : 'WINNER',
      quality: cell.outcome.score,
    })
  }
})

it('selects a paired resource advance without rewarding a displaced task failure or unknown billing', async () => {
  const resourcePolicy = {
    seed: 137,
    resources: ['billedUsd'] as const,
    selectResourceAdvance: true,
  }
  const result = await runImprovementLoop<TestScenario, TestArtifact>({
    ...defaults,
    runDir,
    scenarios: train.slice(0, 2),
    holdoutScenarios: [],
    holdout: 'deferred',
    gate: {
      name: 'deferred',
      decide: async () => {
        throw new Error('held-out gate was opened')
      },
    },
    maxGenerations: 2,
    populationSize: 3,
    proposer: {
      kind: 'choose-resource-advance',
      propose: async ({ generation }) =>
        generation === 0 ? ['UNPRICED', 'SHIFTS_FAILURE', 'CHEAPER'] : ['CHEAPEST'],
    },
    dispatchWithSurface: async (surface, _scenario, context) => {
      const model = 'recorded-execution'
      const billing: Record<string, number> = {
        BASE: 0.04,
        CHEAPER: 0.02,
        CHEAPEST: 0.015,
        SHIFTS_FAILURE: 0.01,
      }
      const charge = billing[String(surface)]
      const receipt = await context.cost.runPaidCall({
        actor: 'worker',
        model,
        execute: async () => ({ text: String(surface) }),
        receipt: () => ({
          model,
          inputTokens: 100,
          outputTokens: 10,
          ...(charge === undefined ? { costUnknown: true } : { actualCostUsd: charge }),
        }),
      })
      if (!receipt.succeeded) throw receipt.error
      return receipt.value
    },
    judges: [
      {
        ...judge,
        score: ({ artifact, scenario }) => {
          const quality = artifact.text === 'SHIFTS_FAILURE' ? (scenario.index === 0 ? 0 : 1) : 0.5
          return { composite: quality, dimensions: { quality }, notes: '' }
        },
      },
    ],
    policy: crowdedFrontierParent(resourcePolicy),
  })
  expect(result.winnerSurface).toBe('CHEAPEST')
  expect(result.searchClaim).toBeUndefined()
  expect(result.heldOutCells).toBeUndefined()
  const receipts = createRunCostLedger({
    runDir,
    storage: fsCampaignStorage(),
    ensureRunDir: false,
  }).list()
  const args = {
    ...loopProvenanceArgsFromResult({
      runId: 'paired-resources',
      runDir,
      timestamp: '2026-12-06T00:00:00.000Z',
      baselineSurface: 'BASE',
      result,
      costReceipts: receipts,
      totalCostUsd: result.cost.totalCostUsd,
      totalDurationMs: 0,
    }),
    storage: fsCampaignStorage(),
  }
  const { record, spans } = await emitLoopProvenance(args)
  expect(record.cost).toMatchObject({
    totalCostUsd: result.cost.totalCostUsd,
    costProvenance: { kind: 'uncaptured', usd: null },
    accountingComplete: false,
  })
  expect(record.backend.cost?.costProvenance).toEqual({ kind: 'uncaptured', usd: null })
  const rootSpan = spans.find((span) => span.name === 'improvement-loop')!
  expect(rootSpan.attributes['tangle.knownCostUsd']).toBeGreaterThan(0)
  expect(rootSpan.attributes).not.toHaveProperty('tangle.totalCostUsd')
  expect(record.candidates.find((c) => c.promoted)?.resourceAdvance).toMatchObject({
    matchedTrials: 2,
    resources: [{ resource: 'billedUsd', incumbent: 0.04, candidate: 0.02 }],
    ledgerDigest: result.searchHistory.ledger.sha256,
  })
  const promotions = record.candidates.filter((candidate) => candidate.promoted)
  expect(promotions).toHaveLength(2)
  expect(promotions[1]?.resourceAdvance).toMatchObject({
    resources: [{ resource: 'billedUsd', incumbent: 0.04, candidate: 0.015 }],
    previousLeaderContentHash: promotions[0]!.contentHash,
  })
  expect(record.gate.decision).toBe('hold')
  expect(record.heldOutLift).toBeUndefined()
  const incorrectPolicy = { ...resourcePolicy, resources: ['attemptWallMs'] as const }
  await expect(
    emitLoopProvenance({
      ...args,
      generations: args.generations.map((gen) => ({
        ...gen,
        resourceAdvancePolicy: incorrectPolicy,
      })),
    }),
  ).rejects.toThrow('does not match its closed training search')
  await expect(emitLoopProvenance({ ...args, searchHistory: undefined })).rejects.toThrow(
    'must improve the incumbent',
  )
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
      identity: sealedIdentity,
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

  // The generation's promotion was decided on selection, which its record
  // says; the selection and test cells are on the result for its cost.
  expect(result.generations[0]!.record.promotedOn).toBe('selection')
  const heldOut = state.cells().filter((cell) => cell.split !== 'train' && cell.attempts > 0)
  expect(result.heldOutCells).toHaveLength(heldOut.length)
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

it('refuses a search the kernel would refuse before it writes a ledger or reserves a unit', async () => {
  const ledgerPath = join(runDir, 'search', 'ledger.jsonl')
  const finalEvidence = {
    ledger: openFinalEvidenceLedger({ path: join(runDir, 'final-evidence.jsonl') }),
    requestId: 'unpinned-judge',
    evaluatorDigest: source('judge').revision,
  }
  const { judge: _pinned, ...unpinned } = sealedIdentity
  await expect(
    runOptimization<TestScenario, TestArtifact>({
      ...defaults,
      runDir,
      costCeiling: 5,
      searchLedger: {
        ledger: openSearchLedger({ path: ledgerPath, searchId: 'unpinned-judge' }),
        identity: unpinned,
      },
      search: {
        selectionScenarios: selection,
        testScenarios: test,
        reservedClaimUsd: 1,
        finalEvidence,
      },
    }),
  ).rejects.toThrow('its judge is not pinned')
  expect(existsSync(ledgerPath)).toBe(false)
  const shared = await finalEvidence.ledger.read()
  if (!shared.succeeded) throw new Error(shared.error.message)
  expect(shared.value).toEqual([])
})

/** The revision of the kernel definition before intake reservations. */
const EARLIER_KERNEL_REVISION =
  'sha256:b3ba1d61ba0a372568c30db8951cbb0cfe1741c75c084af412634d498c44a990'

it('refuses to continue a ledger that another kernel revision opened', async () => {
  // A first run writes the header these options open with; it names no run directory.
  const first = join(runDir, 'first')
  mkdirSync(first)
  await runOptimization<TestScenario, TestArtifact>({ ...defaults, runDir: first })
  const header = ledgerEvents(join(first, 'search', 'ledger.jsonl'))[0]!
  if (header.kind !== 'search-opened') throw new Error('the ledger does not start with its header')
  /** A run directory whose default ledger holds that header under `revision`. */
  const openedUnder = async (name: string, revision: string): Promise<string> => {
    const dir = join(runDir, name)
    mkdirSync(join(dir, 'search'), { recursive: true })
    const digest = createHash('sha256').update(dir).digest('hex').slice(0, 16)
    const ledger = openSearchLedger({
      path: join(dir, 'search', 'ledger.jsonl'),
      searchId: `optimization-${digest}`,
    })
    const executionRef = { ...header.process.executionRef, revision }
    await ledger.append({ ...header, process: { ...header.process, executionRef } })
    return dir
  }
  // Under this kernel's revision the header is the same search: it continues.
  const same = await openedUnder('same', SEARCH_KERNEL_SOURCE.revision)
  const continued = await runOptimization<TestScenario, TestArtifact>({ ...defaults, runDir: same })
  expect(continued.winnerSurface).toBe('WINNER')
  // Under the earlier revision it is refused before a cell runs.
  expect(EARLIER_KERNEL_REVISION).not.toBe(SEARCH_KERNEL_SOURCE.revision)
  const earlier = await openedUnder('earlier', EARLIER_KERNEL_REVISION)
  await expect(
    runOptimization<TestScenario, TestArtifact>({ ...defaults, runDir: earlier }),
  ).rejects.toThrow('a changed search is a derived search')
  expect(ledgerEvents(join(earlier, 'search', 'ledger.jsonl'))).toHaveLength(1)
})

it('runs a selection split inside runImprovementLoop, whose holdout stays its only claim', async () => {
  const holdout = scenarios('holdout', 6, 40)
  const ship: Gate<TestArtifact, TestScenario> = {
    name: 'ship-probe',
    async decide() {
      return { decision: 'ship', reasons: ['probe'], contributingGates: [] }
    },
  }
  const loop = {
    ...defaults,
    holdoutScenarios: holdout,
    proposer: { kind: 'loop-probe', propose: async () => ['WINNER', 'LOSER'] },
    populationSize: 2,
    gate: ship,
    autoOnPromote: 'none' as const,
    runDir,
  }
  // A sealed search claim would be a second verdict in the same run.
  await expect(
    runImprovementLoop<TestScenario, TestArtifact>({
      ...loop,
      search: { selectionScenarios: selection, testScenarios: test },
    }),
  ).rejects.toThrow('must be unset')
  // A selection scenario the gate also measures would pick the winner on the gate's units.
  await expect(
    runImprovementLoop<TestScenario, TestArtifact>({
      ...loop,
      search: { selectionScenarios: [...selection, holdout[0]!] },
    }),
  ).rejects.toThrow('search.selectionScenarios and holdoutScenarios must be disjoint')

  const result = await runImprovementLoop<TestScenario, TestArtifact>({
    ...loop,
    search: { allocation: asha({ units: 4, eta: 2 }), selectionScenarios: selection },
  })
  expect(result.winnerSurface).toBe('WINNER')
  expect(result.gateResult.decision).toBe('ship')
  expect(result.generations[0]!.record.promotedOn).toBe('selection')
  // The selection cells belong to no proposer-facing campaign, and the loop's
  // cost reads them with every other cell it ran.
  const heldOut = result.heldOutCells ?? []
  expect(heldOut.length).toBeGreaterThan(0)
  expect(heldOut.every((cell) => cell.scenarioId.startsWith('selection-'))).toBe(true)
  expect(
    result.cost.incompleteReasons.some((reason) => reason.startsWith('search.held-out: ')),
  ).toBe(true)
  // A loop provenance record is a chain of train-composite promotions, which
  // this search did not make.
  await expect(
    emitLoopProvenance({
      runId: 'selection-loop',
      runDir,
      timestamp: '2026-12-02T00:00:00.000Z',
      baselineSurface: 'BASE',
      winnerSurface: result.winnerSurface,
      baselineSearchCampaign: result.baselineCampaign,
      generations: result.generations.map(({ record, surfaces }) => ({ ...record, surfaces })),
      gate: result.gateResult,
      baselineOnHoldout: result.baselineOnHoldout,
      winnerOnHoldout: result.winnerOnHoldout,
      costReceipts: [],
      totalCostUsd: 0,
      totalDurationMs: 0,
      storage: inMemoryCampaignStorage(),
    }),
  ).rejects.toThrow('promoted on its selection split')
})
