import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mulberry32 } from '../../src'
import {
  asha,
  incumbent,
  inMemoryCampaignStorage,
  type JudgeConfig,
  measureSearchTierValidity,
  openSearchLedger,
  planSearch,
  planSearchClaim,
  runOptimization,
  runSearch,
  type Scenario,
  type SearchAllocator,
  type SearchArtifactCodec,
  type SearchExecutor,
  type SearchOpening,
  type SearchPlan,
  type SearchPlanFlag,
  type SearchPlanRate,
  SearchPlanRefusedError,
  type SearchPlanReport,
  type SearchPlanRequest,
  SearchPlanUnsoundError,
  type SearchProposerPort,
  SearchRecorder,
  searchLaneRate,
  searchPilotNoise,
  searchPlanRefusal,
  storedSearchPlan,
  storedSearchPlanReport,
  surfaceNode,
  uniform,
} from '../../src/campaign'
import { openFinalEvidenceLedger } from '../../src/experiment'
import { hashCanonical } from '../../src/ledger-core'
import { runSearchCommand } from '../../src/search-command'

// The first three plans restate sizings worked through by hand; each
// assertion names the figure it reproduces. The later tests run real ledgers:
// searches through the kernel and the optimization loop, and several hundred
// screens through the allocator's own rank rule, one design finishing at a time.
vi.setConfig({ testTimeout: 600_000 })

const REVISION = 'a'.repeat(64)
const SOURCE = { uri: 'test:search-plan', revision: REVISION }

const rate = (lane: string, measured: Partial<SearchPlanRate> = {}): SearchPlanRate => ({
  lane,
  cellsPerDay: null,
  tokensPerCell: null,
  listUsdPerCell: null,
  seatPercentPerCell: null,
  boxMinutesPerCell: null,
  source: { kind: 'supplied' },
  ...measured,
})

const row = (plan: SearchPlan, id: string) => {
  const found = plan.rows.find((entry) => entry.id === id)
  if (!found) throw new Error(`the plan has no row ${id}`)
  return found
}

const flag = (plan: SearchPlan, code: SearchPlanFlag['code']) =>
  plan.flags.find((entry) => entry.code === code)

const flags = (plan: SearchPlan, code: SearchPlanFlag['code']) =>
  plan.flags.filter((entry) => entry.code === code)

function planned(plan: SearchPlan) {
  if (plan.claim.status !== 'planned') throw new Error(`the claim is ${plan.claim.status}`)
  return plan.claim
}

function simulated(plan: SearchPlan) {
  if (plan.screen.status !== 'simulated') throw new Error(`the screen is ${plan.screen.status}`)
  return plan.screen
}

const IDENTITY = {
  model: { provider: 'test', alias: 'test', unknown: 'no model' },
  agent: SOURCE,
  benchmark: { uri: 'test://tasks', revision: REVISION },
}

const tasks = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => ({
    taskId: `${prefix}${index}`,
    unitId: `${prefix}${index}`,
    source: { uri: `test://${prefix}${index}`, revision: REVISION },
  }))

function opening(input: {
  selection: number
  train: number
  test: number
  seed: number
  expansion: string
  allocation: string
  minimumEffect: number
  budget?: Partial<SearchOpening['budget']>
}): SearchOpening {
  return {
    subject: 'test/design',
    process: { name: 'search-plan-test', executionRef: SOURCE },
    artifactKind: 'prompt',
    objective: {
      metric: 'score',
      direction: 'maximize',
      judge: SOURCE,
      claim: {
        population: { id: 'search-plan-test', description: 'synthetic units' },
        samplingFrame: 'every synthetic unit',
        independentUnit: 'id',
        generalization: 'new-units',
        use: 'comparison',
        minimumEffect: input.minimumEffect,
      },
    },
    splits: {
      train: tasks('t', input.train),
      selection: tasks('s', input.selection),
      test: tasks('x', input.test),
      heldOutUnits: true,
    },
    policy: { expansion: input.expansion, allocation: input.allocation, seed: input.seed },
    budget: {
      maxUsd: null,
      maxCells: null,
      maxNodes: null,
      deadline: null,
      maxConcurrency: null,
      reservedClaimUsd: 0,
      ...input.budget,
    },
    containment: null,
    derivedFrom: null,
    identity: IDENTITY,
  }
}

const ACCOUNTING = {
  tokens: { status: 'known' as const, inputTokens: 2, outputTokens: 1, cachedTokens: 0 },
  cost: { status: 'known' as const, usd: 0, source: 'free' as const },
}

const outcome = (score: number) =>
  score > 0
    ? { status: 'passed' as const, score, metrics: { score } }
    : {
        status: 'failed' as const,
        score,
        metrics: { score },
        failure: { code: 'wrong-answer', message: 'the answer did not match the key' },
      }

/** A stable 32-bit seed from a string. */
function seedOf(text: string): number {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index++) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193)
  }
  return hash | 0
}

function normal(rng: () => number): number {
  return Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng())
}

/** Reads the blobs a recorder stored; a missing blob reads as unavailable. */
const blobs = (recorder: SearchRecorder) => (ref: Parameters<SearchRecorder['readBlob']>[0]) => {
  try {
    return recorder.readBlob(ref)
  } catch {
    return undefined
  }
}

const codec: SearchArtifactCodec<string> = {
  node: (rec, design) => surfaceNode(rec, design),
  diff: () => ({ unknown: 'not needed' }),
  load: (rec, node) => (rec.readBlob(node.artifact) as { surface: string }).surface,
}

/** One new design per expansion. */
const proposer: SearchProposerPort<string> = {
  name: 'next-design',
  kind: 'optimizer',
  source: SOURCE,
  execution: { kind: 'deterministic', source: SOURCE },
  async propose(proposal) {
    const design = `design-${proposal.expansion}`
    return {
      children: [{ artifact: design, label: design, rationale: 'the next design' }],
      accounting: ACCOUNTING,
    }
  },
}

/** Cells that pass at a seeded rate, hold their box half a minute and report 3 tokens. */
const executor = (lane: string): SearchExecutor<string> => ({
  lanes: () => [{ name: lane, capacity: 4, costCap: 'hard', cellUsd: 0 }],
  place: () => lane,
  adopt: async () => null,
  run: async (work) => {
    const passRate = work.artifact === 'design-0' ? 0.95 : 0.45
    const pass = mulberry32(seedOf(`${work.artifact}|${work.taskId}`))() < passRate
    return {
      outcome: outcome(pass ? 1 : 0),
      accounting: ACCOUNTING,
      identity: IDENTITY,
      placement: { lane: work.lane, boxId: null },
      boxMinutes: 0.5,
    }
  },
})

describe('a search plan states cost and resolution before the first cell', () => {
  it('one design against the root on 23 units: 46 cells, and an estimate, not a decision', () => {
    const input = {
      designs: 3,
      // A cell priced at 6.39 list dollars.
      tiers: [{ id: 'team', rate: rate('seat', { listUsdPerCell: 6.39 }) }],
      rungs: [],
      // A comparison run by hand tests every design whatever its power.
      claim: {
        tier: 'team',
        testUnits: 23,
        minimumEffect: 0.1,
        underpowered: 'test-every' as const,
      },
      outcome: { kind: 'binary' as const, rootPassRate: 8 / 23 },
      seed: 23,
    }
    const plan = planSearch(input)
    expect(plan.rows.map((entry) => entry.id)).toEqual(['claim'])
    // The root and three designs on every one of the 23 units, counted the same three ways.
    expect(row(plan, 'claim')).toMatchObject({
      designs: 4,
      units: 23,
      tasks: 23,
      cells: 92,
      range: { low: 4, high: 4 },
      barrier: { designs: 4, cells: 92 },
      upper: { designs: 4, cells: 92 },
    })
    expect(plan.totals.cells).toBe(92)
    expect(plan.totals.listUsd).toBeCloseTo(92 * 6.39, 6)
    expect(plan.screen).toMatchObject({ status: 'none' })
    expect(plan.funnel.surviving).toBe(3)

    // One design against the root is the 46-cell, 294-dollar comparison.
    const pair = planSearch({ ...input, designs: 1 })
    expect(pair.totals.cells).toBe(46)
    expect(pair.totals.listUsd).toBeCloseTo(293.94, 2)

    const claim = planned(plan)
    expect(claim.estimator).toEqual({ kind: 'binary', scale: 1 })
    expect(claim.variance.source).toBe('assumed')
    expect(claim).toMatchObject({ test: 'estimate', adequateFinalists: null, tested: 3 })
    expect(claim.byFinalists.map((entry) => entry.finalists)).toEqual([3, 2, 1])
    // A 10-point effect is far below what 23 units resolve at any finalist count.
    for (const entry of claim.byFinalists) {
      expect(entry.adequate).toBe(false)
      expect(entry.powerAtMinimumEffect).toBeLessThan(0.2)
    }
    const [three, , one] = claim.byFinalists
    expect(three!.unanimousUnits).toBe(7)
    expect(one!.unanimousUnits).toBe(6)
    // One contrast on 23 units resolves 39 points by the claim's own decision,
    // where the hand sizing said about 43; a 10-point effect needs 390 units.
    expect.soft(
      claim.byFinalists.map((entry) => [
        entry.powerAtMinimumEffect,
        entry.resolvableEffect,
        entry.unitsForMinimumEffect,
        entry.unitsByNormalApproximation,
      ]),
    ).toEqual([
      [0.02, 0.421875, 473, 473],
      [0.034, 0.4140625, 472, 429],
      [0.054, 0.390625, 390, 354],
    ])

    // Flagged and admitted as an estimate with an interval.
    expect(flag(plan, 'cannot-resolve')).toMatchObject({ refuses: false })
    expect(flag(plan, 'cannot-resolve')!.message).toContain('not a decision')
    expect(plan.verdict).toEqual({ status: 'admitted', refusals: [] })
    expect(searchPlanRefusal(plan)).toBeNull()
    // The setting turns the same flag into a refusal of the design, not of a limit.
    const refused = planSearch({ ...input, settings: { refuseUnresolvable: true } })
    expect(refused.verdict.status).toBe('refused')
    expect(refused.verdict.refusals).toEqual([flag(refused, 'cannot-resolve')!.message])
    const refusal = searchPlanRefusal(refused)
    expect(refusal).toBeInstanceOf(SearchPlanUnsoundError)
    expect(refusal!.code).toBe('validation')
    expect(refusal!.plan).toBe(refused)

    // Under the search kernel's rule the same test never runs: no test cell is planned.
    const kernel = planSearch({
      ...input,
      claim: { tier: 'team', testUnits: 23, minimumEffect: 0.1 },
    })
    expect(planned(kernel)).toMatchObject({ test: 'test-cannot-resolve', tested: 0 })
    expect(kernel.rows).toEqual([])
    expect(kernel.totals.cells).toBe(0)
    expect(flag(kernel, 'cannot-resolve')!.message).toContain('no test cell')
    expect(flag(kernel, 'cannot-resolve')!.message).toContain('test-cannot-resolve')

    // The same input gives the same plan.
    expect(planSearch(input)).toEqual(plan)
  })

  it('100 designs: rung by rung cells three ways, the cap dollars, the pool and the claim', () => {
    const input = {
      designs: 100,
      tiers: [{ id: 'm2', cellCap: { listUsd: 3 }, rate: rate('m2') }],
      rungs: [6, 6, 12, 24].map((units) => ({ tier: 'm2', units })),
      eta: 3,
      trainUnits: 2,
      claim: { tier: 'm2', testUnits: 40, minimumEffect: 0.1, underpowered: 'test-every' as const },
      outcome: { kind: 'binary' as const, rootPassRate: 0.5 },
      // 30 percent of units discordant in total.
      noise: { source: 'assumed' as const, pairedVariance: 0.3 },
      unusedTaskUnits: 60,
      seed: 11,
    }
    const plan = planSearch(input)
    // The hand count ranks a rung once all of it has finished: floor((d + 1) / 3) go on.
    expect(row(plan, 'root')).toMatchObject({ designs: 1, units: 50, cells: 50 })
    expect(row(plan, 'rung-0')).toMatchObject({ designs: 100, cells: 600 })
    expect(row(plan, 'rung-1').barrier).toEqual({ designs: 33, cells: 198 })
    expect(row(plan, 'rung-2').barrier).toEqual({ designs: 11, cells: 132 })
    expect(row(plan, 'rung-3').barrier).toEqual({ designs: 4, cells: 96 })
    expect(row(plan, 'feedback')).toMatchObject({ designs: 100, cells: 200 })
    expect(row(plan, 'claim')).toMatchObject({ designs: 4, cells: 160 })
    // The hand count was 1,410 cells with three designs on the top rung and no
    // train cells for the root: the fourth design adds 24 and the root 2.
    expect(plan.totals.barrier.cells).toBe(1410 + 24 + 2)
    expect(plan.pricing[0]!.listUsd).toEqual({ perCell: 3, basis: 'cap' })
    expect(plan.totals.barrier.listUsd).toBe(4230 + 3 * (24 + 2))

    // The allocator has no barrier, so it can advance every design: the upper count.
    for (const id of ['rung-1', 'rung-2', 'rung-3']) {
      expect(row(plan, id).upper.designs).toBe(100)
    }
    expect(plan.totals.upper.cells).toBe(50 + 100 * 48 + 200 + 160)
    // The expected count is the seeded simulation of the allocator's rule:
    // 33.5, 11.8 and 4.6 designs where the hand count says 33, 11 and 4.
    const expected = ['rung-1', 'rung-2', 'rung-3'].map((id) => row(plan, id))
    expect(expected.map((entry) => [entry.designs, entry.range])).toEqual([
      [33.4835, { low: 32, high: 37 }],
      [11.847, { low: 10, high: 15 }],
      [4.599, { low: 2, high: 7 }],
    ])
    expect(plan.totals.cells).toBeCloseTo(1463.441, 9)
    expect(plan.totals.listUsd).toBeCloseTo(4390.323, 9)
    expect(plan.funnel.stages.map((stage) => stage.remaining)).toEqual([33, 12, 5, 3])
    for (const entry of expected) {
      expect(entry.designs).toBeGreaterThanOrEqual(entry.range.low)
      expect(entry.designs).toBeLessThanOrEqual(entry.range.high)
      expect(entry.designs).toBeGreaterThan(entry.barrier.designs)
      expect(entry.designs).toBeLessThan(entry.upper.designs)
      expect(entry.cells).toBeCloseTo(entry.designs * entry.tasks, 9)
    }
    expect(plan.totals.cells).toBeGreaterThan(plan.totals.barrier.cells)
    expect(plan.totals.cells).toBeLessThan(plan.totals.upper.cells)
    expect(plan.totals.listUsd).toBeCloseTo(3 * plan.totals.cells, 6)
    expect(plan.designs).toMatchObject({ proposed: 100, withOwnCells: 100, finalists: 3 })
    expect(plan.designs.reachTopRung).toBe(row(plan, 'rung-3').designs)
    expect(plan.funnel.stages.map((stage) => stage.id)).toEqual([
      'rung-0',
      'rung-1',
      'rung-2',
      'finalists',
    ])
    expect(plan.funnel.surviving).toBe(3)

    // Every design on all 48 units, with nothing dropped, is 4,800 cells.
    const flat = planSearch({ ...input, rungs: [{ tier: 'm2', units: 48 }] })
    expect(row(flat, 'rung-0')).toMatchObject({ cells: 4800, upper: { designs: 100, cells: 4800 } })

    // What no lane measured is unknown, with the cells it leaves out, not zero.
    expect(plan.totals.tokens).toBeNull()
    expect(plan.totals.seatPercent).toBeNull()
    expect(plan.totals.days).toBeNull()
    expect(plan.totals.infrastructureUsd).toBeNull()
    expect(plan.totals.unknownCells).toEqual({
      tokens: plan.totals.cells,
      listUsd: 0,
      seatPercent: plan.totals.cells,
      infrastructureUsd: plan.totals.cells,
      days: plan.totals.cells,
    })
    expect(flag(plan, 'unmetered')).toMatchObject({ refuses: false })

    // 48 selection, 2 train and 40 test units against 60 unused.
    expect(plan.pool).toEqual({ needed: 90, unused: 60 })
    expect(flag(plan, 'pool-shortfall')).toMatchObject({ refuses: false })
    const short = planSearch({ ...input, settings: { refusePoolShortfall: true } })
    expect(short.verdict.status).toBe('refused')
    expect(searchPlanRefusal(short)).toBeInstanceOf(SearchPlanRefusedError)

    const claim = planned(plan)
    const one = claim.byFinalists.find((entry) => entry.finalists === 1)!
    // A 10-point effect at 30 percent discordance needs about 233 units by the
    // normal approximation, a lower bound; the claim's own decision needs 258.
    expect.soft(one.unitsByNormalApproximation).toBe(234)
    expect.soft(one.unitsForMinimumEffect).toBe(258)
    // 40 units resolve 25 points against one finalist, where the hand sizing said about 30.
    expect.soft(one.resolvableEffect).toBe(0.25)
    expect.soft(one.powerAtMinimumEffect).toBe(0.134)
    // Each finalist added divides the confidence and needs more units.
    expect.soft(
      claim.byFinalists.map((entry) => [
        entry.powerAtMinimumEffect,
        entry.resolvableEffect,
        entry.unitsForMinimumEffect,
        entry.unitsByNormalApproximation,
      ]),
    ).toEqual([
      [0.064, 0.265625, 344, 312],
      [0.09, 0.2578125, 312, 283],
      [0.134, 0.25, 258, 234],
    ])
    expect.soft(claim.power.powerAtMinimumEffect).toBe(0.064)
    expect(flag(plan, 'cannot-resolve')).toBeDefined()
    // A stated bound on the counts sizing simulates leaves the approximation alone.
    const bounded = planSearch({ ...input, settings: { sizingMaxUnits: 100 } })
    expect(planned(bounded).byFinalists.at(-1)).toMatchObject({
      unitsByNormalApproximation: 234,
      unitsForMinimumEffect: null,
    })

    // Under the kernel's rule no finalist count reaches the target, so no test cell is planned.
    const kernel = planSearch({
      ...input,
      claim: { tier: 'm2', testUnits: 40, minimumEffect: 0.1 },
    })
    expect(planned(kernel)).toMatchObject({ test: 'test-cannot-resolve', tested: 0 })
    expect(kernel.rows.some((entry) => entry.id === 'claim')).toBe(false)
    expect(kernel.totals.barrier.cells).toBe(1436 - 160)
    expect(simulated(kernel).goesToTest).toMatchObject({ probability: 0 })
    expect(simulated(kernel).ranksInFinalists!.probability).toBeGreaterThan(0)

    // The screen is a seeded simulation: a 10-point lead often does not survive it.
    const screen = simulated(plan)
    expect(screen.model).toBe('binary')
    expect(screen.byRung[0]).toBe(1)
    expect(screen.byRung).toEqual([...screen.byRung].sort((a, b) => b - a))
    expect(screen.byRung.at(-1)).toBe(screen.reachesTopRung.probability)
    expect(screen.ranksInFinalists!.probability).toBeLessThanOrEqual(
      screen.reachesTopRung.probability,
    )
    // Every planned finalist is tested, so ranking among them is going to test.
    expect(screen.goesToTest).toEqual(screen.ranksInFinalists)
    expect(screen.testRuns!.probability).toBe(1)
    // The best design is one of the 4.6 on the top rung a quarter of the time.
    expect(screen.byRung).toEqual([1, 0.5565, 0.353, 0.254])
    expect(screen.ranksInFinalists!.probability).toBe(0.2415)
    expect(screen.ranksInFinalists!.low).toBeLessThan(screen.ranksInFinalists!.probability)
    expect(screen.ranksInFinalists!.high).toBeGreaterThan(screen.ranksInFinalists!.probability)
    // A lead of 60 points survives it nearly always.
    const wide = planSearch({ ...input, claim: { ...input.claim, minimumEffect: 0.6 } })
    expect(simulated(wide).ranksInFinalists!.probability).toBeGreaterThan(0.9)

    // Random promotions are cells of the next rung, held apart from the
    // survivors, and no allocator runs them yet.
    const promoted = planSearch({ ...input, randomPromotions: [30] })
    expect(row(promoted, 'random-promotion-1')).toMatchObject({
      designs: 30,
      cells: 180,
      barrier: { designs: 30, cells: 180 },
      upper: { designs: 0, cells: 0 },
    })
    expect(promoted.funnel.partitions).toEqual([
      { id: 'random-promotion-1', from: 'rung-0', count: 30, pooling: 'never' },
    ])
    expect(promoted.funnel.surviving).toBe(3)
    expect(flag(promoted, 'planning-only')).toMatchObject({ refuses: false })
    expect(flag(plan, 'planning-only')).toBeUndefined()
  })

  it('10,000 designs: the brute-force screen is unaffordable, and over balance it is refused', async () => {
    const input = {
      designs: 10_000,
      // A cell of 218,544 tokens on a lane that runs 792 cells a day.
      tiers: [{ id: 'l1', rate: rate('plan', { cellsPerDay: 792, tokensPerCell: 218_544 }) }],
      rungs: [{ tier: 'l1', units: 6 }],
      claim: { tier: 'l1', testUnits: 0 },
      outcome: { kind: 'binary' as const, rootPassRate: 0.3 },
      limits: { days: 30 },
      seed: 3,
    }
    const plan = planSearch(input)
    // One rung holds no design back, so the three counts agree.
    expect(row(plan, 'rung-0')).toMatchObject({
      designs: 10_000,
      cells: 60_000,
      barrier: { designs: 10_000, cells: 60_000 },
      upper: { designs: 10_000, cells: 60_000 },
    })
    expect(row(plan, 'rung-0').tokens).toBe(60_000 * 218_544)
    expect(row(plan, 'rung-0').days).toBeCloseTo(75.76, 2)
    expect(Math.ceil(row(plan, 'rung-0').days!)).toBe(76)
    expect(plan.totals.cells).toBe(60_006)
    // The root's cells come before the screen's, so the days add up.
    expect(plan.totals.days).toBeCloseTo(60_006 / 792, 9)
    expect(plan.claim).toMatchObject({ status: 'none' })
    // 30 days of the lane is 23,760 cells: the root's 6 and 3,959 designs.
    expect(flag(plan, 'unaffordable')).toMatchObject({ refuses: false })
    expect(plan.designs.withOwnCells).toBe(3959)
    expect(plan.verdict.status).toBe('admitted')
    const strict = planSearch({ ...input, settings: { refuseUnaffordable: true } })
    expect(strict.verdict.status).toBe('refused')
    expect(searchPlanRefusal(strict)).toBeInstanceOf(SearchPlanRefusedError)
    // One slot of the lane runs 132 cells a day.
    const slot = planSearch({
      ...input,
      tiers: [{ id: 'l1', rate: rate('slot', { cellsPerDay: 132 }) }],
    })
    expect(row(slot, 'rung-0').days).toBeCloseTo(454.5, 1)
    // A cell the kernel retries twice is priced at three attempts.
    const retried = planSearch({ ...input, attemptsPerCell: 3 })
    expect(row(retried, 'rung-0')).toMatchObject({ cells: 60_000, tokens: 3 * 60_000 * 218_544 })
    expect(row(retried, 'rung-0').days).toBeCloseTo((3 * 60_000) / 792, 9)

    // A limit no rate can be held against is flagged, and refused under the same setting.
    const unrated = { ...input, tiers: [{ id: 'l1', rate: rate('plan') }] }
    expect(flag(planSearch(unrated), 'limit-unchecked')).toMatchObject({ refuses: false })
    expect(flag(planSearch(unrated), 'unaffordable')).toBeUndefined()
    expect(planSearch({ ...unrated, settings: { refuseUnaffordable: true } }).verdict.status).toBe(
      'refused',
    )
    // The header's cell limit caps the most the search can allocate, and the cost with it.
    const capped = planSearch({ ...input, limits: { cells: 600 } })
    expect(capped.totals.cells).toBe(60_006)
    expect(capped.totals.upper).toMatchObject({ cells: 600, tokens: 600 * 218_544 })
    expect(flag(capped, 'unaffordable')!.message).toContain('cells')
    expect(capped.designs.withOwnCells).toBe(99)

    // A cell that holds a team costs 2.91 to 10.36 dollars at list price.
    for (const [listUsdPerCell, dollars] of [
      [2.91, 29_100],
      [10.36, 103_600],
    ] as const) {
      const team = planSearch({
        ...input,
        tiers: [{ id: 'l1', rate: rate('team', { listUsdPerCell }) }],
        rungs: [{ tier: 'l1', units: 1 }],
        limits: {},
      })
      expect(row(team, 'rung-0').listUsd).toBeCloseTo(dollars, 4)
    }

    // Infrastructure dollars over the stated balance refuse the plan by default.
    const metered = { ...input, limits: {}, infrastructure: { usdPerCell: 1, balanceUsd: 5000 } }
    const over = planSearch(metered)
    expect(over.totals.infrastructureUsd).toBe(60_006)
    expect(flag(over, 'over-balance')).toMatchObject({ refuses: true })
    expect(over.verdict.status).toBe('refused')
    expect(over.designs.withOwnCells).toBe(832)
    const unstated = planSearch({ ...input, limits: {}, infrastructure: { usdPerCell: 1 } })
    expect(flag(unstated, 'balance-unknown')).toMatchObject({ refuses: false })
    // A balance no price can be held against is refused too: unknown is not zero.
    const unpriced = planSearch({ ...input, limits: {}, infrastructure: { balanceUsd: 5000 } })
    expect(unpriced.totals.infrastructureUsd).toBeNull()
    expect(flag(unpriced, 'balance-unchecked')).toMatchObject({ refuses: true })
    expect(unpriced.verdict.status).toBe('refused')
    // Box minutes a lane measured are priced by the minute.
    const boxed = planSearch({
      ...input,
      limits: {},
      tiers: [{ id: 'l1', rate: rate('plan', { boxMinutesPerCell: 4 }) }],
      infrastructure: { usdPerBoxMinute: 0.01, balanceUsd: 5000 },
    })
    expect(boxed.totals.infrastructureUsd).toBeCloseTo(60_006 * 0.04, 6)
    expect(boxed.verdict.status).toBe('admitted')
    // A check on a host other work shares is refused by default.
    const shared = { ...input, limits: {}, check: { hostMinutesPerCell: 2, sharedHost: true } }
    expect(planSearch(shared).totals.checkHostMinutes).toBe(2 * 60_006)
    expect(flag(planSearch(shared), 'check-on-shared-host')).toMatchObject({ refuses: true })
    expect(searchPlanRefusal(planSearch(shared))).toBeInstanceOf(SearchPlanRefusedError)
    expect(
      planSearch({ ...shared, settings: { refuseSharedCheckHost: false } }).verdict.status,
    ).toBe('admitted')

    // The refusal happens where the search opens, before anything is appended.
    const storage = inMemoryCampaignStorage()
    const ledger = openSearchLedger({
      path: '/over/ledger.jsonl',
      searchId: 'over',
      store: storage,
    })
    const request: SearchPlanRequest = {
      designs: 10_000,
      allocation: uniform(),
      tiers: metered.tiers,
      outcome: metered.outcome,
      infrastructure: metered.infrastructure,
      onWarning: () => {},
    }
    const header = opening({
      selection: 6,
      train: 0,
      test: 0,
      seed: 3,
      expansion: 'incumbent',
      allocation: 'uniform',
      minimumEffect: 0.1,
    })
    const refusal = await SearchRecorder.open({ ledger, storage, plan: request }, header).then(
      () => null,
      (error: unknown) => error,
    )
    expect(refusal).toBeInstanceOf(SearchPlanRefusedError)
    expect((refusal as SearchPlanRefusedError).code).toBe('limit_exceeded')
    expect((refusal as SearchPlanRefusedError).plan.totals.infrastructureUsd).toBe(60_006)
    expect((await ledger.state()).header).toBeNull()

    // A plan for another allocator than the header names is not a plan of this search.
    await expect(
      SearchRecorder.open(
        { ledger, storage, plan: { ...request, allocation: asha({ units: 6, eta: 3 }) } },
        header,
      ),
    ).rejects.toThrow(/the search's header names uniform/)
    expect((await ledger.state()).header).toBeNull()

    // With the protection off the same search opens, flagged, with its plan in the header.
    const warned: SearchPlanFlag[] = []
    const recorder = await SearchRecorder.open(
      {
        ledger,
        storage,
        plan: {
          ...request,
          settings: { refuseOverBalance: false },
          onWarning: (entry) => warned.push(entry),
        },
      },
      header,
    )
    const stored = storedSearchPlan(await recorder.state(), blobs(recorder))
    expect(stored!.verdict.status).toBe('admitted')
    expect(flag(stored!, 'over-balance')).toMatchObject({ refuses: false })
    expect(warned.map((entry) => entry.code)).toContain('over-balance')
    // The single tier is the claim's own, so nothing is selected on a proxy.
    expect(warned.map((entry) => entry.code)).not.toContain('selection-on-unvalidated-tier')

    // The header's own cell limit is the plan's: it caps the spend the balance is held against.
    const cappedStorage = inMemoryCampaignStorage()
    const cappedRecorder = await SearchRecorder.open(
      {
        ledger: openSearchLedger({
          path: '/capped/ledger.jsonl',
          searchId: 'capped',
          store: cappedStorage,
        }),
        storage: cappedStorage,
        plan: request,
      },
      { ...header, budget: { ...header.budget, maxCells: 600, maxNodes: 101 } },
    )
    const cappedPlan = storedSearchPlan(await cappedRecorder.state(), blobs(cappedRecorder))!
    expect(cappedPlan.input.limits).toMatchObject({ cells: 600, nodes: 101 })
    expect(cappedPlan.totals.upper.infrastructureUsd).toBe(600)
    expect(flag(cappedPlan, 'over-balance')).toBeUndefined()
    expect(flags(cappedPlan, 'unaffordable').map((entry) => entry.message)).toEqual([
      expect.stringContaining('cells'),
      expect.stringContaining('10001 nodes against a limit of 101'),
    ])
  })

  it('a refused plan reserves no sealed unit and appends nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'search-plan-sealed-'))
    try {
      const evidence = openFinalEvidenceLedger({ path: join(dir, 'evidence.jsonl') })
      const ledger = openSearchLedger({
        path: join(dir, 'search', 'ledger.jsonl'),
        searchId: 'sealed',
      })
      const header = opening({
        selection: 6,
        train: 2,
        test: 20,
        seed: 5,
        expansion: 'incumbent',
        allocation: 'uniform',
        minimumEffect: 0.3,
      })
      const scenario = (task: { taskId: string }) => ({ id: task.taskId, kind: 'fixture' })
      const finalEvidence = {
        policy: {
          ledger: evidence,
          requestId: 'sealed',
          evaluatorDigest: hashCanonical('search-plan-evaluator'),
        },
        finalScenarios: header.splits.test.map(scenario),
        developmentScenarios: [...header.splits.train, ...header.splits.selection].map(scenario),
      }
      const plan: SearchPlanRequest = {
        designs: 50,
        allocation: uniform(),
        tiers: [{ id: 'cell', rate: rate('lane'), infrastructureUsdPerCell: 2 }],
        outcome: { kind: 'binary', rootPassRate: 0.5 },
        infrastructure: { balanceUsd: 100 },
        onWarning: () => {},
      }
      const reserved = async () => {
        const journal = await evidence.read()
        if (!journal.succeeded) throw new Error(journal.error.message)
        return journal.value
      }

      const refusal = await SearchRecorder.open({ ledger, finalEvidence, plan }, header).then(
        () => null,
        (error: unknown) => error,
      )
      expect(refusal).toBeInstanceOf(SearchPlanRefusedError)
      // Neither journal holds anything: the plan was refused before the reservation.
      expect((await ledger.state()).header).toBeNull()
      expect(await reserved()).toEqual([])

      // With the protection off the same search opens, reserves its test units and stores the plan.
      const admitted = { ...plan, settings: { refuseOverBalance: false } }
      const recorder = await SearchRecorder.open({ ledger, finalEvidence, plan: admitted }, header)
      const state = await recorder.state()
      expect(state.header!.finalEvidence).toMatchObject({ requestId: 'sealed' })
      expect(state.header!.artifacts.map((artifact) => artifact.role)).toEqual(['search-plan'])
      expect(await reserved()).toHaveLength(1)
      expect(storedSearchPlan(state, blobs(recorder))!.verdict.status).toBe('admitted')

      // Opening it again keeps the header, the plan it opened with and the one reservation.
      const again = await SearchRecorder.open({ ledger, finalEvidence, plan }, header)
      expect((await again.state()).header).toEqual(state.header)
      expect(await reserved()).toHaveLength(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a claim on 14 units with 3 finalists cannot resolve', () => {
    const input = {
      designs: 9,
      tiers: [{ id: 'cell', rate: rate('lane') }],
      rungs: [{ tier: 'cell', units: 12 }],
      claim: { tier: 'cell', testUnits: 14, finalists: 3, minimumEffect: 0.3 },
      outcome: { kind: 'binary' as const, rootPassRate: 0.3 },
      seed: 14,
    }
    const plan = planSearch(input)
    const claim = planned(plan)
    const three = claim.byFinalists[0]!
    expect(three.finalists).toBe(3)
    // Bonferroni over 3 finalists needs 7 units all one way out of the 14.
    expect(three.confidence).toBeCloseTo(1 - 0.05 / 3, 12)
    expect(three.unanimousUnits).toBe(7)
    // Power at a 30-point effect is 0.14, where the hand sizing said about 0.1,
    // and no effect below 50 points reaches 0.8 at any finalist count.
    expect.soft(
      claim.byFinalists.map((entry) => [
        entry.powerAtMinimumEffect,
        entry.resolvableEffect,
        entry.unitsForMinimumEffect,
        entry.unitsByNormalApproximation,
      ]),
    ).toEqual([
      [0.136, 0.5703125, 52, 47],
      [0.108, 0.5859375, 47, 42],
      [0.232, 0.5078125, 39, 35],
    ])
    expect(three.adequate).toBe(false)
    // The kernel's claim will therefore run no test cell: the plan counts none.
    expect(claim).toMatchObject({ test: 'test-cannot-resolve', adequateFinalists: null, tested: 0 })
    expect(plan.rows.map((entry) => entry.id)).toEqual(['root', 'rung-0'])
    expect(flag(plan, 'cannot-resolve')).toMatchObject({ refuses: false })
    expect(flag(plan, 'cannot-resolve')!.message).toContain('will run no test cell')
    expect(flag(plan, 'cannot-resolve')!.message).toContain('test-cannot-resolve')
    // The best design can rank among the finalists and still never be tested.
    expect(simulated(plan).ranksInFinalists!.probability).toBeGreaterThan(0.3)
    expect(simulated(plan).goesToTest).toMatchObject({ probability: 0 })
    const refused = planSearch({ ...input, settings: { refuseUnresolvable: true } })
    expect(refused.verdict.status).toBe('refused')
    expect(searchPlanRefusal(refused)).toBeInstanceOf(SearchPlanUnsoundError)

    // 200 units resolve the same 30 points with all three finalists.
    const enough = planSearch({ ...input, claim: { ...input.claim, testUnits: 200 } })
    expect(planned(enough)).toMatchObject({ test: 'run', adequateFinalists: 3, tested: 3 })
    // At most the root and three finalists on every test unit. The claim tests
    // only designs that beat the root on the top rung, so it expects fewer.
    const claimRow = row(enough, 'claim')
    expect(claimRow).toMatchObject({
      barrier: { designs: 4, cells: 800 },
      upper: { designs: 4, cells: 800 },
    })
    // 3.38 nodes as expected: in 1 screen of 21 no design beats the root and
    // the claim runs no test cell, so the range reaches 0.
    expect(claimRow).toMatchObject({ designs: 3.378, range: { low: 0, high: 4 } })
    expect(claimRow.cells).toBeCloseTo(200 * 3.378, 9)
    const runs = simulated(enough).testRuns!
    expect(runs.probability).toBe(0.9525)
    expect(runs.probability).toBeGreaterThanOrEqual(simulated(enough).goesToTest!.probability)
    expect(flag(enough, 'cannot-resolve')).toBeUndefined()
    expect(simulated(enough).goesToTest).toEqual(simulated(enough).ranksInFinalists)

    // Between the two, fewer finalists reach the target than the claim may test:
    // the claim tests that many, and the plan counts their cells only.
    const between = [30, 34, 38, 42, 46, 50, 56, 62, 70]
      .map((testUnits) => planSearch({ ...input, claim: { ...input.claim, testUnits } }))
      .find((candidate) => {
        const adequate = planned(candidate).adequateFinalists
        return adequate !== null && adequate < 3
      })
    expect(between).toBeDefined()
    const fewer = planned(between!)
    expect(fewer).toMatchObject({ test: 'run', tested: fewer.adequateFinalists })
    expect(row(between!, 'claim').upper.cells).toBe((1 + fewer.tested) * fewer.testUnits)
    expect(flag(between!, 'cannot-resolve')!.message).toContain('so the claim tests')
    // That is a claim that resolves, so the refusal setting leaves it alone.
    const admitted = planSearch({
      ...input,
      claim: { ...input.claim, testUnits: fewer.testUnits },
      settings: { refuseUnresolvable: true },
    })
    expect(admitted.verdict.status).toBe('admitted')

    // A search with a test split and no selection split never makes its claim.
    const unselected = planSearch({
      ...input,
      rungs: [],
      designs: 2,
      claim: { ...input.claim, notRun: 'the search has no selection split' },
    })
    expect(unselected.claim).toMatchObject({ status: 'none' })
    expect(flag(unselected, 'cannot-resolve')!.message).toContain('no selection split')
  })

  it('a continuous claim is planned from a noise record, at the repetitions it was measured at', () => {
    const input = {
      designs: 6,
      tiers: [{ id: 'cell', rate: rate('lane') }],
      rungs: [{ tier: 'cell', units: 8, tasks: 16 }],
      claim: { tier: 'cell', testUnits: 40, testTasks: 80, minimumEffect: 0.2 },
      outcome: { kind: 'continuous' as const },
      repetitions: 2,
      seed: 31,
    }
    // Without a record a continuous outcome has no variance to assume.
    const bare = planSearch(input)
    expect(bare.claim).toMatchObject({ status: 'unknown' })
    expect(bare.screen).toMatchObject({ status: 'unknown' })
    expect(flag(bare, 'cannot-resolve')).toMatchObject({ refuses: false })
    // Cells count tasks and repetitions: 6 designs on 16 tasks twice.
    expect(row(bare, 'rung-0')).toMatchObject({ designs: 6, units: 8, tasks: 16, cells: 192 })
    expect(row(bare, 'root')).toMatchObject({ cells: 32 })

    const noise = { source: 'noise-floor' as const, pairedVariance: 0.09, repetitions: 2 }
    const plan = planSearch({ ...input, noise })
    const claim = planned(plan)
    expect(claim.estimator).toEqual({ kind: 'continuous' })
    expect(claim.variance).toEqual({ value: 0.09, source: 'noise-floor' })
    // 0.2 against a standard deviation of 0.3 on 40 units resolves with all three finalists.
    expect(claim).toMatchObject({ test: 'run', adequateFinalists: 3, tested: 3 })
    expect(row(plan, 'claim')).toMatchObject({
      units: 40,
      tasks: 80,
      upper: { designs: 4, cells: 640 },
    })
    expect(row(plan, 'claim').cells).toBeCloseTo(160 * row(plan, 'claim').designs, 9)
    const three = claim.byFinalists[0]!
    expect(three.resolvableEffect).toBeLessThan(0.2)
    // The claim's own decision needs at least what the normal approximation gives.
    expect(three.unitsForMinimumEffect).toBeGreaterThanOrEqual(three.unitsByNormalApproximation!)
    expect(three.unitsForMinimumEffect).toBeLessThanOrEqual(40)
    expect(simulated(plan).model).toBe('continuous')

    // A record measured at four repetitions is twice as noisy at two.
    const scaled = planSearch({ ...input, noise: { ...noise, repetitions: 4 } })
    expect(planned(scaled).variance.value).toBeCloseTo(0.18, 12)
    // One measured at one repetition is not assumed to improve.
    const single = planSearch({ ...input, noise: { ...noise, repetitions: 1 } })
    expect(planned(single).variance.value).toBe(0.09)
    // A binary outcome at two repetitions is a mean, so the claim is continuous.
    const repeated = planSearch({
      ...input,
      outcome: { kind: 'binary', rootPassRate: 0.5 },
    })
    expect(planned(repeated).estimator).toEqual({ kind: 'continuous' })
  })

  it('selection on a tier needs a validity record: spread at equal cost and rank agreement', async () => {
    const rng = mulberry32(41)
    const designs = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, index) => {
        const quality = rng()
        return {
          design: `${prefix}${index}`,
          score: quality + 0.1 * normal(rng),
          nextScore: quality + 0.1 * normal(rng),
        }
      })
    const spread = {
      better: {
        design: 'known-better',
        scores: Array.from({ length: 20 }, () => 0.7 + 0.1 * normal(rng)),
        usdPerCell: 3,
      },
      worse: {
        design: 'known-worse',
        scores: Array.from({ length: 20 }, () => 0.4 + 0.1 * normal(rng)),
        usdPerCell: 3,
      },
    }
    const calibration = designs('calibration-', 6)
    const measurements = {
      tier: 'cheap',
      direction: 'maximize' as const,
      spread,
      next: { tier: 'full', calibration, promoted: designs('promoted-', 40) },
      rules: { maxCostRatio: 1.25, seed: 5 },
    }
    const record = await measureSearchTierValidity(measurements)
    expect(record.spread).toMatchObject({ shown: true, units: 20, costRatio: 1, equalCost: true })
    expect(record.spread.low).toBeGreaterThan(0)
    expect(record.rankAgreement).toMatchObject({
      nextTier: 'full',
      promoted: 40,
      minPromoted: 30,
      statistic: 'spearman',
      label: 'predicts',
      predicts: 'higher',
    })
    expect(record.rankAgreement!.estimate).toBeGreaterThan(0.6)
    expect(record.valid).toBe(true)
    expect(record.reasons).toEqual([])

    // Twelve promoted designs are below the 30 the agreement is tested on.
    const thin = await measureSearchTierValidity({
      tier: 'cheap',
      direction: 'maximize',
      spread,
      next: { tier: 'full', calibration, promoted: designs('few-', 12) },
    })
    expect(thin.rankAgreement).toMatchObject({
      label: 'insufficient',
      reason: 'below-minimum-count',
    })
    expect(thin.valid).toBe(false)
    // A tier that cannot tell the two known designs apart is not valid either.
    const flatScores = Array.from({ length: 20 }, () => 0.5 + 0.1 * normal(rng))
    const blind = await measureSearchTierValidity({
      tier: 'cheap',
      direction: 'maximize',
      spread: {
        better: { design: 'known-better', scores: flatScores, usdPerCell: 3 },
        worse: { design: 'known-worse', scores: [...flatScores].reverse(), usdPerCell: 3 },
      },
    })
    expect(blind.spread.shown).toBe(false)
    expect(blind.valid).toBe(false)
    // A spread measured at unknown cost was not shown at equal cost.
    const uncosted = await measureSearchTierValidity({
      tier: 'cheap',
      direction: 'maximize',
      spread: {
        better: { design: 'known-better', scores: spread.better.scores },
        worse: { design: 'known-worse', scores: spread.worse.scores },
      },
    })
    expect(uncosted.spread).toMatchObject({ shown: true, costRatio: null, equalCost: false })
    expect(uncosted.valid).toBe(false)
    expect(uncosted.reasons.join(' ')).toContain('equal cost is not shown')
    // Nor one whose two designs cost further apart than the rule allows.
    const lopsided = await measureSearchTierValidity({
      tier: 'cheap',
      direction: 'maximize',
      spread: { better: { ...spread.better, usdPerCell: 6 }, worse: spread.worse },
      rules: { maxCostRatio: 1.25 },
    })
    expect(lopsided.spread).toMatchObject({ costRatio: 2, equalCost: false })
    expect(lopsided.valid).toBe(false)

    const input = {
      designs: 30,
      tiers: [
        { id: 'cheap', rate: rate('cheap') },
        { id: 'full', rate: rate('full') },
      ],
      rungs: [
        { tier: 'cheap', units: 6 },
        { tier: 'full', units: 6 },
      ],
      claim: { tier: 'full', testUnits: 0 },
      outcome: { kind: 'continuous' as const },
      seed: 1,
    }
    const gap = (validity: Parameters<typeof planSearch>[0]['tiers'][number]['validity']) =>
      flag(
        planSearch({ ...input, tiers: [{ ...input.tiers[0]!, validity }, input.tiers[1]!] }),
        'selection-on-unvalidated-tier',
      )?.message
    // Without a record the selection is recorded and warned, not refused.
    const bare = planSearch(input)
    expect(flag(bare, 'selection-on-unvalidated-tier')).toMatchObject({ refuses: false })
    expect(gap(undefined)).toContain('tier cheap has no validity record')
    // The claim's tier is the reference the others are held against: it needs no record.
    expect(gap(undefined)).not.toContain('tier full')
    expect(bare.verdict.status).toBe('admitted')
    expect(row(bare, 'root:cheap').cells).toBe(6)
    expect(row(bare, 'root:full').cells).toBe(6)
    // No allocator assigns a rung to a cell size yet.
    expect(flag(bare, 'planning-only')!.message).toContain('rungs on 2 tiers')
    // Refusing it is a setting, and a refusal of the design.
    const refused = planSearch({ ...input, settings: { refuseUnvalidatedSelection: true } })
    expect(refused.verdict.status).toBe('refused')
    expect(searchPlanRefusal(refused)).toBeInstanceOf(SearchPlanUnsoundError)

    // A record covers the selection only when every condition holds.
    const spreadOnly = await measureSearchTierValidity({
      tier: 'cheap',
      direction: 'maximize',
      spread,
    })
    expect(spreadOnly).toMatchObject({ rankAgreement: null, valid: true })
    expect(gap(spreadOnly)).toContain('has no rank agreement with tier full')
    expect(gap({ ...record, tier: 'other' })).toContain('carries the record of tier other')
    expect(gap(thin)).toContain('has a record that is not valid')
    expect(gap(uncosted)).toContain('equal cost is not shown')
    expect(
      gap({ ...record, rankAgreement: { ...record.rankAgreement!, nextTier: 'elsewhere' } }),
    ).toContain('not with tier full')
    const stricter = planSearch({
      ...input,
      tiers: [{ ...input.tiers[0]!, validity: record }, input.tiers[1]!],
      settings: { tierMinPromoted: 50 },
    })
    expect(flag(stricter, 'selection-on-unvalidated-tier')!.message).toContain(
      '40 promoted designs, below 50',
    )
    expect(gap(record)).toBeUndefined()
    const validated = planSearch({
      ...input,
      tiers: [{ ...input.tiers[0]!, validity: record }, input.tiers[1]!],
      settings: { refuseUnvalidatedSelection: true },
    })
    expect(validated.verdict.status).toBe('admitted')

    // A search can hand over the raw measurements: the record is made where it opens.
    const storage = inMemoryCampaignStorage()
    const allocation = asha({ units: 6, eta: 3, trainUnits: 0 })
    const recorder = await SearchRecorder.open(
      {
        ledger: openSearchLedger({
          path: '/tiers/ledger.jsonl',
          searchId: 'tiers',
          store: storage,
        }),
        storage,
        plan: {
          designs: 30,
          allocation,
          tiers: [
            { id: 'cheap', rate: rate('cheap'), validity: measurements },
            { id: 'full', rate: rate('full') },
          ],
          rungTiers: ['cheap', 'full'],
          claim: { tier: 'full' },
          outcome: { kind: 'continuous' },
          settings: { refuseUnvalidatedSelection: true },
          onWarning: () => {},
        },
      },
      opening({
        selection: 12,
        train: 0,
        test: 0,
        seed: 1,
        expansion: 'incumbent',
        allocation: allocation.name,
        minimumEffect: 0.1,
      }),
    )
    const stored = storedSearchPlan(await recorder.state(), blobs(recorder))!
    expect(stored.input.rungs).toEqual([
      { tier: 'cheap', units: 6, tasks: 6 },
      { tier: 'full', units: 6, tasks: 6 },
    ])
    expect(stored.input.tiers[0]!.validity).toEqual(record)
    expect(flag(stored, 'selection-on-unvalidated-tier')).toBeUndefined()
  })
})

describe('a search stores its plan when it opens and reports against it when it closes', () => {
  it('a kernel search yields a planned-against-realized report', async () => {
    const storage = inMemoryCampaignStorage()
    let clock = Date.parse('2026-11-02T00:00:00Z')
    const policy = incumbent()
    const allocation = asha({ units: 6, eta: 3, trainUnits: 2 })
    const header = opening({
      selection: 12,
      train: 2,
      test: 24,
      seed: 7,
      expansion: policy.name,
      allocation: allocation.name,
      minimumEffect: 0.5,
    })
    const request: SearchPlanRequest = {
      designs: 9,
      allocation,
      tiers: [
        {
          id: 'cell',
          rate: rate('test', { tokensPerCell: 3, cellsPerDay: 5000, boxMinutesPerCell: 0.5 }),
        },
      ],
      outcome: { kind: 'binary', rootPassRate: 0.45 },
      infrastructure: { usdPerBoxMinute: 0.02, balanceUsd: 100 },
      onWarning: () => {},
    }
    const ledger = openSearchLedger({
      path: '/plan/ledger.jsonl',
      searchId: 'planned',
      store: storage,
    })
    const options = { ledger, storage, now: () => (clock += 1000), plan: request }
    const recorder = await SearchRecorder.open(options, header)
    const read = blobs(recorder)

    // The plan is in the header before any node or cell exists.
    const opened = await recorder.state()
    expect(opened.audit.eventCount).toBe(1)
    expect(opened.header!.artifacts.map((artifact) => artifact.role)).toEqual(['search-plan'])
    const plan = storedSearchPlan(opened, read)!
    expect(plan.kind).toBe('search-plan')
    // The rungs, the reduction factor and the feedback come from the allocator;
    // the test units, the minimum effect and the seed from the header.
    expect(plan.input.rungs).toEqual([
      { tier: 'cell', units: 6, tasks: 6 },
      { tier: 'cell', units: 6, tasks: 6 },
    ])
    expect(plan.input).toMatchObject({ eta: 3, trainUnits: 2, trainTasks: 2, repetitions: 1 })
    expect(plan.input.claim).toEqual({
      tier: 'cell',
      testUnits: 24,
      testTasks: 24,
      finalists: 3,
      minimumEffect: 0.5,
      // The header names no claim form and reserves no final evidence, so the
      // claim estimates when it cannot decide.
      underpowered: 'estimate',
      notRun: null,
    })
    expect(plan.input.seed).toBe(7)
    expect(row(plan, 'root').cells).toBe(14)
    expect(row(plan, 'rung-0')).toMatchObject({ designs: 9, cells: 54 })
    // The allocator's rule advances 2.98 designs as expected, between 2 and 5.
    expect(row(plan, 'rung-1')).toMatchObject({
      designs: 2.981,
      range: { low: 2, high: 5 },
      barrier: { designs: 3, cells: 18 },
      upper: { designs: 9, cells: 54 },
    })
    expect(row(plan, 'feedback').cells).toBe(18)
    // A 50-point effect on 24 units resolves, so the claim's test is planned:
    // at most the root and 3 finalists, fewer when fewer designs beat the root.
    expect(planned(plan)).toMatchObject({ test: 'run', adequateFinalists: 3, tested: 3 })
    expect(row(plan, 'claim').upper).toEqual({ designs: 4, cells: 96 })
    expect(row(plan, 'claim').cells).toBeCloseTo(24 * row(plan, 'claim').designs, 9)
    expect(simulated(plan).reachesTopRung.probability).toBe(0.9935)

    const result = await runSearch({
      recorder,
      root: 'baseline',
      codec,
      policy,
      allocation,
      proposer,
      executor: executor('test'),
      maxExpansions: 9,
    })
    expect(result.state.closed).not.toBeNull()

    const report = storedSearchPlanReport(result.state, read) as SearchPlanReport
    expect(result.state.closed!.artifacts.map((artifact) => artifact.role)).toEqual([
      'search-plan-report',
    ])
    expect(report.kind).toBe('search-plan-report')
    expect(report.searchId).toBe('planned')
    expect(report.closing!.reason).toBe(result.reason)
    const reported = (id: string) => report.rows.find((entry) => entry.id === id)!
    // Rows the plan fixes are realized exactly, on the planned lane.
    expect(reported('root')).toEqual({
      id: 'root',
      planned: { designs: 1, cells: 14, low: 1, high: 1, upperCells: 14, lane: 'test' },
      realized: { designs: 1, cells: 14, settled: 14, cancelled: 0, lanes: ['test'] },
    })
    expect(reported('rung-0')).toEqual({
      id: 'rung-0',
      planned: { designs: 9, cells: 54, low: 9, high: 9, upperCells: 54, lane: 'test' },
      realized: { designs: 9, cells: 54, settled: 54, cancelled: 0, lanes: ['test'] },
    })
    expect(reported('feedback').planned).toMatchObject({ designs: 9, cells: 18 })
    expect(reported('feedback').realized.cells).toBe(18)
    // The second rung depends on the ranks: each design there ran the 6 added
    // units, and the count is held against the range the plan simulated.
    const second = reported('rung-1')
    expect(second.planned).toMatchObject({
      designs: row(plan, 'rung-1').designs,
      low: row(plan, 'rung-1').range.low,
      high: row(plan, 'rung-1').range.high,
      upperCells: 54,
    })
    expect(second.realized.designs).toBeGreaterThanOrEqual(1)
    expect(second.realized.cells).toBe(6 * second.realized.designs)
    expect(report.deviations.some((line) => line.startsWith('rung-1:'))).toBe(
      second.realized.designs < second.planned.low || second.realized.designs > second.planned.high,
    )
    for (const id of ['root', 'rung-0', 'feedback']) {
      expect(report.deviations.some((line) => line.startsWith(`${id}:`))).toBe(false)
    }
    expect(report.totals.cells).toEqual({
      planned: plan.totals.cells,
      upper: plan.totals.upper.cells,
      realized: result.state.audit.cells.allocated,
    })
    expect(report.rows.reduce((sum, entry) => sum + entry.realized.cells, 0)).toBe(
      report.totals.cells.realized,
    )
    // Every cell reported 3 tokens, the rate the plan was priced at.
    expect(report.totals.tokens.planned).toBeCloseTo(3 * plan.totals.cells, 9)
    expect(report.totals.tokens).toMatchObject({
      realized: 3 * result.state.audit.cells.settled,
      unknownCells: 0,
    })
    expect(report.totals.days.planned).toBeCloseTo(plan.totals.cells / 5000, 9)
    expect(report.totals.days.realized).toBeGreaterThan(0)
    // Every cell held its box half a minute, at 2 cents a minute.
    expect(report.totals.infrastructureUsd.planned).toBeCloseTo(0.01 * plan.totals.cells, 9)
    expect(report.totals.infrastructureUsd.boxMinutes).toBe(0.5 * result.state.audit.cells.settled)
    expect(report.totals.infrastructureUsd.realized).toBeCloseTo(
      0.01 * result.state.audit.cells.settled,
      9,
    )
    expect(report.totals.infrastructureUsd.unknownCells).toBe(0)
    // The ledger records no seat window: unknown, not zero.
    expect(report.totals.seatPercent.realized).toBeNull()
    expect(report.designs).toEqual({ planned: 9, realized: 9 })
    // The claim as planned against the claim the kernel made.
    const tested = result.claim!.finalists.filter((finalist) => finalist.test !== null).length
    expect(report.claim.planned).toMatchObject({ test: 'run', tested: 3 })
    expect(report.claim.realized).toMatchObject({ decision: result.claim!.decision, tested })
    const claimed = reported('claim')
    expect(claimed.realized.cells).toBe(tested === 0 ? 0 : 24 * (1 + tested))
    expect(claimed.planned).toMatchObject({
      low: row(plan, 'claim').range.low,
      high: row(plan, 'claim').range.high,
      upperCells: 96,
    })
    // The claim tests fewer than 3 only when fewer beat the root, which the
    // plan's range holds; outside it the count is a departure.
    expect(report.deviations.some((line) => line.includes('finalists tested against'))).toBe(false)
    const outside =
      claimed.realized.designs < claimed.planned.low ||
      claimed.realized.designs > claimed.planned.high
    expect(
      report.deviations.some((line) => /^claim: \d+ (cells on|designs measured)/.test(line)),
    ).toBe(outside)

    // Opening the closed search again keeps the plan it opened with.
    const again = await SearchRecorder.open(options, header)
    expect((await again.state()).header!.artifacts).toHaveLength(1)
    expect(storedSearchPlan(await again.state(), read)).toEqual(plan)

    // The next search reads its rate and its noise from this ledger.
    const earlier = await recorder.state()
    const measured = searchLaneRate(earlier, 'test', { seatPercentPerCell: 0.02 })
    expect(measured).toMatchObject({
      lane: 'test',
      tokensPerCell: 3,
      listUsdPerCell: 0,
      seatPercentPerCell: 0.02,
      boxMinutesPerCell: 0.5,
      source: { kind: 'ledger', searchId: 'planned', cells: earlier.audit.cells.settled },
    })
    expect(measured.cellsPerDay).toBeGreaterThan(0)
    expect(searchLaneRate(earlier, 'elsewhere')).toMatchObject({
      tokensPerCell: null,
      boxMinutesPerCell: null,
    })
    const pilot = searchPilotNoise(earlier)!
    expect(pilot).toMatchObject({ source: 'pilot', units: 12, repetitions: 1 })
    expect(pilot.pairedVariance).toBeGreaterThan(0)
    const nextStorage = inMemoryCampaignStorage()
    const next = await SearchRecorder.open(
      {
        ledger: openSearchLedger({
          path: '/next/ledger.jsonl',
          searchId: 'next',
          store: nextStorage,
        }),
        storage: nextStorage,
        plan: {
          ...request,
          tiers: [{ id: 'cell', rate: { fromLedger: earlier, lane: 'test' } }],
          noise: { fromLedger: earlier },
        },
      },
      header,
    )
    const nextPlan = storedSearchPlan(await next.state(), blobs(next))!
    expect(nextPlan.input.tiers[0]!.rate.source).toMatchObject({
      kind: 'ledger',
      searchId: 'planned',
    })
    expect(nextPlan.input.noise).toMatchObject({
      source: 'pilot',
      pairedVariance: pilot.pairedVariance,
    })
    expect(nextPlan.pricing[0]!.tokens).toEqual({ perCell: 3, basis: 'measured' })
    expect(nextPlan.pricing[0]!.infrastructureUsdPerCell).toBeCloseTo(0.01, 12)
    // The seat percent was not supplied this time, so it stays unknown.
    expect(nextPlan.totals.seatPercent).toBeNull()

    // A plan asked for on a search that opened without one is not stored, and says so.
    const plainStorage = inMemoryCampaignStorage()
    const plainLedger = openSearchLedger({
      path: '/plain/ledger.jsonl',
      searchId: 'plain',
      store: plainStorage,
    })
    const plain = await SearchRecorder.open({ ledger: plainLedger, storage: plainStorage }, header)
    const late: SearchPlanFlag[] = []
    const resumed = await SearchRecorder.open(
      {
        ledger: plainLedger,
        storage: plainStorage,
        plan: { ...request, onWarning: (entry) => late.push(entry) },
      },
      header,
    )
    expect(storedSearchPlan(await resumed.state(), blobs(resumed))).toBeNull()
    expect(late.map((entry) => entry.code)).toEqual(['plan-not-recorded'])

    // A ledger asked for its noise that has none says so; the plan falls back to what it assumes.
    const quietStorage = inMemoryCampaignStorage()
    const quiet = await SearchRecorder.open(
      {
        ledger: openSearchLedger({
          path: '/quiet/ledger.jsonl',
          searchId: 'quiet',
          store: quietStorage,
        }),
        storage: quietStorage,
        plan: { ...request, noise: { fromLedger: await plain.state() } },
      },
      header,
    )
    const quietPlan = storedSearchPlan(await quiet.state(), blobs(quiet))!
    expect(flag(quietPlan, 'noise-not-measured')).toMatchObject({ refuses: false })
    expect(planned(quietPlan).variance.source).toBe('assumed')
  })

  it('a search whose plan blob is gone still closes, and records why it has no report', async () => {
    const ledgerStore = inMemoryCampaignStorage()
    const policy = incumbent()
    const allocation = uniform()
    const header = opening({
      selection: 2,
      train: 0,
      test: 0,
      seed: 9,
      expansion: policy.name,
      allocation: allocation.name,
      minimumEffect: 0.3,
    })
    const ledger = openSearchLedger({
      path: '/lost/ledger.jsonl',
      searchId: 'lost',
      store: ledgerStore,
    })
    const plan: SearchPlanRequest = {
      designs: 1,
      allocation,
      tiers: [{ id: 'cell', rate: rate('test') }],
      outcome: { kind: 'binary', rootPassRate: 0.45 },
      onWarning: () => {},
    }
    await SearchRecorder.open({ ledger, storage: inMemoryCampaignStorage(), plan }, header)
    // The same search continues on a store that never held the plan's blob.
    const elsewhere = inMemoryCampaignStorage()
    const recorder = await SearchRecorder.open({ ledger, storage: elsewhere, plan }, header)
    expect((await recorder.state()).header!.artifacts).toHaveLength(1)
    const result = await runSearch({
      recorder,
      root: 'baseline',
      codec,
      policy,
      allocation,
      proposer,
      executor: executor('test'),
      maxExpansions: 1,
    })
    expect(result.state.closed).not.toBeNull()
    expect(storedSearchPlan(result.state, blobs(recorder))).toBeNull()
    const report = storedSearchPlanReport(result.state, blobs(recorder))!
    expect(report).toMatchObject({ kind: 'search-plan-report-unavailable', searchId: 'lost' })
    expect((report as { reason: string }).reason).toMatch(/missing/)
  })
})

describe('the optimization loop states a plan for every search it opens', () => {
  interface Case extends Scenario {
    id: string
    kind: 'plan'
  }
  interface Artifact {
    text: string
  }
  const scenarios: Case[] = [
    { id: 'a', kind: 'plan' },
    { id: 'b', kind: 'plan' },
  ]
  const judge: JudgeConfig<Artifact, Case> = {
    name: 'score',
    dimensions: [{ key: 'quality', description: 'quality' }],
    score: ({ artifact }) => {
      const value = artifact.text === 'BASE' ? 0.4 : 0.5 + (seedOf(artifact.text) & 0xff) / 1024
      return { composite: value, dimensions: { quality: value }, notes: '' }
    },
  }
  const loop = (runDir: string) => ({
    scenarios,
    baselineSurface: 'BASE',
    dispatchWithSurface: async (surface: unknown) => ({ text: String(surface) }),
    judges: [judge],
    proposer: {
      kind: 'two-a-generation',
      propose: async (ctx: { generation: number }) => [
        `G${ctx.generation}-A`,
        `G${ctx.generation}-B`,
      ],
    },
    populationSize: 2,
    maxGenerations: 2,
    reps: 2,
    expectUsage: 'off' as const,
    runDir,
  })
  const identity = {
    agent: SOURCE,
    proposer: { kind: 'deterministic' as const, source: SOURCE },
    search: SOURCE,
    model: { provider: 'test', alias: 'test', unknown: 'no model' },
  }

  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'search-plan-loop-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('records the plan of a train-ranked search, reports it realized, and the CLI prints both', async () => {
    const warn = vi.spyOn(console, 'warn')
    const result = await runOptimization<Case, Artifact>(loop(dir))
    // A loop given no plan input records its plan without warning.
    expect(warn.mock.calls.filter(([line]) => String(line).includes('[search-plan]'))).toEqual([])
    warn.mockRestore()

    const { plan, report } = result.searchPlan!
    // Two generations of two designs, each on both scenarios twice; the root likewise.
    expect(plan.input).toMatchObject({
      designs: 4,
      repetitions: 2,
      rungs: [{ tier: 'campaign', units: 2, tasks: 2 }],
      trainUnits: 0,
      limits: { nodes: 5 },
    })
    expect(row(plan, 'root')).toMatchObject({ designs: 1, cells: 4, lane: 'campaign' })
    expect(row(plan, 'rung-0')).toMatchObject({ designs: 4, cells: 16, lane: 'campaign' })
    expect(plan.totals.cells).toBe(20)
    expect(plan.claim).toMatchObject({ status: 'none' })
    expect(plan.verdict.status).toBe('admitted')
    // No rate was stated, so every priced figure is unknown, not zero.
    expect(plan.totals.tokens).toBeNull()
    expect(flag(plan, 'unmetered')).toBeDefined()

    // The search ranks on its train cells, so they are its rung cells, not feedback.
    if (report?.kind !== 'search-plan-report') throw new Error('the search has no plan report')
    expect(report.rows.map((entry) => entry.id)).toEqual(['root', 'rung-0'])
    expect(report.rows[0]).toMatchObject({
      planned: { designs: 1, cells: 4, lane: 'campaign' },
      realized: { designs: 1, cells: 4, settled: 4, lanes: ['campaign'] },
    })
    expect(report.rows[1]).toMatchObject({
      planned: { designs: 4, cells: 16, low: 4, high: 4, upperCells: 16 },
      realized: { designs: 4, cells: 16, settled: 16, lanes: ['campaign'] },
    })
    expect(report.totals.cells).toEqual({ planned: 20, upper: 20, realized: 20 })
    expect(report.designs).toEqual({ planned: 4, realized: 4 })
    expect(report.claim).toEqual({ planned: null, realized: null })
    expect(report.deviations).toEqual([])

    // `agent-eval search show` prints the plan and the report after the summary.
    const written: string[] = []
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      written.push(String(chunk))
      return true
    })
    const code = await runSearchCommand(['show', join(dir, 'search', 'ledger.jsonl')])
    stdout.mockRestore()
    const shown = written.join('')
    expect(code).toBe(0)
    expect(shown).toContain('Search plan (admitted):')
    expect(shown).toContain('rung-0: 4 nodes × 2 tasks × 2 = 16 cells on campaign')
    expect(shown).toContain('unmetered:')
    expect(shown).toContain('Planned against realized (closed:')
    expect(shown).toContain('cells: 20 realized against 20 expected')
    expect(shown).toContain('deviations: none')
  })

  it('takes rates and settings from the binding, and opens without a plan when told to', async () => {
    const warned: SearchPlanFlag[] = []
    const stated = await runOptimization<Case, Artifact>({
      ...loop(join(dir, 'stated')),
      searchLedger: {
        ledger: openSearchLedger({
          path: join(dir, 'stated', 'search', 'ledger.jsonl'),
          searchId: 'stated',
        }),
        identity,
        plan: {
          tiers: [
            { id: 'campaign', rate: rate('campaign', { tokensPerCell: 100, cellsPerDay: 1000 }) },
          ],
          infrastructure: { usdPerCell: 0.5, balanceUsd: 100 },
          onWarning: (entry) => warned.push(entry),
        },
      },
    })
    const { plan } = stated.searchPlan!
    expect(plan.totals).toMatchObject({ cells: 20, tokens: 2000, infrastructureUsd: 10 })
    expect(plan.totals.days).toBeCloseTo(0.02, 12)
    expect(plan.verdict.status).toBe('admitted')
    // Stated plan inputs are warned of: here the figures still left unknown.
    expect(warned.map((entry) => entry.code)).toEqual(plan.flags.map((entry) => entry.code))
    expect(warned.map((entry) => entry.code)).toContain('unmetered')

    // A balance the loop's cells would overdraw refuses the run before its first cell.
    const overdrawn = openSearchLedger({
      path: join(dir, 'overdrawn', 'search', 'ledger.jsonl'),
      searchId: 'overdrawn',
    })
    await expect(
      runOptimization<Case, Artifact>({
        ...loop(join(dir, 'overdrawn')),
        searchLedger: {
          ledger: overdrawn,
          identity,
          plan: { infrastructure: { usdPerCell: 0.5, balanceUsd: 5 }, onWarning: () => {} },
        },
      }),
    ).rejects.toBeInstanceOf(SearchPlanRefusedError)
    expect((await overdrawn.state()).header).toBeNull()

    const unplanned = await runOptimization<Case, Artifact>({
      ...loop(join(dir, 'unplanned')),
      searchLedger: {
        ledger: openSearchLedger({
          path: join(dir, 'unplanned', 'search', 'ledger.jsonl'),
          searchId: 'unplanned',
        }),
        identity,
        plan: false,
      },
    })
    expect(unplanned.searchPlan).toBeUndefined()
    expect(unplanned.winnerSurfaceHash).toBe(stated.winnerSurfaceHash)
  })
})

describe('the planned screen is the allocator rule, one design finishing at a time', () => {
  /**
   * One screen through the allocator's own rule as the kernel drives it: each
   * design is registered, measured on the first rung, and the allocator is
   * asked again every time a node goes idle. Real nodes, cells and decisions
   * in a real ledger.
   */
  async function screen(input: {
    replicate: number
    designs: number
    allocation: SearchAllocator
    selection: number
    test: number
    minimumEffect: number
    /** Score of an arm on a unit of the given difficulty; `best` marks the truly best design. */
    score: (rng: () => number, best: boolean, difficulty: number) => number
  }): Promise<{
    /** Designs measured on every selection unit, in registration order. */
    top: number[]
    best: number
    topRung: boolean
    finalist: boolean
    tested: boolean
    /** Nodes the claim tests: the root and its finalists, or none. */
    claimNodes: number
  }> {
    const rng = mulberry32(input.replicate * 7919 + 13)
    const storage = inMemoryCampaignStorage()
    const { allocation } = input
    let clock = Date.parse('2026-11-03T00:00:00Z')
    const recorder = await SearchRecorder.open(
      {
        ledger: openSearchLedger({
          path: '/screen/ledger.jsonl',
          searchId: `screen-${input.replicate}`,
          store: storage,
        }),
        storage,
        now: () => (clock += 1000),
      },
      opening({
        selection: input.selection,
        train: 0,
        test: input.test,
        seed: input.replicate,
        expansion: 'one-at-a-time',
        allocation: allocation.name,
        minimumEffect: input.minimumEffect,
      }),
    )
    const best = Math.floor(rng() * input.designs)
    // Unit difficulty moves every arm alike, so it must not move a rank.
    const difficulty = Array.from({ length: input.selection }, () => rng())
    const settled = new Set<string>()
    const measure = async (nodeId: string, rung: number, isBest: boolean) => {
      for (const cell of allocation.plan(await recorder.state(), nodeId, rung)) {
        const cellId = await recorder.allocateCell({ nodeId, ...cell })
        if (settled.has(cellId)) continue
        settled.add(cellId)
        await recorder.settleCell({
          cellId,
          outcome: outcome(input.score(rng, isBest, difficulty[Number(cell.taskId.slice(1))]!)),
          accounting: ACCOUNTING,
          identity: IDENTITY,
        })
      }
    }
    const root = (await recorder.registerNode(surfaceNode(recorder, 'root'))).nodeId
    await recorder.recordEdge({
      childNodeId: root,
      parents: [],
      operator: 'seed',
      attribution: 'explicit',
      proposer: null,
      proposalKey: 'root',
      rationale: { unknown: 'the root is the starting design' },
      diffs: [],
    })
    await measure(root, 0, false)
    const nodes: string[] = []
    for (let index = 0; index < input.designs; index++) {
      const { nodeId } = await recorder.registerNode(surfaceNode(recorder, `design-${index}`))
      await recorder.recordEdge({
        childNodeId: nodeId,
        parents: [root],
        operator: 'improve',
        attribution: 'explicit',
        proposer: { kind: 'optimizer', name: 'fixed-pool', operationId: null, source: SOURCE },
        proposalKey: `design-${index}`,
        rationale: { unknown: 'one design of a fixed pool' },
        diffs: [{ unknown: 'not needed' }],
      })
      nodes.push(nodeId)
      await measure(nodeId, 0, index === best)
      // No barrier: the allocator decides on what has finished so far.
      for (;;) {
        const decisions = allocation
          .advance({ state: await recorder.state(), idle: () => true })
          .filter((decision) => decision.decision.status === 'advanced')
        if (decisions.length === 0) break
        for (const decision of decisions) {
          if (decision.decision.status !== 'advanced') continue
          await recorder.decideNode(decision)
          await measure(decision.nodeId, decision.decision.rung, decision.nodeId === nodes[best])
        }
      }
    }
    const state = await recorder.state()
    const top = nodes.flatMap((nodeId, index) =>
      state.unitScores(nodeId, 'selection').length === input.selection ? [index] : [],
    )
    const claim =
      input.test > 0
        ? planSearchClaim(state, { stopReason: 'converged', reps: 1, affordable: () => true })
        : null
    return {
      top,
      best,
      topRung: top.includes(best),
      finalist: claim?.finalists.some((entry) => entry.nodeId === nodes[best]) ?? false,
      tested: claim?.test === 'run',
      claimNodes: claim?.test === 'run' ? 1 + claim.finalists.length : 0,
    }
  }

  /** A planned probability against a realized rate, in combined standard errors. */
  const proportionError = (
    name: string,
    estimate: { probability: number; standardError: number },
    hits: number,
    runs: number,
  ) => {
    const realized = hits / runs
    const p = estimate.probability
    const se = Math.sqrt((p * (1 - p)) / runs + estimate.standardError ** 2)
    return {
      realized,
      standardErrors: Math.abs(realized - p) / se,
      label: `${name}: planned ${p.toFixed(4)}, realized ${realized.toFixed(4)} over ${runs} screens`,
    }
  }

  /** A planned mean count against realized counts, in standard errors of their mean. */
  const meanError = (name: string, expected: number, counts: number[], simulations: number) => {
    const mean = counts.reduce((sum, count) => sum + count, 0) / counts.length
    const variance =
      counts.reduce((sum, count) => sum + (count - mean) ** 2, 0) / (counts.length - 1)
    const se = Math.sqrt(variance / counts.length + variance / simulations)
    const error = Math.abs(mean - expected)
    return {
      realized: mean,
      standardErrors: se > 0 ? error / se : error < 1e-9 ? 0 : Number.POSITIVE_INFINITY,
      label: `${name}: planned ${expected.toFixed(4)}, realized ${mean.toFixed(4)} over ${counts.length} screens`,
    }
  }

  it('when every design ties, the root takes a slot and the earliest designs advance', async () => {
    // Every arm passes every unit, so every rank is a tie.
    const plan = planSearch({
      designs: 9,
      tiers: [{ id: 'cell', rate: rate('lane') }],
      rungs: [
        { tier: 'cell', units: 6 },
        { tier: 'cell', units: 6 },
      ],
      eta: 3,
      claim: { tier: 'cell', testUnits: 0, minimumEffect: 0.1 },
      outcome: { kind: 'binary', rootPassRate: 1 },
      seed: 5,
    })
    // The root is in the top third first, so 2 designs go on where the hand count says 3.
    expect(row(plan, 'rung-1')).toMatchObject({
      designs: 2,
      cells: 12,
      range: { low: 2, high: 2 },
      barrier: { designs: 3, cells: 18 },
      upper: { designs: 9, cells: 54 },
    })
    // The allocator, driven the same way on a real ledger, advances the first two designs.
    const realized = await screen({
      replicate: 1,
      designs: 9,
      allocation: asha({ units: 6, eta: 3, trainUnits: 0 }),
      selection: 12,
      test: 0,
      minimumEffect: 0.1,
      score: () => 1,
    })
    expect(realized.top).toEqual([0, 1])
  })

  it('the binary plan matches the allocator rule on simulated screens', async () => {
    // Independent arms at a pass rate of 0.5; the best design passes at 0.8.
    // 400 test units resolve a 30-point lead, so the claim tests its finalists.
    const simulations = 20_000
    const plan = planSearch({
      designs: 9,
      tiers: [{ id: 'cell', rate: rate('lane') }],
      rungs: [
        { tier: 'cell', units: 6 },
        { tier: 'cell', units: 6 },
      ],
      eta: 3,
      claim: { tier: 'cell', testUnits: 400, minimumEffect: 0.3 },
      outcome: { kind: 'binary', rootPassRate: 0.5 },
      settings: { screenSimulations: simulations },
      seed: 77,
    })
    const planScreen = simulated(plan)
    expect(planScreen).toMatchObject({ model: 'binary', variance: 0.5 })
    expect(planned(plan)).toMatchObject({ test: 'run', tested: 3 })
    const runs = 240
    const counts: number[] = []
    const claimNodes: number[] = []
    let finalists = 0
    let topRung = 0
    let tested = 0
    for (let replicate = 0; replicate < runs; replicate++) {
      const result = await screen({
        replicate,
        designs: 9,
        allocation: asha({ units: 6, eta: 3, trainUnits: 0 }),
        selection: 12,
        test: 400,
        // The header states the plan's own minimum effect.
        minimumEffect: 0.3,
        score: (rng, best) => (rng() < (best ? 0.8 : 0.5) ? 1 : 0),
      })
      counts.push(result.top.length)
      claimNodes.push(result.claimNodes)
      if (result.finalist) finalists += 1
      if (result.topRung) topRung += 1
      if (result.tested) tested += 1
    }
    const advanced = meanError(
      'designs on the top rung',
      row(plan, 'rung-1').designs,
      counts,
      simulations,
    )
    const reached = proportionError(
      'reaches the top rung',
      planScreen.reachesTopRung,
      topRung,
      runs,
    )
    const chosen = proportionError('goes to test', planScreen.goesToTest!, finalists, runs)
    // The claim runs its test only when a design on the top rung beats the
    // root, and tests as many of those as it may: the plan's claim row.
    const ran = proportionError('the claim runs its test', planScreen.testRuns!, tested, runs)
    const claimed = meanError(
      'nodes on the claim',
      row(plan, 'claim').designs,
      claimNodes,
      simulations,
    )
    expect(tested).toBeLessThan(runs)
    expect(row(plan, 'claim').upper.designs).toBe(4)
    // Each planned figure within 3.5 standard errors of the realized one.
    expect(advanced.standardErrors, advanced.label).toBeLessThan(3.5)
    expect(reached.standardErrors, reached.label).toBeLessThan(3.5)
    expect(chosen.standardErrors, chosen.label).toBeLessThan(3.5)
    expect(ran.standardErrors, ran.label).toBeLessThan(3.5)
    expect(claimed.standardErrors, claimed.label).toBeLessThan(3.5)
    // Binary scores tie often and a tie goes to the root first, so here the
    // allocator advances about as many designs as the hand count, not more.
    expect(row(plan, 'rung-1').designs).toBeLessThan(row(plan, 'rung-1').barrier.designs)
    // The lead matters: with no lead the design is one of nine and survives far less often.
    expect(planScreen.goesToTest!.probability).toBeGreaterThan(0.4)
    expect(chosen.realized).toBeGreaterThan(0.3)
  })

  it('the continuous plan matches the allocator rule on simulated screens', async () => {
    const variance = 0.08
    const effect = 0.08
    const simulations = 20_000
    const plan = planSearch({
      designs: 9,
      tiers: [{ id: 'cell', rate: rate('lane') }],
      rungs: [
        { tier: 'cell', units: 6 },
        { tier: 'cell', units: 6 },
      ],
      eta: 3,
      claim: { tier: 'cell', testUnits: 0, minimumEffect: effect },
      outcome: { kind: 'continuous' },
      noise: { source: 'pilot', pairedVariance: variance },
      settings: { screenSimulations: simulations },
      seed: 78,
    })
    const planScreen = simulated(plan)
    expect(planScreen).toMatchObject({ model: 'continuous', ranksInFinalists: null })
    const runs = 240
    const counts: number[] = []
    let topRung = 0
    // Each arm's own noise is half the paired variance; the offset keeps scores positive.
    const sd = Math.sqrt(variance / 2)
    for (let replicate = 0; replicate < runs; replicate++) {
      const result = await screen({
        replicate,
        designs: 9,
        allocation: asha({ units: 6, eta: 3, trainUnits: 0 }),
        selection: 12,
        test: 0,
        minimumEffect: effect,
        score: (rng, best, difficulty) => 5 + difficulty + (best ? effect : 0) + sd * normal(rng),
      })
      counts.push(result.top.length)
      if (result.topRung) topRung += 1
    }
    const advanced = meanError(
      'designs on the top rung',
      row(plan, 'rung-1').designs,
      counts,
      simulations,
    )
    const reached = proportionError(
      'reaches the top rung',
      planScreen.reachesTopRung,
      topRung,
      runs,
    )
    expect(advanced.standardErrors, advanced.label).toBeLessThan(3.5)
    expect(reached.standardErrors, reached.label).toBeLessThan(3.5)
    expect(advanced.realized).toBeGreaterThan(row(plan, 'rung-1').barrier.designs)
    expect(planScreen.reachesTopRung.probability).toBeGreaterThan(0.4)
    expect(planScreen.reachesTopRung.probability).toBeLessThan(0.95)
  })

  it('three rungs: the plan matches the allocator through a chain of promotions', async () => {
    const variance = 0.5
    const effect = 0.25
    const simulations = 20_000
    const rungs = [2, 2, 4].map((units) => ({ tier: 'cell', units }))
    const plan = planSearch({
      designs: 27,
      tiers: [{ id: 'cell', rate: rate('lane') }],
      rungs,
      eta: 3,
      claim: { tier: 'cell', testUnits: 0, minimumEffect: effect },
      outcome: { kind: 'continuous' },
      noise: { source: 'pilot', pairedVariance: variance },
      settings: { screenSimulations: simulations },
      seed: 79,
    })
    const planScreen = simulated(plan)
    const runs = 120
    const counts: number[] = []
    let topRung = 0
    const sd = Math.sqrt(variance / 2)
    for (let replicate = 0; replicate < runs; replicate++) {
      const result = await screen({
        replicate,
        designs: 27,
        allocation: asha({ units: 2, eta: 3, trainUnits: 0 }),
        selection: 8,
        test: 0,
        minimumEffect: effect,
        score: (rng, best, difficulty) => 5 + difficulty + (best ? effect : 0) + sd * normal(rng),
      })
      counts.push(result.top.length)
      if (result.topRung) topRung += 1
    }
    const advanced = meanError(
      'designs on the top rung',
      row(plan, 'rung-2').designs,
      counts,
      simulations,
    )
    const reached = proportionError(
      'reaches the top rung',
      planScreen.reachesTopRung,
      topRung,
      runs,
    )
    expect(advanced.standardErrors, advanced.label).toBeLessThan(3.5)
    expect(reached.standardErrors, reached.label).toBeLessThan(3.5)
  })
})
