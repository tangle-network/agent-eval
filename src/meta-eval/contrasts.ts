/**
 * Two works, one question, and what independently turned out to be better.
 *
 * A contrast is the smallest evidence that can test a judge or teach a rubric: a person's choice,
 * a checker's result or a deployed outcome over a pair. This module keeps that answer away from
 * whoever reads the pair, reads every pair in both orders, and scores a stated confidence.
 */

import type { DispatchContext, JudgeConfig, Scenario } from '../campaign/types'
import { ValidationError } from '../errors'
import { hashCanonical } from '../ledger-core/canonical'
import { partitionHeldOut } from '../partition-held-out'

/** Every answer a reader of a pair may give. */
export const CONTRAST_PICKS = ['A', 'B', 'tie', 'both', 'neither', 'unsure'] as const
export type ContrastPick = (typeof CONTRAST_PICKS)[number]

export interface ContrastVote {
  pick: ContrastPick
  /** Stated probability that A is better. The outcome judge requires it beside a side. */
  pA?: number
  reason?: string
}

export interface Contrast<T> {
  /** Readers and optimizers see it, so it must not hint at the outcome. */
  id: string
  question: string
  /** Independent unit: the task or idea family. Splits keep it whole. */
  family: string
  A: T
  B: T
  /** Null: not observed. Never a loss. */
  outcome: ContrastPick | null
  authority: { kind: 'human' | 'checker' | 'deployment' | 'constructed'; id: string }
  observedAt: string
}

/** What a reader or optimizer receives. No outcome, authority, source or status. */
export interface ContrastScenario<T> extends Scenario {
  kind: 'contrast'
  question: string
  family: string
  A: T
  B: T
}

/** One contrast read in both orders. Picks and `pA` of both are in the scenario's A/B frame;
 *  a `reason` keeps the reader's words, which name the sides as that reading showed them. */
export interface ContrastReading {
  asShown: ContrastVote
  swapped: ContrastVote
}

export type ContrastReader<T> = (
  shown: { question: string; A: T; B: T },
  ctx: DispatchContext,
) => Promise<ContrastVote>

/** Read one pair twice, the second time with the sides exchanged. If one reading fails, the other
 *  still finishes first: a cell that ended with a paid call open would stop the whole campaign. */
export async function readBothOrders<T>(
  read: ContrastReader<T>,
  scenario: ContrastScenario<T>,
  ctx: DispatchContext,
): Promise<ContrastReading> {
  const { question, A, B } = scenario
  const vote = async (first: T, second: T) => read({ question, A: first, B: second }, ctx)
  const votes = [vote(A, B), vote(B, A)] as const
  await Promise.allSettled(votes)
  const [asShown, exchanged] = await Promise.all(votes)
  return {
    asShown,
    swapped: {
      ...exchanged,
      pick: otherSide(exchanged.pick),
      ...(exchanged.pA === undefined ? {} : { pA: 1 - exchanged.pA }),
    },
  }
}

/**
 * Campaign scenarios without their answers, and the judge that holds them. Which work is A is
 * drawn from the seed, so position carries no answer. The composite is the mean over both orders
 * of `1 - (pA - y)^2`: `y` is 1 or 0 for a decided pair and 0.5 for a tie, both or neither, and a
 * pick of no side states 0.5. A reader gains most by stating what it believes, and one whose
 * stated confidence matches how often it is right beats one that abstains. A side without its
 * probability, or against it, is refused: its confidence would be this module's guess.
 * `choseFirst` is 0.5 for a reader without a position habit.
 *
 * One call takes one kind of authority and the judge carries its name, so agreement with
 * constructed pairs never enters a mean of agreement with people.
 */
export function contrastCases<T>(
  contrasts: readonly Contrast<T>[],
  options: { seed: string },
): {
  scenarios: ContrastScenario<T>[]
  judge: JudgeConfig<ContrastReading, ContrastScenario<T>>
  excluded: Array<{ id: string; reason: 'outcome-unknown' | 'reader-unsure' }>
} {
  const scenarios: ContrastScenario<T>[] = []
  const excluded: Array<{ id: string; reason: 'outcome-unknown' | 'reader-unsure' }> = []
  // Keyed by the exact pair as drawn, so a pair this key never held cannot be scored.
  const answers = new Map<string, ContrastPick>()
  const ids = new Set<string>()
  const kinds = new Set(contrasts.map(({ authority }) => authority.kind))
  if (kinds.size !== 1) {
    throw new ValidationError(
      `contrastCases: needs contrasts of one authority kind, got ${[...kinds].sort().join(', ') || 'none'}; score each kind apart`,
    )
  }
  const [kind] = kinds
  for (const { id, question, family, A, B, outcome } of contrasts) {
    if (ids.has(id)) throw new ValidationError(`contrastCases: duplicate contrast '${id}'`)
    ids.add(id)
    if (outcome === null || outcome === 'unsure') {
      excluded.push({ id, reason: outcome === null ? 'outcome-unknown' : 'reader-unsure' })
      continue
    }
    const exchange = Number.parseInt(hashCanonical([options.seed, id]).slice(-1), 16) % 2 === 1
    const sides = exchange ? { A: B, B: A } : { A, B }
    const scenario: ContrastScenario<T> = { id, kind: 'contrast', question, family, ...sides }
    scenarios.push(scenario)
    answers.set(pairDigest(scenario), exchange ? otherSide(outcome) : outcome)
  }
  return {
    scenarios,
    excluded,
    judge: {
      name: `${kind}-outcome`,
      judgeVersion: `contrast-outcome/1:${hashCanonical([...answers].sort())}`,
      dimensions: [
        { key: 'correct', description: 'Share of the two orders whose pick matches the outcome' },
        { key: 'answered', description: 'Share of the two orders that picked a side' },
        { key: 'sameBothOrders', description: '1 when both orders gave the same pick' },
        { key: 'choseFirst', description: 'Share of the picks that took the side shown first' },
      ],
      score({ artifact, scenario }) {
        const outcome = answers.get(pairDigest(scenario))
        if (outcome === undefined) {
          throw new ValidationError(`contrast '${scenario.id}' is not one this judge holds`)
        }
        const { asShown, swapped } = artifact
        const y = outcome === 'A' ? 1 : outcome === 'B' ? 0 : 0.5
        const mean = (value: (vote: ContrastVote, first: 'A' | 'B') => number) =>
          (value(asShown, 'A') + value(swapped, 'B')) / 2
        return {
          composite: mean((vote) => 1 - (statedProbability(vote) - y) ** 2),
          dimensions: {
            correct: mean(({ pick }) => Number(pick === outcome)),
            answered: mean(({ pick }) => Number(isSide(pick))),
            sameBothOrders: asShown.pick === swapped.pick ? 1 : 0,
            choseFirst: mean(({ pick }, first) => (isSide(pick) ? Number(pick === first) : 0.5)),
          },
          notes: `outcome ${outcome}; read ${asShown.pick}, then ${swapped.pick} with the sides exchanged`,
        }
      },
    },
  }
}

/**
 * Split by family into the pairs that may teach, the pairs that choose, and the pairs that
 * decide. Refused when one work appears on both sides of a cut under two family names.
 */
export function splitContrasts<T>(
  contrasts: readonly Contrast<T>[],
  options: { seed: string; selection: number; final: number },
): { train: Contrast<T>[]; selection: Contrast<T>[]; final: Contrast<T>[] } {
  const { seed, selection, final } = options
  const families = [...new Set(contrasts.map(({ family }) => family))]
  const outer = partitionHeldOut(families, { seed: `${seed}/final`, holdoutFraction: final })
  const inner = partitionHeldOut(outer.search, {
    seed: `${seed}/selection`,
    holdoutFraction: selection / (1 - final),
  })
  const parts = {
    train: new Set(inner.search),
    selection: new Set(inner.holdout),
    final: new Set(outer.holdout),
  }
  const take = (part: keyof typeof parts) =>
    contrasts.filter(({ family }) => parts[part].has(family))
  const split = { train: take('train'), selection: take('selection'), final: take('final') }

  assertWorksApart(split)
  return split
}

/** Refuse parts that share a work, whatever its families are called: the answer to a pair in one
 *  part would be the answer to a pair in the other. */
export function assertWorksApart(
  parts: Readonly<Record<string, readonly Contrast<unknown>[]>>,
): void {
  const homes = new Map<string, { part: string; family: string }>()
  for (const [part, members] of Object.entries(parts)) {
    for (const { family, A, B } of members) {
      for (const work of [A, B]) {
        const digest = hashCanonical(work)
        const home = homes.get(digest)
        if (home && home.part !== part) {
          throw new ValidationError(
            `contrasts: families '${home.family}' and '${family}' share work ${digest} across ${home.part} and ${part}; give them one family`,
          )
        }
        homes.set(digest, { part, family })
      }
    }
  }
}

/** Same work, one fact changed that quality does not depend on: the right answer is a tie. */
export function invariantContrast<T>(input: {
  id: string
  family: string
  question: string
  work: T
  vary: (work: T) => T
  observedAt: string
}): Contrast<T> {
  const { work, vary, ...rest } = input
  const varied = vary(work)
  if (hashCanonical(varied) === hashCanonical(work)) {
    throw new ValidationError(`invariantContrast '${input.id}': vary changed nothing`)
  }
  return {
    ...rest,
    A: work,
    B: varied,
    outcome: 'tie',
    authority: { kind: 'constructed', id: 'invariant' },
  }
}

function pairDigest({ id, question, A, B }: ContrastScenario<unknown>): string {
  return hashCanonical([id, question, A, B])
}

export function isSide(pick: ContrastPick): pick is 'A' | 'B' {
  return pick === 'A' || pick === 'B'
}

export function otherSide(pick: ContrastPick): ContrastPick {
  return pick === 'A' ? 'B' : pick === 'B' ? 'A' : pick
}

/** P(A is better) as the reader stated it. An answer that contradicts itself is no reading. */
export function statedProbability({ pick, pA }: ContrastVote): number {
  if (!CONTRAST_PICKS.includes(pick)) {
    throw new ValidationError(`'${String(pick)}' is not a contrast pick`)
  }
  if (!isSide(pick)) return 0.5
  if (pA === undefined || !(pick === 'A' ? pA >= 0.5 && pA <= 1 : pA >= 0 && pA <= 0.5)) {
    throw new ValidationError(
      `contrast vote picks ${pick} and states ${pA === undefined ? 'no probability' : `a probability of ${pA}`} that A is better`,
    )
  }
  return pA
}
