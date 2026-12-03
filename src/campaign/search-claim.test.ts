import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { openFinalEvidenceLedger } from '../experiment/final-evidence'
import { hashCanonical } from '../ledger-core/canonical'
import {
  META_SEARCH_SCORE_SOURCE,
  type NestedSearchContainment,
  type NestedSearchResourceBudget,
  nestedSearchResourceJudge,
  runNestedSearch,
} from '../search'
import { uniform } from './allocation'
import {
  countUnusedFinalUnits,
  prepareSearchFinalEvidence,
  withFinalEvidenceSources,
} from './final-evidence'
import { searchClaimDecision, verifySearchClaim } from './search-claim'
import {
  type RunSearchOptions,
  runSearch,
  type SearchArtifactCodec,
  type SearchCellWork,
  type SearchExecutor,
  type SearchProposerPort,
} from './search-kernel'
import { openSearchLedger } from './search-ledger'
import { SearchRecorder, surfaceNode } from './search-ledger-recording'
import type { SearchCostAccounting, SearchOpenedEvent } from './search-ledger-types'
import { incumbent } from './search-policy'
import { searchProposerView } from './search-summary'
import { inMemoryCampaignStorage } from './storage'

const SOURCE = { uri: 'test:search-claim', revision: hashCanonical('search-claim-test') }
const tasks = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => ({
    taskId: `${prefix}${index}`,
    unitId: `${prefix}${index}`,
    source: { uri: `test://${prefix}${index}`, revision: SOURCE.revision },
  }))

/** A search whose one child beats the root by about 0.5 on every unit, with a
 * different per-unit spread on each, so the paired deltas vary and the claim
 * uses its continuous estimator. */
async function searchOptions(
  direction: 'maximize' | 'minimize',
  testPrefix = 'x',
  outerOrInner?: {
    searchId: string
    outerJudge?: SearchOpenedEvent['objective']['judge']
    containment?: NestedSearchContainment
    tokenUsageUnknown?: boolean
    maxNodes?: number
  },
): Promise<RunSearchOptions<string>> {
  const storage = inMemoryCampaignStorage()
  let clock = Date.parse('2026-10-06T00:00:00Z')
  const recorder = await SearchRecorder.open(
    {
      ledger: openSearchLedger({
        path: '/search/ledger.jsonl',
        searchId: outerOrInner?.searchId ?? 'claim-test',
        store: storage,
      }),
      storage,
      now: () => (clock += 1000),
    },
    {
      subject: 'test/prompt',
      process: { name: 'claim-test', executionRef: SOURCE },
      artifactKind: outerOrInner?.outerJudge ? 'runtime-config' : 'prompt',
      objective: {
        metric: 'score',
        direction,
        judge: outerOrInner?.outerJudge ?? SOURCE,
        claim: {
          population: { id: 'claim-test', description: 'synthetic units' },
          samplingFrame: 'every synthetic unit',
          independentUnit: 'id',
          generalization: 'new-units',
          use: 'comparison',
          minimumEffect: 0.2,
        },
      },
      splits: {
        train: outerOrInner?.outerJudge ? [] : tasks('t', 2),
        selection: tasks('s', outerOrInner?.outerJudge ? 1 : 8),
        test: outerOrInner?.outerJudge ? [] : tasks(testPrefix, 24),
        heldOutUnits: true,
      },
      policy: { expansion: 'incumbent', allocation: 'uniform', seed: 7 },
      budget: {
        maxUsd: null,
        maxCells: null,
        maxNodes: outerOrInner?.maxNodes ?? 2,
        deadline: null,
        maxConcurrency: null,
        reservedClaimUsd: 0,
      },
      containment: outerOrInner?.containment ?? null,
      derivedFrom: null,
      identity: {
        model: { provider: 'test', alias: 'test', unknown: 'no model' },
        agent: SOURCE,
        benchmark: { uri: 'test://tasks', revision: SOURCE.revision },
      },
    },
  )
  const codec: SearchArtifactCodec<string> = {
    node: (rec, prompt) => surfaceNode(rec, prompt),
    diff: () => ({ unknown: 'not needed' }),
    load: (rec, node) => (rec.readBlob(node.artifact) as { surface: string }).surface,
  }
  const spread = (taskId: string, period: number) => (Number(taskId.slice(1)) % period) * 0.05
  const executor: SearchExecutor<string> = {
    lanes: () => [{ name: 'test', capacity: 4, costCap: 'hard', cellUsd: 0 }],
    place: () => 'test',
    adopt: async () => null,
    run: async (work) => {
      const better = work.artifact === 'better'
      const good = direction === 'maximize' ? better : !better
      const score = good ? 0.75 + spread(work.taskId, 4) : 0.25 + spread(work.taskId, 3)
      return {
        outcome: { status: 'passed', score, metrics: { score } },
        accounting: {
          tokens: outerOrInner?.tokenUsageUnknown
            ? { status: 'unknown', reason: 'fixture did not report tokens' }
            : { status: 'known', inputTokens: 2, outputTokens: 1, cachedTokens: 0 },
          cost: { status: 'known', usd: 0, source: 'free' },
        },
        identity: {
          model: { provider: 'test', alias: 'test', unknown: 'no model' },
          agent: SOURCE,
          benchmark: { uri: 'test://tasks', revision: SOURCE.revision },
        },
        placement: { lane: work.lane, boxId: null },
      }
    },
  }
  const proposer: SearchProposerPort<string> = {
    name: 'one-child',
    kind: 'optimizer',
    source: SOURCE,
    execution: { kind: 'deterministic', source: SOURCE },
    async propose() {
      return {
        children: [{ artifact: 'better', label: 'better', rationale: 'scores higher' }],
        accounting: {
          tokens: { status: 'known', inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
          cost: { status: 'known', usd: 0, source: 'free' },
        },
      }
    },
  }
  return {
    recorder,
    root: 'baseline',
    codec,
    policy: incumbent(),
    allocation: uniform(),
    proposer,
    executor,
    maxExpansions: 1,
  }
}

const closedSearch = async (direction: 'maximize' | 'minimize') =>
  runSearch(await searchOptions(direction))

it('keeps the proposal snapshot readable after a concurrent train cell settles', async () => {
  const options = await searchOptions('maximize', 'x', { searchId: 'train-snapshot', maxNodes: 3 })
  const { allocation, policy, proposer, executor, recorder } = options
  let pending: SearchCellWork<string> | undefined
  let finishCell!: () => void
  const cellMayFinish = new Promise<void>((resolve) => {
    finishCell = resolve
  })
  let markSettled!: () => void
  const settled = new Promise<void>((resolve) => {
    markSettled = resolve
  })
  let checkedSnapshot = false
  await runSearch({
    ...options,
    maxExpansions: 2,
    policy: {
      ...policy,
      expand(view) {
        if (view.expansions === 0) return policy.expand(view)
        if (!pending) return null
        return {
          parents: [view.rootNodeId],
          operator: 'improve',
          selection: { rule: 'draft while another train measurement runs', evidence: {} },
        }
      },
    },
    allocation: {
      ...allocation,
      advance(view) {
        if (pending && view.state.cell(pending.cellId)?.final) markSettled()
        return allocation.advance(view)
      },
    },
    proposer: {
      ...proposer,
      async propose(request) {
        if (request.expansion === 0) return proposer.propose(request)
        const { nodeId, cellId } = pending!
        const view = searchProposerView(await recorder.state())
        const scoresBefore = view.scoredCells(nodeId)
        const unitsBefore = view.unitScores(nodeId)
        const methodsBefore = view.methodYield()
        finishCell()
        await settled
        expect(scoresBefore.map((cell) => cell.cellId)).not.toContain(cellId)
        expect(view.scoredCells(nodeId)).toEqual(scoresBefore)
        expect(view.unitScores(nodeId)).toEqual(unitsBefore)
        expect(view.methodYield()).toEqual(methodsBefore)
        expect((await recorder.state()).cell(cellId)?.final).toBe(true)
        checkedSnapshot = true
        const ordinary = await proposer.propose(request)
        return { ...ordinary, children: [], stop: 'snapshot observed' }
      },
    },
    executor: {
      ...executor,
      async run(work) {
        if (work.artifact === 'better' && work.split === 'train' && work.taskId === 't1') {
          pending = work
          await cellMayFinish
        }
        return executor.run(work)
      },
    },
  })
  expect(checkedSnapshot).toBe(true)
})

it.each([true, false])(
  'retains proposal methods and isolates train evidence (priced: %s)',
  async (priced) => {
    const options = await searchOptions('maximize', 'x', {
      searchId: 'method-portfolio',
      maxNodes: 8,
    })
    const method = { kind: 'optimizer', name: 'gepa', source: SOURCE } as const
    const cost = (usd: number): SearchCostAccounting =>
      priced
        ? { status: 'known', usd, source: 'pricing-table' }
        : { status: 'known', usd: 0, source: 'free' }
    const { proposer, executor } = options
    const run = () =>
      runSearch({
        ...options,
        proposer: {
          ...proposer,
          childrenPerProposal: 7,
          async propose(request) {
            const ordinary = await proposer.propose(request)
            return {
              children: [
                { ...ordinary.children[0]!, method },
                ...Array.from({ length: 5 }, (_, index) => ({
                  artifact: `variant-${index}`,
                  label: `variant-${index}`,
                  rationale: 'retains the better behavior',
                  method,
                })),
                { artifact: options.root, label: 'already measured', rationale: 'proposed again' },
              ],
              accounting: {
                ...ordinary.accounting,
                cost: cost(7),
              },
            }
          },
        },
        executor: {
          ...executor,
          lanes: () => [{ name: 'test', capacity: 4, costCap: 'hard', cellUsd: 8 }],
          async run(work) {
            const observed = await executor.run(
              work.artifact.startsWith('variant-') ? { ...work, artifact: 'better' } : work,
            )
            return {
              ...observed,
              accounting: {
                ...observed.accounting,
                cost: cost(work.split === 'train' ? 0.5 : 8),
              },
            }
          },
        },
      })
    const result = await run()
    expect(result.claim?.decision).toBe('ship')
    expect(result.state.edges().find(({ label }) => label === 'better')?.proposer).toEqual({
      ...method,
      operationId: 'expand-0',
    })
    expect(searchProposerView(result.state).methodYield()).toMatchObject([
      {
        method: 'gepa',
        proposals: 6,
        reproposals: 0,
        gain: { n: 6, mean: 0.5 },
        yield: priced ? { n: 6, mean: 0.25 } : { n: 0, mean: null },
        weight: priced ? 0.25 : null,
      },
      { method: 'one-child', proposals: 1, reproposals: 1, yield: { n: 0 }, weight: null },
    ])
    expect(searchProposerView((await run()).state).methodYield()).toEqual(
      searchProposerView(result.state).methodYield(),
    )
  },
)

describe('nested search resource budgets on zero-dollar models', () => {
  const allowed = { maxCellAttempts: 100, maxOperations: 4, maxTokens: 1000 }
  const cases: ReadonlyArray<{
    name: string
    budget?: NestedSearchResourceBudget
    expectedError?: string
    tokenUsageUnknown?: boolean
  }> = [
    { name: 'known dollar default', expectedError: 'inner-cost-unknown' },
    { name: 'fixed resource objective', budget: allowed },
    {
      name: 'observed attempt overrun',
      budget: { ...allowed, maxCellAttempts: 1 },
      expectedError: 'inner-resource-budget-exceeded',
    },
    {
      name: 'missing token data',
      budget: allowed,
      tokenUsageUnknown: true,
      expectedError: 'inner-resource-unknown',
    },
  ]
  it.each(cases)(
    'scores only eligible inner claims with $name',
    async (test) => {
      const judge = test.budget ? nestedSearchResourceJudge(test.budget) : META_SEARCH_SCORE_SOURCE
      const {
        codec: _codec,
        executor: _executor,
        ...outer
      } = await searchOptions('maximize', 'z', {
        searchId: 'budget-comparison',
        outerJudge: judge,
      })
      const { state } = await runNestedSearch({
        ...outer,
        maxExpansions: 0,
        lane: { name: 'comparison', capacity: 1, costCap: 'hard', cellUsd: 0 },
        ...(test.budget ? { resourceBudget: test.budget } : {}),
        async runInner({ searchId, containment, resourceBudget }) {
          expect(resourceBudget).toEqual(test.budget)
          const result = await runSearch(
            await searchOptions('maximize', 'x', {
              searchId,
              containment,
              ...(test.tokenUsageUnknown ? { tokenUsageUnknown: true } : {}),
            }),
          )
          expect(result.claim?.decision).toBe('ship')
          expect(result.state.audit.spend.knownUsd).toBe(0)
          return result.state
        },
      })
      expect(state.cells()).toHaveLength(1)
      const [attempt] = state.cells()
      if (test.expectedError) {
        expect(attempt?.outcome).toBe('errored')
        expect(attempt?.outcomeReason?.code).toBe(test.expectedError)
        expect(attempt?.score).toBeNull()
      } else {
        expect(attempt?.outcome).toBe('passed')
        expect(attempt?.score).toBeGreaterThan(0.4)
      }
    },
    60_000,
  )
})

describe('searchClaimDecision', () => {
  it.each(['maximize', 'minimize'] as const)(
    'returns the paired decision the claim made for the shipped finalist (%s)',
    async (direction) => {
      const { state, claim } = await closedSearch(direction)
      expect(claim?.decision).toBe('ship')
      expect(verifySearchClaim(state)).toEqual({ status: 'verified' })
      const finalist = claim!.finalists.find((entry) => entry.nodeId === claim!.selected)!
      const decision = searchClaimDecision(state, claim!.selected!)!
      expect(decision.promote).toBe(true)
      // The decision's delta is the improvement; the claim records the test in the
      // objective's own units, so a minimized score's interval is the negation.
      expect(decision.delta).toBeGreaterThan(0.4)
      expect(direction === 'maximize' ? decision.delta : -decision.delta).toBe(finalist.test!.delta)
      // On a continuous outcome the claim records the Student-t interval, which
      // the decision also had to clear beside its paired bootstrap.
      expect(finalist.test!.method).toBe('student-t')
      expect(decision.method).toBe('bootstrap-ci')
      expect(decision.studentTVetoes).toBe(false)
      const t = decision.studentT!
      expect(direction === 'maximize' ? [t.low, t.high] : [-t.high, -t.low]).toEqual(
        finalist.test!.interval,
      )
      expect(decision.n).toBe(24)
    },
  )

  it('returns null for a node the claim did not test', async () => {
    const { state } = await closedSearch('maximize')
    expect(searchClaimDecision(state, state.rootNodeId!)).toBeNull()
  })

  it('records durable final exposure before dispatch and preserves its sealed roster on resume', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'search-final-exposure-'))
    try {
      const ledger = openFinalEvidenceLedger({ path: join(directory, 'exposure.jsonl') })
      const options = await searchOptions('maximize')
      const header = (await options.recorder.state()).header!
      const evidenceInput = {
        policy: { ledger, requestId: options.recorder.searchId, evaluatorDigest: SOURCE.revision },
        recorder: options.recorder,
        claim: header.objective.claim,
        finalScenarios: header.splits.test.tasks.map((task) => ({ id: task.taskId, kind: 'test' })),
        developmentScenarios: [...header.splits.train.tasks, ...header.splits.selection.tasks].map(
          (task) => ({ id: task.taskId, kind: 'test' }),
        ),
      }
      let evidence = await prepareSearchFinalEvidence(evidenceInput)
      let attempts = 0
      const rosters: string[][] = []
      options.beforeClaim = async (input) => {
        rosters.push([...input.candidateDigests])
        await expect(
          evidence.beforeClaim({
            ...input,
            candidateDigests: [hashCanonical('another-candidate')],
          }),
        ).rejects.toThrow('does not match the sealed search claim')
        await evidence.beforeClaim(input)
        if (++attempts === 1) throw new Error('process stopped after exposure')
        // The callback owns a detached descriptor, not the kernel's persisted plan.
        input.plan.finalists.splice(0)
      }
      await expect(runSearch(options)).rejects.toThrow('process stopped after exposure')
      expect(
        (await options.recorder.state()).cells().filter((cell) => cell.split === 'test'),
      ).toHaveLength(0)
      const fresh = await searchOptions('maximize')
      await expect(
        prepareSearchFinalEvidence({ ...evidenceInput, recorder: fresh.recorder }),
      ).rejects.toThrow('requires the same sealed search')
      expect((await fresh.recorder.state()).cells()).toHaveLength(0)
      evidence = await prepareSearchFinalEvidence(evidenceInput)
      const result = await runSearch(options)
      expect(result.claim?.decision).toBe('ship')
      expect(rosters).toHaveLength(2)
      expect(rosters[1]).toEqual(rosters[0])
      const retained = await ledger.read()
      expect(retained.succeeded).toBe(true)
      if (!retained.succeeded) throw new Error(retained.error.message)
      expect(retained.value).toHaveLength(1)
      expect(retained.value[0]!.exposure?.measurement.candidateDigests).toHaveLength(2)
      expect(evidence.receipt().record).toEqual(retained.value[0])
      const reused = await ledger.reserve({
        ...retained.value[0]!.reservation,
        requestId: 'another-campaign',
      })
      expect(reused.succeeded).toBe(false)
      evidence = await prepareSearchFinalEvidence(evidenceInput)
      await runSearch(options)
      expect(attempts).toBe(2)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('admits a fixed draw once across searches and resumes the exposed claim', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'search-supply-'))
    try {
      const options = await searchOptions('maximize')
      const header = (await options.recorder.state()).header!
      const { train, selection, test } = header.splits
      const development = [...train.tasks, ...selection.tasks]
      const path = join(directory, 'final-evidence.jsonl')
      const open = async (
        searchId: string,
        selected = test.tasks,
        requiredUnits: number | null = 24,
        bind = true,
      ) => {
        const ledger = openSearchLedger({ path: join(directory, searchId), searchId })
        const finalEvidence = {
          policy: withFinalEvidenceSources(
            {
              ledger: openFinalEvidenceLedger({ path }),
              requestId: searchId,
              evaluatorDigest: SOURCE.revision,
            },
            new Map(
              [...development, ...selected].map((task) => [
                task.taskId,
                hashCanonical(task.taskId),
              ]),
            ),
          ),
          finalScenarios: selected.map((task) => ({ id: task.taskId, kind: 'test' })),
          developmentScenarios: development.map((task) => ({ id: task.taskId, kind: 'test' })),
        }
        return SearchRecorder.open(
          { ledger, ...(bind ? { finalEvidence } : {}) },
          {
            subject: header.subject,
            process: header.process,
            artifactKind: header.artifactKind,
            objective:
              requiredUnits === null
                ? header.objective
                : {
                    ...header.objective,
                    claim: { ...header.objective.claim, requiredFinalUnits: requiredUnits },
                  },
            policy: header.policy,
            budget: header.budget,
            containment: null,
            derivedFrom: null,
            identity: header.identity,
            splits: {
              train: train.tasks,
              selection: selection.tasks,
              test: selected,
              heldOutUnits: true,
            },
          },
        )
      }
      const pool = test.tasks.map((task) => ({ id: task.taskId, kind: 'test' }))
      const policy = {
        ledger: openFinalEvidenceLedger({ path }),
        sourceDigestByScenarioId: new Map(pool.map((item) => [item.id, hashCanonical(item.id)])),
      }
      await expect(countUnusedFinalUnits(policy, header.objective.claim, pool)).resolves.toBe(24)
      await expect(
        countUnusedFinalUnits(
          {
            ...policy,
            sourceDigestByScenarioId: new Map(pool.map((item) => [item.id, SOURCE.revision])),
          },
          header.objective.claim,
          pool,
        ),
      ).rejects.toThrow(/different independent units/)
      await expect(open('implicit', test.tasks, null, false)).rejects.toThrow(
        /shared final evidence policy/,
      )
      await expect(open('unbound', test.tasks, 24, false)).rejects.toThrow(
        /shared final evidence policy/,
      )
      await expect(open('empty', [])).rejects.toThrow(/requires 24.*0 unused/)
      await expect(open('short', test.tasks.slice(0, 2))).rejects.toThrow(/requires 24.*2 unused/)
      const openings = await Promise.allSettled([
        open('alpha'),
        open('alpha', test.tasks, null, false),
        open('beta'),
      ])
      expect(openings[1]?.status).toBe('rejected')
      const winners = openings.flatMap((result) =>
        result.status === 'fulfilled' ? [result.value] : [],
      )
      expect(winners).toHaveLength(1)
      await expect(countUnusedFinalUnits(policy, header.objective.claim, pool)).resolves.toBe(0)
      const recorder = winners[0]!
      const loser = recorder.searchId === 'alpha' ? 'beta' : 'alpha'
      expect(
        (await openSearchLedger({ path: join(directory, loser), searchId: loser }).state()).header,
      ).toBeNull()
      await expect(open(loser)).rejects.toThrow(/requires 24.*0 unused/)
      await expect(
        runSearch({
          ...options,
          recorder,
          beforeClaim: async () => {
            throw new Error('interrupted after exposure')
          },
        }),
      ).rejects.toThrow('interrupted after exposure')
      expect((await recorder.state()).cells().filter((cell) => cell.split === 'test')).toHaveLength(
        0,
      )
      const read = await openFinalEvidenceLedger({ path }).read()
      if (!read.succeeded) throw new Error(read.error.message)
      expect(read.value).toHaveLength(1)
      expect(read.value[0]?.exposure?.measurement.candidateDigests).toHaveLength(2)
      await expect(open(recorder.searchId, test.tasks, 24, false)).rejects.toThrow(
        /shared final evidence policy/,
      )
      const resumed = await runSearch({ ...options, recorder: await open(recorder.searchId) })
      expect(resumed.claim?.decision).toBe('ship')
      const partlyUsed = [...test.tasks.slice(0, 3), ...tasks('fresh', 21)]
      await expect(open('later', partlyUsed, null)).rejects.toThrow(/requires 24.*21 unused/)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }, 60_000)

  it('refuses final task content that a renamed search presents as fresh evidence', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'search-final-sources-'))
    try {
      const ledger = openFinalEvidenceLedger({ path: join(directory, 'exposure.jsonl') })
      const prepare = async (requestId: string, testPrefix: string, content: string) => {
        const { recorder } = await searchOptions('maximize', testPrefix)
        const { objective, splits } = (await recorder.state()).header!
        const development = [...splits.train.tasks, ...splits.selection.tasks]
        // A content digest ignores the display id: test task i holds the same task in every search.
        const sources = new Map([
          ...splits.test.tasks.map(
            (task, index) => [task.taskId, hashCanonical({ content, index })] as const,
          ),
          ...development.map(
            (task) => [task.taskId, hashCanonical({ development: task.taskId })] as const,
          ),
        ])
        return prepareSearchFinalEvidence({
          policy: withFinalEvidenceSources(
            { ledger, requestId, evaluatorDigest: SOURCE.revision },
            sources,
          ),
          recorder,
          claim: objective.claim,
          finalScenarios: splits.test.tasks.map((task) => ({ id: task.taskId, kind: 'test' })),
          developmentScenarios: development.map((task) => ({ id: task.taskId, kind: 'test' })),
        })
      }
      await prepare('first-search', 'x', 'held-out tasks')
      await expect(prepare('renamed-search', 'y', 'held-out tasks')).rejects.toThrow(
        /source '.*' was already used by 'first-search'/,
      )
      await prepare('fresh-search', 'y', 'fresh tasks')
      const retained = await ledger.read()
      if (!retained.succeeded) throw new Error(retained.error.message)
      expect(retained.value.map((record) => record.reservation.requestId)).toEqual([
        'first-search',
        'fresh-search',
      ])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
