/**
 * What each way of organizing the work had to show for every amount it had spent. Reads what
 * `runArms` retained and `scoreCheckpoints` judged, for finished, failed, killed and still running
 * attempts alike. The runner decides nothing here and the arms never see any of it.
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
import { NO_RECEIPT } from './campaign/checkpoint-writer'
import {
  type RetainedAttempt,
  readAttempts,
  readCheckpointArtifact,
  readCheckpointScores,
} from './campaign/checkpoints'
import { type ArmBudget, type ResourceAxis, readArmRoster } from './campaign/run-arms'
import { type CampaignStorage, fsCampaignStorage } from './campaign/storage'
import type { CampaignCheckpoint, JudgeScore } from './campaign/types'
import { ValidationError } from './errors'
import { decidePairedPromotion, type PairedPromotionDecision } from './paired-promotion-decision'

/** Why an assigned run has no reading at a budget. */
export type AnytimeMissing =
  | 'nothing-submitted'
  | 'unscored'
  | 'stopped-early'
  | 'spend-unknown'
  | 'no-attempt'

/** An event an arm recorded with `ctx.trace.span('mark.<kind>', { label, member })`. */
export interface AnytimeMark {
  elapsedMs: number
  kind: string
  label?: string
  member?: string
}

export interface AnytimePoint {
  checkpoint: CampaignCheckpoint
  /** Spend on the analysis axis by which this work was there to read: when it was retained, or
   *  when the submission before it was, if that is the same work. Null: unknown. */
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
  points: AnytimePoint[]
  marks: AnytimeMark[]
  formation: ArmFormationVerdict
}

export interface AnytimeReading {
  /** Every run the plan assigned to the arm. */
  assigned: number
  read: number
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
  /** Candidate minus baseline over the runs both arms have a reading for. */
  observed: PairedPromotionDecision
  /** The same rule with every missing run counted against the candidate. */
  worstCase: PairedPromotionDecision
  /** Assigned task and repetition pairs that lack a reading in either arm. */
  unread: number
}

export interface AnytimeAnalysis {
  schemaVersion: 1
  axis: ResourceAxis
  baseline: string
  /** The baseline first, then the other arms by name. */
  arms: Array<{ arm: string; ref: string }>
  budget: ArmBudget | null
  scoreRange: readonly [number, number]
  /** The judge versions the values come from. */
  judges: Record<string, string>
  paths: AnytimePath[]
  /** Every arm at the same budgets: wherever some run retained a version or ended, and those declared. */
  curves: AnytimeCurvePoint[]
  /** Only at the budget declared before the run, on its own axis. */
  decision: AnytimeDecision[]
  /** Every assigned run: how often each arm formed, and what it spent. */
  populations: ArmPopulationReading[]
  /** Runs whose final submission reached the target, and all the arm's spend over them. */
  target: Array<{ arm: string; reached: number; of: number; spendPerSuccess: number | null }> | null
  /** Different works each arm submitted, over all tasks. */
  distinctSubmitted: Record<string, number>
  /** Text of every retained version, by digest. A version missing here did not verify. */
  works: Record<string, string>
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
  /** The lowest and highest value possible. Default [0, 1]. */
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

/** A reading, or why there is none. */
type Read = { value: number } | { missing: AnytimeMissing }
type Failure = NonNullable<AnalyzeAnytimeOptions['failure']>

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
  const valueOf = options.value ?? onlyComposite(judges)
  const attempts = groupBy(
    readAttempts({ runDir: options.runDir, storage }),
    ({ cellId }) => cellId,
  )
  const works: Record<string, string> = {}
  const altered = new Set<string>()

  const paths = roster.cells.map(({ cellId, arm, taskId, taskDigest, unit, rep }): AnytimePath => {
    const all = attempts.get(cellId) ?? []
    const attempt = all.at(-1) ?? null
    let spent = 0
    let submitted: string | undefined
    const points = (attempt?.checkpoints ?? []).map((checkpoint): AnytimePoint => {
      const { sha256, seq } = checkpoint
      if (works[sha256] === undefined) {
        try {
          const work = readCheckpointArtifact(attempt!, seq, storage)
          works[sha256] = typeof work === 'string' ? work : JSON.stringify(work, null, 2)
        } catch (error) {
          if (!(error instanceof ValidationError)) throw error
          altered.add(sha256)
        }
      }
      const scores = scoresOf(taskId, taskDigest, sha256)
      const value = Object.keys(scores).length === 0 ? null : valueOf(scores)
      if (value !== null && !(value >= scoreRange[0] && value <= scoreRange[1])) {
        throw new ValidationError(
          `analyzeAnytime: a value of ${value} lies outside scoreRange [${scoreRange.join(', ')}]`,
        )
      }
      // Spend is cumulative, so a meter that reads below an earlier receipt cannot lower it.
      const reading = axis === 'elapsedMs' ? checkpoint.elapsedMs : checkpoint.spend[axis]
      if (reading !== null) spent = Math.max(spent, reading)
      const known = reading !== null || (checkpoint.submitted && sha256 === submitted)
      if (checkpoint.submitted) submitted = known ? sha256 : undefined
      return { checkpoint, at: known ? spent : null, value, scores }
    })
    return {
      arm,
      taskId,
      unit,
      rep,
      attempt,
      earlier: all.slice(0, -1),
      points,
      marks: attempt ? readMarks(attempt, storage) : [],
      formation:
        attempt === null
          ? { formed: null, reason: 'no attempt started' }
          : (options.formation?.(attempt) ?? { formed: null, reason: 'not checked' }),
    }
  })

  const byArm = groupBy(paths, ({ arm }) => arm)
  const reader = (at: number) => (path: AnytimePath) => readSubmitted(path, axis, at, failure)
  const steps = stepsOf(paths, axis, axis === budget?.axis ? budget : null)
  const curves = names.flatMap((arm) => {
    const mine = byArm.get(arm)!
    return steps.map((at): AnytimeCurvePoint => {
      const best = mine.map((path) => readBest(path, axis, at, failure))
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

  const { target } = options
  const distinctSubmitted = Object.fromEntries(
    names.map((arm) => [
      arm,
      new Set(
        byArm.get(arm)!.flatMap(({ taskId, points }) =>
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
    paths,
    curves,
    decision,
    populations: populationsOf(paths, names, reader(budget?.decideAt ?? Infinity), axis, budget),
    target:
      target === undefined
        ? null
        : names.map((arm) => {
            const mine = byArm.get(arm)!
            const reached = mine.map(reader(Infinity)).filter(
              (read) => 'value' in read && read.value >= target,
            ).length
            const spent = mine
              .flatMap(({ attempt, earlier }) => [...earlier, ...(attempt ? [attempt] : [])])
              .map(({ end }) => spendAt(end, axis))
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

function spendAt(end: RetainedAttempt['end'], axis: ResourceAxis): number | null {
  return axis === 'elapsedMs' ? end.elapsedMs : end.spend[axis]
}

/** Whether the run has any result past its last known spend, and if not, why not. */
function endedBefore(
  { attempt, points }: AnytimePath,
  axis: ResourceAxis,
  at: number,
  failure: Failure,
): AnytimeMissing | undefined {
  if (attempt === null) return 'no-attempt'
  const stopped =
    attempt.ended === 'unsettled' ||
    (attempt.ended === 'dispatch-failed' && failure(attempt) === 'service')
  if (!stopped) return undefined
  const end = spendAt(attempt.end, axis)
  const known = Math.max(0, end ?? 0, ...points.map((point) => point.at ?? 0))
  if (at <= known) return undefined
  // An unsettled attempt has no end to know; a settled one with unknown spend may have got there.
  const unknown = points.at(-1)?.at === null || (attempt.ended !== 'unsettled' && end === null)
  return unknown ? 'spend-unknown' : 'stopped-early'
}

/**
 * The versions retained by `at`, and the later ones that may have been. A version of unknown
 * spend was retained somewhere between the readings around it.
 */
function byBudget({ attempt, points }: AnytimePath, axis: ResourceAxis, at: number) {
  const end = attempt ? spendAt(attempt.end, axis) : null
  const within: AnytimePoint[] = []
  const perhaps: AnytimePoint[] = []
  points.forEach((point, index) => {
    const after = points.slice(index).find((later) => later.at !== null)?.at ?? end
    if ((point.at ?? after ?? Infinity) <= at) within.push(point)
    else if (
      point.at === null &&
      Math.max(0, ...points.slice(0, index).map((earlier) => earlier.at ?? 0)) <= at
    ) {
      perhaps.push(point)
    }
  })
  return { within, perhaps }
}

/** The latest work the run had submitted by `at`. */
function readSubmitted(
  path: AnytimePath,
  axis: ResourceAxis,
  at: number,
  failure: Failure,
): Read {
  const { attempt, points } = path
  // Returned work that could not be retained is still the arm's last submission.
  const lost = attempt?.unretained !== undefined
  if (attempt && !lost && !points.some(({ checkpoint }) => checkpoint.submitted)) {
    return { missing: 'nothing-submitted' }
  }
  const ended = endedBefore(path, axis, at, failure)
  if (ended) return { missing: ended }
  if (attempt && lost) {
    // It replaced every earlier version when the attempt ended, and nobody can score it.
    const end = spendAt(attempt.end, axis)
    if (at >= (end ?? Infinity)) return { missing: 'unscored' }
    const known = Math.max(0, ...points.map((point) => point.at ?? 0))
    if (end === null && at >= known) return { missing: 'spend-unknown' }
  }
  const { within, perhaps } = byBudget(path, axis, at)
  const latest = within.filter(({ checkpoint }) => checkpoint.submitted).at(-1)
  const other = perhaps.some(
    ({ checkpoint }) =>
      checkpoint.submitted && checkpoint.sha256 !== latest?.checkpoint.sha256,
  )
  if (other) return { missing: 'spend-unknown' }
  if (!latest) return { missing: 'nothing-submitted' }
  return latest.value === null ? { missing: 'unscored' } : { value: latest.value }
}

/** The best score any version had by `at`, and how many versions were looked at to find it. */
function readBest(
  path: AnytimePath,
  axis: ResourceAxis,
  at: number,
  failure: Failure,
): Read & { looks: number } {
  const ended = endedBefore(path, axis, at, failure)
  if (ended) return { missing: ended, looks: 0 }
  const { within, perhaps } = byBudget(path, axis, at)
  const scored = new Map(
    within.flatMap(({ checkpoint, value }): Array<[string, number]> =>
      value === null ? [] : [[checkpoint.sha256, value]],
    ),
  )
  const looks = scored.size
  const best = Math.max(...scored.values())
  if (perhaps.some(({ value }) => value === null || value > best)) {
    return { missing: 'spend-unknown', looks }
  }
  if (looks > 0) return { value: best, looks }
  return { missing: within.length > 0 ? 'unscored' : 'nothing-submitted', looks }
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
    paths.flatMap(({ attempt, points }) => [
      ...points.flatMap(({ at }) => at ?? []),
      ...(attempt ? [spendAt(attempt.end, axis) ?? []].flat() : []),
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

function unitMeans(
  paths: readonly AnytimePath[],
  valueOf: (index: number) => number | null,
): number[] {
  const units = groupBy(
    paths.map(({ unit }, index) => ({ unit, value: valueOf(index) })),
    ({ unit }) => unit,
  )
  return [...units.values()].flatMap((cells) => {
    const values = cells.flatMap(({ value }) => value ?? [])
    return values.length === 0 ? [] : [mean(values)]
  })
}

function summarize(
  paths: readonly AnytimePath[],
  reads: readonly Read[],
  [low, high]: readonly [number, number],
): AnytimeReading {
  const missing: AnytimeReading['missing'] = {
    'nothing-submitted': 0,
    unscored: 0,
    'stopped-early': 0,
    'spend-unknown': 0,
    'no-attempt': 0,
  }
  for (const read of reads) if ('missing' in read) missing[read.missing] += 1
  const filled = (fill: number | null) =>
    unitMeans(paths, (index) => {
      const read = reads[index]!
      return 'value' in read ? read.value : fill
    })
  const seen = filled(null)
  return {
    assigned: paths.length,
    read: reads.filter((read) => 'value' in read).length,
    missing,
    mean: seen.length === 0 ? null : mean(seen),
    bounds: { low: mean(filled(low)), high: mean(filled(high)) },
  }
}

function decide(input: {
  arm: string
  at: number
  baseline: readonly AnytimePath[]
  candidate: readonly AnytimePath[]
  read: (path: AnytimePath) => Read
  scoreRange: readonly [number, number]
  margin: number
  confidence: number
}): AnytimeDecision {
  const { arm, at, read, margin, confidence } = input
  const [low, high] = input.scoreRange
  const keyOf = ({ taskId, rep }: AnytimePath) => JSON.stringify([taskId, rep])
  const baselines = new Map(input.baseline.map((path) => [keyOf(path), read(path)]))
  // The plan crosses every arm with every task and repetition, so each run has its counterpart.
  const pairs = input.candidate.map((path) => ({
    before: baselines.get(keyOf(path))!,
    after: read(path),
  }))
  const both = pairs.map(({ before, after }) => 'value' in before && 'value' in after)
  /** Paired unit means; a missing run takes the given values, or leaves its pair out. */
  const compare = (missing: { before: number; after: number } | null, worse = false) => {
    const side = (which: 'before' | 'after') =>
      unitMeans(input.candidate, (index) => {
        const reading = pairs[index]![which]
        if (missing === null && !both[index]) return null
        return 'value' in reading ? reading.value : missing![which]
      })
    const [before, after] = worse ? [side('after'), side('before')] : [side('before'), side('after')]
    return decidePairedPromotion(before, after, {
      threshold: margin,
      confidence,
      studentTVeto: true,
    })
  }
  const observed = compare(null)
  const worstCase = compare({ before: high, after: low })
  const unread = both.filter((read) => !read).length
  const verdict =
    observed.promote && worstCase.promote
      ? 'better'
      : compare(null, true).promote && compare({ before: low, after: high }, true).promote
        ? 'worse'
        : 'not-shown'
  return { arm, at, verdict, why: whyOf(verdict, observed, unread, margin), observed, worstCase, unread }
}

function whyOf(
  verdict: AnytimeDecision['verdict'],
  observed: PairedPromotionDecision,
  unread: number,
  margin: number,
): string {
  const { n, minimumPairs, delta, low, high, confidence } = observed
  const signed = (value: number) => `${value > 0 ? '+' : ''}${Number(value.toFixed(3))}`
  const level = Number((confidence * 100).toFixed(2))
  const interval =
    `${signed(delta)} on average, ${level}% interval ${signed(low)} to ${signed(high)}, ` +
    `over ${n} independent units`
  const missing = `${unread} assigned pair${unread === 1 ? '' : 's'} without a reading`
  if (verdict !== 'not-shown') {
    return unread === 0 ? interval : `${interval}; it holds even if the ${missing} went the other way`
  }
  if (n === 0) return 'no task has scored work from both arms by this budget'
  if (!observed.sufficient) {
    return `${n} independent unit${n === 1 ? ' has' : 's have'} a reading from both, and a decision needs ${minimumPairs}`
  }
  if (observed.indeterminate) return observed.indeterminateCause
  if (low > margin || high < -margin) {
    return unread > 0
      ? `${interval}, but it depends on leaving out ${missing}`
      : `${interval}, but too few units differ to rule out chance`
  }
  return `${interval}, so it may be ${margin === 0 ? 'zero' : `less than ${margin}`}`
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
    const end = path.attempt?.end
    return {
      ...identity(path),
      formation: path.formation,
      metrics: {
        value: comparable && 'value' in reading ? reading.value : null,
        elapsedMs: end?.elapsedMs ?? null,
        tokens: end?.spend.tokens ?? null,
        usd: end?.spend.usd ?? null,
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
  { axis, budget, decision, paths, judges }: Omit<AnytimeAnalysis, 'notShown'>,
  altered: number,
  limits: readonly string[] = [],
): string[] {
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
    out.push('A verdict: no budget was declared before the run, so every comparison is exploratory.')
  } else if (axis !== budget.axis) {
    out.push(
      `A verdict on this axis: the budget was declared on ${budget.axis}, so this view is exploratory.`,
    )
  }
  for (const { arm, verdict, why } of decision) {
    if (verdict === 'not-shown') out.push(`Whether ${arm} beats the baseline: ${why}.`)
  }
  if (Object.keys(judges).length === 0) out.push('Quality: nothing has been judged yet.')
  const unscored = count(
    ({ attempt, points }) =>
      attempt?.unretained !== undefined || points.some(({ value }) => value === null),
  )
  if (unscored > 0 && Object.keys(judges).length > 0) {
    out.push(`The quality of every version: ${runs(unscored)} hold a version without a score.`)
  }
  const unknown = count(({ points }) => points.some(({ at }) => at === null))
  if (unknown > 0) {
    out.push(`Where every version belongs: ${runs(unknown)} hold a version of unknown spend.`)
  }
  const again = count(({ earlier }) => earlier.length > 0)
  if (again > 0) {
    out.push(
      `What a restart cost: ${runs(again)} were started again, and each is read from its last start.`,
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
