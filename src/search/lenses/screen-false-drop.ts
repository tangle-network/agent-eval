/**
 * `screenFalseDrop(state)`: how often the screen dropped a node it should have
 * kept, measured from the nodes `asha`'s random-promotion share moved.
 *
 * A rank screen (`asha`) advances the nodes with the best mean on a rung and
 * leaves the rest, so the ledger never shows how a dropped node would have
 * done further on. `asha({ randomPromotion })` draws a share of each rung's
 * finishers before their rank is read and moves the drawn nodes that finished
 * outside the top one rung further under `SEARCH_RANDOM_PROMOTION_RULE`,
 * without ranking them there. When a later finisher moves such a node into the
 * top, the rank advances it too, as a second `advanced` decision under the
 * allocator's name; otherwise it is pruned at close. So the ledger records,
 * for every drawn node, the rank's own verdict on it, and the drawn nodes the
 * rank never advanced are a random sample of the nodes the screen dropped.
 *
 * Per rung k, from recorded decisions alone:
 * - `kept`: nodes an `advanced` decision to rung k + 1 under the rank rule
 *   moved, the drawn nodes the rank advanced too included;
 * - `dropped`: nodes the random-promotion share moved to rung k + 1 that the
 *   rank never advanced from rung k;
 * - a node's fresh gain is its gain over the root on rung k + 1's units (the
 *   stage its promotion opened, `searchNodeStages`), which the screen never
 *   read on rung k;
 * - a dropped node is a false drop when its fresh gain beats the median fresh
 *   gain of the kept nodes: measured one rung further, it would have stood in
 *   the upper half of the nodes the screen kept.
 *
 * The rate is false drops over dropped nodes with a fresh gain. Its interval
 * is a percentile bootstrap over nodes that resamples the kept nodes as well,
 * so the noise of their median is in it. A screen that ranks on noise alone
 * sits near 0.5; a screen that separates its nodes sits near 0. The rate is
 * a reversal rate on the next rung's units, which carry noise of their own: a
 * node with the same true gain as the kept median beats it half the time.
 * `refused` counts drawn nodes the budget, the cell limit or the deadline kept
 * on the rung; they are missing from the sample, and the kernel admits rank
 * decisions best first, so a large count leans the sample toward better
 * nodes. Without a random-promotion share there is no sample and the rate is
 * null. Gains are in the objective's direction.
 */

import { SEARCH_RANDOM_PROMOTION_RULE, searchRandomPromotionDrawn } from '../../campaign/allocation'
import { searchNodeStages } from '../../campaign/estimate-node'
import type { SearchNode, SearchStateView, SearchUnitScore } from '../../campaign/search-state'
import { makeRng, medianInPlace } from '../../statistics/internal'
import { type LensResult, rankingSplit } from './shared'

const INTERVAL_CONFIDENCE = 0.95
const INTERVAL_RESAMPLES = 2000

export interface ScreenFalseDropRung {
  /** The rung the screen ranked on. */
  rung: number
  /** Nodes the rank advanced from the rung, drawn ones included. */
  kept: number
  /** Nodes the random-promotion share moved from the rung, from outside the top. */
  drawn: number
  /** Of `drawn`, nodes the rank never advanced: the sample of what the screen
   * dropped. */
  dropped: number
  /** Of `dropped`, nodes with a fresh gain. */
  sampled: number
  /** Nodes the share drew on the rung that stayed on it, because the budget,
   * the cell limit or the deadline refused the rung they earned; missing from
   * the sample. */
  refused: number
  /** Median fresh gain of the kept nodes; null when none has one. */
  keptMedian: number | null
  /** Of `sampled`, nodes whose fresh gain beats `keptMedian`. */
  falseDrops: number
  /** `falseDrops` over `sampled`; null without a sample or a median. */
  rate: number | null
  /** Percentile-bootstrap interval of `rate` at 95 %, over kept and sampled
   * nodes; null without a rate. */
  interval: [number, number] | null
}

export interface ScreenFalseDropData {
  split: 'train' | 'selection'
  /** How the rate is computed. */
  method: string
  /** One row per rung some node advanced from, lowest first. */
  rungs: ScreenFalseDropRung[]
  /** Sampled dropped nodes over every rung with a rate. */
  sampled: number
  falseDrops: number
  /** `falseDrops` over `sampled` across rungs; null without a sample. */
  rate: number | null
  /** Percentile-bootstrap interval of `rate`, resampling within each rung. */
  interval: [number, number] | null
}

const METHOD =
  "per rung k: the nodes the random-promotion share moved to rung k + 1 that the rank never advanced are the sample of dropped nodes; a false drop is one whose gain over the root on rung k + 1's units beats the median such gain of the nodes the rank advanced; rate over sampled dropped nodes, with a percentile bootstrap at 95% that resamples kept and dropped nodes within each rung"

interface RungNodes {
  /** Fresh gains of the kept nodes that have one. */
  kept: number[]
  keptCount: number
  drawnCount: number
  droppedCount: number
  /** Fresh gains of the dropped nodes that have one. */
  sample: number[]
  refused: number
}

export function screenFalseDrop(
  state: SearchStateView,
): LensResult<ScreenFalseDropData, number | null> {
  const split = rankingSplit(state)
  const byRung = new Map<number, RungNodes>()
  const rootNodeId = state.rootNodeId
  if (state.header && rootNodeId !== null) {
    const sign = state.header.objective.direction === 'maximize' ? 1 : -1
    const rootMeans = new Map(
      state.unitScores(rootNodeId, split).map((unit) => [unit.unitId, unit.mean]),
    )
    const gain = (units: readonly SearchUnitScore[]): number | null => {
      let total = 0
      let pairs = 0
      for (const unit of units) {
        const rootMean = rootMeans.get(unit.unitId)
        if (rootMean === undefined) continue
        total += sign * (unit.mean - rootMean)
        pairs += 1
      }
      return pairs === 0 ? null : total / pairs
    }
    const rung = (k: number): RungNodes => {
      let entry = byRung.get(k)
      if (!entry) {
        entry = { kept: [], keptCount: 0, drawnCount: 0, droppedCount: 0, sample: [], refused: 0 }
        byRung.set(k, entry)
      }
      return entry
    }
    for (const node of state.nodes()) {
      if (node.nodeId === rootNodeId || node.status === 'invalid') continue
      const promotions = promotionsOf(node)
      const fresh = new Map<number, number | null>()
      for (const stage of searchNodeStages(state, node.nodeId, split)) {
        if (stage.opened) fresh.set(stage.opened.rung, gain(stage.units))
      }
      for (const [to, rules] of promotions) {
        const row = rung(to - 1)
        const freshGain = fresh.get(to) ?? null
        if (rules.rank) {
          row.keptCount += 1
          if (freshGain !== null) row.kept.push(freshGain)
        }
        if (rules.random) {
          row.drawnCount += 1
          if (!rules.rank) {
            row.droppedCount += 1
            if (freshGain !== null) row.sample.push(freshGain)
          }
        }
      }
      // A node drawn on a rung it reached by rank and pruned there: the
      // budget, the cell limit or the deadline refused its promotion.
      if (node.status === 'pruned') {
        const stood = Math.max(0, ...promotions.keys())
        const ranked = stood === 0 || promotions.get(stood)!.rank
        if (ranked && searchRandomPromotionDrawn(state, node.nodeId, stood)) {
          rung(stood).refused += 1
        }
      }
    }
  }
  const ordered = [...byRung.entries()].sort(([left], [right]) => left - right)
  const intervals = bootstrapIntervals(ordered.map(([, nodes]) => nodes))
  const rungs = ordered.map(([k, nodes], index) => rungRow(k, nodes, intervals.rungs[index]!))
  const counted = rungs.filter((row) => row.rate !== null)
  const sampled = counted.reduce((total, row) => total + row.sampled, 0)
  const falseDrops = counted.reduce((total, row) => total + row.falseDrops, 0)
  const rate = sampled === 0 ? null : falseDrops / sampled
  return {
    data: {
      split,
      method: METHOD,
      rungs,
      sampled,
      falseDrops,
      rate,
      interval: rate === null ? null : intervals.pooled,
    },
    signal: { name: 'screenFalseDrop.rate', value: rate },
  }
}

/** Per rung a node advanced to: whether a rank and a random decision moved it there. */
function promotionsOf(node: SearchNode): Map<number, { rank: boolean; random: boolean }> {
  const promotions = new Map<number, { rank: boolean; random: boolean }>()
  for (const { decision, rule } of node.decisions) {
    if (decision.status !== 'advanced') continue
    const entry = promotions.get(decision.rung) ?? { rank: false, random: false }
    if (rule === SEARCH_RANDOM_PROMOTION_RULE) entry.random = true
    else entry.rank = true
    promotions.set(decision.rung, entry)
  }
  return promotions
}

function falseDropCount(kept: readonly number[], sample: readonly number[]) {
  if (kept.length === 0) return null
  const median = medianInPlace([...kept])
  return { median, count: sample.filter((freshGain) => freshGain > median).length }
}

function rungRow(
  rung: number,
  nodes: RungNodes,
  interval: [number, number] | null,
): ScreenFalseDropRung {
  const counted = falseDropCount(nodes.kept, nodes.sample)
  const rate =
    counted === null || nodes.sample.length === 0 ? null : counted.count / nodes.sample.length
  return {
    rung,
    kept: nodes.keptCount,
    drawn: nodes.drawnCount,
    dropped: nodes.droppedCount,
    sampled: nodes.sample.length,
    refused: nodes.refused,
    keptMedian: counted === null ? null : counted.median,
    falseDrops: counted === null ? 0 : counted.count,
    rate,
    interval: rate === null ? null : interval,
  }
}

/**
 * Percentile-bootstrap intervals of every rung's rate and of the pooled rate:
 * each replicate resamples the kept and the sampled nodes of every rung with
 * replacement and recomputes the median and the counts. Seeded from the
 * gains, so a fixed ledger gives a fixed interval.
 */
function bootstrapIntervals(rungs: readonly RungNodes[]): {
  rungs: Array<[number, number] | null>
  pooled: [number, number] | null
} {
  const usable = rungs.map((nodes) => nodes.kept.length > 0 && nodes.sample.length > 0)
  if (!usable.some(Boolean)) return { rungs: rungs.map(() => null), pooled: null }
  const rng = makeRng(undefined, ...rungs.flatMap((nodes) => [nodes.kept, nodes.sample]))
  const draw = (values: readonly number[]) =>
    Array.from({ length: values.length }, () => values[Math.floor(rng() * values.length)]!)
  const perRung: number[][] = rungs.map(() => [])
  const pooled: number[] = []
  for (let replicate = 0; replicate < INTERVAL_RESAMPLES; replicate++) {
    let count = 0
    let sampled = 0
    rungs.forEach((nodes, index) => {
      if (!usable[index]) return
      const sample = draw(nodes.sample)
      const counted = falseDropCount(draw(nodes.kept), sample)!
      perRung[index]!.push(counted.count / sample.length)
      count += counted.count
      sampled += sample.length
    })
    pooled.push(count / sampled)
  }
  return {
    rungs: perRung.map((values, index) => (usable[index] ? percentile(values) : null)),
    pooled: percentile(pooled),
  }
}

function percentile(values: number[]): [number, number] {
  values.sort((left, right) => left - right)
  const alpha = 1 - INTERVAL_CONFIDENCE
  const lower = Math.floor((alpha / 2) * values.length)
  const upper = Math.max(lower, Math.floor((1 - alpha / 2) * values.length) - 1)
  return [values[lower]!, values[upper]!]
}

/** The lens as text, for `agent-eval search show --screen`. */
export function formatScreenFalseDrop(
  result: LensResult<ScreenFalseDropData, number | null>,
): string {
  const { data } = result
  const rate = (row: { rate: number | null; interval: [number, number] | null }) =>
    row.rate === null || row.interval === null
      ? 'no rate'
      : `${row.rate.toFixed(3)} [${row.interval[0].toFixed(3)}, ${row.interval[1].toFixed(3)}]`
  const lines = [
    `screen false-drop rate (${data.split} split): ${rate(data)} from ${data.falseDrops} of ${data.sampled} sampled dropped nodes`,
  ]
  if (data.rungs.length === 0) lines.push('  no node advanced from a rung')
  else if (data.rungs.every((row) => row.drawn === 0)) {
    lines.push('  no random promotions: the search ran without a random-promotion share')
  }
  for (const row of data.rungs) {
    const median = row.keptMedian === null ? 'unknown' : row.keptMedian.toFixed(4)
    lines.push(
      `  rung ${row.rung}: kept ${row.kept}, drawn ${row.drawn}, dropped ${row.dropped}, sampled ${row.sampled}, refused ${row.refused}, kept median fresh gain ${median}, false drops ${row.falseDrops}, rate ${rate(row)}`,
    )
  }
  return lines.join('\n')
}
