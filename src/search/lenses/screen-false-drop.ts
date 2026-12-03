/**
 * `screenFalseDrop(state)`: how often the screen dropped a node it should have
 * kept, measured from the nodes a random-promotion share advanced.
 *
 * A rank screen (`asha`) advances the nodes with the best mean on a rung and
 * leaves the rest, so the ledger never shows how a dropped node would have
 * done. A random-promotion share (`asha({ randomPromotion })`) advances a
 * share of each rung's finishers whatever their rank, under
 * `SEARCH_RANDOM_PROMOTION_RULE`; those nodes are an unbiased sample of the
 * finishers, and the ones that scored below every rank-promoted node are an
 * unbiased sample of what the screen dropped.
 *
 * Per rung, from recorded decisions alone:
 * - a node is `kept` when an `advanced` decision under any other rule moved it
 *   off the rung, and `drawn` when the random rule did;
 * - a drawn node is `dropped` when its gain over the root on the rung's units
 *   is worse than that of every kept node; the other drawn nodes rank among
 *   the kept and join them;
 * - a node's fresh gain is its gain over the root on the units the promotion
 *   opened (`searchNodeStages`), which the screen never read;
 * - a dropped node is a false drop when its fresh gain beats the median fresh
 *   gain of the kept nodes: on evidence the screen did not have, it is better
 *   than a typical node the screen kept.
 *
 * The rate is false drops over sampled dropped nodes with a Wilson interval.
 * A screen that ranks on noise alone sits near 0.5; a screen that separates
 * its nodes sits near 0. Without a random-promotion share there is no sample
 * and the rate is null. Gains are in the objective's direction.
 */

import { SEARCH_RANDOM_PROMOTION_RULE } from '../../campaign/allocation'
import { searchNodeStages } from '../../campaign/estimate-node'
import type { SearchStateView, SearchUnitScore } from '../../campaign/search-state'
import { wilson } from '../../statistics'
import { medianInPlace } from '../../statistics/internal'
import { type LensResult, rankingSplit } from './shared'

export interface ScreenFalseDropRung {
  /** The rung the screen ranked on. */
  rung: number
  /** Nodes a rank promotion moved off the rung. */
  kept: number
  /** Nodes the random-promotion share moved off the rung. */
  drawn: number
  /** Of `drawn`, nodes that scored below every kept node on the rung: the
   * sample of what the screen dropped. 0 while no node was kept, because
   * there is then no rank to fall below. */
  dropped: number
  /** Of `dropped`, nodes with a fresh gain. */
  sampled: number
  /** Median fresh gain of the kept nodes and the drawn nodes that rank among
   * them; null when none has a fresh gain. */
  keptMedian: number | null
  /** Of `sampled`, nodes whose fresh gain beats `keptMedian`. */
  falseDrops: number
  /** `falseDrops` over `sampled`; null without a sample or a median. */
  rate: number | null
  /** The Wilson interval of `rate` at 95 %. */
  interval: [number, number] | null
}

export interface ScreenFalseDropData {
  split: 'train' | 'selection'
  /** How the rate is computed. */
  method: string
  /** One row per rung some node advanced from, lowest first. */
  rungs: ScreenFalseDropRung[]
  /** Sampled dropped nodes over every rung. */
  sampled: number
  falseDrops: number
  /** `falseDrops` over `sampled` across rungs; null without a sample. */
  rate: number | null
  interval: [number, number] | null
}

const METHOD =
  'per rung: nodes advanced under the random-promotion rule whose gain over the root on the rung is below every rank-promoted node are the sample of dropped nodes; a false drop is one whose gain over the root on the units its promotion opened beats the median such gain of the nodes the screen kept; rate with a Wilson interval at 95%'

interface Promotion {
  drawn: boolean
  /** Gain over the root on the units ranked before the promotion. */
  rungGain: number
  /** Gain over the root on the units the promotion opened; null without one. */
  freshGain: number | null
}

export function screenFalseDrop(
  state: SearchStateView,
): LensResult<ScreenFalseDropData, number | null> {
  const split = rankingSplit(state)
  const byRung = new Map<number, Promotion[]>()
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
    for (const node of state.nodes()) {
      if (node.nodeId === rootNodeId || node.status === 'invalid') continue
      const stages = searchNodeStages(state, node.nodeId, split)
      const ranked: SearchUnitScore[] = []
      for (const stage of stages) {
        if (stage.opened) {
          const rungGain = gain(ranked)
          if (rungGain !== null) {
            const rung = stage.opened.rung - 1
            const promotions = byRung.get(rung) ?? []
            promotions.push({
              drawn: stage.opened.rule === SEARCH_RANDOM_PROMOTION_RULE,
              rungGain,
              freshGain: gain(stage.units),
            })
            byRung.set(rung, promotions)
          }
        }
        ranked.push(...stage.units)
      }
    }
  }
  const rungs = [...byRung.entries()]
    .sort(([left], [right]) => left - right)
    .map(([rung, promotions]) => rungRow(rung, promotions))
  const sampled = rungs.reduce((total, row) => total + (row.rate === null ? 0 : row.sampled), 0)
  const falseDrops = rungs.reduce((total, row) => total + row.falseDrops, 0)
  const pooled = proportion(falseDrops, sampled)
  return {
    data: { split, method: METHOD, rungs, sampled, falseDrops, ...pooled },
    signal: { name: 'screenFalseDrop.rate', value: pooled.rate },
  }
}

function rungRow(rung: number, promotions: readonly Promotion[]): ScreenFalseDropRung {
  const kept = promotions.filter((promotion) => !promotion.drawn)
  const drawn = promotions.filter((promotion) => promotion.drawn)
  const cutoff = kept.length === 0 ? null : Math.min(...kept.map((promotion) => promotion.rungGain))
  const dropped = cutoff === null ? [] : drawn.filter((promotion) => promotion.rungGain < cutoff)
  const among = cutoff === null ? [] : drawn.filter((promotion) => promotion.rungGain >= cutoff)
  const reference = [...kept, ...among].flatMap((promotion) =>
    promotion.freshGain === null ? [] : [promotion.freshGain],
  )
  const keptMedian = reference.length === 0 ? null : medianInPlace(reference)
  const sample = dropped.flatMap((promotion) =>
    promotion.freshGain === null ? [] : [promotion.freshGain],
  )
  const falseDrops =
    keptMedian === null ? 0 : sample.filter((freshGain) => freshGain > keptMedian).length
  return {
    rung,
    kept: kept.length,
    drawn: drawn.length,
    dropped: dropped.length,
    sampled: sample.length,
    keptMedian,
    falseDrops,
    ...(keptMedian === null
      ? { rate: null, interval: null }
      : proportion(falseDrops, sample.length)),
  }
}

function proportion(
  count: number,
  n: number,
): { rate: number | null; interval: [number, number] | null } {
  if (n === 0) return { rate: null, interval: null }
  const interval = wilson(count, n)
  return { rate: interval.estimate, interval: [interval.lower, interval.upper] }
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
      `  rung ${row.rung}: kept ${row.kept}, drawn ${row.drawn}, dropped ${row.dropped}, sampled ${row.sampled}, kept median fresh gain ${median}, false drops ${row.falseDrops}, rate ${rate(row)}`,
    )
  }
  return lines.join('\n')
}
