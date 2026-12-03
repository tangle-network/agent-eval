import { describe, expect, it } from 'vitest'
import {
  incumbent,
  isNoiseFloorSearch,
  measureNoiseFloor,
  NOISE_FLOOR_EXPANSION,
  type NoiseFloorArm,
  noiseFloor,
  noiseFloorDifference,
  noiseFloorExpansion,
  noiseFloorOpening,
  runNoiseFloor,
  runSearch,
  SEARCH_CLAIM_RULE,
  type SearchScoredCell,
  searchClaimDecision,
  uniform,
} from '../../src/campaign'
import { mulberry32 } from '../../src/statistics'
import {
  asPrinted,
  batchProposer,
  normal,
  opening,
  openRecorder,
  scoringExecutor,
  seeded,
  showSearch,
  stringCodec,
  tasks,
} from './search-simulation-support'

const NOISE_SD = 0.1

/**
 * `copies` runs of one design over `units` units. `score` gives one run's
 * score on a unit from the unit's own draw, so every run shares what the unit
 * brings and differs only by what each run adds.
 */
function runs(
  seed: number,
  input: { copies: number; units: number },
  score: (rng: () => number, unitDraw: number, copy: number) => number,
): NoiseFloorArm[] {
  const rng = mulberry32(seed)
  const cells: SearchScoredCell[][] = Array.from({ length: input.copies }, () => [])
  for (let index = 0; index < input.units; index++) {
    const unitId = `u${String(index).padStart(6, '0')}`
    const unitDraw = rng()
    cells.forEach((run, copy) => {
      run.push({
        cellId: `${copy}:${unitId}`,
        unitId,
        attempt: 1,
        score: score(rng, unitDraw, copy),
      })
    })
  }
  return cells.map((run, copy) => ({ nodeId: `copy-${copy}`, cells: run }))
}

/** A continuous metric: the unit's difficulty, each run's own noise, and
 * `offset(copy)` added to every unit of a run. */
const continuousRuns = (
  seed: number,
  input: { copies: number; units: number },
  offset: (copy: number) => number = () => 0,
) =>
  runs(seed, input, (rng, difficulty, copy) => difficulty + NOISE_SD * normal(rng) + offset(copy))

const standardError = (rate: number, n: number) => Math.sqrt((rate * (1 - rate)) / n)

describe('the A/A noise floor', () => {
  it('has a false-win rate that matches the rule level within simulation error', () => {
    const comparisons = 1500
    const comparisonUnits = 80
    const floor = measureNoiseFloor(
      {
        split: 'selection',
        direction: 'maximize',
        copies: continuousRuns(20261202, { copies: 2, units: comparisons * comparisonUnits }),
      },
      { comparisonUnits, signFlips: 1000, intervalResamples: 400 },
    )

    expect(floor.copies).toBe(2)
    expect(floor.units).toBe(comparisons * comparisonUnits)
    expect(floor.incompleteUnits).toBe(0)
    expect(floor.cellsPerUnit).toBe(1)
    expect(floor.identicalCopies).toBe(false)
    expect(floor.falseWin.estimator).toEqual({ kind: 'continuous' })
    expect(floor.falseWin.estimatorSource).toBe('inferred')
    expect(floor.falseWin.comparisons).toBe(comparisons)
    expect(floor.falseWin.undecided).toBe(0)

    // The decision is a two-sided 95 % interval: a copy wins at 2.5 %, and
    // either copy wins at 5 %. Three standard errors of each nominal rate
    // over the simulated comparisons is the simulation's own error.
    const { win, eitherDirection, resampled } = floor.falseWin
    expect(win.nominal).toBeCloseTo(0.025, 12)
    expect(eitherDirection.nominal).toBeCloseTo(0.05, 12)
    expect(win.decided).toBe(comparisons)
    expect(Math.abs(win.rate! - 0.025)).toBeLessThanOrEqual(3 * standardError(0.025, comparisons))
    expect(Math.abs(eitherDirection.rate! - 0.05)).toBeLessThanOrEqual(
      3 * standardError(0.05, comparisons),
    )
    // The rule fires at all: a rate of zero would also sit inside a loose band.
    expect(win.count).toBeGreaterThan(0)
    expect(eitherDirection.count).toBeGreaterThanOrEqual(win.count)
    expect(win.interval![0]).toBeLessThanOrEqual(win.rate!)
    expect(win.interval![1]).toBeGreaterThanOrEqual(win.rate!)
    // This many decided comparisons can tell the nominal rate from twice it.
    expect(win.decidedToResolve).toBeLessThan(comparisons)
    expect(win.excess).not.toBe('above')
    expect(win.shortfall).not.toBe('below')

    // Swapping units between the copies at random is exact for copies of one
    // design: the decision's own error on this noise, from the same blocks.
    expect(resampled!.draws).toBe(1000)
    expect(Math.abs(resampled!.rate! - 0.025)).toBeLessThanOrEqual(
      3 * standardError(0.025, resampled!.decided),
    )

    // Two runs each add noise of variance 0.01, so their difference has 0.02.
    const { variance, interval, betweenRuns, meanDifference } = floor.pairedDifference
    expect(Math.abs(variance! - 2 * NOISE_SD ** 2)).toBeLessThan(0.001)
    expect(interval![0]).toBeLessThan(variance!)
    expect(interval![1]).toBeGreaterThan(variance!)
    expect(interval![1] - interval![0]).toBeLessThan(0.002)
    // Two copies cannot separate a run offset from per-unit noise.
    expect(betweenRuns).toBeNull()
    expect(meanDifference!.interval![0]).toBeLessThan(0)
    expect(meanDifference!.interval![1]).toBeGreaterThan(0)

    // What a plan reads: within-run noise alone; no estimate without a
    // between-run part, which needs 3 copies.
    const believable = noiseFloorDifference(floor, comparisonUnits)
    expect(believable.withinRun!).toBeCloseTo(1.96 * Math.sqrt(0.02 / comparisonUnits), 3)
    expect(believable.estimate).toBeNull()
    expect(believable.upper).toBeNull()
  })

  it('does not let a run-level offset average away as units grow', () => {
    // Six copies; every second one scores 0.08 higher on every unit, as a lane
    // or an order that favours one run would.
    const planted = 0.08
    const units = 2000
    const floor = measureNoiseFloor(
      {
        split: 'selection',
        direction: 'maximize',
        copies: continuousRuns(41, { copies: 6, units }, (copy) => (copy % 2 === 1 ? planted : 0)),
      },
      { comparisonUnits: 100, signFlips: 0, intervalResamples: 400 },
    )
    const { betweenRuns, betweenRunsInterval, meanDifference, variance } = floor.pairedDifference
    // The per-unit noise is unchanged by the offset: each copy's mean is removed.
    expect(Math.abs(variance! - 2 * NOISE_SD ** 2)).toBeLessThan(0.002)
    expect(betweenRuns!).toBeGreaterThan(0)
    expect(betweenRunsInterval![0]).toBeGreaterThan(0)
    expect(betweenRunsInterval![1]).toBeGreaterThan(betweenRuns!)
    // Copies pair first with second, third with fourth: later minus earlier is the offset.
    expect(Math.abs(meanDifference!.mean - planted)).toBeLessThan(0.01)
    expect(meanDifference!.interval![0]).toBeGreaterThan(0)

    // Within-run noise alone would call a difference of 0.08 believable over
    // these units; with the run offset it is not, at any unit count.
    for (const over of [100, units, 1_000_000]) {
      const believable = noiseFloorDifference(floor, over)
      expect(believable.withinRun!).toBeLessThan(planted)
      expect(believable.estimate!).toBeGreaterThanOrEqual(planted)
      expect(believable.upper!).toBeGreaterThanOrEqual(believable.estimate!)
    }
    // The decision promotes the later copy far above its stated rate.
    expect(floor.falseWin.win.excess).toBe('above')
  })

  it('decides a pass/fail design on the binary estimator without exceeding the rule level', () => {
    const comparisons = 1500
    const comparisonUnits = 60
    const floor = measureNoiseFloor(
      {
        split: 'selection',
        direction: 'maximize',
        copies: runs(31, { copies: 2, units: comparisons * comparisonUnits }, (rng, unitDraw) =>
          rng() < 0.2 + 0.6 * unitDraw ? 1 : 0,
        ),
      },
      { comparisonUnits, signFlips: 0, intervalResamples: 200 },
    )
    expect(floor.falseWin.estimator).toEqual({ kind: 'binary', scale: 1 })
    expect(floor.falseWin.comparisons).toBe(comparisons)
    const { win, eitherDirection } = floor.falseWin
    expect(win.count).toBeGreaterThan(0)
    expect(win.rate!).toBeLessThanOrEqual(0.025 + 3 * standardError(0.025, win.decided))
    expect(eitherDirection.rate!).toBeLessThanOrEqual(
      0.05 + 3 * standardError(0.05, eitherDirection.decided),
    )
    // The claim's estimator, when the caller states it, is the one decided on.
    const continuous = measureNoiseFloor(
      {
        split: 'selection',
        direction: 'maximize',
        copies: runs(31, { copies: 2, units: 600 }, (rng, unitDraw) =>
          rng() < 0.2 + 0.6 * unitDraw ? 1 : 0,
        ),
      },
      { comparisonUnits, signFlips: 0, estimator: { kind: 'continuous' } },
    )
    expect(continuous.falseWin.estimator).toEqual({ kind: 'continuous' })
    expect(continuous.falseWin.estimatorSource).toBe('given')
  })

  it('leaves a comparison it cannot decide out of the rate instead of counting a zero', () => {
    const floor = measureNoiseFloor(
      {
        split: 'selection',
        direction: 'maximize',
        copies: continuousRuns(3, { copies: 2, units: 60 }),
      },
      { comparisonUnits: 4, signFlips: 50 },
    )
    expect(floor.falseWin.comparisons).toBe(15)
    expect(floor.falseWin.undecided).toBe(15)
    const { win, eitherDirection, resampled } = floor.falseWin
    for (const rate of [win, eitherDirection, resampled!]) {
      expect(rate.decided).toBe(0)
      expect(rate.rate).toBeNull()
      expect(rate.interval).toBeNull()
      expect(rate.excess).toBeNull()
      expect(rate.shortfall).toBeNull()
      expect(rate.decidedToResolve).toBeGreaterThan(0)
    }
  })

  it('reads the false-win rate with the decision the claim made on the same cells', async () => {
    for (const direction of ['maximize', 'minimize'] as const) {
      const sign = direction === 'maximize' ? 1 : -1
      const gains: Record<string, number> = { baseline: 0, strong: 0.3, weak: 0.15 }
      const { recorder } = await openRecorder(
        `claimed-${direction}`,
        opening({
          subject: 'claimed',
          train: tasks('t', 2),
          selection: tasks('s', 12),
          test: tasks('x', 30),
          policy: { expansion: 'incumbent', allocation: 'uniform', seed: 3 },
          maxNodes: 3,
          direction,
          claim: {
            population: { id: 'claimed', description: 'synthetic units' },
            samplingFrame: 'every synthetic unit',
            independentUnit: 'id',
            generalization: 'new-units',
            use: 'comparison',
            minimumEffect: 0.2,
          },
        }),
      )
      const { state, claim } = await runSearch({
        recorder,
        root: 'baseline',
        codec: stringCodec,
        policy: incumbent(),
        allocation: uniform(),
        proposer: batchProposer(['strong', 'weak']),
        executor: scoringExecutor(
          (work) =>
            sign * gains[work.artifact]! +
            seeded('difficulty', work.unitId)() +
            NOISE_SD * normal(seeded(work.artifact, work.unitId)),
        ),
      })
      expect(claim).not.toBeNull()
      const power = claim!.power
      if (!('estimator' in power)) throw new Error('the claim stated no estimator')
      const root = state.rootNodeId!
      let tested = 0
      for (const finalist of claim!.finalists) {
        if (finalist.test === null) continue
        tested += 1
        const floor = measureNoiseFloor(
          {
            split: 'test',
            direction,
            copies: [
              { nodeId: root, cells: state.scoredCells(root, 'test') },
              { nodeId: finalist.nodeId, cells: state.scoredCells(finalist.nodeId, 'test') },
            ],
          },
          {
            comparisonUnits: 30,
            confidence: finalist.test.confidence,
            estimator: power.estimator,
            signFlips: 0,
          },
        )
        const [comparison] = floor.falseWin.detail
        const decision = searchClaimDecision(state, finalist.nodeId)!
        expect(floor.falseWin.comparisons).toBe(1)
        expect(comparison!.delta).toBe(finalist.test.delta)
        expect(comparison!.interval).toEqual(finalist.test.interval)
        expect(comparison!.promote).toBe(decision.promote)
      }
      expect(tested).toBeGreaterThan(0)
    }
  })

  it('runs one design against itself through the kernel, at the backed claim settings, and the ledger gives the record again', async () => {
    const replicates = 6
    // The header of the search this A/A backs: it ranks with another policy,
    // seals 20 test units for a claim among 2 finalists and counts on them.
    const backed = opening({
      subject: 'noise-floor',
      train: tasks('t', 4),
      selection: tasks('s', 40),
      test: tasks('x', 20),
      policy: { expansion: 'aide', allocation: 'asha', seed: 11 },
      maxNodes: 64,
      claim: {
        use: 'comparison',
        population: { id: 'noise-floor', description: 'synthetic units' },
        samplingFrame: 'every synthetic unit',
        independentUnit: 'taskId',
        generalization: 'new-units',
        minimumEffect: 0.1,
        requiredFinalUnits: 20,
      },
    })
    const header = noiseFloorOpening(backed, { replicates, finalists: 2 })
    // The A/A reads no final unit and reserves none: it opens without the
    // final-evidence policy the backed search's claim needs.
    const { requiredFinalUnits, ...claim } = backed.objective.claim
    expect(requiredFinalUnits).toBe(20)
    expect(header.objective).toEqual({ ...backed.objective, claim })
    expect(header.splits.test).toEqual([])
    // Selection is what the record reads, so train is not paid for.
    expect(header.splits.train).toEqual([])
    expect(header.splits.selection).toEqual(backed.splits.selection)
    expect(header.policy).toEqual({
      expansion: noiseFloorExpansion({ comparisonUnits: 20, confidence: 0.975 }),
      allocation: 'uniform',
      seed: 11,
    })
    expect(header.policy.expansion).toBe(`${NOISE_FLOOR_EXPANSION}(units=20,confidence=0.975)`)
    expect(header.budget.maxNodes).toBe(1 + replicates)
    expect(header.budget.maxCells).toBe((1 + replicates) * 40)
    expect(() => noiseFloorOpening(backed, { replicates: 1 })).toThrow(/at least 2/)
    // A claim that averages repeats cannot use the two-point estimator, and neither does the floor.
    expect(noiseFloorOpening(backed, { reps: 2 }).policy.expansion).toBe(
      `${NOISE_FLOOR_EXPANSION}(units=20,confidence=0.95,estimator=continuous)`,
    )

    const { recorder, reopen, text } = await openRecorder('noise-floor', header)
    const designs = new Set<string>()
    const nodes = new Set<string>()
    const executor = scoringExecutor((work) => {
      designs.add(work.artifact)
      nodes.add(work.nodeId)
      // The unit's difficulty is shared by every node; the noise is each cell's own.
      return seeded('difficulty', work.unitId)() + NOISE_SD * normal(seeded(work.cellId))
    })
    const { search, record } = await runNoiseFloor({
      recorder,
      design: 'the design',
      codec: stringCodec,
      executor,
      signFlips: 200,
    })

    // Every node ran the same design, each as its own node.
    expect([...designs]).toEqual(['the design'])
    expect(nodes.size).toBe(1 + replicates)
    expect(search.state.nodeIds()).toHaveLength(1 + replicates)
    expect(search.reason).toBe('converged')
    expect(search.leader).toBe(search.state.rootNodeId)
    expect(search.claim).toBeNull()

    expect(record.rule.uri).toBe('npm:@tangle-network/agent-eval#noiseFloor')
    expect(record.claimRule).toEqual(SEARCH_CLAIM_RULE)
    expect(record.pipeline).toBe('decision-only')
    expect(record.source).toEqual({
      searchId: 'noise-floor',
      nodeId: search.state.rootNodeId,
      headHash: search.state.head!.entryHash,
    })
    expect(record.design).toBe(search.state.node(search.state.rootNodeId!)!.artifactDigest)
    expect(record.split).toBe('selection')
    expect(record.lanes).toEqual(['in-process'])
    // The root ran first, so only the copies are compared.
    expect(record.copies).toBe(replicates)
    expect(record.excludedCopies).toBe(0)
    expect(record.divergence).toMatchObject({ invalidated: 0, copies: replicates, rate: 0 })
    expect(record.rootOffset!.units).toBe(40)
    expect(record.units).toBe(40)
    expect(record.incompleteUnits).toBe(0)
    // The header's settings: blocks of the claim's 20 units at its confidence
    // for 2 finalists. Three pairs of copies on two blocks.
    expect(record.falseWin.comparisonUnits).toBe(20)
    expect(record.falseWin.confidence).toBe(0.975)
    expect(record.falseWin.win.nominal).toBeCloseTo(0.0125, 12)
    expect(record.falseWin.comparisons).toBe(6)
    expect(record.falseWin.undecided).toBe(0)
    expect(record.falseWin.estimator).toEqual({ kind: 'continuous' })
    expect(record.pairedDifference.variance!).toBeGreaterThan(0.01)
    expect(record.pairedDifference.variance!).toBeLessThan(0.04)
    expect(record.pairedDifference.betweenRuns).not.toBeNull()
    expect(noiseFloorDifference(record, 20).estimate).not.toBeNull()

    // The record is a function of the ledger: the stored bytes give it again,
    // and so does the shipped command, with nothing but the file.
    const replayed = await reopen()
    expect(isNoiseFloorSearch(replayed)).toBe(true)
    expect(noiseFloor(replayed, { signFlips: 200 })).toEqual(record)
    const shown = showSearch(text(), ['--noise-floor'])
    expect(shown.noiseFloor).toEqual(asPrinted(noiseFloor(replayed)))
    // A reader may ask about another comparison size.
    const wider = showSearch(text(), [
      '--noise-floor',
      '--comparison-units=40',
      '--confidence=0.95',
    ])
    expect(wider.noiseFloor).toEqual(
      asPrinted(noiseFloor(replayed, { comparisonUnits: 40, confidence: 0.95 })),
    )
    expect((wider.noiseFloor as { falseWin: { comparisons: number } }).falseWin.comparisons).toBe(3)
  })

  it('keeps copies the divergence rule invalidated, counts them, and reports a root that ran differently', async () => {
    // The path scores the first run of a design 0.3 higher on selection and
    // 0.3 lower on train, as a cold start might. Against that root every copy
    // looks like it fitted train while selection fell, so the divergence rule
    // decides each one invalid; between copies the difference is still noise.
    const replicates = 8
    const backed = opening({
      subject: 'divergent',
      train: tasks('t', 10),
      selection: tasks('s', 80),
      test: tasks('x', 80),
      policy: { expansion: 'aide', allocation: 'asha', seed: 5 },
      maxNodes: 64,
    })
    const header = noiseFloorOpening(backed, { replicates, keepTrain: true })
    expect(header.splits.train).toHaveLength(10)
    const { recorder } = await openRecorder('divergent', header)
    let root: string | null = null
    const { search, record } = await runNoiseFloor({
      recorder,
      design: 'the design',
      codec: stringCodec,
      signFlips: 2000,
      executor: scoringExecutor((work) => {
        root ??= work.nodeId
        const first = work.nodeId === root
        const offset = !first ? 0 : work.unitId.startsWith('s') ? 0.3 : -0.3
        return seeded('difficulty', work.unitId)() + NOISE_SD * normal(seeded(work.cellId)) + offset
      }),
    })

    const invalid = search.state
      .nodes()
      .filter((node) => node.status === 'invalid' && node.decisions.at(-1)?.rule === 'divergence')
    expect(invalid).toHaveLength(replicates)
    expect(record.copies).toBe(replicates)
    expect(record.excludedCopies).toBe(0)
    expect(record.divergence.invalidated).toBe(replicates)
    expect(record.divergence.rate).toBe(1)
    // The root stands 0.3 above the copies on the split the record reads.
    expect(Math.abs(record.rootOffset!.mean - 0.3)).toBeLessThan(0.03)
    expect(record.rootOffset!.interval![0]).toBeGreaterThan(0.2)
    // The copies themselves: one comparison per pair over the claim's 80 units,
    // and on their per-unit noise the decision errs at its stated rate.
    expect(record.falseWin.comparisons).toBe(4)
    const resampled = record.falseWin.resampled!
    expect(resampled.decided).toBe(2000)
    expect(Math.abs(resampled.rate! - 0.025)).toBeLessThanOrEqual(
      3 * standardError(0.025, resampled.decided),
    )
    expect(resampled.excess).not.toBe('above')
  })

  it('says when the executor returned the same scores for every copy', () => {
    const cells = continuousRuns(9, { copies: 1, units: 30 })[0]!.cells
    const floor = measureNoiseFloor({
      split: 'selection',
      direction: 'maximize',
      copies: [
        { nodeId: 'a', cells },
        { nodeId: 'b', cells: cells.map((cell) => ({ ...cell, cellId: `b:${cell.unitId}` })) },
      ],
    })
    expect(floor.identicalCopies).toBe(true)
    expect(floor.pairedDifference.variance).toBe(0)
    expect(floor.falseWin.undecided).toBe(1)
    expect(floor.falseWin.win.rate).toBeNull()
  })

  it('refuses to run on a header that is not an A/A, and to read a search that was not one', async () => {
    const withTest = opening({
      subject: 'noise-floor-with-test',
      selection: tasks('s', 20),
      test: tasks('x', 4),
      policy: { expansion: NOISE_FLOOR_EXPANSION, allocation: 'uniform', seed: 1 },
      maxNodes: 3,
    })
    const sealed = await openRecorder('noise-floor-with-test', withTest)
    await expect(
      runNoiseFloor({
        recorder: sealed.recorder,
        design: 'the design',
        codec: stringCodec,
        executor: scoringExecutor(() => 1),
      }),
    ).rejects.toThrow(/test tasks/)

    const ordinary = await openRecorder(
      'ordinary',
      opening({
        subject: 'ordinary',
        selection: tasks('s', 4),
        policy: { expansion: 'incumbent', allocation: 'uniform', seed: 1 },
        maxNodes: 3,
      }),
    )
    await expect(
      runNoiseFloor({
        recorder: ordinary.recorder,
        design: 'the design',
        codec: stringCodec,
        executor: scoringExecutor(() => 1),
      }),
    ).rejects.toThrow(/not an A\/A/)
    const state = await ordinary.reopen()
    expect(isNoiseFloorSearch(state)).toBe(false)
    expect(() => noiseFloor(state)).toThrow(/did not run as an A\/A/)
    expect(showSearch(ordinary.text(), ['--noise-floor'])).toEqual({ noiseFloor: null })
  })
})
