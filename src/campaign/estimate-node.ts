/**
 * Per-node statistics of a search.
 *
 * `estimateNode` is the one paired contrast of two nodes: it averages each
 * node's cells inside their units, pairs the units both nodes scored, and runs
 * `pairedDeltaTest` on the per-unit deltas. `estimateNodeFromCells` is the same
 * computation over cells a caller already holds, such as rows a server read
 * from its database. The bootstrap seed comes from `cellSetDigest`, the digest
 * of exactly the cells used, so a producer and a verifier that hold the same
 * cells report the same bits.
 *
 * `searchPosterior` gives every node a normal posterior on its improvement over
 * the root, which expansion policies sample parents from, and the same mean
 * partially pooled toward the node's peers. `searchReportedEstimates` is what a
 * report states for a node: its gain on test units where it has them, else the
 * pooled mean, with the raw mean beside it. `searchNodeStages` splits a node's
 * evidence by the promotion that opened it, which separates the units a
 * promotion read from the units it bought. These numbers steer spend and
 * describe a search; they claim nothing.
 */

import { compareCodeUnits, hashCanonical } from '../ledger-core/canonical'
import { minimumPairsForPairedDeltaTest, pairedDeltaTest } from '../paired-delta-test'
import { BOOTSTRAP_GATE_MIN_N, DECISION_PAIRED_DELTA_STATISTIC } from '../statistics'
import { normalizeSignedZero as plain } from '../statistics/normalize-signed-zero'
import { partialPooling } from '../statistics/partial-pooling'
import { SearchLedgerError } from './search-ledger-errors'
import type {
  NodeEstimate,
  SearchEstimateMethod,
  SearchLedgerHash,
  SearchSourceRef,
  SearchSplit,
} from './search-ledger-types'
import {
  type SearchScoredCell,
  type SearchStateView,
  type SearchUnitScore,
  searchUnitScores,
} from './search-state'

const CONFIDENCE = 0.95
const RESAMPLES = 2000
/** 6 at 95 %: the smallest sample an exact one-sided sign test can resolve. */
const DESCRIPTIVE_FROM = minimumPairsForPairedDeltaTest(CONFIDENCE)

/**
 * Every choice the numbers depend on. Its digest is the estimator's revision:
 * a producer and a verifier that report the same revision and the same
 * `cellSetDigest` report the same estimate. Change a value here whenever the
 * computation changes, so the revision moves with it.
 */
const ESTIMATOR_DEFINITION = {
  name: 'tangle.estimate-node.2026-09',
  unit: 'mean of the unit’s scored cells, summed in cellId order',
  pairing: 'units both nodes scored, in unitId order',
  statistic: DECISION_PAIRED_DELTA_STATISTIC,
  interval: 'percentile paired bootstrap',
  confidence: CONFIDENCE,
  resamples: RESAMPLES,
  rng: 'mulberry32',
  seed: 'the first 32 bits of cellSetDigest',
  signTest: 'exact, one-sided toward improvement in the objective direction',
  methods: {
    none: 'below 2 pairs',
    insufficient: `below ${DESCRIPTIVE_FROM} pairs`,
    descriptive: `below ${BOOTSTRAP_GATE_MIN_N} pairs`,
    bootstrap: `from ${BOOTSTRAP_GATE_MIN_N} pairs`,
  },
  indeterminate: 'every paired delta equal: no interval and no sign p',
} as const

/** The estimator every `NodeEstimate` names. */
export const SEARCH_ESTIMATOR: SearchSourceRef = {
  uri: 'npm:@tangle-network/agent-eval#estimateNode',
  revision: hashCanonical(ESTIMATOR_DEFINITION),
}

/** The method a paired sample of `pairs` units supports: the one staging
 * every `NodeEstimate` and every search lens uses. */
export function searchEstimateMethod(pairs: number): SearchEstimateMethod {
  if (pairs < 2) return 'none'
  if (pairs < DESCRIPTIVE_FROM) return 'insufficient'
  if (pairs < BOOTSTRAP_GATE_MIN_N) return 'descriptive'
  return 'bootstrap'
}

export interface EstimateNodeCellsInput {
  nodeId: string
  against: string
  split: SearchSplit
  direction: 'maximize' | 'minimize'
  /** Every scored cell of `nodeId` on `split`. */
  nodeCells: readonly SearchScoredCell[]
  /** Every scored cell of `against` on `split`. */
  againstCells: readonly SearchScoredCell[]
}

/**
 * Digest of the cells an estimate reads, with the contrast they serve. Cells
 * are listed in cellId order, so the digest names the set, not the order it
 * was read in.
 */
export function searchCellSetDigest(
  input: Omit<EstimateNodeCellsInput, 'direction'>,
): SearchLedgerHash {
  const list = (cells: readonly SearchScoredCell[]) =>
    [...cells]
      .sort((left, right) => compareCodeUnits(left.cellId, right.cellId))
      .map((cell) => [cell.cellId, cell.unitId, cell.attempt, cell.score])
  return hashCanonical({
    contrast: [input.nodeId, input.against],
    split: input.split,
    nodeCells: list(input.nodeCells),
    againstCells: list(input.againstCells),
  })
}

/**
 * The paired contrast of `nodeId` against `against` on the units both scored.
 *
 * `delta` is the mean per-unit difference, node minus `against`, in the
 * metric's own units; for a `minimize` objective an improvement is negative.
 * The exact sign test is one-sided toward improvement in the objective's
 * direction. Unscored cells (errored, cancelled or in flight) are absent from
 * the inputs, never zero.
 *
 * - `none` (0 or 1 pair): no delta.
 * - `insufficient` (2 to 5): the delta only.
 * - `descriptive` (6 to 19): the bootstrap interval as spread, and the sign-test p.
 * - `bootstrap` (20 or more): the decision-grade bootstrap interval.
 *
 * When every paired delta is equal the interval would have zero width, which
 * is an absence of evidence; the estimate is then `indeterminate` and carries
 * neither an interval nor a p-value.
 */
export function estimateNodeFromCells(input: EstimateNodeCellsInput): NodeEstimate {
  const { nodeId, against, split, direction } = input
  if (nodeId === against) {
    throw new SearchLedgerError(`node ${nodeId} cannot be estimated against itself`)
  }
  assertDistinctCells([...input.nodeCells, ...input.againstCells], nodeId, against)
  const cellSetDigest = searchCellSetDigest(input)
  const nodeUnits = searchUnitScores(input.nodeCells)
  const { node, other } = pairUnits(nodeUnits, unitMeans(searchUnitScores(input.againstCells)))
  const pairs = node.length
  const method = searchEstimateMethod(pairs)
  const base = {
    against,
    split,
    units: nodeUnits.length,
    pairs,
    method,
    cellSetDigest,
    estimator: SEARCH_ESTIMATOR,
  }
  if (method === 'none') {
    return { ...base, delta: null, interval: null, exactSignP: null, indeterminate: false }
  }
  // The test's `after - before` is the improvement: node minus against when
  // larger is better, against minus node when smaller is.
  const maximize = direction === 'maximize'
  const test = pairedDeltaTest(maximize ? other : node, maximize ? node : other, {
    statistic: DECISION_PAIRED_DELTA_STATISTIC,
    confidence: CONFIDENCE,
    resamples: RESAMPLES,
    seed: seedFromDigest(cellSetDigest),
  })
  const { mean, low, high } = test.bootstrap
  const indeterminate = test.indeterminate
  const spread = (method === 'descriptive' || method === 'bootstrap') && !indeterminate
  return {
    ...base,
    delta: plain(maximize ? mean : -mean),
    interval: spread ? (maximize ? [plain(low), plain(high)] : [plain(-high), plain(-low)]) : null,
    exactSignP: method === 'descriptive' && !indeterminate ? test.pValue : null,
    indeterminate,
  }
}

/**
 * `estimateNodeFromCells` over the cells a search state holds: `nodeId`
 * against `against` on one split, in the direction the search's objective
 * declares.
 */
export function estimateNode(
  state: SearchStateView,
  nodeId: string,
  options: { against: string; split: SearchSplit },
): NodeEstimate {
  const header = state.header
  if (!header) throw new SearchLedgerError(`search ${state.searchId} has not been opened`)
  for (const id of [nodeId, options.against]) {
    if (!state.hasNode(id)) {
      throw new SearchLedgerError(`node ${id} is not in search ${state.searchId}`)
    }
  }
  return estimateNodeFromCells({
    nodeId,
    against: options.against,
    split: options.split,
    direction: header.objective.direction,
    nodeCells: state.scoredCells(nodeId, options.split),
    againstCells: state.scoredCells(options.against, options.split),
  })
}

/** A node's normal posterior on its improvement over the root. */
export interface NodePosterior {
  nodeId: string
  /** Units the node and the root both scored. */
  pairs: number
  /** Mean per-unit improvement over the root in the objective's direction,
   * so larger is better for either direction. Null without a shared unit. */
  mean: number | null
  /** The pooled variance divided by `pairs`. Null when either is unknown. */
  variance: number | null
  /**
   * `mean` partially pooled toward the node's peers (`SearchPosterior.pooling`):
   * the estimate to read when the node was picked for its `mean`. Equal to
   * `mean` when the search has no pool or the node is outside it; null without
   * a mean. `searchPosterior` always sets it; a view built by hand may omit it.
   */
  shrunkenMean?: number | null
  /** The share of the node's deviation from its peers that pooling removed,
   * in [0, 1]; 0 when nothing was pooled. */
  shrinkage?: number
}

/** How a search's nodes were pooled; see `searchPosterior`. */
export interface SearchPooling {
  /** Nodes pooled: not the root, not decided invalid, and scored on a unit
   * some other such node also scored. */
  nodes: number
  /**
   * Variance of one node's gain on one unit around its peers' mean gain on
   * that unit: the node's own error, with the unit's difficulty and the
   * root's error, which every peer shares, removed.
   */
  residualVariance: number
  residualDegreesOfFreedom: number
  /** Variance of the nodes' true gains around their peers (`partialPooling`). */
  betweenVariance: number
}

export interface SearchPosterior {
  split: SearchSplit
  rootNodeId: string
  /**
   * Between-unit variance of the per-unit improvements over the root, pooled
   * across every non-root node with at least 2 shared units. Null until some
   * node has 2.
   */
  pooledVariance: number | null
  /** Sum over the pooled nodes of their shared units minus one. */
  degreesOfFreedom: number
  /** The partial pooling behind every `shrunkenMean`. Null when fewer than 2
   * nodes share a unit or their gains show no error to pool over.
   * `searchPosterior` always sets it; a view built by hand may omit it. */
  pooling?: SearchPooling | null
  /** Every node in registration order; the root first, at exactly 0. */
  nodes: NodePosterior[]
}

/**
 * The posterior every node's parent-selection draw uses. Each node's mean is
 * its improvement over the root on shared units; its variance is the search's
 * pooled between-unit variance divided by its unit count, so a node measured
 * on one unit has a wide posterior rather than none. The root is the reference
 * and sits at exactly 0.
 *
 * The best of N nodes by `mean` overstates its node, which was picked partly
 * for its error. `shrunkenMean` corrects that by partial pooling. A node's
 * deviation is its gain minus its peers' mean gain, unit by unit, over the
 * units a peer also scored; that removes the unit's difficulty and the root's
 * error, which all peers share and which pooling cannot reduce. The deviations
 * go through `partialPooling`, each with the residual variance it carries: a
 * deviation from the mean of m peers keeps 1 - 1/m of a gain's variance, so a
 * unit few peers shared contributes less error than one many did. The node's
 * mean moves by the part of its deviation pooling removed. Units only one node
 * scored stay as measured. The root and nodes decided invalid are outside the
 * pool. Under an adaptive allocator such as `asha` a later rung's peers are
 * the nodes the screen kept, so a survivor is pooled toward survivors there.
 */
export function searchPosterior(
  state: SearchStateView,
  options: { split?: SearchSplit } = {},
): SearchPosterior {
  const split = options.split ?? 'selection'
  const header = state.header
  if (!header) throw new SearchLedgerError(`search ${state.searchId} has not been opened`)
  const rootNodeId = state.rootNodeId
  if (rootNodeId === null) {
    throw new SearchLedgerError(`search ${state.searchId} has no root node yet`)
  }
  const sign = header.objective.direction === 'maximize' ? 1 : -1
  const root = searchUnitScores(state.scoredCells(rootNodeId, split))
  const rootMeans = unitMeans(root)
  const nodes: NodePosterior[] = []
  const members: PoolMember[] = []
  let squares = 0
  let degreesOfFreedom = 0
  for (const nodeId of state.nodeIds()) {
    if (nodeId === rootNodeId) {
      const measured = root.length > 0
      nodes.push({
        nodeId,
        pairs: root.length,
        mean: measured ? 0 : null,
        variance: measured ? 0 : null,
        shrunkenMean: measured ? 0 : null,
        shrinkage: 0,
      })
      continue
    }
    const { node, other, unitIds } = pairUnits(
      searchUnitScores(state.scoredCells(nodeId, split)),
      rootMeans,
    )
    const gains = node.map((value, index) => sign * (value - other[index]!))
    const mean = gains.length > 0 ? sum(gains) / gains.length : null
    if (mean !== null && gains.length >= 2) {
      squares += sum(gains.map((gain) => (gain - mean) ** 2))
      degreesOfFreedom += gains.length - 1
    }
    const posterior: NodePosterior = {
      nodeId,
      pairs: gains.length,
      mean: mean === null ? null : plain(mean),
      variance: null,
      shrunkenMean: mean === null ? null : plain(mean),
      shrinkage: 0,
    }
    nodes.push(posterior)
    if (mean !== null && state.node(nodeId)?.status !== 'invalid') {
      members.push({ posterior, unitIds, gains })
    }
  }
  const pooledVariance = degreesOfFreedom > 0 ? squares / degreesOfFreedom : null
  if (pooledVariance !== null) {
    for (const posterior of nodes) {
      if (posterior.nodeId !== rootNodeId && posterior.pairs > 0) {
        posterior.variance = pooledVariance / posterior.pairs
      }
    }
  }
  return {
    split,
    rootNodeId,
    pooledVariance,
    degreesOfFreedom,
    pooling: poolTowardPeers(members),
    nodes,
  }
}

/** A node the pool holds: its posterior and its gain on each unit it shares
 * with the root. */
interface PoolMember {
  posterior: NodePosterior
  unitIds: string[]
  gains: number[]
}

/**
 * Sets `shrunkenMean` and `shrinkage` on every member that shares a unit with
 * another, and returns how the pool was formed, or null when it could not be.
 */
function poolTowardPeers(members: readonly PoolMember[]): SearchPooling | null {
  // Per unit: how many members scored it and the sum of their gains.
  const peers = new Map<string, { count: number; sum: number }>()
  for (const member of members) {
    member.unitIds.forEach((unitId, index) => {
      const unit = peers.get(unitId)
      if (unit) {
        unit.count += 1
        unit.sum += member.gains[index]!
      } else {
        peers.set(unitId, { count: 1, sum: member.gains[index]! })
      }
    })
  }
  const pooled: Array<{
    member: PoolMember
    deviation: number
    units: number
    retained: number
  }> = []
  let squares = 0
  let degreesOfFreedom = 0
  for (const member of members) {
    const deviations: number[] = []
    // A deviation from the mean of m peers has (1 - 1/m) of a gain's variance.
    let retained = 0
    member.unitIds.forEach((unitId, index) => {
      const unit = peers.get(unitId)!
      if (unit.count < 2) return
      deviations.push(member.gains[index]! - unit.sum / unit.count)
      retained += 1 - 1 / unit.count
    })
    if (deviations.length === 0) continue
    const deviation = sum(deviations) / deviations.length
    squares += sum(deviations.map((value) => (value - deviation) ** 2))
    degreesOfFreedom += (1 - 1 / deviations.length) * retained
    pooled.push({ member, deviation, units: deviations.length, retained })
  }
  if (degreesOfFreedom <= 0 || squares <= 0) return null
  const residualVariance = squares / degreesOfFreedom
  // The mean of U deviations, each keeping 1 - 1/m of the residual variance.
  const pooling = partialPooling(
    pooled.map(({ deviation, units, retained }) => ({
      estimate: deviation,
      variance: (residualVariance * retained) / (units * units),
    })),
  )
  if (!pooling) return null
  pooled.forEach(({ member, deviation, units }, index) => {
    const { shrunken, shrinkage } = pooling.estimates[index]!
    const { posterior } = member
    // Only the deviation measured on shared units moves; a unit no peer
    // scored keeps its measured gain.
    const moved = (units / member.gains.length) * (deviation - shrunken)
    posterior.shrunkenMean = plain(posterior.mean! - moved)
    posterior.shrinkage = shrinkage
  })
  return {
    nodes: pooled.length,
    residualVariance,
    residualDegreesOfFreedom: degreesOfFreedom,
    betweenVariance: pooling.betweenVariance,
  }
}

/** What a report states for one node of a search. */
export interface SearchReportedEstimate {
  nodeId: string
  /** Units the node and the root both scored on the ranked split. */
  pairs: number
  /** Mean improvement over the root on the ranked split (`NodePosterior.mean`). */
  raw: number | null
  /** `raw` partially pooled toward the node's peers (`NodePosterior.shrunkenMean`). */
  shrunken: number | null
  shrinkage: number
  /**
   * Mean improvement over the root on the test split. No rank or promotion
   * read those units, so a finalist's test gain, read whatever the claim
   * decided, owes nothing to how the node was picked. The claim does read
   * them to decide: `conditioned` is set for the node the claim shipped, whose
   * test gain had to clear 0 and, with several finalists, was the largest of
   * `finalists` on the same units. `pooled` is that gain partially pooled
   * toward the other finalists' test gains, which removes the best-of-k part
   * of the overstatement; null with one finalist or no spread to pool over.
   * Null when the node and the root share no scored test unit.
   */
  retest: {
    mean: number
    pairs: number
    conditioned: { finalists: number; pooled: number | null } | null
  } | null
  /** The estimate to report: `retest` where it exists (its pooled value for
   * the shipped node when there is one), else `shrunken`. */
  reported: number | null
  /** Which estimate `reported` is. `raw` when the node was not pooled. */
  source: 'retest' | 'retest-pooled' | 'shrunken' | 'raw' | null
}

export interface SearchReportedEstimates {
  /** The ranked split `raw` and `shrunken` read. */
  split: SearchSplit
  rootNodeId: string
  pooling: SearchPooling | null
  /** Every node in registration order; the root first, at exactly 0. */
  nodes: SearchReportedEstimate[]
}

/**
 * The estimate to report for every node, beside the raw one. A node that ran
 * test cells is reported at its gain on them; any other node at its pooled
 * mean on the ranked split, which is selection when the search declares one,
 * else train. Improvements are in the objective's direction, so larger is
 * better for either direction.
 */
export function searchReportedEstimates(
  state: SearchStateView,
  options: { split?: 'selection' | 'train' } = {},
): SearchReportedEstimates {
  const header = state.header
  if (!header) throw new SearchLedgerError(`search ${state.searchId} has not been opened`)
  const split = options.split ?? (header.splits.selection.tasks.length > 0 ? 'selection' : 'train')
  const posterior = searchPosterior(state, { split })
  const sign = header.objective.direction === 'maximize' ? 1 : -1
  const rootTest = unitMeans(state.unitScores(posterior.rootNodeId, 'test'))
  const claim = state.closed?.claim ?? null
  const shipped = claim !== null && claim.decision === 'ship' ? claim.selected : null
  const testGains = new Map<string, number[]>()
  for (const node of posterior.nodes) {
    if (node.nodeId === posterior.rootNodeId || rootTest.size === 0) continue
    const test = pairUnits(state.unitScores(node.nodeId, 'test'), rootTest)
    if (test.node.length === 0) continue
    testGains.set(
      node.nodeId,
      test.node.map((value, index) => sign * (value - test.other[index]!)),
    )
  }
  const pooledShipped = shipped === null ? null : poolShipped(shipped, testGains)
  const nodes = posterior.nodes.map((node): SearchReportedEstimate => {
    const shrunken = node.shrunkenMean === undefined ? node.mean : node.shrunkenMean
    const shrinkage = node.shrinkage ?? 0
    const base = {
      nodeId: node.nodeId,
      pairs: node.pairs,
      raw: node.mean,
      shrunken,
      shrinkage,
    }
    const gains = testGains.get(node.nodeId)
    if (gains) {
      const mean = plain(sum(gains) / gains.length)
      const conditioned =
        node.nodeId === shipped
          ? { finalists: claim!.finalists.length, pooled: pooledShipped }
          : null
      const pooledGain = conditioned === null ? null : conditioned.pooled
      return {
        ...base,
        retest: { mean, pairs: gains.length, conditioned },
        reported: pooledGain ?? mean,
        source: pooledGain === null ? 'retest' : 'retest-pooled',
      }
    }
    const pooled = shrunken !== null && shrinkage > 0
    return {
      ...base,
      retest: null,
      reported: shrunken,
      source: node.mean === null ? null : pooled ? 'shrunken' : 'raw',
    }
  })
  return {
    split,
    rootNodeId: posterior.rootNodeId,
    pooling: posterior.pooling ?? null,
    nodes,
  }
}

/** The shipped finalist's test gain pooled toward every finalist that ran the
 * test, each at its own sampling variance; null without a pool. */
function poolShipped(shipped: string, testGains: ReadonlyMap<string, number[]>): number | null {
  const members: Array<{ nodeId: string; estimate: number; variance: number }> = []
  for (const [nodeId, gains] of testGains) {
    if (gains.length < 2) continue
    const mean = sum(gains) / gains.length
    const variance = sum(gains.map((gain) => (gain - mean) ** 2)) / (gains.length - 1)
    if (!(variance > 0)) continue
    members.push({ nodeId, estimate: mean, variance: variance / gains.length })
  }
  const index = members.findIndex((member) => member.nodeId === shipped)
  if (index < 0) return null
  const pooling = partialPooling(members)
  return pooling === null ? null : plain(pooling.estimates[index]!.shrunken)
}

/** A node's scored cells on one split that one promotion opened. */
export interface SearchNodeStage {
  /** 0 for the cells allocated before the node's first `advanced` decision;
   * k for the cells its k-th promotion to a deeper rung opened. */
  stage: number
  /** The decision that opened the stage; null for stage 0. */
  opened: { sequence: number; rung: number; rule: string } | null
  /** Per-unit means of the stage's scored cells, in unitId order. */
  units: SearchUnitScore[]
}

/**
 * A node's evidence on `split`, split by the promotion that opened it: stage 0
 * first, then one stage per `advanced` decision that moved the node to a
 * deeper rung, in order. A second `advanced` decision to a rung the node
 * already reached (the rank advancing a node the random-promotion share moved
 * earlier) opens no stage. A promotion read the stages before it and bought
 * the stage it opened, so a later stage is evidence the promotion never saw.
 * A stage with no scored cell has no units.
 */
export function searchNodeStages(
  state: SearchStateView,
  nodeId: string,
  split: SearchSplit,
): SearchNodeStage[] {
  const node = state.node(nodeId)
  if (!node) throw new SearchLedgerError(`node ${nodeId} is not in search ${state.searchId}`)
  const promotions: NonNullable<SearchNodeStage['opened']>[] = []
  let deepest = 0
  for (const { decision, sequence, rule } of node.decisions) {
    if (decision.status !== 'advanced' || decision.rung <= deepest) continue
    deepest = decision.rung
    promotions.push({ sequence, rung: decision.rung, rule })
  }
  const cells: SearchScoredCell[][] = [[], ...promotions.map(() => [])]
  for (const cell of state.cells({ nodeId })) {
    if (cell.split !== split || cell.score === null) continue
    let stage = 0
    while (stage < promotions.length && promotions[stage]!.sequence < cell.allocatedSequence) {
      stage += 1
    }
    cells[stage]!.push({
      cellId: cell.cellId,
      unitId: cell.unitId,
      attempt: cell.attempts,
      score: cell.score,
    })
  }
  return cells.map((stageCells, stage) => ({
    stage,
    opened: stage === 0 ? null : promotions[stage - 1]!,
    units: searchUnitScores(stageCells),
  }))
}

function unitMeans(units: readonly SearchUnitScore[]): ReadonlyMap<string, number> {
  return new Map(units.map((unit) => [unit.unitId, unit.mean]))
}

/** Unit means of two nodes on the units both scored, aligned in the node's
 * unitId order. */
function pairUnits(
  node: readonly SearchUnitScore[],
  otherMeans: ReadonlyMap<string, number>,
): { node: number[]; other: number[]; unitIds: string[] } {
  const paired = { node: [] as number[], other: [] as number[], unitIds: [] as string[] }
  for (const unit of node) {
    const mean = otherMeans.get(unit.unitId)
    if (mean === undefined) continue
    paired.node.push(unit.mean)
    paired.other.push(mean)
    paired.unitIds.push(unit.unitId)
  }
  return paired
}

function assertDistinctCells(
  cells: readonly SearchScoredCell[],
  nodeId: string,
  against: string,
): void {
  const seen = new Set<string>()
  for (const cell of cells) {
    if (seen.has(cell.cellId)) {
      throw new SearchLedgerError(
        `cell ${cell.cellId} appears twice in the estimate of ${nodeId} against ${against}`,
      )
    }
    if (!Number.isFinite(cell.score)) {
      throw new SearchLedgerError(`cell ${cell.cellId} has a non-finite score ${cell.score}`)
    }
    seen.add(cell.cellId)
  }
}

/** The first 32 bits of a `sha256:` digest, as a bootstrap's seed. */
export function seedFromDigest(digest: SearchLedgerHash): number {
  return Number.parseInt(digest.slice('sha256:'.length, 'sha256:'.length + 8), 16) | 0
}

function sum(values: readonly number[]): number {
  let total = 0
  for (const value of values) total += value
  return total
}
