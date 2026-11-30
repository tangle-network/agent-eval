import { ValidationError } from '../errors'
import { compareCodeUnits } from '../ledger-core/canonical'
import {
  auditEvaluator,
  type EvaluatorAdmissionReport,
  type EvaluatorAuditInput,
  type EvaluatorAuditObservation,
} from '../meta-eval/evaluator-admission'
import { passHatK } from '../statistics/paired-binary'
import { checkRows, passes, pathMeasures, pathOf } from './registry'
import type { ControlKind, MeasurementRow, MeasureSpec, StageRegistry } from './types'

/** Default k for pass^k, the trials every one of which must pass, and the least it accepts. */
export const PASS_ALL_K = { default: 3, floor: 1 } as const

/** Refuses a k that is not a whole number of at least `PASS_ALL_K.floor`. */
export function checkPassAllK(k: number, where: string): void {
  if (!Number.isSafeInteger(k) || k < PASS_ALL_K.floor) {
    throw new ValidationError(
      `${where}: k must be an integer of at least ${PASS_ALL_K.floor}, got ${k}`,
    )
  }
}

/**
 * Each item's trials of a check, and how many passed. A trial is a run and a trial number, so two runs that each
 * measured an item once give it two trials. The rows must be one grader's: one judge, or code.
 */
function trialOutcomes(
  rows: readonly MeasurementRow[],
  measure: MeasureSpec,
): Map<string, { trials: number; passes: number }> {
  const judges = new Set(rows.map((row) => row.judge))
  if (judges.size > 1) {
    throw new ValidationError(
      `${measure.metric}: pass^k reads one grader's rows; these carry ${[...judges].map((j) => j ?? 'code').join(', ')}`,
    )
  }
  const byItem = new Map<string, Map<string, number>>()
  for (const row of rows) {
    const trials = byItem.get(row.item) ?? new Map<string, number>()
    const trial = JSON.stringify([row.run, row.trial])
    if (trials.has(trial)) {
      throw new ValidationError(
        `${measure.metric}: item '${row.item}' has two rows for run '${row.run}' trial ${row.trial}`,
      )
    }
    trials.set(trial, row.value)
    byItem.set(row.item, trials)
  }
  const outcomes = new Map<string, { trials: number; passes: number }>()
  for (const [item, trials] of byItem) {
    let passed = 0
    for (const value of trials.values()) if (passes(measure, value)) passed += 1
    outcomes.set(item, { trials: trials.size, passes: passed })
  }
  return outcomes
}

export interface PassAllK {
  k: number
  /** Mean over complete items of the unbiased pass^k, or null when no item has k trials. */
  value: number | null
  /** Mean over items of the share of their trials that passed, or null with no item. */
  passRate: number | null
  /** Items with at least k trials. */
  complete: number
  /** Items with fewer than k trials: they count toward the pass rate, never toward pass^k. */
  incomplete: string[]
}

/**
 * pass^k beside the pass rate, over one grader's rows of a check: an item counts as solved only when every one of k
 * trials passes.
 */
export function passAllK(
  rows: readonly MeasurementRow[],
  measure: MeasureSpec,
  k: number,
): PassAllK {
  checkPassAllK(k, 'pass^k')
  const outcomes = [...trialOutcomes(rows, measure)]
  const complete = outcomes.filter(([, o]) => o.trials >= k)
  return {
    k,
    value:
      complete.length === 0 ? null : mean(complete.map(([, o]) => passHatK(o.trials, o.passes, k))),
    passRate: outcomes.length === 0 ? null : mean(outcomes.map(([, o]) => o.passes / o.trials)),
    complete: complete.length,
    incomplete: outcomes
      .filter(([, o]) => o.trials < k)
      .map(([item]) => item)
      .sort(compareCodeUnits),
  }
}

export interface ControlCheckResult {
  candidate: string
  kind: ControlKind
  checks: Array<{
    stage: string
    metric: string
    /** Items the control has rows on. */
    items: number
    /** Items on which any row of the control passed the check. */
    passedItems: string[]
    /** The judges that passed the control there; empty for a code check. */
    passedJudges: string[]
    /** Items (with their judges, for a judged check) the candidates were measured on and the control was not. */
    unmeasured: number
  }>
}

/** Whether the path is admitted as a ruler on these rows, and the check that let a control through when it is not. */
export interface ControlCheck {
  status: 'admitted' | 'refused' | 'unproven'
  controls: ControlCheckResult[]
  reasons: string[]
}

/**
 * Runs the path's negative controls against the rows of one split, ruler and harness: every control must fail every
 * check it names on every item, under every judge, with no row passing. One passing row refuses the path as a ruler,
 * and the reason names the control, the check and the judges that passed it. A missing control kind, a check a
 * control has no rows on, or an item (and judge) the candidates were measured on that the control was not leaves the
 * path unproven.
 */
export function checkControls(
  registry: StageRegistry,
  rows: readonly MeasurementRow[],
  pathId: string,
): ControlCheck {
  checkRows(registry, rows)
  const path = pathOf(registry, pathId)
  const own = rows.filter((row) => row.path === path.id)
  const scopes = new Set(own.map((row) => JSON.stringify([row.split, row.ruler, row.harness])))
  if (scopes.size > 1) {
    throw new ValidationError(
      `negative controls of path '${path.id}' are checked on one split, ruler and harness; the rows carry ${scopes.size}`,
    )
  }
  return controlsOn(registry, own, path.id)
}

/** `checkControls` on rows already checked and scoped to one split, ruler and harness of the path. */
export function controlsOn(
  registry: StageRegistry,
  rows: readonly MeasurementRow[],
  pathId: string,
): ControlCheck {
  const path = pathOf(registry, pathId)
  const measures = pathMeasures(registry, path.id)
  const controls = path.controls ?? []
  const controlIds = new Set(controls.map((control) => control.candidate))
  const refused: string[] = []
  const unproven: string[] = []
  for (const kind of ['inert', 'false-claim'] as const) {
    if (!controls.some((control) => control.kind === kind)) {
      unproven.push(`path '${path.id}' declares no ${kind} control`)
    }
  }
  if (controls.length > 0 && !rows.some((row) => controlIds.has(row.candidate))) {
    // No control was run here (a calibration split, say): one reason, not one per check.
    unproven.push(`no negative control of path '${path.id}' has rows here`)
    return {
      status: 'unproven',
      controls: controls.map((control) => ({
        candidate: control.candidate,
        kind: control.kind,
        checks: control.mustFail.map(({ stage, metric }) => ({
          stage,
          metric,
          items: 0,
          passedItems: [],
          passedJudges: [],
          unmeasured: 0,
        })),
      })),
      reasons: unproven,
    }
  }
  const results = controls.map((control) => ({
    candidate: control.candidate,
    kind: control.kind,
    checks: control.mustFail.map(({ stage, metric }) => {
      const found = measures.find((m) => m.stage === stage && m.measure.metric === metric)
      if (!found) throw new ValidationError(`${stage}.${metric} is not a measure on '${path.id}'`)
      const { measure } = found
      const name = `${stage}.${metric}`
      const onCheck = rows.filter((row) => row.stage === stage && row.metric === metric)
      const mine = onCheck.filter((row) => row.candidate === control.candidate)
      // What the candidates were measured on, by item and judge: the control must be measured on all of it.
      const key = (row: MeasurementRow) => JSON.stringify([row.item, row.judge])
      const measuredKeys = new Set(onCheck.filter((row) => !controlIds.has(row.candidate)).map(key))
      const mineKeys = new Set(mine.map(key))
      const unmeasured = [...measuredKeys].filter((k) => !mineKeys.has(k)).length
      const passing = mine.filter((row) => passes(measure, row.value))
      const passedItems = [...new Set(passing.map((row) => row.item))].sort(compareCodeUnits)
      const passedJudges = [
        ...new Set(passing.flatMap((row) => (row.judge === null ? [] : [row.judge]))),
      ].sort(compareCodeUnits)
      const items = new Set(mine.map((row) => row.item)).size
      if (mine.length === 0) {
        unproven.push(`control '${control.candidate}' has no rows on ${name}`)
      } else if (passedItems.length > 0) {
        refused.push(
          `control '${control.candidate}' (${control.kind}) passed ${name} on ${passedItems.length} of ${items} items` +
            (passedJudges.length > 0 ? `, under ${passedJudges.join(', ')}` : ''),
        )
      }
      if (mine.length > 0 && unmeasured > 0) {
        const what = measure.grader === 'judge' ? 'item-judge pairs' : 'items'
        unproven.push(
          `control '${control.candidate}' has no rows on ${unmeasured} of the ${measuredKeys.size} ${what} the candidates were measured on for ${name}`,
        )
      }
      return { stage, metric, items, passedItems, passedJudges, unmeasured }
    }),
  }))
  const status = refused.length > 0 ? 'refused' : unproven.length > 0 ? 'unproven' : 'admitted'
  return { status, controls: results, reasons: [...refused, ...unproven] }
}

/**
 * An item authored with a known verdict for a check: a known-good output it must pass, a known-bad one it must fail.
 * (`/meta-eval`'s `Plant` is a planted flaw for a reviewer; this is a planted output for a grader.)
 */
export interface CalibrationPlant {
  item: string
  expected: 'accept' | 'reject'
  /** Plants derived from one source share a unit and count once. Default: the item. */
  independentUnitId?: string
  /** `development` when the grader's author saw the plant; such units are excluded. Default `fresh`. */
  exposure?: 'fresh' | 'development'
}

/** A check's measured false-pass and false-fail rates for one grader on one path under one ruler, from `auditEvaluator`. */
export interface GraderCalibration {
  path: string
  stage: string
  metric: string
  /** The judge, or null for a code check. */
  judge: string | null
  ruler: string
  /** The candidate id the plants were graded as. */
  candidate: string
  /** ISO 8601 time of the calibration. */
  at: string
  audit: EvaluatorAdmissionReport
}

/**
 * Calibrates one grader of a check on plants graded through the same path into the same ledger, as their own
 * candidate. Each plant trial is one observation: accepted when it passes. A plant with no row is an unknown judgment,
 * which the audit bounds conservatively. False acceptance is the false-pass rate; false rejection is the false-fail
 * rate.
 */
export function calibrateGrader(
  registry: StageRegistry,
  rows: readonly MeasurementRow[],
  input: {
    path: string
    stage: string
    metric: string
    judge: string | null
    ruler: string
    /** The candidate id the plants' rows carry. */
    candidate: string
    /** The split the plants were graded on. Default `calibration`. */
    split?: string
    plants: readonly CalibrationPlant[]
    audit: Omit<EvaluatorAuditInput, 'observations'>
    /** Default now. */
    at?: string
  },
): GraderCalibration {
  checkRows(registry, rows)
  const found = pathMeasures(registry, input.path).find(
    (m) => m.stage === input.stage && m.measure.metric === input.metric,
  )
  if (!found) {
    throw new ValidationError(
      `calibration: ${input.stage}.${input.metric} is not a measure on path '${input.path}'`,
    )
  }
  const { measure } = found
  if (measure.pass === undefined) {
    throw new ValidationError(
      `calibration: ${input.stage}.${input.metric} declares no pass, so it is not a check`,
    )
  }
  if ((measure.grader === 'judge') !== (input.judge !== null)) {
    throw new ValidationError(
      `calibration: ${input.stage}.${input.metric} is graded by ${measure.grader}; name a judge exactly when it is a judge`,
    )
  }
  if (typeof input.candidate !== 'string' || input.candidate.length === 0) {
    throw new ValidationError('calibration: name the candidate the plants were graded as')
  }
  const items = new Set<string>()
  for (const plant of input.plants) {
    if (items.has(plant.item))
      throw new ValidationError(`calibration: plant '${plant.item}' is listed twice`)
    items.add(plant.item)
  }
  const split = input.split ?? 'calibration'
  const graded = rows.filter(
    (row) =>
      row.path === input.path &&
      row.candidate === input.candidate &&
      row.split === split &&
      row.stage === input.stage &&
      row.metric === input.metric &&
      row.judge === input.judge &&
      row.ruler === input.ruler,
  )
  const observations = input.plants.flatMap((plant): EvaluatorAuditObservation[] => {
    const own = graded.filter((row) => row.item === plant.item)
    const base = {
      independentUnitId: plant.independentUnitId ?? plant.item,
      expected: plant.expected,
      exposure: plant.exposure ?? ('fresh' as const),
    }
    if (own.length === 0) {
      return [
        {
          ...base,
          id: `${plant.item}#missing`,
          evidenceRef: 'no-row',
          observed: 'unknown' as const,
        },
      ]
    }
    return own.map((row) => ({
      ...base,
      id: `${plant.item}#${row.run}#${row.trial}`,
      evidenceRef: row.run,
      observed: passes(measure, row.value) ? ('accept' as const) : ('reject' as const),
    }))
  })
  return {
    path: input.path,
    stage: input.stage,
    metric: input.metric,
    judge: input.judge,
    ruler: input.ruler,
    candidate: input.candidate,
    at: input.at ?? new Date().toISOString(),
    audit: auditEvaluator({ ...input.audit, observations }),
  }
}

/**
 * The one calibration of a grader of a measure on a path under a ruler, or undefined without one. Two that match are
 * refused: which one holds is the caller's to say.
 */
export function calibrationOf(
  calibrations: readonly GraderCalibration[] | undefined,
  at: { path: string; stage: string; metric: string; judge: string | null; ruler: string },
): GraderCalibration | undefined {
  const found = (calibrations ?? []).filter(
    (c) =>
      c.path === at.path &&
      c.stage === at.stage &&
      c.metric === at.metric &&
      c.judge === at.judge &&
      c.ruler === at.ruler,
  )
  if (found.length > 1) {
    throw new ValidationError(
      `${found.length} calibrations of ${at.judge ?? 'code'} on ${at.stage}.${at.metric} of path '${at.path}' under ruler '${at.ruler}'; pass one`,
    )
  }
  return found[0]
}

function mean(values: readonly number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length
}
