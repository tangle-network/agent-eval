/**
 * Is a rubric right, and does improving it help? Answered from attempts at the same task whose
 * independent outcomes differ, without running an agent: `contrastsFromAttempts` makes the pairs
 * and `rubricComparison` compares ways of improving the rubric on families none of them saw.
 */

import { ValidationError } from '../errors'
import type { EvaluationClaim } from '../experiment/claim'
import { compareCodeUnits, hashCanonical, jsonDocument } from '../ledger-core/canonical'
import {
  assertWorksApart,
  type Contrast,
  type ContrastReading,
  type ContrastScenario,
  type ContrastVote,
  contrastCases,
  readBothOrders,
} from '../meta-eval/contrasts'
import type { CompareOptimizationMethodsOptions } from './presets/compare-optimization-methods'
import type { DispatchContext, MutableSurface } from './types'

/** Scores closer than this differ by arithmetic, not by work. */
const ROUNDING = 1e-9

/** One attempt at a task, and what an independent instrument found it to be worth. */
export interface OutcomeAttempt<A> {
  id: string
  taskId: string
  /** Independent unit the task belongs to. */
  family: string
  /** Null: the attempt left no work. Read as its JSON form, which is all that storage keeps. */
  artifact: A | null
  /** Null: not observed. Never a zero. */
  outcome: number | null
  /** Whether the run ended cleanly. Reported with every drop and never a reason for one: work
   *  that outlived a failed run counts, or learning would favor healthy infrastructure. */
  settled: boolean
}

export interface UnusableAttempt {
  id: string
  /** `artifact`: the attempt left no work. `not-json`: it left work that has no JSON form. */
  stage: 'artifact' | 'not-json' | 'outcome' | 'no-difference' | 'not-selected'
  settled: boolean
}

/** Two attempts at one task whose outcomes differ, as a selection rule sees them. */
export interface ContrastPair {
  ids: [string, string]
  taskId: string
  family: string
  gap: number
}

/** Which eligible pairs to learn from, by position. */
export type SelectContrastPairs = (pairs: readonly ContrastPair[]) => readonly number[]

/**
 * Same-task attempts whose independent outcomes differ, as contrasts. Every attempt that enters
 * no contrast is returned with the stage that dropped it. By default each family gives the same
 * number of pairs, so a family with many attempts cannot outweigh the others.
 */
export function contrastsFromAttempts<A>(input: {
  attempts: readonly OutcomeAttempt<A>[]
  /** All a reader is told about the task, so it must state what the work was for. */
  question: (taskId: string) => string
  authority: Contrast<A>['authority']
  observedAt: string
  /** Smallest outcome difference that counts as one. */
  minGap: number
  select?: SelectContrastPairs
}): { contrasts: Contrast<A>[]; unusable: UnusableAttempt[] } {
  const { attempts, minGap, select = evenAcrossFamilies } = input
  if (!(Number.isFinite(minGap) && minGap > 0)) {
    throw new ValidationError(`contrastsFromAttempts: minGap must be positive, got ${minGap}`)
  }
  type Usable = OutcomeAttempt<A> & { artifact: A; outcome: number; digest: string }
  const stages = new Map<string, UnusableAttempt['stage']>()
  const tasks = new Map<string, Usable[]>()
  const families = new Map<string, string>()
  for (const attempt of attempts) {
    const { id, taskId, family, artifact, outcome } = attempt
    if (stages.has(id))
      throw new ValidationError(`contrastsFromAttempts: duplicate attempt '${id}'`)
    if ((families.get(taskId) ?? family) !== family) {
      throw new ValidationError(`contrastsFromAttempts: task '${taskId}' has two families`)
    }
    families.set(taskId, family)
    const work = artifact === null ? undefined : workOf(artifact)
    if (artifact === null) stages.set(id, 'artifact')
    else if (work === undefined) stages.set(id, 'not-json')
    else if (outcome === null || !Number.isFinite(outcome)) stages.set(id, 'outcome')
    else {
      stages.set(id, 'no-difference')
      const usable = tasks.get(taskId) ?? []
      usable.push({ ...attempt, ...work, outcome })
      tasks.set(taskId, usable)
    }
  }

  const eligible: Array<ContrastPair & { A: Usable; B: Usable }> = []
  for (const [taskId, usable] of tasks) {
    // Sides follow the attempt ids, so neither position nor id says which attempt did better.
    usable.sort((a, b) => compareCodeUnits(a.id, b.id))
    usable.forEach((A, index) => {
      for (const B of usable.slice(index + 1)) {
        const gap = Math.abs(A.outcome - B.outcome)
        // Scores such as 0.9 and 0.8 differ by a hair less than 0.1.
        if (gap < minGap - ROUNDING || A.digest === B.digest) continue
        eligible.push({ ids: [A.id, B.id], taskId, family: A.family, gap, A, B })
        stages.set(A.id, 'not-selected')
        stages.set(B.id, 'not-selected')
      }
    })
  }

  const chosen = select(
    eligible.map(({ ids, taskId, family, gap }) => ({ ids: [...ids], taskId, family, gap })),
  )
  if (new Set(chosen).size !== chosen.length || chosen.some((index) => !eligible[index])) {
    throw new ValidationError('contrastsFromAttempts: select must return distinct pair positions')
  }
  const contrasts = chosen.map((index): Contrast<A> => {
    const { ids, taskId, family, A, B } = eligible[index]!
    for (const id of ids) stages.delete(id)
    return {
      id: hashCanonical(ids).slice('sha256:'.length, 'sha256:'.length + 32),
      question: input.question(taskId),
      family,
      A: A.artifact,
      B: B.artifact,
      outcome: A.outcome > B.outcome ? 'A' : 'B',
      authority: input.authority,
      observedAt: input.observedAt,
    }
  })
  return {
    contrasts,
    unusable: attempts.flatMap(({ id, settled }) => {
      const stage = stages.get(id)
      return stage ? [{ id, stage, settled }] : []
    }),
  }
}

/** Equal pairs per family; within one, every task before a second pair, widest gaps first. */
const evenAcrossFamilies: SelectContrastPairs = (pairs) => {
  const place = new Map<number, number>()
  const seen = new Map<string, number>()
  const families = new Map<string, number[]>()
  const widest = pairs
    .map((_, index) => index)
    .sort((a, b) => pairs[b]!.gap - pairs[a]!.gap || a - b)
  for (const index of widest) {
    const { taskId, family } = pairs[index]!
    const earlier = seen.get(taskId) ?? 0
    seen.set(taskId, earlier + 1)
    place.set(index, earlier)
    families.set(family, [...(families.get(family) ?? []), index])
  }
  const each = Math.min(...[...families.values()].map(({ length }) => length))
  return [...families.values()].flatMap((members) =>
    // The sort is stable, so pairs with the same place keep the widest first.
    members.sort((a, b) => place.get(a)! - place.get(b)!).slice(0, each),
  )
}

/** Answers a pair under one rubric. */
export type RubricReader<A> = (
  rubric: MutableSurface,
  shown: { question: string; A: A; B: A },
  ctx: DispatchContext,
) => Promise<ContrastVote>

/**
 * Compare ways of improving a rubric with `compareOptimizationMethods`: the rubric is the
 * surface, contrasts are the cases and `family` is the independent unit. Spread the result into
 * its options; `excluded` lists contrasts without a usable outcome. The judge holds every answer,
 * so a work in `final` that also teaches is refused, under any family name.
 */
export function rubricComparison<A>(input: {
  contrasts: {
    train: readonly Contrast<A>[]
    selection: readonly Contrast<A>[]
    final: readonly Contrast<A>[]
  }
  read: RubricReader<A>
  seed: string
  population: EvaluationClaim['population']
}): Pick<
  CompareOptimizationMethodsOptions<ContrastScenario<A>, ContrastReading>,
  | 'trainScenarios'
  | 'selectionScenarios'
  | 'testScenarios'
  | 'dispatchWithSurface'
  | 'judges'
  | 'claim'
> & { excluded: ReturnType<typeof contrastCases<A>>['excluded'] } {
  const { train, selection, final } = input.contrasts
  assertWorksApart({ 'train or selection': [...train, ...selection], final })
  const { scenarios, judge, excluded } = contrastCases([...train, ...selection, ...final], input)
  const part = (contrasts: readonly Contrast<A>[]) => {
    const ids = new Set(contrasts.map(({ id }) => id))
    return scenarios.filter(({ id }) => ids.has(id))
  }
  return {
    trainScenarios: part(train),
    selectionScenarios: part(selection),
    testScenarios: part(final),
    dispatchWithSurface: (rubric, scenario, ctx) =>
      readBothOrders(
        (shown, readCtx) => input.read(structuredClone(rubric), shown, readCtx),
        scenario,
        ctx,
      ),
    judges: [judge],
    claim: {
      use: 'comparison',
      population: input.population,
      samplingFrame: 'the families of the supplied contrasts',
      independentUnit: 'family',
      generalization: 'new-units',
    },
    excluded,
  }
}

/** A work as storage keeps it: a field set to `undefined` is no field. */
function workOf<A>(artifact: A): { artifact: A; digest: string } | undefined {
  try {
    const document = jsonDocument(artifact) as A
    return { artifact: document, digest: hashCanonical(document) }
  } catch {
    // A class instance or a cut character has no JSON form a reader could be shown.
    return undefined
  }
}
