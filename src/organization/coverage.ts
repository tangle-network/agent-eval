/**
 * record coverage — whether an answer may speak for entries nobody quoted.
 *
 * "There is no such thing", a count, a first time and a number counted from the
 * entries are only as good as the record under them. An entry that the record
 * names and does not hold, or holds and gives to nobody, could say otherwise.
 * Every such answer asks here, whoever gives it: the reading of spans
 * (`./record`), the fact sheet and the readers of `askTraceQuestions`.
 */

/** A part of the record that is not there to read, or that may be anybody's work. */
export interface RecordGap {
  /** Whose work is affected; null when the entries are no member's. */
  readonly member: string | null
  readonly reason: string
}

/** Whom an answer is about, and whose entries it rests on. Null: the whole run. */
export interface AnswerScope {
  readonly about: readonly string[] | null
  readonly read: readonly string[] | null
}

/** Why some entries are not all there; null when none is missing. `holder` is what should hold them. */
export function missingFrom(holder: string, entries: readonly string[]): string | null {
  const [first, ...more] = entries
  if (first === undefined) return null
  return `${holder} does not hold ${first}${more.length === 0 ? '' : ` and ${more.length} more`}`
}

export class RecordCoverage {
  constructor(
    private readonly known: {
      readonly members: readonly string[]
      /** For each member whose entries are not all there, why not. */
      readonly missing: ReadonlyMap<string, string>
      /** The same for the entries that are no member's; null when they are all there. */
      readonly elsewhere: string | null
      /** Entries that nobody is stated to own. Each could be the work of any member. */
      readonly ownerless: number
    },
  ) {}

  /**
   * What is missing, or has no owner, for one answer. Every entry it rests on
   * has to be there. When it is about some members and not the run, every entry
   * of the record needs an owner too, no matter whose entries are read: one
   * without could be theirs.
   */
  gaps({ about, read }: AnswerScope): readonly RecordGap[] {
    const { members, missing, elsewhere, ownerless } = this.known
    const asked = new Set(about)
    const needed = new Set(read ?? members)
    const gaps: RecordGap[] = []
    for (const member of new Set([...asked, ...needed])) {
      const reason =
        (needed.has(member) ? missing.get(member) : undefined) ??
        (asked.has(member) && ownerless > 0
          ? `the record names no owner for ${ownerless} of its entries`
          : undefined)
      if (reason !== undefined) gaps.push({ member, reason })
    }
    if (read === null && elsewhere !== null) gaps.push({ member: null, reason: elsewhere })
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
