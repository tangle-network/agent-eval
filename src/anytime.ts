/**
 * What each way of organizing the work had to show for every amount it had spent. Reads what
 * `runArms` retained and `scoreCheckpoints` judged, for finished, failed, killed and still running
 * attempts alike. The runner decides nothing here and the arms never see any of it.
 *
 * A point on the budget axis is everything the arm has spent on that task: over every attempt, on
 * every channel, by every member, once each. Where that cannot be known, the run has no reading.
 *
 * Two readings of one run at a budget, never mixed:
 *   - submitted: the latest work the arm offered by then. The comparison uses only this.
 *   - best observed: the best score any version had by then. It rises with the number of versions
 *     judged, since every noisy score is another draw, so it carries its count of looks and
 *     decides nothing.
 */

import { join } from 'node:path'
import {
  type ArmFormationVerdict,
  type ArmPopulationReading,
  prepareArmPopulations,
} from './arm-populations'
import { isAbove, NO_RECEIPT, OUTSIDE_LEDGER } from './campaign/checkpoint-writer'
import {
  type RetainedAttempt,
  readAttempts,
  readCheckpointArtifact,
  readCheckpointScores,
  readingOf,
  readJudgingSpend,
  settleInterrupted,
  settleUnpaid,
} from './campaign/checkpoints'
import { type ArmBudget, type ResourceAxis, readArmRoster } from './campaign/run-arms'
import { resolveRunDir } from './campaign/run-dir'
import { type CampaignStorage, createRunCostLedger, fsCampaignStorage } from './campaign/storage'
import type { CampaignCheckpoint, JudgeScore, MeterReading } from './campaign/types'
import type { CostLedger } from './cost-ledger'
import { ValidationError } from './errors'
import { decidePairedPromotion, type PairedPromotionDecision } from './paired-promotion-decision'

/** Why an assigned run has no reading at a budget. */
export type AnytimeMissing =
  | 'unscored'
  | 'restarted'
  | 'stopped-early'
  | 'spend-unknown'
  | 'no-attempt'

export const MISSING_WORDS: Record<AnytimeMissing, string> = {
  unscored: 'not scored',
  restarted: 'started again, with nothing new handed in yet',
  'stopped-early': 'stopped before',
  'spend-unknown': 'spend unknown',
  'no-attempt': 'never started',
}

/** Null: unknown. */
export type AnytimeAmounts = Record<ResourceAxis, number | null>

/** An event an arm recorded with `ctx.trace.span('mark.<kind>', { label, member })`. */
export interface AnytimeMark {
  elapsedMs: number
  kind: string
  label?: string
  member?: string
}

export interface AnytimePoint {
  checkpoint: CampaignCheckpoint
  /** All the run had spent on the analysis axis, earlier attempts included, by the time this work
   *  was there to read: when it was retained, or when the submission before it was, if that is the
   *  same work. Null: unknown. */
  at: number | null
  /** Null: no independent score. */
  value: number | null
  scores: Record<string, JudgeScore>
}

/** One assigned run. */
export interface AnytimePath {
  arm: string
  taskId: string
  unit: string
  rep: number
  /** The latest attempt. Null: none started. */
  attempt: RetainedAttempt | null
  /** Attempts before it, such as one a kill cut short. Their spend counts; their work does not. */
  earlier: RetainedAttempt[]
  /** What those attempts spent together, and what every attempt did up to the end of the last. */
  before: AnytimeAmounts
  end: AnytimeAmounts
  points: AnytimePoint[]
  marks: AnytimeMark[]
  formation: ArmFormationVerdict
}

export interface AnytimeReading {
  /** Every run the plan assigned to the arm. */
  assigned: number
  /** Runs whose result by then is known. */
  read: number
  /** Those among them that had handed in nothing, each counted at the bottom of the range. */
  empty: number
  missing: Record<AnytimeMissing, number>
  /** Repetitions averaged inside a unit first, then the units that have a reading. */
  mean: number | null
  /** The mean had every missing run scored the bottom, or the top, of the range. */
  bounds: { low: number; high: number }
}

export interface AnytimeCurvePoint {
  arm: string
  at: number
  submitted: AnytimeReading
  bestObserved: AnytimeReading & { looks: number }
}

export interface AnytimeDecision {
  arm: string
  at: number
  verdict: 'better' | 'worse' | 'not-shown'
  why: string
  /** The bounds the verdict was decided on: the wider, on each side, of the bootstrap and the
   *  Student-t interval. */
  interval: { low: number; high: number; confidence: number }
  /** Candidate minus baseline over the runs both arms have a reading for. Its own `low` and `high`
   *  are the bootstrap's alone. */
  observed: PairedPromotionDecision
  /** The same rule with every missing run counted against the candidate. */
  worstCase: PairedPromotionDecision
  /** Assigned task and repetition pairs that lack a reading in either arm. */
  unread: number
  /** The average hides these. A unit collapses when it loses `collapse` or more, and `soared`
   *  counts those that gained as much. */
  losses: {
    units: number
    lost: number
    worst: Array<{ unit: string; delta: number }>
    collapse: number
    collapsed: number
    soared: number
  }
}

/** What the work an arm is judged on had cost, beside everything the arm spent. */
export interface AnytimeArmSpend {
  arm: string
  /** Runs that had handed in nothing by the declared budget and did so after it, with the least and
   *  the most the first such work had cost. Null: unknown for all of them. */
  late: { runs: number; from: number | null; to: number | null }
  /** Means over the runs with a reading at the declared budget. Null: unknown for one of them. */
  handedIn: AnytimeAmounts
  /** Means over every assigned run. Null: unknown for one of them. */
  inAll: AnytimeAmounts
  /** Runs known to have spent more than the cap. */
  overCap: number
}

export interface AnytimeAnalysis {
  schemaVersion: 1
  axis: ResourceAxis
  baseline: string
  /** The baseline first, then the other arms by name. */
  arms: Array<{ arm: string; ref: string }>
  budget: ArmBudget | null
  scoreRange: readonly [number, number]
  /** The judge versions that scored the run. */
  judges: Record<string, string>
  /** How the scores became a verdict. Chosen with this analysis, not declared before the run. */
  rule: {
    /** The judges whose scores the value was read from. */
    decidedBy: string[]
    /** The caller supplied `value`. */
    ownValue: boolean
    margin: number
    confidence: number
    /** Whose fault a failed dispatch was: the service's, or as the caller's `failure` said. */
    failure: 'service' | 'caller'
  }
  /** What the judges cost. No arm is charged for it. */
  judging: { calls: number; tokens: number | null; usd: number | null }
  paths: AnytimePath[]
  /** Every arm at the same budgets: wherever some run retained a version or ended, and those declared. */
  curves: AnytimeCurvePoint[]
  /** Only at the budget declared before the run, on its own axis. */
  decision: AnytimeDecision[]
  /** Every arm at the declared budget. Empty on another axis. */
  spend: AnytimeArmSpend[]
  /** Every assigned run: how often each arm formed, and what it spent. */
  populations: ArmPopulationReading[]
  /** Runs whose final submission reached the target, and all the arm's spend over them. */
  target: Array<{ arm: string; reached: number; of: number; spendPerSuccess: number | null }> | null
  /** Different works each arm submitted, over all tasks. */
  distinctSubmitted: Record<string, number>
  /** Every retained version as handed in, by digest. A version missing here did not verify. */
  works: Record<string, unknown>
  /** What this analysis cannot support, in words. */
  notShown: string[]
}

export interface AnalyzeAnytimeOptions {
  runDir: string
  storage?: CampaignStorage
  /** Default: the declared budget's axis, else elapsed time. */
  axis?: ResourceAxis
  /** One number from the independent scores. Default: the only judge's composite. */
  value?: (scores: Readonly<Record<string, JudgeScore>>) => number | null
  /** The judge version to read, by judge. Needed once a judge has scored under two. */
  judges?: Readonly<Record<string, string>>
  /** The lowest and highest value possible. Default [0, 1]. An arm that has handed in nothing
   *  scores the lowest. */
  scoreRange?: readonly [number, number]
  /** Smallest difference that counts. Default 0. */
  margin?: number
  /** Shared by all candidate arms. Default 0.95. */
  confidence?: number
  /** Value a final submission must reach to count as a success. */
  target?: number
  /** What the caller knows this run cannot show, such as what stood in for an agent. These lead
   *  `notShown`, so every page and export of the analysis carries them. */
  limits?: readonly string[]
  /** Whether the declared team formed. Default: unknown. */
  formation?: (attempt: RetainedAttempt) => ArmFormationVerdict
  /** Whose fault a failed dispatch was. An agent's failure stands as its result; a service's
   *  leaves the run without one. Default 'service'. */
  failure?: (attempt: RetainedAttempt) => 'agent' | 'service'
}

/** A reading, or why there is none. One without a point is a run that had handed in nothing. */
type Read = { value: number; point?: AnytimePoint } | { missing: AnytimeMissing }
type Failure = NonNullable<AnalyzeAnytimeOptions['failure']>

const AXES = ['elapsedMs', 'tokens', 'usd'] as const

/** The part of the score range whose loss on one unit counts as a collapse. */
const COLLAPSE = 1 / 4

/** More steps than a page can draw; a longer run keeps every declared budget and thins the rest. */
const MAX_STEPS = 240

export function analyzeAnytime(options: AnalyzeAnytimeOptions): AnytimeAnalysis {
  const storage = options.storage ?? fsCampaignStorage()
  const roster = readArmRoster({ runDir: options.runDir, storage })
  if (!roster) {
    throw new ValidationError(
      `analyzeAnytime: ${options.runDir} holds no arms.json; it reads a run that runArms wrote`,
    )
  }
  const budget = roster.budget ?? null
  const axis = options.axis ?? budget?.axis ?? 'elapsedMs'
  const scoreRange = options.scoreRange ?? [0, 1]
  const confidence = options.confidence ?? 0.95
  const failure: Failure = options.failure ?? (() => 'service')
  const { baseline } = roster
  const names = [baseline, ...Object.keys(roster.arms).filter((arm) => arm !== baseline)]

  const { judges, scoresOf } = independentScores(options, storage)
  const readScores = options.value ?? onlyComposite(judges)
  const decidedBy = new Set<string>()
  // Only the caller knows what its function does, so what it reads is observed.
  const scoreAt = (scores: Record<string, JudgeScore>) =>
    readScores(
      new Proxy(scores, {
        get(all, judge) {
          if (typeof judge === 'string' && Object.hasOwn(judges, judge)) decidedBy.add(judge)
          return Reflect.get(all, judge)
        },
      }),
    )
  const stored = groupBy(readAttempts({ runDir: options.runDir, storage }), ({ cellId }) => cellId)
  let ledger: CostLedger | undefined
  const runLedger = () => {
    ledger ??= createRunCostLedger({
      storage,
      runDir: resolveRunDir(options.runDir),
      ensureRunDir: false,
    })
    return ledger
  }
  // Whether a call is missing from the ledger or was never made only shows over a whole arm.
  const attempts = groupBy(
    names.flatMap((name) => {
      const own = roster.cells
        .filter(({ arm }) => arm === name)
        .flatMap(({ cellId }) => {
          const all = stored.get(cellId) ?? []
          return all.map((attempt, index) =>
            attempt.ended === 'unsettled' && index < all.length - 1
              ? settleInterrupted(attempt, runLedger())
              : attempt,
          )
        })
      return settleUnpaid(own, runLedger)
    }),
    ({ cellId }) => cellId,
  )
  const works: Record<string, unknown> = {}
  const altered = new Set<string>()

  const paths = roster.cells.map(({ cellId, arm, taskId, taskDigest, unit, rep }): AnytimePath => {
    const all = attempts.get(cellId) ?? []
    const attempt = all.at(-1) ?? null
    const earlier = all.slice(0, -1)
    const before = totalSpend(earlier)
    const start = before[axis]
    let spent = 0
    let submitted: string | undefined
    const points = (attempt?.checkpoints ?? []).map((checkpoint): AnytimePoint => {
      const { sha256, seq } = checkpoint
      if (works[sha256] === undefined) {
        try {
          works[sha256] = readCheckpointArtifact<unknown>(attempt!, seq, storage)
        } catch (error) {
          if (!(error instanceof ValidationError)) throw error
          altered.add(sha256)
        }
      }
      const scores = scoresOf(taskId, taskDigest, sha256)
      const value = Object.keys(scores).length === 0 ? null : scoreAt(scores)
      if (value !== null && !(value >= scoreRange[0] && value <= scoreRange[1])) {
        throw new ValidationError(
          `analyzeAnytime: a value of ${value} lies outside scoreRange [${scoreRange.join(', ')}]`,
        )
      }
      const reading = axis === 'elapsedMs' ? checkpoint.elapsedMs : checkpoint.spend[axis]
      if (reading !== null) spent = Math.max(spent, reading)
      const known = reading !== null || (checkpoint.submitted && sha256 === submitted)
      if (checkpoint.submitted) submitted = known ? sha256 : undefined
      return { checkpoint, at: known && start !== null ? start + spent : null, value, scores }
    })
    return {
      arm,
      taskId,
      unit,
      rep,
      attempt,
      earlier,
      before,
      end: attempt ? totalSpend([...earlier, attempt]) : before,
      points,
      marks: attempt ? readMarks(attempt, storage) : [],
      formation:
        attempt === null
          ? { formed: null, reason: 'no attempt started' }
          : (options.formation?.(attempt) ?? { formed: null, reason: 'not checked' }),
    }
  })

  const byArm = groupBy(paths, ({ arm }) => arm)
  const reader = (at: number) => (path: AnytimePath) =>
    readSubmitted(path, axis, at, failure, scoreRange[0])
  const steps = stepsOf(paths, axis, axis === budget?.axis ? budget : null)
  const curves = names.flatMap((arm) => {
    const mine = byArm.get(arm)!
    return steps.map((at): AnytimeCurvePoint => {
      const best = mine.map((path) => readBest(path, axis, at, failure, scoreRange[0]))
      return {
        arm,
        at,
        submitted: summarize(mine, mine.map(reader(at)), scoreRange),
        bestObserved: {
          ...summarize(mine, best, scoreRange),
          looks: best.reduce((sum, { looks }) => sum + looks, 0),
        },
      }
    })
  })

  const candidates = names.slice(1)
  const decision =
    budget === null || axis !== budget.axis
      ? []
      : candidates.map((arm) =>
          decide({
            arm,
            baselineName: baseline,
            axis: budget.axis,
            at: budget.decideAt,
            baseline: byArm.get(baseline)!,
            candidate: byArm.get(arm)!,
            read: reader(budget.decideAt),
            scoreRange,
            margin: options.margin ?? 0,
            // Several candidates are several chances to be fooled, so they share the error rate.
            confidence: 1 - (1 - confidence) / candidates.length,
          }),
        )

  const spend =
    budget === null || axis !== budget.axis
      ? []
      : names.map((arm) => armSpend(arm, byArm.get(arm)!, reader(budget.decideAt), budget))

  const { target } = options
  const distinctSubmitted = Object.fromEntries(
    names.map((arm) => [
      arm,
      new Set(
        byArm
          .get(arm)!
          .flatMap(({ taskId, points }) =>
            points
              .filter(({ checkpoint }) => checkpoint.submitted)
              .map(({ checkpoint }) => `${checkpoint.sha256} ${taskId}`),
          ),
      ).size,
    ]),
  )

  const analysis: Omit<AnytimeAnalysis, 'notShown'> = {
    schemaVersion: 1,
    axis,
    baseline,
    arms: names.map((arm) => ({ arm, ref: roster.arms[arm]!.ref })),
    budget,
    scoreRange,
    judges,
    rule: {
      decidedBy: [...decidedBy].sort(),
      ownValue: options.value !== undefined,
      margin: options.margin ?? 0,
      confidence,
      failure: options.failure ? 'caller' : 'service',
    },
    judging: readJudgingSpend({ runDir: options.runDir, storage }),
    paths,
    curves,
    decision,
    spend,
    populations: populationsOf(paths, names, reader(budget?.decideAt ?? Infinity), axis, budget),
    target:
      target === undefined
        ? null
        : names.map((arm) => {
            const mine = byArm.get(arm)!
            const reached = mine
              .map(reader(Infinity))
              .filter(
                (read) => 'value' in read && read.point !== undefined && read.value >= target,
              ).length
            const spent = mine
              .map(({ end }) => end[axis])
              .reduce((sum, spend) => (sum === null || spend === null ? null : sum + spend), 0)
            return {
              arm,
              reached,
              of: mine.length,
              spendPerSuccess: spent === null || reached === 0 ? null : spent / reached,
            }
          }),
    distinctSubmitted,
    works,
  }
  return { ...analysis, notShown: notShown(analysis, altered.size, options.limits) }
}

// ── What was judged ──────────────────────────────────────────────────

function independentScores(options: AnalyzeAnytimeOptions, storage: CampaignStorage) {
  const versions = new Map<string, Set<string>>()
  const stored = readCheckpointScores({ runDir: options.runDir, storage })
  for (const { judge, judgeVersion } of stored) {
    versions.set(judge, (versions.get(judge) ?? new Set<string>()).add(judgeVersion))
  }
  const judges: Record<string, string> = {}
  for (const [judge, known] of versions) {
    const chosen = options.judges?.[judge] ?? (known.size === 1 ? [...known][0]! : undefined)
    if (chosen === undefined || !known.has(chosen)) {
      throw new ValidationError(
        `analyzeAnytime: judge '${judge}' scored under ${[...known].sort().join(' and ')}; name one of them in judges`,
      )
    }
    judges[judge] = chosen
  }
  for (const judge of Object.keys(options.judges ?? {})) {
    if (!versions.has(judge)) {
      throw new ValidationError(`analyzeAnytime: judge '${judge}' has scored nothing in this run`)
    }
  }
  const index = new Map<string, Record<string, JudgeScore>>()
  const key = (...parts: string[]) => JSON.stringify(parts)
  for (const { taskId, taskDigest, sha256, judge, judgeVersion, score } of stored) {
    if (judges[judge] !== judgeVersion) continue
    const at = key(taskId, taskDigest, sha256)
    index.set(at, { ...index.get(at), [judge]: score })
  }
  return {
    judges,
    scoresOf: (taskId: string, taskDigest: string, sha256: string) =>
      index.get(key(taskId, taskDigest, sha256)) ?? {},
  }
}

function onlyComposite(judges: Record<string, string>) {
  const names = Object.keys(judges).sort()
  return (scores: Readonly<Record<string, JudgeScore>>): number | null => {
    if (names.length > 1) {
      throw new ValidationError(
        `analyzeAnytime: ${names.join(', ')} scored this run; say which one counts, or how they combine, in value`,
      )
    }
    const score = scores[names[0]!]
    return score === undefined || score.failed ? null : score.composite
  }
}

/** The spans of the default trace writer. A writer that keeps them elsewhere leaves no marks. */
function readMarks(attempt: RetainedAttempt, storage: CampaignStorage): AnytimeMark[] {
  const started = Date.parse(attempt.startedAt)
  const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined)
  return (storage.read(join(attempt.dir, 'trace', 'spans.jsonl')) ?? '')
    .split('\n')
    .filter((line) => line.includes('"mark.'))
    .flatMap((line) => {
      let span: Record<string, unknown>
      try {
        span = JSON.parse(line) as Record<string, unknown>
      } catch {
        return []
      }
      const { name, startMs } = span
      if (typeof name !== 'string' || !name.startsWith('mark.') || typeof startMs !== 'number') {
        return []
      }
      const [label, member] = [text(span.label), text(span.member)]
      return [
        {
          elapsedMs: Math.max(0, startMs - started),
          kind: name.slice('mark.'.length),
          ...(label === undefined ? {} : { label }),
          ...(member === undefined ? {} : { member }),
        },
      ]
    })
    .sort((a, b) => a.elapsedMs - b.elapsedMs)
}

// ── One run at one budget ────────────────────────────────────────────

/** The end spend of these attempts together. One unknown makes the sum unknown. */
function totalSpend(attempts: readonly RetainedAttempt[]): AnytimeAmounts {
  const total = (of: (end: RetainedAttempt['end']) => number | null) =>
    attempts.reduce<number | null>((sum, { end }) => {
      const value = of(end)
      return sum === null || value === null ? null : sum + value
    }, 0)
  return {
    elapsedMs: total(({ elapsedMs }) => elapsedMs),
    tokens: total(({ spend }) => spend.tokens),
    usd: total(({ spend }) => spend.usd),
  }
}

/** Whether the run has any result past its last known spend, and if not, why not. */
function endedBefore(
  { attempt, points, ...path }: AnytimePath,
  axis: ResourceAxis,
  at: number,
  failure: Failure,
): AnytimeMissing | undefined {
  if (attempt === null) return 'no-attempt'
  const stopped =
    attempt.ended === 'unsettled' ||
    (attempt.ended === 'dispatch-failed' && failure(attempt) === 'service')
  if (!stopped) return undefined
  const [before, end] = [path.before[axis], path.end[axis]]
  const known = Math.max(0, before ?? 0, end ?? 0, ...points.map((point) => point.at ?? 0))
  if (at <= known) return undefined
  // An unsettled attempt has no end to know; a settled one with unknown spend may have got there.
  const unknown =
    before === null || points.at(-1)?.at === null || (attempt.ended !== 'unsettled' && end === null)
  return unknown ? 'spend-unknown' : 'stopped-early'
}

/**
 * The versions retained by `at`, and the later ones that may have been. A version of unknown
 * spend was retained somewhere between the readings around it.
 */
function byBudget({ points, before, ...path }: AnytimePath, axis: ResourceAxis, at: number) {
  const end = path.end[axis]
  const within: AnytimePoint[] = []
  const perhaps: AnytimePoint[] = []
  points.forEach((point, index) => {
    const after = points.slice(index).find((later) => later.at !== null)?.at ?? end
    if ((point.at ?? after ?? Infinity) <= at) within.push(point)
    else if (
      point.at === null &&
      Math.max(before[axis] ?? 0, ...points.slice(0, index).map((past) => past.at ?? 0)) <= at
    ) {
      perhaps.push(point)
    }
  })
  return { within, perhaps }
}

/**
 * A run with no version by `at`. When it is known to have offered nothing, it stands at the bottom
 * of the range. A run that was started again may have had work by then, which the restart threw
 * away, so it has no reading until its last attempt hands something in or ends without.
 */
function withoutWork(
  { attempt, earlier, end }: AnytimePath,
  axis: ResourceAxis,
  at: number,
  bottom: number,
): Read {
  const handedIn = [...earlier, ...(attempt ? [attempt] : [])].some(
    ({ checkpoints, unretained }) =>
      unretained !== undefined || checkpoints.some(({ submitted }) => submitted),
  )
  const last = end[axis]
  const over = last !== null && at >= last
  return earlier.length > 0 && handedIn && !over ? { missing: 'restarted' } : { value: bottom }
}

/** The latest work the run had submitted by `at`. */
function readSubmitted(
  path: AnytimePath,
  axis: ResourceAxis,
  at: number,
  failure: Failure,
  bottom: number,
): Read {
  const { attempt, points } = path
  const ended = endedBefore(path, axis, at, failure)
  if (ended) return { missing: ended }
  // Returned work that could not be retained is still the arm's last submission: it replaced every
  // earlier version when the attempt ended, and nobody can score it.
  if (attempt?.unretained !== undefined) {
    const end = path.end[axis]
    if (at >= (end ?? Infinity)) return { missing: 'unscored' }
    const known = Math.max(0, ...points.map((point) => point.at ?? 0))
    if (end === null && at >= known) return { missing: 'spend-unknown' }
  }
  const { within, perhaps } = byBudget(path, axis, at)
  const latest = within.filter(({ checkpoint }) => checkpoint.submitted).at(-1)
  const other = perhaps.some(
    ({ checkpoint }) => checkpoint.submitted && checkpoint.sha256 !== latest?.checkpoint.sha256,
  )
  if (other) return { missing: 'spend-unknown' }
  if (!latest) return withoutWork(path, axis, at, bottom)
  return latest.value === null ? { missing: 'unscored' } : { value: latest.value, point: latest }
}

/** The best score any version had by `at`, and how many versions were looked at to find it. */
function readBest(
  path: AnytimePath,
  axis: ResourceAxis,
  at: number,
  failure: Failure,
  bottom: number,
): Read & { looks: number } {
  const ended = endedBefore(path, axis, at, failure)
  if (ended) return { missing: ended, looks: 0 }
  const { within, perhaps } = byBudget(path, axis, at)
  const scored = new Map(
    within.flatMap(
      ({ checkpoint, value }): Array<[string, number]> =>
        value === null ? [] : [[checkpoint.sha256, value]],
    ),
  )
  const looks = scored.size
  const best = Math.max(...scored.values())
  if (perhaps.some(({ value }) => value === null || value > best)) {
    return { missing: 'spend-unknown', looks }
  }
  if (looks > 0) {
    return { value: best, point: within.find(({ value }) => value === best)!, looks }
  }
  const lost = path.attempt?.unretained !== undefined && at >= (path.end[axis] ?? 0)
  if (within.length > 0 || lost) return { missing: 'unscored', looks }
  return { ...withoutWork(path, axis, at, bottom), looks }
}

// ── Across runs ──────────────────────────────────────────────────────

/** Every budget at which some run retained a version or ended, the same for all arms. */
function stepsOf(
  paths: readonly AnytimePath[],
  axis: ResourceAxis,
  budget: ArmBudget | null,
): number[] {
  const declared = budget ? [budget.decideAt, budget.cap, ...(budget.alsoAt ?? [])] : []
  const seen = new Set(
    paths.flatMap(({ attempt, end, points }) => [
      ...points.flatMap(({ at }) => at ?? []),
      ...(attempt ? [end[axis] ?? []].flat() : []),
    ]),
  )
  const steps = [...seen].sort((a, b) => a - b)
  const every = Math.ceil(steps.length / MAX_STEPS)
  const kept = steps.filter((_, index) => index % every === 0 || index === steps.length - 1)
  return [...new Set([...kept, ...declared])].sort((a, b) => a - b)
}

function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const key = keyOf(item)
    const group = groups.get(key)
    if (group) group.push(item)
    else groups.set(key, [item])
  }
  return groups
}

const mean = (values: readonly number[]) =>
  values.reduce((sum, value) => sum + value, 0) / values.length

/** Repetitions averaged inside their unit; a unit without any value is left out. */
function unitsOf(
  paths: readonly AnytimePath[],
  scoreAt: (index: number) => number | null,
): Array<{ unit: string; value: number }> {
  const units = groupBy(
    paths.map(({ unit }, index) => ({ unit, value: scoreAt(index) })),
    ({ unit }) => unit,
  )
  return [...units].flatMap(([unit, cells]) => {
    const values = cells.flatMap(({ value }) => value ?? [])
    return values.length === 0 ? [] : [{ unit, value: mean(values) }]
  })
}

const unitMeans = (...input: Parameters<typeof unitsOf>) =>
  unitsOf(...input).map(({ value }) => value)

function countMissing(reads: readonly Read[]): Record<AnytimeMissing, number> {
  const missing = {
    unscored: 0,
    restarted: 0,
    'stopped-early': 0,
    'spend-unknown': 0,
    'no-attempt': 0,
  }
  for (const read of reads) if ('missing' in read) missing[read.missing] += 1
  return missing
}

const countEmpty = (reads: readonly Read[]) =>
  reads.filter((read) => 'value' in read && read.point === undefined).length

/** What the read work had cost on every axis, and what the arm spent in all. */
function armSpend(
  arm: string,
  paths: readonly AnytimePath[],
  read: (path: AnytimePath) => Read,
  budget: ArmBudget,
): AnytimeArmSpend {
  const known = (values: ReadonlyArray<number | null>) =>
    values.length === 0 || values.includes(null) ? null : mean(values as number[])
  const handedIn = (axis: ResourceAxis) =>
    known(
      paths.flatMap((path) => {
        const reading = read(path)
        if ('missing' in reading) return []
        const { point } = reading
        const end = path.end[budget.axis]
        // Nothing handed in: what the run had used without a result.
        if (!point) {
          if (end !== null && end <= budget.decideAt) return [path.end[axis]]
          return [axis === budget.axis ? budget.decideAt : null]
        }
        if (axis === budget.axis) return [point.at]
        const { elapsedMs, spend } = point.checkpoint
        const own = axis === 'elapsedMs' ? elapsedMs : spend[axis]
        const before = path.before[axis]
        return [own === null || before === null ? null : before + own]
      }),
    )
  const amounts = (of: (axis: ResourceAxis) => number | null): AnytimeAmounts => ({
    elapsedMs: of('elapsedMs'),
    tokens: of('tokens'),
    usd: of('usd'),
  })
  return {
    arm,
    late: lateWork(paths, paths.map(read), budget.axis, budget.decideAt),
    handedIn: amounts(handedIn),
    inAll: amounts((axis) => known(paths.map(({ end }) => end[axis]))),
    overCap: paths.filter(({ end }) => (end[budget.axis] ?? 0) > budget.cap).length,
  }
}

/** The runs counted as empty at `at` that handed something in later. */
function lateWork(
  paths: readonly AnytimePath[],
  reads: readonly Read[],
  axis: ResourceAxis,
  at: number,
): AnytimeArmSpend['late'] {
  const first = paths.flatMap(({ attempt, end, points }, index) => {
    const read = reads[index]!
    if ('missing' in read || read.point !== undefined) return []
    const later = points.filter(({ checkpoint }) => checkpoint.submitted)
    if (later.length > 0) return [later.find((point) => point.at !== null)?.at ?? null]
    return attempt?.unretained === undefined ? [] : [end[axis]]
  })
  const known = first.flatMap((spent) => (spent !== null && spent > at ? spent : []))
  return {
    runs: first.length,
    from: known.length > 0 ? known.reduce((a, b) => Math.min(a, b)) : null,
    to: known.length > 0 ? known.reduce((a, b) => Math.max(a, b)) : null,
  }
}

function summarize(
  paths: readonly AnytimePath[],
  reads: readonly Read[],
  [low, high]: readonly [number, number],
): AnytimeReading {
  const filled = (fill: number | null) =>
    unitMeans(paths, (index) => {
      const read = reads[index]!
      return 'value' in read ? read.value : fill
    })
  const seen = filled(null)
  return {
    assigned: paths.length,
    read: reads.filter((read) => 'value' in read).length,
    empty: countEmpty(reads),
    missing: countMissing(reads),
    mean: seen.length === 0 ? null : mean(seen),
    bounds: { low: mean(filled(low)), high: mean(filled(high)) },
  }
}

function decide(input: {
  arm: string
  baselineName: string
  axis: ResourceAxis
  at: number
  baseline: readonly AnytimePath[]
  candidate: readonly AnytimePath[]
  read: (path: AnytimePath) => Read
  scoreRange: readonly [number, number]
  margin: number
  confidence: number
}): AnytimeDecision {
  const { arm, axis, at, read, margin, confidence } = input
  const [low, high] = input.scoreRange
  const keyOf = ({ taskId, rep }: AnytimePath) => JSON.stringify([taskId, rep])
  const baselines = new Map(input.baseline.map((path) => [keyOf(path), read(path)]))
  // The plan crosses every arm with every task and repetition, so each run has its counterpart.
  const pairs = input.candidate.map((path) => ({
    before: baselines.get(keyOf(path))!,
    after: read(path),
  }))
  const both = pairs.map(({ before, after }) => 'value' in before && 'value' in after)
  /** Unit means of one side; a missing run takes the given values, or leaves its pair out. */
  const side = (which: 'before' | 'after', missing: { before: number; after: number } | null) =>
    unitsOf(input.candidate, (index) => {
      const reading = pairs[index]![which]
      if (missing === null && !both[index]) return null
      return 'value' in reading ? reading.value : missing![which]
    })
  const compare = (missing: { before: number; after: number } | null, worse = false) => {
    const [before, after] = (['before', 'after'] as const).map((which) =>
      side(which, missing).map(({ value }) => value),
    ) as [number[], number[]]
    return decidePairedPromotion(worse ? after : before, worse ? before : after, {
      threshold: margin,
      confidence,
      studentTVeto: true,
    })
  }
  const observed = compare(null)
  const reversed = compare(null, true)
  const worstCase = compare({ before: high, after: low })
  const unread = both.filter((read) => !read).length
  const verdict =
    observed.promote && worstCase.promote
      ? 'better'
      : reversed.promote && compare({ before: low, after: high }, true).promote
        ? 'worse'
        : 'not-shown'
  // Both estimators must clear the margin, so the lower of their bounds is the one that decides.
  const bound = ({ low, studentT }: PairedPromotionDecision) =>
    studentT ? Math.min(low, studentT.low) : low
  const interval = { low: bound(observed), high: -bound(reversed), confidence }

  const baselineUnits = side('before', null)
  const deltas = side('after', null)
    .map(({ unit, value }, index) => ({ unit, delta: value - baselineUnits[index]!.value }))
    .sort((a, b) => a.delta - b.delta)
  const lost = deltas.filter(({ delta }) => delta < 0)
  const collapse = COLLAPSE * (high - low)
  const losses = {
    units: deltas.length,
    lost: lost.length,
    worst: lost.slice(0, 3),
    collapse,
    collapsed: lost.filter(({ delta }) => delta <= -collapse).length,
    soared: deltas.filter(({ delta }) => delta >= collapse).length,
  }

  const sides = [
    { name: input.baselineName, paths: input.baseline, reads: input.baseline.map(read) },
    { name: arm, paths: input.candidate, reads: pairs.map(({ after }) => after) },
  ]
  const reasons = sides.flatMap(({ name, reads }) => {
    const words = Object.entries(countMissing(reads))
      .filter(([, count]) => count > 0)
      .map(([reason, count]) => `${count} ${MISSING_WORDS[reason as AnytimeMissing]}`)
    return words.length > 0 ? [`${name}: ${words.join(', ')}`] : []
  })
  const empties = sides.flatMap(({ name, paths, reads }) => {
    const empty = countEmpty(reads)
    if (empty === 0) return []
    const { runs, from, to } = lateWork(paths, reads, axis, at)
    const ends = [from, to].flatMap((spent) => (spent === null ? [] : inUnits(axis, spent)))
    const spent = [...new Set(ends)].join(' to ') || 'an unknown spend'
    const late = runs > 0 ? `; ${name} handed in later on ${runs} of them, at ${spent}` : ''
    return [
      `${name} had handed in nothing on ${empty} of ${reads.length} runs, which score ${low}${late}`,
    ]
  })
  const why = [
    whyOf(verdict, observed, interval, unread, reasons.join('; '), margin),
    ...empties,
  ].join('; ')
  return { arm, at, verdict, why, interval, observed, worstCase, unread, losses }
}

function whyOf(
  verdict: AnytimeDecision['verdict'],
  observed: PairedPromotionDecision,
  { low, high, confidence }: AnytimeDecision['interval'],
  unread: number,
  reasons: string,
  margin: number,
): string {
  const { n, minimumPairs, delta } = observed
  const signed = (value: number) => `${value > 0 ? '+' : ''}${Number(value.toFixed(3))}`
  const level = Number((confidence * 100).toFixed(2))
  const average =
    `${signed(delta)} on average, ${level}% interval ${signed(low)} to ${signed(high)}, ` +
    `over ${n} independent units`
  const missing = `${unread} assigned pair${unread === 1 ? '' : 's'} without a reading`
  if (verdict !== 'not-shown') {
    return unread === 0
      ? average
      : `${average}; it holds even if the ${missing} went the other way (${reasons})`
  }
  if (n === 0) return `no task has a reading from both arms by this budget (${reasons})`
  if (!observed.sufficient) {
    return `${n} independent unit${n === 1 ? ' has' : 's have'} a reading from both, and a decision needs ${minimumPairs}`
  }
  if (observed.indeterminate) return observed.indeterminateCause
  if (low > margin || high < -margin) {
    return unread > 0
      ? `${average}, but it depends on leaving out ${missing} (${reasons})`
      : `${average}, but too few units differ to rule out chance`
  }
  return `${average}, so it may be ${margin === 0 ? 'zero' : `less than ${margin}`}`
}

/** Formation and spend over every assigned run; a run that never formed stays in both. */
function populationsOf(
  paths: readonly AnytimePath[],
  names: readonly string[],
  read: (path: AnytimePath) => Read,
  axis: ResourceAxis,
  budget: ArmBudget | null,
): ArmPopulationReading[] {
  const [baseline] = names
  const identity = ({ arm, unit, taskId, rep }: AnytimePath) => ({
    arm,
    pairKey: unit,
    repKey: JSON.stringify([taskId, rep]),
  })
  const comparable = budget === null || budget.axis === axis
  const rows = paths.map((path) => {
    const reading = read(path)
    const { attempt, end } = path
    return {
      ...identity(path),
      formation: path.formation,
      metrics: {
        value: comparable && 'value' in reading ? reading.value : null,
        ...(attempt ? end : { elapsedMs: null, tokens: null, usd: null }),
      },
    }
  })
  return names.map((arm) => {
    const { readings } = prepareArmPopulations(rows, paths.map(identity), {
      baselineArm: baseline!,
      candidateArm: arm,
    })
    return readings.at(-1)!
  })
}

function notShown(
  analysis: Omit<AnytimeAnalysis, 'notShown'>,
  altered: number,
  limits: readonly string[] = [],
): string[] {
  const { axis, baseline, budget, decision, paths, judges, rule, spend } = analysis
  const count = (test: (path: AnytimePath) => boolean) => paths.filter(test).length
  const runs = (n: number) => `${n} of ${paths.length} runs`
  const out: string[] = [...limits]
  const spends = paths.flatMap(({ attempt, earlier }) =>
    (attempt ? [...earlier, attempt] : earlier).flatMap(({ checkpoints, end }) => [
      ...checkpoints.map(({ spend }) => spend),
      end.spend,
    ]),
  )
  if (spends.length > 0 && spends.every(({ unknown }) => unknown === NO_RECEIPT)) {
    out.push('How models or agents compare: no run recorded a model call, by receipt or by meter.')
  }
  if (budget === null) {
    out.push(
      'A verdict: no budget was declared before the run, so every comparison is exploratory.',
    )
  } else if (axis !== budget.axis) {
    out.push(
      `A verdict on this axis: the budget was declared on ${budget.axis}, so this view is exploratory.`,
    )
  }
  for (const { arm, verdict, why, losses } of decision) {
    if (verdict === 'not-shown') out.push(`Whether ${arm} beats the baseline: ${why}.`)
    else out.push(rareCases(arm, verdict, losses))
  }
  if (Object.keys(judges).length === 0) out.push('Quality: nothing has been judged yet.')
  const unused = Object.keys(judges).filter((judge) => !rule.decidedBy.includes(judge))
  if (unused.length > 0) {
    out.push(
      `Whether ${unused.join(' and ')} would rank the arms alike: scored this run too, and counts in no verdict.`,
    )
  }
  if (budget !== null && spend.length > 0) {
    out.push(...unequalSpend(spend, baseline, budget.axis), ...mixedSources(analysis))
    const over = spend.reduce((sum, { overCap }) => sum + overCap, 0)
    if (over > 0) {
      out.push(
        `A cap that every run kept: ${runs(over)} spent more than the declared cap of ${budget.cap} ${UNITS[budget.axis]}. Their later work has no part in the verdict.`,
      )
    }
  }
  out.push(...restsOnMeters(analysis), ...paidElsewhere(analysis), ...severalMeters(analysis))
  const unscored = count(
    ({ attempt, points }) =>
      attempt?.unretained !== undefined || points.some(({ value }) => value === null),
  )
  if (unscored > 0 && Object.keys(judges).length > 0) {
    out.push(`The quality of every version: ${runs(unscored)} hold a version without a score.`)
  }
  const unknown = paths.filter(
    ({ before, points }) => before[axis] === null || points.some(({ at }) => at === null),
  )
  if (unknown.length > 0) {
    out.push(
      `Where every version belongs: ${runs(unknown.length)} hold a version of unknown spend, for example because ${whyUnknown(unknown[0]!, axis)}.`,
    )
  }
  const again = count(({ earlier }) => earlier.length > 0)
  if (again > 0) {
    out.push(
      `What an attempt had before it was started again: ${runs(again)} were. The spend of every attempt counts, and only the last one's work does.`,
    )
  }
  const unformed = count(({ formation }) => formation.formed === null)
  if (unformed > 0) {
    out.push(`Whether the declared team formed: unknown for ${runs(unformed)}.`)
  }
  if (altered > 0) {
    out.push(`${altered} retained version(s), whose bytes no longer match their digest.`)
  }
  return out
}

const UNITS: Record<ResourceAxis, string> = { elapsedMs: 'ms', tokens: 'tokens', usd: 'dollars' }

function inUnits(axis: ResourceAxis, value: number): string {
  const short = Number(value.toPrecision(4))
  return `${short < 1 ? String(short) : short.toLocaleString('en-US')} ${UNITS[axis]}`
}

/** Why a run holds a version that has no place on the axis. */
function whyUnknown({ before, earlier, points }: AnytimePath, axis: ResourceAxis): string {
  if (before[axis] !== null) {
    return points.find(({ at }) => at === null)?.checkpoint.spend.unknown ?? 'none was recorded'
  }
  if (axis === 'elapsedMs') return 'an earlier attempt was cut short, and nobody knows when'
  const past = earlier.find(({ end }) => end.spend[axis] === null)
  return `an earlier attempt spent an unknown amount: ${past?.end.spend.unknown ?? 'none was recorded'}`
}

/**
 * What could overturn a verdict about the average without showing in it: rare large losses when it
 * is `better`, rare large gains when it is `worse`. A sample without one says little about how rare
 * they are.
 */
function rareCases(
  arm: string,
  verdict: 'better' | 'worse',
  { units, collapse, collapsed, soared }: AnytimeDecision['losses'],
) {
  const better = verdict === 'better'
  const size = Number(collapse.toFixed(3))
  const seen = better ? collapsed : soared
  const did = better ? 'lost' : 'gained'
  if (seen > 0) {
    return `That ${arm} is ${verdict} on every task: it ${did} ${size} or more on ${seen} of ${units} units. The verdict is about the average.`
  }
  const share = Number((100 * (1 - 0.05 ** (1 / units))).toFixed(0))
  const [happens, weighs] = better
    ? ['collapses', 'losses could outweigh the gain']
    : ['wins big', 'gains could outweigh the loss']
  return `Whether ${arm} ${happens} now and then: no unit ${did} ${size} or more, but ${units} units cannot rule one out on up to ${share}% of tasks, and rare large ${weighs}.`
}

/** Arms are compared by what they had at a budget, and one may have stopped long before it. */
function unequalSpend(
  spend: readonly AnytimeArmSpend[],
  baseline: string,
  declared: ResourceAxis,
): string[] {
  const base = spend.find(({ arm }) => arm === baseline)!.handedIn
  return spend.flatMap(({ arm, handedIn }) =>
    AXES.flatMap((axis) => {
      const [a, b] = [handedIn[axis], base[axis]]
      // Time beside a token budget is on the page; it says more about the service than the arm.
      if (a === null || b === null || (axis === 'elapsedMs' && declared !== axis)) return []
      if (Math.max(a, b) <= 1.25 * Math.min(a, b)) return []
      const text = (value: number) => {
        const short = Number(value.toPrecision(3))
        return short < 1 ? String(short) : short.toLocaleString('en-US')
      }
      return [
        `${arm} and ${baseline} at equal spend: the work compared had cost ${text(a)} ${UNITS[axis]} on average for ${arm} and ${text(b)} for ${baseline}.`,
      ]
    }),
  )
}

/** A meter's word that it covers the whole attempt is a claim, and nothing in the run checks it. */
function restsOnMeters({ arms, axis, paths }: Omit<AnytimeAnalysis, 'notShown'>): string[] {
  if (axis === 'elapsedMs') return []
  return arms.flatMap(({ arm }) => {
    const own = paths.filter((path) => path.arm === arm)
    const meters = new Set<string>()
    const resting = own.filter(({ points }) => {
      const metered = points.filter(
        ({ at, checkpoint: { spend } }) => at !== null && spend.source === 'executor',
      )
      for (const { checkpoint } of metered) meters.add(`'${checkpoint.spend.meter}'`)
      return metered.length > 0
    })
    if (resting.length === 0) return []
    return [
      `Whether ${arm} had spent more than it says: ${resting.length} of ${own.length} runs place work by the meter ${[...meters].sort().join(' and ')}, which says that it reads the whole attempt. No receipt confirms a reading, and whatever it missed makes ${arm} look cheaper.`,
    ]
  })
}

/** A run that spent outside the ledger says something about the arm's other runs too. */
function paidElsewhere({ arms, axis, paths }: Omit<AnytimeAnalysis, 'notShown'>): string[] {
  if (axis === 'elapsedMs') return []
  return arms.flatMap(({ arm }) => {
    const own = paths.filter((path) => path.arm === arm)
    const outside = own.filter(({ attempt, earlier }) =>
      [...earlier, ...(attempt ? [attempt] : [])].some(({ checkpoints }) =>
        checkpoints.some(
          ({ spend }) => spend[axis] === null && spend.unknown?.includes(OUTSIDE_LEDGER),
        ),
      ),
    )
    if (outside.length === 0) return []
    return [
      `That the ledger holds all ${arm} spent: on ${outside.length} of ${own.length} runs its own meter read more than its receipts. The spend of those runs is unknown, and any other run of it may have cost more than shown.`,
    ]
  })
}

/**
 * Nothing tells whether two meters read the same work, or whether one that fell started again, so
 * no readings are ever added. Receipts above each of them do not show that they hold all of them.
 */
function severalMeters({ arms, axis, paths }: Omit<AnytimeAnalysis, 'notShown'>): string[] {
  if (axis === 'elapsedMs') return []
  return arms.flatMap(({ arm }) => {
    const own = paths.filter((path) => path.arm === arm)
    const attempts = (path: AnytimePath) =>
      [...path.earlier, ...(path.attempt ? [path.attempt] : [])].map(({ checkpoints }) =>
        checkpoints.flatMap(({ spend }) => readingOf(spend) ?? []),
      )
    const runsWith = (metersOf: (readings: MeterReading[]) => string[]) => {
      const found = own
        .map((path) => attempts(path).flatMap(metersOf))
        .filter(({ length }) => length > 0)
      const names = [...new Set(found.flat())].sort().map((name) => `'${name}'`)
      return { runs: `on ${found.length} of ${own.length} runs`, names }
    }
    const several = runsWith((readings) => {
      const names = new Set(readings.map(({ meter }) => meter))
      return names.size > 1 ? [...names] : []
    })
    const fell = runsWith(fallenMeters)
    return [
      ...(several.names.length === 0
        ? []
        : [
            `Whether ${arm} had spent more than it says: ${several.runs} it gave readings of the meters ${several.names.join(', ')}. They are not added together. If each read work of its own, ${arm} looks cheaper than it was.`,
          ]),
      ...(fell.names.length === 0
        ? []
        : [
            `Whether ${arm} had spent more than it says: ${fell.runs} a reading of ${fell.names.join(', ')} was below the one before it. The two are not added together. If the meter had started again, ${arm} looks cheaper than it was.`,
          ]),
    ]
  })
}

/** The meters that read less than they had before, which a cumulative reading never does. */
function fallenMeters(readings: readonly MeterReading[]): string[] {
  const last = new Map<string, MeterReading>()
  return readings.flatMap((reading) => {
    const before = last.get(reading.meter)
    last.set(reading.meter, reading)
    const fell = (['tokens', 'usd'] as const).some((axis) => {
      const now = reading[axis]
      return now !== undefined && isAbove(axis, before?.[axis] ?? 0, now)
    })
    return fell ? [reading.meter] : []
  })
}

/** Receipts and meters may not count the same classes of token. */
function mixedSources({ arms, axis, paths }: Omit<AnytimeAnalysis, 'notShown'>): string[] {
  if (axis === 'elapsedMs') return []
  const sources = arms.map(({ arm }) => {
    const names = paths
      .filter((path) => path.arm === arm)
      .flatMap(({ points }) =>
        points.flatMap(({ at, checkpoint: { spend } }) =>
          at === null || spend.source === null
            ? []
            : [spend.source === 'receipts' ? 'settled receipts' : `the meter '${spend.meter}'`],
        ),
      )
    return { arm, names: [...new Set(names)].sort() }
  })
  if (new Set(sources.flatMap(({ names }) => names)).size < 2) return []
  const list = sources
    .filter(({ names }) => names.length > 0)
    .map(({ arm, names }) => `${arm} by ${names.join(' and ')}`)
  return [
    `That spend means the same for every arm: it was read for ${list.join(', ')}, and these may count different things.`,
  ]
}
