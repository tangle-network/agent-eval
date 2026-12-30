import { describe, expect, it } from 'vitest'
import { bestOfN, paretoCostScoreFrontier } from '../src/rl/compute-curves'

describe('bestOfN', () => {
  it('picks the highest-scoring sample', async () => {
    const out = await bestOfN({
      n: 5,
      sample: async (i) => ({ idx: i }),
      scoreFn: ({ idx }) => idx * 0.1,
    })
    expect(out.bestIndex).toBe(4)
    expect(out.bestScore).toBeCloseTo(0.4, 5)
    expect(out.scores).toHaveLength(5)
  })

  it('throws on n <= 0', async () => {
    await expect(bestOfN({ n: 0, sample: async () => 0, scoreFn: () => 0 })).rejects.toThrow()
  })
})

describe('paretoCostScoreFrontier', () => {
  it('paretoCostScoreFrontier removes dominated points', () => {
    const front = paretoCostScoreFrontier([
      { candidateId: 'cheap_bad', budgetId: '1x', cost: 1, score: 0.4 },
      { candidateId: 'cheap_good', budgetId: '1x', cost: 1, score: 0.7 },
      { candidateId: 'pricey_great', budgetId: '4x', cost: 4, score: 0.85 },
      { candidateId: 'pricey_meh', budgetId: '4x', cost: 4, score: 0.5 },
    ])
    const ids = front.map((p) => p.candidateId).sort()
    expect(ids).toEqual(['cheap_good', 'pricey_great'])
  })
})
