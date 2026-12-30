/**
 * tool calls — the calls that some entries of a run record, each counted once.
 *
 * A call is an entry of its own (`TOOL`). The number of those entries can be wrong
 * in two ways, and both are settled here for the record of a team (`./record`) and
 * its ledger (`./ledger`): two entries can hold one call, as the agent and the
 * server of the tool recorded it; and a model can have asked for a call that no
 * entry shows. Each request is matched with one entry, by the id of the call where
 * both have one and else by the tool, and what is left over leaves the number open.
 */

import { canonicalString } from '../ledger-core/canonical'
import { recordedInstant } from '../trace-analyst/entries'
import type { TraceAnalystSpan } from '../trace-analyst/types'
import {
  contractSpanKind,
  contractSpanToolName,
  isSpanError,
  spanArguments,
  spanRefusedCalls,
  spanToolRequests,
  type ToolRequest,
} from '../trace-contracts/spans'

/** The entry of a call, and whether the call failed: null when the record does not settle it. */
export type RecordedCall = TraceAnalystSpan & { readonly failed: boolean | null }

export interface RecordedToolCalls {
  /** One entry for each call. */
  readonly calls: readonly RecordedCall[]
  /**
   * Why there may be more calls than these; null when nothing says so. `matters` limits it to some
   * tools, by name, with null for one that is not known, and `within` to what some entries hold.
   */
  more(
    matters?: (tool: string | null) => boolean,
    within?: ReadonlySet<TraceAnalystSpan>,
  ): string | null
}

/** Something that leaves the number of calls open. */
interface Doubt {
  span: TraceAnalystSpan
  tool: string | null
  about: 'request' | 'cut' | 'nested'
}
type Request = ToolRequest & { span: TraceAnalystSpan }

export const toolNameOf = (call: TraceAnalystSpan): string =>
  contractSpanToolName(call) ?? call.name

/** Counts the calls among entries of one owner. `run` is every entry of the run, whoever made it. */
export function toolCallCounter(
  run: readonly TraceAnalystSpan[],
): (own: readonly TraceAnalystSpan[]) => RecordedToolCalls {
  const byKey = new Map(run.map((span) => [keyOf(span.trace_id, span.span_id), span]))
  const holderOf = ({ trace_id, parent_span_id: id }: TraceAnalystSpan) =>
    id === null ? undefined : byKey.get(keyOf(trace_id, id))
  const around = aroundModelCalls(run, holderOf)
  // A model call around another one, as a client and its gateway record it, may repeat that one's words.
  const isSource = (span: TraceAnalystSpan) => isModelCall(span) && !around.has(span)
  const requestsOf = (span: TraceAnalystSpan): ReturnType<typeof spanToolRequests> =>
    isCall(span) || (around.has(span) && !isModelCall(span))
      ? { requests: [], cut: false }
      : spanToolRequests(span)
  // The ids that model calls and tool entries hold. Any other entry that has one only repeats it.
  const recorded = new Set(
    run.flatMap((span) =>
      isCall(span)
        ? (callId(span) ?? [])
        : isSource(span)
          ? requestsOf(span).requests.flatMap(({ id }) => id ?? [])
          : [],
    ),
  )
  return (own) => {
    const doubts: Doubt[] = []
    const entries = [...own].sort(byStart)
    const asked: Request[] = []
    const repeated = new Set<string>()
    for (const span of entries) {
      const { requests, cut } = requestsOf(span)
      if (cut && isAgents(span)) doubts.push({ span, tool: null, about: 'cut' })
      for (const request of requests) {
        const { id } = request
        if (id !== null && !isSource(span)) {
          if (recorded.has(id) || repeated.has(id)) continue
          repeated.add(id)
        }
        asked.push({ ...request, span })
      }
    }
    const made = entries.filter(isCall)
    const inside = new Set<TraceAnalystSpan>()
    const attempts = new Map<TraceAnalystSpan, TraceAnalystSpan[]>()
    for (const call of made) {
      const outer = outerCall(call, holderOf)
      if (outer === null || !mayBeOne(call, outer)) continue
      inside.add(call)
      attempts.set(outer, [...(attempts.get(outer) ?? []), call])
      if (!spanArguments(call).known || !spanArguments(outer).known) {
        doubts.push({ span: call, tool: toolNameOf(call), about: 'nested' })
      }
    }
    const calls = eachOnce(
      made.filter((call) => !inside.has(call)),
      (call) => hasFailed(call, attempts),
    )
    for (const { span, tool } of unanswered(asked, calls, entries)) {
      doubts.push({ span, tool, about: 'request' })
    }
    return {
      calls,
      more: (matters = () => true, within) =>
        reasonFor(
          doubts.filter(
            ({ span, tool }) => (within === undefined || within.has(span)) && matters(tool),
          ),
        ),
    }
  }
}

function reasonFor(doubts: readonly Doubt[]): string | null {
  const [doubt] = doubts
  if (doubt === undefined) return null
  if (doubt.about === 'cut') {
    return 'what a model put out is cut off, so it may have asked for more tools'
  }
  const names = doubts.flatMap(({ about, tool }) => (about === doubt.about ? (tool ?? []) : []))
  const [first = 'a tool', ...others] = [...new Set(names)].sort()
  const tools = others.length === 0 ? first : `${first} and ${others.length} more tools`
  return doubt.about === 'request'
    ? `a model asked for ${tools}, and no tool entry shows whether it was called`
    : `an entry of ${tools} stands inside another one, and without arguments nothing shows whether they are one call`
}

/** The requests that no entry answers and that nothing shows to have been refused. */
function unanswered(
  asked: readonly Request[],
  calls: readonly TraceAnalystSpan[],
  entries: readonly TraceAnalystSpan[],
): Request[] {
  type Call = { id: string | null; name: string }
  const unused = new Set<Call>(calls.map((call) => ({ id: callId(call), name: toolNameOf(call) })))
  const take = (requests: readonly Request[], fits: (request: Request, call: Call) => boolean) =>
    requests.filter((request) => {
      for (const call of unused) if (fits(request, call)) return !unused.delete(call)
      return true
    })
  const sameId = (request: Request, { id }: Call) => id !== null && request.id === id
  const withoutIds = (request: Request, { id }: Call) => id === null || request.id === null
  const isFor = ({ tool }: Request, { name }: Call) => tool !== null && isSameTool(tool, name)

  // An exporter that numbers the calls of each turn anew gives several calls one id.
  let left = take(asked, (request, call) => sameId(request, call) && isFor(request, call))
  left = take(left, sameId)
  const byTool = left
  left = take(left, (request, call) => withoutIds(request, call) && request.tool === call.name)
  left = take(left, (request, call) => withoutIds(request, call) && isFor(request, call))
  left = take(left, (request, call) => withoutIds(request, call) && request.tool === null)
  if (left.length === 0) return []
  const refused = new Set(entries.flatMap(spanRefusedCalls))
  left = left.filter(({ id }) => id === null || !refused.delete(id))
  // Without ids nothing says which of several requests for a tool has the entry.
  return byTool.filter((one) => left.includes(one) || left.some(({ tool }) => tool === one.tool))
}

/** The entries around a model call. What they put out repeats what it put out. */
function aroundModelCalls(
  run: readonly TraceAnalystSpan[],
  holderOf: (span: TraceAnalystSpan) => TraceAnalystSpan | undefined,
): ReadonlySet<TraceAnalystSpan> {
  const around = new Set<TraceAnalystSpan>()
  for (const call of run.filter(isModelCall)) {
    // A model call around a tool put out its own words, whatever the agent in that tool said.
    let inTool = false
    for (let one = holderOf(call); one !== undefined && !around.has(one); one = holderOf(one)) {
      inTool ||= isCall(one)
      if (inTool && isModelCall(one)) break
      around.add(one)
    }
  }
  return around
}

/** The call whose entry holds this one, with no agent and no model call between them. */
function outerCall(
  call: TraceAnalystSpan,
  holderOf: (span: TraceAnalystSpan) => TraceAnalystSpan | undefined,
): TraceAnalystSpan | null {
  const seen = new Set([call])
  for (let one = holderOf(call); one !== undefined && !seen.has(one); one = holderOf(one)) {
    if (isCall(one)) return one
    if (isAgents(one)) return null
    seen.add(one)
  }
  return null
}

const keyOf = (traceId: string, spanId: string): string => JSON.stringify([traceId, spanId])
const isCall = (span: TraceAnalystSpan): boolean => contractSpanKind(span) === 'TOOL'
const isModelCall = (span: TraceAnalystSpan): boolean => contractSpanKind(span) === 'LLM'
/** Whether an entry holds what an agent or a model put out, and not what some step returned. */
const isAgents = (span: TraceAnalystSpan): boolean =>
  ['LLM', 'AGENT', 'EVALUATOR'].includes(contractSpanKind(span))

/** The parts of a tool's name, as in `mcp__files__read_file`. */
const partsOf = (name: string): string[] =>
  name
    .trim()
    .toLowerCase()
    .split(/__|[.:/\s]/u)
    .map((part) => part.replace(/[_-]/gu, ''))

/** Whether two names are one tool's: equal, or one leaves out the server or the operation before it. */
function isSameTool(a: string, b: string): boolean {
  if (a === b) return true
  const [short, long] = [partsOf(a), partsOf(b)].sort((one, other) => one.length - other.length)
  return short!.every((part, index) => part === long![long!.length - short!.length + index])
}

/** Attributes that hold the id a model gave the call. */
const CALL_ID_KEYS = [
  'gen_ai.tool.call.id',
  'tool_call.id',
  'tool.call.id',
  'tool.call_id',
  'tool_call_id',
  'ai.toolCall.id',
] as const

/**
 * Whether a call failed, as its entry and the entries inside it say. Those are attempts at it, and
 * the last one decides. Null when they differ and their times do not show which was the last and
 * that it ended.
 */
function hasFailed(
  call: TraceAnalystSpan,
  attempts: ReadonlyMap<TraceAnalystSpan, readonly TraceAnalystSpan[]>,
): boolean | null {
  if (isSpanError(call)) return true
  const inner = (attempts.get(call) ?? []).map((attempt) => ({
    failed: hasFailed(attempt, attempts),
    from: recordedInstant(attempt.start_time),
    to: recordedInstant(attempt.end_time),
  }))
  const [first] = inner
  if (first === undefined) return false
  if (inner.every(({ failed }) => failed === first.failed)) return first.failed
  type Attempt = (typeof inner)[number]
  const isBefore = (one: Attempt, other: Attempt) =>
    one.to !== null && other.from !== null && one.to <= other.from
  const last = inner.filter((one) => inner.every((other) => other === one || isBefore(other, one)))
  return last.length === 1 && last[0]!.to !== null ? last[0]!.failed : null
}

function eachOnce(
  entries: readonly TraceAnalystSpan[],
  failureOf: (call: TraceAnalystSpan) => boolean | null,
): RecordedCall[] {
  const calls: TraceAnalystSpan[][] = []
  const byId = new Map<string, TraceAnalystSpan[][]>()
  for (const entry of entries) {
    const id = callId(entry)
    const alike = id === null ? [] : (byId.get(id) ?? [])
    const same = alike.find((call) => call.every((other) => isSameCall(entry, other)))
    if (same !== undefined) same.push(entry)
    else {
      const call = [entry]
      calls.push(call)
      if (id !== null) byId.set(id, [...alike, call])
    }
  }
  return calls.map((copies) => {
    const known = copies.find((copy) => spanArguments(copy).known) ?? copies[0]!
    const said = copies.map(failureOf)
    // A failure that one side saw is a failure.
    return { ...known, failed: said.includes(true) || (said.includes(null) ? null : false) }
  })
}

/**
 * Whether two entries with the id of one call are that call: nothing in them differs, and they ran at the
 * same time. The id alone is no proof, since an exporter that numbers the calls of each turn anew gives
 * several calls one id, and those run one after the other. Without proof they are two.
 */
function isSameCall(a: TraceAnalystSpan, b: TraceAnalystSpan): boolean {
  const [from, to] = [recordedInstant(a.start_time), recordedInstant(a.end_time)]
  const [start, end] = [recordedInstant(b.start_time), recordedInstant(b.end_time)]
  if (from === null || to === null || start === null || end === null) return false
  return from <= end && start <= to && mayBeOne(a, b)
}

/** Whether nothing in two entries shows that they are two calls. */
function mayBeOne(a: TraceAnalystSpan, b: TraceAnalystSpan): boolean {
  const [id, other] = [callId(a), callId(b)]
  if (id !== null && other !== null && id !== other) return false
  if (!isSameTool(toolNameOf(a), toolNameOf(b))) return false
  const [one, two] = [spanArguments(a), spanArguments(b)]
  return !one.known || !two.known || canonicalString(one.value) === canonicalString(two.value)
}

function callId({ attributes }: TraceAnalystSpan): string | null {
  for (const key of CALL_ID_KEYS) {
    const id = attributes[key]
    if (typeof id === 'string' && id !== '') return id
  }
  return null
}

/** By start, then by id, so that the order in which entries arrive changes nothing. */
function byStart(a: TraceAnalystSpan, b: TraceAnalystSpan): number {
  const [one, other] = [recordedInstant(a.start_time) ?? 0, recordedInstant(b.start_time) ?? 0]
  if (one !== other) return one - other
  const [left, right] = [a, b].map((span) => keyOf(span.trace_id, span.span_id))
  return left! < right! ? -1 : left! > right! ? 1 : 0
}
