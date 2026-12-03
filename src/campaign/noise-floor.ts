/**
 * The noise floor of a search path: how large a difference between two nodes
 * must be before it is more than the path's own noise.
 *
 * An A/A search (`runNoiseFloor`) runs one design as the root and as several
 * copies through one executor, its lanes and its judge. Every copy is the same
 * design, so every difference between two of them is noise and every win the
 * claim's decision awards is false. `noiseFloor` reads that ledger into a
 * `NoiseFloorRecord`:
 *
 * - `pairedDifference`: the variance of a per-unit difference between two runs
 *   (the within-run noise) and the variance of a whole-run offset between two
 *   runs (a lane, the order or a judge drift that shifts every unit of one
 *   run), each with an interval, and the mean difference between copies.
 *   `noiseFloorDifference` turns them into the smallest mean difference over
 *   n units that is more than noise; a run-level offset does not average away
 *   as n grows, so that figure does not fall below it.
 * - `falseWin`: how often the claim's paired decision, at the claim's unit
 *   count, confidence and estimator, promotes one copy over another, counted
 *   directly over blocks of units (which shows a path that favours one copy)
 *   and again by sign-flip resampling of the copies' per-unit differences
 *   (exact for copies that are exchangeable, and precise from one run). A
 *   comparison the decision could not make is not a measured zero: it is left
 *   out of the rate and counted as undecided.
 *
 * Copies are compared only with copies. The kernel measures the root before
 * any child, so the root ran earlier than every copy; `rootOffset` reports
 * how far it stands from them instead. What the record does not exercise is
 * the rest of the claim: its finalist ranking, its Bonferroni count chosen at
 * run time and its test cells (`pipeline: 'decision-only'`).
 *
 * `measureNoiseFloor` is the same computation over copies a caller already
 * holds, such as rows a server read from its database.
 */

import { compareCodeUnits, hashCanonical } from '../ledger-core/canonical'
import { inverseRegularizedIncompleteBeta } from '../math/special-functions'
import { confidenceInterval, wilson } from '../statistics'
import { zQuantile } from '../statistics/internal'
import { normalizeSignedZero as plain } from '../statistics/normalize-signed-zero'
import { mulberry32 } from '../statistics/random'
import { searchCellSetDigest, seedFromDigest } from './estimate-node'
import { SEARCH_CLAIM_RULE, searchClaimPairedTest, searchClaimResamples } from './search-claim'
import { SearchLedgerError } from './search-ledger-errors'
import type {
  SearchClaimEstimator,
  SearchLedgerHash,
  SearchSourceRef,
  SearchSplit,
  SearchUnknown,
} from './search-ledger-types'
import { type SearchScoredCell, type SearchStateView, searchUnitScores } from './search-state'

/** The expansion policy an A/A search records, alone or with its settings:
 * `noise-floor-replicates(units=24,confidence=0.975,estimator=continuous)`. */
export const NOISE_FLOOR_EXPANSION = 'noise-floor-replicates'

/** The claim's family confidence (`search-claim.ts`): one finalist decides
 * at it. Each comparison decides through the claim's own paired test
 * (`searchClaimPairedTest`); `claimRule` in every record names its revision. */
const CLAIM_FAMILY_CONFIDENCE = 0.95

const DEFAULT_SIGN_FLIPS = 500
const DEFAULT_RESOLVE_MULTIPLE = 2
const DEFAULT_INTERVAL_CONFIDENCE = 0.95
const DEFAULT_INTERVAL_RESAMPLES = 2000
/** The F quantile behind the between-run interval reads at most this many
 * residual degrees of freedom: more changes it by under 1 % and the beta
 * inverse is slow past it. Fewer degrees of freedom widen the interval. */
const F_DENOMINATOR_CAP = 200

/** Every choice the A/A procedure depends on; its digest is the proposer's revision. */
const REPLICATION_DEFINITION = {
  name: 'tangle.noise-floor-replication.2026-12',
  nodes:
    'the root holds the design; one expansion registers every copy as a child of the root once the root is measured',
  replicate:
    'the design unchanged, under the digest of {kind, design digest, replicate index}, so each copy is its own node',
  allocation: 'uniform: every node runs every train and selection task at every repeat',
  leader: 'the root: no copy of a design replaces it',
} as const

/** The proposer every copy's edge names; `noiseFloor` refuses a node without it. */
export const NOISE_FLOOR_REPLICATION_SOURCE: SearchSourceRef = {
  uri: 'npm:@tangle-network/agent-eval#runNoiseFloor',
  revision: hashCanonical(REPLICATION_DEFINITION),
}

/**
 * Every choice the record's numbers depend on. Its digest is the record's
 * revision; change a value here whenever the computation changes, so the
 * revision moves with it.
 */
const NOISE_FLOOR_DEFINITION = {
  name: 'tangle.noise-floor.2026-12b',
  copies:
    'every non-root node in registration order, a copy the divergence rule decided invalid included; a node invalid for another reason is excluded and counted',
  root: 'measured before every copy, so compared with none; rootOffset is the root minus the copies mean per unit',
  units: 'units every copy scored, in unitId order',
  pairedDifference: {
    variance:
      'twice the residual mean square of copies by units (each copy and each unit mean removed): the per-unit variance of a difference between two runs',
    interval: 'percentile bootstrap over units of the per-unit residual contributions',
    betweenRuns:
      'twice max(0, (copy mean square - residual mean square) / units), from 3 copies; interval from the F distribution of their ratio',
    fDenominatorCap: F_DENOMINATOR_CAP,
    meanDifference:
      'per unit, the mean over pairs (first with second copy, third with fourth) of later minus earlier in the objective direction; percentile bootstrap over units',
  },
  falseWin: {
    comparisons:
      'copies paired in registration order (first with second, third with fourth), each pair on consecutive blocks of comparisonUnits units in unitId order',
    call: 'searchClaimPairedTest(earlier, later) on per-unit means in the objective direction: the search claim test of a finalist against the root, its interval included',
    threshold: 0,
    minPairs: 'every unit of the block',
    estimator:
      'given, else by the claim rule: binary with scale s when every unit holds one task at one repeat in every split and every train and selection score is 0 or s; otherwise continuous',
    seed: 'the first 32 bits of the cellSetDigest of the two copies cells in the block',
    decided: 'sufficient and not indeterminate; an undecided comparison is outside every rate',
    resampled:
      'per draw, a block of the compared pairs in turn with each unit swapped between the copies at probability 1/2, decided forward; seeded from the blocks seeds',
    interval: 'Wilson',
    excess:
      'above when the lower bound exceeds nominal; not-above when the upper bound is below resolveMultiple times nominal',
    shortfall:
      'below when the upper bound is under nominal; not-below when the lower bound exceeds nominal over resolveMultiple',
  },
  claim: {
    familyConfidence: CLAIM_FAMILY_CONFIDENCE,
    resamples: 'the claim resamples at the decision confidence (searchClaimResamples)',
    continuousUnits: 'a continuous comparison needs at least 2 units',
  },
} as const

/** The procedure every `NoiseFloorRecord` names. */
export const NOISE_FLOOR_RULE: SearchSourceRef = {
  uri: 'npm:@tangle-network/agent-eval#noiseFloor',
  revision: hashCanonical(NOISE_FLOOR_DEFINITION),
}

/** What an A/A header carries for its reader, in its expansion policy name. */
export interface NoiseFloorSettings {
  /** Units of the claim the floor backs: its test units. Unset: every unit. */
  comparisonUnits?: number
  /** The claim's per-finalist confidence. Unset: 0.95, one finalist. */
  confidence?: number
  /** `continuous` when the backed claim cannot use the two-point estimator. */
  estimator?: 'continuous'
}

/** The expansion policy name of an A/A with these settings. */
export function noiseFloorExpansion(settings: NoiseFloorSettings = {}): string {
  const parts: string[] = []
  if (settings.comparisonUnits !== undefined) {
    parts.push(`units=${positiveInteger('comparisonUnits', settings.comparisonUnits)}`)
  }
  if (settings.confidence !== undefined) {
    parts.push(`confidence=${probability('confidence', settings.confidence)}`)
  }
  if (settings.estimator !== undefined) parts.push(`estimator=${settings.estimator}`)
  return parts.length === 0 ? NOISE_FLOOR_EXPANSION : `${NOISE_FLOOR_EXPANSION}(${parts.join(',')})`
}

/** The settings an A/A expansion name carries; null for any other policy. */
export function noiseFloorSettings(expansion: string): NoiseFloorSettings | null {
  if (expansion === NOISE_FLOOR_EXPANSION) return {}
  const match = new RegExp(`^${NOISE_FLOOR_EXPANSION}\\((.*)\\)$`).exec(expansion)
  if (!match) return null
  const settings: NoiseFloorSettings = {}
  for (const part of match[1]!.split(',')) {
    const [key, value] = part.split('=')
    if (key === 'units') settings.comparisonUnits = Number(value)
    else if (key === 'confidence') settings.confidence = Number(value)
    else if (key === 'estimator' && value === 'continuous') settings.estimator = 'continuous'
    else return null
  }
  return settings
}

export interface NoiseFloorOptions {
  /** Units in one comparison. Default: the header's setting, else every unit
   * all copies scored (one comparison per pair of copies). */
  comparisonUnits?: number
  /** Confidence of the claim decision. Default: the header's setting, else
   * 0.95, the claim's for one finalist (k finalists decide at 1 - 0.05 / k). */
  confidence?: number
  /** Bootstrap resamples of a continuous claim decision. Default: the
   * claim's at the decision confidence (`searchClaimResamples`). */
  resamples?: number
  /** The claim's paired estimator, as its plan states it. Default: inferred
   * by the claim's rule. */
  estimator?: SearchClaimEstimator
  /** Sign-flip draws behind `falseWin.resampled`. Default 500; 0 skips it. */
  signFlips?: number
  /** The multiple of the nominal rate a rate's verdict must rule out. Default 2. */
  resolveMultiple?: number
  /** Confidence of every interval the record reports. Default 0.95. */
  intervalConfidence?: number
  /** Bootstrap resamples of those intervals. Default 2000. */
  intervalResamples?: number
}

/** One run of the design: every scored cell of one node on the measured split. */
export interface NoiseFloorArm {
  nodeId: string
  cells: readonly SearchScoredCell[]
}

/** Promotions over decided comparisons, as a rate with its interval and verdicts. */
export interface NoiseFloorRate {
  /** Comparisons the decision promoted. */
  count: number
  /** Comparisons the decision could decide; an undecided one is not a zero. */
  decided: number
  /** `count` over `decided`; null when none was decided. */
  rate: number | null
  /** Wilson interval of `rate`; null when none was decided. */
  interval: [number, number] | null
  /** The rate the decision's confidence states. */
  nominal: number
  /**
   * `above`: the interval lies above `nominal`, so the path promotes a copy
   * over itself more often than the rule states. `not-above`: its upper bound
   * is below `resolveMultiple` times `nominal`. Null: this run cannot tell.
   */
  excess: 'above' | 'not-above' | null
  /** `below`: the interval lies under `nominal` (a conservative decision, or
   * one short of power). `not-below`: its lower bound is above `nominal` over
   * `resolveMultiple`. Null: this run cannot tell. */
  shortfall: 'below' | 'not-below' | null
  /** Decided comparisons that tell a rate at `nominal` from one at
   * `resolveMultiple` times it. */
  decidedToResolve: number
}

/** One decision between two copies on one block of units. */
export interface NoiseFloorComparison {
  earlier: string
  later: string
  /** The block's first and last unit, in unitId order. */
  units: [string, string]
  /** Sufficient and not indeterminate. */
  decided: boolean
  /** Later minus earlier in the metric's own units, as the claim records a
   * finalist's test (`SearchClaimTest.delta`): the decision's point estimate
   * and interval. */
  delta: number
  interval: [number, number]
  /** The decision promoted the later copy over the earlier one. */
  promote: boolean
  /** It promoted the earlier copy over the later one. */
  reverse: boolean
}

export interface NoiseFloorMeasure {
  /** Copies compared: runs of the design beside the root. */
  copies: number
  /** Units every copy scored. Only these enter the numbers. */
  units: number
  /** Units some copy did not score. */
  incompleteUnits: number
  /** The most scored cells behind one unit mean of any run: tasks per unit
   * times repeats. Above 1, the claim's two-point estimator does not apply. */
  cellsPerUnit: number
  /** Every copy scored every unit exactly alike: an executor that returns a
   * cached result for a repeated design measures no noise, and the record is
   * then empty of evidence, not proof of a noiseless path. */
  identicalCopies: boolean
  pairedDifference: {
    /** Per-unit variance of a difference between two runs, with each run's
     * own mean removed: the within-run noise, in the metric's units squared.
     * Null below 2 copies or 2 units. */
    variance: number | null
    interval: [number, number] | null
    /** Variance of a whole-run offset between two runs; null below 3 copies. */
    betweenRuns: number | null
    betweenRunsInterval: [number, number] | null
    /** Later minus earlier copy over the compared pairs, in the objective's
     * direction; null without a pair. */
    meanDifference: { mean: number; interval: [number, number] | null } | null
    confidence: number
  }
  /** Root minus the copies' mean per unit, in the objective's direction, over
   * the units the root and every copy scored; null without a root. */
  rootOffset: { mean: number; interval: [number, number] | null; units: number } | null
  falseWin: {
    /** Units in each comparison. */
    comparisonUnits: number
    /** Confidence of the claim decision each comparison ran. */
    confidence: number
    resamples: number
    estimator: SearchClaimEstimator
    estimatorSource: 'given' | 'inferred'
    /** Pairs of copies times unit blocks. */
    comparisons: number
    /** Comparisons the decision refused: too few units, or an interval with
     * no width. Outside every rate. */
    undecided: number
    /** The later copy promoted over the earlier one; nominal half of `1 - confidence`. */
    win: NoiseFloorRate
    /** Either copy promoted over the other; nominal `1 - confidence`. */
    eitherDirection: NoiseFloorRate
    /** The decision's one-sided false-win rate on sign-flipped copies of the
     * blocks: the rule's own error on this path's per-unit noise. Null
     * without a comparison or with `signFlips` 0. */
    resampled: (NoiseFloorRate & { draws: number }) | null
    /** Every comparison, pair by pair and block by block. */
    detail: NoiseFloorComparison[]
  }
  settings: {
    signFlips: number
    resolveMultiple: number
    intervalConfidence: number
    intervalResamples: number
  }
}

/** The noise floor of one design on one path, read from its A/A search. */
export interface NoiseFloorRecord extends NoiseFloorMeasure {
  rule: SearchSourceRef
  /** The claim revision whose decision this record mirrors. */
  claimRule: SearchSourceRef
  /** The record runs the claim's paired decision on copies; it does not run
   * the claim's finalist ranking or its test cells. */
  pipeline: 'decision-only'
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
  /** Copies the divergence rule decided invalid: a selection interval against
   * the root on the worse side while train rose, which between copies of one
   * design is a false alarm. They stay among the copies. */
  divergence: { invalidated: number; copies: number; rate: number; interval: [number, number] }
  /** Non-root nodes left out: decided invalid by another rule (an admission
   * or integrity failure), so their scores are no measurement. */
  excludedCopies: number
}

/** True when the search ran as an A/A (`runNoiseFloor`). */
export function isNoiseFloorSearch(state: SearchStateView): boolean {
  const expansion = state.header?.policy.expansion
  return expansion !== undefined && noiseFloorSettings(expansion) !== null
}

/**
 * The noise floor of an A/A search. Throws for a search that did not run as
 * one, and for a node whose edge was not recorded by the A/A's proposer:
 * between different designs a difference is not noise alone.
 */
export function noiseFloor(
  state: SearchStateView,
  options: NoiseFloorOptions = {},
): NoiseFloorRecord {
  const header = state.header
  if (!header) throw new SearchLedgerError(`search ${state.searchId} has not been opened`)
  const settings = noiseFloorSettings(header.policy.expansion)
  if (settings === null) {
    throw new SearchLedgerError(
      `search ${state.searchId} did not run as an A/A: its expansion policy is ${header.policy.expansion}, not ${NOISE_FLOOR_EXPANSION}`,
    )
  }
  const rootNodeId = state.rootNodeId
  if (rootNodeId === null || !state.head) {
    throw new SearchLedgerError(`search ${state.searchId} has no root node yet`)
  }
  const split = header.splits.selection.tasks.length > 0 ? 'selection' : 'train'
  const copies: string[] = []
  let invalidated = 0
  let excludedCopies = 0
  for (const node of state.nodes()) {
    if (node.nodeId === rootNodeId) continue
    const edge = node.edgeIds[0] === undefined ? undefined : state.edge(node.edgeIds[0])
    if (
      edge?.proposer?.source.uri !== NOISE_FLOOR_REPLICATION_SOURCE.uri ||
      node.primaryParentId !== rootNodeId
    ) {
      throw new SearchLedgerError(
        `search ${state.searchId}: node ${node.nodeId} is not a copy of the root made by runNoiseFloor`,
      )
    }
    if (node.status === 'invalid') {
      if (node.decisions.at(-1)?.rule !== 'divergence') {
        excludedCopies += 1
        continue
      }
      invalidated += 1
    }
    copies.push(node.nodeId)
  }
  const lanes = new Set<string>()
  for (const nodeId of [rootNodeId, ...copies]) {
    for (const cell of state.cells({ nodeId })) {
      if (cell.split === split && cell.score !== null && cell.lane !== null) lanes.add(cell.lane)
    }
  }
  const estimator =
    options.estimator ?? claimRuleEstimator(state, [rootNodeId, ...copies], settings)
  const measure = measureNoiseFloor(
    {
      split,
      direction: header.objective.direction,
      root: { nodeId: rootNodeId, cells: state.scoredCells(rootNodeId, split) },
      copies: copies.map((nodeId) => ({ nodeId, cells: state.scoredCells(nodeId, split) })),
    },
    {
      ...options,
      comparisonUnits: options.comparisonUnits ?? settings.comparisonUnits,
      confidence: options.confidence ?? settings.confidence,
      estimator,
    },
  )
  const divergence = wilson(invalidated, copies.length, measure.settings.intervalConfidence)
  return {
    rule: NOISE_FLOOR_RULE,
    claimRule: SEARCH_CLAIM_RULE,
    pipeline: 'decision-only',
    source: { searchId: state.searchId, nodeId: rootNodeId, headHash: state.head.entryHash },
    design: state.node(rootNodeId)!.artifactDigest,
    metric: header.objective.metric,
    direction: header.objective.direction,
    judge: header.objective.judge,
    split,
    lanes: [...lanes].sort(compareCodeUnits),
    divergence: {
      invalidated,
      copies: copies.length,
      rate: divergence.estimate,
      interval: [divergence.lower, divergence.upper],
    },
    excludedCopies,
    ...measure,
    falseWin: { ...measure.falseWin, estimatorSource: options.estimator ? 'given' : 'inferred' },
  }
}

/**
 * The claim's estimator rule over the A/A: binary only when every unit holds
 * one task in every split the header declares, the backed claim allowed it,
 * every cell ran one repeat, and every train and selection score is 0 or one
 * positive value.
 */
function claimRuleEstimator(
  state: SearchStateView,
  nodeIds: readonly string[],
  settings: NoiseFloorSettings,
): SearchClaimEstimator {
  const header = state.header!
  if (settings.estimator === 'continuous') return { kind: 'continuous' }
  const oneTaskPerUnit = (['train', 'selection', 'test'] as const).every((split) => {
    const tasks = header.splits[split].tasks
    return new Set(tasks.map((task) => task.unitId)).size === tasks.length
  })
  if (!oneTaskPerUnit) return { kind: 'continuous' }
  let scale: number | null = null
  for (const nodeId of nodeIds) {
    for (const cell of state.cells({ nodeId })) {
      if (cell.split === 'test' || cell.score === null) continue
      if (cell.rep > 0) return { kind: 'continuous' }
      if (cell.score === 0) continue
      if (cell.score < 0 || (scale !== null && cell.score !== scale)) return { kind: 'continuous' }
      scale = cell.score
    }
  }
  return scale === null ? { kind: 'continuous' } : { kind: 'binary', scale }
}

/**
 * `noiseFloor` over runs a caller already holds. Every copy must be a run of
 * the same design through the same path, and the copies must have run side by
 * side; the function cannot check either. `root`, when given, is a run made
 * before the copies and enters only `rootOffset`.
 */
export function measureNoiseFloor(
  input: {
    split: SearchSplit
    direction: 'maximize' | 'minimize'
    copies: readonly NoiseFloorArm[]
    root?: NoiseFloorArm
  },
  options: NoiseFloorOptions = {},
): NoiseFloorMeasure {
  const confidence = probability('confidence', options.confidence ?? CLAIM_FAMILY_CONFIDENCE)
  const resamples = positiveInteger(
    'resamples',
    options.resamples ?? searchClaimResamples(confidence),
  )
  const signFlips = nonNegativeInteger('signFlips', options.signFlips ?? DEFAULT_SIGN_FLIPS)
  const resolveMultiple = options.resolveMultiple ?? DEFAULT_RESOLVE_MULTIPLE
  if (!Number.isFinite(resolveMultiple) || resolveMultiple <= 1) {
    throw new TypeError(`noiseFloor: resolveMultiple must be above 1, got ${resolveMultiple}`)
  }
  const intervalConfidence = probability(
    'intervalConfidence',
    options.intervalConfidence ?? DEFAULT_INTERVAL_CONFIDENCE,
  )
  const intervalResamples = positiveInteger(
    'intervalResamples',
    options.intervalResamples ?? DEFAULT_INTERVAL_RESAMPLES,
  )
  const sign = input.direction === 'maximize' ? 1 : -1
  const index = (arm: NoiseFloorArm) => {
    const cells = new Map<string, SearchScoredCell[]>()
    for (const cell of arm.cells) {
      const unit = cells.get(cell.unitId)
      if (unit) unit.push(cell)
      else cells.set(cell.unitId, [cell])
    }
    const means = new Map(searchUnitScores(arm.cells).map((unit) => [unit.unitId, unit.mean]))
    return { nodeId: arm.nodeId, cells, means }
  }
  const copies = input.copies.map(index)
  const everyUnit = new Set<string>()
  for (const copy of copies) for (const unitId of copy.means.keys()) everyUnit.add(unitId)
  const unitIds = [...everyUnit]
    .filter((unitId) => copies.every((copy) => copy.means.has(unitId)))
    .sort(compareCodeUnits)
  const m = copies.length
  const n = unitIds.length
  const matrix = copies.map((copy) => unitIds.map((unitId) => copy.means.get(unitId)!))
  const cellsPerUnit = cellsPerUnitOf([...input.copies, ...(input.root ? [input.root] : [])])
  const interval = (values: number[]): [number, number] | null => {
    if (values.length < 2) return null
    const spread = confidenceInterval(values, intervalConfidence, { resamples: intervalResamples })
    return [plain(spread.lower), plain(spread.upper)]
  }

  // Copies by units, each copy's and each unit's mean removed: what is left
  // is the per-unit noise; what the copy means add beyond it is a run offset.
  let variance: number | null = null
  let varianceInterval: [number, number] | null = null
  let betweenRuns: number | null = null
  let betweenRunsInterval: [number, number] | null = null
  if (m >= 2 && n >= 2) {
    const copyMeans = matrix.map((row) => mean(row))
    const unitMeans = unitIds.map((_, unit) => mean(matrix.map((row) => row[unit]!)))
    const grand = mean(copyMeans)
    const residualDf = (m - 1) * (n - 1)
    const perUnit = unitIds.map((_, unit) => {
      let squares = 0
      for (let copy = 0; copy < m; copy++) {
        squares += (matrix[copy]![unit]! - copyMeans[copy]! - unitMeans[unit]! + grand) ** 2
      }
      return (2 * n * squares) / residualDf
    })
    const residualMeanSquare = sum(perUnit) / (2 * n)
    variance = plain(2 * residualMeanSquare)
    varianceInterval = interval(perUnit)
    if (m >= 3) {
      const copyMeanSquare = (n * sum(copyMeans.map((value) => (value - grand) ** 2))) / (m - 1)
      betweenRuns = plain((2 * Math.max(0, copyMeanSquare - residualMeanSquare)) / n)
      if (residualMeanSquare > 0) {
        const ratio = copyMeanSquare / residualMeanSquare
        const df2 = Math.min(residualDf, F_DENOMINATOR_CAP)
        const alpha = 1 - intervalConfidence
        const lowRatio = ratio / fQuantile(1 - alpha / 2, m - 1, df2)
        const highRatio = ratio / fQuantile(alpha / 2, m - 1, df2)
        const component = (value: number) =>
          plain((2 * Math.max(0, value - 1) * residualMeanSquare) / n)
        betweenRunsInterval = [component(lowRatio), component(highRatio)]
      }
    }
  }

  const pairs: Array<[number, number]> = []
  for (let first = 0; first + 1 < m; first += 2) pairs.push([first, first + 1])
  const pairDifferences =
    pairs.length === 0
      ? []
      : unitIds.map((_, unit) =>
          mean(
            pairs.map(
              ([earlier, later]) => sign * (matrix[later]![unit]! - matrix[earlier]![unit]!),
            ),
          ),
        )
  const meanDifference =
    pairDifferences.length === 0
      ? null
      : { mean: plain(mean(pairDifferences)), interval: interval(pairDifferences) }

  let rootOffset: NoiseFloorMeasure['rootOffset'] = null
  if (input.root && m > 0) {
    const root = index(input.root)
    const offsets = unitIds.flatMap((unitId, unit) => {
      const rootMean = root.means.get(unitId)
      return rootMean === undefined
        ? []
        : [sign * (rootMean - mean(matrix.map((row) => row[unit]!)))]
    })
    if (offsets.length > 0) {
      rootOffset = {
        mean: plain(mean(offsets)),
        interval: interval(offsets),
        units: offsets.length,
      }
    }
  }

  const estimator = options.estimator ?? pairedEstimator(input.copies)
  const comparisonUnits = positiveInteger(
    'comparisonUnits',
    options.comparisonUnits ?? Math.max(1, n),
  )
  if (estimator.kind === 'continuous' && comparisonUnits < 2) {
    throw new TypeError(
      `noiseFloor: the claim's continuous test needs at least 2 units in a comparison, got ${comparisonUnits}`,
    )
  }
  const maximize = input.direction === 'maximize'
  const decide = (from: number[], to: number[], seed: number) => {
    // `to - from` is the improvement in either direction.
    const tested = searchClaimPairedTest({
      before: maximize ? from : to,
      after: maximize ? to : from,
      confidence,
      estimator,
      minPairs: comparisonUnits,
      seed,
      resamples,
    })
    // At 2 or more units a continuous test always has its interval.
    return { ...tested!, decision: tested!.decision! }
  }
  const detail: NoiseFloorComparison[] = []
  const blocks: Array<{ before: number[]; after: number[]; seed: number }> = []
  for (const [first, second] of pairs) {
    const earlier = copies[first]!
    const later = copies[second]!
    for (let start = 0; start + comparisonUnits <= n; start += comparisonUnits) {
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
      const forward = decide(before, after, seed)
      const backward = decide(after, before, seed)
      const decided = forward.decision.sufficient && !forward.decision.indeterminate
      detail.push({
        earlier: earlier.nodeId,
        later: later.nodeId,
        units: [block[0]!, block.at(-1)!],
        decided,
        delta: plain(maximize ? forward.delta : -forward.delta),
        interval: maximize
          ? [plain(forward.low), plain(forward.high)]
          : [plain(-forward.high), plain(-forward.low)],
        promote: forward.decision.promote,
        reverse: backward.decision.promote,
      })
      blocks.push({ before, after, seed })
    }
  }
  const decided = detail.filter((comparison) => comparison.decided)
  const rateOf = (count: number, total: number, nominal: number) =>
    rate(count, total, nominal, { resolveMultiple, intervalConfidence })
  const win = rateOf(
    decided.filter((comparison) => comparison.promote).length,
    decided.length,
    (1 - confidence) / 2,
  )
  const eitherDirection = rateOf(
    decided.filter((comparison) => comparison.promote || comparison.reverse).length,
    decided.length,
    1 - confidence,
  )

  let resampled: NoiseFloorMeasure['falseWin']['resampled'] = null
  if (signFlips > 0 && blocks.length > 0) {
    const rng = mulberry32(seedFromDigest(hashCanonical(blocks.map((block) => block.seed))))
    let promoted = 0
    let flippedDecided = 0
    for (let draw = 0; draw < signFlips; draw++) {
      const block = blocks[draw % blocks.length]!
      const before: number[] = []
      const after: number[] = []
      block.before.forEach((value, unit) => {
        const swap = rng() < 0.5
        before.push(swap ? block.after[unit]! : value)
        after.push(swap ? value : block.after[unit]!)
      })
      const { decision } = decide(before, after, Math.floor(rng() * 0x7fffffff))
      if (!decision.sufficient || decision.indeterminate) continue
      flippedDecided += 1
      if (decision.promote) promoted += 1
    }
    resampled = { ...rateOf(promoted, flippedDecided, (1 - confidence) / 2), draws: signFlips }
  }

  return {
    copies: m,
    units: n,
    incompleteUnits: everyUnit.size - n,
    cellsPerUnit,
    identicalCopies:
      m >= 2 &&
      n > 0 &&
      matrix.every((row) => row.every((value, unit) => value === matrix[0]![unit])),
    pairedDifference: {
      variance,
      interval: varianceInterval,
      betweenRuns,
      betweenRunsInterval,
      meanDifference,
      confidence: intervalConfidence,
    },
    rootOffset,
    falseWin: {
      comparisonUnits,
      confidence,
      resamples,
      estimator,
      estimatorSource: options.estimator ? 'given' : 'inferred',
      comparisons: detail.length,
      undecided: detail.length - decided.length,
      win,
      eitherDirection,
      resampled,
      detail,
    },
    settings: { signFlips, resolveMultiple, intervalConfidence, intervalResamples },
  }
}

/**
 * The smallest mean difference over `units` units that is more than the
 * path's noise, at a two-sided `confidence` (normal approximation), in the
 * metric's units. `withinRun` counts only the per-unit noise and falls as
 * units grow; `estimate` adds the variance of a whole-run offset, which does
 * not, and is null when the floor has no such estimate (fewer than 3 copies);
 * `upper` is `estimate` at the upper bounds of both intervals, the figure a
 * plan should size a claim against.
 */
export function noiseFloorDifference(
  floor: Pick<NoiseFloorMeasure, 'pairedDifference'>,
  units: number,
  confidence = 0.95,
): { withinRun: number | null; estimate: number | null; upper: number | null } {
  positiveInteger('units', units)
  probability('confidence', confidence)
  const z = zQuantile(1 - (1 - confidence) / 2)
  const { variance, interval, betweenRuns, betweenRunsInterval } = floor.pairedDifference
  const width = (between: number, perUnit: number) => z * Math.sqrt(between + perUnit / units)
  return {
    withinRun: variance === null ? null : width(0, variance),
    estimate: variance === null || betweenRuns === null ? null : width(betweenRuns, variance),
    upper:
      interval === null || betweenRunsInterval === null
        ? null
        : width(betweenRunsInterval[1], interval[1]),
  }
}

/** The most scored cells any arm holds for one unit. */
function cellsPerUnitOf(arms: readonly NoiseFloorArm[]): number {
  let most = 0
  for (const arm of arms) {
    const perUnit = new Map<string, number>()
    for (const cell of arm.cells) perUnit.set(cell.unitId, (perUnit.get(cell.unitId) ?? 0) + 1)
    for (const count of perUnit.values()) most = Math.max(most, count)
  }
  return most
}

/** The paired estimator over the copies' cells alone, by the claim's rule:
 * binary only when each unit mean is one cell and every score is 0 or one
 * positive value. */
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

function rate(
  count: number,
  decided: number,
  nominal: number,
  settings: { resolveMultiple: number; intervalConfidence: number },
): NoiseFloorRate {
  const { resolveMultiple, intervalConfidence } = settings
  const decidedToResolve = resolveCount(nominal, resolveMultiple, intervalConfidence)
  if (decided === 0) {
    return {
      count,
      decided,
      rate: null,
      interval: null,
      nominal,
      excess: null,
      shortfall: null,
      decidedToResolve,
    }
  }
  const bounds = wilson(count, decided, intervalConfidence)
  return {
    count,
    decided,
    rate: bounds.estimate,
    interval: [bounds.lower, bounds.upper],
    nominal,
    excess:
      bounds.lower > nominal
        ? 'above'
        : bounds.upper < resolveMultiple * nominal
          ? 'not-above'
          : null,
    shortfall:
      bounds.upper < nominal
        ? 'below'
        : bounds.lower > nominal / resolveMultiple
          ? 'not-below'
          : null,
    decidedToResolve,
  }
}

/** The fewest decided comparisons whose Wilson upper bound, at an observed
 * rate equal to `nominal`, falls below `multiple` times `nominal`. */
function resolveCount(nominal: number, multiple: number, confidence: number): number {
  const resolves = (count: number) =>
    wilson(Math.round(nominal * count), count, confidence).upper < multiple * nominal
  let high = 1
  while (!resolves(high) && high < 1e9) high *= 2
  let low = Math.max(1, Math.floor(high / 2))
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if (resolves(middle)) high = middle
    else low = middle + 1
  }
  return high
}

/** The p quantile of the F distribution with (df1, df2) degrees of freedom. */
function fQuantile(p: number, df1: number, df2: number): number {
  const x = inverseRegularizedIncompleteBeta(p, df1 / 2, df2 / 2)
  return (x * df2) / ((1 - x) * df1)
}

function positiveInteger(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`noiseFloor: ${name} must be a positive integer, got ${String(value)}`)
  }
  return value
}

function nonNegativeInteger(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`noiseFloor: ${name} must be a non-negative integer, got ${String(value)}`)
  }
  return value
}

function probability(name: string, value: number): number {
  if (!Number.isFinite(value) || value <= 0 || value >= 1) {
    throw new TypeError(`noiseFloor: ${name} must be between 0 and 1, got ${value}`)
  }
  return value
}

function sum(values: readonly number[]): number {
  let total = 0
  for (const value of values) total += value
  return total
}

function mean(values: readonly number[]): number {
  return sum(values) / values.length
}

/** A record as text, for `agent-eval search show --noise-floor`. */
export function formatNoiseFloor(record: NoiseFloorRecord): string {
  const { pairedDifference: difference, falseWin } = record
  const fixed = (value: number) => value.toFixed(4)
  const exp = (value: number) => value.toExponential(4)
  const bounds = (interval: [number, number] | null, show = fixed) =>
    interval === null ? 'no interval' : `[${show(interval[0])}, ${show(interval[1])}]`
  const rateText = (value: NoiseFloorRate) =>
    value.rate === null
      ? `no decided comparison (${value.decidedToResolve} needed to tell ${fixed(value.nominal)} from ${record.settings.resolveMultiple}x)`
      : `${value.count} of ${value.decided} = ${fixed(value.rate)} ${bounds(value.interval)}, nominal ${fixed(value.nominal)}; excess ${value.excess ?? 'unresolved'}, shortfall ${value.shortfall ?? 'unresolved'} (${value.decidedToResolve} decided resolve ${record.settings.resolveMultiple}x)`
  const believable = noiseFloorDifference(record, falseWin.comparisonUnits, falseWin.confidence)
  const orUnknown = (value: number | null) => (value === null ? 'unknown' : fixed(value))
  const lines = [
    `noise floor (${record.split} split, ${record.metric}): ${record.copies} copies of one design beside the root on ${record.units} units, ${record.cellsPerUnit} cell(s) per unit, lanes ${record.lanes.join(', ') || 'unknown'}`,
    `  within-run paired-difference variance: ${difference.variance === null ? 'unknown' : exp(difference.variance)} ${bounds(difference.interval, exp)}`,
    `  between-run offset variance: ${difference.betweenRuns === null ? 'unknown (needs 3 copies)' : exp(difference.betweenRuns)} ${bounds(difference.betweenRunsInterval, exp)}`,
    `  later minus earlier copy: ${difference.meanDifference === null ? 'no pair' : `${fixed(difference.meanDifference.mean)} ${bounds(difference.meanDifference.interval)}`}`,
    `  root minus copies (the root ran first): ${record.rootOffset === null ? 'unknown' : `${fixed(record.rootOffset.mean)} ${bounds(record.rootOffset.interval)} on ${record.rootOffset.units} units`}`,
    `  a mean difference over ${falseWin.comparisonUnits} units is inside the noise below ${orUnknown(believable.estimate)} (${orUnknown(believable.upper)} at the upper bounds; ${orUnknown(believable.withinRun)} from within-run noise alone)`,
    `  false wins of the claim decision at confidence ${falseWin.confidence} (${falseWin.estimator.kind}, ${falseWin.estimatorSource}): ${rateText(falseWin.win)}`,
    `  either copy promoted: ${rateText(falseWin.eitherDirection)}`,
    `  sign-flip resampled false wins: ${falseWin.resampled === null ? 'not run' : `${rateText(falseWin.resampled)} over ${falseWin.resampled.draws} draws`}`,
    `  undecided comparisons: ${falseWin.undecided} of ${falseWin.comparisons}`,
    `  divergence rule fired on ${record.divergence.invalidated} of ${record.divergence.copies} copies; ${record.excludedCopies} excluded`,
    '  the record runs the claim decision on copies, not the claim pipeline (finalist ranking, test cells)',
  ]
  if (record.identicalCopies) {
    lines.push(
      '  every copy scored every unit alike: the executor may return a cached result for a repeated design, so this run measured no noise',
    )
  }
  if (falseWin.win.excess === 'above' || falseWin.eitherDirection.excess === 'above') {
    lines.push('  the path promotes a copy of a design over itself more often than its rule states')
  }
  return lines.join('\n')
}
