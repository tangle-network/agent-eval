/**
 * The two forms of a group's result, side by side: partial credit (the mean score) and
 * all-or-nothing (the share of rows that passed). An answer with 99 of 100 checks right scores
 * 0.99 in the first form and 0 in the second; a report that shows only one hides the other.
 *
 * A pass is only what its producer declared. A row with no declared pass makes the group's pass
 * rate `null` with reason `undeclared`, never a pass invented from its score; an empty group has
 * neither form (`empty`), never a measured 0.
 */

import { meanConfidenceInterval } from './descriptive'
import { wilson } from './paired-binary'

export interface ScoreFormRow {
  /** The row's score; absent or non-finite when it was not scored. */
  score?: number | null
  /** The row's declared pass; absent when its producer declared none. */
  passed?: boolean | null
}

export type PassRateUnavailable = 'undeclared' | 'empty'

export interface ScoreForms {
  n: number
  /** Mean of the finite scores; `null` when no row carried one. */
  meanScore: number | null
  /** Student-t interval for the mean; `null` below 2 scores. */
  meanScoreCi95: [number, number] | null
  /** Rows whose producer declared a pass. */
  passDeclared: number
  passes: number
  /** Share of rows that passed; `null` unless every row declared its pass. */
  passRate: number | null
  /** Wilson interval for `passRate`; `null` when it is. */
  passRateCi95: [number, number] | null
  /** Why `passRate` is null: a row declared no pass, or there are no rows. */
  passRateUnavailable: PassRateUnavailable | null
}

export function summarizeScoreForms(rows: readonly ScoreFormRow[]): ScoreForms {
  const scores = rows
    .map((row) => row.score)
    .filter((score): score is number => typeof score === 'number' && Number.isFinite(score))
  const interval = meanConfidenceInterval(scores)
  const declared = rows.filter((row) => typeof row.passed === 'boolean')
  const passes = declared.filter((row) => row.passed === true).length
  const unavailable: PassRateUnavailable | null =
    rows.length === 0 ? 'empty' : declared.length < rows.length ? 'undeclared' : null
  const rate = unavailable === null ? wilson(passes, rows.length) : null
  return {
    n: rows.length,
    meanScore: interval.mean,
    meanScoreCi95:
      interval.low === null || interval.high === null ? null : [interval.low, interval.high],
    passDeclared: declared.length,
    passes,
    passRate: rate ? rate.estimate : null,
    passRateCi95: rate ? [rate.lower, rate.upper] : null,
    passRateUnavailable: unavailable,
  }
}
