/**
 * What a quote is worth, and what a reader was shown.
 *
 * Code labels every quote from the entry that holds it. The label says whose
 * words these are, never whether they are true: text a tool returned shows what
 * an agent saw, and a page about another job is still only a page.
 */

import { recordedInstant } from '../trace-analyst/entries'
import { TRACE_ANALYSIS_LIMITS, type TraceAnalysisStore } from '../trace-analyst/store'
import type { TraceAnalystSpan } from '../trace-analyst/types'
import { contractSpanKind, spanArguments } from '../trace-contracts/spans'
import { cutToolResult } from './engine'
import { parseTraceSpanEvidenceUri } from './finding-signature'
import { type LocatedQuote, viewWholeSpan } from './kind-factory'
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
  unclear: 'words whose author cannot be told from the entry',
}

/** One quote that stands in the record word for word. Everything but the words is filled in by code. */
export interface TraceCitation {
  /**
   * `trace://<trace id>/span/<entry id>`. The trace `facts` is the fact sheet, which only the readers
   * can open: `excerpt` is then the whole fact, so there is nothing more to look up.
   */
  readonly uri: string
  readonly excerpt: string
  /** `unclear` when the entry does not say whose words these are. */
  readonly source: EvidenceSource | 'unclear'
  readonly member: string | null
  /** When the words were recorded; null for a fact, or when the entry carries no time to rely on. */
  readonly at: string | null
  /** For `returned`: the call that brought the text in, shortened. */
  readonly action?: string
}

/** When several people wrote the same words, the agent's own words and actions come first. */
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
const CALL_CHARACTERS = 400

const roleSpeaker = (role: string): Speaker => ROLE_SPEAKER[role.toLowerCase()] ?? 'unclear'

/** What the name or type of a message part says: `tool_use`, `functionCall`, `tool-result` and their like. */
function partSpeaker(name: string): Speaker | null {
  const word = name.toLowerCase().replace(/[^a-z]/gu, '')
  if (/(?:tool|function)(?:call)?(?:result|response|output)$/u.test(word)) return 'returned'
  return /(?:tool|function)(?:calls?|use)(?:name|arguments(?:json)?)?$/u.test(word) ? 'did' : null
}

/** Who wrote a text, for every place it stands in a recorded structure; null where nothing around it says. */
function speakersIn(value: unknown, text: string, around: Speaker | null): Array<Speaker | null> {
  if (typeof value === 'string') return value.includes(text) ? [around] : []
  if (typeof value !== 'object' || value === null) return []
  const { role, type } = value as { role?: unknown; type?: unknown }
  const inner =
    (typeof type === 'string' ? partSpeaker(type) : null) ??
    (typeof role === 'string' ? roleSpeaker(role) : around)
  return Object.entries(value).flatMap(([key, child]) =>
    speakersIn(child, text, partSpeaker(key) ?? inner),
  )
}

const first = (speakers: readonly (Speaker | null)[]): Speaker | null =>
  PRECEDENCE.find((speaker) => speakers.includes(speaker)) ?? null

/**
 * The role recorded beside one message of a list flattened into fields, as in
 * `llm.input_messages.2.message.content` or `gen_ai.prompt.2.content`.
 */
function flattenedSpeaker(attributes: Record<string, unknown>, attribute: string): Speaker | null {
  const [, message, field = ''] = /^(.+?\.\d+(?:\.message)?)\.([^.]+)/u.exec(attribute) ?? []
  const role = message === undefined ? undefined : attributes[`${message}.role`]
  return typeof role === 'string' ? (partSpeaker(field) ?? roleSpeaker(role)) : null
}

function speakerOf(span: TraceAnalystSpan, attribute: string, excerpt: string): Speaker {
  const kind = contractSpanKind(span)
  const input = INPUT_FIELD.test(attribute)
  const output = OUTPUT_FIELD.test(attribute)
  if (kind === 'TOOL' || kind === 'RETRIEVER') {
    if (attribute === 'status_message') return 'returned'
    return input ? 'did' : output ? 'returned' : 'unclear'
  }
  // A model's input holds the whole conversation, tool results included: only a role says who wrote what.
  const around = flattenedSpeaker(span.attributes, attribute)
  const value = parsed(span.attributes[attribute])
  const listed =
    first(speakersIn(value, excerpt, around)) ??
    // A quote copied from the stored text can carry its JSON escapes.
    first(speakersIn(value, unescaped(excerpt), around)) ??
    around
  if (listed !== null) return listed
  if (kind === 'LLM' || kind === 'EVALUATOR') return output && !input ? 'said' : 'unclear'
  if (kind === 'AGENT') return output ? 'said' : input ? 'given' : 'unclear'
  // An entry that is one message is named for its role, as in OpenTelemetry's `gen_ai.user.message`.
  const words = span.name.toLowerCase().split(/[^a-z]+/u)
  const role = words.find((word) => Object.hasOwn(ROLE_SPEAKER, word))
  return role !== undefined && words.includes('message') ? roleSpeaker(role) : 'unclear'
}

function parsed(value: unknown): unknown {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch {
    return value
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
    const whole = attributes.map((name) => span.attributes[name]).join('\n')
    return { uri, excerpt: whole, source: 'fact', member, at: null }
  }
  const speakers = attributes.map((attribute) => speakerOf(span, attribute, excerpt))
  const source = first(speakers) ?? 'unclear'
  // What went into an entry is there when it starts; what came out, when it ends.
  const wentIn = attributes.some(
    (attribute, index) => speakers[index] === source && INPUT_FIELD.test(attribute),
  )
  const [from, to] = [recordedInstant(span.start_time), recordedInstant(span.end_time)]
  // On a clock that ran backwards neither instant can be trusted.
  const at = from !== null && to !== null && to < from ? null : wentIn ? from : to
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
  const kind = contractSpanKind(span)
  if (kind !== 'TOOL' && kind !== 'RETRIEVER') return null
  const args = spanArguments(span)
  const input = !args.known
    ? '(arguments not recorded)'
    : typeof args.value === 'string'
      ? args.value
      : JSON.stringify(args.value)
  const text = `${span.tool_name ?? span.name} ${input}`
  return text.length <= CALL_CHARACTERS ? text : `${text.slice(0, CALL_CHARACTERS)}...`
}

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
/** Characters a result holds besides its one entry, with room to spare. */
const RESULT_OVERHEAD = 200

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

/** What a reader was shown: of the results its tools returned, the part that an engine keeps. */
export class Reading {
  /** Entries shown whole: every field, and none shortened. */
  readonly whole = new EntrySet()
  /** Entries whose words it was shown: whole, in a search hit or a quote, or the beginning of a long one. */
  readonly shown = new EntrySet()
  /** Entries that did not fit in one result. */
  private readonly long = new EntrySet()
  /** Entries that an entry it was shown names as its parent. */
  private readonly parents = new EntrySet()

  constructor(private readonly maxOutputChars: number) {}

  readonly add = (_tool: string, _input: unknown, result: unknown): void => {
    const read = result as {
      trace_id?: unknown
      span_id?: string
      text?: string
      spans?: readonly TraceAnalystSpan[]
      hits?: readonly { span_id: string }[]
      citations?: readonly { uri: string }[]
    } | null
    const traceId = read?.trace_id
    if (typeof traceId !== 'string' || traceId === FACTS_TRACE) return
    const text = JSON.stringify(result)
    const { kept } = cutToolResult(text, this.maxOutputChars)
    let end = 0
    // Where a part stands in the result. Parts come in order, so each is looked for after the last.
    const place = (part: unknown): { start: number; length: number; reached: boolean } => {
      const own = JSON.stringify(part)
      const start = text.indexOf(own, end)
      end = start + own.length
      return { start, length: own.length, reached: start >= 0 && end <= kept }
    }
    for (const hit of read!.hits ?? []) {
      if (place(hit).reached) this.shown.add(traceId, hit.span_id)
    }
    for (const citation of read!.citations ?? []) {
      const { spanId } = parseTraceSpanEvidenceUri(citation.uri)!
      if (place(citation).reached) this.shown.add(traceId, spanId)
    }
    if (read!.text && place(read!.text).start + 1 < kept) this.shown.add(traceId, read!.span_id!)
    for (const [index, span] of (read!.spans ?? []).entries()) {
      const { start, length, reached } = place(span)
      if (start >= kept) return
      // A long entry counts by its beginning when nothing stood before it.
      // One cut off behind others can still be opened alone.
      const [field] = Object.keys(span.attributes)
      const head = { ...span, attributes: field === undefined ? {} : { [field]: '' } }
      if (reached || (index === 0 && start + JSON.stringify(head).length < kept)) {
        this.shown.add(traceId, span.span_id)
        if (span.parent_span_id !== null) this.parents.add(traceId, span.parent_span_id)
      }
      const shortened = Object.values(span.attributes).some(
        (value) => typeof value === 'string' && CUT_ATTRIBUTE.test(value),
      )
      if (reached && !shortened) this.whole.add(traceId, span.span_id)
      else if (shortened || length > kept) this.long.add(traceId, span.span_id)
    }
  }

  /**
   * Entries that one it was shown names as its parent, and that no trace of the
   * store holds: the first entry of a started agent can name one in another trace.
   */
  async lostParents(
    store: TraceAnalysisStore,
    traces: readonly string[],
    signal?: AbortSignal,
  ): Promise<EntrySet> {
    let lost = this.parents.without(await this.parents.heldBy(store, signal))
    for (const other of traces) {
      if (lost.size === 0) break
      const there = new EntrySet()
      for (const [, id] of lost) there.add(other, id)
      const held = await there.heldBy(store, signal)
      const left = new EntrySet()
      for (const [traceId, id] of lost) if (!held.has(other, id)) left.add(traceId, id)
      lost = left
    }
    return lost
  }

  /** Why the `entries` of a store do not all count as read; null when each was shown whole. */
  async missing(
    store: TraceAnalysisStore,
    entries: number,
    signal?: AbortSignal,
  ): Promise<string | null> {
    const whole = await this.whole.heldBy(store, signal)
    if (whole.size >= entries) return null
    const opened = `the reader opened ${whole.size} of ${entries} entries whole`
    let longest = 0
    let tooLarge = 0
    for (const [traceId, spanId] of await this.long.without(whole).heldBy(store, signal)) {
      const { span, whole: fits } = await viewWholeSpan(store, { traceId, spanId }, { signal })
      if (!fits) tooLarge += 1
      const bytes = Buffer.byteLength(JSON.stringify(span), 'utf8')
      longest = Math.max(longest, bytes + traceId.length + RESULT_OVERHEAD)
    }
    if (tooLarge > 0) return `${opened}, and ${tooLarge} are too large to show whole at any limit`
    return longest <= this.maxOutputChars
      ? opened
      : `${opened}: the longest it met needs limits.maxOutputChars of ${longest}`
  }
}
