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
  POWER_TOLERANCE,
  rate,
  simulate,
  type WorldInput,
} from './search-claim-forms-world'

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
