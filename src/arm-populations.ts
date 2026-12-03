import type { FindingTreatment } from './analyst/finding-composition'
import { findingTreatmentSchema } from './analyst/finding-composition'
import type { PairedArmRow } from './paired-arms'
import { wilson } from './statistics/paired-binary'

/**
 * Three readings of one arm, in a fixed order of authority:
 *   - as assigned is primary. Every assigned cell counts, whatever was built
 *     in it. Dropping the cells where a design did not form compares the
 *     survivors of two different filters, so no claim rests on anything else.
 *   - the formation rate is an outcome of the arm, reported beside its score:
 *     how often the assigned design was the design that ran.
 *   - as formed is secondary. It describes the cells that formed and is never
 *     the basis of a comparison between arms.
 */
export const ARM_POPULATIONS = { primary: 'as-assigned', secondary: 'as-formed' } as const

/** Whether one cell built what its design declares, for one invariant or for all of them. */
export type FormationState = 'formed' | 'not-formed' | 'unknown'

/**
 * A cell's formation verdict. `formed` is the conjunction over the design's
 * invariants; `invariants` keeps each one's state so a rate can be read per
 * invariant.
 */
export interface ArmFormationVerdict {
  formed: boolean | null
  reason?: string
  invariants?: Record<string, FormationState>
}

export interface ArmFormationCounts {
  formed: number
  notFormed: number
  unknown: number
}

/** How often an arm's assigned design formed, over every assigned cell. */
export interface ArmFormationRate extends ArmFormationCounts {
  assigned: number
  /** Formed ÷ assigned. Null unless every assigned cell's formation is decided. */
  rate: number | null
  /** The rate if every undecided cell had not formed, and if every one had. */
  bounds: { lower: number; upper: number }
  /**
   * Interval for the rate over assigned cells that holds whatever decided
   * which cells are undecided: the Wilson lower limit with undecided cells
   * counted as not formed, and the upper limit with them counted as formed.
   */
  interval: { lower: number; upper: number; confidence: number }
  /** The same counts for each invariant any observed cell reports. */
  byInvariant: Record<string, ArmFormationCounts>
}

/** Default level of the formation-rate interval; `formationConfidence` overrides it. */
export const DEFAULT_FORMATION_CONFIDENCE = 0.95

/** Expected seed identities must be supplied independently of completed observations. */
export interface ArmAssignment {
  pairKey: string
  repKey?: string
  arm: string
  treatment?: FindingTreatment[]
}
export interface ArmPopulationSummary {
  n: number
  passed: number
  failed: number
  missingOutcomes: number
  /** Unknown unless every unit's outcome was observed; missing is never a failed check. */
  passRate: number | null
  metrics: Record<string, { n: number; missing: number; sum: number | null; mean: number | null }>
}
export interface ArmPopulationReading {
  arm: string
  assignments: ArmAssignment[]
  missingObservations: number
  formation: ArmFormationCounts
  /** The arm's formation as an outcome, over every assigned cell. */
  formationRate: ArmFormationRate
  /** Primary: every assigned cell. */
  asAssigned: ArmPopulationSummary
  /** Secondary: the cells whose design formed. */
  asFormed: ArmPopulationSummary
}

const keyOf = (row: ArmAssignment): string =>
  JSON.stringify([row.arm, row.pairKey, row.repKey ?? null])
function checkIdentity(row: ArmAssignment): void {
  for (const value of [row.arm, row.pairKey, ...(row.repKey === undefined ? [] : [row.repKey])]) {
    if (typeof value !== 'string' || !value.trim())
      throw new TypeError('Arm assignments require nonempty identities')
  }
  if (row.treatment !== undefined) {
    if (!Array.isArray(row.treatment)) throw new TypeError('Arm treatment must be an array')
    for (const value of row.treatment) findingTreatmentSchema.parse(value)
    if (new Set(row.treatment.map((t) => t.id)).size !== row.treatment.length)
      throw new TypeError('Duplicate arm treatment id')
  }
}
function checkObservation(row: PairedArmRow): void {
  checkIdentity(row)
  if (row.pass != null && typeof row.pass !== 'boolean')
    throw new TypeError('Invalid arm pass value')
  if (row.formation !== undefined) {
    if (row.formation === null || typeof row.formation !== 'object')
      throw new TypeError('Invalid formation verdict')
    if (row.formation.formed !== null && typeof row.formation.formed !== 'boolean')
      throw new TypeError('Invalid formation state')
    if (row.formation.reason !== undefined && typeof row.formation.reason !== 'string')
      throw new TypeError('Invalid formation reason')
    const invariants = (row.formation as ArmFormationVerdict).invariants
    if (invariants !== undefined) {
      if (invariants === null || typeof invariants !== 'object' || Array.isArray(invariants))
        throw new TypeError('Invalid formation invariants')
      for (const state of Object.values(invariants))
        if (state !== 'formed' && state !== 'not-formed' && state !== 'unknown')
          throw new TypeError('Invalid invariant formation state')
    }
  }
  for (const value of Object.values(row.metrics ?? {})) {
    if (value !== null && !Number.isFinite(value)) throw new TypeError('Non-finite arm metric')
  }
}

/** One roster join serves comparison and both denominators; no outcomes are inferred from formation. */
export function prepareArmPopulations(
  observations: readonly PairedArmRow[],
  assignments: readonly ArmAssignment[],
  options: {
    baselineArm: string
    treatmentArm: string
    metricNames?: string[]
    /** Level of each arm's formation-rate interval. Default `DEFAULT_FORMATION_CONFIDENCE`. */
    formationConfidence?: number
  },
): { rows: PairedArmRow[]; readings: ArmPopulationReading[] } {
  const arms = [options.baselineArm, options.treatmentArm]
  const roster = new Map<string, ArmAssignment>()
  for (const entry of assignments) {
    if (!arms.includes(entry.arm)) continue
    checkIdentity(entry)
    const key = keyOf(entry)
    if (roster.has(key)) throw new TypeError('Duplicate arm assignment')
    roster.set(key, structuredClone(entry))
  }
  for (const arm of arms)
    if (![...roster.values()].some((r) => r.arm === arm))
      throw new TypeError(`No assignment roster for arm '${arm}'`)
  const actual = new Map<string, PairedArmRow>()
  for (const row of observations) {
    if (!arms.includes(row.arm)) continue
    checkObservation(row)
    const key = keyOf(row)
    if (!roster.has(key)) throw new TypeError('Observed seed is outside the assignment roster')
    if (actual.has(key)) throw new TypeError('Duplicate arm observation')
    actual.set(key, row)
  }
  const ordered = [...roster.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  // Placeholder rows carry identities only. They never manufacture pass, metrics or formation.
  const rows = ordered.map(([key, entry]) => actual.get(key) ?? entry)
  const metricNames =
    options.metricNames ??
    [...new Set([...actual.values()].flatMap((r) => Object.keys(r.metrics ?? {})))].sort()
  const readings = arms.map((arm) => {
    const declared = ordered.filter(([, r]) => r.arm === arm)
    const asAssigned = declared.map(([key]) => actual.get(key))
    const asFormed = asAssigned.filter(
      (row): row is PairedArmRow => row?.formation?.formed === true,
    )
    const formation = {
      formed: asFormed.length,
      notFormed: asAssigned.filter((r) => r?.formation?.formed === false).length,
      unknown: asAssigned.filter((r) => r?.formation?.formed == null).length,
    }
    return {
      arm,
      assignments: declared.map(([, r]) => r),
      missingObservations: asAssigned.filter((r) => r === undefined).length,
      formation,
      formationRate: formationRate(
        formation,
        asAssigned.map((row) => (row?.formation as ArmFormationVerdict | undefined)?.invariants),
        options.formationConfidence ?? DEFAULT_FORMATION_CONFIDENCE,
      ),
      asAssigned: summarize(asAssigned, metricNames),
      asFormed: summarize(asFormed, metricNames),
    }
  })
  return { rows, readings }
}

/**
 * One arm's formation rate over its assigned cells. A cell with no observation
 * or no verdict is undecided for every invariant: it is never read as formed
 * and never dropped from the denominator.
 */
export function formationRate(
  counts: ArmFormationCounts,
  invariantsByCell: readonly (Record<string, FormationState> | undefined)[] = [],
  confidence: number = DEFAULT_FORMATION_CONFIDENCE,
): ArmFormationRate {
  const assigned = counts.formed + counts.notFormed + counts.unknown
  const names = [...new Set(invariantsByCell.flatMap((cell) => Object.keys(cell ?? {})))].sort()
  const byInvariant = Object.fromEntries(
    names.map((name) => {
      const states = invariantsByCell.map((cell) => cell?.[name] ?? 'unknown')
      const formed = states.filter((state) => state === 'formed').length
      const notFormed = states.filter((state) => state === 'not-formed').length
      return [
        name,
        { formed, notFormed, unknown: Math.max(assigned, states.length) - formed - notFormed },
      ]
    }),
  )
  return {
    ...counts,
    assigned,
    rate: assigned > 0 && counts.unknown === 0 ? counts.formed / assigned : null,
    bounds:
      assigned === 0
        ? { lower: 0, upper: 1 }
        : { lower: counts.formed / assigned, upper: (counts.formed + counts.unknown) / assigned },
    interval: {
      lower: wilson(counts.formed, assigned, confidence).lower,
      upper: wilson(counts.formed + counts.unknown, assigned, confidence).upper,
      confidence,
    },
    byInvariant,
  }
}

function summarize(
  rows: readonly (PairedArmRow | undefined)[],
  names: readonly string[],
): ArmPopulationSummary {
  const passed = rows.filter((r) => r?.pass === true).length
  const failed = rows.filter((r) => r?.pass === false).length
  const missingOutcomes = rows.length - passed - failed
  const metrics = Object.fromEntries(
    names.map((name) => {
      const values = rows.map((r) => r?.metrics?.[name]).filter((x): x is number => x != null)
      const sum = values.length ? values.reduce((s, v) => s + v, 0) : null
      return [
        name,
        {
          n: values.length,
          missing: rows.length - values.length,
          sum,
          mean: sum === null ? null : sum / values.length,
        },
      ]
    }),
  )
  return {
    n: rows.length,
    passed,
    failed,
    missingOutcomes,
    passRate: rows.length && !missingOutcomes ? passed / rows.length : null,
    metrics,
  }
}
