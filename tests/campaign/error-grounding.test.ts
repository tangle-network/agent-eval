import { describe, expect, it } from 'vitest'
import { projectCampaignCellQuality } from '../../src/campaign/run-record'
import {
  campaignBreakdown,
  campaignMeanComposite,
  campaignMeanCompositeOrNull,
} from '../../src/campaign/score-utils'
import type { CampaignCellResult, CampaignResult, Scenario } from '../../src/campaign/types'

// The conjunct-2 fix: a reflective proposer was proposing blind generic rewrites
// because it only saw per-scenario SCORES, never the judge's "why it failed".
// These guard the now-threaded path: judge.notes → campaignBreakdown.scenarios.
// Generalizable by contract; the held-out gate is the anti-overfit backstop.

function cell(scenarioId: string, composite: number, notes: string): CampaignCellResult<unknown> {
  return {
    cellId: `${scenarioId}:0`,
    scenarioId,
    rep: 0,
    artifact: { text: 'x' },
    judgeScores: { j: { composite, dimensions: { d: composite }, notes } },
    costUsd: 0,
    costProvenance: { kind: 'observed', usd: 0 },
    tokenUsage: { input: 0, output: 0 },
    durationMs: 0,
    seed: 0,
    cached: false,
  }
}

describe('error-grounding — judge notes reach the reflective proposer', () => {
  it('campaignBreakdown surfaces the per-scenario judge notes (the "why")', () => {
    const campaign = {
      cells: [
        cell('weak-case', 0.5, 'missed lines: 16 (tax recompute), 25d (withholding sum)'),
        cell('strong-case', 1.0, 'all lines correct'),
      ],
    } as unknown as CampaignResult<unknown, Scenario>
    const bd = campaignBreakdown(campaign)
    const weak = bd.scenarios.find((s) => s.scenarioId === 'weak-case')
    expect(weak?.composite).toBeCloseTo(0.5)
    expect(weak?.notes).toMatch(/16 \(tax recompute\)/i)
    // notes are carried, not dropped
    expect(bd.scenarios.every((s) => typeof s.notes === 'string')).toBe(true)
  })

  it('keeps a partial finite judge diagnostic but leaves the cell unscored', () => {
    const mixed = cell('mixed', 0.6, 'finite result')
    mixed.judgeScores.invalid = {
      composite: Number.NaN,
      dimensions: { broken: Number.NaN },
      notes: 'invalid result',
    }
    const campaign = { cells: [mixed] } as unknown as CampaignResult<unknown, Scenario>

    const quality = projectCampaignCellQuality(mixed)
    expect(quality.score).toBeUndefined()
    expect(quality.judgeScores?.perJudge).toEqual({ j: { d: 0.6 } })
    expect(quality.failedJudges).toEqual(['invalid'])
    expect(campaignMeanCompositeOrNull(campaign)).toBeNull()
    expect(() => campaignMeanComposite(campaign)).toThrow(/no complete cell-quality scores/)
    expect(campaignBreakdown(campaign)).toEqual({
      dimensions: {},
      scenarios: [],
    })
  })

  it('does not promote a surviving judge score when another judge failed', () => {
    // JudgeScore contract (types.ts): `failed: true` composites carry no
    // signal — a judge-call error must not drag a candidate toward zero.
    const mixed = cell('mixed', 0.9, 'real verdict')
    mixed.judgeScores.broken = {
      composite: 0,
      dimensions: { d: 0 },
      notes: 'judge call error',
      failed: true,
    }
    const campaign = { cells: [mixed] } as unknown as CampaignResult<unknown, Scenario>

    const quality = projectCampaignCellQuality(mixed)
    expect(quality.score).toBeUndefined()
    expect(quality.judgeScores?.composite).toBeCloseTo(0.9)
    expect(quality.failedJudges).toEqual(['broken'])
    expect(campaignMeanCompositeOrNull(campaign)).toBeNull()
    const bd = campaignBreakdown(campaign)
    expect(bd.scenarios).toEqual([])
    expect(bd.dimensions).toEqual({})
  })
})

describe('emitted evidence — worst-rep raw output reaches the breakdown', () => {
  function stringCell(
    scenarioId: string,
    rep: number,
    composite: number,
    artifact: unknown,
  ): CampaignCellResult<unknown> {
    return {
      cellId: `${scenarioId}:${rep}`,
      scenarioId,
      rep,
      artifact,
      judgeScores: { j: { composite, dimensions: { d: composite }, notes: '' } },
      costUsd: 0,
      costProvenance: { kind: 'observed', usd: 0 },
      tokenUsage: { input: 0, output: 0 },
      durationMs: 0,
      seed: 0,
      cached: false,
    }
  }

  it('ignores non-string and empty artifacts, and cells whose only judges failed', () => {
    const failedJudgeCell = stringCell('s', 1, 0, 'FAILED-JUDGE RUN')
    failedJudgeCell.judgeScores = {
      j: { composite: 0, dimensions: { d: 0 }, notes: 'judge died', failed: true },
    }
    const campaign = {
      cells: [
        stringCell('s', 0, 0.8, 'REAL RUN'),
        // composite 0 would win worst-rep selection if failed judges counted
        failedJudgeCell,
        stringCell('t', 0, 0.5, { structured: true }),
        stringCell('u', 0, 0.5, '   '),
      ],
    } as unknown as CampaignResult<unknown, Scenario>
    const bd = campaignBreakdown(campaign)
    expect(bd.scenarios.find((row) => row.scenarioId === 's')?.emitted).toBe('REAL RUN')
    expect(bd.scenarios.find((row) => row.scenarioId === 't')?.emitted).toBeUndefined()
    expect(bd.scenarios.find((row) => row.scenarioId === 'u')?.emitted).toBeUndefined()
  })
})
