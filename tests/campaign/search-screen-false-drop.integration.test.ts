import { describe, expect, it } from 'vitest'
import {
  asha,
  incumbent,
  runSearch,
  SEARCH_RANDOM_PROMOTION_RULE,
  type SearchAllocator,
  type SearchNode,
  type SearchPolicy,
  type SearchProposerPort,
  type SearchStateView,
  searchNodeStages,
  uniform,
} from '../../src/campaign'
import { operatorYield, reportedEstimates, screenFalseDrop } from '../../src/search'
import {
  asPrinted,
  batchProposer,
  mean,
  normal,
  opening,
  openRecorder,
  scoringExecutor,
  seeded,
  showSearch,
  source,
  stringCodec,
  tasks,
} from './search-simulation-support'

const CHILDREN = 30
const UNITS = 24
const FIRST_RUNG = 6
const NOISE_SD = 0.2
const CELL_USD = 0.1
const PROPOSAL_USD = 0.3
const SHARE = 0.4
const SEARCHES = 20

interface PlantedSearch {
  state: SearchStateView
  /** The ledger's bytes: the file the search leaves on disk. */
  ledgerText: string
  /** The planted label of each node. */
  labelOf: Map<string, string>
  /** A node's gain over the root on the given units, from the score function itself. */
  gain: (label: string, unitIds: readonly string[]) => number
}

/**
 * One search of the root and `CHILDREN` children. A score is the node's
 * quality, the unit's difficulty and the cell's own noise, each a pure
 * function of the seed, so the test knows every node's score on every unit
 * whether or not the search ran the cell.
 */
async function plantedSearch(
  seed: number,
  effectSd: number,
  allocation: SearchAllocator,
): Promise<PlantedSearch> {
  const labels = Array.from(
    { length: CHILDREN },
    (_, index) => `child-${String(index).padStart(2, '0')}`,
  )
  const quality = (label: string) =>
    label === 'root' ? 0 : effectSd * normal(seeded(seed, 'quality', label))
  const score = (label: string, unitId: string) =>
    quality(label) +
    seeded(seed, 'difficulty', unitId)() +
    NOISE_SD * normal(seeded(seed, label, unitId))
  const { recorder, text } = await openRecorder(
    `planted-${seed}`,
    opening({
      subject: 'planted',
      selection: tasks('s', UNITS),
      policy: { expansion: 'incumbent', allocation: allocation.name, seed },
      maxNodes: 1 + CHILDREN,
    }),
  )
  const labelOf = new Map<string, string>()
  const result = await runSearch({
    recorder,
    root: 'root',
    codec: stringCodec,
    policy: incumbent(),
    allocation,
    proposer: batchProposer(labels, PROPOSAL_USD),
    executor: scoringExecutor((work) => {
      labelOf.set(work.nodeId, work.artifact)
      return score(work.artifact, work.unitId)
    }, CELL_USD),
  })
  return {
    state: result.state,
    ledgerText: text(),
    labelOf,
    gain: (label, unitIds) =>
      mean(unitIds.map((unitId) => score(label, unitId) - score('root', unitId))),
  }
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
}

/** Whether a rank and a random decision moved the node to `rung`. */
function movedTo(node: SearchNode, rung: number) {
  let rank = false
  let random = false
  for (const { decision, rule } of node.decisions) {
    if (decision.status !== 'advanced' || decision.rung !== rung) continue
    if (rule === SEARCH_RANDOM_PROMOTION_RULE) random = true
    else rank = true
  }
  return { rank, random }
}

/**
 * The first rung of one search, from its decisions and the score function:
 * every child with whether the rank advanced it and whether the share drew
 * it, its gain on the units rung 1 adds, and the median of that gain over the
 * children the rank kept.
 */
function firstRung(search: PlantedSearch) {
  const { state, labelOf, gain } = search
  let freshUnits: string[] = []
  const rows = state
    .nodes()
    .filter((node) => node.nodeId !== state.rootNodeId)
    .map((node) => {
      const stage = searchNodeStages(state, node.nodeId, 'selection')[1]
      if (stage?.opened?.rung === 1 && freshUnits.length === 0) {
        freshUnits = stage.units.map((unit) => unit.unitId)
      }
      return { node, label: labelOf.get(node.nodeId)!, ...movedTo(node, 1) }
    })
  expect(freshUnits).toHaveLength(FIRST_RUNG)
  const scored = rows.map((row) => ({ ...row, fresh: gain(row.label, freshUnits) }))
  const kept = scored.filter((row) => row.rank)
  const reference = median(kept.map((row) => row.fresh))
  const dropped = scored.filter((row) => !row.rank)
  return {
    kept,
    dropped,
    drawn: scored.filter((row) => row.random),
    sample: dropped.filter((row) => row.random),
    reference,
    falseDrops: dropped.filter((row) => row.fresh > reference).length,
    rankPromotions: (rung: number) => rows.filter(({ node }) => movedTo(node, rung).rank).length,
  }
}

/** A ratio of sums over searches and its standard error with each search a cluster. */
function clusteredRate(counts: readonly number[], totals: readonly number[]) {
  const count = counts.reduce((sum, value) => sum + value, 0)
  const total = totals.reduce((sum, value) => sum + value, 0)
  const rate = count / total
  const squares = counts.reduce((sum, value, index) => sum + (value - rate * totals[index]!) ** 2, 0)
  const clusters = counts.length
  return { rate, total, error: Math.sqrt((clusters / (clusters - 1)) * squares) / total }
}

const standardError = (values: readonly number[]) => {
  const center = mean(values)
  const variance = mean(values.map((value) => (value - center) ** 2))
  return Math.sqrt(variance / (values.length - 1))
}

/**
 * Every seed run twice: once with the share, which the lens reads, and once
 * without, where the known answer comes from: the children the rank never
 * advanced from the first rung, each scored on the units rung 1 adds by the
 * score function itself, against the median of the children it kept.
 */
async function screenStudy(effectSd: number) {
  const lens = { falseDrops: [] as number[], sampled: [] as number[] }
  const known = { falseDrops: [] as number[], dropped: [] as number[] }
  let neverAdvanced = 0
  let drawnOfThose = 0
  const rankDifference = new Map<number, number[]>([
    [1, []],
    [2, []],
  ])
  for (let seed = 1; seed <= SEARCHES; seed++) {
    const shared = await plantedSearch(seed, effectSd, asha({ randomPromotion: SHARE }))
    const plain = await plantedSearch(seed, effectSd, asha())
    const withShare = firstRung(shared)
    const without = firstRung(plain)
    expect(without.drawn).toHaveLength(0)

    const row = screenFalseDrop(shared.state).data.rungs.find((rung) => rung.rung === 0)!
    // The lens reads the sample the decisions name.
    expect(row.kept).toBe(withShare.kept.length)
    expect(row.drawn).toBe(withShare.drawn.length)
    expect(row.dropped).toBe(withShare.sample.length)
    expect(row.sampled).toBe(withShare.sample.length)
    expect(row.refused).toBe(0)
    expect(row.keptMedian!).toBeCloseTo(withShare.reference, 9)
    expect(row.falseDrops).toBe(
      withShare.sample.filter((node) => node.fresh > withShare.reference).length,
    )
    lens.falseDrops.push(row.falseDrops)
    lens.sampled.push(row.sampled)
    known.falseDrops.push(without.falseDrops)
    known.dropped.push(without.dropped.length)
    neverAdvanced += withShare.dropped.length
    drawnOfThose += withShare.sample.length
    for (const [rung, differences] of rankDifference) {
      differences.push(withShare.rankPromotions(rung) - without.rankPromotions(rung))
    }
  }
  return {
    lens: clusteredRate(lens.falseDrops, lens.sampled),
    known: clusteredRate(known.falseDrops, known.dropped),
    neverAdvanced,
    drawnOfThose,
    rankDifference,
  }
}

describe('the random-promotion share of the screen', () => {
  it.each([
    { effectSd: 0, regime: 'ranks on noise alone' },
    { effectSd: 0.1, regime: 'half separates its nodes' },
    { effectSd: 0.5, regime: 'separates its nodes' },
  ])(
    'recovers the known false-drop rate of a screen that $regime',
    async ({ effectSd }) => {
      const study = await screenStudy(effectSd)

      // The draw ignores the rank: of the children the rank never advanced,
      // the share drew its own fraction.
      expect(Math.abs(study.drawnOfThose / study.neverAdvanced - SHARE)).toBeLessThanOrEqual(
        3 * Math.sqrt((SHARE * (1 - SHARE)) / study.neverAdvanced),
      )
      expect(study.lens.total).toBeGreaterThanOrEqual(80)
      if (effectSd === 0) {
        // Every node is equally good: a dropped node beats the kept median half the time.
        expect(Math.abs(study.known.rate - 0.5)).toBeLessThan(0.1)
      }
      if (effectSd === 0.5) expect(study.known.rate).toBeLessThan(0.25)
      const floor = Math.sqrt(0.05 * 0.95 * (1 / study.lens.total + 1 / study.known.total))
      expect(Math.abs(study.lens.rate - study.known.rate)).toBeLessThanOrEqual(
        3 * Math.max(Math.hypot(study.lens.error, study.known.error), floor),
      )

      // A drawn node is measured, not kept: the rank advances as many nodes
      // from each rung with the share as without it.
      for (const [rung, differences] of study.rankDifference) {
        expect(
          Math.abs(mean(differences)),
          `rank promotions to rung ${rung}: ${differences.join(', ')}`,
        ).toBeLessThanOrEqual(3 * standardError(differences))
      }
    },
    300_000,
  )

  it('draws the same nodes on a rerun, and none at the default share', async () => {
    const decisions = (state: SearchStateView) =>
      state
        .nodes()
        .map((node) =>
          node.decisions.map((record) => [node.nodeId, record.decision.status, record.rule]),
        )
    const first = await plantedSearch(3, 0.2, asha({ randomPromotion: SHARE }))
    const second = await plantedSearch(3, 0.2, asha({ randomPromotion: SHARE }))
    expect(decisions(second.state)).toEqual(decisions(first.state))
    const rules = decisions(first.state)
      .flat()
      .map(([, , rule]) => rule)
    expect(rules).toContain(SEARCH_RANDOM_PROMOTION_RULE)
    expect(rules).toContain(asha({ randomPromotion: SHARE }).name)
    // A drawn node the rank never advanced is pruned at close.
    for (const node of first.state.nodes()) {
      const moved = movedTo(node, 1)
      if (moved.random && !moved.rank) expect(node.status).toBe('pruned')
    }

    // The shipped command prints the same three readings from the ledger file.
    const shown = showSearch(first.ledgerText, ['--screen', '--estimates', '--operator-yield'])
    expect(shown.screenFalseDrop).toEqual(asPrinted(screenFalseDrop(first.state)))
    expect(shown.reportedEstimates).toEqual(asPrinted(reportedEstimates(first.state)))
    expect(shown.operatorYield).toEqual(asPrinted(operatorYield(first.state)))
    const lens = screenFalseDrop(first.state)
    expect(lens.data.sampled).toBeGreaterThan(0)
    expect(lens.data.interval![0]).toBeLessThanOrEqual(lens.data.rate!)
    expect(lens.data.interval![1]).toBeGreaterThanOrEqual(lens.data.rate!)

    // The default is no share: the allocator keeps its name and every promotion is a rank's.
    expect(asha().name).toBe('asha')
    expect(asha({ randomPromotion: 0 }).name).toBe('asha')
    expect(asha({ randomPromotion: 0.25 }).name).toBe(
      'asha(units=6,eta=3,train=2,reps=1,random=0.25)',
    )
    expect(() => asha({ randomPromotion: 1.5 })).toThrow(/randomPromotion/)
    const unshared = await plantedSearch(3, 0.2, asha())
    expect(
      decisions(unshared.state)
        .flat()
        .map(([, , rule]) => rule),
    ).not.toContain(SEARCH_RANDOM_PROMOTION_RULE)
    const none = screenFalseDrop(unshared.state)
    expect(none.signal.value).toBeNull()
    expect(none.data.sampled).toBe(0)
    expect(none.data.rungs.every((rung) => rung.drawn === 0)).toBe(true)
    expect(none.data.rungs[0]!.kept).toBeGreaterThan(0)
  })

  it('reads operator yield on every unit in a search that never promotes', async () => {
    const search = await plantedSearch(4, 0.2, uniform())
    const yields = operatorYield(search.state)
    const improve = yields.data.rows.find((entry) => entry.operator === 'improve')!
    const everyUnit = tasks('s', UNITS).map((task) => task.unitId)
    const cost = PROPOSAL_USD / CHILDREN + UNITS * CELL_USD
    expect(improve.yield.n).toBe(CHILDREN)
    expect(improve.excluded).toBe(0)
    expect(improve.yield.mean! * cost).toBeCloseTo(
      mean(
        [...search.labelOf.values()].flatMap((label) =>
          label === 'root' ? [] : [search.gain(label, everyUnit)],
        ),
      ),
      9,
    )
    expect(screenFalseDrop(search.state).data.rungs).toEqual([])
  })
})

/** Children per operator, and each operator's planted mean and spread of child quality. */
const PER_OPERATOR = 20
const OPERATORS = {
  draft: { mean: 0.1, sd: 0.05 },
  improve: { mean: -0.4, sd: 0.2 },
} as const

/**
 * One search under `asha` whose root is expanded twice: once by `draft`, once
 * by `improve`, each into `PER_OPERATOR` children whose quality is drawn
 * around the operator's planted mean.
 */
async function twoOperatorSearch(seed: number) {
  const name = 'two-operators'
  const policy: SearchPolicy = {
    name,
    expand(view) {
      if (view.expansions >= 2 || !view.screened.includes(view.rootNodeId)) return null
      return {
        parents: [view.rootNodeId],
        operator: view.expansions === 0 ? 'draft' : 'improve',
        selection: { rule: name, evidence: {} },
      }
    },
    leader: (view) => view.rootNodeId,
  }
  const proposerSource = source('two-operators')
  const proposer: SearchProposerPort<string> = {
    name,
    kind: 'optimizer',
    source: proposerSource,
    execution: { kind: 'deterministic', source: proposerSource },
    childrenPerProposal: PER_OPERATOR,
    async propose(request) {
      return {
        children: Array.from({ length: PER_OPERATOR }, (_, index) => {
          const label = `${request.operator}-${String(index).padStart(2, '0')}`
          return { artifact: label, label, rationale: 'planted' }
        }),
        accounting: {
          tokens: { status: 'known', inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
          cost: { status: 'known', usd: PROPOSAL_USD, source: 'pricing-table' },
        },
      }
    },
  }
  const quality = (label: string) => {
    if (label === 'root') return 0
    const planted = OPERATORS[label.split('-')[0] as keyof typeof OPERATORS]
    return planted.mean + planted.sd * normal(seeded(seed, 'quality', label))
  }
  const score = (label: string, unitId: string) =>
    quality(label) +
    seeded(seed, 'difficulty', unitId)() +
    NOISE_SD * normal(seeded(seed, label, unitId))
  const allocation = asha()
  const { recorder } = await openRecorder(
    `operators-${seed}`,
    opening({
      subject: 'operators',
      selection: tasks('s', UNITS),
      policy: { expansion: name, allocation: allocation.name, seed },
      maxNodes: 1 + 2 * PER_OPERATOR,
    }),
  )
  const labelOf = new Map<string, string>()
  const { state } = await runSearch({
    recorder,
    root: 'root',
    codec: stringCodec,
    policy,
    allocation,
    proposer,
    executor: scoringExecutor((work) => {
      labelOf.set(work.nodeId, work.artifact)
      return score(work.artifact, work.unitId)
    }, CELL_USD),
  })
  const gain = (label: string, unitIds: readonly string[]) =>
    mean(unitIds.map((unitId) => score(label, unitId) - score('root', unitId)))
  return { state, labelOf, gain, quality }
}

describe('operator yield under a rank screen', () => {
  it('recovers each operator mean child gain, and a bad operator keeps a negative weight', async () => {
    const cost = PROPOSAL_USD / PER_OPERATOR + FIRST_RUNG * CELL_USD
    const recovered = { draft: [] as number[], improve: [] as number[] }
    const survivorsOfImprove: number[] = []
    for (let seed = 1; seed <= 10; seed++) {
      const { state, labelOf, gain, quality } = await twoOperatorSearch(seed)
      const yields = operatorYield(state)
      let firstRungUnits: string[] = []
      for (const node of state.nodes()) {
        if (node.nodeId === state.rootNodeId) continue
        firstRungUnits = searchNodeStages(state, node.nodeId, 'selection')[0]!.units.map(
          (unit) => unit.unitId,
        )
        break
      }
      expect(firstRungUnits).toHaveLength(FIRST_RUNG)
      for (const operator of ['draft', 'improve'] as const) {
        const row = yields.data.rows.find((entry) => entry.operator === operator)!
        const children = [...labelOf.values()].filter((label) => label.startsWith(operator))
        // Every child is a sample, whatever the screen did with it.
        expect(row.yield.n).toBe(PER_OPERATOR)
        expect(row.excluded).toBe(0)
        // A sample is the child's gain on its first rung over the cost of
        // producing and screening it.
        expect(row.yield.mean! * cost).toBeCloseTo(
          mean(children.map((label) => gain(label, firstRungUnits))),
          9,
        )
        recovered[operator].push(row.yield.mean! * cost)
      }
      // The bad operator has more than enough samples for a weight, and it is
      // negative. Every gain shares the root's error on the first rung, so a
      // good operator's weight can dip below 0 in one search; the order of the
      // two cannot, because that error cancels between them.
      expect(yields.signal.value.improve!).toBeLessThan(0)
      expect(yields.signal.value.draft!).toBeGreaterThan(yields.signal.value.improve!)
      // What the screen kept of the bad operator looks far better than the operator.
      const kept = state
        .nodes()
        .filter(
          (node) => labelOf.get(node.nodeId)?.startsWith('improve') && movedTo(node, 1).rank,
        )
        .map((node) => quality(labelOf.get(node.nodeId)!))
      if (kept.length > 0) survivorsOfImprove.push(mean(kept))
    }
    for (const operator of ['draft', 'improve'] as const) {
      const values = recovered[operator]
      expect(
        Math.abs(mean(values) - OPERATORS[operator].mean),
        `${operator}: ${values.join(', ')}`,
      ).toBeLessThanOrEqual(3 * standardError(values))
    }
    expect(mean(survivorsOfImprove)).toBeGreaterThan(OPERATORS.improve.mean)
  }, 300_000)
})
