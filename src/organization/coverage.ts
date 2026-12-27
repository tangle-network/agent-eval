/**
 * record coverage — whether an answer may speak for entries nobody quoted.
 *
 * "There is no such thing", a count, a first time and a number counted from the
 * entries are only as good as the record under them. An entry that the record
 * names and does not hold, or holds and gives to nobody, could say otherwise,
 * and so could a teammate it names and does not hold. Every such answer asks
 * here, whoever gives it: the reading of spans (`./record`), the fact sheet and
 * the readers of `askTraceQuestions`.
 */

import { isUnavailable, type Measured } from '../supervisor-run/types'

/** A part of the record that is not there to read, or that may be anybody's work. */
export interface RecordGap {
  /** Whose work is affected; null when it is no member's, or a teammate's whom the record lacks. */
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
      /** Entries that nobody is stated to own. Each could be the work of any member. */
      readonly ownerless: {
        readonly entries: number
        /** Why some of them are not even there; null when they all are. */
        readonly missing: string | null
      }
    },
  ) {}

  /**
   * What is missing, or has no owner, for one answer. Every entry it rests on
   * has to be there. When it is about some members and not the run, every entry
   * of the record needs an owner too, no matter whose entries are read: one
   * without could be theirs. When it is about the run, or rests on all its
   * entries, no teammate may be missing.
   */
  gaps({ about, read }: AnswerScope): readonly RecordGap[] {
    const { members, missing, elsewhere, teammate, ownerless } = this.known
    const asked = new Set(about)
    const needed = new Set(read ?? members)
    const lost = ownerless.missing === null ? '' : `: ${ownerless.missing}`
    const gaps: RecordGap[] = []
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
    const whose = first.member === null ? 'the record' : `the work of ${first.member}`
    const others = more.length === 0 ? '' : ` and ${more.length} more`
    return `${whose}${others} was not all there to read: ${first.reason}`
  }
}
