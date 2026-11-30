import { ValidationError } from '../errors'
import {
  auditEvaluator,
  type EvaluatorAdmissionReport,
  type EvaluatorAuditInput,
  type EvaluatorAuditObservation,
} from '../meta-eval/evaluator-admission'
import { passHatK } from '../statistics/paired-binary'
import { passes, pathMeasures, pathOf } from './registry'
import type { ControlKind, MeasurementRow, MeasureSpec, StageRegistry } from './types'

/** Default k for pass^k, the trials every one of which must pass, and the least it accepts. */
export const PASS_ALL_K = { default: 3, floor: 1 } as const

/**
 * Each item's trials of a check and how many passed. A trial's value is the mean of its rows (one per judge, say),
 * and it passes when that value meets the measure's pass.
 */
function trialOutcomes(
  rows: readonly MeasurementRow[],
  measure: MeasureSpec,
): Map<string, { trials: number; passes: number }> {
  const byTrial = new Map<string, Map<number, number[]>>()
  for (const row of rows) {
    const trials = byTrial.get(row.item) ?? new Map<number, number[]>()
    trials.set(row.trial, [...(trials.get(row.trial) ?? []), row.value])
    byTrial.set(row.item, trials)
  }
  const outcomes = new Map<string, { trials: number; passes: number }>()
  for (const [item, trials] of byTrial) {
    let passed = 0
    for (const values of trials.values()) {
      if (passes(measure, values.reduce((sum, value) => sum + value, 0) / values.length))
        passed += 1
    }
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

/** pass^k beside the pass rate: an item counts as solved only when every one of k trials passes. */
export function passAllK(
  rows: readonly MeasurementRow[],
  measure: MeasureSpec,
  k: number,
): PassAllK {
  if (!Number.isSafeInteger(k) || k < PASS_ALL_K.floor) {
    throw new ValidationError(
      `pass^k: k must be an integer of at least ${PASS_ALL_K.floor}, got ${k}`,
    )
  }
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
      .sort(),
  }
}

export interface ControlCheckResult {
  candidate: string
  kind: ControlKind
  checks: Array<{ stage: string; metric: string; items: number; passedItems: string[] }>
}

/** Whether the path is admitted as a ruler on these rows, and the check that let a control through when it is not. */
export interface ControlCheck {
  status: 'admitted' | 'refused' | 'unproven'
  controls: ControlCheckResult[]
  reasons: string[]
}

/**
 * Runs the path's negative controls against the rows: every control must fail every check it names on every item it
 * was measured on. A control that passes a check on any item refuses the path as a ruler; a missing control kind or a
 * check a control was never measured on leaves it unproven. Pass rows of one ruler and harness.
 */
export function checkControls(
  registry: StageRegistry,
  rows: readonly MeasurementRow[],
  pathId: string,
): ControlCheck {
  const path = pathOf(registry, pathId)
  const measures = pathMeasures(registry, path.id)
  const controls = path.controls ?? []
  const refused: string[] = []
  const unproven: string[] = []
  for (const kind of ['inert', 'false-claim'] as const) {
    if (!controls.some((control) => control.kind === kind)) {
      unproven.push(`path '${path.id}' declares no ${kind} control`)
    }
  }
  const results = controls.map((control) => ({
    candidate: control.candidate,
    kind: control.kind,
    checks: control.mustFail.map(({ stage, metric }) => {
      const measure = measures.find(
        (m) => m.stage === stage && m.measure.metric === metric,
      )!.measure
      const own = rows.filter(
        (row) =>
          row.path === path.id &&
          row.candidate === control.candidate &&
          row.stage === stage &&
          row.metric === metric,
      )
      const outcomes = [...trialOutcomes(own, measure)]
      const passedItems = outcomes
        .filter(([, o]) => o.passes > 0)
        .map(([item]) => item)
        .sort()
      const name = `${stage}.${metric}`
      if (outcomes.length === 0)
        unproven.push(`control '${control.candidate}' has no rows on ${name}`)
      else if (passedItems.length > 0) {
        refused.push(
          `control '${control.candidate}' (${control.kind}) passed ${name} on ${passedItems.length} of ${outcomes.length} items`,
        )
      }
      return { stage, metric, items: outcomes.length, passedItems }
    }),
  }))
  const status = refused.length > 0 ? 'refused' : unproven.length > 0 ? 'unproven' : 'admitted'
  return { status, controls: results, reasons: [...refused, ...unproven] }
}

/** An item authored with a known verdict for a check: a known-good output it must pass, a known-bad one it must fail. */
export interface Plant {
  item: string
  expected: 'accept' | 'reject'
  /** Plants derived from one source share a unit and count once. Default: the item. */
  independentUnitId?: string
  /** `development` when the grader's author saw the plant; such units are excluded. Default `fresh`. */
  exposure?: 'fresh' | 'development'
}

/** A check's measured false-pass and false-fail rates for one grader under one ruler, from `auditEvaluator`. */
export interface GraderCalibration {
  stage: string
  metric: string
  /** The judge, or null for a code check. */
  judge: string | null
  ruler: string
  audit: EvaluatorAdmissionReport
}

/**
 * Calibrates one grader of a check on plants graded through the same path into the same ledger. Each plant trial is
 * one observation: accepted when it passes. A plant with no row is an unknown judgment, which the audit bounds
 * conservatively. False acceptance is the false-pass rate; false rejection is the false-fail rate.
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
    /** The split the plants were graded on. Default `calibration`. */
    split?: string
    plants: readonly Plant[]
    audit: Omit<EvaluatorAuditInput, 'observations'>
  },
): GraderCalibration {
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
  const split = input.split ?? 'calibration'
  const graded = rows.filter(
    (row) =>
      row.path === input.path &&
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
    stage: input.stage,
    metric: input.metric,
    judge: input.judge,
    ruler: input.ruler,
    audit: auditEvaluator({ ...input.audit, observations }),
  }
}

function mean(values: readonly number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length
}
