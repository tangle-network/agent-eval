/**
 * Best-of-N over independent samples, and the cost and score frontier of several candidates.
 *
 * `cost` is on whatever axis the caller picks: tokens, calls, dollars or time.
 */

import { ValidationError } from '../errors'

export interface ComputeBestOfNOptions<O> {
  /** Number of independent samples to draw. */
  n: number
  /** Sampler — produces one rollout. */
  sample: (sampleIdx: number) => Promise<O>
  /** Score one rollout. */
  scoreFn: (rollout: O) => Promise<number> | number
}

export interface ComputeBestOfNResult<O> {
  best: O
  bestScore: number
  scores: number[]
  meanScore: number
  /** Index of the best rollout, for diagnostics. */
  bestIndex: number
}

/** The simplest test-time scaling primitive. */
export async function bestOfN<O>(opts: ComputeBestOfNOptions<O>): Promise<ComputeBestOfNResult<O>> {
  if (opts.n <= 0) throw new ValidationError('bestOfN: n must be > 0')
  const rollouts: O[] = []
  const scores: number[] = []
  for (let i = 0; i < opts.n; i++) {
    const r = await opts.sample(i)
    rollouts.push(r)
    scores.push(await opts.scoreFn(r))
  }
  let bestIndex = 0
  for (let i = 1; i < scores.length; i++) if (scores[i]! > scores[bestIndex]!) bestIndex = i
  const meanScore = scores.reduce((s, x) => s + x, 0) / scores.length
  return {
    best: rollouts[bestIndex]!,
    bestScore: scores[bestIndex]!,
    scores,
    meanScore,
    bestIndex,
  }
}

/**
 * Pareto frontier over (candidate, compute, score) tuples. A point is on
 * the frontier iff no other point dominates it in both score (higher
 * better) and cost (lower better). Returns the frontier sorted ascending
 * by cost.
 */
export interface ParetoPointInput {
  candidateId: string
  budgetId: string
  cost: number
  score: number
}

export function paretoCostScoreFrontier(points: ParetoPointInput[]): ParetoPointInput[] {
  const onFrontier: ParetoPointInput[] = []
  for (const p of points) {
    const dominated = points.some(
      (q) =>
        q !== p && q.cost <= p.cost && q.score >= p.score && (q.cost < p.cost || q.score > p.score),
    )
    if (!dominated) onFrontier.push(p)
  }
  return onFrontier.sort((a, b) => a.cost - b.cost)
}
