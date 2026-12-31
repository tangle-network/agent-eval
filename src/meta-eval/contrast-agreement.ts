/**
 * How far one judge agrees with people, beside how far those people agree with each other and
 * with themselves. Every person stays separate: two people who disagree are two answers, and no
 * consensus is formed that nobody gave.
 */

import { ValidationError } from '../errors'
import { hashCanonical } from '../ledger-core/canonical'
import { wilson } from '../statistics/paired-binary'
import { brierScore } from './calibration'
import { clusterBootstrapMean } from './cluster-bootstrap'
import {
  type Contrast,
  type ContrastPick,
  type ContrastReading,
  type ContrastVote,
  isSide,
  otherSide,
  statedProbability,
} from './contrasts'

interface Interval {
  estimate: number
  low: number
  high: number
  /** The independent units it resamples. */
  families: number
}

/** What an answer says once its side is set aside: a side was taken, or why none was. */
type AnswerKind = 'side' | Exclude<ContrastPick, 'A' | 'B'>

export interface ContrastAgreement {
  /** One per person and pair where both the person and the judge took a side. */
  decisive: number
  /** The share of the judge's votes on the pair that match, so a judge that took the person's side
   *  in one order only agrees by half, whatever it said in the other. */
  agreed: number
  /**
   * `agreed / decisive`, or null when nothing is decisive. The interval resamples families and is
   * never narrower than that many independent answers allow, so five of five is not certainty.
   */
  accuracy: Interval | null
  /** How often the judge took a side on a pair a person answered. An unread pair is no answer. */
  answered: { answered: number; of: number }
  /**
   * How often the judge gave each answer, by what the person answered: `said.neither.side` counts
   * the pairs where a person found both works poor and the judge took a side. A judge that read a
   * pair in both orders counts half for each reading, and `unread` counts pairs it did not read.
   */
  said: Record<AnswerKind, Record<AnswerKind | 'unread', number>>
  /** Share of the pairs read in both orders that got the same pick. Null when none was. */
  sameBothOrders: number | null
  /** Share of the sides taken for the work shown first; 0.5 is no position habit. People with the
   *  same habit agree with each other without having the same taste. */
  choseFirst: { judge: number | null; people: number | null }
  /** Share of the sides taken for the longer work. The judge's is read against the people's. */
  choseLonger: { judge: number | null; people: number | null }
  /** Mean squared error of the stated probabilities, 0.5 where the judge took no side. Null unless
   *  every side came with one. */
  brier: number | null
  /** Agreement between people on the same pairs. The bar for a judge is this, not 1. */
  betweenPeople: (Interval & { ballots: number; readers: number }) | null
  /** How often a person asked about a pair again gave the same answer, a tie included. */
  withinPerson: { estimate: number; ballots: number } | null
  /** The judge against each person. */
  byReader: Record<string, { decisive: number; agreed: number }>
}

interface Vote extends ContrastVote {
  /** The side shown first, in the frame of the pair. */
  first: 'A' | 'B'
}

interface Pair {
  family: string
  /** Sign of length(A) - length(B); 0 when equal or unknown. */
  longer: number
  /** Votes of each person in the order given; the first is the answer, the others re-asks. */
  people: Map<string, Vote[]>
  votes: Vote[]
}

/**
 * Compare one judge's readings with outcomes people gave. Pass the contrasts of several people
 * together, and no readings to see only how the people agree. The `A` of a contrast is the work its
 * person saw first. Constructed contrasts are left out: agreement with an answer you built says
 * nothing about people.
 */
export function contrastAgreement<T>(input: {
  contrasts: readonly Contrast<T>[]
  readings: readonly {
    contrastId: string
    reader: string
    /**
     * The work this reading calls A. `contrastCases` redraws the sides, so a reading made from its
     * scenarios has another A than the contrast it came from.
     */
    shownAsA: T
    /** `swapped` is absent when the pair was read in one order only. */
    reading: Pick<ContrastReading, 'asShown'> & Partial<ContrastReading>
  }[]
  /** Length of a work, null where length means nothing. Without it `choseLonger` stays null. */
  lengthOf?: (work: T) => number | null
  confidence?: number
}): ContrastAgreement {
  const { lengthOf = () => null, confidence = 0.95 } = input
  const pairs = new Map<string, Pair>()
  const shown = new Map<string, { pair: Pair; a: string; b: string; flip: boolean }>()

  for (const { id, question, family, A, B, outcome, authority } of input.contrasts) {
    if (authority.kind === 'constructed') continue
    if (authority.kind !== 'human') {
      throw new ValidationError(
        `contrastAgreement: contrast '${id}' was decided by a ${authority.kind}, not a person`,
      )
    }
    const [a, b] = [hashCanonical(A), hashCanonical(B)]
    if (a === b)
      throw new ValidationError(`contrastAgreement: contrast '${id}' shows one work twice`)
    // One frame per pair of works, so a pair asked again with its sides exchanged is recognized.
    const flip = a > b
    const key = hashCanonical([question, ...[a, b].sort()])
    const known = shown.get(id)
    if (known && !(known.a === a && known.b === b)) {
      throw new ValidationError(`contrastAgreement: '${id}' names two different pairs`)
    }
    let pair = pairs.get(key)
    if (!pair) {
      const [left, right] = flip ? [B, A] : [A, B]
      const [one, two] = [lengthOf(left), lengthOf(right)]
      const longer = one === null || two === null ? 0 : Math.sign(one - two)
      pair = { family, longer, people: new Map(), votes: [] }
      pairs.set(key, pair)
    }
    if (pair.family !== family) {
      throw new ValidationError(
        `contrastAgreement: '${id}' puts a pair of family '${pair.family}' in '${family}'`,
      )
    }
    shown.set(id, { pair, a, b, flip })
    if (outcome === null) continue
    const answers = pair.people.get(authority.id) ?? []
    answers.push(framed({ pick: outcome }, 'A', flip))
    pair.people.set(authority.id, answers)
  }

  const judges = new Set(input.readings.map(({ reader }) => reader))
  if (judges.size > 1) {
    throw new ValidationError(
      `contrastAgreement: compares one judge at a time, got ${[...judges].sort().join(', ')}`,
    )
  }
  const constructed = new Set(
    input.contrasts.flatMap(({ id, authority }) => (authority.kind === 'constructed' ? [id] : [])),
  )
  for (const { contrastId, shownAsA, reading } of input.readings) {
    if (constructed.has(contrastId)) continue
    const target = shown.get(contrastId)
    if (!target) throw new ValidationError(`contrastAgreement: no contrast '${contrastId}'`)
    const digest = hashCanonical(shownAsA)
    if (digest !== target.a && digest !== target.b) {
      throw new ValidationError(`contrastAgreement: '${contrastId}' does not hold the work read`)
    }
    const flip = digest === target.a ? target.flip : !target.flip
    target.pair.votes.push(framed(reading.asShown, 'A', flip))
    if (reading.swapped) target.pair.votes.push(framed(reading.swapped, 'B', flip))
  }

  const byReader = new Map<string, { decisive: number; agreed: number }>()
  const observations: Array<{ cluster: string; value: number }> = []
  // Squared error of each answer's stated probabilities; null when a side came without one.
  const errors: Array<number | null> = []
  const row = () => ({ side: 0, tie: 0, both: 0, neither: 0, unsure: 0, unread: 0 })
  const said = { side: row(), tie: row(), both: row(), neither: row(), unsure: row() }
  let answered = 0
  let of = 0
  for (const { family, people, votes } of pairs.values()) {
    const tookSide = votes.some(({ pick }) => isSide(pick))
    const stated = votes.every(({ pick, pA }) => !isSide(pick) || pA !== undefined)
    for (const [person, [answer]] of people) {
      const against = byReader.get(person) ?? { decisive: 0, agreed: 0 }
      byReader.set(person, against)
      of += 1
      if (tookSide) answered += 1
      const beside = said[kindOf(answer!.pick)]
      if (votes.length === 0) beside.unread += 1
      for (const { pick } of votes) beside[kindOf(pick)] += 1 / votes.length
      if (!isSide(answer!.pick) || !tookSide) continue
      const value = share(votes, ({ pick }) => pick === answer!.pick)!
      observations.push({ cluster: family, value })
      against.decisive += 1
      against.agreed += value
      const right = answer!.pick === 'A' ? 1 : 0
      errors.push(
        stated
          ? brierScore(
              votes.map((vote) => ({ evalScore: statedProbability(vote), outcome: right })),
            )
          : null,
      )
    }
  }

  const all = [...pairs.values()]
  const tookFirst = (votes: Vote[]) =>
    share(
      votes.filter(({ pick }) => isSide(pick)),
      ({ pick, first }) => pick === first,
    )
  const bothOrders = all.filter(({ votes }) => new Set(votes.map(({ first }) => first)).size === 2)
  const uneven = all.filter(({ longer }) => longer !== 0)
  const tookLonger = (picks: (pair: Pair) => ContrastPick[]) =>
    share(
      uneven.flatMap((pair) =>
        picks(pair)
          .filter(isSide)
          .map((pick) => (pick === 'A') === pair.longer > 0),
      ),
      Boolean,
    )
  // Two people agree on a pair by the same rule as a judge does: only where both took a side.
  const sidesOf = ({ people }: Pair) =>
    [...people].flatMap(([person, [answer]]) =>
      isSide(answer!.pick) ? [{ person, pick: answer!.pick }] : [],
    )
  const shared = all
    .map((pair) => ({ family: pair.family, answers: sidesOf(pair) }))
    .filter(({ answers }) => answers.length > 1)
  const between = interval(
    shared.map(({ family, answers }) => ({ cluster: family, value: agreementWithin(answers) })),
    confidence,
  )
  const asked = all.flatMap(({ people }) =>
    [...people.values()].flatMap(([answer, ...again]) =>
      again.map(({ pick }) => pick === answer!.pick),
    ),
  )
  return {
    decisive: observations.length,
    agreed: observations.reduce((sum, { value }) => sum + value, 0),
    accuracy: interval(observations, confidence),
    answered: { answered, of },
    said,
    sameBothOrders: share(bothOrders, ({ votes }) => votes.every((v) => v.pick === votes[0]!.pick)),
    choseFirst: {
      judge: tookFirst(all.flatMap(({ votes }) => votes)),
      people: tookFirst(all.flatMap(({ people }) => [...people.values()].flat())),
    },
    choseLonger: {
      judge: tookLonger(({ votes }) => votes.map(({ pick }) => pick)),
      people: tookLonger(({ people }) => [...people.values()].map(([answer]) => answer!.pick)),
    },
    brier: meanOf(errors),
    betweenPeople: between && {
      ...between,
      ballots: shared.length,
      readers: new Set(shared.flatMap(({ answers }) => answers.map(({ person }) => person))).size,
    },
    withinPerson:
      asked.length === 0 ? null : { estimate: share(asked, Boolean)!, ballots: asked.length },
    // Built from entries, so a reader may have any name, `__proto__` included.
    byReader: Object.fromEntries(byReader),
  }
}

const kindOf = (pick: ContrastPick): AnswerKind => (isSide(pick) ? 'side' : pick)

/** A vote in the frame of its pair, whose A is the other work when `flip` is set. */
function framed({ pick, pA }: ContrastVote, first: 'A' | 'B', flip: boolean): Vote {
  if (!flip) return { pick, pA, first }
  return {
    pick: otherSide(pick),
    pA: pA === undefined ? undefined : 1 - pA,
    first: first === 'A' ? 'B' : 'A',
  }
}

function share<V>(values: readonly V[], holds: (value: V) => boolean): number | null {
  return values.length === 0 ? null : values.filter(holds).length / values.length
}

/** Null when there is nothing to average, or one of the values is missing. */
function meanOf(values: readonly (number | null)[]): number | null {
  let sum = 0
  for (const value of values) {
    if (value === null) return null
    sum += value
  }
  return values.length === 0 ? null : sum / values.length
}

/** Share of the pairs of people who gave the same answer. */
function agreementWithin(answers: readonly { pick: ContrastPick }[]): number {
  const couples = answers.flatMap((one, index) =>
    answers.slice(index + 1).map((other) => one.pick === other.pick),
  )
  return share(couples, Boolean)!
}

function interval(
  observations: readonly { cluster: string; value: number }[],
  confidence: number,
): Interval | null {
  if (observations.length === 0) return null
  const { mean, low, high, clusters } = clusterBootstrapMean(observations, { confidence })
  // Resampling families that all agree returns a range of no width. The Wilson range for as many
  // answers as there are families, at the counts either side of the estimate, bounds that.
  const agreeing = mean * clusters
  const least = wilson(Math.floor(agreeing + 1e-9), clusters, confidence).lower
  const most = wilson(Math.ceil(agreeing - 1e-9), clusters, confidence).upper
  return {
    estimate: mean,
    low: Math.min(low, least),
    high: Math.max(high, most),
    families: clusters,
  }
}
