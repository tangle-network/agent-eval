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

export interface RecordedRun extends Pick<HeldRecord, 'coverage' | 'ownersOf'> {
  whole: Subject
  /** Epoch milliseconds that minutes are counted from. */
  start: number | null
  rowsFor(spec: TraceQuestionSpec): QuestionRow[]
  subjectOf(row: QuestionRow): Promise<Subject>
  /**
   * Why an answer to this row cannot speak for entries nobody quoted: one is
   * missing, has no owner, or was not shown whole. Null when it can. With
   * `before` (epoch milliseconds) it speaks only for what had started by then.
   */
  whyNotWhole(row: QuestionRow, reading: Reading, before?: number): Promise<string | null>
}

export async function openRun(
  store: TraceAnalysisStore,
  organization: OrganizationRecord | undefined,
  signal: AbortSignal | undefined,
): Promise<RecordedRun> {
  const tree = organization === undefined ? null : organizationTree(organization)
  const { totals, coverage, ownersOf } = await holdRecord(store, organization, signal)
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
  /** What had started by an instant, or everything while an entry could stand on either side of it. */
  const startedBefore = async (subject: Subject, at: number): Promise<Subject> => {
    const sooner = await subjectIn(entriesBefore(subject.entries, at))
    const later = subject.entries.map((entry) => ({ ...entry, after: at - 1 }))
    // Only one whose clock ran backwards both started after the instant and ended before it.
    const placed = await subjectIn([...sooner.entries, ...later])
    return placed.totals.entries < subject.totals.entries ? subject : sooner
  }
  const window = organization?.window
  return {
    whole,
    start: window === undefined || isUnavailable(window) ? totals.first : window.from,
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
    whyNotWhole: async (row, reading, before) => {
      const known = coverage.whyNot(row)
      if (known !== null) return known
      const subject = await subjectOf(row)
      const asked = before === undefined ? subject : await startedBefore(subject, before)
      const unread = await reading.missing(asked.store, asked.totals.entries, signal)
      // A record read from spans states which parents are lost; otherwise the entries shown tell.
      if (unread !== null || organization?.source === 'spans') return unread
      const lost = await reading.lostParents(store, totals.traces, signal)
      return missingFrom('the store', missingEntries(lost, lost))
    },
  }
}

/** What started before an instant, of some entries. */
export const entriesBefore = (entries: readonly TraceEntries[], at: number): TraceEntries[] =>
  entries.map((entry) => ({ ...entry, before: Math.min(entry.before ?? at, at) }))
