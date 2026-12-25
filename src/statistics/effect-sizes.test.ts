import { describe, expect, it } from 'vitest'
import { cohensD, pairedCohensDz, pairedTTest } from './index'

describe('cohensD', () => {
  it('returns null for under-sized groups rather than a measured zero', () => {
    expect(cohensD([1], [2])).toBeNull()
  })
})

describe('pairedCohensDz', () => {
  it('standardizes within-pair deltas', () => {
    const value = pairedCohensDz([0.1, 0.4, 0.3, 0.8], [0.3, 0.5, 0.7, 0.9])
    expect(value).not.toBeNull()
    expect(value!).toBeGreaterThan(1)
  })

  it('returns null for a non-zero constant delta instead of a huge finite value', () => {
    expect(pairedCohensDz([0.1, 0.1, 0.1], [0.9, 0.9, 0.9])).toBeNull()
  })

  it('rejects unequal vector lengths', () => {
    expect(() => pairedCohensDz([0.1], [0.2, 0.3])).toThrow(/unequal sample sizes/)
  })
})

describe('degenerate branches answer once, the same way', () => {
  it('pairedTTest returns null rather than absolute certainty from 3 pairs', () => {
    const r = pairedTTest([0, 0, 0.5], [0.5, 0.5, 1])
    expect(r.t).toBeNull()
    expect(r.p).toBeNull()
    expect(r.df).toBe(2)
  })

  it('pairedTTest still reports an all-zero delta as a measured null', () => {
    expect(pairedTTest([1, 2, 3], [1, 2, 3])).toEqual({ t: 0, df: 2, p: 1 })
  })

  it('pairedTTest returns null below two pairs', () => {
    expect(pairedTTest([1], [2])).toEqual({ t: null, df: 0, p: null })
  })

  it('cohensD returns null for a maximal zero-variance separation', () => {
    expect(cohensD([1, 1, 1], [2, 2, 2])).toBeNull()
  })

  it('cohensD returns 0 only when equal means meet zero spread', () => {
    expect(cohensD([1, 1, 1], [1, 1, 1])).toBe(0)
  })
})
