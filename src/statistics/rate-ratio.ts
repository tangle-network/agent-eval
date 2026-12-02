import { ValidationError } from '../errors'
import { regularizedIncompleteBeta } from '../math/special-functions'

/** Events counted over an exposure: calls, hours, turns. */
export interface RateCount {
  /** A finite nonnegative integer. */
  events: number
  /** A finite positive number in the unit the rate is per. */
  exposure: number
}

/** The ratio of a current rate to a baseline rate, with an exact interval and a one-sided test. */
export interface RateRatioInterval {
  /** (current events ÷ current exposure) ÷ (baseline events ÷ baseline exposure); null when the baseline has no events. */
  estimate: number | null
  /** Lower bound; 0 when the current window has no events. */
  lower: number
  /** Upper bound; `Infinity` when the baseline has no events. */
  upper: number
  confidence: number
  /**
   * One-sided exact p-value for the current rate exceeding `nullRatio` times the baseline rate: the probability, given
   * the total events and a ratio of exactly `nullRatio`, of at least the current window's events. 1 when no events.
   */
  p: number
  nullRatio: number
}

/**
 * Exact conditional interval for the ratio of two Poisson rates, the test an anomaly window needs at the small counts it
 * sees. Given the total events, the current window's events are Binomial(total, π) with π = r·e₁ ÷ (r·e₁ + e₀), where r
 * is the rate ratio and e₁, e₀ the exposures. A Clopper–Pearson interval on π maps one to one onto r, so the interval's
 * coverage is at least `confidence` at every count. The same conditioning gives `p`, the exact one-sided binomial test
 * of r ≤ `nullRatio`.
 *
 * For two proportions of rare events (failed calls of assessed calls) pass the calls as the exposure: the Poisson
 * approximation to each binomial is what makes the ratio of the two a rate ratio.
 */
export function rateRatioInterval(
  current: RateCount,
  baseline: RateCount,
  options: { confidence?: number; nullRatio?: number } = {},
): RateRatioInterval {
  const confidence = options.confidence ?? 0.95
  const nullRatio = options.nullRatio ?? 1
  checkCount('current', current)
  checkCount('baseline', baseline)
  if (!Number.isFinite(confidence) || confidence <= 0 || confidence >= 1) {
    throw new ValidationError('rateRatioInterval: confidence must be between zero and one')
  }
  if (!Number.isFinite(nullRatio) || nullRatio <= 0) {
    throw new ValidationError('rateRatioInterval: nullRatio must be a finite positive number')
  }
  const x = current.events
  const n = current.events + baseline.events
  const scale = baseline.exposure / current.exposure
  const toRatio = (share: number) =>
    share >= 1 ? Number.POSITIVE_INFINITY : (share / (1 - share)) * scale
  const alpha = 1 - confidence
  const lowerShare = x === 0 ? 0 : betaQuantile(alpha / 2, x, n - x + 1)
  const upperShare = x === n ? 1 : betaQuantile(1 - alpha / 2, x + 1, n - x)
  const nullShare =
    (nullRatio * current.exposure) / (nullRatio * current.exposure + baseline.exposure)
  return {
    estimate:
      baseline.events === 0 ? null : x / current.exposure / (baseline.events / baseline.exposure),
    lower: toRatio(lowerShare),
    upper: toRatio(upperShare),
    confidence,
    // P(X ≥ x) for X ~ Binomial(n, π₀) is I_π₀(x, n − x + 1).
    p: x === 0 ? 1 : regularizedIncompleteBeta(nullShare, x, n - x + 1),
    nullRatio,
  }
}

function checkCount(label: string, count: RateCount): void {
  if (!Number.isSafeInteger(count.events) || count.events < 0) {
    throw new ValidationError(
      `rateRatioInterval: ${label}.events must be a finite nonnegative integer`,
    )
  }
  if (!Number.isFinite(count.exposure) || count.exposure <= 0) {
    throw new ValidationError(
      `rateRatioInterval: ${label}.exposure must be a finite positive number`,
    )
  }
}

/** The x with I_x(a, b) = q, by bisection: I_x is increasing in x, and 200 halvings reach double precision. */
function betaQuantile(q: number, a: number, b: number): number {
  let low = 0
  let high = 1
  for (let step = 0; step < 200 && high - low > Number.EPSILON; step += 1) {
    const middle = (low + high) / 2
    if (regularizedIncompleteBeta(middle, a, b) < q) low = middle
    else high = middle
  }
  return (low + high) / 2
}
