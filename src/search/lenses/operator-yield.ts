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
 * from the units the child ran before any decision about it: its first rung
 * (`searchNodeStages` stage 0), which every registered child runs. A later
 * rung is bought by a promotion that picked on the first rung's mean, so a
 * mean over every unit would weigh the kept children's first rung down with
 * fresh units and leave the dropped children's as it was, and an operator's
 * average would lean on the screen's choices. Reading the first rung of every
 * child leaves no child out, so the average over an operator's children is
 * the operator's mean child gain on those units, and an operator whose
 * children all score below the root keeps a negative yield whatever the
 * screen kept. Under `uniform` the first rung is every unit. A child's sample
 * is `gain / screenCostUsd`: the gain over the known cost of producing and
 * screening the node, which is the operator's doing. That cost is the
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
 * shares 2 or more first-rung units with the root (one shared unit is no estimate,
 * §6.4); the edge names a recorded proposal operation whose cost is known;
 * every screen cell has run and has a known cost (an unpriced or unrecorded
 * part never floors a node to an artificially cheap, inflated yield); and it
 * was not decided `invalid` (a judge integrity or admission failure: its
 * score is not evidence of improvement, and `editCredit` excludes such nodes
 * the same way). A $0-known-cost node is excluded from yield (division by
 * zero is not a yield), not treated as free.
 */

import { searchNodeStages } from '../../campaign/estimate-node'
import type {
  SearchEdgeOperator,
  SearchEdgeRecordedEvent,
  SearchNodeStatus,
} from '../../campaign/search-ledger-types'
import type { SearchNode, SearchStateView, SearchUnitScore } from '../../campaign/search-state'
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

const YIELD_METHOD =
  "per registered node, its mean gain over the root on the units it ran before its first promotion (its first rung; every unit when nothing was promoted), divided by the known cost of producing and screening the node: its even share of the proposal operation's cost over the operation's child edges, plus its cells allocated before its first decision (first rung and train feedback; later rungs and the claim excluded); no sample when the node was decided invalid, shares fewer than 2 of those units with the root, or any part of that cost is unknown, unrecorded or zero"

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
   * first-rung units shared with the root, or a proposal or screen cost that
   * is unknown, unrecorded or zero. Never imputed into `yield`. */
  excluded: number
  yield: LensSampleSummary
}

export interface OperatorYieldData {
  split: 'train' | 'selection'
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

/** The method is credited for new artifacts, using only train scores and costs:
 * a child's gain on its first train rung when train is the ranked split, else
 * on every train unit. */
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
  const rows = yieldBy(state, split, (edge) => edge.operator).map(
    ({ key, gains: _gains, ...row }) => ({ ...row, operator: key }),
  )
  const signalValue = {} as OperatorYieldSignal
  for (const operator of EXPANSION_OPERATORS) {
    signalValue[operator] = yieldWeight(rows.find((row) => row.operator === operator)?.yield)
  }
  return {
    data: { split, method: YIELD_METHOD, rows },
    signal: { name: 'operatorYield.weights', value: signalValue },
  }
}

function yieldWeight(summary?: LensSampleSummary): number | null {
  return summary && summary.n >= MIN_OUTCOMES_FOR_WEIGHT ? summary.mean : null
}

function yieldBy<Key extends string>(
  state: SearchStateView,
  split: 'train' | 'selection',
  keyOf: (edge: SearchEdgeRecordedEvent) => Key | undefined,
  trainOnly = false,
) {
  // Before the search has a root there is no edge to count either.
  const sign = state.header?.objective.direction === 'minimize' ? -1 : 1
  const rootMeans = new Map(
    state.rootNodeId === null
      ? []
      : state.unitScores(state.rootNodeId, split).map((unit) => [unit.unitId, unit.mean]),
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

    // The proposer's view reads train alone. When a selection split ranks, its
    // decisions never touch train, and splitting train cells by them would
    // carry selection into what a proposer reads: every train unit counts.
    const units =
      trainOnly && (state.header?.splits.selection.tasks.length ?? 0) > 0
        ? state.unitScores(child.nodeId, 'train')
        : searchNodeStages(state, child.nodeId, split)[0]!.units
    const gain = meanGain(units, rootMeans, sign)
    if ((!trainOnly && child.status === 'invalid') || gain === null) {
      bucket.excluded += 1
      continue
    }
    if (trainOnly) bucket.gains.push(gain)
    const costUsd = screenCostUsd(state, child, edge, childEdges, trainOnly)
    if (costUsd === null || costUsd <= 0) {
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

/**
 * Gain over the root, in the objective's direction, on `units`; null with
 * fewer than 2 of them shared with the root.
 */
function meanGain(
  units: readonly SearchUnitScore[],
  rootMeans: ReadonlyMap<string, number>,
  sign: number,
): number | null {
  let total = 0
  let pairs = 0
  for (const unit of units) {
    const rootMean = rootMeans.get(unit.unitId)
    if (rootMean === undefined) continue
    total += sign * (unit.mean - rootMean)
    pairs += 1
  }
  return pairs >= 2 ? total / pairs : null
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
