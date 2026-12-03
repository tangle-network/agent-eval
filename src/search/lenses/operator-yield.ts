/**
 * `operatorYield(state)`: outcome counts and yield per known dollar, by the
 * operator each edge names (search-tree-design §12).
 *
 * A node counts once, under the operator of the edge that registered it. A
 * re-proposal (an edge into a node an earlier edge registered) adds a
 * proposal and a `reproposals` count to its operator, but no outcome and no
 * yield sample: it produced no new artifact and no new measurement, so
 * counting its node again would repeat one measurement as independent
 * evidence.
 *
 * "Yield" is a child's gain over the root per known dollar, oriented so larger
 * is always better regardless of the objective's direction. The gain is read
 * from units the node was not selected on. While no node of the search has
 * been promoted nothing was selected, and the gain is `searchPosterior`'s
 * mean over every unit the node shares with the root. Once the allocator has
 * promoted a node, a rung's mean is what the promotion picked on: it
 * overstates the nodes the screen kept and understates the ones it left, so
 * a mean that mixes it in is biased. The gain is then read only from the
 * units a node's first promotion opened (`searchNodeStages`), which that
 * promotion never saw and which every promoted node runs whatever happens to
 * it later. A node never promoted has no such unit and gives no sample; the
 * sample is the nodes the screen kept and, with a random-promotion share, the
 * nodes that share drew.
 *
 * A child's sample is `gain / screenCostUsd`: the gain over the known cost of
 * producing and screening the node, which is the operator's doing. That cost is the
 * node's share of its proposal (the candidate-generation operation's cost
 * split evenly over every child edge the operation recorded, re-proposals
 * included) plus its cells allocated before its first decision: the first
 * rung and the proposer's train feedback, which the allocator plans together
 * at admission. Cells a later rung or the claim adds come after an
 * `advanced` or `finalist` decision; they are the allocator's and the
 * claim's choice, not the operator's, so an operator whose children advance
 * is not charged for the measurement their success earned. A seed edge
 * proposed nothing, so the root's cost is its cells alone.
 *
 * A child enters the sample only when both numbers are known: the node
 * shares 2 or more of those units with the root (one shared unit is no
 * estimate, §6.4); the edge names a recorded proposal operation whose cost is
 * known; every screen cell has run and has a known cost (an unpriced or unrecorded
 * part never floors a node to an artificially cheap, inflated yield); and it
 * was not decided `invalid` (a judge integrity or admission failure: its
 * score is not evidence of improvement, and `editCredit` excludes such nodes
 * the same way). A $0-known-cost node is excluded from yield (division by
 * zero is not a yield), not treated as free.
 */

import { searchNodeStages, searchPosterior } from '../../campaign/estimate-node'
import type {
  SearchEdgeOperator,
  SearchEdgeRecordedEvent,
  SearchNodeStatus,
} from '../../campaign/search-ledger-types'
import type { SearchNode, SearchStateView } from '../../campaign/search-state'
import { type LensSampleSummary, rankingSplit, summarizeSamples } from './shared'

/** The operators an expansion may choose (`SearchExpansion.operator` in
 * `search-policy.ts`): every edge operator except `seed` (the search's own
 * start) and `derive` (a cross-search edge a proposer never chooses). */
export const EXPANSION_OPERATORS = ['draft', 'improve', 'debug', 'merge'] as const
export type ExpansionOperator = (typeof EXPANSION_OPERATORS)[number]

/** The bandit's own gate: an operator's weight is used only once it has this
 * many yield-eligible outcomes; below it, the policy falls back to a fixed
 * weight for that operator. Same threshold `NodeEstimate.method` uses for
 * `insufficient` (`minimumPairsForPairedDeltaTest(0.95)` = 6). */
export const MIN_OUTCOMES_FOR_WEIGHT = 6

const YIELD_COST =
  "the known cost of producing and screening the node: its even share of the proposal operation's cost over the operation's child edges, plus its cells allocated before its first decision (first rung and train feedback; later rungs and the claim excluded)"
const YIELD_METHOD: Record<OperatorYieldData['evidence'], string> = {
  'every-unit': `per registered node, searchPosterior's mean gain over the root divided by ${YIELD_COST}; no sample when the node was decided invalid, shares fewer than 2 units with the root, or any part of that cost is unknown, unrecorded or zero`,
  'units-after-first-promotion': `per registered node, its mean gain over the root on the units its first promotion opened, divided by ${YIELD_COST}; no sample when the node was never promoted, was decided invalid, shares fewer than 2 of those units with the root, or any part of that cost is unknown, unrecorded or zero`,
}

export interface OperatorOutcomeCounts {
  advanced: number
  finalist: number
  selected: number
  pruned: number
  rejected: number
  invalid: number
  undecided: number
}

export interface OperatorYieldRow {
  operator: SearchEdgeOperator
  /** Edges recorded with this operator, re-proposals included. */
  proposals: number
  /** Of `proposals`, edges into a node an earlier edge registered. */
  reproposals: number
  /** Nodes this operator registered, by their latest status: one per node. */
  outcomes: OperatorOutcomeCounts
  /** Registered nodes excluded from `yield`: decided invalid, fewer than 2
   * units of `evidence` shared with the root (a node never promoted has none
   * once the search promotes), or a proposal or screen cost that is unknown,
   * unrecorded or zero. Never imputed into `yield`. */
  excluded: number
  yield: LensSampleSummary
}

export interface OperatorYieldData {
  split: 'train' | 'selection'
  /**
   * The units a sample's gain reads. `every-unit` while no node of the search
   * has been promoted; `units-after-first-promotion` once one has, because a
   * promotion picked on the units before it.
   */
  evidence: 'every-unit' | 'units-after-first-promotion'
  /** How a yield sample is computed. */
  method: string
  rows: OperatorYieldRow[]
}

export interface OperatorYieldOptions {
  split?: 'train' | 'selection'
}

/** One weight per expandable operator: an operator's yield mean once it has
 * `MIN_OUTCOMES_FOR_WEIGHT` or more samples, else `null` (not yet trusted —
 * the policy's own fallback decides what an untrusted operator gets). */
export type OperatorYieldSignal = Record<ExpansionOperator, number | null>

export interface ProposalMethodYieldRow {
  method: string
  proposals: number
  reproposals: number
  excluded: number
  /** Paired gain over the root, also available when dollars are unknown or zero. */
  gain: LensSampleSummary
  yield: LensSampleSummary
  /** Gain per known dollar once the method has enough measured outcomes. */
  weight: number | null
}

/** The method is credited for new artifacts, using only train scores and costs. */
export function trainProposalMethodYield(state: SearchStateView): ProposalMethodYieldRow[] {
  return yieldBy(state, 'train', (edge) => edge.proposer?.name, true).map(
    ({ key, proposals, reproposals, excluded, gains, yield: summary }) => ({
      method: key,
      proposals,
      reproposals,
      excluded,
      gain: summarizeSamples(gains),
      yield: summary,
      weight: yieldWeight(summary),
    }),
  )
}

export function operatorYield(
  state: SearchStateView,
  options: OperatorYieldOptions = {},
): { data: OperatorYieldData; signal: { name: string; value: OperatorYieldSignal } } {
  const split = options.split ?? rankingSplit(state)
  const evidence = state.nodes().some(promoted) ? 'units-after-first-promotion' : 'every-unit'
  const rows = yieldBy(state, split, (edge) => edge.operator, false, evidence).map(
    ({ key, gains: _gains, ...row }) => ({ ...row, operator: key }),
  )
  const signalValue = {} as OperatorYieldSignal
  for (const operator of EXPANSION_OPERATORS) {
    signalValue[operator] = yieldWeight(rows.find((row) => row.operator === operator)?.yield)
  }
  return {
    data: { split, evidence, method: YIELD_METHOD[evidence], rows },
    signal: { name: 'operatorYield.weights', value: signalValue },
  }
}

function promoted(node: SearchNode): boolean {
  return node.decisions.some((record) => record.decision.status === 'advanced')
}

/**
 * Gain over the root, in the objective's direction, on the units the node's
 * first promotion opened; null with fewer than 2 such units shared with the
 * root.
 */
function gainAfterFirstPromotion(
  state: SearchStateView,
  nodeId: string,
  split: 'train' | 'selection',
  rootMeans: ReadonlyMap<string, number>,
): number | null {
  const opened = searchNodeStages(state, nodeId, split)[1]?.units ?? []
  const sign = state.header?.objective.direction === 'minimize' ? -1 : 1
  let total = 0
  let pairs = 0
  for (const unit of opened) {
    const rootMean = rootMeans.get(unit.unitId)
    if (rootMean === undefined) continue
    total += sign * (unit.mean - rootMean)
    pairs += 1
  }
  return pairs >= 2 ? total / pairs : null
}

function yieldWeight(summary?: LensSampleSummary): number | null {
  return summary && summary.n >= MIN_OUTCOMES_FOR_WEIGHT ? summary.mean : null
}

function yieldBy<Key extends string>(
  state: SearchStateView,
  split: 'train' | 'selection',
  keyOf: (edge: SearchEdgeRecordedEvent) => Key | undefined,
  trainOnly = false,
  evidence: OperatorYieldData['evidence'] = 'every-unit',
) {
  // `searchPosterior` needs an opened search with a root; before that there
  // is no edge to count either.
  const posteriorByNode = new Map(
    state.header && state.rootNodeId !== null
      ? searchPosterior(state, { split }).nodes.map((node) => [node.nodeId, node])
      : [],
  )
  const rootMeans = new Map(
    evidence === 'units-after-first-promotion' && state.rootNodeId !== null
      ? state.unitScores(state.rootNodeId, split).map((unit) => [unit.unitId, unit.mean])
      : [],
  )

  const grouped = new Map<
    Key,
    {
      proposals: number
      reproposals: number
      outcomes: OperatorOutcomeCounts
      excluded: number
      gains: number[]
      samples: number[]
    }
  >()
  const group = (key: Key) => {
    let existing = grouped.get(key)
    if (!existing) {
      existing = {
        proposals: 0,
        reproposals: 0,
        outcomes: {
          advanced: 0,
          finalist: 0,
          selected: 0,
          pruned: 0,
          rejected: 0,
          invalid: 0,
          undecided: 0,
        },
        excluded: 0,
        gains: [],
        samples: [],
      }
      grouped.set(key, existing)
    }
    return existing
  }

  const edges = state.edges()
  // Every child a proposal returned shares its cost evenly, a re-proposal's
  // share included: the proposal produced that artifact too.
  const childEdges = new Map<string, number>()
  for (const edge of edges) {
    const operationId = edge.proposer?.operationId
    if (operationId) childEdges.set(operationId, (childEdges.get(operationId) ?? 0) + 1)
  }

  for (const edge of edges) {
    const child = state.node(edge.childNodeId)
    const key = keyOf(edge)
    if (!child || key === undefined) continue
    const bucket = group(key)
    bucket.proposals += 1
    if (child.edgeIds[0] !== edge.edgeId) {
      bucket.reproposals += 1
      continue
    }
    if (!trainOnly) bucket.outcomes[statusKey(child.status)] += 1

    const posterior = posteriorByNode.get(child.nodeId)
    if (
      (!trainOnly && child.status === 'invalid') ||
      !posterior ||
      posterior.mean === null ||
      posterior.pairs < 2
    ) {
      bucket.excluded += 1
      continue
    }
    if (trainOnly) bucket.gains.push(posterior.mean)
    const gain =
      evidence === 'every-unit'
        ? posterior.mean
        : gainAfterFirstPromotion(state, child.nodeId, split, rootMeans)
    const costUsd = screenCostUsd(state, child, edge, childEdges, trainOnly)
    if (gain === null || costUsd === null || costUsd <= 0) {
      bucket.excluded += 1
      continue
    }
    bucket.samples.push(gain / costUsd)
  }

  return [...grouped.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, bucket]) => ({
      key,
      proposals: bucket.proposals,
      reproposals: bucket.reproposals,
      outcomes: bucket.outcomes,
      excluded: bucket.excluded,
      gains: bucket.gains,
      yield: summarizeSamples(bucket.samples),
    }))
}

/** Known proposal and cell costs. The operator lens charges through the
 * first node decision; the proposer view charges every train cell and does
 * not use later decisions to select or price evidence. */
function screenCostUsd(
  state: SearchStateView,
  node: SearchNode,
  edge: SearchEdgeRecordedEvent,
  childEdges: ReadonlyMap<string, number>,
  trainOnly: boolean,
): number | null {
  let usd = 0
  if (edge.proposer !== null) {
    const { operationId } = edge.proposer
    if (operationId === null) return null
    if (trainOnly && edge.methodCostUsd !== undefined) {
      if (edge.methodCostUsd === null) return null
      usd += edge.methodCostUsd
    } else {
      const operation = state.operation(operationId)
      if (!operation?.recorded || !operation.costKnown) return null
      usd += operation.spentUsd / childEdges.get(operationId)!
    }
  }
  const screenEnd = trainOnly ? undefined : node.decisions[0]?.sequence
  for (const cell of state.cells({ nodeId: node.nodeId })) {
    if (trainOnly && cell.split !== 'train') continue
    if (screenEnd !== undefined && cell.allocatedSequence > screenEnd) continue
    // A cell that has not run has no cost yet, so its cost is not known.
    if (!cell.costKnown || (cell.attempts === 0 && cell.cancelled === null)) return null
    usd += cell.spentUsd
  }
  return usd
}

function statusKey(status: SearchNodeStatus | null): keyof OperatorOutcomeCounts {
  return status ?? 'undecided'
}
