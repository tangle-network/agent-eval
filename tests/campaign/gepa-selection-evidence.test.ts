import { describe, expect, it } from 'vitest'
import type { ExternalOptimizerEvaluationObservation } from '../../src/campaign'
import {
  gepaKeepsBaseline,
  gepaSelectionEvidence,
  gepaSelectionWarnings,
} from '../../src/campaign/gepa-selection-evidence'

// A run saved by an older version and a first engine without a pool need that version or an agent
// program to reach through GEPA, so these cases give the judgment its inputs directly.

const scenarioIds = Array.from({ length: 24 }, (_, index) => `case-${index}`)
const leading = (hash: string, index: number) =>
  hash === 'winner' ? 0.9 + (index % 5) * 0.02 : hash === 'baseline' ? 0.3 : 0.5

/** Three versions as GEPA keeps them, and the one observation per case this attempt made. */
function run(args: {
  versions?: string[]
  scores?: (hash: string, index: number) => number
  /** What this attempt saw of a version on a case. Default: a score. */
  seen?: (hash: string, index: number) => 'scored' | 'failed' | 'nothing'
}) {
  const versions = args.versions ?? ['baseline', 'winner', 'other']
  const seen = args.seen ?? (() => 'scored')
  const scoreOf = args.scores ?? leading
  const candidates = versions.map((candidateHash, index) => {
    const selectionScores = scenarioIds.map((scenarioId, at) => ({
      scenarioId,
      score: seen(candidateHash, at) === 'failed' ? 0 : scoreOf(candidateHash, at),
    }))
    return {
      index,
      candidate: candidateHash,
      candidateHash,
      candidateDigest: `sha256:${candidateHash}` as const,
      parentIndices: [index === 0 ? null : 0],
      aggregateScore: selectionScores.reduce((sum, { score }) => sum + score, 0) / 24,
      selectionScores,
      discoveryEvaluationCount: 0,
    }
  })
  const observations: ExternalOptimizerEvaluationObservation[] = versions.flatMap((hash) =>
    scenarioIds.flatMap((exampleId, at) => {
      const status = seen(hash, at)
      if (status === 'nothing') return []
      const score = status === 'failed' ? 0 : scoreOf(hash, at)
      return [
        {
          kind: 'evaluation' as const,
          sequence: 1,
          candidate: hash,
          candidateHash: hash,
          exampleId,
          response: { score, info: { status } },
        },
      ]
    }),
  )
  const evidence = gepaSelectionEvidence(
    { bestIndex: versions.indexOf('winner'), candidates, summary: { scenarioIds } },
    'baseline',
    observations,
  )
  return {
    comparisons: evidence?.comparisons,
    warnings: gepaSelectionWarnings(evidence),
    keepsBaseline: gepaKeepsBaseline(evidence),
  }
}

describe('gepaSelectionEvidence', () => {
  it('says so when a run has no case left to compare with the baseline', () => {
    // A run saved before its attempts were listed: the restored baseline was never observed.
    const { comparisons, warnings } = run({
      seen: (hash) => (hash === 'baseline' ? 'nothing' : 'scored'),
    })
    expect(comparisons).toMatchObject([
      { against: 'baseline', cases: 0, excluded: 24, delta: null, verdict: 'too-few-cases' },
      { against: 'runner-up', cases: 24, excluded: 0, verdict: 'separated' },
    ])
    expect(warnings).toEqual([
      expect.stringMatching(/over the baseline is untested: 24 of 24 selection cases/),
    ])
  })

  it('counts the cases it left out even when the rest settle the lead', () => {
    const { comparisons, warnings } = run({
      seen: (hash, index) => (hash === 'winner' && index < 3 ? 'failed' : 'scored'),
    })
    expect(comparisons![0]).toMatchObject({ cases: 21, excluded: 3, verdict: 'separated' })
    expect(warnings).toEqual([
      expect.stringMatching(/^3 of 24 selection cases are left out .* the baseline/),
      expect.stringMatching(/^3 of 24 selection cases are left out .* the runner-up/),
    ])
  })

  it('says a winner is behind when the baseline scored higher wherever both ran', () => {
    // Four failed runs pull the baseline's mean from 0.94 to 0.78, below the winner's 0.8.
    const failed = (hash: string, index: number) =>
      hash === 'baseline' && index < 4 ? 'failed' : 'scored'
    const spread = run({
      versions: ['baseline', 'winner'],
      seen: failed,
      scores: (hash, index) => (hash === 'winner' ? 0.8 : 0.9 + (index % 5) * 0.02),
    })
    expect(spread.comparisons).toMatchObject([{ cases: 20, excluded: 4, verdict: 'behind' }])
    expect(spread.warnings[0]).toMatch(
      /scored 0\.1400 below the baseline on 20 selection cases.*the baseline is returned/,
    )
    expect(spread.keepsBaseline).toBe(true)

    // The same loss on every case is no lead either.
    const constant = run({
      versions: ['baseline', 'winner'],
      seen: failed,
      scores: (hash) => (hash === 'winner' ? 0.8 : 0.9),
    })
    expect(constant.comparisons).toMatchObject([{ verdict: 'behind' }])

    // With 18 shared cases nothing is proven, and the loss is still not called a lead.
    const few = run({
      versions: ['baseline', 'winner'],
      seen: (hash, index) => (hash === 'baseline' && index < 6 ? 'failed' : 'scored'),
      scores: (hash, index) => (hash === 'winner' ? 0.8 : 0.9 + (index % 5) * 0.02),
    })
    expect(few.comparisons).toMatchObject([{ cases: 18, verdict: 'too-few-cases' }])
    expect(few.warnings[0]).toMatch(/below the baseline on 18 selection cases is untested/)
    expect(few.keepsBaseline).toBe(false)
  })

  it('compares no other version as the baseline when the seed is not in the population', () => {
    const { comparisons, warnings } = run({ versions: ['other', 'winner'] })
    expect(comparisons).toMatchObject([{ against: 'runner-up', candidateIndex: 0 }])
    expect(warnings).toEqual([])
  })
})
