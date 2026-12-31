import { describe, expect, it } from 'vitest'
import { inMemoryCampaignStorage } from '../../src/campaign'
import {
  compareRecords,
  runVariants,
  type SupportCase,
  trainingPreferences,
} from './compare-variants'

const model = 'example-model@2026-12-31'
const cases: SupportCase[] = Array.from({ length: 8 }, (_, i) => ({
  id: `ticket-${i}`,
  kind: 'support',
  question: `What happened to order ${i}?`,
}))

const run = (split: 'search' | 'holdout', fails: (prompt: string, id: string) => boolean) =>
  runVariants({
    variants: { baseline: 'Answer politely.', candidate: 'Answer and cite the ticket.' },
    cases,
    agent: async (prompt, test) => {
      if (fails(prompt, test.id)) throw new Error('model unavailable')
      return {
        text: prompt.includes('cite') ? `${test.id}: on it.` : 'On it.',
        receipt: { model, inputTokens: 20, outputTokens: 5, actualCostUsd: 0.001 },
      }
    },
    model,
    commitSha: 'abc1234',
    split,
    runDir: 'mem://compare-variants',
    storage: inMemoryCampaignStorage(),
  })

describe('comparing variants with one campaign each', () => {
  it('gives a paired report, a verdict over every pair and training preferences', async () => {
    const { records, traces } = await run('search', () => false)
    expect(records).toHaveLength(16)

    const { report, interim } = await compareRecords(records, 'baseline', 'search')
    expect(report.candidates.map((row) => [row.candidateId, row.n, row.mean]).sort()).toEqual([
      ['baseline', 8, 0],
      ['candidate', 8, 1],
    ])
    expect(report.candidates.find((row) => row.candidateId === 'candidate')?.pairedN).toBe(8)
    expect(interim.candidates).toMatchObject([{ candidateId: 'candidate', pairs: 8, dealt: 8 }])
    expect(interim.recommendation.decision).not.toBe('withheld')

    const { rows, preferences } = await trainingPreferences(records, traces)
    expect(rows).toHaveLength(16)
    expect(rows.every((row) => row.steps?.length === 1)).toBe(true)
    expect(preferences.pairs).toHaveLength(8)
    expect(preferences.pairs.every((pair) => pair.chosenVariantId === 'candidate')).toBe(true)
  })

  it('keeps failed cells unscored and withholds the interim verdict', async () => {
    const { records } = await run(
      'holdout',
      (prompt, id) => prompt.includes('cite') && ['ticket-1', 'ticket-6'].includes(id),
    )
    const { report, interim } = await compareRecords(records, 'baseline', 'holdout')
    const row = report.candidates.find(({ candidateId }) => candidateId === 'candidate')
    // The mean covers the six scored cells. Counting the two failures as 0 would say 0.75.
    expect(row).toMatchObject({ n: 6, mean: 1, pairedN: 6 })
    expect(records.filter((record) => record.candidateId === 'candidate')).toHaveLength(8)
    expect(interim.candidates).toMatchObject([{ decision: 'withheld', pairs: 6, dealt: 8 }])
    expect(interim.recommendation).toEqual({ decision: 'withheld', candidateId: null })
  })
})
