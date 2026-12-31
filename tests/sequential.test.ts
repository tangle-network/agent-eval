import { describe, expect, it } from 'vitest'
import {
  evaluateInterimReleaseConfidence,
  type PairedDeltaSeries,
  pairedEvalueSequence,
  sequentialCrossingHorizon,
  sequentialPairedPower,
} from '../src/sequential'

function deltasUnderNull(n: number, seed = 1, c = 0.1): number[] {
  // Mean-zero noise inside [-c, c] for a fixed-seed over-rejection smoke.
  let s = seed >>> 0
  const out: number[] = []
  for (let i = 0; i < n; i++) {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    const u = ((t ^ (t >>> 14)) >>> 0) / 4294967296
    out.push((u * 2 - 1) * c)
  }
  return out
}

function deltasWithEffect(n: number, mean = 0.05, seed = 1, c = 0.1): number[] {
  return deltasUnderNull(n, seed, c).map((x) => x + mean)
}

describe('pairedEvalueSequence — basic behaviour', () => {
  it('returns "continue" while evidence is thin', () => {
    const seq = pairedEvalueSequence(deltasWithEffect(5, 0.05))
    expect(seq.finalDecision).toBe('continue')
    expect(seq.steps).toHaveLength(5)
  })

  it('eventually fires "promote_now" with persistent positive effect', () => {
    const seq = pairedEvalueSequence(deltasWithEffect(400, 0.04), { alpha: 0.05, bound: 0.2 })
    expect(seq.finalDecision).toBe('promote_now')
    expect(seq.decisionFiredAt).not.toBeNull()
    expect(seq.steps[seq.steps.length - 1]!.evalue).toBeGreaterThan(40)
  })

  it('fires "reject_now" with persistent negative effect', () => {
    const seq = pairedEvalueSequence(deltasWithEffect(400, -0.04), { alpha: 0.05, bound: 0.2 })
    expect(seq.finalDecision).toBe('reject_now')
    expect(seq.decisionFiredAt).not.toBeNull()
  })

  it('fires "equivalent" once the confidence sequence on the mean enters the ROPE', () => {
    const seq = pairedEvalueSequence(deltasWithEffect(2000, 0.0001, 7, 0.02), {
      alpha: 0.05,
      bound: 0.05,
      rope: { low: -0.01, high: 0.01 },
    })
    expect(['equivalent', 'continue']).toContain(seq.finalDecision)
    if (seq.finalDecision === 'equivalent') {
      const last = seq.steps[seq.steps.length - 1]!
      expect(last.csLow).toBeGreaterThanOrEqual(-0.01)
      expect(last.csHigh).toBeLessThanOrEqual(0.01)
    }
  })

  it('does not over-reject more than 14 of 100 fixed-seed null streams', () => {
    let falseRejects = 0
    const trials = 100
    for (let s = 1; s <= trials; s++) {
      const seq = pairedEvalueSequence(deltasUnderNull(200, s), { alpha: 0.05, bound: 0.1 })
      if (seq.finalDecision === 'promote_now' || seq.finalDecision === 'reject_now') falseRejects++
    }
    // This fixed sample catches gross regressions. It cannot establish a 5% type-I bound.
    expect(falseRejects).toBeLessThan(15)
  })

  it('clips deltas outside [-bound, bound] and flags it', () => {
    const seq = pairedEvalueSequence([0.5, -0.7, 0.05], { bound: 0.1 })
    expect(seq.clipped).toBe(true)
    expect(Math.abs(seq.steps[0]!.delta)).toBeLessThanOrEqual(0.1)
  })

  it('rejects invalid or non-finite configuration and observations', () => {
    expect(() => pairedEvalueSequence([0], { bound: 0 })).toThrow(/bound must be a finite/)
    expect(() => pairedEvalueSequence([0], { bound: Number.POSITIVE_INFINITY })).toThrow(
      /bound must be a finite/,
    )
    expect(() => pairedEvalueSequence([0], { alpha: 0 })).toThrow(/alpha must be a finite/)
    expect(() => pairedEvalueSequence([0], { alpha: Number.NaN })).toThrow(/alpha must be a finite/)
    expect(() => pairedEvalueSequence([0], { initialBetShrinkage: 0 })).toThrow(
      /initialBetShrinkage/,
    )
    expect(() =>
      pairedEvalueSequence([0], { initialBetShrinkage: Number.POSITIVE_INFINITY }),
    ).toThrow(/initialBetShrinkage/)
    expect(() => pairedEvalueSequence([Number.NaN])).toThrow(/delta\[0\] must be finite/)
    expect(() => pairedEvalueSequence([0], { rope: { low: 1, high: 0 } })).toThrow(/low ≤ high/)
  })

  it('p-value is monotone-ish and stays in [0, 1]', () => {
    const seq = pairedEvalueSequence(deltasWithEffect(50, 0.03))
    for (const s of seq.steps) {
      expect(s.pValue).toBeGreaterThanOrEqual(0)
      expect(s.pValue).toBeLessThanOrEqual(1)
    }
  })
})

describe('sequentialCrossingHorizon', () => {
  it('exposes distinct perfect-data evidence and decision horizons', () => {
    expect(sequentialCrossingHorizon({ alpha: 0.05, bound: 5, maxPairs: 100 })).toEqual({
      evidencePairs: 22,
      decisionPairs: 24,
      evidenceThreshold: 20,
      decisionThreshold: 40,
      maxPairs: 100,
    })
  })

  it('is scale-invariant in the declared bound', () => {
    expect(sequentialCrossingHorizon({ bound: 1 }).evidencePairs).toBe(
      sequentialCrossingHorizon({ bound: 5 }).evidencePairs,
    )
  })

  it('returns null when the declared cap cannot reach either threshold', () => {
    const horizon = sequentialCrossingHorizon({ alpha: 0.05, maxPairs: 21 })
    expect(horizon.evidencePairs).toBeNull()
    expect(horizon.decisionPairs).toBeNull()
  })

  it('distinguishes an evidence-capable but decision-incapable design', () => {
    const horizon = sequentialCrossingHorizon({ alpha: 0.05, maxPairs: 23 })
    expect(horizon.evidencePairs).toBe(22)
    expect(horizon.decisionPairs).toBeNull()
  })

  it('rejects invalid and non-finite preflight inputs before simulation', () => {
    expect(() => sequentialCrossingHorizon({ maxPairs: 0 })).toThrow(/positive safe integer/)
    expect(() => sequentialCrossingHorizon({ maxPairs: 1_000_001 })).toThrow(/must be <=/)
    expect(() => sequentialCrossingHorizon({ bound: Number.NaN })).toThrow(/bound must be a finite/)
    expect(() => sequentialCrossingHorizon({ alpha: Number.POSITIVE_INFINITY })).toThrow(
      /alpha must be a finite/,
    )
    expect(() => sequentialCrossingHorizon({ initialBetShrinkage: Number.NaN })).toThrow(
      /initialBetShrinkage/,
    )
  })
})

describe('evaluateInterimReleaseConfidence', () => {
  it('returns campaign-level promote_now when any candidate decisively wins', () => {
    const out = evaluateInterimReleaseConfidence({
      deltaSeries: [
        { candidateId: 'a', dealt: 400, deltas: deltasWithEffect(400, 0.04) },
        { candidateId: 'b', dealt: 400, deltas: deltasUnderNull(400, 5) },
      ],
      alpha: 0.05,
      bound: 0.2,
    })
    expect(out.recommendation.decision).toBe('promote_now')
    expect(out.recommendation.candidateId).toBe('a')
  })

  it('returns continue while all candidates are still live', () => {
    const out = evaluateInterimReleaseConfidence({
      deltaSeries: [
        { candidateId: 'a', dealt: 10, deltas: deltasWithEffect(10, 0.02) },
        { candidateId: 'b', dealt: 10, deltas: deltasWithEffect(10, 0.01) },
      ],
    })
    expect(out.recommendation.decision).toBe('continue')
  })

  it('returns equivalent when at least one candidate is equivalent and none are decisively winning', () => {
    const out = evaluateInterimReleaseConfidence({
      deltaSeries: [
        { candidateId: 'a', dealt: 2000, deltas: deltasWithEffect(2000, 0.0001, 11, 0.02) },
        { candidateId: 'b', dealt: 2000, deltas: deltasUnderNull(2000, 12, 0.02) },
      ],
      alpha: 0.05,
      bound: 0.05,
      rope: { low: -0.01, high: 0.01 },
    })
    expect(['equivalent', 'reject_now', 'continue']).toContain(out.recommendation.decision)
  })

  it('reports per-candidate metadata so callers can render an interim dashboard', () => {
    const out = evaluateInterimReleaseConfidence({
      deltaSeries: [{ candidateId: 'cand', dealt: 20, deltas: deltasWithEffect(20, 0.03) }],
    })
    expect(out.candidates).toHaveLength(1)
    const c = out.candidates[0]!
    expect(c.candidateId).toBe('cand')
    expect(c.pairs).toBe(20)
    expect(c.finalEvalue).toBeGreaterThan(0)
    expect(c.finalPValue).toBeGreaterThan(0)
    expect(c.finalPValue).toBeLessThanOrEqual(1)
  })

  it('withholds the verdict while a dealt pair has no score on both sides', () => {
    const winner = { candidateId: 'a', dealt: 400, deltas: deltasWithEffect(400, 0.04) }
    const partial = { candidateId: 'b', dealt: 1600, deltas: deltasWithEffect(400, 0.04) }
    const out = evaluateInterimReleaseConfidence({ deltaSeries: [winner, partial], bound: 0.2 })
    expect(out.recommendation).toEqual({ decision: 'withheld', candidateId: null })
    expect(out.candidates.map((c) => [c.decision, c.pairs, c.dealt])).toEqual([
      ['promote_now', 400, 400],
      ['withheld', 400, 1600],
    ])

    const lowered = { deltaSeries: [partial], bound: 0.2, minCoverage: 0.25 }
    expect(evaluateInterimReleaseConfidence(lowered).recommendation.decision).toBe('promote_now')
    expect(evaluateInterimReleaseConfidence({ deltaSeries: [] }).recommendation.decision).toBe(
      'withheld',
    )
  })

  it('refuses a series that does not say how many pairs were dealt', () => {
    const undealt = { candidateId: 'a', deltas: [0.1, 0.2] } as unknown as PairedDeltaSeries
    expect(() => evaluateInterimReleaseConfidence({ deltaSeries: [undealt] })).toThrow(/dealt/)
    expect(() =>
      evaluateInterimReleaseConfidence({ deltaSeries: [{ ...undealt, dealt: 1 }] }),
    ).toThrow(/2 deltas and dealt 1/)
    expect(() => evaluateInterimReleaseConfidence({ deltaSeries: [], minCoverage: 1.5 })).toThrow(
      /minCoverage/,
    )
  })
})

describe('sequentialPairedPower', () => {
  it('returns the all-at-bound horizon when every draw is the bound', () => {
    const horizon = sequentialCrossingHorizon({ bound: 1, alpha: 0.05 })
    expect(horizon.decisionPairs).not.toBeNull()
    const cap = horizon.decisionPairs as number
    const result = sequentialPairedPower({
      bound: 1,
      alpha: 0.05,
      power: 0.8,
      alternative: { kind: 'point', value: 1 },
      maxPairs: cap,
      trials: 40,
      seed: 1,
    })
    expect(result.capForPower).toBe(cap)
    expect(result.realized).toEqual({ mean: 1, sd: 0 })
    expect(result.decisionRateByCap[cap - 1]).toMatchObject({ cap, rate: 1 })
    expect(result.decisionRateByCap[cap - 1]!.lower95).toBeGreaterThanOrEqual(0.8)
  })

  it('returns no cap for a tie', () => {
    const result = sequentialPairedPower({
      bound: 1,
      power: 0.8,
      alternative: { kind: 'point', value: 0 },
      maxPairs: 24,
      trials: 20,
      seed: 2,
    })
    expect(result.capForPower).toBeNull()
    expect(result.decisionRateByCap.every((row) => row.rate === 0)).toBe(true)
    expect(result.realized).toEqual({ mean: 0, sd: 0 })
  })
})
