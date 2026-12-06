import type { SearchHistoryReceipt } from './search-history-receipt'
import { searchExpansionIndex } from './search-kernel-contract'
import { screenedExpansionView } from './search-kernel-policy-view'
import { crowdedFrontierParent, incumbent, type SearchPolicy } from './search-policy'
import { pairedResourceAdvance } from './search-policy-resources'
import type { SearchStateView } from './search-state'

export interface SearchResourceAdvance {
  readonly matchedTrials: number
  readonly resources: ReturnType<typeof pairedResourceAdvance>['resources']
  readonly policy: string
  readonly ledgerDigest: string
  /** Quality leader whose measured resource use the candidate improved. */
  readonly incumbentContentHash: string
  /** The preceding search leader when it differs from the quality leader. */
  readonly previousLeaderContentHash?: string
}

/** Replay the registered choice before attaching its measurements to a loop candidate. */
export function verifiedResourceAdvance(
  state: SearchStateView,
  history: SearchHistoryReceipt,
  options: NonNullable<SearchPolicy['resourceAdvancePolicy']>,
  content: { root: string; winner: string; incumbent: string; candidate: string },
): SearchResourceAdvance {
  const policy = crowdedFrontierParent({ ...options, selectResourceAdvance: true })
  const before = state.nodeIdForDigest(content.incumbent)
  const after = state.nodeIdForDigest(content.candidate)
  const firstEdge = after && state.node(after)?.edgeIds[0]
  const operation = firstEdge && state.edge(firstEdge)?.proposer?.operationId
  const expansion = operation ? searchExpansionIndex(operation) : null
  if (
    !history.complete ||
    state.header?.policy.expansion !== policy.name ||
    state.header.splits.selection.tasks.length ||
    !before ||
    !after ||
    expansion === null ||
    state.rootNodeId !== state.nodeIdForDigest(content.root) ||
    history.summary.selectedNodeId !== state.nodeIdForDigest(content.winner)
  ) {
    throw new Error('Loop resource advance does not match its closed training search')
  }
  const observed = screenedExpansionView(state, expansion)
  if (
    policy.leader(screenedExpansionView(state, expansion - 1)) !== before ||
    policy.leader(observed) !== after
  ) {
    throw new Error('Loop resource advance contradicts the recorded search policy')
  }
  const qualityLeader = incumbent().leader(observed)
  return {
    ...pairedResourceAdvance(observed, options.resources, qualityLeader, after),
    policy: policy.name,
    ledgerDigest: history.ledger.sha256,
    incumbentContentHash: state.node(qualityLeader)!.artifactDigest,
    ...(before !== qualityLeader && { previousLeaderContentHash: content.incumbent }),
  }
}
