/**
 * Seeded simulation of the claim's pairwise and set contrasts.
 *
 * Each replicate is a real ledger written through `SearchRecorder`. The
 * claim's design is fixed once from the selection data with
 * `planSearchClaim`, and `decideSearchClaim` decides every replicate's test
 * cells, so the measured error rates and powers are the procedure's own.
 */

import { describe, expect, it } from 'vitest'
import type { SearchClaim } from '../../src/campaign'
import {
  ALPHA,
  correlatedSelection,
  normal,
  POWER_TOLERANCE,
  rate,
  type SimulatedCell,
  simulate,
  simulationError,
  type World,
  type WorldInput,
} from './search-claim-forms-world'

/** What every contrast of one replicate decided. */
const readContrasts = (claim: SearchClaim, world: World) => {
  const [first] = world.nodes as [string]
  const pairs = (claim.contrasts ?? []).flatMap((contrast) =>
    contrast.kind === 'pairwise' ? [contrast] : [],
  )
  const set = claim.contrasts?.find((contrast) => contrast.kind === 'set')
  return {
    first,
    rootPromoted: claim.finalists.some((finalist) => finalist.promote),
    firstPromoted: claim.finalists.find((finalist) => finalist.nodeId === first)?.promote === true,
    pairDecided: pairs.some((pair) => pair.better !== null),
    /** The first world arm declared better than the finalist it was paired with. */
    firstBetter: pairs.some((pair) => pair.better === first),
    /** Any finalist declared better than the first world arm. */
    firstWorse: pairs.some(
      (pair) =>
        pair.better !== null &&
        pair.better !== first &&
        [pair.nodeId, pair.against].includes(first),
    ),
    setPromoted: set?.kind === 'set' && set.promote,
    shipped: claim.decision === 'ship',
  }
}
type Reading = ReturnType<typeof readContrasts>

/**
 * Under a true null, no kind of contrast decides falsely more often than its
 * share of the family's alpha, and the family as a whole stays at alpha.
 */
function expectNullLevel(
  readings: Reading[],
  shares: { root: number; pairwise: number; set: number },
  label: string,
) {
  const replicates = readings.length
  const root = rate(readings.map((reading) => reading.rootPromoted))
  const pairwise = rate(readings.map((reading) => reading.pairDecided))
  const set = rate(readings.map((reading) => reading.setPromoted))
  const any = rate(
    readings.map((reading) => reading.rootPromoted || reading.pairDecided || reading.setPromoted),
  )
  console.log(
    `${label} null: root ${root}, pairwise ${pairwise}, set ${set}, family-wise ${any} over ${replicates} replicates`,
  )
  const bound = (share: number) => share + simulationError(share, replicates)
  expect(root).toBeLessThanOrEqual(bound(shares.root))
  expect(pairwise).toBeLessThanOrEqual(bound(shares.pairwise))
  expect(set).toBeLessThanOrEqual(bound(shares.set))
  expect(any).toBeLessThanOrEqual(bound(ALPHA))
}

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

  it('under a true null, no contrast decides falsely more often than its share of alpha', async () => {
    const { plan, readings } = await simulate({
      world,
      replicates: REPLICATES,
      seed: 1000,
      test: drawn([0, 0]),
      read: readContrasts,
    })
    expect(plan.finalists).toHaveLength(2)
    expect(plan.family).toBe(FAMILY)
    expect(plan.deciding).toEqual({ finalists: 2, pairwise: true, set: true })
    expectNullLevel(
      readings,
      { root: (2 * ALPHA) / FAMILY, pairwise: (2 * ALPHA) / FAMILY, set: ALPHA / FAMILY },
      'continuous contrasts',
    )
    // Nothing but a finalist's test against the root ships a claim.
    expect(readings.map((reading) => reading.shipped)).toEqual(
      readings.map((reading) => reading.rootPromoted),
    )
  }, 600_000)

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

describe('seeded simulation: pairwise and set contrasts on pass or fail', () => {
  // Selection on 10 units: the root passes 6, the first arm 9 and the second
  // 7, so both beat the root and the first ranks first. Finalist against root
  // and pair are binary (Tango's interval with McNemar's exact veto); the set
  // averages two pass-or-fail arms and is continuous.
  const PATTERNS = ['1111110000', '0111111111', '1011110011']
  const EFFECT = 0.3
  const REPLICATES = 500
  const UNITS = 60
  const world: WorldInput = {
    searchId: 'simulated-pass-fail',
    arms: 2,
    selectionUnits: 10,
    testUnits: UNITS,
    minimumEffect: EFFECT,
    claimForm: { contrasts: { pairwise: true, topK: 2 } },
    selection: (arm, unit) => ({ score: Number((PATTERNS[arm] as string)[unit]) }),
  }
  const FAMILY = 2 + 2 + 1

  it('under a true null, no contrast decides falsely more often than its share of alpha', async () => {
    const { plan, readings } = await simulate({
      world,
      replicates: REPLICATES,
      seed: 7000,
      // Every arm passes a unit with probability 0.7, independently.
      test: (random) => () => ({ score: random() < 0.7 ? 1 : 0 }),
      read: readContrasts,
    })
    expect(plan.estimator).toEqual({ kind: 'binary', scale: 1 })
    expect(plan.family).toBe(FAMILY)
    expect(plan.deciding).toEqual({ finalists: 2, pairwise: true, set: true })
    expect(plan.contrastPower?.set).toMatchObject({ estimator: { kind: 'continuous' } })
    expectNullLevel(
      readings,
      { root: (2 * ALPHA) / FAMILY, pairwise: (2 * ALPHA) / FAMILY, set: ALPHA / FAMILY },
      'pass-or-fail contrasts',
    )
  }, 600_000)

  it('a finalist against the root and a pair reach their planned power', async () => {
    let alternatives: { root: [number, number]; pair: [number, number] } | null = null
    const { plan, readings } = await simulate({
      world,
      replicates: REPLICATES,
      seed: 8000,
      test: (random) => {
        if (alternatives === null) throw new Error('the plan fixes the alternative first')
        const { root, pair } = alternatives
        // The first arm passes with probability Q. Given a pass, the root and
        // the second arm fail with their win probabilities over Q; given a
        // fail, they pass with their loss probabilities over 1 - Q. Each
        // contrast then has the discordant cells the plan simulated.
        const Q = 0.6
        const units = Array.from({ length: UNITS }, () => {
          const first = random() < Q ? 1 : 0
          const other = ([win, loss]: [number, number]) =>
            first === 1 ? (random() < win / Q ? 0 : 1) : random() < loss / (1 - Q) ? 1 : 0
          return [other(root), first, other(pair)]
        })
        return (arm, unit) => ({ score: (units[unit] as number[])[arm] as number })
      },
      read: (claim, simulated) => readContrasts(claim, simulated),
      onPlan: (planned) => {
        const rootPower = planned.power
        const pairPower = planned.contrastPower?.pairwise
        if (!('adequate' in rootPower) || !pairPower || !('adequate' in pairPower)) {
          throw new Error('the plan has no power figure')
        }
        alternatives = {
          root: binaryAlternative(rootPower.pooledVariance, EFFECT),
          pair: binaryAlternative(pairPower.pooledVariance, EFFECT),
        }
      },
    })
    const rootPower = plan.power
    const pairPower = plan.contrastPower?.pairwise
    if (!('adequate' in rootPower) || !pairPower || !('adequate' in pairPower)) {
      throw new Error('the plan has no power figure')
    }
    expect(plan.finalists[0]?.nodeId).toBe(readings[0]?.first)
    expect(rootPower.adequate && pairPower.adequate).toBe(true)
    const observedRoot = rate(readings.map((reading) => reading.firstPromoted))
    const observedPair = rate(readings.map((reading) => reading.firstBetter))
    console.log(
      `pass-or-fail power: root planned ${rootPower.powerAtMinimumEffect} observed ${observedRoot}; pairwise planned ${pairPower.powerAtMinimumEffect} observed ${observedPair}; alternatives ${JSON.stringify(alternatives)}`,
    )
    expect(Math.abs(observedRoot - rootPower.powerAtMinimumEffect)).toBeLessThan(POWER_TOLERANCE)
    expect(Math.abs(observedPair - pairPower.powerAtMinimumEffect)).toBeLessThan(POWER_TOLERANCE)
  }, 600_000)
})

/**
 * The win and loss probabilities the plan's binary power check simulates at
 * a selection variance and a minimum effect, on a scale of 1: discordant
 * units at the variance over 2 per side, shifted by the effect.
 */
function binaryAlternative(variance: number, effect: number): [number, number] {
  const discordance = Math.min(0.5, variance / 2)
  const loss = Math.max(0, discordance - effect / 2)
  return [Math.min(1 - loss, loss + effect), loss]
}
