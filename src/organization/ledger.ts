/**
 * team ledger — what each agent of a recorded team did, turn by turn, counted by
 * code from its trace entries.
 *
 * No model touches it, and the same record gives the same ledger, byte for byte,
 * in whatever order its entries arrive. A value the record cannot show is
 * `unavailable` with the reason, never 0: an entry that is missing or has no
 * owner, a clock that runs backwards, or a tool nobody described.
 *
 * What a tool does is the caller's to say (`tools`): a name such as `apply` does
 * not tell this package whether a file was written.
 */

import { posix } from 'node:path'
import { CaptureIntegrityError } from '../errors'
import { isUnavailable, type Measured, unavailable } from '../supervisor-run/types'
import { summarizeExecutionMeasurements } from '../trace/execution-measurements'
import { EntrySet } from '../trace-analyst/entries'
import { spanEpochMillis } from '../trace-analyst/otlp-span'
import type { TraceAnalysisStore } from '../trace-analyst/store'
import { otlpTextToTraceAnalysisStore } from '../trace-analyst/store-otlp'
import type { TraceAnalystSpan } from '../trace-analyst/types'
import {
  contractSpanKind,
  contractSpanToolName,
  isSpanError,
  spanArguments,
} from '../trace-contracts/spans'
import { holdRecord } from './coverage'
import type { OrganizationRecord } from './record'

/** What a call of one tool does, as far as the ledger counts it. `{}`: none of these. */
export interface ToolEffect {
  /** It writes a file; the name of the argument that says which. */
  writes?: string
  /** It hands in a result. */
  handsIn?: true
  /** It sends a message; the name of the argument that says to whom: a member's id or label, or a list. */
  tells?: string
  /** What else a call can do without its arguments saying so, as a shell command can write a file. */
  may?: readonly EffectName[]
}
export type EffectName = 'writes' | 'handsIn' | 'tells'

export interface TeamLedgerInput {
  organization: OrganizationRecord
  /** Every recorded entry of the run, in any order. */
  spans: readonly TraceAnalystSpan[]
  /** Each tool by name. A call of one that is not here may have done anything. */
  tools?: Readonly<Record<string, ToolEffect>>
}

export interface LedgerMeasures {
  /** Epoch milliseconds. */
  startedAt: Measured<number>
  /** The end of the last entry, in epoch milliseconds. */
  lastEventAt: Measured<number>
  toolCalls: Measured<number>
  /** Different files, written by calls that did not fail. */
  filesWritten: Measured<number>
  /** Calls that did not fail, as for `messagesSent`. */
  handIns: Measured<number>
  messagesSent: Measured<number>
  /** Messages that named this member. */
  messagesReceived: Measured<number>
  /** Milliseconds in which no entry of the member was going on. One that only holds others does not count as going on. */
  idleMs: Measured<number>
  longestIdleMs: Measured<number>
}

/** A model call, and what the member did until its next one. */
export interface LedgerTurn extends LedgerMeasures {
  /** The entry of the model call. */
  entry: { trace_id: string; span_id: string }
}

export interface LedgerMember extends LedgerMeasures {
  id: string
  label: string | null
  turns: Measured<readonly LedgerTurn[]>
}

export interface TeamLedger {
  runRecordId: string
  /** One row for each member of the record, by id. */
  members: readonly LedgerMember[]
  /** Why a row may not be one whole agent; null when the record settles it. */
  caveat: string | null
}

/** One recorded entry, with its times read. */
interface Entry {
  span: TraceAnalystSpan
  key: string
  /** Whether it is a model call that starts a turn. */
  turn: boolean
  from: number | null
  to: number | null
}

interface Message {
  from: string | null
  /** Null for a recipient the record does not know. */
  to: readonly (string | null)[]
  sentAt: number | null
  at: number | null
}

/** From an instant to before another; null for the end of the record. */
type Period = readonly [from: number, until: number | null]

/** The time a member's entries cover, or why it cannot be told. */
type Clock =
  | { from: number; to: number; busy: ReadonlyArray<[number, number]> }
  | { broken: string }

const EFFECT_WORDS: Readonly<Record<EffectName, string>> = {
  writes: 'have written a file',
  handsIn: 'have handed in a result',
  tells: 'have sent a message',
}
const WRAPPER_KINDS: ReadonlySet<string> = new Set(['AGENT', 'CHAIN', 'UNKNOWN'])

export async function teamLedger({
  organization,
  spans,
  tools = {},
}: TeamLedgerInput): Promise<TeamLedger> {
  const every = new EntrySet()
  for (const { trace_id, span_id } of spans) every.add(trace_id, span_id)
  if (every.size !== spans.length) {
    throw new CaptureIntegrityError(
      `teamLedger: ${spans.length} entries have ${every.size} different ids; counting one twice would be wrong`,
    )
  }
  const { coverage, ownersOf } = await holdRecord(namesAndTimes(spans), organization)
  const ownerOf = await ownersOf(every)
  const parents = new Set(spans.map((span) => keyOf(span.trace_id, span.parent_span_id ?? '')))

  const own = new Map<string, TraceAnalystSpan[]>(organization.members.map(({ id }) => [id, []]))
  for (const span of spans) {
    const owner = ownerOf(span.trace_id, span.span_id)
    if (typeof owner === 'object') own.get(owner.member)!.push(span)
  }
  const book = new ToolBook(tools, organization, spans.filter(isCall), (span) => {
    const owner = ownerOf(span.trace_id, span.span_id)
    return typeof owner === 'object' ? owner.member : null
  })

  const members = organization.members.map(({ id, label }): LedgerMember => {
    const entries = entriesOf(own.get(id)!)
    const clock = clockOf(entries, parents)
    const its = { about: [id], read: [id] }
    const why = coverage.whyNot(its)
    const certain = <T extends LedgerMeasures>(measures: T): T =>
      Object.fromEntries(
        Object.entries(measures).map(([name, value]) => [
          name,
          // Anybody's entry could hold a message to this member.
          coverage.certain(value, name === 'messagesReceived' ? { about: null, read: null } : its),
        ]),
      ) as T
    const turns = turnsOf(id, entries, clock, book)
    return {
      id,
      label,
      ...certain({ ...timesOf(clock), ...book.countsOf(id, entries) }),
      turns:
        isUnavailable(turns) || why === null
          ? turns
          : unavailable(`the record shows ${turns.length}, but ${why}`),
    }
  })
  return {
    runRecordId: organization.runRecordId,
    members: members.sort((a, b) => compare(a.id, b.id)),
    caveat: organization.caveats.members,
  }
}

const compare = (a: string | number, b: string | number): number => (a < b ? -1 : a > b ? 1 : 0)
const keyOf = (traceId: string, spanId: string): string => JSON.stringify([traceId, spanId])
const isCall = (span: TraceAnalystSpan): boolean => contractSpanKind(span) === 'TOOL'
const entryName = ({ span }: Entry): string => `entry ${span.span_id} of trace ${span.trace_id}`

/** A store that says which entries there are and when: whose they are depends on no more. */
const namesAndTimes = (spans: readonly TraceAnalystSpan[]): TraceAnalysisStore =>
  otlpTextToTraceAnalysisStore(
    spans
      .map(({ trace_id, span_id, start_time, end_time }) =>
        JSON.stringify({ trace_id, span_id, start_time, end_time }),
      )
      .join('\n'),
  )

/** The entries of one member in the order they started. Where two started at once, the model call comes first. */
function entriesOf(spans: readonly TraceAnalystSpan[]): Entry[] {
  const calls = new Set(
    // A wrapper that repeats the model call inside it is not a second call.
    summarizeExecutionMeasurements(
      spans.map((span) => ({
        id: keyOf(span.trace_id, span.span_id),
        ...(span.parent_span_id === null
          ? {}
          : { parentId: keyOf(span.trace_id, span.parent_span_id) }),
        attributes: span.attributes,
        kind: contractSpanKind(span),
      })),
    ).callSpanIds,
  )
  return spans
    .map((span): Entry => {
      const key = keyOf(span.trace_id, span.span_id)
      return {
        span,
        key,
        turn: calls.has(key) && contractSpanKind(span) === 'LLM',
        from: spanEpochMillis(span.start_time),
        to: spanEpochMillis(span.end_time),
      }
    })
    .sort(
      (a, b) =>
        compare(a.from ?? -1, b.from ?? -1) ||
        compare(Number(b.turn), Number(a.turn)) ||
        compare(a.to ?? -1, b.to ?? -1) ||
        compare(a.key, b.key),
    )
}

/** Read the clock of one member. `parents` are the keys of every entry that holds another. */
function clockOf(entries: readonly Entry[], parents: ReadonlySet<string>): Clock {
  if (entries.length === 0) return { broken: 'the record holds no entry of it' }
  const untimed = entries.filter(({ from, to }) => from === null || to === null).length
  if (untimed > 0) {
    return { broken: `${untimed} of its ${entries.length} entries carry no readable time` }
  }
  const byKey = new Map(entries.map((entry) => [entry.key, entry]))
  for (const entry of entries) {
    const { span } = entry
    if (entry.to! < entry.from!) {
      return { broken: `the clock runs backwards in ${entryName(entry)}` }
    }
    const holder =
      span.parent_span_id === null
        ? undefined
        : byKey.get(keyOf(span.trace_id, span.parent_span_id))
    if (holder !== undefined && entry.from! < holder.from!) {
      return {
        broken: `the clock runs backwards: ${entryName(entry)} starts before the entry that holds it`,
      }
    }
  }
  return {
    from: entries[0]!.from!,
    to: entries.reduce((last, { to }) => Math.max(last, to!), entries[0]!.to!),
    busy: entries
      .filter(({ span, key }) => !(parents.has(key) && WRAPPER_KINDS.has(contractSpanKind(span))))
      .map(({ from, to }): [number, number] => [from!, to!]),
  }
}

type Times = Pick<LedgerMeasures, 'startedAt' | 'lastEventAt' | 'idleMs' | 'longestIdleMs'>

function timesOf(clock: Clock): Times {
  if ('broken' in clock) {
    const none = unavailable(clock.broken)
    return { startedAt: none, lastEventAt: none, idleMs: none, longestIdleMs: none }
  }
  return {
    startedAt: clock.from,
    lastEventAt: clock.to,
    ...idleBetween(clock.from, clock.to, clock.busy),
  }
}

/** The time between two instants that no entry covers. `busy` is in order of start. */
function idleBetween(
  from: number,
  to: number,
  busy: ReadonlyArray<[number, number]>,
): { idleMs: number; longestIdleMs: number } {
  let idleMs = 0
  let longestIdleMs = 0
  let covered = from
  for (const [start, end] of [...busy, [to, to]] as const) {
    const gap = Math.min(start, to) - covered
    if (gap > 0) {
      idleMs += gap
      longestIdleMs = Math.max(longestIdleMs, gap)
    }
    covered = Math.max(covered, end)
  }
  return { idleMs, longestIdleMs }
}

/** A member's model calls, each with what it did until the next. */
function turnsOf(
  id: string,
  entries: readonly Entry[],
  clock: Clock,
  book: ToolBook,
): Measured<LedgerTurn[]> {
  if ('broken' in clock) return unavailable(clock.broken)
  const starts = entries.flatMap(({ turn }, index) => (turn ? [index] : []))
  if (starts.length === 0) return unavailable('the record holds no model call of it')
  return starts.map((start, index) => {
    const next = starts[index + 1]
    const during = entries.slice(start, next)
    const { span, from } = during[0]!
    const until = next === undefined ? null : entries[next]!.from!
    return {
      entry: { trace_id: span.trace_id, span_id: span.span_id },
      startedAt: from!,
      lastEventAt: during.reduce((last, { to }) => Math.max(last, to!), from!),
      ...book.countsOf(id, during, [from!, until]),
      ...idleBetween(from!, until ?? clock.to, clock.busy),
    }
  })
}

type Counts = Pick<
  LedgerMeasures,
  'toolCalls' | 'filesWritten' | 'handIns' | 'messagesSent' | 'messagesReceived'
>

/** What the tool calls of the run did, as far as the caller described the tools. */
class ToolBook {
  /** Whether the record holds the messages themselves, as a journal does, and no tool has to be read for them. */
  private readonly recorded: boolean
  private readonly messages: readonly Message[]
  /** Why there may be more messages than these, or to others. */
  private readonly unheard: string | null

  constructor(
    private readonly tools: Readonly<Record<string, ToolEffect>>,
    private readonly organization: OrganizationRecord,
    calls: readonly TraceAnalystSpan[],
    senderOf: (span: TraceAnalystSpan) => string | null,
  ) {
    const { messages } = organization
    const described = Object.values(tools).some(({ tells }) => tells !== undefined)
    this.recorded = !described && !isUnavailable(messages)
    if (!described && !isUnavailable(messages)) {
      const unsigned = messages.filter(({ from }) => isUnavailable(from)).length
      this.messages = messages.map(({ from, to, at }) => ({
        from: isUnavailable(from) ? null : from,
        to: [to],
        sentAt: at,
        at,
      }))
      this.unheard = unsigned === 0 ? null : `${unsigned} messages name no sender the team has`
      return
    }
    const sent = calls.filter((call) => this.did(call, 'tells'))
    this.messages = sent.map((call) => ({
      from: senderOf(call),
      to: this.recipientsOf(call),
      sentAt: spanEpochMillis(call.start_time),
      at: spanEpochMillis(call.end_time),
    }))
    const lost = this.messages.filter(({ to }) => to.includes(null)).length
    this.unheard =
      this.doubtOf(calls, 'tells') ??
      (lost === 0 ? null : `${lost} messages do not name one member they went to`)
  }

  /** Counts over some entries of a member. With `during`, its messages are those of that time. */
  countsOf(id: string, entries: readonly Entry[], during?: Period): Counts {
    const calls = entries.map(({ span }) => span).filter(isCall)
    const writes = calls.filter((call) => this.did(call, 'writes'))
    const files = writes.flatMap((call) => {
      const file = argumentOf(call, this.effectOf(call)!.writes!)
      return typeof file === 'string' && file.trim() !== '' ? [posix.normalize(file)] : []
    })
    const unnamed = writes.length - files.length
    const sent = this.messages.filter(({ from }) => from === id).map(({ sentAt }) => sentAt)
    const received = this.messages.filter(({ to }) => to.includes(id)).map(({ at }) => at)
    // Whom a message went to does not change how many this member sent.
    const unsent = this.recorded ? this.unheard : this.doubtOf(calls, 'tells')
    return {
      toolCalls: calls.length,
      filesWritten: atLeast(
        new Set(files).size,
        this.doubtOf(calls, 'writes') ??
          (unnamed === 0 ? null : `${unnamed} of ${writes.length} calls do not say which file`),
      ),
      handIns: atLeast(
        calls.filter((call) => this.did(call, 'handsIn')).length,
        this.doubtOf(calls, 'handsIn'),
      ),
      messagesSent: countIn(sent, during, unsent),
      messagesReceived: countIn(received, during, this.unheard),
    }
  }

  private effectOf(call: TraceAnalystSpan): ToolEffect | undefined {
    const name = contractSpanToolName(call) ?? call.name
    return Object.hasOwn(this.tools, name) ? this.tools[name] : undefined
  }

  /** Whether a call did this, as its tool is described. One that failed did not. */
  private did(call: TraceAnalystSpan, effect: EffectName): boolean {
    return this.effectOf(call)?.[effect] !== undefined && !isSpanError(call)
  }

  /** Why some calls may have done more of this than the record says; null when none can. */
  private doubtOf(calls: readonly TraceAnalystSpan[], effect: EffectName): string | null {
    const names = calls.flatMap((call) => {
      const known = this.effectOf(call)
      return known === undefined || known.may?.includes(effect)
        ? [contractSpanToolName(call) ?? call.name]
        : []
    })
    const [first] = names.sort(compare)
    if (first === undefined) return null
    const others = new Set(names).size - 1
    const of = others === 0 ? first : `${first} and ${others} more tools`
    return `${names.length} calls of ${of} could ${EFFECT_WORDS[effect]} without the record saying so`
  }

  private recipientsOf(call: TraceAnalystSpan): Array<string | null> {
    const value = argumentOf(call, this.effectOf(call)!.tells!)
    const { members } = this.organization
    const named = Array.isArray(value) ? value : [value]
    return named.length === 0
      ? [null]
      : named.map((name) => {
          if (members.some(({ id }) => id === name)) return name as string
          const alike = members.filter(({ label }) => label !== null && label === name)
          return alike.length === 1 ? alike[0]!.id : null
        })
  }
}

/** One argument of a call; undefined when it was not recorded. */
function argumentOf(call: TraceAnalystSpan, name: string): unknown {
  const args = spanArguments(call)
  if (!args.known || typeof args.value !== 'object' || args.value === null) return undefined
  return Object.hasOwn(args.value, name)
    ? (args.value as Record<string, unknown>)[name]
    : undefined
}

const atLeast = (count: number, doubt: string | null): Measured<number> =>
  doubt === null ? count : unavailable(`at least ${count}: ${doubt}`)

/** How many of some instants fall in a span of time, or in all of it. */
function countIn(
  instants: readonly (number | null)[],
  during: Period | undefined,
  doubt: string | null,
): Measured<number> {
  if (during === undefined) return atLeast(instants.length, doubt)
  const [from, until] = during
  const dated = instants.filter((at): at is number => at !== null)
  const undated = instants.length - dated.length
  return atLeast(
    dated.filter((at) => at >= from && (until === null || at < until)).length,
    doubt ?? (undated === 0 ? null : `${undated} messages carry no readable time`),
  )
}
