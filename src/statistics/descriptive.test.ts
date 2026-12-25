import { describe, expect, it } from 'vitest'
import {
  confidenceInterval,
  meanConfidenceInterval,
  partialCredit,
  pearsonR,
  spearmanR,
  studentTCritical,
  summarizeNumberSeries,
  weightedMean,
} from './index'

describe('meanConfidenceInterval', () => {
  it('uses the df = n - 1 t critical value, wider than z = 1.96 at n = 5', () => {
    const ci = meanConfidenceInterval([100, 200, 300, 400, 500])
    expect(ci.n).toBe(5)
    expect(ci.mean).toBe(300)
    expect(ci.stdev).toBeCloseTo(Math.sqrt(25_000), 9)
    expect(ci.criticalValue).toBeCloseTo(2.776, 3)
    const zHalfWidth = (1.96 * ci.stdev!) / Math.sqrt(5)
    expect(ci.high! - ci.low!).toBeGreaterThan(2 * zHalfWidth)
    expect(ci.low).toBeCloseTo(300 - (ci.criticalValue! * ci.stdev!) / Math.sqrt(5), 9)
  })

  it('returns null bounds below two samples', () => {
    expect(meanConfidenceInterval([7])).toEqual({
      n: 1,
      mean: 7,
      stdev: null,
      low: null,
      high: null,
      criticalValue: null,
    })
    expect(meanConfidenceInterval([]).mean).toBeNull()
  })

  it('approaches the normal value at n = 40', () => {
    const samples = Array.from({ length: 40 }, (_, i) => i)
    const ci = meanConfidenceInterval(samples)
    // Exact t(0.975, df = 39) = 2.0227; the normal 1.96 understates it by 3%.
    expect(ci.criticalValue).toBeCloseTo(2.0227, 4)
    expect(Math.abs(ci.criticalValue! - 1.96) / 1.96).toBeLessThan(0.035)
  })

  it('matches published two-sided t critical values and refuses an invalid confidence', () => {
    expect(studentTCritical(1)).toBeCloseTo(12.706, 3)
    expect(studentTCritical(30)).toBeCloseTo(2.042, 3)
    expect(studentTCritical(10, 0.99)).toBeCloseTo(3.169, 3)
    expect(studentTCritical(1e7)).toBeCloseTo(1.96, 2)
    expect(() => studentTCritical(4, 1)).toThrow(/confidence/)
    expect(() => meanConfidenceInterval([1], 0)).toThrow(/confidence/)
    expect(() => meanConfidenceInterval([1, Number.NaN])).toThrow(/finite/)
  })
})

describe('weightedMean', () => {
  it('computes weighted average', () => {
    expect(
      weightedMean([
        { score: 10, weight: 3 },
        { score: 0, weight: 1 },
      ]),
    ).toBeCloseTo(7.5)
  })

  it('returns 0 for empty input', () => {
    expect(weightedMean([])).toBe(0)
  })
})

describe('confidenceInterval', () => {
  it('returns wider bounds for varied data', () => {
    const scores = [1, 3, 5, 7, 9]
    const ci = confidenceInterval(scores)
    expect(ci.mean).toBe(5)
    expect(ci.lower).toBeLessThan(ci.mean)
    expect(ci.upper).toBeGreaterThan(ci.mean)
    expect(ci.upper - ci.lower).toBeGreaterThan(0)
  })

  it('handles single value', () => {
    const ci = confidenceInterval([7])
    expect(ci.mean).toBe(7)
    expect(ci.lower).toBe(7)
    expect(ci.upper).toBe(7)
  })

  it('handles empty input', () => {
    const ci = confidenceInterval([])
    expect(ci.mean).toBe(0)
  })
})

describe('partialCredit', () => {
  it('returns correct ratios', () => {
    expect(partialCredit(3, 5)).toBeCloseTo(0.6)
    expect(partialCredit(5, 5)).toBeCloseTo(1)
    expect(partialCredit(0, 5)).toBeCloseTo(0)
  })

  it('clamps above target to 1', () => {
    expect(partialCredit(10, 5)).toBe(1)
  })

  it('returns 1 for zero target', () => {
    expect(partialCredit(0, 0)).toBe(1)
  })
})

describe('pearsonR — consolidated correlation helper', () => {
  // Edge-case contract — the whole point of consolidating the divergent copies.
  it('returns NaN for fewer than two observations (insufficient data, not 0)', () => {
    expect(pearsonR([], [])).toBeNaN()
    expect(pearsonR([1], [2])).toBeNaN()
  })

  it('returns NaN on a length mismatch', () => {
    expect(pearsonR([1, 2, 3], [1, 2])).toBeNaN()
  })

  it('returns 1 when both series are constant (degenerate perfect agreement)', () => {
    expect(pearsonR([5, 5, 5], [3, 3, 3])).toBe(1)
  })

  it('returns 0 when exactly one series is constant (no covariation to detect)', () => {
    expect(pearsonR([5, 5, 5], [1, 2, 3])).toBe(0)
    expect(pearsonR([1, 2, 3], [4, 4, 4])).toBe(0)
  })
})

describe('spearmanR — rank correlation', () => {
  it('inherits the n<2 / length-mismatch NaN contract', () => {
    expect(spearmanR([1], [2])).toBeNaN()
    expect(spearmanR([1, 2, 3], [1, 2])).toBeNaN()
  })
})

describe('summarizeNumberSeries', () => {
  it('folds a known series into exact n/min/p50/p90/max/sum', () => {
    expect(summarizeNumberSeries([10, 1, 5, 3, 8, 2, 7, 4, 9, 6])).toEqual({
      n: 10,
      min: 1,
      p50: 5,
      p90: 9,
      max: 10,
      sum: 55,
    })
  })

  it('uses the nearest-rank quantile, so every quantile is a series value', () => {
    expect(summarizeNumberSeries([1, 2, 3])).toEqual({
      n: 3,
      min: 1,
      p50: 2,
      p90: 3,
      max: 3,
      sum: 6,
    })
  })

  it('returns null for an empty series instead of a fabricated all-zero summary', () => {
    expect(summarizeNumberSeries([])).toBeNull()
  })
})
