/**
 * The rubric teaches, the outcome decides.
 *
 * A rubric that guides a search is itself fallible: agents learn to satisfy it without doing
 * better work. This module improves the rubric and the agent in turn, from attempts at the same
 * task whose independent outcomes differ. The learning rubric scores the agent search; only the
 * caller's independent judges accept an agent, and only pairs from families the rubric was not
 * fitted on accept a rubric.
 */

import { join } from 'node:path'
import type { CostLedgerHandle } from '../cost-ledger'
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
import { meanOrZero } from '../statistics/mean'
import { judgeVersionFor } from './campaign-manifest'
import { withUncapturedAgentSpend } from './cell-aggregates'
import { readAttempts } from './checkpoints'
import { assertCompleteCampaign, campaignCoverage, judgeScoreProblems } from './coverage'
import { aggregatePairedHoldout, pairHoldout } from './gates/statistical-heldout'
import { captureJudge } from './judge-snapshot'
import {
  type ComparisonCost,
  combineComparisonCosts,
  costFromLedgerSummary,
  createMethodCostScope,
} from './optimization-cost'
import {
  executeOptimizationMethod,
  type OptimizationMethod,
  type OptimizationMethodInput,
  type OptimizationMethodRunOptions,
} from './optimization-method'
import { sequentialOptimizationMethod } from './optimization-method-composition'
import type { CompareOptimizationMethodsOptions } from './presets/compare-optimization-methods'
import { runCampaign } from './run-campaign'
import { resolveRunDir } from './run-dir'
import { projectCampaignCellQuality } from './run-record'
import { type CampaignStorage, fsCampaignStorage } from './storage'
import { surfaceContentHash, surfaceDispatchRef, surfaceHash } from './surface-identity'
import type {
  CampaignResult,
  DispatchContext,
  JudgeConfig,
  JudgeScore,
  MutableSurface,
  Scenario,
} from './types'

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
    dispatchWithSurface: readsUnder(input.read),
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

function readsUnder<A>(read: RubricReader<A>) {
  return (rubric: MutableSurface, scenario: ContrastScenario<A>, ctx: DispatchContext) =>
    readBothOrders((shown, readCtx) => read(structuredClone(rubric), shown, readCtx), scenario, ctx)
}

/** How a rubric read pairs, averaged over families. `correct` and `answered` say how it orders
 *  them and decide what the rubric may do. A pair that went unread counts as no side taken for the
 *  rubric in force and as a wrong answer for a new one. `composite` is the proper score of its
 *  stated confidence over the pairs it read, and is reported only: a reader can order well and
 *  still overstate how sure it is. */
export interface ContrastFit {
  composite: number
  /** Share of picks that match the outcome. */
  correct: number
  /** Share of picks that took a side. */
  answered: number
}

/** How much of a planned comparison was scored. `after` is null when there was nothing to compare
 *  with. */
export interface ComparisonCoverage {
  planned: number
  /** A new agent with a gap is refused, and for a new rubric each gap is a wrong answer. The agent
   *  in force has none, or the run stops. */
  unscored: { before: number; after: number | null }
  /** Planned attempts that ran more than once, in this run or an earlier one. A repeat replaces a
   *  failure, so an agent that often fails scores as if it did not. Null: storage cannot list. */
  retried: { before: number; after: number | null } | null
}

export interface ContrastEvidence {
  pairs: number
  families: number
  unusable: Record<UnusableAttempt['stage'], number>
}

/** One decision about the rubric. Round 0 is the rubric the caller supplied. */
export interface RubricRevision {
  kind: 'rubric'
  round: number
  /** The rubric considered, and the one in force before it. */
  sha256: string
  rubric: MutableSurface
  previous: string | null
  kept: boolean
  reason: string
  /** Null: it read no pair. `before` is the rubric in force. */
  selection: {
    before: ContrastFit | null
    after: ContrastFit | null
    families: number
    /** Null: there was no pair to read. */
    coverage: ComparisonCoverage | null
  }
  /** Null: not run, because the rubric had already been refused or none were given. */
  controls: { passed: number; failed: string[] } | null
  /** Null: not gathered. A frozen rubric is not fitted, so it has no train evidence. */
  evidence: { train: ContrastEvidence | null; selection: ContrastEvidence } | null
}

/** One decision about the agent, taken by the independent judges. */
export interface AgentRevision {
  kind: 'agent'
  round: number
  sha256: string
  previous: string
  /** The rubric that guided the search for it. */
  rubric: string
  accepted: boolean
  reason: string
  /** Mean independent score over families. Null: not scored on every planned attempt. */
  outcome: {
    before: number | null
    after: number | null
    families: number
    /** Null: the agent was not measured. */
    coverage: ComparisonCoverage | null
  }
}

export interface LearnedRubricMethodOptions<S extends Scenario, A> {
  name: string
  /** Exact revision of the reader, the rubric judge and the models behind them. */
  executionRef: string
  rubric: MutableSurface
  /** Scores one work under a rubric. This is what the agent search sees. */
  judgeWith: (rubric: MutableSurface) => JudgeConfig<A, S>
  /** Answers a pair under a rubric, as `judgeWith` would. This is what tests the rubric. */
  readWith: RubricReader<A>
  /** All a reader is told about the task. */
  question: (scenario: S) => string
  familyOf: (scenario: S) => string
  /** Names the task of a case, so that a final case cannot ask what a train or selection case
   *  asked. Default `question`. Set it when different tasks get the same question. */
  taskKey?: (scenario: S) => string
  minGap: number
  select?: SelectContrastPairs
  /** Null keeps the rubric frozen: the control arm, under the same rules. */
  rubricMethod: OptimizationMethod<ContrastScenario<A>, ContrastReading> | null
  agentMethod: OptimizationMethod<S, A>
  /** Pairs whose answer is known by construction. A rubric that gets one wrong is refused. */
  controls?: readonly Contrast<A>[]
  /** Default 2. */
  rounds?: number
  /** Fresh attempts per case for each agent measured. Default 3. */
  attempts?: number
}

const DECISIONS = 'learned-rubric.jsonl'

/**
 * An optimization method that improves an agent against a rubric while improving the rubric
 * against independent outcomes. Each round:
 *
 * 1. attempts by every agent measured so far, refused ones included, become contrasts;
 * 2. `rubricMethod` fits the rubric on train families, and the result is kept only when it orders
 *    the pairs from the selection families better, is right about more of them than it is wrong
 *    about, does no worse on the pairs the rubric in force read, and passes every control. A pair
 *    it could not read counts as wrong. Without a pair that both read it is refused, unless it
 *    read every pair and no answer under the one in force can be read;
 * 3. `agentMethod` improves the agent with the kept rubric as its only judge;
 * 4. the independent judges accept the new agent only when it scores better on selection cases.
 *    A tie is no evidence, and accepting one would leave the choice to the rubric. A new agent
 *    with an unscored attempt is refused. No agent can win against one in force that has a gap
 *    after its retries, so that stops the run with an error; resuming repeats what failed.
 *
 * A refused agent is the strongest lesson available: work the rubric preferred and the outcome did
 * not. Its attempts join the evidence of the next round. A rubric that is right about no more
 * selection pairs than it is wrong about does not steer a search, frozen or not.
 *
 * Every decision is written to `<runDir>/learned-rubric.jsonl`. The rules inside the loop are
 * selection, not a claim: compare this method on unseen families with `compareOptimizationMethods`.
 *
 * Not exported from the package: no run has shown yet that a learned rubric orders unseen work
 * better than a plain one (#1663). `examples/learned-rubric/README.md` holds the rules in full.
 */
export function learnedRubricMethod<S extends Scenario, A>(
  options: LearnedRubricMethodOptions<S, A>,
): OptimizationMethod<S, A> {
  const { name, agentMethod, executionRef, controls = [], rounds = 2, attempts = 3 } = options
  if (!name.trim() || name.trim() !== name || !executionRef.trim()) {
    throw new ValidationError('learnedRubricMethod: needs a trimmed name and an executionRef')
  }
  for (const [key, value] of Object.entries({ rounds, attempts })) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new ValidationError(`learnedRubricMethod: ${key} must be a positive integer`)
    }
  }
  const undecided = controls.find(({ outcome }) => outcome === null || outcome === 'unsure')
  if (undecided) {
    throw new ValidationError(`learnedRubricMethod: control '${undecided.id}' has no known answer`)
  }
  return {
    name,
    ...(agentMethod.ownsArtifactDescription ? { ownsArtifactDescription: true } : {}),
    requiresNewUnits: true,
    taskKeys: [options.taskKey ?? options.question],
    optimize(given) {
      const input = { ...given, runDir: resolveRunDir(given.runDir, given.runOptions.repo) }
      const stages = coImprovementStages({ ...options, controls, attempts }, input)
      return sequentialOptimizationMethod({
        name,
        methods: Array.from({ length: rounds }, (_, index) => stages(index + 1)).flat(),
      }).optimize(input)
    },
  }
}

/** The stages of one round over state shared by the rounds of one run. */
function coImprovementStages<S extends Scenario, A>(
  options: LearnedRubricMethodOptions<S, A> & {
    controls: readonly Contrast<A>[]
    attempts: number
  },
  input: OptimizationMethodInput<S, A>,
): (round: number) => OptimizationMethod<S, A>[] {
  const { rubricMethod, agentMethod, executionRef, familyOf } = options
  const storage = input.runOptions.storage ?? fsCampaignStorage()
  const cases = { train: input.trainScenarios, selection: input.selectionScenarios }
  type Split = keyof typeof cases
  const families = {
    train: new Map(cases.train.map((scenario) => [scenario.id, familyOf(scenario)])),
    selection: new Map(cases.selection.map((scenario) => [scenario.id, familyOf(scenario)])),
  }
  const scenarioById = new Map(
    [...cases.train, ...cases.selection].map((scenario) => [scenario.id, scenario]),
  )
  const taught = new Set(families.train.values())
  for (const family of families.selection.values()) {
    if (taught.has(family)) {
      throw new ValidationError(
        `learnedRubricMethod: family '${family}' has both train and selection cases; a rubric must be tested on families it was not fitted on`,
      )
    }
  }
  const judges = input.judges.map(throwsWhenFailed)
  const readRef = JSON.stringify([input.runOptions.dispatchRef ?? null, options.name, executionRef])
  const readOptions = readerRunOptions<S, A>(input.runOptions, readRef)
  const authority = {
    kind: 'checker',
    id: judges.map((judge) => `${judge.name}@${judgeVersionFor(judge)}`).join('+'),
  } as const

  // State of the run. Decisions are rewritten whole, so a resumed run leaves the same file.
  let rubric = options.rubric
  let steers = true
  let inForce = input.baselineSurface
  const decisions: Array<RubricRevision | AgentRevision> = []
  const agents = new Map([[surfaceHash(input.baselineSurface), input.baselineSurface]])
  const measured = new Map<string, CampaignResult<A, S>>()
  const record = (decision: RubricRevision | AgentRevision) => {
    decisions.push(decision)
    storage.ensureDir(input.runDir)
    storage.write(
      join(input.runDir, DECISIONS),
      decisions.map((row) => `${JSON.stringify(row)}\n`).join(''),
    )
  }
  record({
    kind: 'rubric',
    round: 0,
    sha256: surfaceContentHash(rubric),
    rubric,
    previous: null,
    kept: true,
    reason: 'the rubric supplied',
    selection: { before: null, after: null, families: 0, coverage: null },
    controls: null,
    evidence: null,
  })

  /** One agent's fresh attempts under the independent judges, paid for by the first stage to ask. */
  const measure = async (surface: MutableSurface, split: Split, spend: StageSpend) => {
    const place = join('attempts', surfaceHash(surface), split)
    const known = measured.get(place)
    if (known) return known
    const ran = await runCampaign<S, A>({
      ...input.runOptions,
      scenarios: cases[split].map((scenario) => structuredClone(scenario)),
      judges,
      dispatch: (scenario, ctx) =>
        input.dispatchWithSurface(structuredClone(surface), scenario, ctx),
      dispatchRef: surfaceDispatchRef(surface, input.runOptions.dispatchRef),
      seed: input.seed,
      reps: options.attempts,
      runDir: join(input.runDir, place),
      costLedger: spend.ledger,
    })
    const campaign = asStored(ran, input.runOptions.signal)
    measured.set(place, campaign)
    return spend.ran(place, campaign)
  }

  const contrastsOf = async (split: Split, spend: StageSpend) => {
    const attempts: OutcomeAttempt<A>[] = []
    for (const [hash, surface] of agents) {
      const { cells } = await measure(surface, split, spend)
      for (const cell of cells) {
        attempts.push({
          id: `${hash}/${cell.cellId}`,
          taskId: cell.scenarioId,
          family: families[split].get(cell.scenarioId)!,
          artifact: cell.artifact,
          outcome: projectCampaignCellQuality(cell).score ?? null,
          settled: cell.error === undefined,
        })
      }
    }
    const { contrasts, unusable } = contrastsFromAttempts({
      attempts,
      question: (taskId) => options.question(scenarioById.get(taskId)!),
      authority,
      observedAt: (input.runOptions.now?.() ?? new Date()).toISOString(),
      minGap: options.minGap,
      ...(options.select ? { select: options.select } : {}),
    })
    const evidence: ContrastEvidence = {
      pairs: contrasts.length,
      families: new Set(contrasts.map(({ family }) => family)).size,
      unusable: {
        artifact: 0,
        'not-json': 0,
        outcome: 0,
        'no-difference': 0,
        'not-selected': 0,
      },
    }
    for (const { stage } of unusable) evidence.unusable[stage] += 1
    return { contrasts, evidence }
  }

  /** Fit a rubric on some train families and choose among candidates on the others. */
  const fit = async (
    method: NonNullable<typeof rubricMethod>,
    contrasts: readonly Contrast<A>[],
    stage: OptimizationMethodInput<S, A>,
  ) => {
    const order = [...new Set(contrasts.map(({ family }) => family))].sort((a, b) =>
      compareCodeUnits(hashCanonical([input.seed, a]), hashCanonical([input.seed, b])),
    )
    const choosing = new Set(order.slice(0, Math.max(1, Math.floor(order.length / 4))))
    const parts = rubricComparison<A>({
      contrasts: {
        train: contrasts.filter(({ family }) => !choosing.has(family)),
        selection: contrasts.filter(({ family }) => choosing.has(family)),
        final: [],
      },
      read: options.readWith,
      seed: String(input.seed),
      population: { id: 'train', description: 'contrasts of one round' },
    })
    // The outer task's hooks (artifact description, method wrapper, surface projection) are typed
    // to the agent's cases and stay with the agent's method.
    return executeOptimizationMethod({
      method,
      input: {
        baselineSurface: rubric,
        trainScenarios: parts.trainScenarios,
        selectionScenarios: parts.selectionScenarios,
        dispatchWithSurface: parts.dispatchWithSurface,
        judges: parts.judges,
        runDir: searchDir(join(stage.runDir, 'rubric-method'), [
          readRef,
          surfaceContentHash(rubric),
          ...parts.judges.map(judgeVersionFor),
        ]),
        seed: input.seed,
        runOptions: readOptions,
        costLedger: stage.costLedger,
      },
      storage,
    })
  }

  const readPairs = async (
    surface: MutableSurface,
    contrasts: readonly Contrast<A>[],
    place: string,
    spend: StageSpend,
  ) => {
    const { scenarios, judge } = contrastCases(contrasts, { seed: String(input.seed) })
    const runDir = join(place, surfaceHash(surface))
    const campaign = await runCampaign<ContrastScenario<A>, ContrastReading>({
      ...readOptions,
      scenarios,
      judges: [judge],
      dispatch: (scenario, ctx) => readsUnder(options.readWith)(surface, scenario, ctx),
      dispatchRef: surfaceDispatchRef(surface, readRef),
      seed: input.seed,
      runDir,
      costLedger: spend.ledger,
    })
    return spend.ran(runDir, asStored(campaign, input.runOptions.signal))
  }

  /** Controls of each authority kind are read apart, as `contrastCases` requires. */
  const checkControls = async (surface: MutableSurface, place: string, spend: StageSpend) => {
    if (options.controls.length === 0) return null
    const failed: string[] = []
    for (const kind of new Set(options.controls.map(({ authority: { kind } }) => kind))) {
      const controls = options.controls.filter(({ authority }) => authority.kind === kind)
      const { cells } = await readPairs(surface, controls, join(place, kind), spend)
      for (const { id, outcome } of controls) {
        const readings = cells.filter(({ scenarioId }) => scenarioId === id)
        const right =
          readings.length > 0 &&
          readings.every((cell) => {
            const [score] = Object.values(projectCampaignCellQuality(cell).successfulJudgeScores)
            // Where neither side is better, any answer that takes no side is right.
            return outcome === 'A' || outcome === 'B'
              ? score?.dimensions.correct === 1
              : score?.dimensions.answered === 0
          })
        if (!right) failed.push(id)
      }
    }
    return { passed: options.controls.length - failed.length, failed }
  }

  const learn = (round: number): OptimizationMethod<S, A> => ({
    name: `round ${round}: rubric`,
    async optimize(stage) {
      const started = Date.now()
      const spend = stageSpend(stage, `round ${round}: rubric`)
      assertCompleteCampaign(
        await measure(stage.baselineSurface, 'selection', spend),
        cases.selection,
        options.attempts,
        true,
        'learnedRubricMethod: the agent in force on selection cases',
        `Run again with the runDir you passed to the comparison or selfImprove to repeat only the failed attempts; any other one pays for all of them again. This method keeps its part of that runDir in '${input.runDir}'.`,
      )
      const train = rubricMethod ? await contrastsOf('train', spend) : undefined
      const selection = await contrastsOf('selection', spend)
      const place = join(stage.runDir, 'readings')
      const pairFamilies = new Map(selection.contrasts.map(({ id, family }) => [id, family]))
      let current = selection.contrasts.length
        ? await readPairs(rubric, selection.contrasts, place, spend)
        : undefined

      let candidate = rubric
      let provenance: Awaited<ReturnType<typeof fit>>['selected']['provenance']
      let controls: RubricRevision['controls'] = null
      let refusal: string | undefined
      let read: typeof current

      if (!rubricMethod || !train) refusal = 'the rubric is frozen'
      else if (!current)
        refusal = 'no attempts at one selection task differ, so nothing can test a rubric'
      else if (train.evidence.families < 2)
        refusal = `train attempts differ in ${train.evidence.families} families; fitting needs 2`
      else {
        const fitted = await fit(rubricMethod, train.contrasts, stage)
        spend.paid('rubric method', fitted.cost)
        candidate = fitted.selected.winnerSurface
        provenance = fitted.selected.provenance
        if (surfaceContentHash(candidate) === surfaceContentHash(rubric)) {
          refusal = 'the rubric method returned the rubric in force'
        } else {
          read = await readPairs(candidate, selection.contrasts, place, spend)
        }
      }

      // An outage may be over by now. A finished reading comes from the directory, so only pairs
      // that went unread are paid for again. Without `resumable` nothing was kept to read from.
      if (current && !coverageFor(current).complete && input.runOptions.resumable !== false) {
        current = await readPairs(rubric, selection.contrasts, place, spend)
      }
      const coverage = current ? coverageOf(storage, current, read) : null
      const before = current ? fitOf(current, pairFamilies, NO_SIDE) : null
      const after = read ? fitOf(read, pairFamilies, WRONG) : null
      let unreadable = false
      if (current && read) {
        let doubt: string | undefined
        if (before === null && coverageFor(read).complete) {
          const askedTwice = input.runOptions.resumable !== false
          doubt = whyMaybeOutage(current, read, spend.ledger, askedTwice)
          unreadable = doubt === undefined
        }
        refusal =
          whyNotBetter(before, after) ??
          (unreadable ? undefined : whyWorseOnShared(current, read, pairFamilies, doubt))
        if (refusal === undefined) {
          controls = await checkControls(candidate, join(stage.runDir, 'controls'), spend)
          if (controls?.failed.length) refusal = `it fails ${controls.failed.length} controls`
        }
      }

      const kept = refusal === undefined
      const praise = unreadable
        ? 'it is right about more pairs from unseen families than it is wrong about'
        : 'it orders pairs from unseen families better'
      record({
        kind: 'rubric',
        round,
        sha256: surfaceContentHash(candidate),
        rubric: candidate,
        previous: surfaceContentHash(rubric),
        kept,
        reason: `${refusal ?? praise}${unreadable ? UNCOMPARED : ''}${unread(coverage)}`,
        selection: { before, after, families: selection.evidence.families, coverage },
        controls,
        evidence: { train: train?.evidence ?? null, selection: selection.evidence },
      })
      if (kept) rubric = candidate
      // Untested means there was no pair to read. Failing to read them is not that.
      steers = !current || leads(kept ? after : before)
      return {
        winnerSurface: stage.baselineSurface,
        cost: spend.total(),
        durationMs: Date.now() - started,
        ...(provenance ? { provenance } : {}),
      }
    },
  })

  /** The agent's own method, unchanged except that the kept rubric is the only judge it sees. */
  const guided: OptimizationMethod<S, A> = {
    ...agentMethod,
    optimize: async (stage) => {
      // A method may edit the surface it is given, and the outcome compares with what was in force.
      inForce = structuredClone(stage.baselineSurface)
      if (!steers) {
        return { winnerSurface: stage.baselineSurface, cost: combineComparisonCosts([]) }
      }
      const judge = throwsWhenFailed(captureJudge(options.judgeWith(structuredClone(rubric))))
      // The rubric and the model behind a judge usually live in what it closes over, which its own
      // version cannot see.
      const judgeVersion = [
        judgeVersionFor(judge),
        executionRef,
        `rubric:${surfaceContentHash(rubric)}`,
      ].join('/')
      return agentMethod.optimize({
        ...stage,
        judges: [{ ...judge, judgeVersion }],
        runDir: searchDir(stage.runDir, [
          judge.name,
          judgeVersion,
          surfaceContentHash(stage.baselineSurface),
        ]),
      })
    },
  }

  const accept = (round: number): OptimizationMethod<S, A> => ({
    name: `round ${round}: outcome`,
    async optimize(stage) {
      const incumbent = inForce
      const candidate = stage.baselineSurface
      const spend = stageSpend(stage, `round ${round}: outcome`)
      const changed = surfaceContentHash(candidate) !== surfaceContentHash(incumbent)
      const outcome: AgentRevision['outcome'] = {
        before: null,
        after: null,
        families: 0,
        coverage: null,
      }
      let refusal: string | undefined
      if (!steers)
        refusal =
          'not searched: the rubric is right about no more selection pairs than it is wrong about'
      else if (!changed) refusal = 'the agent method returned the agent in force'
      else {
        agents.set(surfaceHash(candidate), candidate)
        const old = await measure(incumbent, 'selection', spend)
        const fresh = await measure(candidate, 'selection', spend)
        const score = ({ composite }: JudgeScore) => composite
        outcome.coverage = coverageOf(storage, old, fresh)
        const gap = whyIncomplete(outcome.coverage)
        outcome.families = new Set(families.selection.values()).size
        outcome.before = familyMean(scoresOf(old), families.selection, score)
        outcome.after = gap ? null : familyMean(scoresOf(fresh), families.selection, score)
        refusal =
          gap ??
          (outcome.after! <= outcome.before! + ROUNDING
            ? 'the independent judges scored it no better'
            : undefined)
      }
      const accepted = refusal === undefined
      record({
        kind: 'agent',
        round,
        sha256: surfaceContentHash(candidate),
        previous: surfaceContentHash(incumbent),
        rubric: surfaceContentHash(rubric),
        accepted,
        reason: `${refusal ?? 'the independent judges scored it better'}${repeats(outcome.coverage)}`,
        outcome,
      })
      return { winnerSurface: accepted ? candidate : incumbent, cost: spend.total() }
    },
  })

  return (round) => [learn(round), guided, accept(round)]
}

/** A finished search is reopened from its directory, and its ledger does not name the judge or the
 *  pairs it ran on. Each set of them gets its own, so a changed one searches again. */
function searchDir(place: string, identity: readonly string[]): string {
  const digest = hashCanonical(identity).slice('sha256:'.length, 'sha256:'.length + 16)
  return join(place, `search-${digest}`)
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

/** A campaign that ran holds live values and one that resumed holds stored ones. Both are read as
 *  stored, so the same attempts teach the same thing. One its owner cancelled holds only the cells
 *  that settled, which is no measurement. */
function asStored<A, S extends Scenario>(
  campaign: CampaignResult<A, S>,
  signal: AbortSignal | undefined,
): CampaignResult<A, S> {
  signal?.throwIfAborted()
  return { ...campaign, cells: JSON.parse(JSON.stringify(campaign.cells)) }
}

/** How far a rubric's right picks exceed its wrong ones. Taking no side counts for neither. */
function lead({ correct, answered }: ContrastFit): number {
  return 2 * correct - answered
}

/** Whether its readings speak for a rubric. One that could read no pair has none that do. */
function leads(fit: ContrastFit | null): boolean {
  return fit !== null && lead(fit) > ROUNDING
}

function whyNotBetter(before: ContrastFit | null, after: ContrastFit | null): string | undefined {
  if (after === null || !leads(after))
    return 'it is right about no more pairs than it is wrong about'
  return before && lead(after) <= lead(before) + ROUNDING
    ? 'it orders selection pairs no better'
    : undefined
}

/** Said beside a decision that no reading under the rubric in force took part in. */
const UNCOMPARED =
  '; there was no comparison with the rubric in force: none of its paid answers held a vote'

/** Asked when the rubric in force read no pair and the new one read every pair. Undefined: no
 *  answer under the rubric in force can be read, so it could never lose a comparison. Otherwise
 *  why it may have been an outage.
 *
 *  The new one must have been read between two readings of the one in force, so that one outage
 *  cannot spare it: that takes a second reading, and no reading of the new one from an earlier run.
 *  Then the receipts decide. A call that was refused, cancelled or over budget leaves none, or one
 *  with an error, so the last attempt at every pair must hold two paid answers or more, for its two
 *  orders, and no failed call. This assumes one call per vote: with more, two answers of one order
 *  could hide a refused call of the other. A reader that pays outside the ledger shows nothing. */
function whyMaybeOutage<A>(
  current: CampaignResult<ContrastReading, ContrastScenario<A>>,
  read: CampaignResult<ContrastReading, ContrastScenario<A>>,
  ledger: CostLedgerHandle,
  askedTwice: boolean,
): string | undefined {
  if (!askedTwice) return 'with resumable: false it was asked only once, perhaps during an outage'
  if (read.cells.some(({ cached }) => cached)) {
    return 'readings of the new one from an earlier run do not rule out an outage since; start again in a new runDir'
  }
  const receipts = new Map(ledger.list().map((receipt) => [receipt.callId, receipt]))
  const answered = current.cells.every(({ attempt, costCallIds = [] }) => {
    const calls = costCallIds
      .flatMap((callId) => receipts.get(callId) ?? [])
      .filter(({ tags }) => tags?.attemptNumber === String(attempt?.number))
    return calls.length >= 2 && calls.every(({ error }) => error === undefined)
  })
  return answered ? undefined : 'its receipts do not rule out an outage'
}

/** A pair the rubric in force could not read lowers the lead to beat. That alone would let an
 *  outage replace a good rubric, so the new one must hold its own on the pairs that one read, and
 *  one of them at least must have been read by both. */
function whyWorseOnShared<A>(
  current: CampaignResult<ContrastReading, ContrastScenario<A>>,
  read: CampaignResult<ContrastReading, ContrastScenario<A>>,
  families: ReadonlyMap<string, string>,
  doubt: string | undefined,
): string | undefined {
  const known = new Set(coverageFor(current).scorableCellIds)
  if (!coverageFor(read).scorableCellIds.some((cellId) => known.has(cellId))) {
    const refusal = 'no pair was read under both rubrics, so nothing compares them'
    return doubt ? `${refusal}; the one in force read none, and ${doubt}` : refusal
  }
  const asked = new Map([...scoresOf(read, WRONG)].filter(([cellId]) => known.has(cellId)))
  const leadOf = ({ dimensions }: JudgeScore) => 2 * dimensions.correct! - dimensions.answered!
  const before = familyMean(scoresOf(current), families, leadOf)!
  const after = familyMean(asked, families, leadOf)!
  return after < before - ROUNDING
    ? 'it orders the pairs that the rubric in force read worse'
    : undefined
}

function whyIncomplete({ planned, unscored }: ComparisonCoverage): string | undefined {
  if (!unscored.after) return undefined
  return `not compared: ${unscored.after} of ${planned} planned attempts have no score under the new one`
}

/** Said beside a decision about a rubric, because these count against it like wrong answers. */
function unread(coverage: ComparisonCoverage | null): string {
  if (!coverage?.unscored.after) return ''
  return `; ${coverage.unscored.after} of ${coverage.planned} pairs went unread under the new one and count as wrong`
}

/** Said beside a decision, because its scores leave out the failures that a repeat replaced. */
function repeats(coverage: ComparisonCoverage | null): string {
  const { before, after } = coverage?.retried ?? { before: 0, after: 0 }
  if (!before && !after) return ''
  return `; of ${coverage!.planned} attempts each, ${before} ran more than once under the one in force and ${after} under the new one`
}

/** A judge may report that it failed instead of throwing. Such a cell would be stored as done, and
 *  no retry or resume would score it. The judge measures the same, so it keeps its version. */
function throwsWhenFailed<A, S extends Scenario>(judge: JudgeConfig<A, S>): JudgeConfig<A, S> {
  return {
    ...judge,
    judgeVersion: judgeVersionFor(judge),
    async score(input) {
      const score = await judge.score(input)
      const problems = judgeScoreProblems({ [judge.name]: score })
      if (problems.length === 0) return score
      const failure = new Error([...problems, score.notes].filter(Boolean).join(': '))
      // A paid call still has to be on the ledger.
      throw score.llmCall ? Object.assign(failure, { llmCall: score.llmCall }) : failure
    },
  }
}

/** Every cell the design names, whether it failed, went unscored or never ran. */
function coverageFor<A, S extends Scenario>({ cells, scenarios, reps }: CampaignResult<A, S>) {
  return campaignCoverage(cells, scenarios, reps, true)
}

function coverageOf<A, S extends Scenario>(
  storage: CampaignStorage,
  before: CampaignResult<A, S>,
  after?: CampaignResult<A, S>,
): ComparisonCoverage {
  const unscored = (campaign: CampaignResult<A, S>) => {
    const { expectedCellIds, scorableCellIds } = coverageFor(campaign)
    return expectedCellIds.length - scorableCellIds.length
  }
  const retried = ({ runDir, manifestHash }: CampaignResult<A, S>) => {
    const runs = new Map<string, number>()
    for (const attempt of readAttempts({ runDir, storage })) {
      if (attempt.manifestHash !== manifestHash) continue
      runs.set(attempt.cellId, (runs.get(attempt.cellId) ?? 0) + 1)
    }
    return [...runs.values()].filter((count) => count > 1).length
  }
  return {
    planned: coverageFor(before).expectedCellIds.length,
    unscored: { before: unscored(before), after: after ? unscored(after) : null },
    retried: storage.list
      ? { before: retried(before), after: after ? retried(after) : null }
      : null,
  }
}

/** The judge scores of every planned cell: none for one that was not scored, or `missing`. */
function scoresOf<A, S extends Scenario>(
  campaign: CampaignResult<A, S>,
  missing?: JudgeScore,
): Map<string, Record<string, JudgeScore>> {
  const { expectedCellIds, scorableCellIds } = coverageFor(campaign)
  const scores = new Map(
    expectedCellIds.map((cellId): [string, Record<string, JudgeScore>] => [
      cellId,
      missing ? { missing } : {},
    ]),
  )
  const scorable = new Set(scorableCellIds)
  for (const cell of campaign.cells) {
    if (!scorable.has(cell.cellId)) continue
    scores.set(cell.cellId, projectCampaignCellQuality(cell).successfulJudgeScores)
  }
  return scores
}

/** Mean over families of the cells that hold scores; null when none does. */
function familyMean(
  scores: Map<string, Record<string, JudgeScore>>,
  families: ReadonlyMap<string, string>,
  value: (score: JudgeScore) => number | undefined,
): number | null {
  const pairs = pairHoldout(scores, scores, new Set(families.keys()), value)
  return pairs.after.length > 0 ? meanOrZero(aggregatePairedHoldout(pairs, families).after) : null
}

/** Stands in for a pair the rubric in force could not read: it has no say there. */
const NO_SIDE: JudgeScore = { composite: 0, dimensions: { correct: 0, answered: 0 }, notes: '' }

/** Stands in for a pair a new rubric could not read. As no side taken, it would let a worse rubric
 *  in that fails on the pairs it would get wrong. */
const WRONG: JudgeScore = { composite: 0, dimensions: { correct: 0, answered: 1 }, notes: '' }

function fitOf<A>(
  campaign: CampaignResult<ContrastReading, ContrastScenario<A>>,
  families: ReadonlyMap<string, string>,
  missing: JudgeScore,
): ContrastFit | null {
  const composite = familyMean(scoresOf(campaign), families, (score) => score.composite)
  const planned = scoresOf(campaign, missing)
  const correct = familyMean(planned, families, (score) => score.dimensions.correct)
  const answered = familyMean(planned, families, (score) => score.dimensions.answered)
  if (composite === null || correct === null || answered === null) return null
  return { composite, correct, answered }
}

interface StageSpend {
  ledger: CostLedgerHandle
  /** Note a campaign, so agent spend its ledger missed leaves the total incomplete. */
  ran<A, S extends Scenario>(label: string, campaign: CampaignResult<A, S>): CampaignResult<A, S>
  /** Add the reconciled cost of a method the stage called. */
  paid(label: string, cost: ComparisonCost): void
  total(): ComparisonCost
}

/** What one stage paid. Its identity is fixed by the run, so a resumed stage finds its receipts. */
function stageSpend<S extends Scenario, A>(
  stage: OptimizationMethodInput<S, A>,
  name: string,
): StageSpend {
  const scope = createMethodCostScope(
    stage.costLedger,
    name,
    hashCanonical([name, stage.runDir, stage.seed, surfaceContentHash(stage.baselineSurface)]),
  )
  const campaigns: Array<{ label: string; cells: CampaignResult<unknown>['cells'] }> = []
  const methods: Array<{ label: string; cost: ComparisonCost }> = []
  return {
    ledger: scope.ledger,
    ran(label, campaign) {
      campaigns.push({ label, cells: campaign.cells })
      return campaign
    },
    paid: (label, cost) => methods.push({ label, cost }),
    total: () =>
      combineComparisonCosts([
        {
          label: 'readings',
          cost: withUncapturedAgentSpend(costFromLedgerSummary(scope.summary()), campaigns),
        },
        ...methods,
      ]),
  }
}

/** The campaign settings that carry over to reading pairs; hooks typed to the task do not. */
function readerRunOptions<S extends Scenario, A>(
  options: Readonly<OptimizationMethodRunOptions<S, A>>,
  dispatchRef: string,
): OptimizationMethodRunOptions<ContrastScenario<A>, ContrastReading> {
  const {
    cellFilter,
    cellOrder,
    cellPlacement,
    cellRetry,
    expectedManifestHash,
    labeledStore,
    measurement,
    onCellSettled,
    problemCheckers,
    ...shared
  } = options
  return {
    ...shared,
    ...(cellRetry
      ? { cellRetry: { attempts: cellRetry.attempts, retryable: cellRetry.retryable } }
      : {}),
    dispatchRef,
  }
}
