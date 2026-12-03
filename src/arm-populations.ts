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

/** One assigned cell's formation, with the independent unit it belongs to. */
export interface ArmFormationCell {
  /**
   * The independent unit behind the cell, such as its task. Cells of one unit
   * are not independent trials: whether a design forms depends on the task.
   */
  unit: string
  state: FormationState
  invariants?: Record<string, FormationState>
}

/** How often an arm's assigned design formed, over every assigned cell. */
export interface ArmFormationRate extends ArmFormationCounts {
  assigned: number
  /** Formed ÷ assigned. Null unless every assigned cell's formation is decided. */
  rate: number | null
  /** The rate if every undecided cell had not formed, and if every one had. */
  bounds: { lower: number; upper: number }
  /**
   * Interval for the rate over assigned cells. It holds whatever decided which
   * cells are undecided: the lower limit counts them as not formed, the upper
   * limit as formed. It holds whatever ties the cells of one unit together:
   * the trials are `effectiveCells`, the assigned cells counted as if each
   * unit's cells formed or failed together, which is the number of units when
   * every unit holds the same number of cells. Each limit is the Wilson limit
   * at whole counts, rounded toward the wider interval. With one cell per unit
   * it is the Wilson interval over cells.
   */
  interval: {
    lower: number
    upper: number
    confidence: number
    /** Distinct independent units among the assigned cells. */
    units: number
    /** (Σ cells per unit)² ÷ Σ (cells per unit)², rounded down. */
    effectiveCells: number
  }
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
    const invariants = row.formation.invariants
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
    // The pair key is the independent unit: reps of one pair key are cells of one unit.
    const rate = formationRate(
      declared.map(([key, entry]): ArmFormationCell => {
        const verdict = actual.get(key)?.formation
        return {
          unit: entry.pairKey,
          state:
            verdict?.formed === true
              ? 'formed'
              : verdict?.formed === false
                ? 'not-formed'
                : 'unknown',
          ...(verdict?.invariants === undefined ? {} : { invariants: verdict.invariants }),
        }
      }),
      options.formationConfidence ?? DEFAULT_FORMATION_CONFIDENCE,
    )
    return {
      arm,
      assignments: declared.map(([, r]) => r),
      missingObservations: asAssigned.filter((r) => r === undefined).length,
      formation: { formed: rate.formed, notFormed: rate.notFormed, unknown: rate.unknown },
      formationRate: rate,
      asAssigned: summarize(asAssigned, metricNames),
      asFormed: summarize(asFormed, metricNames),
    }
  })
  return { rows, readings }
}

/**
 * One arm's formation rate over its assigned cells. A cell with no observation
 * or no verdict is undecided, for the design and for every invariant: it is
 * never read as formed and never dropped from the denominator.
 */
export function formationRate(
  cells: readonly ArmFormationCell[],
  confidence: number = DEFAULT_FORMATION_CONFIDENCE,
): ArmFormationRate {
  const count = (states: readonly FormationState[]): ArmFormationCounts => ({
    formed: states.filter((state) => state === 'formed').length,
    notFormed: states.filter((state) => state === 'not-formed').length,
    unknown: states.filter((state) => state === 'unknown').length,
  })
  const counts = count(cells.map((cell) => cell.state))
  const assigned = cells.length
  const names = [...new Set(cells.flatMap((cell) => Object.keys(cell.invariants ?? {})))].sort()
  const byInvariant = Object.fromEntries(
    names.map((name) => [name, count(cells.map((cell) => cell.invariants?.[name] ?? 'unknown'))]),
  )
  const cellsPerUnit = new Map<string, number>()
  for (const cell of cells) cellsPerUnit.set(cell.unit, (cellsPerUnit.get(cell.unit) ?? 0) + 1)
  const squares = [...cellsPerUnit.values()].reduce((sum, size) => sum + size * size, 0)
  const effectiveCells = assigned === 0 ? 0 : Math.floor((assigned * assigned) / squares)
  // Whole counts at the effective size: successes rounded down for the lower limit, up for the upper.
  const scaled = (successes: number) =>
    assigned === 0 ? 0 : (successes * effectiveCells) / assigned
  return {
    ...counts,
    assigned,
    rate: assigned > 0 && counts.unknown === 0 ? counts.formed / assigned : null,
    bounds:
      assigned === 0
        ? { lower: 0, upper: 1 }
        : { lower: counts.formed / assigned, upper: (counts.formed + counts.unknown) / assigned },
    interval: {
      lower: wilson(Math.floor(scaled(counts.formed)), effectiveCells, confidence).lower,
      upper: wilson(Math.ceil(scaled(counts.formed + counts.unknown)), effectiveCells, confidence)
        .upper,
      confidence,
      units: cellsPerUnit.size,
      effectiveCells,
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
