/**
 * `reportedEstimates(state)`: what to report for each node of a search, beside
 * its raw mean.
 *
 * The best of N nodes by raw mean overstates its node: it was picked partly
 * for its error. `searchReportedEstimates` (`../../campaign/estimate-node`)
 * owns the correction: a node that ran test cells is reported at its gain on
 * them, and any other node at its mean partially pooled toward its peers. This
 * lens adds the nodes a reader asks about: the node the search kept (the
 * claim's selection, or the policy's leader at close), the claim's finalists,
 * and, while nothing is selected, the most-measured node with the best raw
 * mean, which under `asha` is a node the screen kept to the deepest rung
 * rather than one measured on a first rung only.
 */

import {
  type SearchReportedEstimate,
  type SearchReportedEstimates,
  searchReportedEstimates,
} from '../../campaign/estimate-node'
import type { SearchStateView } from '../../campaign/search-state'
import type { LensResult } from './shared'

type Reported = Pick<SearchReportedEstimate, 'nodeId' | 'pairs' | 'raw' | 'reported' | 'source'>

/** The estimate to state for the node the search stands behind. */
export type ReportedEstimatesSignal = {
  /** Why this node: the search's selected node, else the most-measured node
   * with the best raw mean. */
  basis: 'selected' | 'best-measured'
  node: Reported
} | null

export interface ReportedEstimatesData extends SearchReportedEstimates {
  /** The node the search selected at close (`audit.selectedNodeId`); null while open or unselected. */
  selected: Reported | null
  /** The claim's finalists, best selection rank first; empty without a claim. */
  finalists: Reported[]
  /** Among nodes with the most pairs, the one with the best raw mean; null without one. */
  bestMeasured: Reported | null
}

export function reportedEstimates(
  state: SearchStateView,
  options: { split?: 'selection' | 'train' } = {},
): LensResult<ReportedEstimatesData, ReportedEstimatesSignal> {
  const estimates = searchReportedEstimates(state, options)
  const byId = new Map(estimates.nodes.map((node) => [node.nodeId, node]))
  const pick = (node: SearchReportedEstimate | undefined): Reported | null =>
    node === undefined
      ? null
      : {
          nodeId: node.nodeId,
          pairs: node.pairs,
          raw: node.raw,
          reported: node.reported,
          source: node.source,
        }
  const selectedId = state.audit.selectedNodeId
  const selected = selectedId === null ? null : pick(byId.get(selectedId))
  const finalists = (state.closed?.claim?.finalists ?? []).flatMap((finalist) => {
    const node = pick(byId.get(finalist.nodeId))
    return node === null ? [] : [node]
  })
  let best: SearchReportedEstimate | null = null
  for (const node of estimates.nodes) {
    if (node.nodeId === estimates.rootNodeId || node.raw === null) continue
    if (state.node(node.nodeId)?.status === 'invalid') continue
    if (
      best === null ||
      node.pairs > best.pairs ||
      (node.pairs === best.pairs && node.raw > best.raw!)
    ) {
      best = node
    }
  }
  const bestMeasured = best === null ? null : pick(best)
  const value: ReportedEstimatesSignal =
    selected !== null && selected.nodeId !== estimates.rootNodeId
      ? { basis: 'selected', node: selected }
      : bestMeasured === null
        ? null
        : { basis: 'best-measured', node: bestMeasured }
  return {
    data: { ...estimates, selected, finalists, bestMeasured },
    signal: { name: 'reportedEstimates.node', value },
  }
}

/** The lens as text, for `agent-eval search show --estimates`. */
export function formatReportedEstimates(
  result: LensResult<ReportedEstimatesData, ReportedEstimatesSignal>,
): string {
  const { data, signal } = result
  const fixed = (value: number | null) => (value === null ? 'unknown' : value.toFixed(4))
  const pooling = data.pooling
    ? `${data.pooling.nodes} nodes pooled, between-node variance ${data.pooling.betweenVariance.toExponential(3)}, residual variance ${data.pooling.residualVariance.toExponential(3)}`
    : 'no pool'
  const lines = [`reported estimates (${data.split} split, improvement over the root; ${pooling}):`]
  const line = (label: string, node: Reported) =>
    `  ${label}: ${node.nodeId} raw ${fixed(node.raw)} on ${node.pairs} units, report ${fixed(node.reported)} (${node.source})`
  const value = signal.value
  if (value === null) lines.push('  no node has an estimate yet')
  else {
    lines.push(
      line(value.basis === 'selected' ? 'selected' : 'best of the most-measured nodes', value.node),
    )
  }
  for (const finalist of data.finalists) lines.push(line('finalist', finalist))
  for (const node of data.nodes) {
    if (node.nodeId === data.rootNodeId || node.raw === null) continue
    const retest =
      node.retest === null
        ? ''
        : `, re-test ${fixed(node.retest.mean)} on ${node.retest.pairs} units${node.retest.conditioned ? ` (chosen on it among ${node.retest.conditioned.finalists})` : ''}`
    lines.push(
      `  ${node.nodeId}: raw ${fixed(node.raw)} on ${node.pairs} units, shrunken ${fixed(node.shrunken)} (shrinkage ${node.shrinkage.toFixed(2)})${retest}; report ${fixed(node.reported)} (${node.source})`,
    )
  }
  return lines.join('\n')
}
