/**
 * `runHarnessAblation`: which pieces of harness structure can go?
 *
 * The caller declares the removable components of one profile (a prompt section, a tool, a
 * sub-agent policy, an effort level, a budget), each as a function that returns the profile
 * without it. The preset builds the full profile, one leave-one-out variant per component and an
 * all-off variant, and runs them through `runProfileMatrix` on the same scenarios, seed and
 * repetitions. Repetition r of a scenario runs with the same cell seed in every variant, so the
 * variants differ only in the structure removed.
 *
 * Each variant is paired with the full profile cell by cell (`pairCandidateRunRecords`). Repetitions and
 * related scenarios are averaged within their independent unit, and the paired score and the
 * paired cost on the chosen axis go to `decideStructureRemoval`, which owns the verdict. Every
 * axis (score, dollars, tokens, seconds) is also reported as a removed-minus-full interval.
 */

import { type AgentProfile, agentProfileHash, agentProfileId } from '../../agent-profile'
import { ValidationError } from '../../errors'
import { pairCandidateRunRecords } from '../../paired-arms'
import {
  decidePairedPromotion,
  decideStructureRemoval,
  type StructureRemovalDecision,
  type StructureRemovalUnit,
  type StructureRemovalVerdict,
} from '../../paired-promotion-decision'
import { type RunRecord, runTaskScore } from '../../run-record'
import { mean } from '../../statistics/mean'
import type { Scenario } from '../types'
import {
  meanOfKnown,
  PROFILE_MATRIX_COST_AXES,
  type ProfileMatrixCostAxis,
  runResourceReadings,
} from './profile-matrix-analysis'
import {
  type RunProfileMatrixOptions,
  type RunProfileMatrixResult,
  runProfileMatrix,
} from './run-profile-matrix'

/** One removable piece of a profile's structure. */
export interface HarnessComponent {
  /** Unique name, used as this component's factor label in every variant. */
  name: string
  /** What the structure is, for the report: `prompt-section`, `tool`, `subagent-policy`,
   *  `effort`, `budget`, or the caller's own word. */
  kind: string
  /**
   * The profile without this component. It must change the profile, and it must also apply
   * to a profile other components were already removed from: the all-off variant applies
   * every removal in declared order. It receives a copy and may return a new object.
   */
  remove: (profile: AgentProfile) => AgentProfile
}

export interface RunHarnessAblationOptions<TScenario extends Scenario, TArtifact>
  extends Omit<
    RunProfileMatrixOptions<TScenario, TArtifact>,
    'profiles' | 'rowFilter' | 'matrixId'
  > {
  /** The full profile, with every component present. */
  profile: AgentProfile
  /** Components to remove, one at a time and all together. At least one. */
  components: readonly HarnessComponent[]
  /** Largest score loss, in the judges' native units, that still counts as the score holding. */
  margin: number
  /** The cost axis the verdict trades the score against. Default `'usd'`. */
  decideOn?: ProfileMatrixCostAxis
  /** Run the variant with every component removed. Default true; skipped with one component. */
  allOff?: boolean
  /** Independent unit per scenario id; default one unit per scenario. Repetitions never add units. */
  independentUnitByScenarioId?: ReadonlyMap<string, string>
  /** Family confidence over every verdict. Default 0.95. */
  confidence?: number
  /** `'bonferroni'` (default) splits the family's error rate evenly across the variants tested,
   *  so one lucky interval among many components cannot read as a removal; `'none'` decides
   *  each variant at `confidence`. */
  multiplicity?: 'bonferroni' | 'none'
  /** Caller-required independent units per decision, on top of the estimator's minimum. */
  minPairs?: number
  /** Declared pass/fail support of the score, when every cell is pass/fail at this scale. */
  binaryScale?: number
  /** Declare the score continuous. */
  continuous?: boolean
  /** Bootstrap resamples. */
  resamples?: number
  /** Repetitions per (variant, scenario). Default 2. */
  reps?: number
}

/** A removed-minus-full reading on one axis, over the paired units. */
export interface HarnessAblationReading {
  /** Units with a reading on both sides. */
  n: number
  /** Units missing a reading on either side. */
  missing: number
  /** Null when no unit has a reading on both sides. */
  estimate: number | null
  low: number | null
  high: number | null
}

export interface HarnessAblationVariant {
  /** Component names removed in this variant. */
  removed: string[]
  profileId: string
  /** Every component's factor level in this variant. */
  factors: Record<string, 'on' | 'off'>
  verdict: StructureRemovalVerdict
  decision: StructureRemovalDecision
  /** Removed minus full on every axis. */
  delta: { score: HarnessAblationReading } & Record<ProfileMatrixCostAxis, HarnessAblationReading>
}

export interface HarnessComponentAblation extends HarnessAblationVariant {
  component: string
  kind: string
}

export interface HarnessAblationResult<TArtifact, TScenario extends Scenario> {
  fullProfileId: string
  margin: number
  decideOn: ProfileMatrixCostAxis
  /** The confidence each verdict was decided at, after the multiplicity adjustment. */
  confidence: number
  /** One entry per component, in declared order: the leave-one-out variant against the full profile. */
  components: HarnessComponentAblation[]
  /** Every component removed at once against the full profile; null when not run. */
  allOff: HarnessAblationVariant | null
  /** Factor levels per profile id, the shape `analyzeProfileMatrix` takes as `factors`. */
  factors: Record<string, Record<string, 'on' | 'off'>>
  matrix: RunProfileMatrixResult<TArtifact, TScenario>
}

/**
 * Run a leave-one-out and all-off ablation of a profile's declared components and decide, for
 * each, `remove`, `keep` or `inconclusive` from the paired score and the paired cost.
 *
 * Throws `ValidationError` before any cell runs when a component is unnamed, repeated, changes
 * nothing, removes the same structure as another, or cannot compose with the others.
 */
export async function runHarnessAblation<TScenario extends Scenario, TArtifact>(
  options: RunHarnessAblationOptions<TScenario, TArtifact>,
): Promise<HarnessAblationResult<TArtifact, TScenario>> {
  const {
    profile,
    components,
    margin,
    decideOn = 'usd',
    allOff: allOffRequested = true,
    independentUnitByScenarioId,
    confidence: familyConfidence = 0.95,
    multiplicity = 'bonferroni',
    minPairs,
    binaryScale,
    continuous,
    resamples,
    reps = 2,
    ...matrixOptions
  } = options
  const invalid = (message: string): never => {
    throw new ValidationError(`runHarnessAblation: ${message}`)
  }
  if (components.length === 0) invalid('declare at least one component')
  if (!Number.isFinite(margin) || margin < 0) {
    invalid(`margin must be finite and non-negative, got ${margin}`)
  }
  if (!PROFILE_MATRIX_COST_AXES.includes(decideOn)) {
    invalid(`decideOn must be one of ${PROFILE_MATRIX_COST_AXES.join(', ')}`)
  }
  if (!(familyConfidence > 0 && familyConfidence < 1)) {
    invalid(`confidence must be in (0, 1), got ${familyConfidence}`)
  }
  const names = new Set<string>()
  for (const component of components) {
    if (typeof component.name !== 'string' || component.name.trim() === '') {
      invalid('every component needs a name')
    }
    if (component.name.trim() !== component.name) {
      invalid(`component name '${component.name}' has surrounding whitespace`)
    }
    if (names.has(component.name)) invalid(`component '${component.name}' is declared twice`)
    names.add(component.name)
    if (typeof component.kind !== 'string' || component.kind.trim() === '') {
      invalid(`component '${component.name}' needs a kind`)
    }
  }
  const unitOf = (scenarioId: string): string => {
    if (independentUnitByScenarioId === undefined) return scenarioId
    const unit = independentUnitByScenarioId.get(scenarioId)
    if (typeof unit !== 'string' || unit.length === 0 || unit.trim() !== unit) {
      return invalid(`scenario '${scenarioId}' has no independent unit`)
    }
    return unit
  }
  for (const scenario of matrixOptions.scenarios) unitOf(scenario.id)

  // Every variant is built and checked before any cell runs.
  const fullHash = agentProfileHash(profile)
  const baseName = profile.name ?? 'agent'
  const strip = (from: AgentProfile, component: HarnessComponent): AgentProfile => {
    try {
      return component.remove(structuredClone(from))
    } catch (error) {
      return invalid(
        `component '${component.name}' could not be removed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  const seenHashes = new Map<string, string>([[fullHash, 'the full profile']])
  const variant = (removed: string[], stripped: AgentProfile, label: string): AgentProfile => {
    const hash = agentProfileHash(stripped)
    const same = seenHashes.get(hash)
    if (same !== undefined) invalid(`${label} leaves the same profile as ${same}`)
    seenHashes.set(hash, label)
    return { ...stripped, name: `${baseName}/without-${removed.join('+')}` }
  }
  const leaveOneOut = components.map((component) =>
    variant([component.name], strip(profile, component), `removing '${component.name}'`),
  )
  const allNames = components.map((component) => component.name)
  const runAllOff = allOffRequested && components.length > 1
  const allOffProfile = runAllOff
    ? variant(
        ['all'],
        components.reduce<AgentProfile>((current, component) => strip(current, component), profile),
        'removing every component',
      )
    : undefined

  const fullId = agentProfileId(profile)
  const levels = (off: readonly string[]): Record<string, 'on' | 'off'> =>
    Object.fromEntries(allNames.map((name) => [name, off.includes(name) ? 'off' : 'on']))
  const factors: Record<string, Record<string, 'on' | 'off'>> = { [fullId]: levels([]) }
  leaveOneOut.forEach((stripped, index) => {
    factors[agentProfileId(stripped)] = levels([allNames[index]!])
  })
  if (allOffProfile) factors[agentProfileId(allOffProfile)] = levels(allNames)

  const matrix = await runProfileMatrix({
    ...matrixOptions,
    reps,
    profiles: [profile, ...leaveOneOut, ...(allOffProfile ? [allOffProfile] : [])],
  })

  const tests = components.length + (allOffProfile ? 1 : 0)
  const confidence =
    multiplicity === 'bonferroni' ? 1 - (1 - familyConfidence) / tests : familyConfidence
  const recordsOf = (profileId: string) =>
    matrix.records.filter((record) => record.candidateId === profileId)
  const fullRecords = recordsOf(fullId)
  const decide = (removed: string[], stripped: AgentProfile): HarnessAblationVariant => {
    const profileId = agentProfileId(stripped)
    const paired = pairedUnits(fullRecords, recordsOf(profileId), unitOf, decideOn)
    const decision = decideStructureRemoval(
      { units: paired.units, unscored: paired.unscored },
      { margin, confidence, minPairs, binaryScale, continuous, resamples },
    )
    const delta = {
      score: {
        n: decision.n,
        missing: 0,
        estimate: decision.score.delta,
        low: decision.score.low,
        high: decision.score.high,
      },
    } as HarnessAblationVariant['delta']
    for (const axis of PROFILE_MATRIX_COST_AXES) {
      delta[axis] = costReading(paired.costs[axis], { confidence, resamples })
    }
    return {
      removed,
      profileId,
      factors: factors[profileId]!,
      verdict: decision.verdict,
      decision,
      delta,
    }
  }

  return {
    fullProfileId: fullId,
    margin,
    decideOn,
    confidence,
    components: components.map((component, index) => ({
      component: component.name,
      kind: component.kind,
      ...decide([component.name], leaveOneOut[index]!),
    })),
    allOff: allOffProfile ? decide(allNames, allOffProfile) : null,
    factors,
    matrix,
  }
}

interface UnitCosts {
  full: number | null
  removed: number | null
}

interface PairedCell {
  full: number
  removed: number
  fullRecord: RunRecord
  removedRecord: RunRecord
}

/**
 * Pair a variant's cells with the full profile's, then average within each independent unit.
 * A cell pair where only one side scored counts against the side without a score; a unit's
 * cost on an axis is null when any of its paired cells lacks that reading.
 */
function pairedUnits(
  fullRecords: readonly RunRecord[],
  removedRecords: readonly RunRecord[],
  unitOf: (scenarioId: string) => string,
  decideOn: ProfileMatrixCostAxis,
): {
  units: StructureRemovalUnit[]
  unscored: { full: number; removed: number }
  costs: Record<ProfileMatrixCostAxis, UnitCosts[]>
} {
  const { pairs, unpairedBaseline, unpairedCandidate } = pairCandidateRunRecords(
    fullRecords,
    removedRecords,
  )
  if (unpairedBaseline.length > 0 || unpairedCandidate.length > 0) {
    throw new ValidationError(
      `runHarnessAblation: ${unpairedBaseline.length + unpairedCandidate.length} cells have no counterpart in the other variant`,
    )
  }
  const unscored = { full: 0, removed: 0 }
  const groups = new Map<string, PairedCell[]>()
  for (const pair of pairs) {
    const full = runTaskScore(pair.baseline)
    const removed = runTaskScore(pair.candidate)
    if (full === undefined || removed === undefined) {
      if (full !== undefined) unscored.removed += 1
      if (removed !== undefined) unscored.full += 1
      continue
    }
    const unit = unitOf(pair.baseline.scenarioId)
    const group = groups.get(unit) ?? []
    group.push({ full, removed, fullRecord: pair.baseline, removedRecord: pair.candidate })
    groups.set(unit, group)
  }
  const unitIds = [...groups.keys()].sort()
  const costs = Object.fromEntries(
    PROFILE_MATRIX_COST_AXES.map((axis) => [
      axis,
      unitIds.map((unit) => {
        const cells = groups.get(unit)!
        return {
          full: meanOfKnown(cells.map((cell) => runResourceReadings(cell.fullRecord)[axis])),
          removed: meanOfKnown(cells.map((cell) => runResourceReadings(cell.removedRecord)[axis])),
        }
      }),
    ]),
  ) as Record<ProfileMatrixCostAxis, UnitCosts[]>
  const units = unitIds.map((unit, index) => {
    const cells = groups.get(unit)!
    return {
      id: unit,
      fullScore: mean(cells.map((cell) => cell.full)),
      removedScore: mean(cells.map((cell) => cell.removed)),
      fullCost: costs[decideOn][index]!.full,
      removedCost: costs[decideOn][index]!.removed,
    }
  })
  return { units, unscored, costs }
}

/** Removed minus full on one cost axis, over the units with a reading on both sides. */
function costReading(
  units: readonly UnitCosts[],
  options: { confidence: number; resamples?: number },
): HarnessAblationReading {
  const measured = units.filter((unit) => unit.full !== null && unit.removed !== null)
  const missing = units.length - measured.length
  if (measured.length === 0) {
    return { n: 0, missing, estimate: null, low: null, high: null }
  }
  const decision = decidePairedPromotion(
    measured.map((unit) => unit.full as number),
    measured.map((unit) => unit.removed as number),
    { ...options, continuous: true },
  )
  return {
    n: measured.length,
    missing,
    estimate: decision.delta,
    low: decision.low,
    high: decision.high,
  }
}
