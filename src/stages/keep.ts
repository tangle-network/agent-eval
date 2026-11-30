import { ValidationError } from '../errors'
import { compareCodeUnits } from '../ledger-core/canonical'
import { decidePairedPromotion, type PairedPromotionDecision } from '../paired-promotion-decision'
import {
  type ControlCheck,
  calibrationOf,
  checkPassAllK,
  controlsOn,
  type GraderCalibration,
  passAllK,
} from './checks'
import { checkRows, type PathMeasure, pathMeasures, pathOf } from './registry'
import type { MeasureDirection, MeasurementRow, StageRegistry } from './types'

/** Default resamples for a bootstrap the rule decides on, and the fewest it accepts. */
export const KEEP_RULE_RESAMPLES = { default: 2000, floor: 1000 } as const
/** Default judges on the target panel, and the fewest it accepts. */
export const KEEP_RULE_JUDGES = { default: 2, floor: 1 } as const

export interface KeepRuleSettings {
  path: string
  /** The measure the change is meant to improve. */
  target: { stage: string; metric: string }
  /** The configuration kept so far, and the one proposed in its place. */
  champion: string
  candidate: string
  /** The split the rule reads. Default `test`. */
  split?: string
  /** The ruler and harness to compare under, when the two candidates share more than one. */
  ruler?: string
  harness?: string
  /**
   * When the target is judged: the panel. `ids` names its judges; without it, the panel is every judge of the target
   * that may count (calibrated, unless `requireCalibratedJudges` is false). N (`count`) defaults to the number of `ids`,
   * else 2, and is at least 1; k (`quorum`), the judges that must see a gain, defaults to a majority of N and is at
   * least a majority. A judge off the panel is reported and does not count.
   */
  judges?: { count?: number; quorum?: number; ids?: string[] }
  /**
   * Floors added for this decision; each names a measure on the path. One on a measure's mean may only tighten a
   * declared floor. With `passAllK`, the floor is on the candidate's pass^k at that k, beside any floor on the mean,
   * and the measure must declare a pass.
   */
  floors?: Array<{ stage: string; metric: string; floor: number; passAllK?: number }>
  /** Calibrations of the path's judges under the ruler, from `calibrateGrader`. */
  calibrations?: readonly GraderCalibration[]
  /**
   * A judge counts on the target panel, and its rows count toward a judged floor, only with an admitted calibration
   * of that measure on the path under the ruler. Default true.
   */
  requireCalibratedJudges?: boolean
  /**
   * The path's negative controls must have failed under the ruler and harness, and when the target is a check, a
   * control must be required to fail it. Default true.
   */
  requireAdmittedRuler?: boolean
  /** Smallest gain in the target's units that counts. Default 0: the interval's lower bound must be above 0. */
  threshold?: number
  /** Default 0.95. */
  confidence?: number
  /** Bootstrap resamples. Default 2000, at least 1000. */
  resamples?: number
  /** Paired items each judge needs, beyond the estimator's own minimum. */
  minPairs?: number
  seed?: number
}

type EvaluatorVerdict = GraderCalibration['audit']['verdict']

export interface KeepJudgeVerdict {
  /** The judge, or null for a code check. */
  judge: string | null
  /** The judge's calibration verdict on the target under the ruler, `missing` without one, or null for a code check. */
  calibration: EvaluatorVerdict | 'missing' | null
  /** Whether this judge is on the panel and may count toward k. */
  counted: boolean
  /** Items both candidates were measured on by this judge. */
  pairs: number
  /** Items the champion was measured on and the candidate was not. Any refuses the gain. */
  candidateMissing: string[]
  /** Items the candidate was measured on and the champion was not. Any refuses the gain. */
  championMissing: string[]
  won: boolean
  /**
   * The paired decision, or null with no paired item. Its `delta`, `low` and `high` are gains: positive favours the
   * candidate whichever way the target improves.
   */
  decision: PairedPromotionDecision | null
}

export interface KeepFloorCheck {
  stage: string
  metric: string
  unit: string
  direction: MeasureDirection
  /** The judge whose rows were read, or null for a code check. */
  judge: string | null
  /** `mean` for a floor on the item mean, or the k of a floor on pass^k. */
  on: 'mean' | { passAllK: number }
  floor: number
  /** The candidate's value, or null when it was not measured there. */
  value: number | null
  items: number
  held: boolean
}

export interface KeepDecision {
  keep: boolean
  path: string
  split: string
  champion: string
  candidate: string
  /** The ruler and harness both candidates were compared under, or null when they share none. */
  ruler: string | null
  harness: string | null
  target: { stage: string; metric: string; unit: string; direction: MeasureDirection }
  /** The path's negative controls under the ruler and harness, or null when there is no common ruler. */
  controls: ControlCheck | null
  /** N and k when the target is judged, else null. */
  judgeCount: number | null
  quorum: number | null
  wins: number
  judges: KeepJudgeVerdict[]
  floors: KeepFloorCheck[]
  /** Every reason the candidate is not kept; empty when it is. */
  reasons: string[]
}

interface FloorRule {
  entry: PathMeasure
  floor: number
  passAllK?: number
}

/**
 * The keep rule, the same for every path. Under one ruler and harness, on the split: the path's negative controls
 * fail; the candidate is paired with the champion item by item on the target, on the same items, and the paired
 * interval's lower bound clears the threshold (`decidePairedPromotion`), for k of N calibrated judges when the target
 * is judged; and every floored measure on the path, the target included, holds its floor for the candidate. An
 * unmeasured floor does not hold.
 */
export function decideKeep(
  registry: StageRegistry,
  rows: readonly MeasurementRow[],
  settings: KeepRuleSettings,
): KeepDecision {
  checkRows(registry, rows)
  const path = pathOf(registry, settings.path)
  const measures = pathMeasures(registry, path.id)
  const onPath = (stage: string, metric: string) =>
    measures.find((entry) => entry.stage === stage && entry.measure.metric === metric)
  const target = onPath(settings.target.stage, settings.target.metric)
  if (!target) {
    throw new ValidationError(
      `keep rule: ${settings.target.stage}.${settings.target.metric} is not a measure on path '${path.id}'`,
    )
  }
  if (settings.champion === settings.candidate) {
    throw new ValidationError('keep rule: the champion and the candidate must differ')
  }
  const split = settings.split ?? 'test'
  const confidence = settings.confidence ?? 0.95
  if (!(confidence > 0.5 && confidence < 1)) {
    throw new ValidationError(`keep rule: confidence must lie in (0.5, 1), got ${confidence}`)
  }
  const resamples = settings.resamples ?? KEEP_RULE_RESAMPLES.default
  if (!Number.isInteger(resamples) || resamples < KEEP_RULE_RESAMPLES.floor) {
    throw new ValidationError(
      `keep rule: resamples must be an integer of at least ${KEEP_RULE_RESAMPLES.floor}, got ${resamples}`,
    )
  }
  const threshold = settings.threshold ?? 0
  if (!Number.isFinite(threshold)) throw new ValidationError('keep rule: threshold must be finite')
  if (
    settings.minPairs !== undefined &&
    (!Number.isSafeInteger(settings.minPairs) || settings.minPairs < 1)
  ) {
    throw new ValidationError(
      `keep rule: minPairs must be a positive integer, got ${settings.minPairs}`,
    )
  }
  const judged = target.measure.grader === 'judge'
  const panelIds = settings.judges?.ids
  let judgeCount: number | null = null
  let quorum: number | null = null
  if (judged) {
    if (panelIds !== undefined) {
      if (
        panelIds.length === 0 ||
        panelIds.some((id) => typeof id !== 'string' || id.length === 0) ||
        new Set(panelIds).size !== panelIds.length
      ) {
        throw new ValidationError('keep rule: judges.ids names each panel judge once')
      }
    }
    judgeCount = settings.judges?.count ?? panelIds?.length ?? KEEP_RULE_JUDGES.default
    if (!Number.isInteger(judgeCount) || judgeCount < KEEP_RULE_JUDGES.floor) {
      throw new ValidationError(
        `keep rule: the judge count must be an integer of at least ${KEEP_RULE_JUDGES.floor}, got ${judgeCount}`,
      )
    }
    if (panelIds !== undefined && panelIds.length !== judgeCount) {
      throw new ValidationError(
        `keep rule: judges.ids names ${panelIds.length} judges and the count is ${judgeCount}`,
      )
    }
    const majority = Math.floor(judgeCount / 2) + 1
    quorum = settings.judges?.quorum ?? majority
    if (!Number.isInteger(quorum) || quorum < majority || quorum > judgeCount) {
      throw new ValidationError(
        `keep rule: the quorum must be an integer from a majority (${majority}) to the judge count (${judgeCount}), got ${quorum}`,
      )
    }
  } else if (settings.judges !== undefined) {
    throw new ValidationError(
      `keep rule: ${target.stage}.${target.measure.metric} is graded by code, so the rule takes no judge panel`,
    )
  }
  const floors = floorRules(measures, settings.floors ?? [], onPath, path.id)

  const name = `${target.stage}.${target.measure.metric}`
  const decision = (fields: Partial<KeepDecision> & { reasons: string[] }): KeepDecision => ({
    keep: fields.reasons.length === 0,
    path: path.id,
    split,
    champion: settings.champion,
    candidate: settings.candidate,
    ruler: null,
    harness: null,
    target: {
      stage: target.stage,
      metric: target.measure.metric,
      unit: target.measure.unit,
      direction: target.measure.direction,
    },
    controls: null,
    judgeCount,
    quorum,
    wins: 0,
    judges: [],
    floors: [],
    ...fields,
  })

  // One ruler and one harness: rows measured by different rulers or run by different harnesses never pair.
  const onSplit = rows.filter(
    (row) =>
      row.path === path.id &&
      row.split === split &&
      (settings.ruler === undefined || row.ruler === settings.ruler) &&
      (settings.harness === undefined || row.harness === settings.harness),
  )
  const scopesOf = (candidate: string) =>
    new Set(
      onSplit
        .filter(
          (r) =>
            r.candidate === candidate &&
            r.stage === target.stage &&
            r.metric === target.measure.metric,
        )
        .map((r) => JSON.stringify([r.ruler, r.harness])),
    )
  const championScopes = scopesOf(settings.champion)
  const shared = [...scopesOf(settings.candidate)]
    .filter((scope) => championScopes.has(scope))
    .sort(compareCodeUnits)
  if (shared.length !== 1) {
    const reason =
      shared.length === 0
        ? `${name}: the champion and the candidate share no ruler and harness on the ${split} split, so they do not compare`
        : `${name}: the candidates share ${shared.length} rulers and harnesses on the ${split} split; name one`
    return decision({ reasons: [reason] })
  }
  const [ruler, harness] = JSON.parse(shared[0]!) as [string, string]
  const scoped = onSplit.filter((row) => row.ruler === ruler && row.harness === harness)
  const reasons: string[] = []
  const requireCalibrated = settings.requireCalibratedJudges ?? true
  const verdictOf = (stage: string, metric: string, judge: string | null) =>
    judge === null
      ? null
      : (calibrationOf(settings.calibrations, { path: path.id, stage, metric, judge, ruler })?.audit
          .verdict ?? 'missing')
  const mayCount = (stage: string, metric: string, judge: string | null) =>
    judge === null || !requireCalibrated || verdictOf(stage, metric, judge) === 'admit'

  // The controls are read beside the two candidates only, under the graders this decision may count: a third
  // candidate's items, or a judge that cannot count, neither proves nor refuses the ruler for this pair.
  const controlIds = new Set((path.controls ?? []).map((control) => control.candidate))
  const controls = controlsOn(
    registry,
    scoped.filter(
      (row) =>
        (row.candidate === settings.champion ||
          row.candidate === settings.candidate ||
          controlIds.has(row.candidate)) &&
        mayCount(row.stage, row.metric, row.judge),
    ),
    path.id,
  )
  if (settings.requireAdmittedRuler ?? true) {
    if (controls.status !== 'admitted') {
      reasons.push(...controls.reasons.map((reason) => `ruler ${controls.status}: ${reason}`))
    }
    const tested = (path.controls ?? []).some((control) =>
      control.mustFail.some(
        (check) => check.stage === target.stage && check.metric === target.measure.metric,
      ),
    )
    if (target.measure.pass !== undefined && !tested) {
      reasons.push(`ruler: no negative control must fail ${name}, so the controls do not test it`)
    }
  }

  // The target: one paired comparison per judge (or one, for a code check), on item means over the same items.
  const targetRows = scoped.filter(
    (row) =>
      row.stage === target.stage &&
      row.metric === target.measure.metric &&
      (row.candidate === settings.champion || row.candidate === settings.candidate),
  )
  const seen = [...new Set(targetRows.map((row) => row.judge))].sort(compareJudges)
  const verdicts: KeepJudgeVerdict[] = [
    ...seen,
    ...(panelIds ?? []).filter((id) => !seen.includes(id)),
  ].map((judge) => {
    const champion = itemStats(
      targetRows.filter((r) => r.judge === judge && r.candidate === settings.champion),
    )
    const candidate = itemStats(
      targetRows.filter((r) => r.judge === judge && r.candidate === settings.candidate),
    )
    const items = [...champion.keys()].filter((item) => candidate.has(item)).sort(compareCodeUnits)
    const candidateMissing = [...champion.keys()]
      .filter((item) => !candidate.has(item))
      .sort(compareCodeUnits)
    const championMissing = [...candidate.keys()]
      .filter((item) => !champion.has(item))
      .sort(compareCodeUnits)
    let paired: PairedPromotionDecision | null = null
    if (items.length > 0) {
      const before = items.map((item) => champion.get(item)!.mean)
      const after = items.map((item) => candidate.get(item)!.mean)
      // A binary target measured once per item is paired binary data; otherwise its item means are continuous.
      const single = items.every(
        (item) => champion.get(item)!.n === 1 && candidate.get(item)!.n === 1,
      )
      const higher = target.measure.direction === 'higher'
      paired = decidePairedPromotion(higher ? before : after, higher ? after : before, {
        threshold,
        confidence,
        resamples,
        ...(target.measure.binary && single ? { binaryScale: 1 } : { continuous: true }),
        ...(settings.minPairs === undefined ? {} : { minPairs: settings.minPairs }),
        ...(settings.seed === undefined ? {} : { seed: settings.seed }),
      })
    }
    return {
      judge,
      calibration: verdictOf(target.stage, target.measure.metric, judge),
      counted: false,
      pairs: items.length,
      candidateMissing,
      championMissing,
      won:
        paired !== null &&
        paired.promote &&
        candidateMissing.length === 0 &&
        championMissing.length === 0,
      decision: paired,
    }
  })

  const label = (judge: string | null) => `${name}${judge === null ? '' : ` (${judge})`}`
  const coverageReasons = (verdict: KeepJudgeVerdict, outcome: boolean): string[] => {
    const out: string[] = []
    const where = label(verdict.judge)
    if (verdict.candidateMissing.length > 0) {
      out.push(
        `${where}: the candidate was not measured on ${verdict.candidateMissing.length} of the ${verdict.pairs + verdict.candidateMissing.length} items the champion was`,
      )
    }
    if (verdict.championMissing.length > 0) {
      out.push(
        `${where}: the champion was not measured on ${verdict.championMissing.length} of the ${verdict.pairs + verdict.championMissing.length} items the candidate was`,
      )
    }
    const d = verdict.decision
    if (d === null) {
      if (out.length === 0) out.push(`${where}: no item was measured on both candidates`)
    } else if (!d.sufficient) {
      out.push(`${where}: ${verdict.pairs} paired items, ${d.minimumPairs} needed`)
    } else if (outcome && !d.promote) {
      out.push(
        d.indeterminate
          ? `${where}: the paired interval is indeterminate (${d.indeterminateCause})`
          : `${where}: the paired gain is ${round(d.delta)}, interval [${round(d.low)}, ${round(d.high)}], which does not clear ${threshold}${d.exactTestVetoes ? "; McNemar's exact test does not reject" : ''}`,
      )
    }
    return out
  }

  let counted: KeepJudgeVerdict[]
  if (!judged) {
    counted = verdicts
    for (const verdict of counted) verdict.counted = true
    if (counted.length === 0) reasons.push(`${name}: no item was measured on both candidates`)
    for (const verdict of counted) reasons.push(...coverageReasons(verdict, true))
  } else {
    const may = (verdict: KeepJudgeVerdict) =>
      mayCount(target.stage, target.measure.metric, verdict.judge)
    const calibrationReason = (verdict: KeepJudgeVerdict) =>
      verdict.calibration === 'missing'
        ? `${name}: judge '${verdict.judge}' has no calibration under ruler '${ruler}'`
        : `${name}: judge '${verdict.judge}' calibration is ${verdict.calibration} under ruler '${ruler}'`
    if (panelIds !== undefined) {
      counted = []
      for (const id of panelIds) {
        const verdict = verdicts.find((v) => v.judge === id)!
        if (!may(verdict)) reasons.push(calibrationReason(verdict))
        else {
          verdict.counted = true
          counted.push(verdict)
        }
      }
    } else {
      counted = verdicts.filter(may)
      for (const verdict of counted) verdict.counted = true
      if (counted.length !== judgeCount) {
        const left = verdicts.filter((v) => !v.counted).map(calibrationReason)
        reasons.push(
          `${name} has ${counted.length} ${requireCalibrated ? 'calibrated ' : ''}judges on the ${split} split; the rule is set to ${judgeCount}` +
            (counted.length > judgeCount! ? '; name the panel with judges.ids' : '') +
            (left.length > 0 ? ` (${left.join('; ')})` : ''),
        )
      }
    }
    for (const verdict of counted) reasons.push(...coverageReasons(verdict, false))
  }
  const wins = counted.filter((verdict) => verdict.won).length
  if (judged && counted.length === judgeCount && wins < quorum!) {
    reasons.push(`${wins} of ${judgeCount} judges saw a gain on ${name}; ${quorum} must`)
  }

  // Every floored measure on the path, the target included, for the candidate.
  const floorChecks: KeepFloorCheck[] = []
  for (const rule of floors) {
    const { stage, measure } = rule.entry
    const isTarget = stage === target.stage && measure.metric === target.measure.metric
    const own = (candidate: string, judge: string | null) =>
      scoped.filter(
        (row) =>
          row.candidate === candidate &&
          row.stage === stage &&
          row.metric === measure.metric &&
          row.judge === judge,
      )
    const what = `${stage}.${measure.metric}${rule.passAllK === undefined ? '' : ` pass^${rule.passAllK}`}`
    const higher = rule.passAllK !== undefined || measure.direction === 'higher'
    const graders: Array<string | null> =
      measure.grader === 'code'
        ? [null]
        : isTarget
          ? counted.map((verdict) => verdict.judge)
          : [
              ...new Set(
                scoped
                  .filter(
                    (row) =>
                      (row.candidate === settings.candidate ||
                        row.candidate === settings.champion) &&
                      row.stage === stage &&
                      row.metric === measure.metric,
                  )
                  .map((row) => row.judge),
              ),
            ]
              .filter((judge) => mayCount(stage, measure.metric, judge))
              .sort(compareJudges)
    if (graders.length === 0) {
      const measured = scoped.some(
        (row) =>
          row.candidate === settings.candidate &&
          row.stage === stage &&
          row.metric === measure.metric,
      )
      reasons.push(
        measured
          ? `${what}: no calibrated judge measured it under ruler '${ruler}'`
          : `${what} has a floor of ${rule.floor} and was not measured`,
      )
      floorChecks.push({
        stage,
        metric: measure.metric,
        unit: rule.passAllK === undefined ? measure.unit : 'ratio',
        direction: higher ? 'higher' : 'lower',
        judge: null,
        on: rule.passAllK === undefined ? 'mean' : { passAllK: rule.passAllK },
        floor: rule.floor,
        value: null,
        items: 0,
        held: false,
      })
      continue
    }
    for (const judge of graders) {
      const where = `${what}${judge === null ? '' : ` (${judge})`}`
      const mine = own(settings.candidate, judge)
      const championItems = new Set(own(settings.champion, judge).map((row) => row.item))
      const mineItems = new Set(mine.map((row) => row.item))
      const missing = [...championItems].filter((item) => !mineItems.has(item)).length
      let value: number | null
      let items: number
      let complete = true
      if (rule.passAllK === undefined) {
        const means = [...itemStats(mine).values()].map((stat) => stat.mean)
        value = means.length === 0 ? null : mean(means)
        items = means.length
      } else {
        const reliability = passAllK(mine, measure, rule.passAllK)
        value = reliability.value
        items = reliability.complete
        complete = reliability.incomplete.length === 0
        if (!complete && mine.length > 0) {
          reasons.push(
            `${where}: ${reliability.incomplete.length} items have fewer than ${rule.passAllK} trials`,
          )
        }
      }
      if (missing > 0 && mine.length > 0) {
        reasons.push(
          `${where}: the candidate was not measured on ${missing} of the ${championItems.size} items the champion was`,
        )
      }
      const meets = value !== null && (higher ? value >= rule.floor : value <= rule.floor)
      if (mine.length === 0)
        reasons.push(`${where} has a floor of ${rule.floor} and was not measured`)
      else if (value !== null && !meets) {
        const unit = rule.passAllK === undefined ? ` ${measure.unit}` : ''
        reasons.push(
          `${where} is ${round(value)}${unit}, ${higher ? 'below' : 'above'} its floor of ${rule.floor}`,
        )
      }
      floorChecks.push({
        stage,
        metric: measure.metric,
        unit: rule.passAllK === undefined ? measure.unit : 'ratio',
        direction: higher ? 'higher' : 'lower',
        judge,
        on: rule.passAllK === undefined ? 'mean' : { passAllK: rule.passAllK },
        floor: rule.floor,
        value,
        items,
        held: meets && complete && missing === 0,
      })
    }
  }

  return decision({
    ruler,
    harness,
    controls,
    wins,
    judges: verdicts,
    floors: floorChecks,
    reasons,
  })
}

/** The declared floors and those the settings add, keyed by measure and by what they read; settings only tighten. */
function floorRules(
  measures: readonly PathMeasure[],
  added: NonNullable<KeepRuleSettings['floors']>,
  onPath: (stage: string, metric: string) => PathMeasure | undefined,
  pathId: string,
): FloorRule[] {
  const rules = new Map<string, FloorRule>()
  const key = (entry: PathMeasure, k?: number) =>
    `${entry.stage}.${entry.measure.metric}${k === undefined ? '' : `@${k}`}`
  for (const entry of measures) {
    if (entry.measure.floor !== undefined)
      rules.set(key(entry), { entry, floor: entry.measure.floor })
  }
  const named = new Set<string>()
  for (const floor of added) {
    const entry = onPath(floor.stage, floor.metric)
    const where = `keep rule: the floor on ${floor.stage}.${floor.metric}`
    if (!entry) throw new ValidationError(`${where} names no measure on path '${pathId}'`)
    if (!Number.isFinite(floor.floor)) throw new ValidationError(`${where} must be finite`)
    if (floor.passAllK !== undefined) {
      checkPassAllK(floor.passAllK, `${where}: pass^k`)
      if (entry.measure.pass === undefined)
        throw new ValidationError(`${where}: the measure declares no pass`)
    }
    const id = key(entry, floor.passAllK)
    if (named.has(id)) throw new ValidationError(`${where} is set twice`)
    named.add(id)
    const declared = rules.get(id)
    if (declared !== undefined) {
      const higher = entry.measure.direction === 'higher'
      const looser = higher ? floor.floor < declared.floor : floor.floor > declared.floor
      if (looser) {
        throw new ValidationError(
          `${where} (${floor.floor}) is looser than its declared floor (${declared.floor}); settings may only add or tighten floors`,
        )
      }
    }
    rules.set(id, {
      entry,
      floor: floor.floor,
      ...(floor.passAllK === undefined ? {} : { passAllK: floor.passAllK }),
    })
  }
  return [...rules.values()]
}

/** Each item's mean over its rows and how many rows it has: trials of an item are one unit, never several. */
export function itemStats(
  rows: readonly MeasurementRow[],
): Map<string, { mean: number; n: number }> {
  const sums = new Map<string, { sum: number; n: number }>()
  for (const row of rows) {
    const entry = sums.get(row.item) ?? { sum: 0, n: 0 }
    entry.sum += row.value
    entry.n += 1
    sums.set(row.item, entry)
  }
  return new Map([...sums].map(([item, { sum, n }]) => [item, { mean: sum / n, n }]))
}

function mean(values: readonly number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

function round(value: number): number {
  return Number(value.toPrecision(4))
}

function compareJudges(a: string | null, b: string | null): number {
  return compareCodeUnits(a ?? '', b ?? '')
}
