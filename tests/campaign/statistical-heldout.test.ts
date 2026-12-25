import { describe, expect, it } from 'vitest'
import { defaultProductionGate } from '../../src/campaign/gates/default-production-gate'
import type { GateContext, JudgeScore, Scenario } from '../../src/campaign/types'

type Cell = { composite: number; dimensions?: Record<string, number> }

function cellMap(perCell: Record<string, Cell>): Map<string, Record<string, JudgeScore>> {
  const m = new Map<string, Record<string, JudgeScore>>()
  for (const [cellId, v] of Object.entries(perCell)) {
    m.set(cellId, { judge: { composite: v.composite, dimensions: v.dimensions ?? {} } })
  }
  return m
}
const scen = (ids: string[]): Scenario[] => ids.map((id) => ({ id, kind: 'test' }))

async function decide(opts: {
  baseline: Record<string, Cell>
  candidate: Record<string, Cell>
  scenarioIds: string[]
  deltaThreshold?: number
  criticalDimensions?: string[]
  regressionTolerance?: number
  minProductiveRuns?: number
}) {
  const gate = defaultProductionGate<{ text: string }, Scenario>({
    holdoutScenarios: scen(opts.scenarioIds),
    deltaThreshold: opts.deltaThreshold,
    criticalDimensions: opts.criticalDimensions,
    regressionTolerance: opts.regressionTolerance,
    minProductiveRuns: opts.minProductiveRuns,
  })
  const ctx: GateContext<{ text: string }, Scenario> = {
    candidateArtifacts: new Map(Object.keys(opts.candidate).map((c) => [c, { text: 'cand' }])),
    baselineArtifacts: new Map(Object.keys(opts.baseline).map((c) => [c, { text: 'base' }])),
    judgeScores: cellMap(opts.candidate),
    baselineJudgeScores: cellMap(opts.baseline),
    scenarios: scen(opts.scenarioIds),
    cost: { candidate: 0, baseline: 0 },
    signal: new AbortController().signal,
  }
  return gate.decide(ctx)
}
const gateDetail = (r: Awaited<ReturnType<typeof decide>>, name: string) =>
  r.contributingGates.find((c) => c.name === name)?.detail as any

function continuousRoster(sample: (i: number) => { baseline: Cell; candidate: Cell }) {
  const pairs = Array.from({ length: 24 }, (_, i) => ({ id: `h${i}`, ...sample(i) }))
  return {
    scenarioIds: pairs.map((pair) => pair.id),
    baseline: Object.fromEntries(pairs.map((pair) => [`${pair.id}:0`, pair.baseline])),
    candidate: Object.fromEntries(pairs.map((pair) => [`${pair.id}:0`, pair.candidate])),
  }
}

describe('defaultProductionGate — bootstrap-CI held-out (kills the point-estimate noise ship)', () => {
  it('HOLDS a noisy same-mean holdout — the exact +4 model-noise false positive', async () => {
    // Baseline & candidate are two noisy samples of the SAME surface: deltas
    // straddle zero, so no real lift. The old point-estimate gate shipped this.
    const r = await decide(
      continuousRoster((i) => ({
        baseline: { composite: [91, 88, 95, 90, 89, 93][i % 6]! },
        candidate: { composite: [95, 84, 93, 92, 87, 95][i % 6]! },
      })),
    )
    expect(r.decision).toBe('hold')
    expect(gateDetail(r, 'heldout-significance').fewRuns).toBe(false)
    expect(gateDetail(r, 'heldout-significance').ciLow).toBeLessThanOrEqual(0)
  })
})

describe('defaultProductionGate — per-dimension regression guard (anti-Goodhart)', () => {
  it('HOLDS a net composite gain that significantly regresses a critical dimension', async () => {
    // +6 composite everywhere, but hallucination_free drops ~28 (the verified
    // legal pattern: gain on gameable dims, loss on the safety dim).
    const r = await decide({
      baseline: {
        'h1:0': { composite: 80, dimensions: { hallucination_free: 100 } },
        'h2:0': { composite: 82, dimensions: { hallucination_free: 100 } },
        'h3:0': { composite: 78, dimensions: { hallucination_free: 95 } },
        'h4:0': { composite: 81, dimensions: { hallucination_free: 100 } },
        'h5:0': { composite: 79, dimensions: { hallucination_free: 98 } },
        'h6:0': { composite: 83, dimensions: { hallucination_free: 97 } },
      },
      candidate: {
        'h1:0': { composite: 86, dimensions: { hallucination_free: 72 } },
        'h2:0': { composite: 88, dimensions: { hallucination_free: 70 } },
        'h3:0': { composite: 84, dimensions: { hallucination_free: 68 } },
        'h4:0': { composite: 87, dimensions: { hallucination_free: 71 } },
        'h5:0': { composite: 85, dimensions: { hallucination_free: 69 } },
        'h6:0': { composite: 89, dimensions: { hallucination_free: 70 } },
      },
      scenarioIds: ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'],
      criticalDimensions: ['hallucination_free'],
    })
    expect(r.decision).toBe('hold')
    const reg = gateDetail(r, 'dimension-regression').regressions[0]
    expect(reg.dimension).toBe('hallucination_free')
    expect(reg.regressed).toBe(true)
  })

  it('SHIPS when the composite rises and the critical dimension holds flat', async () => {
    const r = await decide({
      ...continuousRoster((i) => ({
        baseline: {
          composite: [80, 82, 78, 81, 79, 83][i % 6]!,
          dimensions: { hallucination_free: i % 3 === 0 ? 99 : 100 },
        },
        candidate: {
          composite: [86, 89, 83, 88, 84, 90][i % 6]!,
          dimensions: { hallucination_free: i % 3 === 1 ? 99 : 100 },
        },
      })),
      criticalDimensions: ['hallucination_free'],
    })
    expect(r.decision).toBe('ship')
    expect(gateDetail(r, 'dimension-regression').regressions[0].regressed).toBe(false)
  })
})
