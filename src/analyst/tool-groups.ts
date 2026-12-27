/**
 * Pre-curated tool subsets for analyst kinds.
 *
 * The trace-analyst tool set includes optional source reads. Most kinds only
 * need three or four. Picking from named groups instead of importing
 * the whole bundle keeps every kind's actor-context budget tight and
 * makes "what can this analyst see?" obvious at registration time.
 *
 * Each function in the group keeps its full `name`, schema, handler, and
 * description from `buildTraceAnalysisToolDescriptors`.
 */

import type { BoundedTraceAnalysisStoreOptions, TraceAnalysisStore } from '../trace-analyst/store'
import {
  buildTraceAnalysisToolDescriptors,
  type TraceAnalysisToolDescriptor,
} from '../trace-analyst/tools'

/** Named tool sets. Kinds pass `tools: TRACE_TOOL_GROUPS.failureForensics` etc. */
export type TraceToolGroupName =
  /** All available tools. Use for open-ended discovery kinds. */
  | 'all'
  /** Overview + paginated query + count. No deep reads. Cheap. */
  | 'discovery'
  /** Discovery + viewTrace + viewSpans. Deep-read but no regex search. */
  | 'discoveryAndRead'
  /** Discovery + search tools. For pattern-matching across many traces. */
  | 'discoveryAndSearch'
  /** Discovery + viewSpans + searchSpan. Targeted-span work after another kind narrows down. */
  | 'targeted'
  /** One known-small trace: overview, bounded reads, and in-trace search. */
  | 'singleTrace'

const TOOL_NAMES_BY_GROUP: Record<TraceToolGroupName, ReadonlySet<string>> = {
  all: new Set(),
  discovery: new Set(['getDatasetOverview', 'queryTraces', 'countTraces']),
  discoveryAndRead: new Set([
    'getDatasetOverview',
    'queryTraces',
    'countTraces',
    'viewTrace',
    'viewSpans',
    'readSpanSource',
  ]),
  discoveryAndSearch: new Set([
    'getDatasetOverview',
    'queryTraces',
    'countTraces',
    'searchTrace',
    'searchSpan',
    'readSpanSource',
  ]),
  targeted: new Set([
    'getDatasetOverview',
    'queryTraces',
    'viewSpans',
    'searchSpan',
    'readSpanSource',
  ]),
  singleTrace: new Set([
    'getDatasetOverview',
    'viewTrace',
    'viewSpans',
    'readSpanSource',
    'searchTrace',
    'searchSpan',
  ]),
}

/**
 * Build the tool set for a named group bound to a specific trace store.
 *
 * `all` returns every tool. Other groups filter the canonical descriptors
 * by name to the documented subset. An unrecognised group name throws —
 * silently returning all tools would defeat the cost-control point.
 */
export function buildTraceToolsForGroup(
  group: TraceToolGroupName,
  store: TraceAnalysisStore,
  options: BoundedTraceAnalysisStoreOptions = {},
): TraceAnalysisToolDescriptor[] {
  const all = buildTraceAnalysisToolDescriptors({ store, ...options })
  if (group === 'all') return all
  const allow = TOOL_NAMES_BY_GROUP[group]
  if (!allow) throw new Error(`unknown trace tool group: ${group}`)
  return all.filter((tool) => allow.has(tool.name))
}
