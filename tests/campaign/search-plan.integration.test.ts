import { describe, expect, it, vi } from 'vitest'
import { mulberry32 } from '../../src'
import {
  asha,
  incumbent,
  inMemoryCampaignStorage,
  measureSearchTierValidity,
  openSearchLedger,
  planSearch,
  planSearchClaim,
  runSearch,
  type SearchArtifactCodec,
  type SearchExecutor,
  type SearchOpening,
  type SearchPlan,
  type SearchPlanFlag,
  type SearchPlanRate,
  SearchPlanRefusedError,
  type SearchPlanRequest,
  type SearchProposerPort,
  SearchRecorder,
  searchLaneRate,
  searchPilotNoise,
  searchPlanRungsForAsha,
  storedSearchPlan,
  storedSearchPlanReport,
  surfaceNode,
} from '../../src/campaign'

// The plans below restate three sizings the design review worked through by
// hand; each assertion names the figure it reproduces. The last two tests run
// real ledgers: one search through the kernel, and several hundred screens
// through the allocator's own rank rule.
vi.setConfig({ testTimeout: 300_000 })

const REVISION = 'a'.repeat(64)
const SOURCE = { uri: 'test:search-plan', revision: REVISION }

const rate = (lane: string, measured: Partial<SearchPlanRate> = {}): SearchPlanRate => ({
  lane,
  cellsPerDay: null,
  tokensPerCell: null,
  listUsdPerCell: null,
  seatPercentPerCell: null,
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

describe('a search plan states cost and resolution before the first cell', () => {
  it('three designs on 23 units: the comparison is an estimate, not a decision', () => {
    const input = {
      designs: 3,
      // The mean of a lone cell and a team cell at their measured medians.
      tiers: [{ id: 'team', rate: rate('seat', { listUsdPerCell: 6.39 }) }],
      rungs: [],
      claim: { tier: 'team', testUnits: 23, minimumEffect: 0.1 },
      outcome: { kind: 'binary' as const, rootPassRate: 8 / 23 },
      seed: 23,
    }
    const plan = planSearch(input)
    expect(plan.rows.map((entry) => entry.id)).toEqual(['claim'])
    // The root and three designs on every one of the 23 units.
    expect(row(plan, 'claim')).toMatchObject({ designs: 4, units: 23, cells: 92 })
    expect(plan.totals.cells).toBe(92)
    expect(plan.totals.listUsd).toBeCloseTo(92 * 6.39, 6)
    expect(plan.screen).toMatchObject({ status: 'none' })

    // One design against the root is the 46-cell, 294-dollar comparison.
    const pair = planSearch({ ...input, designs: 1 })
    expect(pair.totals.cells).toBe(46)
    expect(pair.totals.listUsd).toBeCloseTo(293.94, 2)

    if (plan.claim.status !== 'planned') throw new Error('the claim was not planned')
    expect(plan.claim.estimator).toEqual({ kind: 'binary', scale: 1 })
    expect(plan.claim.variance.source).toBe('assumed')
    expect(plan.claim.mode).toBe('estimate')
    expect(plan.claim.adequateFinalists).toBeNull()
    expect(plan.claim.byFinalists.map((entry) => entry.finalists)).toEqual([3, 2, 1])
    // A 10-point effect is far below what 23 units resolve at any finalist count.
    for (const entry of plan.claim.byFinalists) {
      expect(entry.adequate).toBe(false)
      expect(entry.powerAtMinimumEffect).toBeLessThan(0.2)
    }
    const [three, , one] = plan.claim.byFinalists
    expect(three!.unanimousUnits).toBe(7)
    expect(one!.unanimousUnits).toBe(6)
    // One contrast on 23 units resolves an effect of about 43 points.
    expect(one!.resolvableEffect).toBeGreaterThan(0.33)
    expect(one!.resolvableEffect).toBeLessThan(0.55)
    expect(three!.resolvableEffect!).toBeGreaterThanOrEqual(one!.resolvableEffect!)

    // Default: flagged and admitted as an estimate with an interval.
    expect(flag(plan, 'cannot-resolve')).toMatchObject({ refuses: false })
    expect(flag(plan, 'cannot-resolve')!.message).toContain('not a decision')
    expect(plan.verdict).toEqual({ status: 'admitted', refusals: [] })
    // The setting turns the same flag into a refusal.
    const refused = planSearch({ ...input, settings: { onUnresolvable: 'refuse' } })
    expect(refused.verdict.status).toBe('refused')
    expect(refused.verdict.refusals).toEqual([flag(refused, 'cannot-resolve')!.message])
    // The same input gives the same plan.
    expect(planSearch(input)).toEqual(plan)
  })

  it('100 designs: rung by rung cells, the cap dollars, the pool and the claim', () => {
    const input = {
      designs: 100,
      tiers: [{ id: 'm2', cellCap: { listUsd: 3 }, rate: rate('m2') }],
      rungs: searchPlanRungsForAsha({ tier: 'm2', units: 6, selectionUnits: 48 }),
      eta: 3,
      trainUnits: 2,
      claim: { tier: 'm2', testUnits: 40, minimumEffect: 0.1 },
      outcome: { kind: 'binary' as const, rootPassRate: 0.5 },
      // 30 percent of units discordant in total.
      noise: { source: 'assumed' as const, pairedVariance: 0.3 },
      unusedTaskUnits: 60,
      seed: 11,
    }
    expect(input.rungs.map((rung) => rung.units)).toEqual([6, 6, 12, 24])
    const plan = planSearch(input)
    expect(row(plan, 'root')).toMatchObject({ designs: 1, units: 50, cells: 50 })
    expect(row(plan, 'rung-0')).toMatchObject({ designs: 100, cells: 600 })
    expect(row(plan, 'rung-1')).toMatchObject({ designs: 33, cells: 198 })
    expect(row(plan, 'rung-2')).toMatchObject({ designs: 11, cells: 132 })
    // The allocator ranks the root with the 11 designs, so floor(12 / 3) = 4 reach the top.
    expect(row(plan, 'rung-3')).toMatchObject({ designs: 4, cells: 96 })
    expect(row(plan, 'feedback')).toMatchObject({ designs: 100, cells: 200 })
    expect(row(plan, 'claim')).toMatchObject({ designs: 4, cells: 160 })
    // The hand count was 1,410 cells with three designs on the top rung and no
    // train cells for the root: the fourth design adds 24 and the root 2.
    expect(plan.totals.cells).toBe(1410 + 24 + 2)
    expect(plan.pricing[0]!.listUsd).toEqual({ perCell: 3, basis: 'cap' })
    expect(plan.totals.listUsd).toBe(4230 + 3 * (24 + 2))
    expect(plan.funnel.stages.map((stage) => stage.remaining)).toEqual([33, 11, 4, 3])
    expect(plan.designs).toEqual({
      proposed: 100,
      withOwnCells: 100,
      reachTopRung: 4,
      finalists: 3,
    })

    // Every design on all 48 units, with nothing dropped, is 4,800 cells.
    const flat = planSearch({ ...input, rungs: [{ tier: 'm2', units: 48 }] })
    expect(row(flat, 'rung-0').cells).toBe(4800)

    // What no lane measured is unknown, with the cells it leaves out, not zero.
    expect(plan.totals.tokens).toBeNull()
    expect(plan.totals.seatPercent).toBeNull()
    expect(plan.totals.days).toBeNull()
    expect(plan.totals.infrastructureUsd).toBeNull()
    expect(plan.totals.unknownCells).toEqual({
      tokens: 1436,
      listUsd: 0,
      seatPercent: 1436,
      infrastructureUsd: 1436,
      days: 1436,
    })
    expect(flag(plan, 'unmetered')).toMatchObject({ refuses: false })

    // 48 selection, 2 train and 40 test units against 60 unused.
    expect(plan.pool).toEqual({ needed: 90, unused: 60 })
    expect(flag(plan, 'pool-shortfall')).toMatchObject({ refuses: false })
    expect(planSearch({ ...input, settings: { refusePoolShortfall: true } }).verdict.status).toBe(
      'refused',
    )

    if (plan.claim.status !== 'planned') throw new Error('the claim was not planned')
    const one = plan.claim.byFinalists.find((entry) => entry.finalists === 1)!
    // A 10-point effect at 30 percent discordance needs about 233 units; 40 resolve about 30 points.
    expect(one.unitsForMinimumEffect).toBe(234)
    expect(one.resolvableEffect).toBeGreaterThan(0.22)
    expect(one.resolvableEffect).toBeLessThan(0.4)
    expect(plan.claim.power.powerAtMinimumEffect).toBeLessThan(0.2)
    expect(flag(plan, 'cannot-resolve')).toBeDefined()

    // The screen is a seeded simulation: a 10-point lead rarely survives it.
    if (plan.screen.status !== 'simulated') throw new Error('the screen was not simulated')
    expect(plan.screen.criterion).toBe('finalist')
    expect(plan.screen.byRung[0]).toBe(1)
    expect(plan.screen.byRung).toEqual([...plan.screen.byRung].sort((a, b) => b - a))
    expect(plan.screen.probability).toBeLessThanOrEqual(plan.screen.reachesTopRung)
    expect(plan.screen.probability).toBeGreaterThan(0.01)
    expect(plan.screen.probability).toBeLessThan(0.5)
    // A lead of 60 points survives it nearly always.
    const wide = planSearch({ ...input, claim: { ...input.claim, minimumEffect: 0.6 } })
    if (wide.screen.status !== 'simulated') throw new Error('the screen was not simulated')
    expect(wide.screen.probability).toBeGreaterThan(0.9)

    // Random promotions are cells of the next rung, held apart from the survivors.
    const promoted = planSearch({ ...input, randomPromotions: [30] })
    expect(row(promoted, 'random-promotion-1')).toMatchObject({ designs: 30, cells: 180 })
    expect(promoted.funnel.partitions).toEqual([
      { id: 'random-promotion-1', from: 'rung-0', count: 30, pooling: 'never' },
    ])
    expect(promoted.funnel.surviving).toBe(3)
  })

  it('10,000 designs: the brute-force screen is unaffordable, and over balance it is refused', async () => {
    const input = {
      designs: 10_000,
      // One 12-turn cell is 218,544 tokens; the whole plan runs 792 of them a day.
      tiers: [{ id: 'l1', rate: rate('plan', { cellsPerDay: 792, tokensPerCell: 218_544 }) }],
      rungs: [{ tier: 'l1', units: 6 }],
      claim: { tier: 'l1', testUnits: 0 },
      outcome: { kind: 'binary' as const, rootPassRate: 0.3 },
      limits: { days: 30 },
      seed: 3,
    }
    const plan = planSearch(input)
    expect(row(plan, 'rung-0')).toMatchObject({ designs: 10_000, cells: 60_000 })
    expect(row(plan, 'rung-0').tokens).toBe(60_000 * 218_544)
    expect(row(plan, 'rung-0').days).toBeCloseTo(75.76, 2)
    expect(Math.ceil(row(plan, 'rung-0').days!)).toBe(76)
    expect(plan.totals.cells).toBe(60_006)
    expect(plan.claim).toMatchObject({ status: 'none' })
    // 30 days of the whole plan is 23,760 cells: the root's 6 and 3,959 designs.
    expect(flag(plan, 'unaffordable')).toMatchObject({ refuses: false })
    expect(plan.designs.withOwnCells).toBe(3959)
    expect(plan.verdict.status).toBe('admitted')
    expect(planSearch({ ...input, settings: { refuseUnaffordable: true } }).verdict.status).toBe(
      'refused',
    )
    // One slot of the plan runs 132 cells a day.
    const slot = planSearch({
      ...input,
      tiers: [{ id: 'l1', rate: rate('slot', { cellsPerDay: 132 }) }],
    })
    expect(row(slot, 'rung-0').days).toBeCloseTo(454.5, 1)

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

    // The refusal happens where the search opens, before anything is appended.
    const storage = inMemoryCampaignStorage()
    const ledger = openSearchLedger({
      path: '/over/ledger.jsonl',
      searchId: 'over',
      store: storage,
    })
    const request: SearchPlanRequest = {
      designs: 10_000,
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
    const stored = await storedSearchPlan(recorder)
    expect(stored!.verdict.status).toBe('admitted')
    expect(flag(stored!, 'over-balance')).toMatchObject({ refuses: false })
    expect(warned.map((entry) => entry.code)).toContain('over-balance')
    expect(warned.map((entry) => entry.code)).toContain('selection-on-unvalidated-tier')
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
    if (plan.claim.status !== 'planned') throw new Error('the claim was not planned')
    const three = plan.claim.byFinalists[0]!
    expect(three.finalists).toBe(3)
    // Bonferroni over 3 finalists needs 7 units all one way out of the 14.
    expect(three.confidence).toBeCloseTo(1 - 0.05 / 3, 12)
    expect(three.unanimousUnits).toBe(7)
    // Power at a 30-point effect is near 0.1, and no effect below 50 points reaches 0.8.
    expect(three.powerAtMinimumEffect).toBeGreaterThan(0.02)
    expect(three.powerAtMinimumEffect).toBeLessThan(0.3)
    expect(three.adequate).toBe(false)
    expect(three.resolvableEffect).toBeGreaterThan(0.5)
    expect(plan.claim.adequateFinalists).toBeNull()
    expect(flag(plan, 'cannot-resolve')).toMatchObject({ refuses: false })
    const larger = planSearch({ ...input, claim: { ...input.claim, minimumEffect: 0.5 } })
    expect(flag(larger, 'cannot-resolve')).toBeDefined()
    // 200 units resolve the same 30 points with all three finalists.
    const enough = planSearch({ ...input, claim: { ...input.claim, testUnits: 200 } })
    if (enough.claim.status !== 'planned') throw new Error('the claim was not planned')
    expect(enough.claim.mode).toBe('decision')
    expect(enough.claim.adequateFinalists).toBe(3)
    expect(flag(enough, 'cannot-resolve')).toBeUndefined()
  })

  it('selection on a tier needs a validity record: spread and rank agreement', async () => {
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
    const record = await measureSearchTierValidity({
      tier: 'cheap',
      direction: 'maximize',
      spread,
      next: { tier: 'full', calibration, promoted: designs('promoted-', 40) },
      rules: { maxCostRatio: 1.25, seed: 5 },
    })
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
        better: { design: 'known-better', scores: flatScores },
        worse: { design: 'known-worse', scores: [...flatScores].reverse() },
      },
    })
    expect(blind.spread.shown).toBe(false)
    expect(blind.valid).toBe(false)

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
    // Without records the selection is recorded and warned, not refused.
    const bare = planSearch(input)
    expect(flag(bare, 'selection-on-unvalidated-tier')).toMatchObject({ refuses: false })
    expect(flag(bare, 'selection-on-unvalidated-tier')!.message).toContain('tier cheap')
    expect(bare.verdict.status).toBe('admitted')
    expect(row(bare, 'root:cheap').cells).toBe(6)
    expect(row(bare, 'root:full').cells).toBe(6)
    // Refusing it is a setting.
    expect(
      planSearch({ ...input, settings: { refuseUnvalidatedSelection: true } }).verdict.status,
    ).toBe('refused')
    // A record that is not valid does not clear the flag.
    const top = await measureSearchTierValidity({ tier: 'full', direction: 'maximize', spread })
    expect(top.rankAgreement).toBeNull()
    expect(top.valid).toBe(true)
    const withThin = planSearch({
      ...input,
      tiers: [
        { ...input.tiers[0]!, validity: thin },
        { ...input.tiers[1]!, validity: top },
      ],
    })
    expect(flag(withThin, 'selection-on-unvalidated-tier')!.message).not.toContain('tier full')
    // Valid records on every selection tier clear it.
    const validated = planSearch({
      ...input,
      tiers: [
        { ...input.tiers[0]!, validity: record },
        { ...input.tiers[1]!, validity: top },
      ],
      settings: { refuseUnvalidatedSelection: true },
    })
    expect(flag(validated, 'selection-on-unvalidated-tier')).toBeUndefined()
    expect(validated.verdict.status).toBe('admitted')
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
      minimumEffect: 0.3,
    })
    const request: SearchPlanRequest = {
      designs: 9,
      tiers: [{ id: 'cell', rate: rate('test', { tokensPerCell: 3, cellsPerDay: 5000 }) }],
      rungs: searchPlanRungsForAsha({ tier: 'cell', units: 6, selectionUnits: 12 }),
      eta: 3,
      trainUnits: 2,
      outcome: { kind: 'binary', rootPassRate: 0.45 },
      onWarning: () => {},
    }
    const ledger = openSearchLedger({
      path: '/plan/ledger.jsonl',
      searchId: 'planned',
      store: storage,
    })
    const options = { ledger, storage, now: () => (clock += 1000), plan: request }
    const recorder = await SearchRecorder.open(options, header)

    // The plan is in the header before any node or cell exists.
    const opened = await recorder.state()
    expect(opened.audit.eventCount).toBe(1)
    expect(opened.header!.artifacts.map((artifact) => artifact.role)).toEqual(['search-plan'])
    const plan = (await storedSearchPlan(recorder))!
    expect(plan.kind).toBe('search-plan')
    // The test units, the minimum effect and the seed come from the opening.
    expect(plan.input.claim).toEqual({
      tier: 'cell',
      testUnits: 24,
      finalists: 3,
      minimumEffect: 0.3,
    })
    expect(plan.input.seed).toBe(7)
    expect(row(plan, 'root').cells).toBe(14)
    expect(row(plan, 'rung-0')).toMatchObject({ designs: 9, cells: 54 })
    expect(row(plan, 'rung-1')).toMatchObject({ designs: 3, cells: 18 })
    expect(row(plan, 'feedback').cells).toBe(18)
    expect(row(plan, 'claim').cells).toBe(96)

    const codec: SearchArtifactCodec<string> = {
      node: (rec, design) => surfaceNode(rec, design),
      diff: () => ({ unknown: 'not needed' }),
      load: (rec, node) => (rec.readBlob(node.artifact) as { surface: string }).surface,
    }
    const executor: SearchExecutor<string> = {
      lanes: () => [{ name: 'test', capacity: 4, costCap: 'hard', cellUsd: 0 }],
      place: () => 'test',
      adopt: async () => null,
      run: async (work) => {
        const passRate = work.artifact === 'design-0' ? 0.95 : 0.45
        const pass = mulberry32(seedOf(`${work.artifact}|${work.taskId}`))() < passRate
        return {
          outcome: outcome(pass ? 1 : 0),
          accounting: ACCOUNTING,
          identity: IDENTITY,
          placement: { lane: work.lane, boxId: null },
        }
      },
    }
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
    const result = await runSearch({
      recorder,
      root: 'baseline',
      codec,
      policy,
      allocation,
      proposer,
      executor,
      maxExpansions: 9,
    })
    expect(result.state.closed).not.toBeNull()

    const report = (await storedSearchPlanReport(recorder))!
    expect(result.state.closed!.artifacts.map((artifact) => artifact.role)).toEqual([
      'search-plan-report',
    ])
    expect(report.kind).toBe('search-plan-report')
    expect(report.searchId).toBe('planned')
    expect(report.closing!.reason).toBe(result.reason)
    const reported = (id: string) => report.rows.find((entry) => entry.id === id)!
    // Rows the plan fixes are realized exactly.
    expect(reported('root')).toEqual({
      id: 'root',
      planned: { designs: 1, cells: 14 },
      realized: { designs: 1, cells: 14, settled: 14, cancelled: 0 },
    })
    expect(reported('rung-0')).toEqual({
      id: 'rung-0',
      planned: { designs: 9, cells: 54 },
      realized: { designs: 9, cells: 54, settled: 54, cancelled: 0 },
    })
    expect(reported('feedback').planned).toEqual({ designs: 9, cells: 18 })
    expect(reported('feedback').realized.cells).toBe(18)
    // The second rung depends on the ranks: each design there ran the 6 added units.
    const second = reported('rung-1')
    expect(second.planned).toEqual({ designs: 3, cells: 18 })
    expect(second.realized.designs).toBeGreaterThanOrEqual(1)
    expect(second.realized.cells).toBe(6 * second.realized.designs)
    expect(report.totals.cells.planned).toBe(plan.totals.cells)
    expect(report.totals.cells.realized).toBe(result.state.audit.cells.allocated)
    expect(report.rows.reduce((sum, entry) => sum + entry.realized.cells, 0)).toBe(
      report.totals.cells.realized,
    )
    // Every cell reported 3 tokens, the rate the plan was priced at.
    expect(report.totals.tokens).toEqual({
      planned: 3 * plan.totals.cells,
      realized: 3 * result.state.audit.cells.settled,
      unknownCells: 0,
    })
    expect(report.totals.days.planned).toBeCloseTo(plan.totals.cells / 5000, 9)
    expect(report.totals.days.realized).toBeGreaterThan(0)
    // The ledger has no seat window and no infrastructure dollars: unknown, not zero.
    expect(report.totals.seatPercent.realized).toBeNull()
    expect(report.totals.infrastructureUsd.realized).toBeNull()
    expect(report.designs).toEqual({ planned: 9, realized: 9 })
    expect(report.claim.planned).toMatchObject({ finalists: 3 })
    expect(report.claim.realized!.decision).toBe(result.claim!.decision)
    const claimCells = reported('claim')?.realized.cells ?? 0
    expect(claimCells).toBe(
      result.claim!.decision === 'test-cannot-resolve'
        ? 0
        : 24 * (1 + result.claim!.finalists.length),
    )
    for (const entry of report.rows.filter((reported) => reported.id !== 'claim')) {
      const departs = entry.realized.cells !== entry.planned.cells
      expect(report.deviations.some((line) => line.startsWith(`${entry.id}:`))).toBe(departs)
    }

    // Opening the closed search again keeps the plan it opened with.
    const again = await SearchRecorder.open(options, header)
    expect((await again.state()).header!.artifacts).toHaveLength(1)
    expect(await storedSearchPlan(again)).toEqual(plan)

    // The next search reads its rate and its noise from this ledger.
    const earlier = await recorder.state()
    const measured = searchLaneRate(earlier, 'test', { seatPercentPerCell: 0.02 })
    expect(measured).toMatchObject({
      lane: 'test',
      tokensPerCell: 3,
      listUsdPerCell: 0,
      seatPercentPerCell: 0.02,
      source: { kind: 'ledger', searchId: 'planned', cells: earlier.audit.cells.settled },
    })
    expect(measured.cellsPerDay).toBeGreaterThan(0)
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
    const nextPlan = (await storedSearchPlan(next))!
    expect(nextPlan.input.tiers[0]!.rate.source).toMatchObject({
      kind: 'ledger',
      searchId: 'planned',
    })
    expect(nextPlan.input.noise).toMatchObject({
      source: 'pilot',
      pairedVariance: pilot.pairedVariance,
    })
    expect(nextPlan.pricing[0]!.tokens).toEqual({ perCell: 3, basis: 'measured' })
    // The seat percent was not supplied this time, so it stays unknown.
    expect(nextPlan.totals.seatPercent).toBeNull()

    // A plan asked for on a search that opened without one is not stored, and says so.
    const plainStorage = inMemoryCampaignStorage()
    const plainLedger = openSearchLedger({
      path: '/plain/ledger.jsonl',
      searchId: 'plain',
      store: plainStorage,
    })
    await SearchRecorder.open({ ledger: plainLedger, storage: plainStorage }, header)
    const late: SearchPlanFlag[] = []
    const resumed = await SearchRecorder.open(
      {
        ledger: plainLedger,
        storage: plainStorage,
        plan: { ...request, onWarning: (entry) => late.push(entry) },
      },
      header,
    )
    expect(await storedSearchPlan(resumed)).toBeNull()
    expect(late.map((entry) => entry.code)).toEqual(['plan-not-recorded'])
  })

  /**
   * One screen through the allocator's own rule with every design of a rung
   * finished before the rank, as the plan counts it: real nodes, cells and
   * decisions in a real ledger. Returns whether the truly best design was
   * measured on the top rung and whether the claim's rule made it a finalist.
   */
  async function screen(input: {
    replicate: number
    designs: number
    test: number
    minimumEffect: number
    /** Score of an arm on a unit of the given difficulty; `best` marks the truly best design. */
    score: (rng: () => number, best: boolean, difficulty: number) => number
  }): Promise<{ topRung: boolean; finalist: boolean }> {
    const rng = mulberry32(input.replicate * 7919 + 13)
    const storage = inMemoryCampaignStorage()
    const allocation = asha({ units: 6, eta: 3, trainUnits: 0 })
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
        selection: 12,
        train: 0,
        test: input.test,
        seed: input.replicate,
        expansion: 'barrier',
        allocation: allocation.name,
        minimumEffect: input.minimumEffect,
      }),
    )
    const best = Math.floor(rng() * input.designs)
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
    }
    // Unit difficulty moves every arm alike, so it must not move a rank.
    const difficulty = Array.from({ length: 12 }, () => rng())
    const unitScore = (nodeId: string, taskId: string) =>
      input.score(rng, nodeId === nodes[best], difficulty[Number(taskId.slice(1))]!)
    const settled = new Set<string>()
    const measure = async (nodeId: string, rung: number) => {
      for (const cell of allocation.plan(await recorder.state(), nodeId, rung)) {
        const cellId = await recorder.allocateCell({ nodeId, ...cell })
        if (settled.has(cellId)) continue
        settled.add(cellId)
        await recorder.settleCell({
          cellId,
          outcome: outcome(unitScore(nodeId, cell.taskId)),
          accounting: ACCOUNTING,
          identity: IDENTITY,
        })
      }
    }
    await measure(root, 0)
    for (const nodeId of nodes) await measure(nodeId, 0)
    for (;;) {
      const decisions = allocation.advance({ state: await recorder.state(), idle: () => true })
      if (decisions.length === 0) break
      for (const decision of decisions) {
        if (decision.decision.status !== 'advanced') continue
        await recorder.decideNode(decision)
        await measure(decision.nodeId, decision.decision.rung)
      }
    }
    const state = await recorder.state()
    const topRung = state.unitScores(nodes[best]!, 'selection').length === 12
    const finalist =
      input.test > 0 &&
      planSearchClaim(state, {
        stopReason: 'converged',
        reps: 1,
        affordable: () => true,
      }).finalists.some((entry) => entry.nodeId === nodes[best])
    return { topRung, finalist }
  }

  /** The planned probability against a realized rate, in combined standard errors. */
  const error = (planned: number, plannedSe: number, hits: number, runs: number) => {
    const realized = hits / runs
    const se = Math.sqrt((planned * (1 - planned)) / runs + plannedSe ** 2)
    return {
      realized,
      standardErrors: Math.abs(realized - planned) / se,
      label: `planned ${planned.toFixed(4)}, realized ${realized.toFixed(4)} over ${runs} screens`,
    }
  }

  it('the binary survival probability matches the allocator rule on simulated screens', async () => {
    // Independent arms at a pass rate of 0.5; the best design passes at 0.8.
    const plan = planSearch({
      designs: 9,
      tiers: [{ id: 'cell', rate: rate('lane') }],
      rungs: searchPlanRungsForAsha({ tier: 'cell', units: 6, selectionUnits: 12 }),
      eta: 3,
      claim: { tier: 'cell', testUnits: 8, minimumEffect: 0.3 },
      outcome: { kind: 'binary', rootPassRate: 0.5 },
      settings: { screenSimulations: 20_000 },
      seed: 77,
    })
    if (plan.screen.status !== 'simulated') throw new Error('the screen was not simulated')
    expect(plan.screen).toMatchObject({ criterion: 'finalist', model: 'binary', variance: 0.5 })
    const runs = 240
    let finalists = 0
    let topRung = 0
    for (let replicate = 0; replicate < runs; replicate++) {
      const result = await screen({
        replicate,
        designs: 9,
        test: 8,
        // The header's effect only has to let the claim rule name every eligible finalist.
        minimumEffect: 1,
        score: (rng, best) => (rng() < (best ? 0.8 : 0.5) ? 1 : 0),
      })
      if (result.finalist) finalists += 1
      if (result.topRung) topRung += 1
    }
    const finalist = error(plan.screen.probability, plan.screen.standardError, finalists, runs)
    const reached = error(plan.screen.reachesTopRung, plan.screen.standardError, topRung, runs)
    // A planned probability within 3.5 standard errors of the realized rate, on both counts.
    expect(finalist.standardErrors, finalist.label).toBeLessThan(3.5)
    expect(reached.standardErrors, reached.label).toBeLessThan(3.5)
    // The lead matters: with no lead the design is one of nine and survives far less often.
    expect(plan.screen.probability).toBeGreaterThan(0.4)
    expect(finalist.realized).toBeGreaterThan(0.3)
  })

  it('the continuous survival probability matches the allocator rule on simulated screens', async () => {
    const variance = 0.08
    const effect = 0.08
    const plan = planSearch({
      designs: 9,
      tiers: [{ id: 'cell', rate: rate('lane') }],
      rungs: searchPlanRungsForAsha({ tier: 'cell', units: 6, selectionUnits: 12 }),
      eta: 3,
      claim: { tier: 'cell', testUnits: 0, minimumEffect: effect },
      outcome: { kind: 'continuous' },
      noise: { source: 'pilot', pairedVariance: variance },
      settings: { screenSimulations: 20_000 },
      seed: 78,
    })
    if (plan.screen.status !== 'simulated') throw new Error('the screen was not simulated')
    expect(plan.screen).toMatchObject({ criterion: 'top-rung', model: 'continuous' })
    const runs = 240
    let topRung = 0
    // Each arm's own noise is half the paired variance; the offset keeps scores positive.
    const sd = Math.sqrt(variance / 2)
    for (let replicate = 0; replicate < runs; replicate++) {
      const result = await screen({
        replicate,
        designs: 9,
        test: 0,
        minimumEffect: effect,
        score: (rng, best, difficulty) => 5 + difficulty + (best ? effect : 0) + sd * normal(rng),
      })
      if (result.topRung) topRung += 1
    }
    const reached = error(plan.screen.probability, plan.screen.standardError, topRung, runs)
    expect(reached.standardErrors, reached.label).toBeLessThan(3.5)
    expect(plan.screen.probability).toBeGreaterThan(0.4)
    expect(plan.screen.probability).toBeLessThan(0.9)
  })
})
