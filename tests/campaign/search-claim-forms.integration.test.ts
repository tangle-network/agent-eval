/**
 * The claim's forms, proven through the public entry modules.
 *
 * Whole searches run through `runSearch`, the production entry: the kernel
 * plans the claim, runs the test cells and closes, and refuses a claim its own
 * ledger does not reproduce. The seeded simulations of the claim's error rates
 * and power are in `search-claim-forms-simulation.integration.test.ts`.
 */

import { describe, expect, it } from 'vitest'
import {
  type SearchCellWork,
  planSearchClaim,
  resolveSearchClaimForm,
  searchClaimFamily,
} from '../../src/campaign'
import { gradeWithPlants, type JudgePlantRecord, type Plant } from '../../src/meta-eval'
import { bonferroniConfidence } from '../../src/statistics'
import {
  ALPHA,
  type CellReading,
  openRecorder,
  openWorld,
  plantsFor,
  runClaim,
  search,
  seedOf,
  simulationError,
  steady,
  tasks,
  uniformOf,
} from './search-claim-forms-world'

describe('the finalist count is a named setting', () => {
  const levels = { baseline: 0.3, a: 0.9, b: 0.8, c: 0.7, d: 0.6 }

  it('tests 3 finalists when the header names no limit', async () => {
    const result = await search({
      searchId: 'finalists-default',
      children: ['a', 'b', 'c', 'd'],
      test: 24,
      cell: steady(levels),
    })
    expect(result.claim.finalists).toHaveLength(3)
    expect(result.claim.family).toBe(3)
    expect(result.claim.deciding).toEqual({ finalists: 3, pairwise: false, set: false })
    expect(result.claimVerification).toEqual({ status: 'verified' })
  })

  it('tests as many as the header allows, and no more', async () => {
    const result = await search({
      searchId: 'finalists-one',
      children: ['a', 'b', 'c', 'd'],
      test: 24,
      claimForm: { maxFinalists: 1 },
      cell: steady(levels),
    })
    expect(result.claim.finalists.map((finalist) => finalist.nodeId)).toEqual([result.nodeOf('a')])
    expect(result.claim.decision).toBe('ship')
    expect(result.claimCells).toBe(2 * 24)

    const four = await search({
      searchId: 'finalists-four',
      children: ['a', 'b', 'c', 'd'],
      test: 24,
      claimForm: { maxFinalists: 4 },
      cell: steady(levels),
    })
    expect(four.claim.finalists).toHaveLength(4)
    expect(four.claim.finalists[0]?.test?.confidence).toBeCloseTo(1 - ALPHA / 4, 12)
    expect(four.claimVerification).toEqual({ status: 'verified' })
  })
})

describe('contrasts beyond finalist against root', () => {
  it('decides every pair of finalists and the top-k set in one corrected family', async () => {
    const result = await search({
      searchId: 'contrasts',
      children: ['better', 'good', 'same'],
      test: 30,
      claimForm: { contrasts: { pairwise: true, topK: 2 } },
      cell: steady({ baseline: 0.3, better: 0.9, good: 0.7, same: 0.7 }),
    })
    const { claim } = result
    // 3 finalists against the root, 3 pairs in both directions, and one set.
    expect(claim.family).toBe(10)
    expect(claim.deciding).toEqual({ finalists: 3, pairwise: true, set: true })
    expect(searchClaimFamily({ pairwise: true, topK: 2 }, 3)).toBe(10)
    const perTest = bonferroniConfidence(1 - ALPHA, 10)
    const every = [
      ...claim.finalists.map((finalist) => finalist.test),
      ...(claim.contrasts ?? []).map((contrast) => contrast.test),
    ]
    expect(every).toHaveLength(7)
    for (const test of every) {
      expect(test?.confidence).toBeCloseTo(perTest, 12)
      expect(test?.form).toBe('decision')
      expect(test?.method).toBe('student-t')
    }

    const better = result.nodeOf('better')
    const pairs = (claim.contrasts ?? []).flatMap((contrast) =>
      contrast.kind === 'pairwise' ? [contrast] : [],
    )
    expect(pairs).toHaveLength(3)
    for (const pair of pairs) {
      const involvesBetter = pair.nodeId === better || pair.against === better
      expect(pair.better).toBe(involvesBetter ? better : null)
    }
    const set = (claim.contrasts ?? []).find((contrast) => contrast.kind === 'set')
    expect(set).toMatchObject({ kind: 'set', promote: true })
    expect(set?.kind === 'set' ? set.nodes : []).toEqual(
      claim.finalists.slice(0, 2).map((finalist) => finalist.nodeId),
    )
    expect(claim.contrastPower?.pairwise).toMatchObject({ adequate: true, family: 10 })
    expect(claim.contrastPower?.set).toMatchObject({ adequate: true, family: 10 })
    expect(claim.decision).toBe('ship')
    expect(claim.selected).toBe(better)
    expect(result.claimVerification).toEqual({ status: 'verified' })
  })

  describe('a registered pair that cannot reach power while each finalist against the root can', () => {
    // Both children gain 0.6 on the root. Their own difference swings by 0.6
    // from unit to unit, twice the swing of either against the root, so the
    // pair cannot resolve a 0.2 difference on 40 units while each finalist
    // against the root can.
    const cell = (work: SearchCellWork<string>): CellReading => {
      const index = Number(work.taskId.slice(1))
      const swing = index % 2 === 0 ? 0.3 : -0.3
      const base = 0.2 + 0.02 * (index % 5)
      const gain = work.artifact === 'a' ? 0.6 + swing : work.artifact === 'b' ? 0.6 - swing : 0
      return { score: base + gain }
    }

    it('keeps both finalists, decides each against the root, and reports the pair as an estimate', async () => {
      const result = await search({
        searchId: 'pair-underpowered',
        children: ['a', 'b'],
        test: 40,
        claimForm: { contrasts: { pairwise: true } },
        cell,
      })
      const { claim } = result
      expect(claim.finalists).toHaveLength(2)
      expect(claim.deciding).toEqual({ finalists: 2, pairwise: false, set: false })
      expect(claim.family).toBe(2)
      expect(claim.power).toMatchObject({ adequate: true, family: 2 })
      // Its power is reported in the family it would have joined.
      expect(claim.contrastPower?.pairwise).toMatchObject({ adequate: false, family: 4 })
      const pairs = (claim.contrasts ?? []).filter((contrast) => contrast.kind === 'pairwise')
      expect(pairs).toHaveLength(1)
      expect(pairs[0]).toMatchObject({ better: null, test: { form: 'estimate', pairs: 40 } })
      expect(claim.finalists.map((finalist) => finalist.test?.form)).toEqual([
        'decision',
        'decision',
      ])
      expect(claim.decision).toBe('ship')
      expect(result.claimCells).toBe(3 * 40)
      expect(result.claimVerification).toEqual({ status: 'verified' })
    })

    it('closes test-cannot-resolve under refuse and names the pair', async () => {
      const result = await search({
        searchId: 'pair-underpowered-refuse',
        children: ['a', 'b'],
        test: 40,
        claimForm: { contrasts: { pairwise: true }, onUnresolvable: 'refuse' },
        cell,
      })
      expect(result.claim.decision).toBe('test-cannot-resolve')
      expect(result.claim.reason).toMatch(
        /the pairwise contrasts: power [\d.]+ in a family of 4, below 0.8/,
      )
      expect(result.claim.contrastPower?.pairwise).toMatchObject({ adequate: false })
      expect(result.claimCells).toBe(0)
      expect(result.claimVerification).toEqual({ status: 'verified' })
    })
  })
})

describe('a contrast that cannot reach its planned power', () => {
  // The child gains 0.05 on average, a quarter of the minimum effect, and 8
  // test units are too few for the paired test to decide anything.
  const cell = (work: SearchCellWork<string>): CellReading => {
    const index = Number(work.taskId.slice(1))
    const base = 0.4 + 0.02 * (index % 5)
    return { score: work.artifact === 'slight' ? base + 0.05 + (index % 2 ? 0.1 : -0.1) : base }
  }

  it('reports the paired effect with its Student-t interval as an estimate, by default', async () => {
    const result = await search({
      searchId: 'estimate',
      children: ['slight'],
      selection: 8,
      test: 8,
      cell,
    })
    const { claim } = result
    expect(claim.decision).toBe('hold')
    expect(claim.form).toBe('estimate')
    expect(claim.deciding).toEqual({ finalists: 0, pairwise: false, set: false })
    expect(claim.family).toBe(1)
    expect(claim.power).toMatchObject({ adequate: false })
    expect(result.claimCells).toBe(2 * 8)
    const [finalist] = claim.finalists
    expect(finalist?.promote).toBe(false)
    expect(finalist?.test).toMatchObject({ form: 'estimate', pairs: 8, method: 'student-t' })
    expect(finalist?.test?.delta).toBeCloseTo(0.05, 6)
    expect(finalist?.test?.interval[0]).toBeLessThan(0.05)
    expect(finalist?.test?.interval[1]).toBeGreaterThan(0.05)
    expect(claim.reason).toMatch(/reports estimates and decides nothing/)
    expect(claim.selected).toBe(result.state.rootNodeId)
    expect(result.claimVerification).toEqual({ status: 'verified' })
  })

  it('closes test-cannot-resolve and spends nothing under refuse', async () => {
    const result = await search({
      searchId: 'refuse',
      children: ['slight'],
      selection: 8,
      test: 8,
      claimForm: { onUnresolvable: 'refuse' },
      cell,
    })
    expect(result.claim.decision).toBe('test-cannot-resolve')
    expect(result.claim.form).toBeUndefined()
    expect(result.claimCells).toBe(0)
    expect(result.claim.finalists[0]?.test).toBeNull()
    expect(result.claimVerification).toEqual({ status: 'verified' })
  })

  it('refuses by default when the search reserved sealed final evidence', () => {
    const reserved = {
      requestId: 'final-evidence',
      reservationHash: `sha256:${'b'.repeat(64)}`,
    }
    expect(resolveSearchClaimForm({ objective: {} }).onUnresolvable).toBe('estimate')
    expect(resolveSearchClaimForm({ objective: {}, finalEvidence: reserved }).onUnresolvable).toBe(
      'refuse',
    )
    expect(
      resolveSearchClaimForm({
        objective: { claimForm: { onUnresolvable: 'estimate' } },
        finalEvidence: reserved,
      }).onUnresolvable,
    ).toBe('estimate')
  })
})

describe('outcome forms beyond one pass or fail per unit', () => {
  it('reads repeated runs as one unit and resamples whole units', async () => {
    const solved = (work: SearchCellWork<string>): CellReading => {
      const rate = work.artifact === 'better' ? 0.9 : 0.3
      return { score: uniformOf(`${work.artifact}:${work.taskId}:${work.rep}`) < rate ? 1 : 0 }
    }
    const result = await search({
      searchId: 'repeated',
      children: ['better'],
      test: 60,
      reps: 3,
      claimForm: { outcome: { kind: 'repeated', minReps: 3 } },
      cell: solved,
    })
    const { claim } = result
    expect(claim.outcome).toEqual({ kind: 'repeated', minReps: 3 })
    expect(claim.estimator).toEqual({ kind: 'continuous' })
    expect(result.claimCells).toBe(2 * 60 * 3)
    // 60 units decide, not 180 runs.
    expect(claim.finalists[0]?.test).toMatchObject({ pairs: 60, method: 'student-t' })
    expect(claim.power).toMatchObject({ units: 60, adequate: true })
    expect(claim.decision).toBe('ship')
    expect(result.claimVerification).toEqual({ status: 'verified' })
  })

  it('decides nothing on a unit whose runs were not all scored, though enough of them were', async () => {
    // Three runs a unit and two registered: the finalist's last run of x5
    // ends in an error no retry fixes, so x5 has the two runs the outcome
    // reads but not every run the allocation gave it.
    const result = await search({
      searchId: 'repeated-unscored',
      children: ['better'],
      test: 30,
      reps: 3,
      claimForm: { outcome: { kind: 'repeated', minReps: 2 } },
      cell: (work) =>
        work.artifact === 'better' && work.taskId === 'x5' && work.rep === 2
          ? { score: 0, error: 'the sandbox was lost' }
          : steady({ baseline: 0.3, better: 0.9 })(work),
    })
    const [finalist] = result.claim.finalists
    expect(finalist?.test).toMatchObject({ pairs: 30, form: 'decision' })
    expect(finalist?.promote).toBe(false)
    expect(result.claim.decision).toBe('hold')
    expect(result.claimVerification).toEqual({ status: 'verified' })
    const reason = result.state.node(result.nodeOf('better'))?.decisions.at(-1)?.reason
    expect(reason).toMatch(/a decision needs every run of a deciding unit scored/)
  })

  it('refuses to start when the allocation gives a unit fewer runs than the claim reads', async () => {
    await expect(
      search({
        searchId: 'repeated-short',
        children: ['better'],
        test: 24,
        reps: 2,
        claimForm: { outcome: { kind: 'repeated', minReps: 3 } },
        cell: steady({ baseline: 0.3, better: 0.9 }),
      }),
    ).rejects.toThrow(/reads 3 runs of every test unit and the allocation gives a unit 2/)
  })

  it('compares the cost to the first correct answer, censored at the cell cap', async () => {
    // The cheap node is right on 9 units in 10 at 20 tokens. The baseline is
    // right on half at 60 and otherwise burns the 100-token cap without an answer.
    const cell = (work: SearchCellWork<string>): CellReading => {
      const draw = uniformOf(`${work.artifact}:${work.taskId}`)
      if (work.artifact === 'cheap') {
        return draw < 0.9 ? { score: 1, tokens: 20 } : { score: 0, tokens: 140 }
      }
      return draw < 0.5 ? { score: 1, tokens: 60 } : { score: 0, tokens: 140 }
    }
    const result = await search({
      searchId: 'cost',
      children: ['cheap'],
      test: 40,
      claimForm: {
        outcome: {
          kind: 'cost-to-first-correct',
          correctAt: 1,
          meter: 'tokens',
          capPerCell: 100,
          minimumEffect: 0.3,
        },
      },
      cell,
    })
    const { claim } = result
    const cheap = result.nodeOf('cheap')
    expect(claim.estimator).toEqual({ kind: 'binary', scale: 1 })
    expect(claim.finalists[0]?.test).toMatchObject({ method: 'score-interval', pairs: 40 })
    // The net share of units the cheap node answered correctly for less.
    expect(claim.finalists[0]?.test?.delta).toBeGreaterThan(0.5)
    expect(claim.decision).toBe('ship')
    expect(claim.selected).toBe(cheap)
    const censoring = new Map(claim.censoring?.map((entry) => [entry.nodeId, entry]))
    expect(censoring.get(cheap)).toMatchObject({ units: 40 })
    const rootCensored = censoring.get(result.state.rootNodeId as string)?.censored ?? 0
    expect(rootCensored / 40).toBeGreaterThan(0.3)
    expect(rootCensored / 40).toBeLessThan(0.7)
    expect(result.claimVerification).toEqual({ status: 'verified' })
  })

  it('tests and ships a node exactly as accurate as the root but cheaper', async () => {
    // Both are right on the same units; the child spends 20 tokens to the
    // root's 50 there. Their scores are identical everywhere.
    const cell = (work: SearchCellWork<string>): CellReading => {
      const correct = uniformOf(`unit:${work.taskId}`) < 0.6
      if (!correct) return { score: 0, tokens: 140 }
      return { score: 1, tokens: work.artifact === 'lean' ? 20 : 50 }
    }
    const result = await search({
      searchId: 'cost-equal-score',
      children: ['lean'],
      test: 40,
      claimForm: {
        outcome: {
          kind: 'cost-to-first-correct',
          correctAt: 1,
          meter: 'tokens',
          capPerCell: 100,
          minimumEffect: 0.3,
        },
      },
      cell,
    })
    const lean = result.nodeOf('lean')
    expect(result.claim.finalists.map((finalist) => finalist.nodeId)).toEqual([lean])
    expect(result.claim.decision).toBe('ship')
    expect(result.claim.selected).toBe(lean)
    expect(result.claimVerification).toEqual({ status: 'verified' })
  })

  it('credits a better solver whose answers cost more than the root spends failing', async () => {
    // The child answers 9 units in 10 at 500 tokens. The root answers 3 in 10
    // at 700 and gives up after 50 tokens otherwise. A unit the root fails is
    // censored at the cap both share, so the child's dearer answer still wins it.
    const cell = (work: SearchCellWork<string>): CellReading => {
      const draw = uniformOf(`${work.artifact}:${work.taskId}`)
      if (work.artifact === 'solver') {
        return draw < 0.9 ? { score: 1, tokens: 500 } : { score: 0, tokens: 600 }
      }
      return draw < 0.3 ? { score: 1, tokens: 700 } : { score: 0, tokens: 50 }
    }
    const result = await search({
      searchId: 'cost-dear-solver',
      children: ['solver'],
      test: 40,
      claimForm: {
        outcome: {
          kind: 'cost-to-first-correct',
          correctAt: 1,
          meter: 'tokens',
          capPerCell: 1000,
          minimumEffect: 0.3,
        },
      },
      cell,
    })
    const solver = result.nodeOf('solver')
    expect(result.claim.finalists[0]?.test?.delta).toBeGreaterThan(0.6)
    expect(result.claim.decision).toBe('ship')
    expect(result.claim.selected).toBe(solver)
    expect(result.claimVerification).toEqual({ status: 'verified' })
  })
})

describe('results by grading method', () => {
  it('decides on the primary methods, reports the others as estimates, and needs no score on the others', async () => {
    // The gain is real where the key is exact and absent where a model grades.
    // The root's cell on one model-graded unit ends in an error no retry fixes.
    const byUnit = Object.fromEntries(
      tasks('x', 40).map((task, index) => [task.unitId, index % 2 === 0 ? 'exact' : 'model']),
    )
    const cell = (work: SearchCellWork<string>): CellReading => {
      if (work.artifact === 'baseline' && work.taskId === 'x1') {
        return { score: 0, error: 'the grader timed out' }
      }
      const noise = 0.1 * (uniformOf(`${work.artifact}:${work.taskId}`) - 0.5)
      const exact = work.split !== 'test' || byUnit[work.unitId] === 'exact'
      return { score: 0.4 + noise + (work.artifact === 'better' && exact ? 0.4 : 0) }
    }
    const result = await search({
      searchId: 'grading',
      children: ['better'],
      test: 40,
      claimForm: { grading: { byUnit, primary: ['exact'] } },
      cell,
    })
    const { claim } = result
    expect(claim.power).toMatchObject({ units: 20 })
    expect(claim.finalists[0]?.test).toMatchObject({ pairs: 20, form: 'decision' })
    expect(claim.decision).toBe('ship')
    expect(claim.reason).toMatch(/20 primary test units/)
    // Every test unit still ran: the model-graded half is reported, not decided on.
    expect(result.claimCells).toBe(2 * 40)
    const strata = new Map(claim.grading?.map((stratum) => [stratum.method, stratum]))
    expect([...strata.keys()]).toEqual(['exact', 'model'])
    expect(strata.get('exact')).toMatchObject({ units: 20, primary: true })
    expect(strata.get('model')).toMatchObject({ units: 20, primary: false })
    const exact = strata.get('exact')?.finalists[0]?.test
    const model = strata.get('model')?.finalists[0]?.test
    expect(exact).toMatchObject({ form: 'estimate', pairs: 20 })
    expect(exact?.delta).toBeGreaterThan(0.3)
    expect(model).toMatchObject({ form: 'estimate', pairs: 19 })
    expect(Math.abs(model?.delta ?? 1)).toBeLessThan(0.1)
    expect(result.claimVerification).toEqual({ status: 'verified' })
  })

  it('refuses a header that leaves a test unit without a method', async () => {
    await expect(
      openRecorder({
        searchId: 'grading-gap',
        selection: 4,
        test: 4,
        claimForm: { grading: { byUnit: { x0: 'exact', x1: 'exact', x2: 'model' } } },
      }),
    ).rejects.toThrow(/names no grading method for test units x3/)
  })
})

describe('judge error on the ledger', () => {
  /**
   * A judge that grades the real output truthfully and accepts a fixed
   * `falseAccept` share of the known-wrong plants: its verdict on a plant
   * depends on the plant alone, as a pinned judge's does, so grading the same
   * plant again tells nothing new. It is handed an id and nothing else.
   */
  const judged =
    (falseAccept: number, plants: (taskId: string) => Plant[] = plantsFor) =>
    async (work: SearchCellWork<string>): Promise<CellReading> => {
      const truth = steady({ baseline: 0.3, better: 0.9 })(work).score
      const graded = await gradeWithPlants({
        realItemId: work.runId,
        plants: plants(work.taskId),
        seed: seedOf(work.runId),
        grade: (itemId) => {
          if (itemId === work.runId) return truth
          if (itemId.startsWith('plant-equivalent')) return 1
          return uniformOf(itemId) < falseAccept ? 1 : 0
        },
      })
      return { score: graded.score as number, judgePlants: graded.record }
    }
  const bound = { judgeError: { maxFalseAcceptanceRate: 0.05 } }

  it('measures a judge with a planted 20 percent false-accept rate per node and blocks the ship', async () => {
    const result = await search({
      searchId: 'judge-loose',
      children: ['better'],
      test: 40,
      claimForm: bound,
      cell: judged(0.2),
    })
    const { claim } = result
    expect(claim.judgeError?.map((entry) => entry.nodeId)).toEqual([
      result.state.rootNodeId,
      result.nodeOf('better'),
    ])
    for (const entry of claim.judgeError ?? []) {
      // 40 test cells, each with its task's 5 known-wrong plants.
      expect(entry.cells).toBe(40)
      expect(entry.plantSets).toHaveLength(40)
      const accepted = entry.falseAcceptance
      expect(accepted).toMatchObject({ gradings: 200, plants: 200, undecided: 0, limit: 0.05 })
      expect(Math.abs((accepted.rate as number) - 0.2)).toBeLessThan(simulationError(0.2, 200))
      expect(accepted.verdict).toBe('fail')
      expect(accepted.interval?.[0]).toBeGreaterThan(0.05)
      expect(entry.falseRejection).toMatchObject({ plants: 80, errors: 0, limit: null })
    }
    // The finalist beat the root on the test split; the judge is why it does not ship.
    expect(claim.finalists[0]?.promote).toBe(true)
    expect(claim.decision).toBe('hold')
    expect(claim.selected).toBe(result.state.rootNodeId)
    expect(claim.reason).toMatch(
      /cannot ship: the judge of .* accepted \d+ of 200 distinct known-wrong plants and its lower bound/,
    )
    expect(result.claimVerification).toEqual({ status: 'verified' })
  })

  it('ships under the same bound when the judge rejects every wrong plant', async () => {
    const result = await search({
      searchId: 'judge-sound',
      children: ['better'],
      test: 40,
      claimForm: bound,
      cell: judged(0),
    })
    expect(result.claim.judgeError?.[0]?.falseAcceptance).toMatchObject({
      plants: 200,
      errors: 0,
      rate: 0,
      verdict: 'pass',
    })
    expect(result.claim.decision).toBe('ship')
    expect(result.claimVerification).toEqual({ status: 'verified' })
  })

  it('counts a plant graded in every cell once, so repeats cannot pass the bound', async () => {
    const shared = plantsFor('shared')
    const result = await search({
      searchId: 'judge-repeated-plants',
      children: ['better'],
      test: 40,
      claimForm: bound,
      cell: judged(0, () => shared),
    })
    const accepted = result.claim.judgeError?.[0]?.falseAcceptance
    // 200 gradings of 5 plants: the upper bound on 5 is far above 0.05.
    expect(accepted).toMatchObject({ gradings: 200, plants: 5, errors: 0, verdict: 'inconclusive' })
    expect(result.claim.decision).toBe('hold')
    expect(result.claim.reason).toMatch(/0 of 5 distinct known-wrong plants and its upper bound/)
  })

  it('holds a claim whose judge was never measured, rather than reading no plants as no error', async () => {
    const result = await search({
      searchId: 'judge-unmeasured',
      children: ['better'],
      test: 40,
      claimForm: bound,
      cell: steady({ baseline: 0.3, better: 0.9 }),
    })
    expect(result.claim.judgeError?.[0]?.falseAcceptance).toMatchObject({
      plants: 0,
      errors: 0,
      rate: null,
      interval: null,
      verdict: 'inconclusive',
    })
    expect(result.claim.decision).toBe('hold')
    expect(result.claim.reason).toMatch(/graded no known-wrong plant on the test split/)
  })

  it('refuses a ledger that closes with a ship over the registered bound', async () => {
    const world = await openWorld({
      searchId: 'judge-forged',
      arms: 1,
      selectionUnits: 8,
      testUnits: 24,
      claimForm: { judgeError: { maxFalseAcceptanceRate: 0.05 } },
      selection: (arm, unit) => ({
        score: arm === 0 ? 0.3 + 0.01 * (unit % 3) : 0.9 + 0.01 * (unit % 4),
      }),
    })
    const plan = planSearchClaim(await world.recorder.state(), {
      stopReason: 'converged',
      reps: 1,
      affordable: () => true,
    })
    // One wrong plant in five accepted on every test unit, by both nodes' judge.
    const records: JudgePlantRecord[] = []
    for (let unit = 0; unit < 24; unit++) {
      const graded = await gradeWithPlants({
        realItemId: `real-x${unit}`,
        plants: plantsFor(`x${unit}`),
        seed: unit,
        grade: (itemId) => (itemId.startsWith('plant-wrong') ? (itemId.endsWith('-0') ? 1 : 0) : 1),
      })
      records.push(graded.record)
    }
    const { claim } = await runClaim(world, plan, (arm, unit) => ({
      score: arm === 0 ? 0.3 + 0.01 * (unit % 3) : 0.9 + 0.01 * (unit % 4),
      judgePlants: records[unit],
    }))
    const finalist = world.nodes[0] as string
    expect(claim.decision).toBe('hold')
    expect(claim.finalists[0]?.promote).toBe(true)
    await world.recorder.decideNode({
      nodeId: finalist,
      decision: { status: 'selected' },
      rule: 'forged',
      reason: 'forged ship',
    })
    await world.recorder.decideNode({
      nodeId: world.root,
      decision: { status: 'rejected' },
      rule: 'forged',
      reason: 'forged ship',
    })
    await expect(
      world.recorder.close({
        reason: 'converged',
        claim: { ...claim, decision: 'ship', selected: finalist, reason: 'forged ship' },
      }),
    ).rejects.toThrow(
      /judge within the registered bound: the judge of .* accepted 24 of 120 distinct known-wrong plants/,
    )
  })
})
