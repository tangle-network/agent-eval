import { ValidationError } from '../errors'
import { decidePairedPromotion, type PairedPromotionDecision } from '../paired-promotion-decision'
import {
  type ControlCheck,
  checkControls,
  type GraderCalibration,
  PASS_ALL_K,
  passAllK,
} from './checks'
import { pathMeasures, pathOf } from './registry'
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
   * When the target is judged: N, the judges that must each score both candidates, and k, how many of them must see a
   * gain. N defaults to 2 and is at least 1; k defaults to a majority of N and is at least a majority.
   */
  judges?: { count?: number; quorum?: number }
  /**
   * Floors set for this decision, over or beside the declared ones; each names a measure on the path. With `passAllK`,
   * the floor is on the candidate's pass^k at that k, and the measure must declare a pass.
   */
  floors?: Array<{ stage: string; metric: string; floor: number; passAllK?: number }>
  /** Calibrations of the target's judges under the ruler, from `calibrateGrader`. */
  calibrations?: readonly GraderCalibration[]
  /** A judge counts toward k only with an admitted calibration under the ruler. Default true. */
  requireCalibratedJudges?: boolean
  /** The path's negative controls must have failed under the ruler and harness. Default true. */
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

export interface KeepJudgeVerdict {
  /** The judge, or null for a code check. */
  judge: string | null
  /** The judge's calibration verdict under the ruler, `missing` without one, or null for a code check. */
  calibration: EvaluatorVerdict | 'missing' | null
  /** Whether this verdict counts toward k. */
  counted: boolean
  /** Items both candidates were measured on by this judge. */
  pairs: number
  won: boolean
  decision: PairedPromotionDecision
}

type EvaluatorVerdict = GraderCalibration['audit']['verdict']

export interface KeepFloorCheck {
  stage: string
  metric: string
  unit: string
  direction: MeasureDirection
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

/**
 * The keep rule, the same for every path. Under one ruler and harness, on the split: the path's negative controls
 * fail; the candidate is paired with the champion item by item on the target and the paired interval's lower bound
 * clears the threshold (`decidePairedPromotion`), for at least k of N calibrated judges when the target is judged; and
 * every other floored measure on the path holds its floor for the candidate. An unmeasured floor does not hold.
 */
export function decideKeep(
  registry: StageRegistry,
  rows: readonly MeasurementRow[],
  settings: KeepRuleSettings,
): KeepDecision {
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
  const judged = target.measure.grader === 'judge'
  let judgeCount: number | null = null
  let quorum: number | null = null
  if (judged) {
    judgeCount = settings.judges?.count ?? KEEP_RULE_JUDGES.default
    if (!Number.isInteger(judgeCount) || judgeCount < KEEP_RULE_JUDGES.floor) {
      throw new ValidationError(
        `keep rule: the judge count must be an integer of at least ${KEEP_RULE_JUDGES.floor}, got ${judgeCount}`,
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

  const floors = new Map<string, { floor: number; passAllK?: number }>()
  for (const { stage, measure } of measures) {
    if (measure.floor !== undefined)
      floors.set(`${stage}.${measure.metric}`, { floor: measure.floor })
  }
  for (const override of settings.floors ?? []) {
    const found = onPath(override.stage, override.metric)
    const where = `keep rule: the floor on ${override.stage}.${override.metric}`
    if (!found) throw new ValidationError(`${where} names no measure on path '${path.id}'`)
    if (!Number.isFinite(override.floor)) throw new ValidationError(`${where} must be finite`)
    if (override.passAllK !== undefined) {
      if (!Number.isSafeInteger(override.passAllK) || override.passAllK < PASS_ALL_K.floor) {
        throw new ValidationError(
          `${where}: pass^k needs an integer k of at least ${PASS_ALL_K.floor}`,
        )
      }
      if (found.measure.pass === undefined)
        throw new ValidationError(`${where}: the measure declares no pass`)
    }
    floors.set(`${override.stage}.${override.metric}`, {
      floor: override.floor,
      ...(override.passAllK === undefined ? {} : { passAllK: override.passAllK }),
    })
  }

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
    .sort()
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

  const controls = checkControls(registry, scoped, path.id)
  if ((settings.requireAdmittedRuler ?? true) && controls.status !== 'admitted') {
    reasons.push(...controls.reasons.map((reason) => `ruler ${controls.status}: ${reason}`))
  }

  // The target: one paired comparison per judge (or one, for a code check), on item means.
  const targetRows = scoped.filter(
    (row) => row.stage === target.stage && row.metric === target.measure.metric,
  )
  const sign = target.measure.direction === 'higher' ? 1 : -1
  const requireCalibrated = settings.requireCalibratedJudges ?? true
  const verdicts: KeepJudgeVerdict[] = []
  for (const judge of [...new Set(targetRows.map((row) => row.judge))].sort(compareJudges)) {
    const champion = itemMeans(
      targetRows.filter((r) => r.judge === judge && r.candidate === settings.champion),
    )
    const candidate = itemMeans(
      targetRows.filter((r) => r.judge === judge && r.candidate === settings.candidate),
    )
    const items = [...champion.keys()].filter((item) => candidate.has(item)).sort()
    if (items.length === 0) continue
    const paired = decidePairedPromotion(
      items.map((item) => sign * champion.get(item)!),
      items.map((item) => sign * candidate.get(item)!),
      {
        threshold,
        confidence,
        resamples,
        ...(settings.minPairs === undefined ? {} : { minPairs: settings.minPairs }),
        ...(settings.seed === undefined ? {} : { seed: settings.seed }),
      },
    )
    const calibration =
      judge === null
        ? null
        : (settings.calibrations?.find(
            (c) =>
              c.stage === target.stage &&
              c.metric === target.measure.metric &&
              c.judge === judge &&
              c.ruler === ruler,
          )?.audit.verdict ?? 'missing')
    const counted = judge === null || !requireCalibrated || calibration === 'admit'
    if (!counted) {
      reasons.push(
        calibration === 'missing'
          ? `${name}: judge '${judge}' has no calibration under ruler '${ruler}'`
          : `${name}: judge '${judge}' calibration is ${calibration} under ruler '${ruler}'`,
      )
    }
    verdicts.push({
      judge,
      calibration,
      counted,
      pairs: items.length,
      won: paired.promote,
      decision: paired,
    })
  }
  const counted = verdicts.filter((verdict) => verdict.counted)
  const wins = counted.filter((verdict) => verdict.won).length
  if (judgeCount !== null && quorum !== null) {
    if (counted.length !== judgeCount) {
      reasons.push(
        `${name} has ${counted.length} counted judges that scored both candidates on the ${split} split; the rule is set to ${judgeCount}`,
      )
    } else if (wins < quorum) {
      reasons.push(`${wins} of ${judgeCount} judges saw a gain on ${name}; ${quorum} must`)
    }
  } else if (wins === 0) {
    reasons.push(`${name}: the paired interval's lower bound does not clear ${threshold}`)
  }
  for (const verdict of counted) {
    if (!verdict.decision.sufficient) {
      reasons.push(
        `${name}${verdict.judge === null ? '' : ` (${verdict.judge})`}: ${verdict.pairs} paired items, ${verdict.decision.minimumPairs} needed`,
      )
    }
  }

  // Every other floored measure on the path, for the candidate.
  const floorChecks: KeepFloorCheck[] = []
  for (const { stage, measure } of measures) {
    const key = `${stage}.${measure.metric}`
    const set = floors.get(key)
    if (set === undefined || key === name) continue
    const own = scoped.filter(
      (row) =>
        row.candidate === settings.candidate &&
        row.stage === stage &&
        row.metric === measure.metric,
    )
    let value: number | null
    let items: number
    if (set.passAllK === undefined) {
      const means = itemMeans(own)
      value = means.size === 0 ? null : mean([...means.values()])
      items = means.size
    } else {
      const reliability = passAllK(own, measure, set.passAllK)
      value = reliability.value
      items = reliability.complete
    }
    const higher = set.passAllK !== undefined || measure.direction === 'higher'
    const held = value !== null && (higher ? value >= set.floor : value <= set.floor)
    floorChecks.push({
      stage,
      metric: measure.metric,
      unit: set.passAllK === undefined ? measure.unit : 'ratio',
      direction: higher ? 'higher' : 'lower',
      on: set.passAllK === undefined ? 'mean' : { passAllK: set.passAllK },
      floor: set.floor,
      value,
      items,
      held,
    })
    const what = set.passAllK === undefined ? key : `${key} pass^${set.passAllK}`
    if (value === null) reasons.push(`${what} has a floor of ${set.floor} and was not measured`)
    else if (!held) {
      const unit = set.passAllK === undefined ? ` ${measure.unit}` : ''
      reasons.push(
        `${what} is ${round(value)}${unit}, ${higher ? 'below' : 'above'} its floor of ${set.floor}`,
      )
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

/** Each item's mean over its rows: trials and judges of an item are one unit, never several. */
export function itemMeans(rows: readonly MeasurementRow[]): Map<string, number> {
  const sums = new Map<string, { sum: number; n: number }>()
  for (const row of rows) {
    const entry = sums.get(row.item) ?? { sum: 0, n: 0 }
    entry.sum += row.value
    entry.n += 1
    sums.set(row.item, entry)
  }
  return new Map([...sums].map(([item, { sum, n }]) => [item, sum / n]))
}

function mean(values: readonly number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

function round(value: number): number {
  return Number(value.toPrecision(4))
}

function compareJudges(a: string | null, b: string | null): number {
  return (a ?? '').localeCompare(b ?? '')
}
