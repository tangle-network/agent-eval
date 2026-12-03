/**
 * `reportedEstimates(state)`: what to report for each node of a search, beside
 * its raw mean.
 *
 * The best of N nodes by raw mean overstates its node: it was picked partly
 * for its error. `searchReportedEstimates` (`../../campaign/estimate-node`)
 * owns the correction: a node that ran test cells is reported at its gain on
 * them, and any other node at its mean partially pooled toward its peers. This
 * lens adds the one number a reader asks for, the node with the best raw mean
 * and the estimate to state for it.
 */

import {
  type SearchReportedEstimate,
  type SearchReportedEstimates,
  searchReportedEstimates,
} from '../../campaign/estimate-node'
import type { SearchStateView } from '../../campaign/search-state'
import type { LensResult } from './shared'

/** The node with the best raw mean, and what to report for it. */
export type ReportedEstimatesSignal = Pick<
  SearchReportedEstimate,
  'nodeId' | 'raw' | 'reported' | 'source'
> | null

export function reportedEstimates(
  state: SearchStateView,
  options: { split?: 'selection' | 'train' } = {},
): LensResult<SearchReportedEstimates, ReportedEstimatesSignal> {
  const data = searchReportedEstimates(state, options)
  let best: SearchReportedEstimate | null = null
  for (const node of data.nodes) {
    if (node.nodeId === data.rootNodeId || node.raw === null) continue
    if (state.node(node.nodeId)?.status === 'invalid') continue
    if (best === null || node.raw > best.raw!) best = node
  }
  return {
    data,
    signal: {
      name: 'reportedEstimates.best',
      value:
        best === null
          ? null
          : { nodeId: best.nodeId, raw: best.raw, reported: best.reported, source: best.source },
    },
  }
}

/** The lens as text, for `agent-eval search show --estimates`. */
export function formatReportedEstimates(
  result: LensResult<SearchReportedEstimates, ReportedEstimatesSignal>,
): string {
  const { data, signal } = result
  const fixed = (value: number | null) => (value === null ? 'unknown' : value.toFixed(4))
  const pooling = data.pooling
    ? `${data.pooling.nodes} nodes pooled, between-node variance ${data.pooling.betweenVariance.toExponential(3)}, residual variance ${data.pooling.residualVariance.toExponential(3)}`
    : 'no pool'
  const lines = [`reported estimates (${data.split} split, improvement over the root; ${pooling}):`]
  const best = signal.value
  lines.push(
    best === null
      ? '  no node has an estimate yet'
      : `  best raw mean: ${best.nodeId} raw ${fixed(best.raw)}, report ${fixed(best.reported)} (${best.source})`,
  )
  for (const node of data.nodes) {
    if (node.nodeId === data.rootNodeId || node.raw === null) continue
    const retest =
      node.retest === null
        ? ''
        : `, re-test ${fixed(node.retest.mean)} on ${node.retest.pairs} units`
    lines.push(
      `  ${node.nodeId}: raw ${fixed(node.raw)} on ${node.pairs} units, shrunken ${fixed(node.shrunken)} (shrinkage ${node.shrinkage.toFixed(2)})${retest}; report ${fixed(node.reported)} (${node.source})`,
    )
  }
  return lines.join('\n')
}
