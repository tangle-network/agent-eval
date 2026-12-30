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
import { compareCodeUnits, hashCanonical } from '../ledger-core/canonical'
import {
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
import { fsCampaignStorage } from './storage'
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
  /** Null: the attempt left no work. */
  artifact: A | null
  /** Null: not observed. Never a zero. */
  outcome: number | null
  /** Whether the run ended cleanly. Reported with every drop and never a reason for one: work
   *  that outlived a failed run counts, or learning would favor healthy infrastructure. */
  settled: boolean
}

export interface UnusableAttempt {
  id: string
  stage: 'artifact' | 'outcome' | 'no-difference' | 'not-selected'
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
    const digest = artifact === null ? undefined : digestOf(artifact)
    if (artifact === null || digest === undefined) stages.set(id, 'artifact')
    else if (outcome === null || !Number.isFinite(outcome)) stages.set(id, 'outcome')
    else {
      stages.set(id, 'no-difference')
      const usable = tasks.get(taskId) ?? []
      usable.push({ ...attempt, artifact, outcome, digest })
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
 * its options; `excluded` lists contrasts without a usable outcome.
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

/** How well a rubric orders pairs, averaged over families: `composite` is the proper score of its
 *  stated confidence and `correct` the share of exact picks. */
export interface ContrastFit {
  composite: number
  correct: number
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
  /** Null: not read. `before` is the rubric in force, on the same pairs. */
  selection: { before: ContrastFit | null; after: ContrastFit | null; families: number }
  /** Null: not run, because the rubric had already been refused or none were given. */
  controls: { passed: number; failed: string[] } | null
  evidence: { train: ContrastEvidence; selection: ContrastEvidence } | null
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
  /** Mean independent score over the families scored on both sides. Null: no such family. */
  outcome: { before: number | null; after: number | null; families: number }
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
  minGap: number
  select?: SelectContrastPairs
  /** Null keeps the rubric frozen: the control arm. */
  rubricMethod: OptimizationMethod<ContrastScenario<A>, ContrastReading> | null
  agentMethod: OptimizationMethod<S, A>
  /** Pairs whose answer is known by construction. A rubric that gets one wrong is refused. */
  controls?: readonly Contrast<A>[]
  /** Default 2. */
  rounds?: number
  /** Fresh attempts per case for each agent measured. Default 3. */
  attempts?: number
}

/** What a reader that always abstains earns on a decided pair: `1 - 0.5^2`. */
const ABSTAINING = 0.75

const DECISIONS = 'learned-rubric.jsonl'

/**
 * An optimization method that improves an agent against a rubric while improving the rubric
 * against independent outcomes. Each round:
 *
 * 1. attempts by every agent measured so far, refused ones included, become contrasts;
 * 2. `rubricMethod` fits the rubric on train families, and the result is kept only when it orders
 *    pairs from the selection families better, better than abstaining, and passes every control;
 * 3. `agentMethod` improves the agent with the kept rubric as its only judge;
 * 4. the independent judges accept the new agent only when it scores better on selection cases.
 *    A tie is no evidence, and accepting one would leave the choice to the rubric.
 *
 * A refused agent is the strongest lesson available: work the rubric preferred and the outcome did
 * not. Its attempts join the evidence of the next round. A rubric that orders selection pairs no
 * better than abstaining is not used to steer.
 *
 * Every decision is written to `<runDir>/learned-rubric.jsonl`. The rules inside the loop are
 * selection, not a claim: compare this method on unseen families with `compareOptimizationMethods`.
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
  const readRef = JSON.stringify([input.runOptions.dispatchRef ?? null, options.name, executionRef])
  const readOptions = readerRunOptions<S, A>(input.runOptions, readRef)
  const authority = {
    kind: 'checker',
    id: input.judges.map((judge) => `${judge.name}@${judgeVersionFor(judge)}`).join('+'),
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
    selection: { before: null, after: null, families: 0 },
    controls: null,
    evidence: null,
  })

  /** One agent's fresh attempts under the independent judges, paid for by the first stage to ask. */
  const measure = async (surface: MutableSurface, split: Split, spend: StageSpend) => {
    const place = join('attempts', surfaceHash(surface), split)
    const known = measured.get(place)
    if (known) return known
    const campaign = await runCampaign<S, A>({
      ...input.runOptions,
      scenarios: cases[split].map((scenario) => structuredClone(scenario)),
      judges: [...input.judges],
      dispatch: (scenario, ctx) =>
        input.dispatchWithSurface(structuredClone(surface), scenario, ctx),
      dispatchRef: surfaceDispatchRef(surface, input.runOptions.dispatchRef),
      seed: input.seed,
      reps: options.attempts,
      runDir: join(input.runDir, place),
      costLedger: spend.ledger,
    })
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
      unusable: { artifact: 0, outcome: 0, 'no-difference': 0, 'not-selected': 0 },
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
    return spend.ran(runDir, campaign)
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
        const right = readings.every((cell) => {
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

  const learn = (
    round: number,
    method: NonNullable<typeof rubricMethod>,
  ): OptimizationMethod<S, A> => ({
    name: `round ${round}: rubric`,
    async optimize(stage) {
      const started = Date.now()
      const spend = stageSpend(stage, `round ${round}: rubric`)
      const train = await contrastsOf('train', spend)
      const selection = await contrastsOf('selection', spend)
      const place = join(stage.runDir, 'readings')
      const pairFamilies = new Map(selection.contrasts.map(({ id, family }) => [id, family]))
      const current = selection.contrasts.length
        ? await readPairs(rubric, selection.contrasts, place, spend)
        : undefined

      let candidate = rubric
      let provenance: Awaited<ReturnType<typeof fit>>['selected']['provenance']
      let after: ContrastFit | null = null
      let controls: RubricRevision['controls'] = null
      let refusal: string | undefined
      let before = current ? fitOf(current, current, pairFamilies)?.before : undefined

      if (!current)
        refusal = 'no attempts at one selection task differ, so nothing can test a rubric'
      else if (train.evidence.families < 2)
        refusal = `train attempts differ in ${train.evidence.families} families; fitting needs 2`
      else {
        const fitted = await fit(method, train.contrasts, stage)
        spend.paid('rubric method', fitted.cost)
        candidate = fitted.selected.winnerSurface
        provenance = fitted.selected.provenance
        if (surfaceContentHash(candidate) === surfaceContentHash(rubric)) {
          refusal = 'the rubric method returned the rubric in force'
        } else {
          const read = await readPairs(candidate, selection.contrasts, place, spend)
          const both = fitOf(current, read, pairFamilies)
          if (!both) refusal = 'no selection pair was read under both rubrics'
          else {
            before = both.before
            after = both.after
            refusal =
              both.lost > 0
                ? `it left ${both.lost} selection pairs unread that the rubric in force could read`
                : whyNotBetter(both.before, both.after)
          }
          if (refusal === undefined) {
            controls = await checkControls(candidate, join(stage.runDir, 'controls'), spend)
            if (controls?.failed.length) refusal = `it fails ${controls.failed.length} controls`
          }
        }
      }

      const kept = refusal === undefined
      record({
        kind: 'rubric',
        round,
        sha256: surfaceContentHash(candidate),
        rubric: candidate,
        previous: surfaceContentHash(rubric),
        kept,
        reason: refusal ?? 'it orders pairs from unseen families better',
        selection: {
          before: before ?? null,
          after,
          families: selection.evidence.families,
        },
        controls,
        evidence: { train: train.evidence, selection: selection.evidence },
      })
      if (kept) rubric = candidate
      const reading = kept ? after : before
      steers = !reading || reading.composite > ABSTAINING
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
      const judge = captureJudge(options.judgeWith(structuredClone(rubric)))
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
      let means: PairedMeans | undefined
      let refusal: string | undefined
      if (!steers)
        refusal = 'not searched: the rubric orders selection pairs no better than abstaining'
      else if (!changed) refusal = 'the agent method returned the agent in force'
      else {
        agents.set(surfaceHash(candidate), candidate)
        means = pairedMeans(
          await measure(incumbent, 'selection', spend),
          await measure(candidate, 'selection', spend),
          families.selection,
          ({ composite }) => composite,
        )
        if (!means) refusal = 'no selection case was scored under both agents'
        else if (means.lost > 0)
          refusal = `it left ${means.lost} attempts unscored where the agent in force was scored`
        else if (means.after <= means.before + ROUNDING)
          refusal = 'the independent judges scored it no better'
      }
      const accepted = refusal === undefined
      record({
        kind: 'agent',
        round,
        sha256: surfaceContentHash(candidate),
        previous: surfaceContentHash(incumbent),
        rubric: surfaceContentHash(rubric),
        accepted,
        reason: refusal ?? 'the independent judges scored it better',
        outcome: {
          before: means?.before ?? null,
          after: means?.after ?? null,
          families: means?.families ?? 0,
        },
      })
      return { winnerSurface: accepted ? candidate : incumbent, cost: spend.total() }
    },
  })

  return (round) => [...(rubricMethod ? [learn(round, rubricMethod)] : []), guided, accept(round)]
}

/** A finished search is reopened from its directory, and its ledger does not name the judge or the
 *  pairs it ran on. Each set of them gets its own, so a changed one searches again. */
function searchDir(place: string, identity: readonly string[]): string {
  const digest = hashCanonical(identity).slice('sha256:'.length, 'sha256:'.length + 16)
  return join(place, `search-${digest}`)
}

function digestOf(artifact: unknown): string | undefined {
  try {
    return hashCanonical(artifact)
  } catch {
    // A class instance or a cut character has no JSON form a reader could be shown.
    return undefined
  }
}

function whyNotBetter(before: ContrastFit, after: ContrastFit): string | undefined {
  if (after.composite <= before.composite) return 'it orders selection pairs no better'
  if (after.correct < before.correct) return 'it is right about fewer selection pairs'
  if (after.composite <= ABSTAINING) return 'it orders selection pairs no better than abstaining'
  return undefined
}

interface PairedMeans {
  before: number
  after: number
  families: number
  /** Cells scored before and not after. */
  lost: number
}

/** Means over families of the cells both campaigns scored; undefined when there are none. */
function pairedMeans<A, S extends Scenario>(
  before: CampaignResult<A, S>,
  after: CampaignResult<A, S>,
  families: ReadonlyMap<string, string>,
  value: (score: JudgeScore) => number | undefined,
): PairedMeans | undefined {
  const scores = (campaign: CampaignResult<A, S>) =>
    new Map(
      campaign.cells.flatMap((cell) => {
        const quality = projectCampaignCellQuality(cell)
        return quality.score === undefined
          ? []
          : [[cell.cellId, quality.successfulJudgeScores] as const]
      }),
    )
  const left = scores(before)
  const right = scores(after)
  const shared = (side: typeof left, other: typeof left) =>
    new Map([...side].filter(([cellId]) => other.has(cellId)))
  const pairs = aggregatePairedHoldout(
    pairHoldout(shared(right, left), shared(left, right), new Set(families.keys()), value),
    families,
  )
  if (pairs.unitIds.length === 0) return undefined
  return {
    before: meanOrZero(pairs.before),
    after: meanOrZero(pairs.after),
    families: pairs.unitIds.length,
    lost: [...left.keys()].filter((cellId) => !right.has(cellId)).length,
  }
}

function fitOf<A>(
  before: CampaignResult<ContrastReading, ContrastScenario<A>>,
  after: CampaignResult<ContrastReading, ContrastScenario<A>>,
  families: ReadonlyMap<string, string>,
): { before: ContrastFit; after: ContrastFit; lost: number } | undefined {
  const composite = pairedMeans(before, after, families, (score) => score.composite)
  const correct = pairedMeans(before, after, families, (score) => score.dimensions.correct)
  if (!composite || !correct) return undefined
  return {
    before: { composite: composite.before, correct: correct.before },
    after: { composite: composite.after, correct: correct.after },
    lost: composite.lost,
  }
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
