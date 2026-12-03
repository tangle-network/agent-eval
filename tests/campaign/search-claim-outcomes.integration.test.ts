/**
 * Seeded simulation of what the claim reads besides one score per unit: the
 * cost to the first correct answer, censored at a horizon both nodes share;
 * the interval an estimate reports; and the judge error the plants measure.
 *
 * Each replicate is a real ledger written through `SearchRecorder`, planned
 * by `planSearchClaim` and decided by `decideSearchClaim`.
 */

import { describe, expect, it } from 'vitest'
import { planSearchClaim, type SearchClaim } from '../../src/campaign'
import { gradeWithPlants, type JudgePlantRecord } from '../../src/meta-eval'
import {
  type CensoredObservation,
  censoredPairedContrast,
  costToFirstEvent,
  mulberry32,
} from '../../src/statistics'
import {
  ALPHA,
  normal,
  openWorld,
  POWER_TOLERANCE,
  plantsFor,
  rate,
  runClaim,
  type SimulatedCell,
  seedOf,
  simulate,
  simulationError,
  type WorldInput,
} from './search-claim-forms-world'

describe('the censored paired contrast', () => {
  it('reads the cost to the first correct answer and censors a unit without one at the shared horizon', () => {
    expect(
      costToFirstEvent([
        { cost: 3, event: false },
        { cost: 2, event: true },
      ]),
    ).toEqual({ time: 5, observed: true })
    // A run past the cap is cut at the cap and its late answer does not count.
    expect(
      costToFirstEvent(
        [
          { cost: 3, event: true },
          { cost: 2, event: true },
        ],
        2,
      ),
    ).toEqual({ time: 4, observed: true })
    // No correct answer: censored at two runs times the cap, whatever was spent,
    // so a node that fails cheaply is not read as stopping early.
    expect(
      costToFirstEvent(
        [
          { cost: 1, event: false },
          { cost: 9, event: false },
        ],
        4,
      ),
    ).toEqual({ time: 8, observed: false })
    expect(costToFirstEvent([{ cost: 1, event: false }])).toEqual({
      time: Number.POSITIVE_INFINITY,
      observed: false,
    })
  })

  it('orders a pair only where the data decide the order', () => {
    const contrast = censoredPairedContrast(
      [
        { time: 5, observed: true },
        { time: 5, observed: false },
        { time: 2, observed: false },
        { time: 2, observed: false },
        { time: 1, observed: true },
      ],
      [
        { time: 3, observed: true },
        { time: 5, observed: true },
        { time: 3, observed: true },
        { time: 9, observed: false },
        { time: 1, observed: false },
      ],
    )
    // Unit 3: the control stopped at 2 and the treatment answered at 3, so the
    // control may still have been first. Unit 4: neither answered.
    expect(contrast).toMatchObject({ n: 5, wins: 2, losses: 1, unordered: 2 })
    expect(contrast.netWinRate).toBeCloseTo(0.2, 12)
    expect(contrast.censoredFraction).toBeCloseTo(0.5, 12)
  })

  /** Exponential costs with rate `hazard`, censored at the horizon that censors `share` of a rate-1 arm. */
  const arm = (random: () => number, pairs: number, share: number, hazard: number) =>
    Array.from({ length: pairs }, (): CensoredObservation => {
      const horizon = -Math.log(share)
      const cost = -Math.log(Math.max(random(), 1e-12)) / hazard
      return cost <= horizon ? { time: cost, observed: true } : { time: horizon, observed: false }
    })

  it.each([0.3, 0.45, 0.6])(
    'keeps its level under a true null with %f of observations censored',
    (share) => {
      const replicates = 4000
      const random = mulberry32(Math.round(share * 1000))
      let rejections = 0
      let censored = 0
      for (let replicate = 0; replicate < replicates; replicate++) {
        const contrast = censoredPairedContrast(
          arm(random, 40, share, 1),
          arm(random, 40, share, 1),
        )
        censored += contrast.censoredFraction
        if (contrast.pValue <= ALPHA) rejections += 1
      }
      console.log(
        `censored paired contrast null: ${rejections / replicates} rejected at ${censored / replicates} censored`,
      )
      expect(censored / replicates).toBeCloseTo(share, 1)
      expect(rejections / replicates).toBeLessThanOrEqual(
        ALPHA + simulationError(ALPHA, replicates),
      )
    },
  )
})

describe('seeded simulation: the censored cost outcome', () => {
  const CAP = 2
  const UNITS = 40
  const outcome = {
    kind: 'cost-to-first-correct',
    correctAt: 1,
    meter: 'usd',
    capPerCell: CAP,
    minimumEffect: 0.35,
  } as const
  // On selection the child is first on 4 units, the root on 1, and 3 are
  // unordered, which gives the plan an order variance of 3.875 / 7.
  const ORDER = [1, 1, 1, 1, -1, 0, 0, 0]
  const answered: SimulatedCell = { score: 1, usd: 1 }
  const burned: SimulatedCell = { score: 0, usd: CAP }
  const world: WorldInput = {
    searchId: 'simulated-cost',
    arms: 1,
    selectionUnits: 8,
    testUnits: UNITS,
    claimForm: { outcome },
    selection: (arm, unit) => {
      const order = ORDER[unit] as number
      return (arm === 1 ? order === 1 : order === -1) ? answered : burned
    },
  }
  const read = (claim: SearchClaim) => {
    const censored = (claim.censoring ?? []).reduce((sum, entry) => sum + entry.censored, 0)
    const units = (claim.censoring ?? []).reduce((sum, entry) => sum + entry.units, 0)
    return { shipped: claim.decision === 'ship', censoredFraction: censored / units }
  }
  const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length

  it.each([0.3, 0.45, 0.6])(
    'keeps its level when both nodes are the same and %f of units are censored',
    async (share) => {
      const replicates = 600
      // Each run answers correctly at a cost under the cap with probability
      // 1 - share, and otherwise runs past the cap without an answer.
      const { plan, readings } = await simulate({
        world: { ...world, searchId: `simulated-cost-null-${share}` },
        replicates,
        seed: 4000 + Math.round(share * 100),
        test: (random) => () =>
          random() < 1 - share
            ? { score: 1, usd: 0.5 + 1.4 * random() }
            : { score: 0, usd: CAP + 1 },
        read,
      })
      expect(plan.form).toBe('decision')
      expect(plan.estimator).toEqual({ kind: 'binary', scale: 1 })
      const censored = mean(readings.map((reading) => reading.censoredFraction))
      const falseShips = rate(readings.map((reading) => reading.shipped))
      console.log(
        `cost null: false ships ${falseShips} at ${censored} censored over ${replicates} replicates`,
      )
      expect(Math.abs(censored - share)).toBeLessThan(0.03)
      expect(falseShips).toBeLessThanOrEqual(ALPHA + simulationError(ALPHA, replicates))
    },
    600_000,
  )

  it('keeps its level when one node fails cheaply and the other spends the cap failing', async () => {
    // Both answer with probability 0.55 at the same cost law. The child gives
    // up at once when it fails; the root spends the cap. Censored at what each
    // spent, the child's failures would stop before the root's answers and
    // lose no pair, while its answers beat every root failure, so the child
    // would ship as often as not. Censored at the horizon both share, a unit
    // both fail is unordered and the two nodes are exchangeable again.
    const replicates = 600
    const { readings } = await simulate({
      world: { ...world, searchId: 'simulated-cost-cheap-failure' },
      replicates,
      seed: 4500,
      test: (random) => (arm) =>
        random() < 0.55
          ? { score: 1, usd: 0.5 + 1.4 * random() }
          : { score: 0, usd: arm === 1 ? 0.05 : CAP },
      read,
    })
    const falseShips = rate(readings.map((reading) => reading.shipped))
    console.log(`cost null with a cheap failure: false ships ${falseShips}`)
    expect(falseShips).toBeLessThanOrEqual(ALPHA + simulationError(ALPHA, replicates))
  }, 600_000)

  it('reaches its planned power at the registered net share of units', async () => {
    // The plan's alternative from the selection order variance v = 3.875 / 7:
    // losses v / 2 - effect / 2, wins losses + effect, the rest unordered.
    const replicates = 800
    const variance = 3.875 / 7
    const loss = variance / 2 - outcome.minimumEffect / 2
    const win = loss + outcome.minimumEffect
    const { plan, readings } = await simulate({
      world,
      replicates,
      seed: 5000,
      test: (random) => {
        const units = Array.from({ length: UNITS }, () => {
          const draw = random()
          const first: SimulatedCell = { score: 1, usd: 0.5 + random() }
          // The slower side answers later on 7 units in 10 and burns the cap on the rest.
          const later: SimulatedCell =
            random() < 0.7
              ? { score: 1, usd: (first.usd as number) + 0.1 + 0.3 * random() }
              : burned
          if (draw < win) return [later, first]
          if (draw < win + loss) return [first, later]
          return [burned, burned]
        })
        return (arm, unit) => (units[unit] as SimulatedCell[])[arm] as SimulatedCell
      },
      read,
    })
    const power = plan.power
    if (!('adequate' in power)) throw new Error('the plan has no power figure')
    expect(power.pooledVariance).toBeCloseTo(variance, 10)
    expect(power.minimumEffect).toBe(outcome.minimumEffect)
    const observed = rate(readings.map((reading) => reading.shipped))
    const censored = mean(readings.map((reading) => reading.censoredFraction))
    console.log(
      `cost power: planned ${power.powerAtMinimumEffect} observed ${observed} at ${censored} censored`,
    )
    expect(power.adequate).toBe(true)
    expect(censored).toBeGreaterThan(0.3)
    expect(censored).toBeLessThan(0.6)
    expect(Math.abs(observed - power.powerAtMinimumEffect)).toBeLessThan(POWER_TOLERANCE)
  }, 600_000)
})

describe('seeded simulation: the interval an estimate reports', () => {
  // A per-unit improvement normal with mean 0.15 and sd 0.5: too noisy for
  // a minimum effect of 0.1 to reach its power, so the claim reports an
  // estimate. Its Student-t interval at the claim confidence of 0.95 holds
  // the true improvement 95 times in 100 at any number of units; a percentile
  // bootstrap holds it about 90 times at 8.
  const MEAN = 0.15
  const SD = 0.5
  const c = Math.sqrt(7 / 8)
  const world = (units: number): WorldInput => ({
    searchId: `simulated-estimate-${units}`,
    arms: 1,
    selectionUnits: 8,
    testUnits: units,
    minimumEffect: 0.1,
    selection: (arm, unit) => ({
      score: arm === 0 ? 0.5 : 0.5 + MEAN + SD * c * (unit % 2 === 0 ? 1 : -1),
    }),
  })

  it.each([8, 20])(
    'covers the true improvement at its confidence on %i test units',
    async (units) => {
      const replicates = 800
      const { plan, readings } = await simulate({
        world: world(units),
        replicates,
        seed: 9000 + units,
        test: (random) => (arm, unit) => {
          const level = 0.5 + 0.2 * Math.sin(unit)
          return { score: arm === 0 ? level : level + MEAN + SD * normal(random) }
        },
        read: (claim) => {
          const test = claim.finalists[0]?.test
          if (!test) throw new Error('the estimate has no interval')
          return {
            covered: test.interval[0] <= MEAN && MEAN <= test.interval[1],
            form: test.form,
            method: test.method,
            confidence: test.confidence,
            held: claim.decision === 'hold' && claim.form === 'estimate',
          }
        },
      })
      expect(plan.form).toBe('estimate')
      expect(plan.family).toBe(1)
      expect(readings.every((reading) => reading.held && reading.form === 'estimate')).toBe(true)
      expect(readings.every((reading) => reading.method === 'student-t')).toBe(true)
      expect(readings[0]?.confidence).toBeCloseTo(0.95, 12)
      const coverage = rate(readings.map((reading) => reading.covered))
      console.log(`estimate coverage on ${units} units: ${coverage} over ${replicates} replicates`)
      const error = simulationError(0.95, replicates)
      expect(coverage).toBeGreaterThanOrEqual(0.95 - error)
      expect(coverage).toBeLessThanOrEqual(0.95 + error)
    },
    600_000,
  )
})

describe('seeded simulation: judge error from plants', () => {
  // The finalist clearly beats the root on every replicate; what varies is
  // which known-wrong plants a judge with a planted false-accept rate lets
  // through. The judge is pinned, so its verdict on a plant is fixed for the
  // replicate, and the root and the finalist grade the same plants per unit.
  const UNITS = 24
  const world: WorldInput = {
    searchId: 'simulated-judge',
    arms: 1,
    selectionUnits: 8,
    testUnits: UNITS,
    claimForm: { judgeError: { maxFalseAcceptanceRate: 0.05 } },
    selection: (arm, unit) => ({
      score: arm === 0 ? 0.3 + 0.01 * (unit % 3) : 0.9 + 0.01 * (unit % 4),
    }),
  }

  async function replicate(falseAccept: number, seed: number) {
    const simulated = await openWorld(world)
    const plan = planSearchClaim(await simulated.recorder.state(), {
      stopReason: 'converged',
      reps: 1,
      affordable: () => true,
    })
    const random = mulberry32(seed)
    const accepts = new Map<string, boolean>()
    const records: JudgePlantRecord[] = []
    for (let unit = 0; unit < UNITS; unit++) {
      const graded = await gradeWithPlants({
        realItemId: `real-x${unit}`,
        plants: plantsFor(`x${unit}`),
        seed: seedOf(`${seed}:x${unit}`),
        grade: (itemId) => {
          if (itemId.startsWith('plant-equivalent')) return 1
          if (!itemId.startsWith('plant-wrong')) return 1
          if (!accepts.has(itemId)) accepts.set(itemId, random() < falseAccept)
          return accepts.get(itemId) ? 1 : 0
        },
      })
      records.push(graded.record)
    }
    const { claim } = await runClaim(simulated, plan, (arm, unit) => ({
      score: arm === 0 ? 0.3 + 0.01 * (unit % 3) : 0.9 + 0.01 * (unit % 4),
      judgePlants: records[unit],
    }))
    const root = claim.judgeError?.find((entry) => entry.nodeId === simulated.root)
    if (!root) throw new Error('the claim reports no judge error for the root')
    return { claim, root }
  }

  it('measures a planted 20 percent false-accept rate as such and blocks every ship', async () => {
    const replicates = 300
    const rates: number[] = []
    const covered: boolean[] = []
    let level = 0
    for (let index = 0; index < replicates; index++) {
      const { claim, root } = await replicate(0.2, 11_000 + index)
      level = root.intervalConfidence
      const accepted = root.falseAcceptance
      expect(accepted).toMatchObject({ plants: 5 * UNITS, undecided: 0, limit: 0.05 })
      expect(accepted.verdict).not.toBe('pass')
      expect(claim.finalists[0]?.promote).toBe(true)
      expect(claim.decision).toBe('hold')
      rates.push(accepted.rate as number)
      const [low, high] = accepted.interval as [number, number]
      covered.push(low <= 0.2 && 0.2 <= high)
      if (index === 0) {
        expect(claim.reason).toMatch(/cannot ship: the judge of .* known-wrong plants/)
      }
    }
    const measured = rates.reduce((sum, value) => sum + value, 0) / replicates
    const coverage = rate(covered)
    console.log(
      `judge error: planted 0.2, measured ${measured}, interval coverage ${coverage} at ${level}`,
    )
    // The mean of 300 rates over 120 distinct plants each.
    expect(Math.abs(measured - 0.2)).toBeLessThan(
      3 * Math.sqrt((0.2 * 0.8) / (5 * UNITS * replicates)),
    )
    expect(coverage).toBeGreaterThanOrEqual(level - simulationError(level, replicates))
  }, 600_000)

  it('ships every replicate when the judge rejects every wrong plant', async () => {
    for (let index = 0; index < 40; index++) {
      const { claim, root } = await replicate(0, 12_000 + index)
      expect(root.falseAcceptance).toMatchObject({ errors: 0, rate: 0, verdict: 'pass' })
      expect(claim.decision).toBe('ship')
    }
  }, 600_000)
})
