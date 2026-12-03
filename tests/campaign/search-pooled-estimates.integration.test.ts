import { describe, expect, it } from 'vitest'
import {
  asha,
  incumbent,
  runSearch,
  type SearchAllocator,
  type SearchStateView,
  searchPosterior,
  searchReportedEstimates,
  uniform,
} from '../../src/campaign'
import { reportedEstimates } from '../../src/search'
import { mulberry32, partialPooling } from '../../src/statistics'
import {
  batchProposer,
  mean,
  normal,
  opening,
  openRecorder,
  scoringExecutor,
  seeded,
  stringCodec,
  tasks,
} from './search-simulation-support'

/**
 * Pick the best of `members` noisy estimates and compare what the raw and the
 * pooled estimate say about it with its true value, over many trials.
 */
function bestOfMany(
  seed: number,
  input: { trials: number; members: number; effectSd: number; errorSd: number },
) {
  const rng = mulberry32(seed)
  const raw: number[] = []
  const shrunken: number[] = []
  for (let trial = 0; trial < input.trials; trial++) {
    const truths = Array.from({ length: input.members }, () => 0.1 + input.effectSd * normal(rng))
    const estimates = truths.map((truth) => truth + input.errorSd * normal(rng))
    const pooled = partialPooling(
      estimates.map((estimate) => ({ estimate, variance: input.errorSd ** 2 })),
    )!
    let best = 0
    estimates.forEach((estimate, index) => {
      if (estimate > estimates[best]!) best = index
    })
    raw.push(estimates[best]! - truths[best]!)
    shrunken.push(pooled.estimates[best]!.shrunken - truths[best]!)
  }
  const meanSquare = (errors: readonly number[]) => mean(errors.map((error) => error ** 2))
  return {
    rawBias: mean(raw),
    shrunkenBias: mean(shrunken),
    rawError: meanSquare(raw),
    shrunkenError: meanSquare(shrunken),
  }
}

const NOISE_SD = 0.2
const UNITS = 8
const CHILDREN = 12

/**
 * One search of the root and `CHILDREN` children; under `uniform` every node
 * runs every unit, under `asha` the screen decides how far each one runs. A
 * child's true gain over the root is `gains[child]`; a score adds the unit's
 * difficulty, which every node shares, and the cell's own noise, so every
 * child's measured gain carries the root's error as well as its own.
 */
async function pooledSearch(
  seed: number,
  gains: readonly number[],
  allocation: SearchAllocator = uniform(),
  units = UNITS,
): Promise<{ state: SearchStateView; gainOf: Map<string, number> }> {
  const labels = gains.map((_, index) => `child-${String(index).padStart(2, '0')}`)
  const truth = new Map(labels.map((label, index) => [label, gains[index]!]))
  const { recorder } = await openRecorder(
    `pooled-${seed}`,
    opening({
      subject: 'pooled',
      selection: tasks('s', units),
      policy: { expansion: 'incumbent', allocation: allocation.name, seed },
      maxNodes: 1 + gains.length,
    }),
  )
  const gainOf = new Map<string, number>()
  const result = await runSearch({
    recorder,
    root: 'root',
    codec: stringCodec,
    policy: incumbent(),
    allocation,
    proposer: batchProposer(labels),
    executor: scoringExecutor((work) => {
      gainOf.set(work.nodeId, truth.get(work.artifact) ?? 0)
      return (
        (truth.get(work.artifact) ?? 0) +
        seeded(seed, 'difficulty', work.unitId)() +
        NOISE_SD * normal(seeded(seed, work.artifact, work.unitId))
      )
    }),
  })
  return { state: result.state, gainOf }
}

/** Over many searches: the error of the raw and of the reported estimate of
 * the node the search stands behind. */
async function bestNodeErrors(
  searches: number,
  gainsFor: (seed: number) => number[],
  search: (seed: number, gains: number[]) => ReturnType<typeof pooledSearch> = pooledSearch,
): Promise<{ raw: number[]; reported: number[] }> {
  const raw: number[] = []
  const reported: number[] = []
  for (let seed = 1; seed <= searches; seed++) {
    const { state, gainOf } = await search(seed, gainsFor(seed))
    const best = reportedEstimates(state).signal.value!.node
    expect(best.source).toBe('shrunken')
    raw.push(best.raw! - gainOf.get(best.nodeId)!)
    reported.push(best.reported! - gainOf.get(best.nodeId)!)
  }
  return { raw, reported }
}

const meanSquare = (errors: readonly number[]) => mean(errors.map((error) => error ** 2))

describe('partial pooling of the best of N', () => {
  it('has lower error than the raw mean when every true effect is equal', () => {
    const result = bestOfMany(11, { trials: 4000, members: 20, effectSd: 0, errorSd: 0.1 })
    // The best of 20 equal members is all error: about 1.87 standard errors.
    expect(result.rawBias).toBeGreaterThan(0.15)
    expect(Math.abs(result.shrunkenBias)).toBeLessThan(0.05)
    expect(result.shrunkenError).toBeLessThan(result.rawError / 4)
  })

  it('has lower error than the raw mean when the true effects differ', () => {
    for (const effectSd of [0.05, 0.1, 0.3]) {
      const result = bestOfMany(13, { trials: 4000, members: 20, effectSd, errorSd: 0.1 })
      expect(result.rawBias, `effect sd ${effectSd}`).toBeGreaterThan(result.shrunkenBias)
      expect(result.shrunkenError, `effect sd ${effectSd}`).toBeLessThan(result.rawError)
    }
  })

  it('pools nothing it cannot: one member has no pool and a variance must be positive', () => {
    expect(partialPooling([{ estimate: 1, variance: 1 }])).toBeNull()
    expect(() =>
      partialPooling([
        { estimate: 1, variance: 0 },
        { estimate: 2, variance: 1 },
      ]),
    ).toThrow(/variance/)
    // Members far apart for their errors keep almost all of their own estimate.
    const apart = partialPooling([
      { estimate: -10, variance: 0.01 },
      { estimate: 0, variance: 0.01 },
      { estimate: 10, variance: 0.01 },
    ])!
    expect(apart.estimates[2]!.shrinkage).toBeLessThan(0.01)
    expect(apart.estimates[2]!.shrunken).toBeGreaterThan(9.9)
  })
})

describe('reported estimates of a search', () => {
  it('report the best node with lower error than its raw mean when every child is equally good', async () => {
    const { raw, reported } = await bestNodeErrors(60, () =>
      Array.from({ length: CHILDREN }, () => 0.05),
    )
    // The raw mean of the best node sits above its true gain; the reported one does not.
    expect(mean(raw)).toBeGreaterThan(0.05)
    expect(mean(reported)).toBeLessThan(mean(raw) / 2)
    expect(meanSquare(reported)).toBeLessThan(meanSquare(raw))
  })

  it('report the best node with lower error than its raw mean when the children differ', async () => {
    const { raw, reported } = await bestNodeErrors(150, (seed) =>
      Array.from(
        { length: CHILDREN },
        (_, index) => 0.05 + 0.08 * normal(seeded(seed, 'gain', index)),
      ),
    )
    expect(mean(raw)).toBeGreaterThan(mean(reported))
    expect(meanSquare(reported)).toBeLessThan(meanSquare(raw))
  })

  it('report the node an asha search stands behind with lower error than its raw mean', async () => {
    // Under asha the node a search keeps ran every unit, and its raw mean
    // includes the two rungs that picked it; its peers on later units are the
    // nodes the screen kept, so pooling there is toward survivors.
    const underAsha = (seed: number, gains: number[]) =>
      pooledSearch(seed, gains, asha(), 24)
    const equal = await bestNodeErrors(
      80,
      () => Array.from({ length: CHILDREN * 2 }, () => 0.05),
      underAsha,
    )
    expect(mean(equal.raw)).toBeGreaterThan(0)
    expect(mean(equal.reported)).toBeLessThan(mean(equal.raw))
    expect(meanSquare(equal.reported)).toBeLessThan(meanSquare(equal.raw))
    const differing = await bestNodeErrors(
      120,
      (seed) =>
        Array.from(
          { length: CHILDREN * 2 },
          (_, index) => 0.05 + 0.08 * normal(seeded(seed, 'gain', index)),
        ),
      underAsha,
    )
    expect(mean(differing.raw)).toBeGreaterThan(mean(differing.reported))
    expect(meanSquare(differing.reported)).toBeLessThan(meanSquare(differing.raw))
  }, 300_000)

  it('keep the raw mean beside the pooled one and leave the root and the posterior mean alone', async () => {
    const gains = Array.from({ length: CHILDREN }, (_, index) => 0.1 * index)
    const { state } = await pooledSearch(5, gains)
    const estimates = searchReportedEstimates(state)
    const posterior = searchPosterior(state, { split: 'selection' })

    expect(estimates.split).toBe('selection')
    expect(estimates.pooling!.nodes).toBe(CHILDREN)
    expect(estimates.pooling!.residualVariance).toBeGreaterThan(0)
    expect(estimates.nodes).toHaveLength(1 + CHILDREN)
    expect(estimates.nodes[0]).toMatchObject({
      nodeId: state.rootNodeId,
      raw: 0,
      shrunken: 0,
      shrinkage: 0,
      retest: null,
      reported: 0,
      source: 'raw',
    })
    const rawMeans: number[] = []
    const shrunkenMeans: number[] = []
    estimates.nodes.slice(1).forEach((node, index) => {
      const fromPosterior = posterior.nodes[index + 1]!
      expect(node.raw).toBe(fromPosterior.mean)
      expect(node.shrunken).toBe(fromPosterior.shrunkenMean)
      expect(node.pairs).toBe(UNITS)
      expect(node.shrinkage).toBeGreaterThanOrEqual(0)
      expect(node.shrinkage).toBeLessThanOrEqual(1)
      expect(node.reported).toBe(node.shrunken)
      expect(node.retest).toBeNull()
      rawMeans.push(node.raw!)
      shrunkenMeans.push(node.shrunken!)
    })
    // Pooling moves every node toward its peers: the spread narrows, the order holds.
    const spread = (values: readonly number[]) => Math.max(...values) - Math.min(...values)
    expect(spread(shrunkenMeans)).toBeLessThanOrEqual(spread(rawMeans))
    expect(mean(shrunkenMeans)).toBeCloseTo(mean(rawMeans), 9)
    const order = (values: readonly number[]) =>
      values.map((_, index) => index).sort((left, right) => values[left]! - values[right]!)
    expect(order(shrunkenMeans)).toEqual(order(rawMeans))
  })

  it('prefer the gain on test units for a node the claim re-tested', async () => {
    // One child beats the root by about 0.5 on every unit; the claim runs both
    // on 24 test units no selection read.
    const spread = (taskId: string, period: number) => (Number(taskId.slice(1)) % period) * 0.05
    const { recorder } = await openRecorder(
      'retest',
      opening({
        subject: 'retest',
        train: tasks('t', 2),
        selection: tasks('s', 8),
        test: tasks('x', 24),
        policy: { expansion: 'incumbent', allocation: 'uniform', seed: 7 },
        maxNodes: 2,
        claim: {
          population: { id: 'retest', description: 'synthetic units' },
          samplingFrame: 'every synthetic unit',
          independentUnit: 'id',
          generalization: 'new-units',
          use: 'comparison',
          minimumEffect: 0.2,
        },
      }),
    )
    const result = await runSearch({
      recorder,
      root: 'baseline',
      codec: stringCodec,
      policy: incumbent(),
      allocation: uniform(),
      proposer: batchProposer(['better']),
      executor: scoringExecutor((work) =>
        work.artifact === 'better' ? 0.75 + spread(work.taskId, 4) : 0.25 + spread(work.taskId, 3),
      ),
    })
    expect(result.claim).not.toBeNull()

    const estimates = searchReportedEstimates(result.state)
    const child = estimates.nodes[1]!
    // Selection units 0..7: 0.5 + 0.05 * (1.5 - 0.875). Test units 0..23: 0.5 + 0.05 * (1.5 - 1).
    expect(child.raw!).toBeCloseTo(0.53125, 9)
    expect(child.retest!.pairs).toBe(24)
    expect(child.retest!.mean).toBeCloseTo(0.525, 9)
    expect(child.source).toBe('retest')
    expect(child.reported).toBe(child.retest!.mean)
    // The claim shipped it on those units: the gain is conditioned on them,
    // and with one finalist there is no peer to pool it toward.
    expect(result.claim!.decision).toBe('ship')
    expect(child.retest!.conditioned).toEqual({ finalists: 1, pooled: null })
    // The ranked split's posterior never reads a test unit.
    expect(searchPosterior(result.state, { split: 'selection' }).nodes[1]!.pairs).toBe(8)
  })
})
