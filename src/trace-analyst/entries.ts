/** Which entries a trace store holds, and when they were recorded. */

import { DROPPED_PARTS, spanEpochMillis } from './otlp-span'
import { TRACE_ANALYSIS_LIMITS, type TraceAnalysisStore } from './store'
import type { TraceAnalystSpan } from './types'

/**
 * When something was recorded, in epoch milliseconds; null when its stamp does not say. Exporters,
 * the OTLP readers of this package among them, write the epoch itself for a time they do not know,
 * such as the end of a span that is still open.
 */
export function recordedInstant(stamp: string): number | null {
  return spanEpochMillis(stamp) || null
}

/** What `redact` (`../trace/redact`) writes in place of the rest of a text over its size limit. */
const REDACTION_CUT = /…\[truncated \d+ bytes\]/u

/** Whether some text in a recorded value, at any depth, was cut before it was stored. */
export const holdsCutText = (value: unknown): boolean =>
  REDACTION_CUT.test(JSON.stringify(value) ?? '')

/** Whether an entry was stored without a part of it, so that no limit shows it whole. */
export const isIncomplete = ({
  attributes,
  status_message,
}: Pick<TraceAnalystSpan, 'attributes' | 'status_message'>): boolean =>
  Object.hasOwn(attributes, DROPPED_PARTS) || holdsCutText([attributes, status_message])

/** What is in a store. */
export interface EntryTotals {
  entries: number
  /** The first recorded instant, in epoch milliseconds; null while the start of an entry is not known. */
  first: number | null
  /** The last recorded instant. */
  last: number | null
  traces: readonly string[]
}

export async function entryTotals(
  store: TraceAnalysisStore,
  signal?: AbortSignal,
): Promise<EntryTotals> {
  const traces: string[] = []
  const starts: number[] = []
  const ends: number[] = []
  let entries = 0
  for (let more = true; more; ) {
    const page = await store.queryTraces({ limit: 200, offset: traces.length }, { signal })
    for (const trace of page.traces) {
      traces.push(trace.trace_id)
      entries += trace.span_count
      const [start, end] = [recordedInstant(trace.start_time), recordedInstant(trace.end_time)]
      if (start !== null) starts.push(start)
      if (end !== null) ends.push(end)
    }
    more = page.has_more && page.traces.length > 0
  }
  // A store sorts an unknown start before every other, so its trace then names none.
  const begun = starts.length > 0 && starts.length === traces.length
  return {
    entries,
    first: begun ? starts.reduce((first, at) => Math.min(first, at)) : null,
    last: ends.length === 0 ? null : ends.reduce((last, at) => Math.max(last, at)),
    traces,
  }
}

/** Entries by trace, each once. */
export class EntrySet {
  private readonly traces = new Map<string, Set<string>>()

  add(traceId: string, spanId: string): void {
    const ids = this.traces.get(traceId)
    if (ids === undefined) this.traces.set(traceId, new Set([spanId]))
    else ids.add(spanId)
  }

  has(traceId: string, spanId: string): boolean {
    return this.traces.get(traceId)?.has(spanId) ?? false
  }

  get size(): number {
    return [...this.traces.values()].reduce((sum, ids) => sum + ids.size, 0)
  }

  without(others: EntrySet): EntrySet {
    const left = new EntrySet()
    for (const [traceId, spanId] of this) {
      if (!others.has(traceId, spanId)) left.add(traceId, spanId)
    }
    return left
  }

  *[Symbol.iterator](): Generator<[traceId: string, spanId: string]> {
    for (const [traceId, ids] of this.traces) for (const id of ids) yield [traceId, id]
  }

  /** Those of them that a store holds. */
  async heldBy(store: TraceAnalysisStore, signal?: AbortSignal): Promise<EntrySet> {
    const held = new EntrySet()
    for (const [trace_id, ids] of this.traces) {
      const all = [...ids]
      for (let from = 0; from < all.length; from += TRACE_ANALYSIS_LIMITS.viewSpans) {
        const span_ids = all.slice(from, from + TRACE_ANALYSIS_LIMITS.viewSpans)
        for (const id of await store.hasSpans({ trace_id, span_ids }, { signal })) {
          held.add(trace_id, id)
        }
      }
    }
    return held
  }
}
