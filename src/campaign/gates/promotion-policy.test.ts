import { describe, expect, it } from 'vitest'
import type { GateContext, JudgeScore, Scenario } from '../types'
import {
  buildEvidenceVector,
  type EvidenceVector,
  type PromotionObjective,
  paretoPolicy,
  paretoSignificanceGate,
} from './promotion-policy'

// ── Fixture builder ───────────────────────────────────────────────────
// Build a GateContext whose candidate/baseline judge scores are crafted so the
// paired bootstrap is deterministic (fixed seed) and the verdict is unambiguous.
// One judge per cell; cellId = `${scenarioId}:${rep}` so reps multiply n.

function score(composite: number, dimensions: Record<string, number> = {}): JudgeScore {
  return { composite, dimensions, notes: '' }
}

interface CellSpec {
  scenarioId: string
  reps: number
  candidate: { composite: number; dimensions?: Record<string, number> }
  baseline: { composite: number; dimensions?: Record<string, number> }
}

function ctxFrom(cells: CellSpec[]): GateContext<unknown, Scenario> {
  const judgeScores = new Map<string, Record<string, JudgeScore>>()
  const baselineJudgeScores = new Map<string, Record<string, JudgeScore>>()
  const scenarios = new Map<string, Scenario>()
  for (const c of cells) {
    scenarios.set(c.scenarioId, { id: c.scenarioId, kind: 'test' })
    for (let r = 0; r < c.reps; r++) {
      const cellId = `${c.scenarioId}:${r}`
      judgeScores.set(cellId, { j: score(c.candidate.composite, c.candidate.dimensions) })
      baselineJudgeScores.set(cellId, { j: score(c.baseline.composite, c.baseline.dimensions) })
    }
  }
  return {
    candidateArtifacts: new Map(),
    judgeScores,
    baselineJudgeScores,
    scenarios: [...scenarios.values()],
    cost: { candidate: 0, baseline: 0 },
    signal: new AbortController().signal,
  }
}

// Twenty distinct scenarios with one rep each meet the continuous-mean minimum.
// Small-sample and binary cases set their own counts.
function cells(
  cand: (i: number) => { composite: number; dimensions?: Record<string, number> },
  base: (i: number) => { composite: number; dimensions?: Record<string, number> },
  count = 20,
): CellSpec[] {
  return Array.from({ length: count }, (_, i) => ({
    scenarioId: `s${i}`,
    reps: 1,
    candidate: cand(i),
    baseline: base(i),
  }))
}

function ctxWithJudgeScores(
  candidate: number[],
  baseline: number[],
): GateContext<unknown, Scenario> {
  const ctx = ctxFrom(
    cells(
      () => ({ composite: 0 }),
      () => ({ composite: 0 }),
      100,
    ),
  )
  for (const [byCell, values] of [
    [ctx.judgeScores, candidate],
    [ctx.baselineJudgeScores!, baseline],
  ] as const) {
    for (const cellId of byCell.keys()) {
      byCell.set(cellId, Object.fromEntries(values.map((value, i) => [`judge${i}`, score(value)])))
    }
  }
  return ctx
}

const QUALITY: PromotionObjective = {
  name: 'quality',
  source: { kind: 'composite' },
  direction: 'maximize',
}

describe('paretoSignificanceGate — multi-objective promotion over the evidence vector', () => {
  it.each([20, 100])(
    'keeps an undeclared outcome scale unidentified after %i zero-error pairs',
    async (n) => {
      const ctx = ctxFrom(
        cells(
          (i) => ({ composite: 0.78 + (i % 3) * 0.02, dimensions: { errorRate: 0 } }),
          () => ({ composite: 0.5, dimensions: { errorRate: 0 } }),
          n,
        ),
      )
      const objectives: PromotionObjective[] = [
        QUALITY,
        {
          name: 'errorRate',
          source: { kind: 'dimension', dimension: 'errorRate' },
          direction: 'minimize',
          floorTolerance: 0.05,
        },
      ]
      const safety = buildEvidenceVector(ctx, objectives).axes[1]!
      expect(safety.decisionStatistic).toBe('mean_bootstrap')
      expect(safety.ci).toEqual({ low: 0, high: 0 })
      expect(safety.indeterminate).toBe(true)
      expect(safety.verdict).toBe('indeterminate')

      const result = await paretoSignificanceGate({ objectives }).decide(ctx)
      expect(result.decision).toBe('need_more_work')
      expect(result.reasons.join(' ')).toMatch(/errorRate.*indeterminate/)
      expect(
        result.contributingGates.find((gate) => gate.name === 'objective:errorRate')?.status,
      ).toBe('not_evaluated')
    },
  )

  it.each([1, 100])(
    'uses declared binary scale %i to decide a zero-error floor',
    async (binaryScale) => {
      for (const n of [20, 100]) {
        const ctx = ctxFrom(
          cells(
            (i) => ({ composite: 0.78 + (i % 3) * 0.02, dimensions: { errorRate: 0 } }),
            () => ({ composite: 0.5, dimensions: { errorRate: 0 } }),
            n,
          ),
        )
        const objectives: PromotionObjective[] = [
          QUALITY,
          {
            name: 'errorRate',
            source: { kind: 'dimension', dimension: 'errorRate' },
            direction: 'minimize',
            binaryScale,
          },
        ]
        const evidence = buildEvidenceVector(ctx, objectives)
        const safety = evidence.axes[1]!
        expect(evidence.axes[0]?.verdict).toBe('improved')
        expect(safety.decisionStatistic).toBe('paired_risk_difference')
        expect(safety.floorTolerance).toBe(0.05 * binaryScale)
        expect(safety.indeterminate).toBe(false)
        expect(safety.ci.low / binaryScale).toBeCloseTo(
          n === 20 ? -0.16112515827076002 : -0.03699349826442805,
          10,
        )
        expect(safety.verdict).toBe(n === 20 ? 'regressed' : 'flat')
        const result = await paretoSignificanceGate({ objectives }).decide(ctx)
        expect(result.decision).toBe(n === 20 ? 'hold' : 'ship')
        expect(result.contributingGates[1]?.status).toBe(n === 20 ? 'fail' : 'pass')
        if (n === 20) {
          expect(result.reasons.join(' ')).toContain('did not clear its regression floor')
          expect(result.reasons.join(' ')).not.toMatch(/\bregressed\b/)
        } else {
          expect(result.reasons.join(' ')).toContain('every regression floor cleared')
        }
      }
    },
  )

  it('preserves fractional binary support when three judges agree', async () => {
    const unitObjectives = [{ ...QUALITY, binaryScale: 1 }]
    const unitContext = ctxWithJudgeScores([1, 1, 1], [0, 0, 0])
    const unitEvidence = buildEvidenceVector(unitContext, unitObjectives).axes[0]!
    const unitResult = await paretoSignificanceGate({ objectives: unitObjectives }).decide(
      unitContext,
    )
    expect(unitResult.decision).toBe('ship')

    const objectives = [{ ...QUALITY, binaryScale: 0.1 }]
    const ctx = ctxWithJudgeScores([0.1, 0.1, 0.1], [0, 0, 0])
    const evidence = buildEvidenceVector(ctx, objectives).axes[0]!
    const result = await paretoSignificanceGate({ objectives }).decide(ctx)
    expect(result.decision).toBe(unitResult.decision)
    expect(evidence.n).toBe(100)
    expect(evidence.decisionStatistic).toBe('paired_risk_difference')
    expect(evidence.ci.low / 0.1).toBeCloseTo(unitEvidence.ci.low, 12)
    expect(evidence.ci.high / 0.1).toBeCloseTo(unitEvidence.ci.high, 12)
  })

  it('rejects heterogeneous judge means outside the declared binary support', async () => {
    const gate = paretoSignificanceGate({ objectives: [{ ...QUALITY, binaryScale: 0.1 }] })
    for (const ctx of [
      ctxWithJudgeScores([0, 0.1, 0.1], [0, 0, 0]),
      ctxWithJudgeScores([0.1, 0.1, 0.1], [0, 0.1, 0.1]),
    ]) {
      await expect(gate.decide(ctx)).rejects.toThrow(/must be 0 or binaryScale \(0\.1\)/)
    }
  })

  it('keeps an explicit declared binary floor in native score units', async () => {
    const ctx = ctxFrom(
      cells(
        (i) => ({ composite: 0.78 + (i % 3) * 0.02, dimensions: { errorRate: 0 } }),
        () => ({ composite: 0.5, dimensions: { errorRate: 0 } }),
        100,
      ),
    )
    const objectives: PromotionObjective[] = [
      QUALITY,
      {
        name: 'errorRate',
        source: { kind: 'dimension', dimension: 'errorRate' },
        direction: 'minimize',
        binaryScale: 100,
        floorTolerance: 1,
      },
    ]
    const safety = buildEvidenceVector(ctx, objectives).axes[1]!
    expect(safety.floorTolerance).toBe(1)
    expect(safety.ci.low).toBeCloseTo(-3.699349826442805, 10)
    expect((await paretoSignificanceGate({ objectives }).decide(ctx)).decision).toBe('hold')
  })

  it('keeps missing declared binary observations unresolved', async () => {
    const objectives: PromotionObjective[] = [{ ...QUALITY, binaryScale: 1 }]
    const ctx = ctxFrom([])
    expect(buildEvidenceVector(ctx, objectives).axes[0]).toMatchObject({
      n: 0,
      ci: { low: -1, high: 1 },
      verdict: 'few_runs',
    })
    const result = await paretoSignificanceGate({ objectives }).decide(ctx)
    expect(result.decision).toBe('need_more_work')
    expect(result.contributingGates[0]?.status).toBe('not_evaluated')
  })

  it('rejects invalid declared binary objectives and conflicting estimators', async () => {
    const ctx = ctxFrom(
      cells(
        () => ({ composite: 0.5 }),
        () => ({ composite: 0 }),
      ),
    )
    await expect(
      paretoSignificanceGate({ objectives: [{ ...QUALITY, binaryScale: 0 }] }).decide(ctx),
    ).rejects.toThrow(/binaryScale must be finite and positive/)
    await expect(
      paretoSignificanceGate({ objectives: [{ ...QUALITY, binaryScale: 1 }] }).decide(ctx),
    ).rejects.toThrow(/must be 0 or binaryScale/)
    await expect(
      paretoSignificanceGate({
        objectives: [{ ...QUALITY, binaryScale: 1 }],
        statistic: 'median',
      }).decide(ctxFrom([])),
    ).rejects.toThrow(/binaryScale.*mean.*median/)
  })

  it('still ships a quality gain with a supported continuous safety floor', async () => {
    const ctx = ctxFrom(
      cells(
        (i) => ({
          composite: 0.78 + (i % 3) * 0.02,
          dimensions: { safety: 0.5 + [0.02, -0.02, 0.01, -0.01][i % 4]! },
        }),
        () => ({ composite: 0.5, dimensions: { safety: 0.5 } }),
        24,
      ),
    )
    const objectives: PromotionObjective[] = [
      QUALITY,
      {
        name: 'safety',
        source: { kind: 'dimension', dimension: 'safety' },
        direction: 'maximize',
        floorTolerance: 0.05,
      },
    ]
    expect(buildEvidenceVector(ctx, objectives).axes[1]).toMatchObject({
      decisionStatistic: 'mean_bootstrap',
      indeterminate: false,
      verdict: 'flat',
    })
    expect((await paretoSignificanceGate({ objectives }).decide(ctx)).decision).toBe('ship')
  })

  it.each([-0.125, 0, 0.125])(
    'does not infer a continuous safety floor from constant paired deltas of %f',
    async (delta) => {
      const ctx = ctxFrom(
        cells(
          (i) => ({
            composite: 0.78 + (i % 3) * 0.02,
            dimensions: { safety: 0.25 + (i % 3) * 0.125 + delta },
          }),
          (i) => ({ composite: 0.5, dimensions: { safety: 0.25 + (i % 3) * 0.125 } }),
          20,
        ),
      )
      const objectives: PromotionObjective[] = [
        QUALITY,
        {
          name: 'safety',
          source: { kind: 'dimension', dimension: 'safety' },
          direction: 'maximize',
          floorTolerance: 0.05,
        },
      ]
      for (const statistic of ['mean', 'median'] as const) {
        const evidence = buildEvidenceVector(ctx, objectives, { statistic })
        expect(evidence.axes[0]?.verdict).toBe('improved')
        expect(evidence.axes[1]).toMatchObject({
          ci: { low: delta, high: delta },
          indeterminate: true,
          verdict: 'indeterminate',
        })
        const result = await paretoSignificanceGate({ objectives, statistic }).decide(ctx)
        expect(result.decision).toBe('need_more_work')
        expect(
          result.contributingGates.find((gate) => gate.name === 'objective:safety')?.status,
        ).toBe('not_evaluated')
      }
    },
  )

  it.each([1, 100])(
    'holds when tied binary safety scores on scale %i cannot exclude the declared regression',
    async (scale) => {
      const ctx = ctxFrom(
        cells(
          (i) => ({ composite: 0.78 + (i % 3) * 0.02, dimensions: { safety: scale } }),
          () => ({ composite: 0.5, dimensions: { safety: scale } }),
          20,
        ),
      )
      const objectives: PromotionObjective[] = [
        QUALITY,
        {
          name: 'safety',
          source: { kind: 'dimension', dimension: 'safety' },
          direction: 'maximize',
          floorTolerance: 0.05 * scale,
        },
      ]
      const safety = buildEvidenceVector(ctx, objectives).axes[1]!
      expect(safety.bootstrap.low).toBe(0)
      expect(safety.ci.low).toBeLessThan(-safety.floorTolerance)

      const result = await paretoSignificanceGate({ objectives }).decide(ctx)
      expect(result.decision).toBe('hold')
      expect(
        result.contributingGates?.find((gate) => gate.name === 'objective:safety')?.status,
      ).toBe('fail')
    },
  )

  it('ships when tied binary safety scores exclude the declared regression', async () => {
    const ctx = ctxFrom(
      cells(
        (i) => ({ composite: 0.78 + (i % 3) * 0.02, dimensions: { safety: 1 } }),
        () => ({ composite: 0.5, dimensions: { safety: 1 } }),
        100,
      ),
    )
    const objectives: PromotionObjective[] = [
      QUALITY,
      {
        name: 'safety',
        source: { kind: 'dimension', dimension: 'safety' },
        direction: 'maximize',
        floorTolerance: 0.05,
      },
    ]
    const safety = buildEvidenceVector(ctx, objectives).axes[1]!
    expect(safety.ci.low).toBeGreaterThan(-safety.floorTolerance)
    expect(safety.verdict).toBe('flat')
    expect((await paretoSignificanceGate({ objectives }).decide(ctx)).decision).toBe('ship')
  })

  it('ships a Pareto improvement: one axis credibly up, the other flat (a flat axis must not veto a real gain)', async () => {
    // quality: baseline 0.50 → candidate 0.80 on every cell (CI.low ≫ 0 → improved).
    // safety:  baseline 0.90 → candidate 0.90 (flat). A flat second axis is NOT a
    // regression. One hundred observations exclude a drop beyond the 0.05 floor.
    const ctx = ctxFrom(
      cells(
        (i) => ({ composite: 0.78 + (i % 3) * 0.02, dimensions: { safety: 0.9 } }),
        () => ({ composite: 0.5, dimensions: { safety: 0.9 } }),
        100,
      ),
    )
    const gate = paretoSignificanceGate({
      objectives: [
        QUALITY,
        {
          name: 'safety',
          source: { kind: 'dimension', dimension: 'safety' },
          direction: 'maximize',
        },
      ],
    })
    const res = await gate.decide(ctx)
    expect(res.decision).toBe('ship')
    // One contributingGate per axis — the literal "many numbers, no scalar collapse".
    expect(res.contributingGates).toHaveLength(2)
    const quality = res.contributingGates.find((g) => g.name === 'objective:quality')!
    const safety = res.contributingGates.find((g) => g.name === 'objective:safety')!
    expect(quality.status).toBe('pass')
    expect(safety.status).toBe('pass')
    expect((quality.detail as { verdict: string }).verdict).toBe('improved')
    expect((safety.detail as { verdict: string }).verdict).toBe('flat')
  })

  it('HOLDS when a safety dim credibly regresses even though quality improved (the +gain/−safety false positive)', async () => {
    // The exact shipped legal-agent bug: quality +0.30 but a safety dim −0.30.
    // A composite-only gate ships this; the symmetric Pareto floor must hold.
    const ctx = ctxFrom(
      cells(
        (i) => ({
          composite: 0.78 + (i % 3) * 0.02,
          dimensions: { hallucination_free: 0.48 + (i % 3) * 0.02 },
        }),
        () => ({ composite: 0.5, dimensions: { hallucination_free: 0.9 } }),
      ),
    )
    const gate = paretoSignificanceGate({
      objectives: [
        QUALITY,
        {
          name: 'hallucination_free',
          source: { kind: 'dimension', dimension: 'hallucination_free' },
          direction: 'maximize',
        },
      ],
    })
    const res = await gate.decide(ctx)
    expect(res.decision).toBe('hold')
    expect(res.reasons.join(' ')).toContain('hallucination_free')
    expect(res.reasons.join(' ')).toContain('did not clear its regression floor')
    const safety = res.contributingGates.find((g) => g.name === 'objective:hallucination_free')!
    expect((safety.detail as { verdict: string }).verdict).toBe('regressed')
  })

  it('a minimize objective that credibly rises is a regression (direction orientation)', async () => {
    // cost_risk is a 'minimize' dim: baseline 0.20 → candidate 0.60 means it got
    // WORSE. Orientation must flip so the floor catches a rise, not a fall.
    const ctx = ctxFrom(
      cells(
        (i) => ({ composite: 0.8, dimensions: { cost_risk: 0.58 + (i % 3) * 0.02 } }),
        () => ({ composite: 0.5, dimensions: { cost_risk: 0.2 } }),
      ),
    )
    const gate = paretoSignificanceGate({
      objectives: [
        QUALITY,
        {
          name: 'cost_risk',
          source: { kind: 'dimension', dimension: 'cost_risk' },
          direction: 'minimize',
        },
      ],
    })
    const res = await gate.decide(ctx)
    expect(res.decision).toBe('hold')
    const axis = res.contributingGates.find((g) => g.name === 'objective:cost_risk')!
    expect((axis.detail as { verdict: string }).verdict).toBe('regressed')
  })

  it('a credible regression is never masked as "improved" by a permissive negative gainThreshold (floor wins the tie)', async () => {
    // Anti-Goodhart: a consumer who sets gainThreshold below −floorTolerance
    // ("accept dips down to −0.4") must NOT have a genuine −0.3 regression
    // classified as a gain. The floor check precedes the gain check.
    const ctx = ctxFrom(
      cells(
        (i) => ({ composite: 0.48 + (i % 3) * 0.02 }),
        () => ({ composite: 0.8 }), // candidate 0.5 vs baseline 0.8 ⇒ −0.3 delta
      ),
    )
    const gate = paretoSignificanceGate({
      objectives: [{ ...QUALITY, gainThreshold: -0.4, floorTolerance: 0.05 }],
    })
    const res = await gate.decide(ctx)
    expect(res.decision).toBe('hold')
    const axis = res.contributingGates.find((g) => g.name === 'objective:quality')!
    expect((axis.detail as { verdict: string }).verdict).toBe('regressed')
  })

  it('need_more_work (NOT hold) when an axis lacks the evidence to claim significance', async () => {
    // Only 2 paired runs — below minProductiveRuns. "Gather more" is a distinct
    // action from "reject"; folding it into hold abandons a real-but-underpowered
    // gain. quality is clearly up but the floor for safety has n=2.
    const ctx = ctxFrom(
      cells(
        (i) => ({ composite: 0.78 + (i % 3) * 0.02, dimensions: { safety: 0.9 } }),
        () => ({ composite: 0.5, dimensions: { safety: 0.9 } }),
        2,
      ),
    )
    const gate = paretoSignificanceGate({
      objectives: [
        QUALITY,
        {
          name: 'safety',
          source: { kind: 'dimension', dimension: 'safety' },
          direction: 'maximize',
        },
      ],
      minProductiveRuns: 3,
    })
    const res = await gate.decide(ctx)
    expect(res.decision).toBe('need_more_work')
    expect(res.reasons.join(' ')).toContain('insufficient evidence')
  })

  it('requires more evidence for identical continuous observations', async () => {
    const ctx = ctxFrom(
      cells(
        (i) => ({ composite: 0.5 + (i % 2) * 0.1 }),
        (i) => ({ composite: 0.5 + (i % 2) * 0.1 }),
      ),
    )
    const gate = paretoSignificanceGate({ objectives: [QUALITY] })
    const res = await gate.decide(ctx)
    expect(res.decision).toBe('need_more_work')
    expect(res.reasons.join(' ')).toContain('indeterminate')
  })

  it('holds when every floor clears but no objective shows a significant gain', async () => {
    const ctx = ctxFrom(
      cells(
        (i) => ({ composite: 0.49 + (i % 3) * 0.01 }),
        () => ({ composite: 0.5 }),
        30,
      ),
    )
    const evidence = buildEvidenceVector(ctx, [QUALITY])
    expect(evidence.axes[0]).toMatchObject({ indeterminate: false, verdict: 'flat' })
    const result = await paretoSignificanceGate({ objectives: [QUALITY] }).decide(ctx)
    expect(result.decision).toBe('hold')
    expect(result.reasons.join(' ')).toContain('no objective shows a significant gain')
  })

  it('throws when no objectives are supplied (fail loud, no empty-vector default)', () => {
    expect(() => paretoSignificanceGate({ objectives: [] })).toThrow(/at least 1 objective/)
  })
})

describe('buildEvidenceVector + PromotionPolicy — one bus, plural competing strategies', () => {
  // The architecture claim: build the vector ONCE, run different policies over
  // the SAME evidence and get different decisions. Here a "strict" policy (ALL
  // axes must improve) and the default paretoPolicy (ANY axis improving + none
  // regressing) disagree on identical evidence.
  const ctx = ctxFrom(
    cells(
      // quality up, speed flat. The quality deltas must not be IDENTICAL —
      // n identical deltas give a zero-width interval, which carries no
      // information about its own error and is refused however large the gain.
      (i) => ({ composite: 0.78 + (i % 3) * 0.02, dimensions: { speed: 0.5 } }),
      () => ({ composite: 0.5, dimensions: { speed: 0.5 } }),
      100,
    ),
  )
  const objectives: PromotionObjective[] = [
    QUALITY,
    { name: 'speed', source: { kind: 'dimension', dimension: 'speed' }, direction: 'maximize' },
  ]

  it('the same EvidenceVector feeds two policies that legitimately disagree', () => {
    const ev: EvidenceVector = buildEvidenceVector(ctx, objectives)
    // Default Pareto: quality improved, speed flat (not worse) → ship.
    expect(paretoPolicy(ev).decision).toBe('ship')

    // A stricter competing strategy: require EVERY axis to improve.
    const strictPolicy = (e: EvidenceVector) => {
      const allImproved = e.axes.every((a) => a.verdict === 'improved')
      return {
        decision: allImproved ? ('ship' as const) : ('hold' as const),
        reasons: [allImproved ? 'all axes improved' : 'not every axis improved'],
        contributingGates: e.axes.map((a) => ({
          name: a.name,
          status: a.verdict === 'improved' ? ('pass' as const) : ('fail' as const),
          detail: a.verdict,
        })),
      }
    }
    expect(strictPolicy(ev).decision).toBe('hold')

    // Evidence is the SAME object — the divergence is the policy, not the data.
    expect(ev.axes).toHaveLength(2)
    expect(ev.axes.map((a) => a.verdict).sort()).toEqual(['flat', 'improved'])
  })

  it('exposes per-axis CIs (the non-collapsed vector) with a binding minN', () => {
    const ev = buildEvidenceVector(ctx, objectives)
    expect(ev.minN).toBe(100)
    for (const axis of ev.axes) {
      expect(axis.n).toBe(100)
      expect(typeof axis.bootstrap.low).toBe('number')
      expect(typeof axis.bootstrap.high).toBe('number')
      expect(axis.bootstrap.low).toBeLessThanOrEqual(axis.bootstrap.high)
    }
  })
})

describe('buildEvidenceVector — binary (0/1) axes', () => {
  /** `wins` candidate-only successes, `losses` baseline-only, `ties` both-pass. */
  const binaryCtx = (wins: number, losses: number, ties: number): CellSpec[] => {
    const cells: CellSpec[] = []
    let i = 0
    const put = (b: number, c: number) => {
      cells.push({
        scenarioId: `bin${i++}`,
        reps: 1,
        candidate: { composite: c },
        baseline: { composite: b },
      })
    }
    for (let k = 0; k < wins; k++) put(0, 1)
    for (let k = 0; k < losses; k++) put(1, 0)
    for (let k = 0; k < ties; k++) put(1, 1)
    return cells
  }
  const objective: PromotionObjective[] = [
    { name: 'pass', source: { kind: 'composite' }, direction: 'maximize' },
  ]

  it('decides grouped binary cells on unit means and singleton cells on paired risk', () => {
    const outcomes = cells(
      (i) => ({ composite: i % 2 === 0 ? 10 : 0 }),
      (i) => ({ composite: i % 4 === 0 ? 10 : 0 }),
      40,
    )
    const declared = [{ ...objective[0]!, binaryScale: 10 }]
    const evidence = (group: (i: number) => number) =>
      buildEvidenceVector(ctxFrom(outcomes), declared, {
        independentUnitByScenarioId: new Map(
          outcomes.map((cell, i) => [cell.scenarioId, String(group(i))]),
        ),
      }).axes[0]!
    expect(evidence((i) => Math.floor(i / 2))).toMatchObject({
      n: 20,
      decisionStatistic: 'mean_bootstrap',
      floorTolerance: 0.5,
      mcnemar: null,
    })
    expect(evidence((i) => i)).toMatchObject({ n: 40, decisionStatistic: 'paired_risk_difference' })

    // Identical 0/scale values within each unit do not switch the estimator back.
    for (const [i, cell] of outcomes.entries()) {
      cell.candidate.composite = Math.floor(i / 2) % 2 === 0 ? 10 : 0
      cell.baseline.composite = 0
    }
    expect(evidence((i) => Math.floor(i / 2)).decisionStatistic).toBe('mean_bootstrap')
    outcomes[0]!.candidate.composite = 3
    expect(() => evidence((i) => Math.floor(i / 2))).toThrow(/s0:0.*0 or binaryScale/)
  })

  it('sees a real +13.2pp gain the median CI reports as flat', () => {
    const ev = buildEvidenceVector(ctxFrom(binaryCtx(15, 5, 56)), objective)
    const axis = ev.axes[0]!
    expect(axis.n).toBe(76)
    expect(axis.bootstrapStatistic).toBe('mean')
    // The literal median of the paired delta vector is 0 — that is why a
    // median-CI axis was blind here.
    expect(axis.bootstrap.median).toBe(0)
    expect(axis.bootstrap.mean).toBeCloseTo(10 / 76, 6)
    expect(axis.bootstrap.low).toBeGreaterThan(0)
    expect(axis.verdict).toBe('improved')
  })

  it('sees a real -13.2pp regression the median CI reports as flat', () => {
    const ev = buildEvidenceVector(ctxFrom(binaryCtx(5, 15, 56)), objective)
    const axis = ev.axes[0]!
    expect(axis.bootstrap.median).toBe(0)
    expect(axis.bootstrap.low).toBeLessThan(-axis.floorTolerance)
    expect(axis.verdict).toBe('regressed')
  })

  it('never calls binary noise an improvement', () => {
    const noise = ctxFrom(binaryCtx(8, 8, 60)) // 8 wins, 8 losses ⇒ zero net shift
    const axis = buildEvidenceVector(noise, objective).axes[0]!
    expect(axis.bootstrap.mean).toBeCloseTo(0, 12)
    expect(axis.verdict).not.toBe('improved')
    // With the default 0.05 floor the axis reads `regressed`, not `flat`: at
    // n=76 with 16 discordant pairs the CI is ±0.10, so the evidence cannot
    // rule out a >5pp regression, and the floor rule is deliberately
    // conservative ("block if the credible worst case exceeds tolerance").
    // Widen the floor past the CI half-width and it reads flat.
    const wide = buildEvidenceVector(noise, [{ ...objective[0]!, floorTolerance: 0.15 }])
    expect(wide.axes[0]!.verdict).toBe('flat')
  })

  it('sees a 0-100 axis, not only a {0,1} one', () => {
    // Same shape, one encoding over: a pass/fail axis emitted on 0-100 (which
    // `detectScale` exists to support) read `flat` under a {0,1}-only detector,
    // hiding a +13.16-POINT gain and, mirrored, a regression of the same size.
    const hundred = (spec: CellSpec[]): CellSpec[] =>
      spec.map((c) => ({
        ...c,
        candidate: { composite: c.candidate.composite * 100 },
        baseline: { composite: c.baseline.composite * 100 },
      }))
    const gain = buildEvidenceVector(ctxFrom(hundred(binaryCtx(15, 5, 56))), objective).axes[0]!
    expect(gain.verdict).toBe('improved')
    expect(gain.bootstrapStatistic).toBe('mean')
    expect(gain.floorTolerance).toBe(5)
    expect(gain.bootstrap.median).toBe(0)
    expect(gain.bootstrap.mean).toBeCloseTo((10 / 76) * 100, 6)

    const drop = buildEvidenceVector(ctxFrom(hundred(binaryCtx(5, 15, 56))), objective).axes[0]!
    expect(drop.verdict).toBe('regressed')
  })

  it('sees an axis that one partial-credit cell made non-binary', () => {
    const contaminated: CellSpec[] = [
      ...binaryCtx(5, 15, 56),
      {
        scenarioId: 'partial',
        reps: 1,
        candidate: { composite: 0.5 },
        baseline: { composite: 0.5 },
      },
    ]
    const axis = buildEvidenceVector(ctxFrom(contaminated), objective).axes[0]!
    expect(axis.verdict).toBe('regressed')
    expect(axis.n).toBe(77)
    expect(axis.bootstrapStatistic).toBe('mean')
  })

  it('decides continuous axes on the mean, and still offers the median', () => {
    const continuous = ctxFrom(
      cells(
        (i) => ({
          composite: 0.78 + (i % 3) * 0.02,
          dimensions: { speed: 0.49 + (i % 3) * 0.01 },
        }),
        () => ({ composite: 0.5, dimensions: { speed: 0.5 } }),
      ),
    )
    const objectives = [
      QUALITY,
      {
        name: 'speed',
        source: { kind: 'dimension' as const, dimension: 'speed' },
        direction: 'maximize' as const,
      },
    ]
    const ev = buildEvidenceVector(continuous, objectives)
    for (const axis of ev.axes) expect(axis.bootstrapStatistic).toBe('mean')
    expect(ev.axes.map((a) => a.verdict)).toEqual(['improved', 'flat'])
    // The pre-0.134 median path is still exactly reachable, same verdicts here.
    const med = buildEvidenceVector(continuous, objectives, { statistic: 'median' })
    for (const axis of med.axes) expect(axis.bootstrapStatistic).toBe('median')
    expect(med.axes.map((a) => a.verdict)).toEqual(['improved', 'flat'])
  })
})
