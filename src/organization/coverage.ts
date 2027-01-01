/**
 * record coverage — whether an answer may speak for entries nobody quoted, and
 * whose entry one is.
 *
 * "There is no such thing", a count, a first time and a number counted from the
 * entries are only as good as the record under them. An entry that the record
 * names and does not hold, or holds and gives to nobody, could say otherwise,
 * and so could a teammate it names and does not hold. Every such answer asks
 * here, whoever gives it: the reading of spans (`./record`), the fact sheet and
 * the readers of `askTraceQuestions`.
 */

import { isUnavailable, type Measured, unavailable } from '../supervisor-run/types'
import { EntrySet, type EntryTotals, entryTotals } from '../trace-analyst/entries'
import type { TraceAnalysisStore, TraceEntries } from '../trace-analyst/store'
import type { OrganizationMember, OrganizationRecord } from './record'

/** A part of the record that is not there to read, or that may be anybody's work. */
export interface RecordGap {
  /** Whose work is affected; null when it is no member's, a teammate's whom the record lacks, or anybody's. */
  readonly member: string | null
  readonly reason: string
}

/** Whom an answer is about, and whose entries it rests on. Null: the whole run. */
export interface AnswerScope {
  readonly about: readonly string[] | null
  /** Empty for an answer counted from other rows than trace entries. */
  readonly read: readonly string[] | null
}

/** An entry, or a whole trace, that is not there. */
export interface MissingEntry {
  readonly name: string
  /** Its id, when another entry names it as its parent. */
  readonly parentId?: string
}

/** What to do about a parent that nobody recorded. */
export const aboutLostParent = (id: string): string =>
  `If request ${id} started this run from outside, pass its id in \`outside\`. If it belongs to this run, wait for its entry.`

/** Why some entries are not all there; null when none is missing. `holder` is what should hold them. */
export function missingFrom(holder: string, entries: readonly MissingEntry[]): string | null {
  const [first, ...more] = entries
  if (first === undefined) return null
  const others = more.length === 0 ? '' : ` and ${more.length} more`
  const parent = entries.find(({ parentId }) => parentId !== undefined)?.parentId
  const advice = parent === undefined ? '' : `. ${aboutLostParent(parent)}`
  return `${holder} does not hold ${first.name}${others}${advice}`
}

type Parents = ReadonlyMap<string, Measured<string | null>>

/** Why the record may lack a teammate; null when the parent of every member is in it. */
export function lacksTeammate(parents: Parents): string | null {
  const unknown = [...parents].flatMap(([id, parent]) => {
    if (isUnavailable(parent)) return [{ id, why: parent.unavailable }]
    if (parent === null || parents.has(parent)) return []
    return [{ id, why: `the record does not hold ${parent}` }]
  })
  const [first, ...more] = unknown
  if (first === undefined) return null
  const others = more.length === 0 ? '' : ` and of ${more.length} more`
  return `the parent of ${first.id}${others} is unknown: ${first.why}`
}

export class RecordCoverage {
  constructor(
    private readonly known: {
      readonly members: readonly string[]
      /** For each member whose entries are not all there, why not. */
      readonly missing: ReadonlyMap<string, string>
      /** The same for the entries that are no member's; null when they are all there. */
      readonly elsewhere: string | null
      /** Why the record may lack a teammate (`lacksTeammate`); null when it lacks none. */
      readonly teammate: string | null
      /** Entries that no single owner is stated for. Each could be the work of any member. */
      readonly ownerless: {
        readonly entries: number
        /** Why some of them are not even there; null when they all are. */
        readonly missing: string | null
      }
      /** Why entries that no other one names may be missing, when whoever kept them says so. */
      readonly partial?: string
    },
  ) {}

  /**
   * What is missing, or has no owner, for one answer. Every entry it rests on
   * has to be there. When it is about some members and not the run, every entry
   * of the record needs an owner too, no matter whose entries are read: one
   * without could be theirs. When it is about the run, or rests on all its
   * entries, no teammate may be missing. What a partial record left out could be
   * anybody's work.
   */
  gaps({ about, read }: AnswerScope): readonly RecordGap[] {
    const { members, missing, elsewhere, teammate, ownerless, partial } = this.known
    const asked = new Set(about)
    const needed = new Set(read ?? members)
    const lost = ownerless.missing === null ? '' : `: ${ownerless.missing}`
    const gaps: RecordGap[] = []
    if (partial !== undefined && read?.length !== 0) gaps.push({ member: null, reason: partial })
    for (const member of new Set([...asked, ...needed])) {
      const reason =
        (needed.has(member) ? missing.get(member) : undefined) ??
        (asked.has(member) && ownerless.entries > 0
          ? `the record names no owner for ${ownerless.entries} of its entries${lost}`
          : undefined)
      if (reason !== undefined) gaps.push({ member, reason })
    }
    if (read === null && elsewhere !== null) gaps.push({ member: null, reason: elsewhere })
    if ((about === null || read === null) && teammate !== null) {
      gaps.push({ member: null, reason: teammate })
    }
    return gaps
  }

  /** Why an answer cannot speak for entries nobody quoted; null when none is missing or without an owner. */
  whyNot(scope: AnswerScope): string | null {
    const [first, ...more] = this.gaps(scope)
    if (first === undefined) return null
    const others = more.filter(({ member }) => member !== null).length
    const members = `member${others === 1 ? '' : 's'}`
    const parts =
      first.member === null
        ? ['the record', ...(others === 0 ? [] : [`the work of ${others} ${members}`])]
        : [
            `the work of ${first.member}`,
            ...(others === 0 ? [] : [`${others} more ${members}`]),
            ...(others === more.length ? [] : ['the record itself']),
          ]
    return `${parts.join(' and ')} was not all there to read: ${first.reason}`
  }

  /** A value counted from the entries, or why an entry nobody saw could change it. */
  certain<T extends string | number | boolean | null>(
    value: Measured<T>,
    scope: AnswerScope,
  ): Measured<T> {
    const why = isUnavailable(value) ? null : this.whyNot(scope)
    return why === null
      ? value
      : unavailable(`the record shows ${JSON.stringify(value)}, but ${why}`)
  }
}

/** Whose entry one is: a member's, nobody's as the record says, or not known. */
export type EntryOwner = { readonly member: string } | 'nobody' | 'unknown'

/** The record of a team beside the store of its entries. */
export interface HeldRecord {
  /** All that the store holds. */
  totals: EntryTotals
  coverage: RecordCoverage
  /** Whose each of some entries is. One that two members state as theirs has no known owner. */
  ownersOf(
    entries: EntrySet,
    signal?: AbortSignal,
  ): Promise<(traceId: string, spanId: string) => EntryOwner>
}

export const statedEntries = ({ entries }: OrganizationMember): readonly TraceEntries[] =>
  isUnavailable(entries) ? [] : entries

/**
 * Compare the entries that the record of a team names with those a store holds.
 * Without a record the store is the work of one agent: nothing is known to be
 * missing, and no entry has a named owner. The store must have `within`.
 * `partial` is why the store may lack entries that nothing in it names.
 */
export async function holdRecord(
  store: TraceAnalysisStore,
  organization: OrganizationRecord | undefined,
  partial?: string,
): Promise<HeldRecord> {
  const totals = await entryTotals(store)
  const left = partial === undefined ? {} : { partial }
  if (organization === undefined) {
    const coverage = new RecordCoverage({
      members: [],
      missing: new Map(),
      elsewhere: null,
      teammate: null,
      ownerless: { entries: 0, missing: null },
      ...left,
    })
    return { totals, coverage, ownersOf: async () => () => 'unknown' }
  }
  const { members, otherEntries = [], ownerlessEntries = [], lostParents = [] } = organization
  const traces = new Set(totals.traces)
  const parents = entrySet(lostParents)
  const gone = async (entries: readonly TraceEntries[]): Promise<MissingEntry[]> => {
    const named = entrySet(entries)
    const lost = named.without(await named.heldBy(store))
    const whole = entries.filter((one) => one.span_ids === undefined && !traces.has(one.trace_id))
    const names = new Set(whole.map(({ trace_id }) => `trace ${trace_id}`))
    return [...[...names].map((name) => ({ name })), ...missingEntries(lost, parents)]
  }
  const lacking = async (entries: readonly TraceEntries[]) =>
    missingFrom('the store', await gone(entries))
  const countOf = async (limited: TraceAnalysisStore): Promise<number> =>
    (await entryTotals(limited)).entries

  const own = new Map(members.map((member) => [member.id, store.within!(statedEntries(member))]))
  const others = store.within!(otherEntries)
  const missing = new Map<string, string>()
  let stated = await countOf(others)
  for (const { id, entries } of members) {
    const held = await countOf(own.get(id)!)
    stated += held
    const reason = isUnavailable(entries)
      ? entries.unavailable
      : entries.length === 0
        ? 'the record names none of its entries'
        : held === 0
          ? 'the store holds none of its entries'
          : await lacking(entries)
    if (reason !== null) missing.set(id, reason)
  }
  const union = await countOf(store.within!([...members.flatMap(statedEntries), ...otherEntries]))
  const lost = await gone(ownerlessEntries)
  return {
    totals,
    coverage: new RecordCoverage({
      members: members.map(({ id }) => id),
      missing,
      elsewhere: await lacking([...otherEntries, ...ownerlessEntries]),
      teammate: lacksTeammate(new Map(members.map(({ id, parent }) => [id, parent]))),
      ownerless: {
        // Stated by nobody, stated as theirs by several, and named but gone.
        entries: totals.entries - union + (stated - union) + lost.length,
        missing: missingFrom('the store', lost),
      },
      ...left,
    }),
    ownersOf: async (entries, signal) => {
      const nobodys = await entries.heldBy(others, signal)
      const byMember = new Map<string, EntrySet>()
      for (const [id, limited] of own) byMember.set(id, await entries.heldBy(limited, signal))
      return (traceId, spanId) => {
        const owners = [...byMember].filter(([, held]) => held.has(traceId, spanId))
        const [owner] = owners
        if (nobodys.has(traceId, spanId)) return owner === undefined ? 'nobody' : 'unknown'
        return owner === undefined || owners.length > 1 ? 'unknown' : { member: owner[0] }
      }
    },
  }
}

/** The entries that are named one by one. */
function entrySet(entries: readonly TraceEntries[]): EntrySet {
  const named = new EntrySet()
  for (const { trace_id, span_ids = [] } of entries) {
    for (const id of span_ids) named.add(trace_id, id)
  }
  return named
}

/** Lost entries by name. `parents` are those that others name as their parent. */
export const missingEntries = (lost: EntrySet, parents: EntrySet): MissingEntry[] =>
  [...lost].map(([traceId, id]) => ({
    name: `entry ${id} of trace ${traceId}`,
    ...(parents.has(traceId, id) ? { parentId: id } : {}),
  }))
