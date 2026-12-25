/**
 * Seeded simulation of the claim's pairwise and set contrasts.
 *
 * Each replicate is a real ledger written through `SearchRecorder`. The
 * claim's design is fixed once from the selection data with
 * `planSearchClaim`, and `decideSearchClaim` decides every replicate's test
 * cells, so the measured error rates and powers are the procedure's own.
 */

import { describe, expect, it } from 'vitest'
import { expectNullLevel, readContrasts } from './search-claim-contrast-readings'
import {
  ALPHA,
  correlatedSelection,
  normal,
  POWER_TOLERANCE,
  rate,
  type SimulatedCell,
  simulate,
  type WorldInput,
} from './search-claim-forms-world'

describe('seeded simulation: pairwise and set contrasts on a continuous outcome', () => {
  // Every arm scores a unit as a shared level plus its own noise of sd TAU, so
  // an arm minus the root has sd 0.34, two arms differ with sd 0.34, and the
  // mean of two arms minus the root has variance 1.5 TAU^2. The selection
  // data have exactly those sample variances, so the plan's power check reads
  // the variances the test cells are drawn with.
  const SD = 0.34
  const TAU = SD / Math.SQRT2
  const EFFECT = 0.2
  const REPLICATES = 600
  const world: WorldInput = {
    searchId: 'simulated-contrasts',
    arms: 2,
    selectionUnits: 8,
    testUnits: 40,
    minimumEffect: EFFECT,
    claimForm: { contrasts: { pairwise: true, topK: 2 } },
    selection: correlatedSelection(SD),
  }
  // 2 finalists against the root, one pair in both directions, and the set.
  const FAMILY = 2 + 2 + 1
  /** Test cells with a true gain per arm over the root. */
  const drawn =
    (gains: number[]) =>
    (random: () => number) =>
    (arm: number, unit: number): SimulatedCell => {
      // The unit's own level is shared by every arm and cancels in each pair.
      const level = 0.5 + 0.2 * Math.sin(unit)
      return { score: level + (arm === 0 ? 0 : (gains[arm - 1] as number)) + TAU * normal(random) }
    }

  it('under a true effect, a finalist against the root and a pair reach their planned power', async () => {
    const { plan, readings } = await simulate({
      world,
      replicates: REPLICATES,
      seed: 2000,
      test: drawn([EFFECT, 0]),
      read: readContrasts,
    })
    const rootPower = plan.power
    const pairPower = plan.contrastPower?.pairwise
    if (!('adequate' in rootPower) || !pairPower || !('adequate' in pairPower)) {
      throw new Error('the plan has no power figure')
    }
    expect(rootPower.pooledVariance).toBeCloseTo(SD * SD, 10)
    expect(pairPower.pooledVariance).toBeCloseTo(SD * SD, 10)
    expect(pairPower.family).toBe(FAMILY)
    const observedRoot = rate(readings.map((reading) => reading.firstPromoted))
    const observedPair = rate(readings.map((reading) => reading.firstBetter))
    console.log(
      `continuous power: root planned ${rootPower.powerAtMinimumEffect} observed ${observedRoot}; pairwise planned ${pairPower.powerAtMinimumEffect} observed ${observedPair}`,
    )
    expect(rootPower.adequate && pairPower.adequate).toBe(true)
    expect(Math.abs(observedRoot - rootPower.powerAtMinimumEffect)).toBeLessThan(POWER_TOLERANCE)
    expect(Math.abs(observedPair - pairPower.powerAtMinimumEffect)).toBeLessThan(POWER_TOLERANCE)
    expect(readings.some((reading) => reading.firstWorse)).toBe(false)
  }, 600_000)

  it('under a true effect on both members, the set reaches its planned power', async () => {
    const { plan, readings } = await simulate({
      world,
      replicates: REPLICATES,
      seed: 3000,
      test: drawn([EFFECT, EFFECT]),
      read: readContrasts,
    })
    const setPower = plan.contrastPower?.set
    if (!setPower || !('adequate' in setPower)) throw new Error('the plan has no set power')
    expect(setPower.pooledVariance).toBeCloseTo(0.75 * SD * SD, 10)
    expect(setPower.estimator).toEqual({ kind: 'continuous' })
    const observed = rate(readings.map((reading) => reading.setPromoted))
    console.log(
      `continuous power: set planned ${setPower.powerAtMinimumEffect} observed ${observed}`,
    )
    expect(setPower.adequate).toBe(true)
    expect(Math.abs(observed - setPower.powerAtMinimumEffect)).toBeLessThan(POWER_TOLERANCE)
  }, 600_000)
})

describe('seeded simulation: three finalists on 20 test units', () => {
  // At 20 units and a family of 10, every contrast sits at confidence 0.995,
  // where a percentile bootstrap of a mean alone is too narrow; the
  // Student-t veto holds each contrast to its share.
  const SD = 0.16
  const TAU = SD / Math.SQRT2
  const REPLICATES = 600
  const world: WorldInput = {
    searchId: 'simulated-three-finalists',
    arms: 3,
    selectionUnits: 8,
    testUnits: 20,
    minimumEffect: 0.2,
    claimForm: { contrasts: { pairwise: true, topK: 2 } },
    selection: correlatedSelection(SD),
  }
  // 3 finalists against the root, 3 pairs in both directions, and the set.
  const FAMILY = 3 + 6 + 1

  it('under a true null, no contrast decides falsely more often than its share of alpha', async () => {
    const { plan, readings } = await simulate({
      world,
      replicates: REPLICATES,
      seed: 6000,
      test: (random) => (_arm, unit) => ({
        score: 0.5 + 0.2 * Math.sin(unit) + TAU * normal(random),
      }),
      read: readContrasts,
    })
    expect(plan.finalists).toHaveLength(3)
    expect(plan.family).toBe(FAMILY)
    expect(plan.deciding).toEqual({ finalists: 3, pairwise: true, set: true })
    expectNullLevel(
      readings,
      { root: (3 * ALPHA) / FAMILY, pairwise: (6 * ALPHA) / FAMILY, set: ALPHA / FAMILY },
      'three finalists',
    )
  }, 600_000)
})
