import { describe, expect, it } from 'vitest'
import { buildPairwiseFromCampaign, fitBradleyTerry } from '../src/rl/tournament'

describe('Bradley-Terry MLE', () => {
  it('recovers the dominance order on a transitive set', () => {
    // a beats b, b beats c, a beats c — strict total order.
    const fit = fitBradleyTerry([
      { winner: 'a', loser: 'b' },
      { winner: 'b', loser: 'c' },
      { winner: 'a', loser: 'c' },
      { winner: 'a', loser: 'b' },
      { winner: 'b', loser: 'c' },
    ])
    expect(fit.converged).toBe(true)
    expect(fit.ratings.map((r) => r.candidateId)).toEqual(['a', 'b', 'c'])
    expect(fit.ratings[0]!.strength).toBeGreaterThan(fit.ratings[1]!.strength)
    expect(fit.ratings[1]!.strength).toBeGreaterThan(fit.ratings[2]!.strength)
  })

  it('handles draws via half-credit', () => {
    const fit = fitBradleyTerry([
      { winner: 'a', loser: 'b', draw: true },
      { winner: 'a', loser: 'b', draw: true },
      { winner: 'a', loser: 'b' },
    ])
    // 2.5 wins for a, 0.5 wins for b → a should be favored.
    expect(fit.ratings[0]!.candidateId).toBe('a')
    expect(fit.ratings[0]!.strength).toBeGreaterThan(fit.ratings[1]!.strength)
  })

  it('respects pairwise weights so wider score gaps move ratings further', () => {
    const fitTight = fitBradleyTerry([{ winner: 'a', loser: 'b', weight: 0.1 }], { smoothing: 0.5 })
    const fitWide = fitBradleyTerry([{ winner: 'a', loser: 'b', weight: 10 }], { smoothing: 0.5 })
    // Bigger weight = bigger strength gap.
    const tightRatio = fitTight.ratings[0]!.strength / fitTight.ratings[1]!.strength
    const wideRatio = fitWide.ratings[0]!.strength / fitWide.ratings[1]!.strength
    expect(wideRatio).toBeGreaterThan(tightRatio)
  })
})

describe('buildPairwiseFromCampaign', () => {
  it('extracts pairs per matched scenario, weighting by margin', () => {
    const out = buildPairwiseFromCampaign({
      runs: [
        { candidateId: 'a', matchKey: 's1', score: 0.5 },
        { candidateId: 'b', matchKey: 's1', score: 0.7 },
        { candidateId: 'a', matchKey: 's2', score: 0.4 },
        { candidateId: 'b', matchKey: 's2', score: 0.45 },
      ],
      drawMargin: 0,
    })
    expect(out).toHaveLength(2)
    expect(out[0]!.weight).toBeCloseTo(0.2, 5)
    expect(out[0]!.winner).toBe('b')
  })

  it('drawMargin folds tight comparisons into draws', () => {
    const out = buildPairwiseFromCampaign({
      runs: [
        { candidateId: 'a', matchKey: 's1', score: 0.5 },
        { candidateId: 'b', matchKey: 's1', score: 0.51 },
      ],
      drawMargin: 0.05,
    })
    expect(out).toHaveLength(1)
    expect(out[0]!.draw).toBe(true)
  })
})
