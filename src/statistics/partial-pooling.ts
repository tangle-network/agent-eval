import { ValidationError } from '../errors'

/** One member of a pool: an estimate and the variance of its own error. */
export interface PooledEstimateInput {
  estimate: number
  /** Sampling variance of `estimate`: finite and positive. The errors of
   * different members must be independent. */
  variance: number
}

export interface PartialPoolingEstimate {
  /** The input estimate. */
  estimate: number
  /** The estimate moved toward the pool mean by `shrinkage`. */
  shrunken: number
  /** Weight on the pool mean, in [0, 1]: `variance / (variance + betweenVariance)`.
   * 1 pools the member completely; 0 leaves its estimate as it was. */
  shrinkage: number
}

export interface PartialPoolingResult {
  /** Mean of the pool, each member weighted by `1 / (variance + betweenVariance)`. */
  poolMean: number
  /** Variance of the members' true values around the pool mean, by the method
   * of moments, never below 0. */
  betweenVariance: number
  /** Cochran's Q: the squared deviations from the precision-weighted mean,
   * each over its variance. Near `members - 1` when the members share one
   * true value. */
  heterogeneity: number
  /** One per input, in input order. */
  estimates: PartialPoolingEstimate[]
}

/**
 * Empirical-Bayes partial pooling of several estimates of related quantities
 * (the normal-normal model, with the between-member variance estimated by the
 * DerSimonian-Laird method of moments).
 *
 * The largest of N noisy estimates overstates its member: the member was
 * picked partly for its error (the winner's curse). Each member's estimate is
 * therefore moved toward the pool mean by the share of its variance that is
 * sampling error, `variance / (variance + betweenVariance)`. When the members
 * differ by no more than their errors explain, the between variance is 0 and
 * every member is reported at the pool mean; when they differ by much more,
 * each keeps almost all of its own estimate.
 *
 * Returns null for fewer than 2 members: one estimate has no pool.
 */
export function partialPooling(
  inputs: readonly PooledEstimateInput[],
): PartialPoolingResult | null {
  inputs.forEach((input, index) => {
    if (!Number.isFinite(input.estimate)) {
      throw new ValidationError(
        `partialPooling: estimate ${index} must be finite, got ${input.estimate}`,
      )
    }
    if (!Number.isFinite(input.variance) || input.variance <= 0) {
      throw new ValidationError(
        `partialPooling: variance ${index} must be finite and positive, got ${input.variance}`,
      )
    }
  })
  if (inputs.length < 2) return null
  let weight = 0
  let weightSquares = 0
  let weighted = 0
  for (const { estimate, variance } of inputs) {
    weight += 1 / variance
    weightSquares += 1 / (variance * variance)
    weighted += estimate / variance
  }
  const fixedMean = weighted / weight
  let heterogeneity = 0
  for (const { estimate, variance } of inputs) {
    heterogeneity += (estimate - fixedMean) ** 2 / variance
  }
  const scale = weight - weightSquares / weight
  const betweenVariance =
    scale > 0 ? Math.max(0, (heterogeneity - (inputs.length - 1)) / scale) : 0
  let poolWeight = 0
  let poolWeighted = 0
  for (const { estimate, variance } of inputs) {
    poolWeight += 1 / (variance + betweenVariance)
    poolWeighted += estimate / (variance + betweenVariance)
  }
  const poolMean = poolWeighted / poolWeight
  return {
    poolMean,
    betweenVariance,
    heterogeneity,
    estimates: inputs.map(({ estimate, variance }) => {
      const shrinkage = variance / (variance + betweenVariance)
      return {
        estimate,
        shrunken: shrinkage * poolMean + (1 - shrinkage) * estimate,
        shrinkage,
      }
    }),
  }
}
