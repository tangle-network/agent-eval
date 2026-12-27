/** Whose recorded work each answer rests on: the whole run, some members, or one. */

import { type OrganizationMember, type OrganizationRecord, organizationTree } from '../organization'
import {
  lacksTeammate,
  type MissingEntry,
  missingFrom,
  RecordCoverage,
} from '../organization/coverage'
import { selectMembers } from '../organization/invariants'
import { isUnavailable } from '../supervisor-run/types'
import type { TraceAnalysisStore, TraceEntries } from '../trace-analyst/store'
import type { TraceAnalystSpan } from '../trace-analyst/types'
import { EntrySet, type EntryTotals, entryTotals, type Reading } from './trace-question-evidence'
import type { TraceQuestionSpec } from './trace-question-spec'

/** The entries behind an answer, in a store that holds nothing else. */
export interface Subject {
  entries: readonly TraceEntries[]
  store: TraceAnalysisStore
  totals: EntryTotals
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

const START_UNSURE =
  'Minutes count from the first known time; the true start may be earlier, since an entry does not say when it started.'

/** Entries to look into, each of them; a later one holds those before it. */
export type Places = ReadonlyArray<readonly TraceEntries[]>

export interface RecordedRun {
  whole: Subject
  /** Epoch milliseconds that minutes are counted from: the first known time. */
  start: number | null
  /** What to say beside a minute while the true start may be earlier; null when it is not. */
  minuteNote: string | null
  /** What the store holds of the entries the record names, and which have no owner. */
  coverage: RecordCoverage
  rowsFor(spec: TraceQuestionSpec): QuestionRow[]
  subjectOf(row: QuestionRow): Promise<Subject>
  /**
   * Where something recorded before an instant (epoch milliseconds) could stand: in the entries that
   * had started by then. While one could stand on either side of it, everything is a second place.
   */
  before(subject: Subject, at: number): Promise<Places>
  /** The same for something recorded after it. An entry whose end is not known could reach there too. */
  after(subject: Subject, at: number): Promise<Places>
  /** Whose entry this is. */
  memberOf(span: TraceAnalystSpan): string | null
  /**
   * Why an answer to this row cannot speak for entries nobody quoted: one is
   * missing, has no owner, or was not shown whole. Null when it can. With
   * `until` (epoch milliseconds) it speaks only for what was recorded before.
   */
  whyNotWhole(row: QuestionRow, reading: Reading, until?: number): Promise<string | null>
}

export async function openRun(
  store: TraceAnalysisStore,
  organization: OrganizationRecord | undefined,
  signal: AbortSignal | undefined,
): Promise<RecordedRun> {
  const members = organization?.members ?? []
  const tree = organization === undefined ? null : organizationTree(organization)
  const whole = await subjectIn(store, null, signal)

  const ownerOfTrace = new Map<string, string>()
  const ownerOfEntry = new Map<string, string>()
  for (const member of members) {
    for (const { trace_id, span_ids } of statedEntries(member)) {
      if (span_ids === undefined) ownerOfTrace.set(trace_id, member.id)
      else for (const id of span_ids) ownerOfEntry.set(JSON.stringify([trace_id, id]), member.id)
    }
  }
  const coverage = await coverageOf(store, organization, whole.totals, signal)
  const opened = new Map<string, Promise<Subject>>()
  const subjectOf = async ({ read }: QuestionRow): Promise<Subject> => {
    if (read === null) return whole
    const key = JSON.stringify(read)
    const own = read.flatMap((id) => statedEntries(tree!.byId.get(id)!))
    const subject = opened.get(key) ?? subjectIn(store, own, signal)
    opened.set(key, subject)
    return subject
  }
  const heldOf = async (...places: Places): Promise<number> =>
    (await entryTotals(store.within!(places.flat()), signal)).entries
  /** Whether an entry started after an instant and ended before it: its clock ran backwards. */
  const ranBackwards = async (entries: readonly TraceEntries[], at: number): Promise<boolean> => {
    const sooner = entriesBefore(entries, at)
    // `after: 0` leaves out only an end that is not known, which says nothing against the clock.
    const known = await heldOf(sooner, entriesAfter(entries, 0))
    return (await heldOf(sooner, entriesAfter(entries, at - 1))) < known
  }
  const before = async ({ entries }: Subject, at: number): Promise<Places> => {
    const sooner = entriesBefore(entries, at)
    return (await ranBackwards(entries, at)) ? [sooner, entries] : [sooner]
  }
  const after = async ({ entries, totals }: Subject, at: number): Promise<Places> => {
    const later = entriesAfter(entries, at)
    const open = (await heldOf(entriesAfter(entries, 0))) < totals.entries
    return open || (await ranBackwards(entries, at + 1)) ? [later, entries] : [later]
  }
  const window = organization?.window
  const { entries, first } = whole.totals
  const start = window === undefined || isUnavailable(window) ? first : window.from
  return {
    whole,
    before,
    after,
    start,
    minuteNote: start !== null && entries > 0 && first === null ? START_UNSURE : null,
    coverage,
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
    subjectOf,
    whyNotWhole: async (row, reading, until) => {
      const known = coverage.whyNot(row)
      if (known !== null) return known
      const subject = await subjectOf(row)
      const asked =
        until === undefined
          ? subject
          : await subjectIn(store, (await before(subject, until)).at(-1)!, signal)
      const unread = await reading.missing(asked.store, asked.totals.entries, signal)
      // A record read from spans states which parents are lost; otherwise the entries shown tell.
      if (unread !== null || organization?.source === 'spans') return unread
      const lost = await reading.lostParents(store, whole.totals.traces, signal)
      return missingFrom('the store', missingEntries(lost, lost))
    },
  }
}

/** What started before an instant, of some entries. */
const entriesBefore = (entries: readonly TraceEntries[], at: number): TraceEntries[] =>
  entries.map((entry) => ({ ...entry, before: Math.min(entry.before ?? at, at) }))

/** What ended after an instant, of some entries. */
const entriesAfter = (entries: readonly TraceEntries[], at: number): TraceEntries[] =>
  entries.map((entry) => ({ ...entry, after: Math.max(entry.after ?? at, at) }))

/** Some entries of a store, or all it holds. */
async function subjectIn(
  store: TraceAnalysisStore,
  entries: readonly TraceEntries[] | null,
  signal: AbortSignal | undefined,
): Promise<Subject> {
  const limited = entries === null ? store : store.within!(entries)
  const totals = await entryTotals(limited, signal)
  return {
    entries: entries ?? totals.traces.map((trace_id) => ({ trace_id })),
    store: limited,
    totals,
  }
}

const statedEntries = ({ entries }: OrganizationMember): readonly TraceEntries[] =>
  isUnavailable(entries) ? [] : entries

/** Compare the entries that the record of a team names with those that the store holds. */
async function coverageOf(
  store: TraceAnalysisStore,
  organization: OrganizationRecord | undefined,
  totals: EntryTotals,
  signal: AbortSignal | undefined,
): Promise<RecordCoverage> {
  if (organization === undefined) {
    return new RecordCoverage({
      members: [],
      missing: new Map(),
      elsewhere: null,
      teammate: null,
      ownerless: { entries: 0, missing: null },
    })
  }
  const { members, otherEntries = [], ownerlessEntries = [], lostParents = [] } = organization
  const traces = new Set(totals.traces)
  const parents = entrySet(lostParents)
  const gone = async (entries: readonly TraceEntries[]): Promise<MissingEntry[]> => {
    const named = entrySet(entries)
    const lost = named.without(await named.heldBy(store, signal))
    const whole = entries.filter((one) => one.span_ids === undefined && !traces.has(one.trace_id))
    const names = new Set(whole.map(({ trace_id }) => `trace ${trace_id}`))
    return [...[...names].map((name) => ({ name })), ...missingEntries(lost, parents)]
  }
  const lacking = async (entries: readonly TraceEntries[]) =>
    missingFrom('the store', await gone(entries))
  const countOf = async (entries: readonly TraceEntries[]): Promise<number> =>
    (await entryTotals(store.within!(entries), signal)).entries

  const missing = new Map<string, string>()
  for (const { id, entries } of members) {
    const reason = isUnavailable(entries)
      ? entries.unavailable
      : entries.length === 0
        ? 'the record names none of its entries'
        : (await countOf(entries)) === 0
          ? 'the store holds none of its entries'
          : await lacking(entries)
    if (reason !== null) missing.set(id, reason)
  }
  const owned = [...members.flatMap(statedEntries), ...otherEntries]
  const lost = await gone(ownerlessEntries)
  return new RecordCoverage({
    members: members.map(({ id }) => id),
    missing,
    elsewhere: await lacking([...otherEntries, ...ownerlessEntries]),
    teammate: lacksTeammate(new Map(members.map(({ id, parent }) => [id, parent]))),
    ownerless: {
      entries: totals.entries - (await countOf(owned)) + lost.length,
      missing: missingFrom('the store', lost),
    },
  })
}

/** The entries that are named one by one. */
function entrySet(entries: readonly TraceEntries[]): EntrySet {
  const named = new EntrySet()
  for (const { trace_id, span_ids = [] } of entries) {
    for (const id of span_ids) named.add(trace_id, id)
  }
  return named
}

const missingEntries = (lost: EntrySet, parents: EntrySet): MissingEntry[] =>
  [...lost].map(([traceId, id]) => ({
    name: `entry ${id} of trace ${traceId}`,
    ...(parents.has(traceId, id) ? { parentId: id } : {}),
  }))
