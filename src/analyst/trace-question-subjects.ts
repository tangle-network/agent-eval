/** Whose recorded work each answer rests on: the whole run, some members, or one. */

import { type OrganizationRecord, organizationTree } from '../organization'
import { selectMembers } from '../organization/invariants'
import { isUnavailable } from '../supervisor-run/types'
import type { TraceAnalysisStore, TraceEntries } from '../trace-analyst/store'
import type { TraceAnalystSpan } from '../trace-analyst/types'
import { EntrySet, type EntryTotals, entryTotals } from './trace-question-evidence'
import type { TraceQuestionSpec } from './trace-question-spec'

/** A member whose work was not all there to read, and why. */
export interface UnreadMember {
  readonly member: string
  readonly reason: string
}

/** The entries behind an answer, in a store that holds nothing else. */
export interface Subject {
  entries: readonly TraceEntries[]
  store: TraceAnalysisStore
  totals: EntryTotals
  unread: readonly UnreadMember[]
}

/** One answer to give. */
export interface QuestionRow {
  spec: TraceQuestionSpec
  member: string | null
  /** Whom the question is about; null for everybody. */
  about: readonly string[] | null
  /** Whose entries to read; null for everybody's. */
  read: readonly string[] | null
  /** Why nobody can be asked. */
  blocked?: string
}

export interface RecordedRun {
  whole: Subject
  /** Epoch milliseconds that minutes are counted from. */
  start: number | null
  rowsFor(spec: TraceQuestionSpec): QuestionRow[]
  subjectOf(row: QuestionRow): Promise<Subject>
  /** Whose entry this is. */
  memberOf(span: TraceAnalystSpan): string | null
}

export async function openRun(
  store: TraceAnalysisStore,
  organization: OrganizationRecord | undefined,
  signal: AbortSignal | undefined,
): Promise<RecordedRun> {
  const members = organization?.members ?? []
  const tree = organization === undefined ? null : organizationTree(organization)
  const totals = await entryTotals(store, signal)
  const recorded = new Set(totals.traces)

  const ownerOfTrace = new Map<string, string>()
  const ownerOfEntry = new Map<string, string>()
  for (const { id, entries } of members) {
    for (const { trace_id, span_ids } of isUnavailable(entries) ? [] : entries) {
      if (span_ids === undefined) ownerOfTrace.set(trace_id, id)
      else for (const span of span_ids) ownerOfEntry.set(JSON.stringify([trace_id, span]), id)
    }
  }
  const unread: UnreadMember[] = []
  for (const { id, entries } of members) {
    const reason = isUnavailable(entries)
      ? entries.unavailable
      : await notHeld(entries, store, recorded, signal)
    if (reason !== null) unread.push({ member: id, reason })
  }
  const whole: Subject = {
    entries: totals.traces.map((trace_id) => ({ trace_id })),
    store,
    totals,
    unread,
  }
  // An entry with no stated owner could be the work of any member asked about.
  const stated = [
    ...members.flatMap(({ entries }) => (isUnavailable(entries) ? [] : entries)),
    ...(organization?.otherEntries ?? []),
  ]
  const ownerless =
    store.within === undefined
      ? 0
      : totals.entries - (await entryTotals(store.within(stated), signal)).entries
  const open = async (ids: readonly string[]): Promise<Subject> => {
    const entries = ids.flatMap((id) => {
      const own = tree!.byId.get(id)!.entries
      return isUnavailable(own) ? [] : own
    })
    const limited = store.within!(entries)
    return {
      entries,
      store: limited,
      totals: await entryTotals(limited, signal),
      unread: ids.flatMap((member): UnreadMember[] => {
        const known = unread.find((one) => one.member === member)
        if (known !== undefined) return [known]
        const reason = `the record names no owner for ${ownerless} of its entries`
        return ownerless === 0 ? [] : [{ member, reason }]
      }),
    }
  }
  const opened = new Map<string, Promise<Subject>>()
  const window = organization?.window
  return {
    whole,
    start: window === undefined || isUnavailable(window) ? totals.first : window.from,
    memberOf: (span) =>
      ownerOfEntry.get(JSON.stringify([span.trace_id, span.span_id])) ??
      ownerOfTrace.get(span.trace_id) ??
      null,
    rowsFor: (spec) => {
      const everybody: QuestionRow = { spec, member: null, about: null, read: null }
      if (organization === undefined || tree === null) {
        // Without a team the store is one agent, so asking each member asks that one.
        return spec.members === undefined
          ? [everybody]
          : [{ ...everybody, blocked: 'no team was given to select members from' }]
      }
      if (spec.per === undefined && spec.members === undefined) return [everybody]
      const selected = selectMembers(organization, tree, spec.members ?? {})
      if (isUnavailable(selected)) return [{ ...everybody, blocked: selected.unavailable }]
      if (selected.length === 0) return [{ ...everybody, blocked: 'the team has no such member' }]
      const ids = selected.map((member) => member.id)
      const row = (member: string | null, about: readonly string[]): QuestionRow => ({
        spec,
        member,
        about,
        read: spec.reads === 'everybody' ? null : about,
      })
      return spec.per === undefined ? [row(null, ids)] : ids.map((id) => row(id, [id]))
    },
    subjectOf: async ({ read }) => {
      if (read === null) return whole
      const key = JSON.stringify(read)
      const subject = opened.get(key) ?? open(read)
      opened.set(key, subject)
      return subject
    },
  }
}

/** Which of a member's entries the store does not hold; null when it holds them all. */
async function notHeld(
  entries: readonly TraceEntries[],
  store: TraceAnalysisStore,
  traces: ReadonlySet<string>,
  signal: AbortSignal | undefined,
): Promise<string | null> {
  const named = new EntrySet()
  for (const { trace_id, span_ids } of entries) {
    for (const id of span_ids ?? []) named.add(trace_id, id)
  }
  const missing = [
    ...entries
      .filter(({ trace_id, span_ids }) => span_ids === undefined && !traces.has(trace_id))
      .map(({ trace_id }) => `trace ${trace_id}`),
    ...[...named.without(await named.heldBy(store, signal))].map(
      ([traceId, id]) => `entry ${id} of trace ${traceId}`,
    ),
  ]
  if (!entries.some(({ trace_id }) => traces.has(trace_id))) {
    return 'the store holds none of its entries'
  }
  const [first, ...more] = missing
  if (first === undefined) return null
  return `the store does not hold ${first}${more.length === 0 ? '' : ` and ${more.length} more`}`
}
