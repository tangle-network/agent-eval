import { ValidationError } from '../errors'
import { decidePairedPromotion, type PairedPromotionDecision } from '../paired-promotion-decision'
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
  /**
   * When the target needs a judge: N, the judges that must each score both candidates, and k, how many of them must
   * see a gain. N defaults to 2 and is at least 1; k defaults to a majority of N and is at least a majority.
   */
  judges?: { count?: number; quorum?: number }
  /** Floors set for this decision, over or beside the declared ones; each names a measure on the path. */
  floors?: Array<{ stage: string; metric: string; floor: number }>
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
  /** The judge, or null for a measure no judge produces. */
  judge: string | null
  /** Items both candidates were measured on by this judge. */
  pairs: number
  won: boolean
  decision: PairedPromotionDecision | null
}

export interface KeepFloorCheck {
  stage: string
  metric: string
  unit: string
  direction: MeasureDirection
  floor: number
  /** The candidate's mean over its items on the split, or null when it was not measured there. */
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
  target: { stage: string; metric: string; unit: string; direction: MeasureDirection }
  /** N and k when the target needs a judge, else null. */
  judgeCount: number | null
  quorum: number | null
  wins: number
  judges: KeepJudgeVerdict[]
  floors: KeepFloorCheck[]
  /** Every reason the candidate is not kept; empty when it is. */
  reasons: string[]
}

/**
 * The keep rule, the same for every path: on the split, the candidate is paired with the champion item by item on
 * the target; the paired interval's lower bound must clear the threshold (`decidePairedPromotion`), for at least k of
 * N judges when the target needs a judge; and every other measure on the path that has a floor must hold it for the
 * candidate. A floor the candidate was not measured on does not hold: an absent value is never a pass.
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
  let judgeCount: number | null = null
  let quorum: number | null = null
  if (target.measure.needsJudge) {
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
      `keep rule: ${target.stage}.${target.measure.metric} needs no judge, so the rule takes no judge panel`,
    )
  }

  const floors = new Map<string, number>()
  for (const { stage, measure } of measures) {
    if (measure.floor !== undefined) floors.set(`${stage}.${measure.metric}`, measure.floor)
  }
  for (const override of settings.floors ?? []) {
    if (!onPath(override.stage, override.metric)) {
      throw new ValidationError(
        `keep rule: the floor on ${override.stage}.${override.metric} names no measure on path '${path.id}'`,
      )
    }
    if (!Number.isFinite(override.floor)) {
      throw new ValidationError(`keep rule: the floor on ${override.stage}.${override.metric} must be finite`)
    }
    floors.set(`${override.stage}.${override.metric}`, override.floor)
  }

  const scoped = rows.filter((row) => row.path === path.id && row.split === split)
  const reasons: string[] = []

  // The target: one paired comparison per judge (or one, unjudged), on item means.
  const targetRows = scoped.filter(
    (row) => row.stage === target.stage && row.metric === target.measure.metric,
  )
  const sign = target.measure.direction === 'higher' ? 1 : -1
  const judgeIds = [...new Set(targetRows.map((row) => row.judge))].sort(compareJudges)
  const verdicts: KeepJudgeVerdict[] = []
  for (const judge of judgeIds) {
    const champion = itemMeans(targetRows.filter((r) => r.judge === judge && r.candidate === settings.champion))
    const candidate = itemMeans(targetRows.filter((r) => r.judge === judge && r.candidate === settings.candidate))
    const items = [...champion.keys()].filter((item) => candidate.has(item)).sort()
    if (items.length === 0) continue
    const decision = decidePairedPromotion(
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
    verdicts.push({ judge, pairs: items.length, won: decision.promote, decision })
  }
  const wins = verdicts.filter((verdict) => verdict.won).length
  const name = `${target.stage}.${target.measure.metric}`
  if (judgeCount !== null && quorum !== null) {
    if (verdicts.length !== judgeCount) {
      reasons.push(
        `${name} has ${verdicts.length} judges that scored both candidates on the ${split} split; the rule is set to ${judgeCount}`,
      )
    } else if (wins < quorum) {
      reasons.push(`${wins} of ${judgeCount} judges saw a gain on ${name}; ${quorum} must`)
    }
  } else if (verdicts.length === 0) {
    reasons.push(`${name} has no item measured on both candidates on the ${split} split`)
  } else if (wins === 0) {
    reasons.push(`${name}: the paired interval's lower bound does not clear ${threshold}`)
  }
  for (const verdict of verdicts) {
    const decision = verdict.decision!
    if (!decision.sufficient) {
      reasons.push(
        `${name}${verdict.judge === null ? '' : ` (${verdict.judge})`}: ${verdict.pairs} paired items, ${decision.minimumPairs} needed`,
      )
    }
  }

  // Every other floored measure on the path, for the candidate.
  const floorChecks: KeepFloorCheck[] = []
  for (const { stage, measure } of measures) {
    const key = `${stage}.${measure.metric}`
    const floor = floors.get(key)
    if (floor === undefined || key === name) continue
    const means = itemMeans(
      scoped.filter(
        (row) => row.candidate === settings.candidate && row.stage === stage && row.metric === measure.metric,
      ),
    )
    const value = means.size === 0 ? null : mean([...means.values()])
    const held =
      value !== null && (measure.direction === 'higher' ? value >= floor : value <= floor)
    floorChecks.push({
      stage,
      metric: measure.metric,
      unit: measure.unit,
      direction: measure.direction,
      floor,
      value,
      items: means.size,
      held,
    })
    if (value === null) reasons.push(`${key} has a floor of ${floor} and was not measured`)
    else if (!held) {
      const side = measure.direction === 'higher' ? 'below' : 'above'
      reasons.push(`${key} is ${Number(value.toPrecision(4))} ${measure.unit}, ${side} its floor of ${floor}`)
    }
  }

  return {
    keep: reasons.length === 0,
    path: path.id,
    split,
    champion: settings.champion,
    candidate: settings.candidate,
    target: {
      stage: target.stage,
      metric: target.measure.metric,
      unit: target.measure.unit,
      direction: target.measure.direction,
    },
    judgeCount,
    quorum,
    wins,
    judges: verdicts,
    floors: floorChecks,
    reasons,
  }
}

/** Each item's mean over its rows: repeats of an item are one unit, never several. */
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

function compareJudges(a: string | null, b: string | null): number {
  return (a ?? '').localeCompare(b ?? '')
}
