/**
 * The noise floor of a search path: how large a difference between two nodes
 * must be before it is more than the path's own noise.
 *
 * An A/A search (`runNoiseFloor`) runs one design as several nodes through one
 * executor, its lanes and its judge. Every node is the same design, so every
 * difference between two of them is noise and every win the claim's decision
 * awards is false. `noiseFloor` reads that ledger into a `NoiseFloorRecord`:
 * the variance of a per-unit difference between two runs of one design, and
 * how often the claim's decision promotes one copy over another, each with an
 * interval. A plan sizes a claim from the variance (`noiseFloorDifference`). A
 * claim is read against the false-win rate: a path whose rate sits above the
 * rule's nominal rate promotes more often than the claim states.
 *
 * `measureNoiseFloor` is the same computation over arms a caller already
 * holds, such as rows a server read from its database.
 */

import { compareCodeUnits, hashCanonical } from '../ledger-core/canonical'
import { decidePairedPromotion } from '../paired-promotion-decision'
import { confidenceInterval, wilson } from '../statistics'
import { zQuantile } from '../statistics/internal'
import { normalizeSignedZero as plain } from '../statistics/normalize-signed-zero'
import { searchCellSetDigest, seedFromDigest } from './estimate-node'
import { SearchLedgerError } from './search-ledger-errors'
import type {
  SearchClaimEstimator,
  SearchLedgerHash,
  SearchSourceRef,
  SearchUnknown,
} from './search-ledger-types'
import { type SearchScoredCell, type SearchStateView, searchUnitScores } from './search-state'

/** The expansion policy an A/A search records as its `policy.expansion`. */
export const NOISE_FLOOR_EXPANSION = 'noise-floor-replicates'

const INTERVAL_CONFIDENCE = 0.95
const DECISION_CONFIDENCE = 0.95
const DECISION_RESAMPLES = 2000
const VARIANCE_RESAMPLES = 2000

/**
 * Every choice the record's numbers depend on. Its digest is the record's
 * revision; change a value here whenever the computation changes, so the
 * revision moves with it.
 */
const NOISE_FLOOR_DEFINITION = {
  name: 'tangle.noise-floor.2026-12',
  arms: 'every node not decided invalid, in registration order, the root first',
  units: 'units every arm scored, in unitId order',
  pairedDifference: {
    variance:
      'mean over units of twice the variance of the arms unit means: the variance of the difference between two runs of the design on one unit',
    interval: 'percentile bootstrap of that mean over units, seeded from the per-unit values',
    confidence: INTERVAL_CONFIDENCE,
    resamples: VARIANCE_RESAMPLES,
  },
  falseWin: {
    comparisons:
      'arms paired in registration order (first with second, third with fourth), each pair on consecutive blocks of comparisonUnits units in unitId order',
    call: 'decidePairedPromotion(earlier, later) on per-unit means in the objective direction, as the search claim decides a finalist against the root',
    threshold: 0,
    minPairs: 'every unit of the block',
    confidence: DECISION_CONFIDENCE,
    resamples: DECISION_RESAMPLES,
    estimator:
      'binary with scale s when every unit mean is one cell and every score is 0 or s; otherwise continuous',
    seed: 'the first 32 bits of the cellSetDigest of the two arms cells in the block',
    interval: 'Wilson',
    intervalConfidence: INTERVAL_CONFIDENCE,
  },
} as const

/** The procedure every `NoiseFloorRecord` names. */
export const NOISE_FLOOR_RULE: SearchSourceRef = {
  uri: 'npm:@tangle-network/agent-eval#noiseFloor',
  revision: hashCanonical(NOISE_FLOOR_DEFINITION),
}

export interface NoiseFloorOptions {
  /**
   * Units in one comparison: the unit count of the claim the floor is read
   * for. Default: every unit all arms scored, which gives one comparison per
   * pair of arms. A smaller count gives one comparison per block of that many
   * units, so one A/A run yields more of them.
   */
  comparisonUnits?: number
  /** Confidence of the claim decision. Default 0.95, the search claim's for
   * one finalist; a claim over k finalists decides each at `1 - 0.05 / k`. */
  confidence?: number
  /** Bootstrap resamples of the claim decision. Default 2000, the search claim's. */
  resamples?: number
}

/** One run of the design: every scored cell of one node on the measured split. */
export interface NoiseFloorArm {
  nodeId: string
  cells: readonly SearchScoredCell[]
}

/** A count over the comparisons, as a rate with its interval. */
export interface NoiseFloorRate {
  count: number
  /** `count` over the comparisons; null without a comparison. */
  rate: number | null
  /** The Wilson interval of `rate` at 95 %; null without a comparison. */
  interval: [number, number] | null
  /** The rate the decision's confidence states. */
  nominal: number
}

export interface NoiseFloorMeasure {
  /** Runs of the design, the root included. */
  arms: number
  /** Units every arm scored. Only these enter the numbers. */
  units: number
  /** Units some arm did not score. */
  incompleteUnits: number
  pairedDifference: {
    /**
     * Variance of the difference between two runs of the design on one unit,
     * in the metric's units squared. A contrast of two different designs has
     * at least this variance; a real effect that differs by unit adds to it.
     * Null with fewer than 2 arms or no complete unit.
     */
    variance: number | null
    /** Percentile-bootstrap interval of `variance` over units at `confidence`;
     * null with fewer than 2 units. */
    interval: [number, number] | null
    confidence: number
  }
  falseWin: {
    /** Units in each comparison. */
    comparisonUnits: number
    /** Confidence of the claim decision each comparison ran. */
    confidence: number
    resamples: number
    /** The paired estimator the decision used, fixed once for every comparison. */
    estimator: SearchClaimEstimator
    /** Independent comparisons: pairs of arms times unit blocks. */
    comparisons: number
    /** Comparisons the decision refused for lack of evidence: too few units,
     * or an interval with no width. They count as no win. */
    undecided: number
    /** The later copy promoted over the earlier one: the claim's false win.
     * Its nominal rate is half of `1 - confidence`. */
    win: NoiseFloorRate
    /** Either copy promoted over the other. Its nominal rate is
     * `1 - confidence`, and it holds twice the events of `win`. */
    eitherDirection: NoiseFloorRate
    /**
     * Whether both nominal rates lie inside their intervals. False means the
     * path promotes a copy of a design over itself more or less often than
     * the rule states; null without a comparison.
     */
    consistent: boolean | null
  }
}

/** The noise floor of one design on one path, read from its A/A search. */
export interface NoiseFloorRecord extends NoiseFloorMeasure {
  rule: SearchSourceRef
  /** The A/A search at the position read: the triple a search header's
   * `derivedFrom` takes. */
  source: { searchId: string; nodeId: string; headHash: SearchLedgerHash }
  /** The design's content digest: the root's `artifactDigest`. */
  design: SearchLedgerHash
  metric: string
  direction: 'maximize' | 'minimize'
  /** The judge the search header names, or its stated reason for naming none. */
  judge: SearchSourceRef | SearchUnknown
  /** The split measured: selection when the search declares one, else train. */
  split: 'selection' | 'train'
  /** Lanes the measured cells ran on, in code-unit order. */
  lanes: string[]
}

/** True when the search ran as an A/A (`runNoiseFloor`). */
export function isNoiseFloorSearch(state: SearchStateView): boolean {
  return state.header?.policy.expansion === NOISE_FLOOR_EXPANSION
}

/**
 * The noise floor of an A/A search. Throws for a search that did not run as
 * one: between different designs a difference is not noise alone.
 */
export function noiseFloor(
  state: SearchStateView,
  options: NoiseFloorOptions = {},
): NoiseFloorRecord {
  const header = state.header
  if (!header) throw new SearchLedgerError(`search ${state.searchId} has not been opened`)
  if (!isNoiseFloorSearch(state)) {
    throw new SearchLedgerError(
      `search ${state.searchId} did not run as an A/A: its expansion policy is ${header.policy.expansion}, not ${NOISE_FLOOR_EXPANSION}`,
    )
  }
  const rootNodeId = state.rootNodeId
  if (rootNodeId === null || !state.head) {
    throw new SearchLedgerError(`search ${state.searchId} has no root node yet`)
  }
  const split = header.splits.selection.tasks.length > 0 ? 'selection' : 'train'
  const nodes = state.nodes().filter((node) => node.status !== 'invalid')
  const lanes = new Set<string>()
  for (const node of nodes) {
    for (const cell of state.cells({ nodeId: node.nodeId })) {
      if (cell.split === split && cell.score !== null && cell.lane !== null) lanes.add(cell.lane)
    }
  }
  const measure = measureNoiseFloor(
    {
      split,
      direction: header.objective.direction,
      arms: nodes.map((node) => ({
        nodeId: node.nodeId,
        cells: state.scoredCells(node.nodeId, split),
      })),
    },
    options,
  )
  return {
    rule: NOISE_FLOOR_RULE,
    source: { searchId: state.searchId, nodeId: rootNodeId, headHash: state.head.entryHash },
    design: state.node(rootNodeId)!.artifactDigest,
    metric: header.objective.metric,
    direction: header.objective.direction,
    judge: header.objective.judge,
    split,
    lanes: [...lanes].sort(compareCodeUnits),
    ...measure,
  }
}

/**
 * `noiseFloor` over arms a caller already holds. Every arm must be a run of
 * the same design through the same path; the function cannot check that.
 */
export function measureNoiseFloor(
  input: {
    split: 'selection' | 'train'
    direction: 'maximize' | 'minimize'
    arms: readonly NoiseFloorArm[]
  },
  options: NoiseFloorOptions = {},
): NoiseFloorMeasure {
  const confidence = options.confidence ?? DECISION_CONFIDENCE
  if (!Number.isFinite(confidence) || confidence <= 0 || confidence >= 1) {
    throw new TypeError(`noiseFloor: confidence must be between 0 and 1, got ${confidence}`)
  }
  const resamples = positiveInteger('resamples', options.resamples ?? DECISION_RESAMPLES)
  const arms = input.arms.map((arm) => {
    const cells = new Map<string, SearchScoredCell[]>()
    for (const cell of arm.cells) {
      const unit = cells.get(cell.unitId)
      if (unit) unit.push(cell)
      else cells.set(cell.unitId, [cell])
    }
    const means = new Map(searchUnitScores(arm.cells).map((unit) => [unit.unitId, unit.mean]))
    return { nodeId: arm.nodeId, cells, means }
  })
  const everyUnit = new Set<string>()
  for (const arm of arms) for (const unitId of arm.means.keys()) everyUnit.add(unitId)
  const unitIds = [...everyUnit]
    .filter((unitId) => arms.every((arm) => arm.means.has(unitId)))
    .sort(compareCodeUnits)
  const comparisonUnits = positiveInteger(
    'comparisonUnits',
    options.comparisonUnits ?? Math.max(1, unitIds.length),
  )

  // Twice the variance of the arms on one unit is the variance of the
  // difference between two of them there; for two arms it is their squared
  // difference.
  const perUnit =
    arms.length < 2
      ? []
      : unitIds.map((unitId) => {
          const values = arms.map((arm) => arm.means.get(unitId)!)
          const mean = sum(values) / values.length
          return (2 * sum(values.map((value) => (value - mean) ** 2))) / (values.length - 1)
        })
  const spread =
    perUnit.length < 2
      ? null
      : confidenceInterval(perUnit, INTERVAL_CONFIDENCE, { resamples: VARIANCE_RESAMPLES })

  const estimator = pairedEstimator(input.arms)
  const maximize = input.direction === 'maximize'
  let comparisons = 0
  let undecided = 0
  let wins = 0
  let either = 0
  for (let pair = 0; pair + 1 < arms.length; pair += 2) {
    const earlier = arms[pair]!
    const later = arms[pair + 1]!
    for (let start = 0; start + comparisonUnits <= unitIds.length; start += comparisonUnits) {
      const block = unitIds.slice(start, start + comparisonUnits)
      const seed = seedFromDigest(
        searchCellSetDigest({
          nodeId: later.nodeId,
          against: earlier.nodeId,
          split: input.split,
          nodeCells: block.flatMap((unitId) => later.cells.get(unitId)!),
          againstCells: block.flatMap((unitId) => earlier.cells.get(unitId)!),
        }),
      )
      const before = block.map((unitId) => earlier.means.get(unitId)!)
      const after = block.map((unitId) => later.means.get(unitId)!)
      const decide = (from: number[], to: number[]) =>
        // `to - from` is the improvement in either direction.
        decidePairedPromotion(maximize ? from : to, maximize ? to : from, {
          confidence,
          threshold: 0,
          minPairs: comparisonUnits,
          resamples,
          seed,
          ...(estimator.kind === 'binary'
            ? { binaryScale: estimator.scale }
            : { continuous: true }),
        })
      const forward = decide(before, after)
      const backward = decide(after, before)
      comparisons += 1
      if (!forward.sufficient || forward.indeterminate) undecided += 1
      if (forward.promote) wins += 1
      if (forward.promote || backward.promote) either += 1
    }
  }
  const win = rate(wins, comparisons, (1 - confidence) / 2)
  const eitherDirection = rate(either, comparisons, 1 - confidence)
  return {
    arms: arms.length,
    units: unitIds.length,
    incompleteUnits: everyUnit.size - unitIds.length,
    pairedDifference: {
      variance: perUnit.length === 0 ? null : plain(sum(perUnit) / perUnit.length),
      interval: spread === null ? null : [plain(spread.lower), plain(spread.upper)],
      confidence: INTERVAL_CONFIDENCE,
    },
    falseWin: {
      comparisonUnits,
      confidence,
      resamples,
      estimator,
      comparisons,
      undecided,
      win,
      eitherDirection,
      consistent: comparisons === 0 ? null : within(win) && within(eitherDirection),
    },
  }
}

/**
 * The half-width of a two-sided interval for a mean paired difference over
 * `units` units whose per-unit differences have the floor's variance: a mean
 * difference smaller than this is inside the path's own noise. `upper` is the
 * same at the upper bound of the variance's interval, the figure a plan should
 * size against. Normal approximation; null where the floor has no variance.
 */
export function noiseFloorDifference(
  floor: Pick<NoiseFloorMeasure, 'pairedDifference'>,
  units: number,
  confidence = 0.95,
): { estimate: number | null; upper: number | null } {
  positiveInteger('units', units)
  if (!Number.isFinite(confidence) || confidence <= 0 || confidence >= 1) {
    throw new TypeError(`noiseFloor: confidence must be between 0 and 1, got ${confidence}`)
  }
  const z = zQuantile(1 - (1 - confidence) / 2)
  const { variance, interval } = floor.pairedDifference
  const halfWidth = (value: number) => z * Math.sqrt(value / units)
  return {
    estimate: variance === null ? null : halfWidth(variance),
    upper: interval === null ? null : halfWidth(interval[1]),
  }
}

/**
 * The paired decision's estimator, by the search claim's rule: binary only
 * when each unit mean is one cell and every score is 0 or one positive value.
 */
function pairedEstimator(arms: readonly NoiseFloorArm[]): SearchClaimEstimator {
  let scale: number | null = null
  for (const arm of arms) {
    const units = new Set<string>()
    for (const cell of arm.cells) {
      if (units.has(cell.unitId)) return { kind: 'continuous' }
      units.add(cell.unitId)
      if (cell.score === 0) continue
      if (cell.score < 0 || (scale !== null && cell.score !== scale)) return { kind: 'continuous' }
      scale = cell.score
    }
  }
  return scale === null ? { kind: 'continuous' } : { kind: 'binary', scale }
}

function rate(count: number, comparisons: number, nominal: number): NoiseFloorRate {
  if (comparisons === 0) return { count, rate: null, interval: null, nominal }
  const interval = wilson(count, comparisons, INTERVAL_CONFIDENCE)
  return { count, rate: interval.estimate, interval: [interval.lower, interval.upper], nominal }
}

function within(value: NoiseFloorRate): boolean {
  return (
    value.interval !== null &&
    value.interval[0] <= value.nominal &&
    value.nominal <= value.interval[1]
  )
}

function positiveInteger(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`noiseFloor: ${name} must be a positive integer, got ${String(value)}`)
  }
  return value
}

function sum(values: readonly number[]): number {
  let total = 0
  for (const value of values) total += value
  return total
}

/** A record as text, for `agent-eval search show --noise-floor`. */
export function formatNoiseFloor(record: NoiseFloorRecord): string {
  const { pairedDifference: difference, falseWin } = record
  const fixed = (value: number) => value.toFixed(4)
  const bounds = (interval: [number, number] | null) =>
    interval === null ? 'no interval' : `[${fixed(interval[0])}, ${fixed(interval[1])}]`
  const rateText = (value: NoiseFloorRate) =>
    value.rate === null
      ? 'no comparison'
      : `${value.count} of ${falseWin.comparisons} = ${fixed(value.rate)} ${bounds(value.interval)}, nominal ${fixed(value.nominal)}`
  const believable = noiseFloorDifference(record, falseWin.comparisonUnits, falseWin.confidence)
  const lines = [
    `noise floor (${record.split} split, ${record.metric}): ${record.arms} runs of one design on ${record.units} units, lanes ${record.lanes.join(', ') || 'unknown'}`,
    `  paired-difference variance: ${difference.variance === null ? 'unknown' : difference.variance.toExponential(4)} ${difference.interval === null ? 'no interval' : `[${difference.interval[0].toExponential(4)}, ${difference.interval[1].toExponential(4)}]`}`,
    `  a mean difference over ${falseWin.comparisonUnits} units is inside the noise below ${believable.estimate === null ? 'unknown' : fixed(believable.estimate)} (${believable.upper === null ? 'unknown' : fixed(believable.upper)} at the variance's upper bound)`,
    `  false wins at confidence ${falseWin.confidence} (${falseWin.estimator.kind}): ${rateText(falseWin.win)}`,
    `  either copy promoted: ${rateText(falseWin.eitherDirection)}`,
    `  undecided comparisons: ${falseWin.undecided}`,
  ]
  if (falseWin.consistent === false) {
    lines.push(
      '  the path promotes a copy of a design over itself at a rate its rule does not state',
    )
  }
  return lines.join('\n')
}
