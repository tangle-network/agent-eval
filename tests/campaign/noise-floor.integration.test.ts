import { describe, expect, it } from 'vitest'
import {
  isNoiseFloorSearch,
  measureNoiseFloor,
  NOISE_FLOOR_EXPANSION,
  type NoiseFloorArm,
  noiseFloor,
  noiseFloorDifference,
  noiseFloorOpening,
  runNoiseFloor,
  type SearchScoredCell,
} from '../../src/campaign'
import { mulberry32 } from '../../src/statistics'
import {
  asPrinted,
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
 * Two runs of one design over `units` units. `score` gives one run's score on
 * a unit from the unit's own draw, so both runs share what the unit brings and
 * differ only by what each run adds.
 */
function twoArms(
  seed: number,
  units: number,
  score: (rng: () => number, unitDraw: number, later: boolean) => number,
): NoiseFloorArm[] {
  const rng = mulberry32(seed)
  const cells: SearchScoredCell[][] = [[], []]
  for (let index = 0; index < units; index++) {
    const unitId = `u${String(index).padStart(6, '0')}`
    const unitDraw = rng()
    cells.forEach((arm, position) => {
      arm.push({
        cellId: `${position}:${unitId}`,
        unitId,
        attempt: 1,
        score: score(rng, unitDraw, position === 1),
      })
    })
  }
  return [
    { nodeId: 'earlier', cells: cells[0]! },
    { nodeId: 'later', cells: cells[1]! },
  ]
}

/** A continuous metric: the unit's difficulty plus each run's own noise.
 * `bias` is added to the later run, which is what a path that treats the
 * second copy differently looks like. */
const continuousArms = (seed: number, units: number, bias = 0) =>
  twoArms(
    seed,
    units,
    (rng, difficulty, later) => difficulty + NOISE_SD * normal(rng) + (later ? bias : 0),
  )

/** A pass/fail metric: each run passes a unit with the unit's own probability. */
const binaryArms = (seed: number, units: number) =>
  twoArms(seed, units, (rng, unitDraw) => (rng() < 0.2 + 0.6 * unitDraw ? 1 : 0))

const standardError = (rate: number, n: number) => Math.sqrt((rate * (1 - rate)) / n)

describe('the A/A noise floor', () => {
  it('has a false-win rate that matches the rule level within simulation error', () => {
    const comparisons = 1500
    const comparisonUnits = 80
    const floor = measureNoiseFloor(
      {
        split: 'selection',
        direction: 'maximize',
        arms: continuousArms(20261202, comparisons * comparisonUnits),
      },
      { comparisonUnits },
    )

    expect(floor.arms).toBe(2)
    expect(floor.units).toBe(comparisons * comparisonUnits)
    expect(floor.incompleteUnits).toBe(0)
    expect(floor.falseWin.estimator).toEqual({ kind: 'continuous' })
    expect(floor.falseWin.comparisons).toBe(comparisons)
    expect(floor.falseWin.undecided).toBe(0)

    // The decision is a two-sided 95 % interval: a copy wins at 2.5 %, and
    // either copy wins at 5 %. Three standard errors of each nominal rate
    // over the simulated comparisons is the simulation's own error.
    const { win, eitherDirection } = floor.falseWin
    expect(win.nominal).toBeCloseTo(0.025, 12)
    expect(eitherDirection.nominal).toBeCloseTo(0.05, 12)
    expect(Math.abs(win.rate! - 0.025)).toBeLessThanOrEqual(3 * standardError(0.025, comparisons))
    expect(Math.abs(eitherDirection.rate! - 0.05)).toBeLessThanOrEqual(
      3 * standardError(0.05, comparisons),
    )
    // The rule fires at all: a rate of zero would also sit inside a loose band.
    expect(win.count).toBeGreaterThan(0)
    expect(eitherDirection.count).toBeGreaterThanOrEqual(win.count)
    expect(win.interval![0]).toBeLessThanOrEqual(win.rate!)
    expect(win.interval![1]).toBeGreaterThanOrEqual(win.rate!)

    // Two runs each add noise of variance 0.01, so their difference has 0.02.
    const { variance, interval } = floor.pairedDifference
    expect(Math.abs(variance! - 2 * NOISE_SD ** 2)).toBeLessThan(0.001)
    expect(interval![0]).toBeLessThan(variance!)
    expect(interval![1]).toBeGreaterThan(variance!)
    expect(interval![1] - interval![0]).toBeLessThan(0.002)

    // What a plan reads: a mean difference over 80 units below this is noise.
    const believable = noiseFloorDifference(floor, comparisonUnits)
    expect(believable.estimate!).toBeCloseTo(1.96 * Math.sqrt(0.02 / comparisonUnits), 3)
    expect(believable.upper!).toBeGreaterThan(believable.estimate!)
  })

  it('reports a path that favours the later copy as inconsistent with the rule', () => {
    const comparisons = 200
    const comparisonUnits = 80
    const floor = measureNoiseFloor(
      {
        split: 'selection',
        direction: 'maximize',
        arms: continuousArms(7, comparisons * comparisonUnits, 0.05),
      },
      { comparisonUnits },
    )
    // A shift of 0.05 is over three standard errors of an 80-unit mean difference.
    expect(floor.falseWin.win.rate!).toBeGreaterThan(0.5)
    expect(floor.falseWin.win.interval![0]).toBeGreaterThan(floor.falseWin.win.nominal)
    expect(floor.falseWin.consistent).toBe(false)
  })

  it('decides a pass/fail design on the binary estimator without exceeding the rule level', () => {
    const comparisons = 1500
    const comparisonUnits = 60
    const floor = measureNoiseFloor(
      {
        split: 'selection',
        direction: 'maximize',
        arms: binaryArms(31, comparisons * comparisonUnits),
      },
      { comparisonUnits },
    )
    expect(floor.falseWin.estimator).toEqual({ kind: 'binary', scale: 1 })
    expect(floor.falseWin.comparisons).toBe(comparisons)
    const { win, eitherDirection } = floor.falseWin
    expect(win.count).toBeGreaterThan(0)
    expect(win.rate!).toBeLessThanOrEqual(0.025 + 3 * standardError(0.025, comparisons))
    expect(eitherDirection.rate!).toBeLessThanOrEqual(0.05 + 3 * standardError(0.05, comparisons))
  })

  it('too few units for the decision are undecided, never a win', () => {
    const floor = measureNoiseFloor(
      { split: 'selection', direction: 'maximize', arms: continuousArms(3, 60) },
      { comparisonUnits: 10 },
    )
    expect(floor.falseWin.comparisons).toBe(6)
    expect(floor.falseWin.undecided).toBe(6)
    expect(floor.falseWin.win.count).toBe(0)
  })

  it('runs one design against itself through the kernel and re-derives the record from the ledger', async () => {
    const replicates = 5
    // The header of the search this A/A backs: it ranks with another policy,
    // seals a test split and counts on 12 final units for its claim.
    const backed = opening({
      subject: 'noise-floor',
      train: tasks('t', 2),
      selection: tasks('s', 40),
      test: tasks('x', 12),
      policy: { expansion: 'aide', allocation: 'asha', seed: 11 },
      maxNodes: 64,
      claim: {
        use: 'comparison',
        population: { id: 'noise-floor', description: 'synthetic units' },
        samplingFrame: 'every synthetic unit',
        independentUnit: 'taskId',
        generalization: 'new-units',
        minimumEffect: 0.1,
        requiredFinalUnits: 12,
      },
    })
    const header = noiseFloorOpening(backed, { replicates })
    // The A/A reads no final unit and reserves none: it opens without the
    // final-evidence policy the backed search's claim needs.
    const { requiredFinalUnits, ...claim } = backed.objective.claim
    expect(requiredFinalUnits).toBe(12)
    expect(header.objective).toEqual({ ...backed.objective, claim })
    expect(header.splits.test).toEqual([])
    expect(header.splits.selection).toEqual(backed.splits.selection)
    expect(header.policy).toEqual({
      expansion: NOISE_FLOOR_EXPANSION,
      allocation: 'uniform',
      seed: 11,
    })
    expect(header.budget.maxNodes).toBe(1 + replicates)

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
      replicates,
      comparisonUnits: 20,
    })

    // Every node ran the same design, each as its own node.
    expect([...designs]).toEqual(['the design'])
    expect(nodes.size).toBe(1 + replicates)
    expect(search.state.nodeIds()).toHaveLength(1 + replicates)
    expect(search.reason).toBe('converged')
    expect(search.leader).toBe(search.state.rootNodeId)
    expect(search.claim).toBeNull()

    expect(record.source).toEqual({
      searchId: 'noise-floor',
      nodeId: search.state.rootNodeId,
      headHash: search.state.head!.entryHash,
    })
    expect(record.design).toBe(search.state.node(search.state.rootNodeId!)!.artifactDigest)
    expect(record.split).toBe('selection')
    expect(record.lanes).toEqual(['in-process'])
    expect(record.arms).toBe(1 + replicates)
    expect(record.units).toBe(40)
    expect(record.incompleteUnits).toBe(0)
    // Three pairs of arms on two blocks of 20 units.
    expect(record.falseWin.comparisons).toBe(6)
    expect(record.falseWin.undecided).toBe(0)
    expect(record.falseWin.estimator).toEqual({ kind: 'continuous' })
    expect(record.pairedDifference.variance!).toBeGreaterThan(0.01)
    expect(record.pairedDifference.variance!).toBeLessThan(0.04)
    expect(record.pairedDifference.interval![0]).toBeLessThan(record.pairedDifference.variance!)
    expect(record.pairedDifference.interval![1]).toBeGreaterThan(record.pairedDifference.variance!)

    // The record is a function of the ledger: the stored bytes give it again.
    const replayed = await reopen()
    expect(isNoiseFloorSearch(replayed)).toBe(true)
    expect(noiseFloor(replayed, { comparisonUnits: 20 })).toEqual(record)

    // The shipped command prints the record from the ledger file, one
    // comparison per pair of arms over every unit.
    const shown = showSearch(text(), ['--noise-floor'])
    expect(shown.noiseFloor).toEqual(asPrinted(noiseFloor(replayed)))
    expect(noiseFloor(replayed).falseWin.comparisons).toBe(3)
    expect(noiseFloor(replayed).pairedDifference).toEqual(record.pairedDifference)
  })

  it('refuses to run on a header that carries test tasks, and to read a search that was not an A/A', async () => {
    const withTest = opening({
      subject: 'noise-floor-with-test',
      selection: tasks('s', 20),
      test: tasks('x', 4),
      policy: { expansion: NOISE_FLOOR_EXPANSION, allocation: 'uniform', seed: 1 },
      maxNodes: 2,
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
        maxNodes: 2,
      }),
    )
    const state = await ordinary.reopen()
    expect(isNoiseFloorSearch(state)).toBe(false)
    expect(() => noiseFloor(state)).toThrow(/did not run as an A\/A/)
    expect(showSearch(ordinary.text(), ['--noise-floor'])).toEqual({ noiseFloor: null })
  })
})
