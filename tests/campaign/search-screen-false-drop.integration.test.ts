import { describe, expect, it } from 'vitest'
import {
  asha,
  incumbent,
  runSearch,
  SEARCH_RANDOM_PROMOTION_RULE,
  type SearchAllocator,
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
  stringCodec,
  tasks,
} from './search-simulation-support'

const CHILDREN = 30
const UNITS = 24
const FIRST_RUNG = 6
const NOISE_SD = 0.2
const CELL_USD = 0.1
const PROPOSAL_USD = 0.3
const SHARE = 0.3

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

/**
 * The first rung of one search, from the ledger's decisions and the score
 * function: who rank kept, who the share drew, and for every child that scored
 * below every kept node, drawn or not, whether it beats the kept nodes' median
 * on the units a promotion opens. That last count is the known answer the lens
 * estimates from the drawn nodes alone.
 */
function firstRung(search: PlantedSearch) {
  const { state, labelOf, gain } = search
  let rungUnits: string[] = []
  let freshUnits: string[] = []
  const children = state
    .nodeIds()
    .filter((nodeId) => nodeId !== state.rootNodeId)
    .map((nodeId) => {
      const stages = searchNodeStages(state, nodeId, 'selection')
      if (rungUnits.length === 0) rungUnits = stages[0]!.units.map((unit) => unit.unitId)
      if (stages[1] && freshUnits.length === 0) {
        freshUnits = stages[1].units.map((unit) => unit.unitId)
      }
      return { label: labelOf.get(nodeId)!, rule: stages[1]?.opened?.rule ?? null }
    })
  expect(rungUnits).toHaveLength(FIRST_RUNG)
  expect(freshUnits).toHaveLength(FIRST_RUNG)
  expect(rungUnits.filter((unitId) => freshUnits.includes(unitId))).toEqual([])
  const rows = children.map((child) => ({
    ...child,
    rung: gain(child.label, rungUnits),
    fresh: gain(child.label, freshUnits),
  }))
  const kept = rows.filter((row) => row.rule !== null && row.rule !== SEARCH_RANDOM_PROMOTION_RULE)
  const drawn = rows.filter((row) => row.rule === SEARCH_RANDOM_PROMOTION_RULE)
  const cutoff = Math.min(...kept.map((row) => row.rung))
  const reference = median(
    [...kept, ...drawn.filter((row) => row.rung >= cutoff)].map((row) => row.fresh),
  )
  const dropped = rows.filter((row) => row.rung < cutoff)
  return {
    rows,
    kept,
    drawn,
    promoted: rows.filter((row) => row.rule !== null),
    reference,
    dropped: dropped.length,
    falseDrops: dropped.filter((row) => row.fresh > reference).length,
    sampled: drawn.filter((row) => row.rung < cutoff),
  }
}

/** Many searches at one spread of node quality: the lens's rate beside the known one. */
async function screenStudy(searches: number, effectSd: number) {
  const totals = { children: 0, drawn: 0, sampled: 0, lensFalse: 0, dropped: 0, knownFalse: 0 }
  const keptExcessOnRung: number[] = []
  const promotedExcessOnFresh: number[] = []
  for (let seed = 1; seed <= searches; seed++) {
    const search = await plantedSearch(seed, effectSd, asha({ randomPromotion: SHARE }))
    const known = firstRung(search)
    const lens = screenFalseDrop(search.state)
    const row = lens.data.rungs.find((rung) => rung.rung === 0)!

    // The lens reads the same sample the decisions name.
    expect(row.kept).toBe(known.kept.length)
    expect(row.drawn).toBe(known.drawn.length)
    expect(row.dropped).toBe(known.sampled.length)
    expect(row.sampled).toBe(known.sampled.length)
    expect(row.keptMedian!).toBeCloseTo(known.reference, 9)
    expect(row.falseDrops).toBe(known.sampled.filter((node) => node.fresh > known.reference).length)

    totals.children += CHILDREN
    totals.drawn += known.drawn.length
    totals.sampled += row.sampled
    totals.lensFalse += row.falseDrops
    totals.dropped += known.dropped
    totals.knownFalse += known.falseDrops

    // Operator yield reads a promoted node's gain from the units its first
    // promotion opened, over the cost of producing and screening it.
    const yields = operatorYield(search.state)
    const improve = yields.data.rows.find((entry) => entry.operator === 'improve')!
    const cost = PROPOSAL_USD / CHILDREN + FIRST_RUNG * CELL_USD
    expect(yields.data.evidence).toBe('units-after-first-promotion')
    expect(improve.yield.n).toBe(known.promoted.length)
    expect(improve.excluded).toBe(CHILDREN - known.promoted.length)
    expect(improve.yield.mean! * cost).toBeCloseTo(
      mean(known.promoted.map((node) => node.fresh)),
      9,
    )
    // How far the nodes that advanced stand above the average child, on the
    // units the rank read and on the units the promotion opened. The root's
    // own error is in every gain on the same units, so it cancels.
    keptExcessOnRung.push(
      mean(known.kept.map((node) => node.rung)) - mean(known.rows.map((node) => node.rung)),
    )
    promotedExcessOnFresh.push(
      mean(known.promoted.map((node) => node.fresh)) - mean(known.rows.map((node) => node.fresh)),
    )
  }
  return {
    ...totals,
    lensRate: totals.lensFalse / totals.sampled,
    knownRate: totals.knownFalse / totals.dropped,
    keptExcessOnRung,
    promotedExcessOnFresh,
  }
}

const standardError = (values: readonly number[]) => {
  const center = mean(values)
  const variance = mean(values.map((value) => (value - center) ** 2))
  return Math.sqrt(variance / (values.length - 1))
}

/** Three standard errors of a rate estimated from `n` sampled nodes. */
const sampleError = (rate: number, n: number) =>
  3 * Math.sqrt((Math.max(rate, 0.05) * (1 - Math.max(rate, 0.05))) / n)

describe('the random-promotion share of the screen', () => {
  it('recovers the known false-drop rate of a screen that ranks on noise alone', async () => {
    const study = await screenStudy(30, 0)

    // The share draws its nodes before their rank is read.
    expect(Math.abs(study.drawn / study.children - SHARE)).toBeLessThanOrEqual(
      3 * Math.sqrt((SHARE * (1 - SHARE)) / study.children),
    )
    expect(study.sampled).toBeGreaterThanOrEqual(60)
    // Every node is equally good, so a dropped node beats the kept median half the time.
    expect(Math.abs(study.knownRate - 0.5)).toBeLessThan(0.1)
    expect(Math.abs(study.lensRate - study.knownRate)).toBeLessThanOrEqual(
      sampleError(study.knownRate, study.sampled),
    )

    // Every child is equally good. On the units the rank read, the kept nodes
    // stand above the average child, which is what the rank picked them for;
    // on the units their promotion opened, the nodes operator yield samples
    // stand level with it.
    const picked = mean(study.keptExcessOnRung)
    const fresh = mean(study.promotedExcessOnFresh)
    expect(picked - 3 * standardError(study.keptExcessOnRung)).toBeGreaterThan(0)
    expect(picked).toBeGreaterThan(0.03)
    expect(Math.abs(fresh)).toBeLessThanOrEqual(3 * standardError(study.promotedExcessOnFresh))
  })

  it('recovers the known false-drop rate of a screen that separates its nodes', async () => {
    const study = await screenStudy(30, 0.5)

    expect(study.sampled).toBeGreaterThanOrEqual(60)
    expect(study.knownRate).toBeLessThan(0.25)
    expect(Math.abs(study.lensRate - study.knownRate)).toBeLessThanOrEqual(
      sampleError(study.knownRate, study.sampled),
    )
  })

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

    // The shipped command prints the same three readings from the ledger file.
    const shown = showSearch(first.ledgerText, ['--screen', '--estimates', '--operator-yield'])
    expect(shown.screenFalseDrop).toEqual(asPrinted(screenFalseDrop(first.state)))
    expect(shown.reportedEstimates).toEqual(asPrinted(reportedEstimates(first.state)))
    expect(shown.operatorYield).toEqual(asPrinted(operatorYield(first.state)))
    expect(screenFalseDrop(first.state).data.sampled).toBeGreaterThan(0)
    expect(operatorYield(first.state).data.evidence).toBe('units-after-first-promotion')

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
    const lens = screenFalseDrop(unshared.state)
    expect(lens.signal.value).toBeNull()
    expect(lens.data.sampled).toBe(0)
    expect(lens.data.rungs.every((rung) => rung.drawn === 0)).toBe(true)
    expect(lens.data.rungs[0]!.kept).toBeGreaterThan(0)
  })

  it('leaves operator yield on every unit in a search that never promotes', async () => {
    const search = await plantedSearch(4, 0.2, uniform())
    const yields = operatorYield(search.state)
    const improve = yields.data.rows.find((entry) => entry.operator === 'improve')!
    const everyUnit = tasks('s', UNITS).map((task) => task.unitId)
    const cost = PROPOSAL_USD / CHILDREN + UNITS * CELL_USD
    expect(yields.data.evidence).toBe('every-unit')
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
