/**
 * Paired comparison of a cost or time to an event when some observations stop
 * before the event happens.
 *
 * A run that never reaches a correct answer has no cost to the first correct
 * answer; it has a cost it spent without one, and the true value lies past
 * it. A mean over such values is not identified, and a test that reads the
 * stopping point as the value is biased toward the arm that fails cheaply.
 *
 * The comparison here orders each pair only where the data decide the order
 * (Gehan's rule), then applies the paired sign machinery to the ordered
 * pairs. When the two arms are exchangeable within a pair and both are
 * censored by one rule, a pair is as likely to be ordered one way as the
 * other, so the exact test keeps its level at any share of censored
 * observations and needs no model of the censoring.
 *
 * The censoring point must not depend on the arm. An arm censored at what it
 * spent failing is censored early when it fails cheaply; the other arm's
 * later success is then unordered while its own successes still win, and the
 * test favours the cheap failure. `costToFirstEvent` therefore censors a
 * series with no event at a horizon every arm shares, never at its own spend.
 */

import { ValidationError } from '../errors'
import { mcnemar, pairedRiskDifferenceScore } from './paired-binary'

/** A cost or time to an event, or the point where observation stopped. */
export interface CensoredObservation {
  /** The value at the event when `observed`; otherwise where observation
   * stopped. Infinity, for a censored observation only, says no horizon was
   * set: the event never came, and every observed value orders before it. */
  time: number
  /** The event happened at `time`. False: the true value is greater than `time`. */
  observed: boolean
}

/** Which arm of a pair reached the event first, where the data decide it. */
export type CensoredPairOrder = 'treatment-first' | 'control-first' | 'unordered'

/**
 * Order one pair by Gehan's rule. Two observed values order by size and tie
 * when equal. An observed value orders before a censored one only when it is
 * at or below the point the other stopped at. Two censored values, and an
 * observed value past the other's stopping point, are unordered.
 */
export function censoredPairOrder(
  control: CensoredObservation,
  treatment: CensoredObservation,
): CensoredPairOrder {
  assertObservation('censoredPairOrder', 'control', control)
  assertObservation('censoredPairOrder', 'treatment', treatment)
  if (control.observed && treatment.observed) {
    if (treatment.time < control.time) return 'treatment-first'
    if (control.time < treatment.time) return 'control-first'
    return 'unordered'
  }
  if (treatment.observed && treatment.time <= control.time) return 'treatment-first'
  if (control.observed && control.time <= treatment.time) return 'control-first'
  return 'unordered'
}

/**
 * The cost to the first event over an ordered series of runs: the cost of
 * every run up to and including the first that reached the event. A run that
 * cost more than `cap` is read as stopped at the cap without the event, so a
 * late event past the cap does not count.
 *
 * With no event the result is censored at the horizon the series could have
 * spent, `runs.length * cap`, whatever it did spend: two arms that fail a
 * unit are censored at the same point, so neither is ordered by how cheaply
 * it failed. Without a cap there is no finite horizon and the result is
 * censored at Infinity, after every observed cost.
 */
export function costToFirstEvent(
  runs: ReadonlyArray<{ cost: number; event: boolean }>,
  cap: number | null = null,
): CensoredObservation {
  if (runs.length === 0) {
    throw new ValidationError('costToFirstEvent: at least one run is required')
  }
  if (cap !== null && (!Number.isFinite(cap) || cap <= 0)) {
    throw new ValidationError(`costToFirstEvent: cap must be positive or null, got ${cap}`)
  }
  let spent = 0
  for (const [index, run] of runs.entries()) {
    if (!Number.isFinite(run.cost) || run.cost < 0) {
      throw new ValidationError(
        `costToFirstEvent: runs[${index}].cost must be finite and nonnegative, got ${run.cost}`,
      )
    }
    const past = cap !== null && run.cost > cap
    spent += past ? cap : run.cost
    if (run.event && !past) return { time: spent, observed: true }
  }
  return { time: cap === null ? Number.POSITIVE_INFINITY : runs.length * cap, observed: false }
}

export interface CensoredPairedContrast {
  /** Pairs compared. */
  n: number
  /** Pairs where the treatment reached the event first. */
  wins: number
  /** Pairs where the control reached the event first. */
  losses: number
  /** Pairs the data do not order. */
  unordered: number
  /** Share of the 2n observations that are censored; 0 when n is 0. */
  censoredFraction: number
  /** (wins - losses) / n; 0 is a placeholder when n is 0. */
  netWinRate: number
  /** Tango score interval on the net win rate. */
  lower: number
  upper: number
  confidence: number
  /** Two-sided exact sign test on the ordered pairs. */
  pValue: number
  /**
   * Per-pair indicators of which arm was first, for a caller that decides with
   * its own paired rule: `control[i]` is 1 where the control was first,
   * `treatment[i]` is 1 where the treatment was first, and both are 0 where
   * the pair is unordered.
   */
  control: number[]
  treatment: number[]
}

/**
 * Compare paired censored costs or times: the net share of pairs the
 * treatment reached the event first, with a score interval and an exact test.
 * Positive favours the treatment.
 */
export function censoredPairedContrast(
  control: readonly CensoredObservation[],
  treatment: readonly CensoredObservation[],
  options: { confidence?: number } = {},
): CensoredPairedContrast {
  if (control.length !== treatment.length) {
    throw new ValidationError(
      `censoredPairedContrast: unequal sample sizes (${control.length} vs ${treatment.length})`,
    )
  }
  const confidence = options.confidence ?? 0.95
  if (!Number.isFinite(confidence) || confidence <= 0 || confidence >= 1) {
    throw new ValidationError(
      `censoredPairedContrast: confidence must be in (0,1), got ${confidence}`,
    )
  }
  const n = control.length
  const controlFirst: number[] = []
  const treatmentFirst: number[] = []
  let censored = 0
  for (let index = 0; index < n; index++) {
    const order = censoredPairOrder(control[index]!, treatment[index]!)
    controlFirst.push(order === 'control-first' ? 1 : 0)
    treatmentFirst.push(order === 'treatment-first' ? 1 : 0)
    censored += (control[index]!.observed ? 0 : 1) + (treatment[index]!.observed ? 0 : 1)
  }
  const score = pairedRiskDifferenceScore(controlFirst, treatmentFirst, confidence)
  const exact = mcnemar(controlFirst, treatmentFirst)
  return {
    n,
    wins: score.b,
    losses: score.c,
    unordered: n - score.b - score.c,
    censoredFraction: n === 0 ? 0 : censored / (2 * n),
    netWinRate: score.riskDifference,
    lower: score.lower,
    upper: score.upper,
    confidence,
    pValue: exact.pValue,
    control: controlFirst,
    treatment: treatmentFirst,
  }
}

function assertObservation(fn: string, label: string, value: CensoredObservation): void {
  const unbounded = value.time === Number.POSITIVE_INFINITY && !value.observed
  if (!unbounded && (!Number.isFinite(value.time) || value.time < 0)) {
    throw new ValidationError(
      `${fn}: ${label}.time must be finite and nonnegative, or Infinity when censored, got ${value.time}`,
    )
  }
}
