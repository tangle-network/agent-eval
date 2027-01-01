/** Whose recorded work each answer rests on: the whole run, some members, or one. */

import { type OrganizationRecord, organizationTree } from '../organization'
import {
  type HeldRecord,
  holdRecord,
  missingEntries,
  missingFrom,
  statedEntries,
} from '../organization/coverage'
import { selectMembers } from '../organization/invariants'
import { isUnavailable } from '../supervisor-run/types'
import { type EntryTotals, entryTotals } from '../trace-analyst/entries'
import type { TraceAnalysisStore, TraceEntries } from '../trace-analyst/store'
import type { Reading } from './trace-question-evidence'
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

/** Entries to look into, each of them; a later one holds those before it. */
export type Places = ReadonlyArray<readonly TraceEntries[]>

export interface RecordedRun extends Pick<HeldRecord, 'coverage' | 'ownersOf'> {
  whole: Subject
  /** Epoch milliseconds that minutes count from; null while an entry may have come before. */
  start: number | null
  /** Why no minute can be given while `start` is null. */
  startUnknown: string
  rowsFor(spec: TraceQuestionSpec): QuestionRow[]
  subjectOf(row: QuestionRow): Promise<Subject>
  /**
   * Where something recorded before an instant (epoch milliseconds) could stand: in the entries that
   * had started by then. While one could stand on either side of it, everything is a second place.
   */
  before(subject: Subject, at: number): Promise<Places>
  /** The same for something recorded after it. An entry whose end is not known could reach there too. */
  after(subject: Subject, at: number): Promise<Places>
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
  partial: string | undefined,
  signal: AbortSignal | undefined,
): Promise<RecordedRun> {
  const tree = organization === undefined ? null : organizationTree(organization)
  // Opened without the signal: a cancelled call still gives each question a row that says so.
  const { totals, coverage, ownersOf } = await holdRecord(store, organization, partial)
  const whole: Subject = {
    entries: totals.traces.map((trace_id) => ({ trace_id })),
    store,
    totals,
  }
  const subjectIn = async (entries: readonly TraceEntries[]): Promise<Subject> => {
    const limited = store.within!(entries)
    return { entries, store: limited, totals: await entryTotals(limited, signal) }
  }
  const opened = new Map<string, Promise<Subject>>()
  const subjectOf = async ({ read }: QuestionRow): Promise<Subject> => {
    if (read === null) return whole
    const key = JSON.stringify(read)
    const subject =
      opened.get(key) ?? subjectIn(read.flatMap((id) => statedEntries(tree!.byId.get(id)!)))
    opened.set(key, subject)
    return subject
  }
  const heldOf = async (...places: Places): Promise<number> =>
    (await subjectIn(places.flat())).totals.entries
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
  const after = async (subject: Subject, at: number): Promise<Places> => {
    const { entries } = subject
    const later = entriesAfter(entries, at)
    const open = (await heldOf(entriesAfter(entries, 0))) < subject.totals.entries
    return open || (await ranBackwards(entries, at + 1)) ? [later, entries] : [later]
  }
  const window = organization?.window
  const startUnknown =
    organization?.startUnknown ??
    // A journal and rollouts state when the run began; entries show it only when none is left out.
    (partial === undefined || (organization !== undefined && organization.source !== 'spans')
      ? undefined
      : `the record does not say when the run began: ${partial}`)
  const first = window === undefined || isUnavailable(window) ? whole.totals.first : window.from
  return {
    whole,
    before,
    after,
    start: startUnknown === undefined ? first : null,
    startUnknown:
      startUnknown ??
      'the record does not say when the run began: the start of an entry is not known',
    coverage,
    ownersOf,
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
        until === undefined ? subject : await subjectIn((await before(subject, until)).at(-1)!)
      const unread = await reading.missing(asked.store, asked.totals.entries, signal)
      // A record read from spans states which parents are lost; otherwise the entries shown tell.
      if (unread !== null || organization?.source === 'spans') return unread
      const lost = await reading.lostParents(store, totals.traces, signal)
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
