/**
 * The claim's forms, proven through the public entry modules.
 *
 * The first half runs whole searches through `runSearch`, the production
 * entry: the kernel plans the claim, runs the test cells and closes, and
 * refuses a claim its own ledger does not reproduce. The second half is
 * seeded simulation. Each replicate is a real ledger written through
 * `SearchRecorder`; the claim's design is fixed once from the selection data
 * with `planSearchClaim`, and `decideSearchClaim` decides every replicate's
 * test cells, so the measured error rates are the procedure's own.
 */

import { describe, expect, it } from 'vitest'
import {
  decideSearchClaim,
  incumbent,
  inMemoryCampaignStorage,
  openSearchLedger,
  planSearchClaim,
  runSearch,
  type SearchArtifactCodec,
  type SearchCellWork,
  type SearchClaim,
  type SearchClaimForm,
  type SearchClaimPlan,
  type SearchExecutor,
  type SearchProposerPort,
  SearchRecorder,
  searchClaimFamily,
  surfaceNode,
  uniform,
} from '../../src/campaign'
import {
  definePlant,
  gradeWithPlants,
  judgePlantMetrics,
  type Plant,
} from '../../src/meta-eval'
import {
  bonferroniConfidence,
  type CensoredObservation,
  censoredPairedContrast,
  costToFirstEvent,
  mulberry32,
} from '../../src/statistics'

const REVISION = `sha256:${'a'.repeat(64)}`
const SOURCE = { uri: 'test:claim-forms', revision: REVISION }
const IDENTITY = {
  model: { provider: 'test', alias: 'test', unknown: 'no model' },
  agent: SOURCE,
  benchmark: { uri: 'test://tasks', revision: REVISION },
}
const ALPHA = 0.05

const tasks = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => ({
    taskId: `${prefix}${index}`,
    unitId: `${prefix}${index}`,
    source: { uri: `test://${prefix}${index}`, revision: REVISION },
  }))

/** A seed from a string, so a cell's draw depends on what it is and not on when it ran. */
function seedOf(text: string): number {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index++) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193)
  }
  return hash | 0
}

const uniformOf = (text: string): number => mulberry32(seedOf(text))()

function normal(random: () => number): number {
  const radius = Math.sqrt(-2 * Math.log(Math.max(random(), 1e-12)))
  return radius * Math.cos(2 * Math.PI * random())
}

/** Three standard errors of a binomial rate: the simulation error a bound allows. */
const simulationError = (rate: number, replicates: number): number =>
  3 * Math.sqrt((rate * (1 - rate)) / replicates)

async function openRecorder(input: {
  searchId: string
  train?: number
  selection: number
  test: number
  claimForm?: SearchClaimForm
  minimumEffect?: number
  allocation?: string
  maxNodes?: number
  judge?: typeof SOURCE | { unknown: string }
}): Promise<SearchRecorder> {
  const storage = inMemoryCampaignStorage()
  let clock = Date.parse('2026-10-06T00:00:00Z')
  return SearchRecorder.open(
    {
      ledger: openSearchLedger({
        path: '/search/ledger.jsonl',
        searchId: input.searchId,
        store: storage,
      }),
      storage,
      now: () => (clock += 1000),
    },
    {
      subject: 'test/prompt',
      process: { name: 'claim-forms-test', executionRef: SOURCE },
      artifactKind: 'prompt',
      objective: {
        metric: 'score',
        direction: 'maximize',
        judge: input.judge ?? SOURCE,
        claim: {
          population: { id: 'claim-forms', description: 'synthetic units' },
          samplingFrame: 'every synthetic unit',
          independentUnit: 'id',
          generalization: 'new-units',
          use: 'comparison',
          minimumEffect: input.minimumEffect ?? 0.2,
        },
        ...(input.claimForm ? { claimForm: input.claimForm } : {}),
      },
      splits: {
        train: tasks('t', input.train ?? 0),
        selection: tasks('s', input.selection),
        test: tasks('x', input.test),
        heldOutUnits: true,
      },
      policy: { expansion: 'incumbent', allocation: input.allocation ?? 'uniform', seed: 7 },
      budget: {
        maxUsd: null,
        maxCells: null,
        maxNodes: input.maxNodes ?? 4,
        deadline: null,
        maxConcurrency: null,
        reservedClaimUsd: 0,
      },
      containment: null,
      derivedFrom: null,
      identity: IDENTITY,
    },
  )
}

interface CellReading {
  score: number
  metrics?: Record<string, number>
  tokens?: number
}

/** One whole search through the kernel: the root, one proposal of `children`, and the claim. */
async function search(input: {
  searchId: string
  children: string[]
  selection?: number
  test: number
  reps?: number
  claimForm?: SearchClaimForm
  minimumEffect?: number
  cell(work: SearchCellWork<string>): Promise<CellReading> | CellReading
}) {
  const allocation = uniform({ reps: input.reps ?? 1 })
  const recorder = await openRecorder({
    searchId: input.searchId,
    train: 2,
    selection: input.selection ?? 10,
    test: input.test,
    claimForm: input.claimForm,
    minimumEffect: input.minimumEffect,
    allocation: allocation.name,
    maxNodes: input.children.length + 1,
  })
  const codec: SearchArtifactCodec<string> = {
    node: (rec, prompt) => surfaceNode(rec, prompt),
    diff: () => ({ unknown: 'not needed' }),
    load: (rec, node) => (rec.readBlob(node.artifact) as { surface: string }).surface,
  }
  const free = {
    tokens: { status: 'known', inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
    cost: { status: 'known', usd: 0, source: 'free' },
  } as const
  const executor: SearchExecutor<string> = {
    lanes: () => [{ name: 'test', capacity: 4, costCap: 'hard', cellUsd: 0 }],
    place: () => 'test',
    adopt: async () => null,
    run: async (work) => {
      const reading = await input.cell(work)
      return {
        outcome: {
          status: 'passed',
          score: reading.score,
          metrics: { score: reading.score, ...(reading.metrics ?? {}) },
        },
        accounting: {
          tokens: {
            status: 'known',
            inputTokens: reading.tokens ?? 2,
            outputTokens: 0,
            cachedTokens: 0,
          },
          cost: free.cost,
        },
        identity: IDENTITY,
        placement: { lane: work.lane, boxId: null },
      }
    },
  }
  const proposer: SearchProposerPort<string> = {
    name: 'fixed-children',
    kind: 'optimizer',
    source: SOURCE,
    execution: { kind: 'deterministic', source: SOURCE },
    childrenPerProposal: input.children.length,
    async propose() {
      return {
        children: input.children.map((artifact) => ({
          artifact,
          label: artifact,
          rationale: `try ${artifact}`,
        })),
        accounting: free,
      }
    },
  }
  const result = await runSearch({
    recorder,
    root: 'baseline',
    codec,
    policy: incumbent(),
    allocation,
    proposer,
    executor,
    maxExpansions: 1,
  })
  const nodeOf = (label: string): string => {
    const edge = result.state.edges().find((candidate) => candidate.label === label)
    if (!edge) throw new Error(`no node was proposed as ${label}`)
    return edge.childNodeId
  }
  const claimCells = result.state.cells().filter((cell) => cell.stage === 'claim').length
  return { ...result, claim: result.claim as SearchClaim, nodeOf, claimCells }
}

/** A per-unit score that differs by artifact and wobbles by task, never by run order. */
const steady =
  (levels: Record<string, number>, spread = 0.1) =>
  (work: SearchCellWork<string>): CellReading => ({
    score:
      (levels[work.artifact] ?? 0) +
      spread * (uniformOf(`${work.artifact}:${work.taskId}:${work.rep}`) - 0.5),
  })

describe('the finalist count is a named setting', () => {
  const levels = { baseline: 0.3, a: 0.9, b: 0.8, c: 0.7, d: 0.6 }

  it('tests 3 finalists when the header names no limit', async () => {
    const result = await search({
      searchId: 'finalists-default',
      children: ['a', 'b', 'c', 'd'],
      test: 24,
      cell: steady(levels),
    })
    expect(result.claim.finalists).toHaveLength(3)
    expect(result.claim.family).toBe(3)
    expect(result.claimVerification).toEqual({ status: 'verified' })
  })

  it('tests as many as the header allows, and no more', async () => {
    const result = await search({
      searchId: 'finalists-one',
      children: ['a', 'b', 'c', 'd'],
      test: 24,
      claimForm: { maxFinalists: 1 },
      cell: steady(levels),
    })
    expect(result.claim.finalists.map((finalist) => finalist.nodeId)).toEqual([result.nodeOf('a')])
    expect(result.claim.decision).toBe('ship')
    expect(result.claimCells).toBe(2 * 24)

    const four = await search({
      searchId: 'finalists-four',
      children: ['a', 'b', 'c', 'd'],
      test: 24,
      claimForm: { maxFinalists: 4 },
      cell: steady(levels),
    })
    expect(four.claim.finalists).toHaveLength(4)
    expect(four.claim.finalists[0]?.test?.confidence).toBeCloseTo(1 - ALPHA / 4, 12)
    expect(four.claimVerification).toEqual({ status: 'verified' })
  })
})

describe('contrasts beyond finalist against root', () => {
  it('decides every pair of finalists and the top-k set in one corrected family', async () => {
    const result = await search({
      searchId: 'contrasts',
      children: ['better', 'good', 'same'],
      test: 30,
      claimForm: { contrasts: { pairwise: true, topK: 2 } },
      cell: steady({ baseline: 0.3, better: 0.9, good: 0.7, same: 0.7 }),
    })
    const { claim } = result
    // 3 finalists against the root, 3 pairs in both directions, and one set.
    expect(claim.family).toBe(10)
    expect(searchClaimFamily({ pairwise: true, topK: 2 }, 3)).toBe(10)
    const perTest = bonferroniConfidence(1 - ALPHA, 10)
    const every = [
      ...claim.finalists.map((finalist) => finalist.test),
      ...(claim.contrasts ?? []).map((contrast) => contrast.test),
    ]
    expect(every).toHaveLength(7)
    for (const test of every) {
      expect(test?.confidence).toBeCloseTo(perTest, 12)
      expect(test?.form).toBe('decision')
    }

    const better = result.nodeOf('better')
    const pairs = (claim.contrasts ?? []).flatMap((contrast) =>
      contrast.kind === 'pairwise' ? [contrast] : [],
    )
    expect(pairs).toHaveLength(3)
    for (const pair of pairs) {
      const involvesBetter = pair.nodeId === better || pair.against === better
      expect(pair.better).toBe(involvesBetter ? better : null)
    }
    const set = (claim.contrasts ?? []).find((contrast) => contrast.kind === 'set')
    expect(set).toMatchObject({ kind: 'set', promote: true })
    expect(set?.kind === 'set' ? set.nodes : []).toEqual(
      claim.finalists.slice(0, 2).map((finalist) => finalist.nodeId),
    )
    expect(claim.contrastPower?.pairwise).toMatchObject({ adequate: true, family: 10 })
    expect(claim.contrastPower?.set).toMatchObject({ adequate: true, family: 10 })
    expect(claim.decision).toBe('ship')
    expect(claim.selected).toBe(better)
    expect(result.claimVerification).toEqual({ status: 'verified' })
  })
})

describe('a contrast that cannot reach its planned power', () => {
  // The child gains 0.05 on average, a quarter of the minimum effect, and 8
  // test units are too few for the paired test to decide anything.
  const cell = (work: SearchCellWork<string>): CellReading => {
    const index = Number(work.taskId.slice(1))
    const base = 0.4 + 0.02 * (index % 5)
    return { score: work.artifact === 'slight' ? base + 0.05 + (index % 2 ? 0.1 : -0.1) : base }
  }

  it('reports the paired effect with its interval as an estimate, by default', async () => {
    const result = await search({
      searchId: 'estimate',
      children: ['slight'],
      selection: 8,
      test: 8,
      cell,
    })
    const { claim } = result
    expect(claim.decision).toBe('hold')
    expect(claim.form).toBe('estimate')
    expect(claim.power).toMatchObject({ adequate: false })
    expect(result.claimCells).toBe(2 * 8)
    const [finalist] = claim.finalists
    expect(finalist?.promote).toBe(false)
    expect(finalist?.test).toMatchObject({ form: 'estimate', pairs: 8 })
    expect(finalist?.test?.delta).toBeCloseTo(0.05, 6)
    expect(finalist?.test?.interval[0]).toBeLessThan(0.05)
    expect(finalist?.test?.interval[1]).toBeGreaterThan(0.05)
    expect(claim.reason).toMatch(/reports estimates and decides nothing/)
    expect(claim.selected).toBe(result.state.rootNodeId)
    expect(result.claimVerification).toEqual({ status: 'verified' })
  })

  it('closes test-cannot-resolve and spends nothing under refuse', async () => {
    const result = await search({
      searchId: 'refuse',
      children: ['slight'],
      selection: 8,
      test: 8,
      claimForm: { onUnresolvable: 'refuse' },
      cell,
    })
    expect(result.claim.decision).toBe('test-cannot-resolve')
    expect(result.claim.form).toBeUndefined()
    expect(result.claimCells).toBe(0)
    expect(result.claim.finalists[0]?.test).toBeNull()
    expect(result.claimVerification).toEqual({ status: 'verified' })
  })
})

describe('outcome forms beyond one pass or fail per unit', () => {
  it('reads repeated runs as one unit and resamples whole units', async () => {
    const solved = (work: SearchCellWork<string>): CellReading => {
      const rate = work.artifact === 'better' ? 0.9 : 0.3
      return { score: uniformOf(`${work.artifact}:${work.taskId}:${work.rep}`) < rate ? 1 : 0 }
    }
    const result = await search({
      searchId: 'repeated',
      children: ['better'],
      test: 60,
      reps: 3,
      claimForm: { outcome: { kind: 'repeated', minReps: 3 } },
      cell: solved,
    })
    const { claim } = result
    expect(claim.outcome).toEqual({ kind: 'repeated', minReps: 3 })
    expect(claim.estimator).toEqual({ kind: 'continuous' })
    expect(result.claimCells).toBe(2 * 60 * 3)
    // 60 units decide, not 180 runs.
    expect(claim.finalists[0]?.test).toMatchObject({ pairs: 60, method: 'bootstrap-ci' })
    expect(claim.power).toMatchObject({ units: 60, adequate: true })
    expect(claim.decision).toBe('ship')
    expect(result.claimVerification).toEqual({ status: 'verified' })
  })

  it('refuses to start when the allocation gives a unit fewer runs than the claim reads', async () => {
    await expect(
      search({
        searchId: 'repeated-short',
        children: ['better'],
        test: 24,
        reps: 2,
        claimForm: { outcome: { kind: 'repeated', minReps: 3 } },
        cell: steady({ baseline: 0.3, better: 0.9 }),
      }),
    ).rejects.toThrow(/reads 3 runs of every test unit and the allocation gives a unit 2/)
  })

  it('compares the cost to the first correct answer, censored at the cell cap', async () => {
    // The cheap node is right on 9 units in 10 at 20 tokens. The baseline is
    // right on half at 60 and otherwise burns the 100-token cap without an answer.
    const cell = (work: SearchCellWork<string>): CellReading => {
      const draw = uniformOf(`${work.artifact}:${work.taskId}`)
      if (work.artifact === 'cheap') {
        return draw < 0.9 ? { score: 1, tokens: 20 } : { score: 0, tokens: 140 }
      }
      return draw < 0.5 ? { score: 1, tokens: 60 } : { score: 0, tokens: 140 }
    }
    const result = await search({
      searchId: 'cost',
      children: ['cheap'],
      test: 40,
      claimForm: {
        outcome: {
          kind: 'cost-to-first-correct',
          correctAt: 1,
          meter: 'tokens',
          capPerCell: 100,
          minimumEffect: 0.3,
        },
      },
      cell,
    })
    const { claim } = result
    const cheap = result.nodeOf('cheap')
    expect(claim.estimator).toEqual({ kind: 'binary', scale: 1 })
    expect(claim.finalists[0]?.test).toMatchObject({ method: 'score-interval', pairs: 40 })
    // The net share of units the cheap node answered correctly for less.
    expect(claim.finalists[0]?.test?.delta).toBeGreaterThan(0.5)
    expect(claim.decision).toBe('ship')
    expect(claim.selected).toBe(cheap)
    const censoring = new Map(claim.censoring?.map((entry) => [entry.nodeId, entry]))
    expect(censoring.get(cheap)).toMatchObject({ units: 40 })
    const rootCensored = censoring.get(result.state.rootNodeId as string)?.censored ?? 0
    expect(rootCensored / 40).toBeGreaterThan(0.3)
    expect(rootCensored / 40).toBeLessThan(0.7)
    expect(result.claimVerification).toEqual({ status: 'verified' })
  })
})

describe('results by grading method', () => {
  it('decides on the primary methods and reports the others as estimates', async () => {
    // The gain is real where the key is exact and absent where a model grades.
    const byUnit = Object.fromEntries(
      tasks('x', 40).map((task, index) => [task.unitId, index % 2 === 0 ? 'exact' : 'model']),
    )
    const cell = (work: SearchCellWork<string>): CellReading => {
      const noise = 0.1 * (uniformOf(`${work.artifact}:${work.taskId}`) - 0.5)
      const exact = work.split !== 'test' || byUnit[work.unitId] === 'exact'
      return { score: 0.4 + noise + (work.artifact === 'better' && exact ? 0.4 : 0) }
    }
    const result = await search({
      searchId: 'grading',
      children: ['better'],
      test: 40,
      claimForm: { grading: { byUnit, primary: ['exact'] } },
      cell,
    })
    const { claim } = result
    expect(claim.power).toMatchObject({ units: 20 })
    expect(claim.finalists[0]?.test).toMatchObject({ pairs: 20, form: 'decision' })
    expect(claim.decision).toBe('ship')
    expect(claim.reason).toMatch(/20 primary test units/)
    // Every test unit still ran: the model-graded half is reported, not decided on.
    expect(result.claimCells).toBe(2 * 40)
    const strata = new Map(claim.grading?.map((stratum) => [stratum.method, stratum]))
    expect([...strata.keys()]).toEqual(['exact', 'model'])
    expect(strata.get('exact')).toMatchObject({ units: 20, primary: true })
    expect(strata.get('model')).toMatchObject({ units: 20, primary: false })
    const exact = strata.get('exact')?.finalists[0]?.test
    const model = strata.get('model')?.finalists[0]?.test
    expect(exact).toMatchObject({ form: 'estimate', pairs: 20 })
    expect(exact?.delta).toBeGreaterThan(0.3)
    expect(model).toMatchObject({ form: 'estimate', pairs: 20 })
    expect(Math.abs(model?.delta ?? 1)).toBeLessThan(0.1)
    expect(result.claimVerification).toEqual({ status: 'verified' })
  })

  it('refuses a header that leaves a test unit without a method', async () => {
    await expect(
      openRecorder({
        searchId: 'grading-gap',
        selection: 4,
        test: 4,
        claimForm: { grading: { byUnit: { x0: 'exact', x1: 'exact', x2: 'model' } } },
      }),
    ).rejects.toThrow(/names no grading method for test units x3/)
  })
})

/** 5 known-wrong items and 2 known-equivalent ones, graded beside every real output. */
const PLANTS: Plant[] = [
  ...Array.from({ length: 5 }, (_, index) =>
    definePlant({
      id: `wrong-${index}`,
      kind: 'wrong-value',
      item: { itemId: `plant-wrong-${index}`, humanScore: 0 },
      expectedVerdict: 'reject',
    }),
  ),
  ...Array.from({ length: 2 }, (_, index) =>
    definePlant({
      id: `equivalent-${index}`,
      kind: 'equivalent',
      item: { itemId: `plant-equivalent-${index}`, humanScore: 1 },
      expectedVerdict: 'accept',
    }),
  ),
]

describe('judge error on the ledger', () => {
  /** A judge that grades the real output truthfully and accepts a wrong
   * plant with probability `falseAccept`. It is handed an id and nothing else. */
  const judged =
    (falseAccept: number) =>
    async (work: SearchCellWork<string>): Promise<CellReading> => {
      const truth = steady({ baseline: 0.3, better: 0.9 })(work).score
      const graded = await gradeWithPlants({
        realItemId: work.runId,
        plants: PLANTS,
        seed: seedOf(work.runId),
        grade: (itemId) => {
          if (itemId === work.runId) return truth
          if (itemId.startsWith('plant-equivalent')) return 1
          return uniformOf(`${work.runId}:${itemId}`) < falseAccept ? 1 : 0
        },
      })
      return { score: graded.score as number, metrics: graded.metrics }
    }
  const bound = { judgeError: { maxFalseAcceptRate: 0.05, minPlants: 50 } }

  it('measures a judge with a planted 20 percent false-accept rate per node and blocks the ship', async () => {
    const result = await search({
      searchId: 'judge-loose',
      children: ['better'],
      test: 40,
      claimForm: bound,
      cell: judged(0.2),
    })
    const { claim } = result
    expect(claim.judgeError?.map((entry) => entry.nodeId)).toEqual([
      result.state.rootNodeId,
      result.nodeOf('better'),
    ])
    for (const entry of claim.judgeError ?? []) {
      // 40 test cells, 5 known-wrong plants each.
      expect(entry.cells).toBe(40)
      expect(entry.falseAccept.plants).toBe(200)
      expect(Math.abs((entry.falseAccept.rate as number) - 0.2)).toBeLessThan(
        simulationError(0.2, 200),
      )
      expect(entry.falseAccept.interval?.[0]).toBeLessThan(entry.falseAccept.rate as number)
      expect(entry.falseAccept.interval?.[1]).toBeGreaterThan(entry.falseAccept.rate as number)
      expect(entry.falseReject).toMatchObject({ plants: 80, errors: 0, rate: 0 })
    }
    // The finalist beat the root on the test split; the judge is why it does not ship.
    expect(claim.finalists[0]?.promote).toBe(true)
    expect(claim.decision).toBe('hold')
    expect(claim.selected).toBe(result.state.rootNodeId)
    expect(claim.reason).toMatch(/cannot ship: the judge of .* accepted \d+ of 200 known-wrong plants/)
    expect(result.claimVerification).toEqual({ status: 'verified' })
  })

  it('ships under the same bound when the judge rejects every wrong plant', async () => {
    const result = await search({
      searchId: 'judge-sound',
      children: ['better'],
      test: 40,
      claimForm: bound,
      cell: judged(0),
    })
    expect(result.claim.judgeError?.[0]?.falseAccept).toMatchObject({
      plants: 200,
      errors: 0,
      rate: 0,
    })
    expect(result.claim.decision).toBe('ship')
    expect(result.claimVerification).toEqual({ status: 'verified' })
  })

  it('holds a claim whose judge was never measured, rather than reading no plants as no error', async () => {
    const result = await search({
      searchId: 'judge-unmeasured',
      children: ['better'],
      test: 40,
      claimForm: bound,
      cell: steady({ baseline: 0.3, better: 0.9 }),
    })
    expect(result.claim.judgeError?.[0]?.falseAccept).toEqual({
      plants: 0,
      errors: 0,
      rate: null,
      interval: null,
    })
    expect(result.claim.decision).toBe('hold')
    expect(result.claim.reason).toMatch(/decided 0 known-wrong plants/)
  })

  it('refuses a ledger that closes with a ship over the registered bound', async () => {
    const world = await openWorld({
      searchId: 'judge-forged',
      arms: 1,
      selectionUnits: 8,
      testUnits: 24,
      claimForm: { judgeError: { maxFalseAcceptRate: 0.05 } },
      selection: (arm, unit) => ({
        score: arm === 0 ? 0.3 + 0.01 * (unit % 3) : 0.9 + 0.01 * (unit % 4),
      }),
    })
    const plan = planSearchClaim(await world.recorder.state(), {
      stopReason: 'converged',
      reps: 1,
      affordable: () => true,
    })
    const { claim } = await runClaim(world, plan, (arm, unit) => ({
      score: arm === 0 ? 0.3 + 0.01 * (unit % 3) : 0.9 + 0.01 * (unit % 4),
      // One wrong plant in five accepted, in every test cell of both nodes.
      metrics: judgePlantMetrics({
        wrong: 5,
        falseAccepts: 1,
        equivalent: 0,
        falseRejects: 0,
        undecided: 0,
      }),
    }))
    const finalist = world.nodes[0] as string
    expect(claim.decision).toBe('hold')
    expect(claim.finalists[0]?.promote).toBe(true)
    await world.recorder.decideNode({
      nodeId: finalist,
      decision: { status: 'selected' },
      rule: 'forged',
      reason: 'forged ship',
    })
    await world.recorder.decideNode({
      nodeId: world.root,
      decision: { status: 'rejected' },
      rule: 'forged',
      reason: 'forged ship',
    })
    await expect(
      world.recorder.close({
        reason: 'converged',
        claim: { ...claim, decision: 'ship', selected: finalist, reason: 'forged ship' },
      }),
    ).rejects.toThrow(/false-accept rate of .* at or under 0.05; its test cells record 24 of 120/)
  })
})

interface WorldInput {
  searchId: string
  /** Nodes besides the root. */
  arms: number
  selectionUnits: number
  testUnits: number
  claimForm?: SearchClaimForm
  minimumEffect?: number
  /** Arm 0 is the root. */
  selection(arm: number, unit: number): SimulatedCell
}

interface SimulatedCell {
  score: number
  usd?: number
  metrics?: Record<string, number>
}

type World = Awaited<ReturnType<typeof openWorld>>

/** A ledger with a root, `arms` children and their selection cells, written cell by cell. */
async function openWorld(input: WorldInput) {
  const recorder = await openRecorder({
    searchId: input.searchId,
    selection: input.selectionUnits,
    test: input.testUnits,
    claimForm: input.claimForm,
    minimumEffect: input.minimumEffect,
    maxNodes: input.arms + 1,
  })
  const settle = async (cellId: string, cell: SimulatedCell) =>
    recorder.settleCell({
      cellId,
      outcome: { status: 'passed', score: cell.score, metrics: { ...(cell.metrics ?? {}) } },
      accounting: {
        tokens: { status: 'known', inputTokens: 1, outputTokens: 0, cachedTokens: 0 },
        cost:
          cell.usd === undefined
            ? { status: 'known', usd: 0, source: 'free' }
            : { status: 'known', usd: cell.usd, source: 'provider' },
      },
      identity: IDENTITY,
    })
  const ids: string[] = []
  for (let arm = 0; arm <= input.arms; arm++) {
    const { nodeId } = await recorder.registerNode(surfaceNode(recorder, `arm-${arm}`))
    await recorder.recordEdge({
      childNodeId: nodeId,
      parents: arm === 0 ? [] : [ids[0] as string],
      operator: arm === 0 ? 'seed' : 'improve',
      attribution: 'explicit',
      proposer:
        arm === 0
          ? null
          : { kind: 'optimizer', name: 'simulated', operationId: null, source: SOURCE },
      proposalKey: `arm-${arm}`,
      rationale: { unknown: 'a simulated arm' },
      diffs: arm === 0 ? [] : [{ unknown: 'not recorded' }],
    })
    ids.push(nodeId)
    for (let unit = 0; unit < input.selectionUnits; unit++) {
      const cellId = await recorder.allocateCell({
        nodeId,
        taskId: `s${unit}`,
        split: 'selection',
        rep: 0,
        stage: arm === 0 ? 'root' : 'screen',
      })
      await settle(cellId, input.selection(arm, unit))
    }
  }
  return {
    recorder,
    settle,
    root: ids[0] as string,
    nodes: ids.slice(1),
    testUnits: input.testUnits,
  }
}

/** Decide the plan's finalists, run their test cells with the root's, and decide the claim. */
async function runClaim(
  world: World,
  plan: SearchClaimPlan,
  test: (arm: number, unit: number) => SimulatedCell,
): Promise<{ claim: SearchClaim }> {
  const { recorder } = world
  for (const finalist of plan.finalists) {
    await recorder.decideNode({
      nodeId: finalist.nodeId,
      decision: { status: 'finalist' },
      rule: 'simulated',
      reason: 'the plan sends it to test',
    })
  }
  const arms = [world.root, ...plan.finalists.map((finalist) => finalist.nodeId)]
  for (let unit = 0; unit < world.testUnits; unit++) {
    for (const nodeId of arms) {
      const cellId = await recorder.allocateCell({
        nodeId,
        taskId: `x${unit}`,
        split: 'test',
        rep: 0,
        stage: 'claim',
      })
      const arm = nodeId === world.root ? 0 : world.nodes.indexOf(nodeId) + 1
      await world.settle(cellId, test(arm, unit))
    }
  }
  return decideSearchClaim(await recorder.state(), plan)
}

/**
 * Replicates of one design. Every replicate rebuilds the same selection
 * data, so the plan made on the first holds for all of them, and only the
 * test cells differ.
 */
async function simulate<T>(input: {
  world: WorldInput
  replicates: number
  seed: number
  test(random: () => number): (arm: number, unit: number) => SimulatedCell
  read(claim: SearchClaim, world: World): T
}): Promise<{ plan: SearchClaimPlan; readings: T[] }> {
  let plan: SearchClaimPlan | null = null
  const readings: T[] = []
  for (let replicate = 0; replicate < input.replicates; replicate++) {
    const world = await openWorld(input.world)
    plan ??= planSearchClaim(await world.recorder.state(), {
      stopReason: 'converged',
      reps: 1,
      affordable: () => true,
    })
    const { claim } = await runClaim(world, plan, input.test(mulberry32(input.seed + replicate)))
    readings.push(input.read(claim, world))
  }
  return { plan: plan as SearchClaimPlan, readings }
}

const rate = (hits: boolean[]): number => hits.filter(Boolean).length / hits.length

describe('seeded simulation: pairwise and set contrasts', () => {
  // Every arm scores a unit as a shared level plus its own noise of sd TAU, so
  // an arm minus the root has sd 0.34, two arms differ with sd 0.34, and the
  // mean of two arms minus the root has variance 1.5 TAU^2. The selection
  // data are built to have exactly those sample variances, so the plan's
  // power check reads the variances the test cells are drawn with.
  const SD = 0.34
  const TAU = SD / Math.SQRT2
  const EFFECT = 0.2
  const UNITS = 40
  const REPLICATES = 300
  const c = Math.sqrt(7 / 8)
  const z = [1, -1, 1, -1, 1, -1, 1, -1].map((value) => c * value)
  const w = [1, 1, -1, -1, 1, 1, -1, -1].map((value) => c * value)
  const world: WorldInput = {
    searchId: 'simulated-contrasts',
    arms: 2,
    selectionUnits: 8,
    testUnits: UNITS,
    minimumEffect: EFFECT,
    claimForm: { contrasts: { pairwise: true, topK: 2 } },
    selection: (arm, unit) => {
      if (arm === 0) return { score: 0.5 }
      const shape =
        arm === 1 ? (z[unit] as number) : 0.5 * (z[unit] as number) + Math.sqrt(0.75) * (w[unit] as number)
      return { score: 0.5 + 0.1 + SD * shape }
    },
  }
  const FAMILY = 2 + 2 + 1
  /** Test cells with a true gain per arm over the root. */
  const drawn =
    (gains: [number, number]) =>
    (random: () => number) =>
    (arm: number, unit: number): SimulatedCell => {
      // The unit's own level is shared by every arm and cancels in each pair.
      const level = 0.5 + 0.2 * Math.sin(unit)
      return { score: level + (arm === 0 ? 0 : (gains[arm - 1] as number)) + TAU * normal(random) }
    }
  const read = (claim: SearchClaim, simulated: World) => {
    const [first, second] = simulated.nodes as [string, string]
    const pair = claim.contrasts?.find((contrast) => contrast.kind === 'pairwise')
    const set = claim.contrasts?.find((contrast) => contrast.kind === 'set')
    return {
      root: claim.finalists.map((finalist) => finalist.promote),
      firstPromoted: claim.finalists.find((finalist) => finalist.nodeId === first)?.promote === true,
      pairBetter: pair?.kind === 'pairwise' ? pair.better : null,
      first,
      second,
      setPromoted: set?.kind === 'set' && set.promote,
      shipped: claim.decision === 'ship',
    }
  }

  it(
    'under a true null, no contrast decides falsely more often than its share of alpha',
    async () => {
      const { plan, readings } = await simulate({
        world,
        replicates: REPLICATES,
        seed: 1000,
        test: drawn([0, 0]),
        read,
      })
      expect(plan.finalists).toHaveLength(2)
      expect(plan.family).toBe(FAMILY)
      expect(plan.form).toBe('decision')
      const pairwise = rate(readings.map((reading) => reading.pairBetter !== null))
      const set = rate(readings.map((reading) => reading.setPromoted))
      const root = rate(readings.map((reading) => reading.root.some(Boolean)))
      const anyDecision = rate(
        readings.map(
          (reading) => reading.pairBetter !== null || reading.setPromoted || reading.root.some(Boolean),
        ),
      )
      console.log(
        `claim-forms null: pairwise ${pairwise}, set ${set}, root ${root}, family-wise ${anyDecision} over ${REPLICATES} replicates`,
      )
      // A pair holds two of the family's decisions, the set one, the root contrasts two.
      const share = ALPHA / FAMILY
      expect(pairwise).toBeLessThanOrEqual(2 * share + simulationError(2 * share, REPLICATES))
      expect(set).toBeLessThanOrEqual(share + simulationError(share, REPLICATES))
      expect(root).toBeLessThanOrEqual(2 * share + simulationError(2 * share, REPLICATES))
      expect(anyDecision).toBeLessThanOrEqual(ALPHA + simulationError(ALPHA, REPLICATES))
      // Nothing but a finalist's test against the root ships a claim.
      expect(readings.some((reading) => reading.shipped)).toBe(root > 0)
    },
    600_000,
  )

  it(
    'under a true effect, a finalist against the root and a pair reach their planned power',
    async () => {
      const { plan, readings } = await simulate({
        world,
        replicates: REPLICATES,
        seed: 2000,
        test: drawn([EFFECT, 0]),
        read,
      })
      const rootPower = plan.power
      const pairPower = plan.contrastPower?.pairwise
      if (!('adequate' in rootPower) || !pairPower || !('adequate' in pairPower)) {
        throw new Error('the plan has no power figure')
      }
      expect(rootPower.pooledVariance).toBeCloseTo(SD * SD, 10)
      expect(pairPower.pooledVariance).toBeCloseTo(SD * SD, 10)
      const observedRoot = rate(readings.map((reading) => reading.firstPromoted))
      const observedPair = rate(readings.map((reading) => reading.pairBetter === reading.first))
      const wrongWay = rate(readings.map((reading) => reading.pairBetter === reading.second))
      console.log(
        `claim-forms power: root planned ${rootPower.powerAtMinimumEffect} observed ${observedRoot}; pairwise planned ${pairPower.powerAtMinimumEffect} observed ${observedPair}`,
      )
      expect(rootPower.adequate && pairPower.adequate).toBe(true)
      // The planned figure is itself 500 simulations; the tolerance covers both.
      expect(Math.abs(observedRoot - rootPower.powerAtMinimumEffect)).toBeLessThan(0.08)
      expect(Math.abs(observedPair - pairPower.powerAtMinimumEffect)).toBeLessThan(0.08)
      expect(wrongWay).toBe(0)
    },
    600_000,
  )

  it(
    'under a true effect on both members, the set reaches its planned power',
    async () => {
      const { plan, readings } = await simulate({
        world,
        replicates: REPLICATES,
        seed: 3000,
        test: drawn([EFFECT, EFFECT]),
        read,
      })
      const setPower = plan.contrastPower?.set
      if (!setPower || !('adequate' in setPower)) throw new Error('the plan has no set power')
      expect(setPower.pooledVariance).toBeCloseTo(0.75 * SD * SD, 10)
      expect(setPower.estimator).toEqual({ kind: 'continuous' })
      const observed = rate(readings.map((reading) => reading.setPromoted))
      console.log(
        `claim-forms power: set planned ${setPower.powerAtMinimumEffect} observed ${observed}`,
      )
      expect(setPower.adequate).toBe(true)
      expect(Math.abs(observed - setPower.powerAtMinimumEffect)).toBeLessThan(0.08)
    },
    600_000,
  )
})

describe('seeded simulation: the censored cost outcome', () => {
  const CAP = 2
  const UNITS = 40
  const REPLICATES = 400
  const outcome = {
    kind: 'cost-to-first-correct',
    correctAt: 1,
    meter: 'usd',
    capPerCell: CAP,
    minimumEffect: 0.35,
  } as const
  // On selection the child is first on 4 units, the root on 1, and 3 are
  // unordered, which gives the plan an order variance of 3.875 / 7.
  const ORDER = [1, 1, 1, 1, -1, 0, 0, 0]
  const answered: SimulatedCell = { score: 1, usd: 1 }
  const burned: SimulatedCell = { score: 0, usd: CAP }
  const world: WorldInput = {
    searchId: 'simulated-cost',
    arms: 1,
    selectionUnits: 8,
    testUnits: UNITS,
    claimForm: { outcome },
    selection: (arm, unit) => {
      const order = ORDER[unit] as number
      return (arm === 1 ? order === 1 : order === -1) ? answered : burned
    },
  }
  const read = (claim: SearchClaim) => {
    const censored = (claim.censoring ?? []).reduce((sum, entry) => sum + entry.censored, 0)
    const units = (claim.censoring ?? []).reduce((sum, entry) => sum + entry.units, 0)
    return { shipped: claim.decision === 'ship', censoredFraction: censored / units }
  }

  it(
    'keeps its level when both nodes are the same and 30 to 60 percent of runs are censored',
    async () => {
      // Each run answers correctly with probability 0.55 at a cost under the
      // cap, and otherwise burns the cap without an answer.
      const { plan, readings } = await simulate({
        world,
        replicates: REPLICATES,
        seed: 4000,
        test: (random) => () =>
          random() < 0.55 ? { score: 1, usd: 0.5 + 1.4 * random() } : { score: 0, usd: CAP + 1 },
        read,
      })
      expect(plan.form).toBe('decision')
      expect(plan.estimator).toEqual({ kind: 'binary', scale: 1 })
      const censored = readings.reduce((sum, reading) => sum + reading.censoredFraction, 0)
      const censoredFraction = censored / readings.length
      const falseShips = rate(readings.map((reading) => reading.shipped))
      console.log(
        `claim-forms cost null: false ships ${falseShips} at ${censoredFraction} censored over ${REPLICATES} replicates`,
      )
      expect(censoredFraction).toBeGreaterThan(0.3)
      expect(censoredFraction).toBeLessThan(0.6)
      expect(falseShips).toBeLessThanOrEqual(ALPHA + simulationError(ALPHA, REPLICATES))
    },
    600_000,
  )

  it(
    'reaches its planned power at the registered net share of units',
    async () => {
      // The plan's alternative from the selection order variance v = 3.875 / 7:
      // losses v / 2 - effect / 2, wins losses + effect, the rest unordered.
      const variance = 3.875 / 7
      const loss = variance / 2 - outcome.minimumEffect / 2
      const win = loss + outcome.minimumEffect
      const { plan, readings } = await simulate({
        world,
        replicates: REPLICATES,
        seed: 5000,
        test: (random) => {
          const units = Array.from({ length: UNITS }, () => {
            const draw = random()
            const first: SimulatedCell = { score: 1, usd: 0.5 + random() }
            // The slower side answers later on 7 units in 10 and burns the cap on the rest.
            const later: SimulatedCell =
              random() < 0.7 ? { score: 1, usd: (first.usd as number) + 0.1 + 0.3 * random() } : burned
            if (draw < win) return [later, first]
            if (draw < win + loss) return [first, later]
            return [burned, burned]
          })
          return (arm, unit) => (units[unit] as SimulatedCell[])[arm] as SimulatedCell
        },
        read,
      })
      const power = plan.power
      if (!('adequate' in power)) throw new Error('the plan has no power figure')
      expect(power.pooledVariance).toBeCloseTo(variance, 10)
      expect(power.minimumEffect).toBe(outcome.minimumEffect)
      const observed = rate(readings.map((reading) => reading.shipped))
      const censored = readings.reduce((sum, reading) => sum + reading.censoredFraction, 0)
      console.log(
        `claim-forms cost power: planned ${power.powerAtMinimumEffect} observed ${observed} at ${censored / readings.length} censored`,
      )
      expect(power.adequate).toBe(true)
      expect(censored / readings.length).toBeGreaterThan(0.3)
      expect(censored / readings.length).toBeLessThan(0.6)
      expect(Math.abs(observed - power.powerAtMinimumEffect)).toBeLessThan(0.08)
    },
    600_000,
  )
})

describe('the censored paired contrast', () => {
  it('reads the cost to the first correct answer and censors at the cap', () => {
    expect(
      costToFirstEvent([
        { cost: 3, event: false },
        { cost: 2, event: true },
      ]),
    ).toEqual({ time: 5, observed: true })
    // A run past the cap is cut at the cap and its late answer does not count.
    expect(
      costToFirstEvent(
        [
          { cost: 3, event: true },
          { cost: 2, event: true },
        ],
        2,
      ),
    ).toEqual({ time: 4, observed: true })
    expect(
      costToFirstEvent(
        [
          { cost: 1, event: false },
          { cost: 9, event: false },
        ],
        4,
      ),
    ).toEqual({ time: 5, observed: false })
  })

  it('orders a pair only where the data decide the order', () => {
    const contrast = censoredPairedContrast(
      [
        { time: 5, observed: true },
        { time: 5, observed: false },
        { time: 2, observed: false },
        { time: 2, observed: false },
        { time: 1, observed: true },
      ],
      [
        { time: 3, observed: true },
        { time: 5, observed: true },
        { time: 3, observed: true },
        { time: 9, observed: false },
        { time: 1, observed: false },
      ],
    )
    // Unit 3: the control stopped at 2 and the treatment answered at 3, so the
    // control may still have been first. Unit 4: neither answered.
    expect(contrast).toMatchObject({ n: 5, wins: 2, losses: 1, unordered: 2 })
    expect(contrast.netWinRate).toBeCloseTo(0.2, 12)
    expect(contrast.censoredFraction).toBeCloseTo(0.5, 12)
  })

  /** Exponential costs with rate `hazard`, cut at the cap that censors `share` of a rate-1 arm. */
  const arm = (random: () => number, pairs: number, share: number, hazard: number) =>
    Array.from({ length: pairs }, (): CensoredObservation => {
      const cap = -Math.log(share)
      const cost = -Math.log(Math.max(random(), 1e-12)) / hazard
      return cost <= cap ? { time: cost, observed: true } : { time: cap, observed: false }
    })

  it.each([0.3, 0.45, 0.6])(
    'keeps its level under a true null with %f of observations censored',
    (share) => {
      const replicates = 4000
      const random = mulberry32(Math.round(share * 1000))
      let rejections = 0
      let censored = 0
      for (let replicate = 0; replicate < replicates; replicate++) {
        const contrast = censoredPairedContrast(
          arm(random, 40, share, 1),
          arm(random, 40, share, 1),
        )
        censored += contrast.censoredFraction
        if (contrast.pValue <= ALPHA) rejections += 1
      }
      console.log(
        `censored paired contrast null: ${rejections / replicates} rejected at ${censored / replicates} censored`,
      )
      expect(censored / replicates).toBeCloseTo(share, 1)
      expect(rejections / replicates).toBeLessThanOrEqual(
        ALPHA + simulationError(ALPHA, replicates),
      )
    },
  )

  it('rejects when the treatment answers at four times the rate, at every censoring share', () => {
    for (const share of [0.3, 0.45, 0.6]) {
      const replicates = 1000
      const random = mulberry32(Math.round(share * 1000) + 7)
      let rejections = 0
      for (let replicate = 0; replicate < replicates; replicate++) {
        const contrast = censoredPairedContrast(
          arm(random, 40, share, 1),
          arm(random, 40, share, 4),
        )
        if (contrast.pValue <= ALPHA && contrast.netWinRate > 0) rejections += 1
      }
      expect(rejections / replicates).toBeGreaterThan(0.8)
    }
  })
})
