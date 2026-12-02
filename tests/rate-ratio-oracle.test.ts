import { describe, expect, it } from 'vitest'
import { benjaminiHochberg, rateRatioInterval } from '../src/statistics'

// Reference values from `python3 scripts/generate-rate-ratio-oracle.py`: bisection on exact binomial tail sums at 50
// digits, which shares only the definition with the implementation's incomplete-beta inversion.
// [current events, current exposure, baseline events, baseline exposure, confidence, null ratio]
const ORACLE: Array<{
  args: [number, number, number, number, number, number]
  estimate: number | null
  lower: number
  upper: number
  p: number
}> = [
  { args: [12, 100, 20, 1000, 0.95, 1], estimate: 6, lower: 2.67427631235123, upper: 12.8873565168025, p: 1.25925624657075e-5 },
  { args: [12, 100, 20, 1000, 0.95, 1.5], estimate: 6, lower: 2.67427631235123, upper: 12.8873565168025, p: 0.000430836004044903 },
  { args: [3, 50, 30, 600, 0.95, 1], estimate: 1.2, lower: 0.234348243084338, upper: 3.8586749060049, p: 0.47148264356927 },
  { args: [0, 40, 5, 400, 0.95, 1], estimate: 0, lower: 0, upper: 10.9127910518255, p: 1 },
  { args: [7, 30, 0, 300, 0.95, 1], estimate: null, lower: 14.4130851883524, upper: Number.POSITIVE_INFINITY, p: 5.13158118230707e-8 },
  { args: [13, 412, 22, 2770, 0.95, 1], estimate: 3.97285966460724, lower: 1.83849192294682, upper: 8.24293803223836, p: 0.000259756803535404 },
  { args: [13, 412, 22, 2770, 0.9, 2], estimate: 3.97285966460724, lower: 2.07222353909109, upper: 7.41328476782078, p: 0.0410298924171068 },
]

const close = (actual: number, expected: number) => {
  if (expected === Number.POSITIVE_INFINITY) {
    expect(actual).toBe(Number.POSITIVE_INFINITY)
    return
  }
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(1e-9 * Math.max(1, Math.abs(expected)))
}

/** P(X ≥ x) for X ~ Binomial(n, p), summed directly in log space. */
function upperTail(x: number, n: number, p: number): number {
  let total = 0
  for (let k = x; k <= n; k += 1) total += Math.exp(logChoose(n, k) + k * Math.log(p) + (n - k) * Math.log1p(-p))
  return total
}
function logChoose(n: number, k: number): number {
  let sum = 0
  for (let i = 1; i <= k; i += 1) sum += Math.log(n - k + i) - Math.log(i)
  return sum
}

describe('rateRatioInterval: the exact conditional rate-ratio interval an anomaly window reads', () => {
  it('matches the 50-digit oracle on spikes, steady series, empty windows and an empty baseline', () => {
    for (const { args, estimate, lower, upper, p } of ORACLE) {
      const [x1, e1, x0, e0, confidence, nullRatio] = args
      const result = rateRatioInterval(
        { events: x1, exposure: e1 },
        { events: x0, exposure: e0 },
        { confidence, nullRatio },
      )
      if (estimate === null) expect(result.estimate).toBeNull()
      else close(result.estimate!, estimate)
      close(result.lower, lower)
      close(result.upper, upper)
      close(result.p, p)
      expect(result).toMatchObject({ confidence, nullRatio })
    }
  })

  it('puts the lower bound where the exact upper tail is half the error rate', () => {
    // The definition, computed a third way: at the lower bound's share, P(X ≥ x) = α/2.
    const result = rateRatioInterval({ events: 9, exposure: 120 }, { events: 14, exposure: 900 })
    const share = (result.lower * 120) / (result.lower * 120 + 900)
    expect(Math.abs(upperTail(9, 23, share) - 0.025)).toBeLessThan(1e-9)
  })

  it('flags a planted spike among steady series under Benjamini–Hochberg, and none of the steady ones', () => {
    // Fifty hourly series of one agent: each baseline is 14 days of 200 calls a day at a 2% failure rate, each current
    // window 1 hour of 40 calls. One series (index 17) spikes to 9 failures in its hour; the rest carry 0 to 2.
    const baseline = { events: 56, exposure: 2800 }
    const currents = Array.from({ length: 50 }, (_, i) => ({ events: i === 17 ? 9 : i % 3, exposure: 40 }))
    const tests = currents.map((current) => rateRatioInterval(current, baseline, { nullRatio: 1.5 }))
    const { significant } = benjaminiHochberg(
      tests.map((t) => t.p),
      0.05,
    )
    const flagged = significant.flatMap((s, i) => (s && tests[i]!.lower > 1.5 ? [i] : []))
    expect(flagged).toEqual([17])
    expect(tests[17]!.estimate).toBeCloseTo((9 / 40) / (56 / 2800), 10)
  })

  it('refuses counts and settings out of range', () => {
    expect(() => rateRatioInterval({ events: -1, exposure: 1 }, { events: 1, exposure: 1 })).toThrow(
      'current.events must be a finite nonnegative integer',
    )
    expect(() => rateRatioInterval({ events: 1, exposure: 0 }, { events: 1, exposure: 1 })).toThrow(
      'current.exposure must be a finite positive number',
    )
    expect(() => rateRatioInterval({ events: 1, exposure: 1 }, { events: 1.5, exposure: 1 })).toThrow(
      'baseline.events must be a finite nonnegative integer',
    )
    expect(() =>
      rateRatioInterval({ events: 1, exposure: 1 }, { events: 1, exposure: 1 }, { confidence: 1 }),
    ).toThrow('confidence must be between zero and one')
    expect(() =>
      rateRatioInterval({ events: 1, exposure: 1 }, { events: 1, exposure: 1 }, { nullRatio: 0 }),
    ).toThrow('nullRatio must be a finite positive number')
    const empty = rateRatioInterval({ events: 0, exposure: 10 }, { events: 0, exposure: 10 })
    expect(empty).toMatchObject({ estimate: null, lower: 0, upper: Number.POSITIVE_INFINITY, p: 1 })
  })
})
