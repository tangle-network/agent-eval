/**
 * What a quote is worth, and what a reader was shown.
 *
 * Code labels every quote from the entry that holds it. The label says whose
 * words these are, never whether they are true: text a tool returned shows what
 * an agent saw, and a page about another job is still only a page.
 */

import { spanEpochMillis } from '../trace-analyst/otlp-span'
import type { TraceAnalysisStore } from '../trace-analyst/store'
import type { TraceAnalystSpan } from '../trace-analyst/types'
import { spanArguments } from '../trace-contracts/spans'
import type { LocatedQuote } from './kind-factory'
import { FACTS_TRACE } from './trace-question-facts'

/**
 * Where a quote comes from. `fact`: the fact sheet. `said`: the agent's own
 * words. `did`: what the agent told a tool to do. `returned`: what a tool gave
 * back, a downloaded document included. `given`: what was sent to the agent.
 */
export const EVIDENCE_SOURCES = ['fact', 'said', 'did', 'returned', 'given'] as const
export type EvidenceSource = (typeof EVIDENCE_SOURCES)[number]

export const SOURCE_MEANING: Readonly<Record<EvidenceSource | 'unclear', string>> = {
  fact: 'the fact sheet',
  said: "the agent's own words",
  did: 'what the agent told a tool to do',
  returned: 'text a tool returned',
  given: 'what was sent to the agent',
  unclear: 'words whose author the entry does not name',
}

/** One quote that stands in the record word for word. Everything but the words is filled in by code. */
export interface TraceCitation {
  /** `trace://<trace id>/span/<entry id>`; the trace `facts` is the fact sheet. */
  readonly uri: string
  readonly excerpt: string
  /** `unclear` when the entry does not say whose words these are. */
  readonly source: EvidenceSource | 'unclear'
  readonly member: string | null
  /** When the words were recorded; null for a fact, or when the entry carries no readable time. */
  readonly at: string | null
  /** For `returned`: the call that brought the text in, shortened. */
  readonly action?: string
}

/** When the same words stand in several fields, the agent's own words and actions come first. */
const PRECEDENCE = ['did', 'said', 'given', 'returned', 'unclear'] as const
type Speaker = (typeof PRECEDENCE)[number]

const ROLE_SPEAKER: Readonly<Record<string, Speaker>> = {
  assistant: 'said',
  model: 'said',
  user: 'given',
  human: 'given',
  system: 'given',
  developer: 'given',
  tool: 'returned',
  function: 'returned',
}
const INPUT_FIELD =
  /(?:^|[._])(?:input|arguments|args|prompt|prompts|command|instructions|system_instructions)(?:[._]|$)/iu
const OUTPUT_FIELD = /(?:^|[._])(?:output|result|completion|response)(?:[._]|$)/iu
const MESSAGE_LIST = /(?:^|[._])(?:input_|output_)?messages$/iu
const CALL_CHARACTERS = 400

/** Who wrote the words inside a recorded message list, from the innermost role or part around them. */
function speakerInMessages(value: unknown, excerpt: string, around: Speaker): Speaker | null {
  if (typeof value === 'string') return value.includes(excerpt) ? around : null
  if (typeof value !== 'object' || value === null) return null
  let inner = around
  if (!Array.isArray(value)) {
    const { role, type } = value as { role?: unknown; type?: unknown }
    if (typeof role === 'string') inner = ROLE_SPEAKER[role.toLowerCase()] ?? 'unclear'
    if (typeof type === 'string') {
      if (/tool_(?:result|call_response|output)|function_call_output/iu.test(type)) {
        inner = 'returned'
      } else if (/^(?:tool_use|tool_call|function_call)$/iu.test(type)) inner = 'did'
    }
  }
  for (const [key, child] of Object.entries(value)) {
    const found = speakerInMessages(child, excerpt, key === 'tool_calls' ? 'did' : inner)
    if (found !== null) return found
  }
  return null
}

function speakerOf(span: TraceAnalystSpan, attribute: string, excerpt: string): Speaker {
  const input = INPUT_FIELD.test(attribute)
  const output = OUTPUT_FIELD.test(attribute)
  if (MESSAGE_LIST.test(attribute)) {
    const raw = span.attributes[attribute]
    let messages: unknown = raw
    if (typeof raw === 'string') {
      try {
        messages = JSON.parse(raw)
      } catch {
        return 'unclear'
      }
    }
    // A quote copied from the stored text can carry its JSON escapes.
    return (
      speakerInMessages(messages, excerpt, 'unclear') ??
      speakerInMessages(messages, unescaped(excerpt), 'unclear') ??
      'unclear'
    )
  }
  switch (span.kind) {
    case 'TOOL':
    case 'RETRIEVER':
      if (attribute === 'status_message') return 'returned'
      return input ? 'did' : output ? 'returned' : 'unclear'
    case 'LLM':
    case 'AGENT':
    case 'EVALUATOR':
      return output ? 'said' : input ? 'given' : 'unclear'
    default: {
      // A message entry is named for its role, as in OpenTelemetry's `gen_ai.user.message`.
      const role = span.name
        .toLowerCase()
        .split(/[^a-z]+/u)
        .find((word) => Object.hasOwn(ROLE_SPEAKER, word))
      return role === undefined ? 'unclear' : ROLE_SPEAKER[role]!
    }
  }
}

function unescaped(excerpt: string): string {
  try {
    return JSON.parse(`"${excerpt}"`) as string
  } catch {
    return excerpt
  }
}

/** Label a located quote. `memberOf` says whose entry it stands in. */
export function citationOf(
  { uri, excerpt, span, attributes }: LocatedQuote,
  memberOf: (span: TraceAnalystSpan) => string | null,
): TraceCitation {
  if (span.trace_id === FACTS_TRACE) {
    const member = span.span_id.startsWith('member:') ? span.span_id.slice('member:'.length) : null
    return { uri, excerpt, source: 'fact', member, at: null }
  }
  const speakers = attributes.map((attribute) => speakerOf(span, attribute, excerpt))
  const source = PRECEDENCE.find((speaker) => speakers.includes(speaker)) ?? 'unclear'
  // What an entry was given or told to do is there when it starts; what came out, when it ends.
  const at = spanEpochMillis(
    source === 'given' || source === 'did' ? span.start_time : span.end_time,
  )
  const call = source === 'returned' ? callOf(span) : null
  return {
    uri,
    excerpt,
    source,
    member: memberOf(span),
    at: at === null ? null : new Date(at).toISOString(),
    ...(call === null ? {} : { action: call }),
  }
}

function callOf(span: TraceAnalystSpan): string | null {
  const args = spanArguments(span)
  if (span.tool_name === null && !args.known) return null
  const input = !args.known
    ? '(arguments not recorded)'
    : typeof args.value === 'string'
      ? args.value
      : JSON.stringify(args.value)
  const text = `${span.tool_name ?? span.name} ${input}`
  return text.length <= CALL_CHARACTERS ? text : `${text.slice(0, CALL_CHARACTERS)}...`
}

/** What is in a store: its traces with their size and last instant. Compared to tell whether entries were added. */
export interface EntryTotals {
  entries: number
  /** The first and last recorded instants, in epoch milliseconds. */
  first: number | null
  last: number | null
  traces: ReadonlyArray<{ id: string; entries: number; bytes: number; end: string }>
}

export async function entryTotals(
  store: TraceAnalysisStore,
  signal?: AbortSignal,
): Promise<EntryTotals> {
  const traces: Array<EntryTotals['traces'][number]> = []
  const starts: number[] = []
  const ends: number[] = []
  for (let more = true; more; ) {
    const page = await store.queryTraces({ limit: 200, offset: traces.length }, { signal })
    for (const trace of page.traces) {
      traces.push({
        id: trace.trace_id,
        entries: trace.span_count,
        bytes: trace.raw_jsonl_bytes,
        end: trace.end_time,
      })
      const [start, end] = [spanEpochMillis(trace.start_time), spanEpochMillis(trace.end_time)]
      if (start !== null) starts.push(start)
      if (end !== null) ends.push(end)
    }
    more = page.has_more && page.traces.length > 0
  }
  return {
    entries: traces.reduce((sum, trace) => sum + trace.entries, 0),
    first: starts.length === 0 ? null : starts.reduce((first, at) => Math.min(first, at)),
    last: ends.length === 0 ? null : ends.reduce((last, at) => Math.max(last, at)),
    traces,
  }
}

/** The entries one reader may open, with the fact sheet beside them as one more trace. */
export function withFacts(
  entries: TraceAnalysisStore,
  facts: TraceAnalysisStore,
): TraceAnalysisStore {
  const of = (traceId: string): TraceAnalysisStore => (traceId === FACTS_TRACE ? facts : entries)
  return {
    ...(entries.readSpanSource === undefined
      ? {}
      : { readSpanSource: entries.readSpanSource.bind(entries) }),
    hasTrace: (traceId, context) => of(traceId).hasTrace(traceId, context),
    hasSpans: (query, context) => of(query.trace_id).hasSpans(query, context),
    getOverview: (filters, context) => entries.getOverview(filters, context),
    queryTraces: (query, context) => entries.queryTraces(query, context),
    countTraces: (filters, context) => entries.countTraces(filters, context),
    viewTrace: (query, context) => of(query.trace_id).viewTrace(query, context),
    viewSpans: (query, context) => of(query.trace_id).viewSpans(query, context),
    searchTrace: (query, context) => of(query.trace_id).searchTrace(query, context),
    searchSpan: (query, context) => of(query.trace_id).searchSpan(query, context),
  }
}

const CUT_ATTRIBUTE = /\[trace-analyst truncated: original \d+ bytes\]$/u

/** Counts what a reader was shown, from the results its tools returned. */
export class ReadingCount {
  /** Entries shown whole: no shortened field, inside the part of a result the engine keeps. */
  readonly whole = new Set<string>()
  /** Whether it opened or searched anything besides the entries it was handed. */
  lookedFurther = false
  /** The entries it was handed, which it does not have to look for. */
  readonly handed: ReadonlySet<string>

  constructor(
    private readonly maxOutputChars: number,
    handed: Iterable<{ trace_id: string; span_id: string }> = [],
  ) {
    this.handed = new Set([...handed].map((entry) => entryKey(entry.trace_id, entry.span_id)))
  }

  readonly add = (tool: string, input: unknown, result: unknown): void => {
    const query = input as { trace_id?: unknown; span_id?: unknown; span_ids?: unknown }
    const traceId = query.trace_id
    if (typeof traceId !== 'string' || traceId === FACTS_TRACE) return
    // A search or a cut-out quote shows part of an entry, never the whole of it.
    const spans = (result as { spans?: readonly TraceAnalystSpan[] }).spans ?? []
    const ids = Array.isArray(query.span_ids)
      ? query.span_ids
      : [query.span_id, ...spans.map((span) => span.span_id)]
    if (
      tool === 'searchTrace' ||
      ids.some((id) => typeof id === 'string' && !this.handed.has(entryKey(traceId, id)))
    ) {
      this.lookedFurther = true
    }
    let characters = JSON.stringify({ trace_id: traceId, spans: [] }).length
    for (const span of spans) {
      characters += JSON.stringify(span).length + 1
      if (characters > this.maxOutputChars) return
      const cut = Object.values(span.attributes).some(
        (value) => typeof value === 'string' && CUT_ATTRIBUTE.test(value),
      )
      if (!cut) this.whole.add(entryKey(traceId, span.span_id))
    }
  }
}

function entryKey(traceId: string, spanId: string): string {
  return JSON.stringify([traceId, spanId])
}
