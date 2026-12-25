/**
 * The ensemble reducer's job is to fold N judge verdicts into one trustworthy
 * number. These tests pin the invariants a silent zero would break: a failed
 * judge never counts as zero, all-failed throws, and the
 * composite/disagreement signals match the per-dimension survivors.
 */

import { describe, expect, it } from 'vitest'

import { aggregateJudgeVerdicts, type JudgeVerdict } from './judge-ensemble'

type Dim = 'accuracy' | 'tone'
const DIMS: readonly Dim[] = ['accuracy', 'tone']

function verdict(model: string, accuracy: number, tone: number): JudgeVerdict<Dim> {
  return { model, perDimension: { accuracy, tone }, rationale: `${model} ok` }
}

describe('aggregateJudgeVerdicts', () => {
  it('uniform composite by default = mean of dimension means', () => {
    const agg = aggregateJudgeVerdicts([verdict('a', 0.8, 0.6), verdict('b', 0.6, 0.4)], DIMS)
    // ((0.7)+(0.5))/2 = 0.6
    expect(agg.composite).toBeCloseTo(0.6, 5)
  })

  it('reports max per-dimension disagreement spread across survivors', () => {
    const agg = aggregateJudgeVerdicts([verdict('a', 0.9, 0.5), verdict('b', 0.3, 0.5)], DIMS)
    // accuracy spread 0.6, tone spread 0 → max 0.6
    expect(agg.maxDisagreement).toBeCloseTo(0.6, 5)
  })

  it('clamps out-of-range judge scores into [0,1]', () => {
    const agg = aggregateJudgeVerdicts(
      [{ model: 'a', perDimension: { accuracy: 1.5, tone: -0.5 } }],
      DIMS,
    )
    expect(agg.perDimension.accuracy).toBe(1)
    expect(agg.perDimension.tone).toBe(0)
  })

  it('throws on empty inputs', () => {
    expect(() => aggregateJudgeVerdicts([], DIMS)).toThrow(/no verdicts/)
    expect(() => aggregateJudgeVerdicts([verdict('a', 1, 1)], [])).toThrow(/dimensionKeys is empty/)
  })

  it('carries the first non-empty survivor rationale', () => {
    const agg = aggregateJudgeVerdicts(
      [
        { model: 'a', perDimension: null, rationale: 'failed' },
        { model: 'b', perDimension: { accuracy: 1, tone: 1 }, rationale: 'looks right' },
      ],
      DIMS,
    )
    expect(agg.rationale).toBe('looks right')
  })

  it('suffixes collisions in failedJudges too', () => {
    const agg = aggregateJudgeVerdicts(
      [
        verdict('a', 0.5, 0.5),
        { model: 'a', perDimension: null },
        { model: 'a', perDimension: null },
      ],
      DIMS,
    )
    expect(agg.failedJudges).toEqual(['a#2', 'a#3'])
    expect(Object.keys(agg.perJudge)).toEqual(['a'])
  })
})
