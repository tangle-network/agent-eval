/**
 * What a quote is worth, and what a reader was shown.
 *
 * Code labels every quote from the entry that holds it. The label says whose
 * words these are, never whether they are true: text a tool returned shows what
 * an agent saw, and a page about another job is still only a page.
 */

import type { EntryOwner } from '../organization/coverage'
import { EntrySet } from '../trace-analyst/entries'
import { spanEpochMillis } from '../trace-analyst/otlp-span'
import type { TraceAnalysisStore } from '../trace-analyst/store'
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
  /** The whole sentence that holds the words the reader quoted, or 300 characters on either side of them. */
  readonly excerpt: string
  /** `unclear` when the entry does not say whose words these are. */
  readonly source: EvidenceSource | 'unclear'
  /** Whose entry it stands in; null when it is no one member's. */
  readonly member: string | null
  /** For a team, why `member` is null: the entry is nobody's, or the record does not say whose. */
  readonly owner?: 'nobody' | 'unknown'
  /** When the words were recorded; null for a fact, or when the entry carries no time to rely on. */
  readonly at: string | null
  /** The agent wrote the words before this entry, which was given them with the conversation so far. */
  readonly earlier?: true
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

/** One text in a recorded structure, with who wrote it; null where nothing around it says. */
interface Passage {
  words: string
  speaker: Speaker | null
}

function passagesIn(value: unknown, around: Speaker | null): Passage[] {
  if (typeof value === 'string') return [{ words: value, speaker: around }]
  if (typeof value !== 'object' || value === null) return []
  const { role, type } = value as { role?: unknown; type?: unknown }
  const inner =
    (typeof type === 'string' ? partSpeaker(type) : null) ??
    (typeof role === 'string' ? roleSpeaker(role) : around)
  return Object.entries(value).flatMap(([key, child]) =>
    passagesIn(child, partSpeaker(key) ?? inner),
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

/** Where an attribute holds a quote. */
interface Place {
  attribute: string
  /** The quote as it stands there. */
  words: string
  /** The texts that hold it. None when the store shortened the attribute before it. */
  passages: readonly Passage[]
}

function placeOf(span: TraceAnalystSpan, attribute: string, excerpt: string): Place {
  const stored = attribute === 'status_message' ? span.status_message : span.attributes[attribute]
  const around = flattenedSpeaker(span.attributes, attribute)
  const all = passagesIn(parsed(stored), around)
  // A quote copied from the stored text can carry its JSON escapes.
  for (const words of [excerpt, unescaped(excerpt)]) {
    const passages = all.filter((passage) => passage.words.includes(words))
    if (passages.length > 0) return { attribute, words, passages }
  }
  // One that reaches across fields stands only in the text as it was stored.
  const across = typeof stored === 'string' && stored.includes(excerpt)
  const passages = across ? [{ words: stored, speaker: around }] : []
  return { attribute, words: excerpt, passages }
}

const isCall = (span: TraceAnalystSpan): boolean =>
  ['TOOL', 'RETRIEVER'].includes(contractSpanKind(span))

function speakerOf(span: TraceAnalystSpan, { attribute, passages }: Place): Speaker {
  const kind = contractSpanKind(span)
  const input = INPUT_FIELD.test(attribute)
  const output = OUTPUT_FIELD.test(attribute)
  if (isCall(span)) {
    if (attribute === 'status_message') return 'returned'
    return input ? 'did' : output ? 'returned' : 'unclear'
  }
  // A model's input holds the whole conversation, tool results included: only a role says who wrote what.
  const listed =
    first(passages.map(({ speaker }) => speaker)) ?? flattenedSpeaker(span.attributes, attribute)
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

/** Characters kept on either side of a quote whose sentence is longer. */
const SENTENCE_REACH = 300
const CLOSING = '["\'”’)\\]*_`]*'
/** A line ends a sentence only when the next one is empty or begins like one: prose is often wrapped. */
const NEW_LINE = '\\n(?=\\s*(?:\\n|[-*#>•|\\p{Lu}\\d"\'`{[]))'
/** After "e.g." the sentence goes on: a small letter follows. */
const NEXT_SENTENCE = '\\s*$|\\s+[^\\s\\p{Ll}]'
const SENTENCE_START = `[.!?]${CLOSING}\\s+(?![\\s\\p{Ll}])|${NEW_LINE}\\s*`
const SENTENCE_END = `[.!?]+${CLOSING}(?=${NEXT_SENTENCE})|${NEW_LINE}`
/** Where a value begins and ends in a structure that is stored as text and is no JSON. */
const FIELD_START = '[[{(:,]\\s*["\'`]'
const FIELD_END = '(?=["\'`]\\s*[,}\\])])'

/** Each sentence of a text that holds some words, whole: a quote may have left out the word that turns it round. */
function sentencesWith(text: string, words: string): string[] {
  const fields = /^\s*[[{(]/u.test(text)
  const starts = new RegExp(fields ? `${SENTENCE_START}|${FIELD_START}` : SENTENCE_START, 'gu')
  const ends = new RegExp(fields ? `${SENTENCE_END}|${FIELD_END}` : SENTENCE_END, 'u')
  const ended = new RegExp(`[.!?]${CLOSING}$`, 'u').test(words)
  const next = new RegExp(`^(?:${NEXT_SENTENCE})`, 'u')
  const sentences: string[] = []
  for (let at = text.indexOf(words); at >= 0; at = text.indexOf(words, at + words.length)) {
    const end = at + words.length
    let before = text.slice(Math.max(0, at - SENTENCE_REACH), at)
    let after = text.slice(end, end + SENTENCE_REACH)
    // The first character of the quote says whether a line before it ended a sentence.
    const start = [...`${before}${words[0]}`.matchAll(starts)].at(-1)
    if (start !== undefined) before = before.slice(start.index + start[0].length)
    else if (before.length < at) before = before.replace(/^\S*\s*/u, '')
    const stop = ended && next.test(after) ? { index: 0, 0: '' } : ends.exec(after)
    if (stop !== null) after = after.slice(0, stop.index + stop[0].length)
    else if (end + after.length < text.length) after = after.replace(/\s*\S*$/u, '')
    sentences.push(`${before}${words}${after}`.trim())
  }
  return sentences
}

/** A quote with its label, and the entry it stands in. */
export interface ReadQuote {
  citation: TraceCitation
  span: TraceAnalystSpan
  /** How many different sentences of the entry hold the words. More than one: which is meant is not known. */
  sentences: number
}

/** Label a located quote. `owner` is whose entry it stands in; undefined without a team. */
export function readQuote(
  { uri, excerpt, span, attributes }: LocatedQuote,
  owner: EntryOwner | undefined,
): ReadQuote {
  if (span.trace_id === FACTS_TRACE) {
    const member = span.span_id.startsWith('member:') ? span.span_id.slice('member:'.length) : null
    const whole = attributes.map((name) => span.attributes[name]).join('\n')
    const citation = { uri, excerpt: whole, source: 'fact', member, at: null } as const
    return { citation, span, sentences: 1 }
  }
  const places = attributes.map((attribute) => {
    const place = placeOf(span, attribute, excerpt)
    return { ...place, speaker: speakerOf(span, place) }
  })
  const source = first(places.map(({ speaker }) => speaker)) ?? 'unclear'
  const theirs = places.filter(({ speaker }) => speaker === source)
  const sentences = new Set(
    theirs.flatMap(({ words, passages }) => {
      const own = passages.filter(({ speaker }) => speaker === source)
      return (own.length > 0 ? own : passages).flatMap((one) => sentencesWith(one.words, words))
    }),
  )
  const [sentence] = sentences
  const attributesOfIt = theirs.map(({ attribute }) => attribute)
  const call = source === 'returned' ? callOf(span) : null
  const citation: TraceCitation = {
    uri,
    excerpt: sentences.size === 1 ? sentence! : excerpt,
    source,
    ...(typeof owner === 'object'
      ? owner
      : { member: null, ...(owner === undefined ? {} : { owner }) }),
    ...timeOf(span, source, attributesOfIt),
    ...(call === null ? {} : { action: call }),
  }
  return { citation, span, sentences: Math.max(1, sentences.size) }
}

/** When words were recorded that stand in some attributes of an entry. */
function timeOf(
  span: TraceAnalystSpan,
  source: Speaker,
  attributes: readonly string[],
): Pick<TraceCitation, 'at' | 'earlier'> {
  const wentIn = attributes.filter(
    (attribute) => INPUT_FIELD.test(attribute) && !OUTPUT_FIELD.test(attribute),
  ).length
  const [from, to] = [spanEpochMillis(span.start_time), spanEpochMillis(span.end_time)]
  const own = !isCall(span) && (source === 'said' || source === 'did')
  // A model call is given the conversation so far, with what the agent itself said and did in it.
  if (own && wentIn === attributes.length) return { at: null, earlier: true }
  // On a clock that runs backwards neither instant can be trusted.
  if (from !== null && to !== null && to < from) return { at: null }
  // What went into an entry is there when it starts; what came out, when it ends.
  const at = wentIn > 0 && !own ? from : to
  return { at: at === null ? null : new Date(at).toISOString() }
}

function callOf(span: TraceAnalystSpan): string | null {
  if (!isCall(span)) return null
  const args = spanArguments(span)
  const input = !args.known
    ? '(arguments not recorded)'
    : typeof args.value === 'string'
      ? args.value
      : JSON.stringify(args.value)
  const text = `${span.tool_name ?? span.name} ${input}`
  return text.length <= CALL_CHARACTERS ? text : `${text.slice(0, CALL_CHARACTERS)}...`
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
