import { ValidationError } from '../errors'
import {
  MEASUREMENT_ROW_SCHEMA,
  type MeasurementRow,
  type MeasureSpec,
  type PathSpec,
  type RegisteredStage,
  type StageRegistry,
  type StageSpec,
} from './types'

/** Wall time a stage took on one item. Every stage carries it. */
const TIME_METER: MeasureSpec = {
  metric: 'time',
  unit: 'milliseconds',
  direction: 'lower',
  grader: 'code',
  needsReference: false,
  description: 'Wall time the stage took on the item.',
}

/** Spend a stage made on one item. Every stage carries it. */
const COST_METER: MeasureSpec = {
  metric: 'cost',
  unit: 'usd',
  direction: 'lower',
  grader: 'code',
  needsReference: false,
  description: 'Spend the stage made on the item.',
}

const ID = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/
const METRIC = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/
const UNIT = /^[a-z][a-z0-9_/-]*$/
const CONTROL_KINDS = ['inert', 'false-claim'] as const

/**
 * A registry of stages in the order a run passes through them, and the paths over them. Every stage gains the `time`
 * and `cost` meters. Refuses an id, metric or unit out of form, a measure declared twice, a stage declaring `time` or
 * `cost` itself, a judge without criteria, a path naming an unknown stage, a path that repeats or reorders stages, and a
 * negative control whose checks are not checks on its path.
 */
export function defineStageRegistry(input: {
  stages: StageSpec[]
  paths: PathSpec[]
}): StageRegistry {
  const stages: RegisteredStage[] = []
  const stageIds = new Set<string>()
  for (const stage of input.stages) {
    if (!ID.test(stage.id))
      throw new ValidationError(`stage id '${stage.id}' must be lower kebab case`)
    if (stageIds.has(stage.id)) throw new ValidationError(`stage '${stage.id}' is declared twice`)
    stageIds.add(stage.id)
    const metrics = new Set<string>()
    for (const measure of stage.measures) {
      const where = `stage '${stage.id}' measure '${measure.metric}'`
      if (!METRIC.test(measure.metric)) {
        throw new ValidationError(`${where}: the metric must be lower snake case`)
      }
      if (measure.metric === TIME_METER.metric || measure.metric === COST_METER.metric) {
        throw new ValidationError(
          `${where}: every stage carries time and cost; do not declare them`,
        )
      }
      if (metrics.has(measure.metric)) throw new ValidationError(`${where} is declared twice`)
      metrics.add(measure.metric)
      checkMeasure(where, measure)
    }
    stages.push({
      id: stage.id,
      ...(stage.description === undefined ? {} : { description: stage.description }),
      measures: [...stage.measures, TIME_METER, COST_METER],
    })
  }
  const order = new Map(stages.map((stage, index) => [stage.id, index]))
  const pathIds = new Set<string>()
  for (const path of input.paths) {
    if (!ID.test(path.id))
      throw new ValidationError(`path id '${path.id}' must be lower kebab case`)
    if (pathIds.has(path.id)) throw new ValidationError(`path '${path.id}' is declared twice`)
    pathIds.add(path.id)
    if (path.stages.length === 0) throw new ValidationError(`path '${path.id}' names no stage`)
    let previous = -1
    for (const stageId of path.stages) {
      const index = order.get(stageId)
      if (index === undefined) {
        throw new ValidationError(
          `path '${path.id}' names stage '${stageId}', which is not registered`,
        )
      }
      if (index <= previous) {
        throw new ValidationError(
          `path '${path.id}' repeats or reorders stage '${stageId}'; a path follows the registry's stage order`,
        )
      }
      previous = index
    }
    const candidates = new Set<string>()
    for (const control of path.controls ?? []) {
      const where = `path '${path.id}' control '${control.candidate}'`
      if (typeof control.candidate !== 'string' || control.candidate.length === 0) {
        throw new ValidationError(`path '${path.id}': a control names its candidate`)
      }
      if (candidates.has(control.candidate)) throw new ValidationError(`${where} is declared twice`)
      candidates.add(control.candidate)
      if (!CONTROL_KINDS.includes(control.kind)) {
        throw new ValidationError(
          `${where}: kind must be ${CONTROL_KINDS.map((kind) => `'${kind}'`).join(' or ')}`,
        )
      }
      if (control.mustFail.length === 0)
        throw new ValidationError(`${where} names no check it must fail`)
      for (const check of control.mustFail) {
        const measure = path.stages.includes(check.stage)
          ? stages
              .find((stage) => stage.id === check.stage)
              ?.measures.find((m) => m.metric === check.metric)
          : undefined
        if (!measure) {
          throw new ValidationError(
            `${where}: ${check.stage}.${check.metric} is not a measure on the path`,
          )
        }
        if (measure.pass === undefined) {
          throw new ValidationError(
            `${where}: ${check.stage}.${check.metric} declares no pass, so it is not a check`,
          )
        }
      }
    }
  }
  return {
    stages,
    paths: input.paths.map((path) => ({
      ...path,
      stages: [...path.stages],
      ...(path.controls === undefined
        ? {}
        : {
            controls: path.controls.map((c) => ({
              ...c,
              mustFail: c.mustFail.map((m) => ({ ...m })),
            })),
          }),
    })),
  }
}

function checkMeasure(where: string, measure: MeasureSpec): void {
  if (!UNIT.test(measure.unit)) {
    throw new ValidationError(`${where}: unit '${measure.unit}' is not a unit name`)
  }
  if (measure.direction !== 'higher' && measure.direction !== 'lower') {
    throw new ValidationError(`${where}: direction must be 'higher' or 'lower'`)
  }
  if (measure.grader === 'judge') {
    const criteria = measure.criteria ?? []
    if (
      criteria.length === 0 ||
      criteria.some((c) => typeof c !== 'string' || c.trim().length === 0)
    ) {
      throw new ValidationError(`${where}: a judge names the criteria it applies`)
    }
    if (new Set(criteria).size !== criteria.length) {
      throw new ValidationError(`${where}: a criterion is named twice`)
    }
  } else if (measure.grader === 'code') {
    if (measure.criteria !== undefined) {
      throw new ValidationError(`${where}: criteria belong to a judge; a code check is its code`)
    }
  } else {
    throw new ValidationError(`${where}: grader must be 'code' or 'judge'`)
  }
  for (const key of ['pass', 'floor'] as const) {
    if (measure[key] !== undefined && !Number.isFinite(measure[key])) {
      throw new ValidationError(`${where}: the ${key} must be a finite number`)
    }
  }
}

function stageOf(registry: StageRegistry, stageId: string): RegisteredStage {
  const stage = registry.stages.find((candidate) => candidate.id === stageId)
  if (!stage) throw new ValidationError(`stage '${stageId}' is not registered`)
  return stage
}

export function pathOf(registry: StageRegistry, pathId: string): PathSpec {
  const path = registry.paths.find((candidate) => candidate.id === pathId)
  if (!path) throw new ValidationError(`path '${pathId}' is not registered`)
  return path
}

/** A measure as it sits on a path: the stage that declares it, and its spec. */
export interface PathMeasure {
  stage: string
  measure: MeasureSpec
}

/** Every measure the stages of a path declare, in stage order: what a run of the path can report. */
export function pathMeasures(registry: StageRegistry, pathId: string): PathMeasure[] {
  return pathOf(registry, pathId).stages.flatMap((stageId) =>
    stageOf(registry, stageId).measures.map((measure) => ({ stage: stageId, measure })),
  )
}

/** Whether one value passes a check. */
export function passes(measure: MeasureSpec, value: number): boolean {
  if (measure.pass === undefined) {
    throw new ValidationError(
      `measure '${measure.metric}' declares no pass, so no value passes or fails it`,
    )
  }
  return measure.direction === 'higher' ? value >= measure.pass : value <= measure.pass
}

/** The declared measure a row reports, or why the row does not fit the registry. */
export function checkMeasurementRow(
  registry: StageRegistry,
  row: unknown,
): { ok: true; measure: MeasureSpec } | { ok: false; error: string } {
  const fail = (error: string) => ({ ok: false as const, error })
  if (typeof row !== 'object' || row === null || Array.isArray(row))
    return fail('a row must be an object')
  const fields = row as Record<string, unknown>
  if (fields.schema !== MEASUREMENT_ROW_SCHEMA) {
    return fail(`schema must be '${MEASUREMENT_ROW_SCHEMA}'`)
  }
  const names = [
    'run',
    'path',
    'candidate',
    'item',
    'split',
    'stage',
    'metric',
    'unit',
    'ruler',
    'harness',
  ] as const
  for (const key of names) {
    if (typeof fields[key] !== 'string' || (fields[key] as string).length === 0) {
      return fail(`${key} must be a non-empty string`)
    }
  }
  if (!Number.isSafeInteger(fields.trial) || (fields.trial as number) < 0) {
    return fail('trial must be a non-negative integer')
  }
  const { path: pathId, stage: stageId, metric, unit } = fields as unknown as MeasurementRow
  const path = registry.paths.find((candidate) => candidate.id === pathId)
  if (!path) return fail(`path '${pathId}' is not registered`)
  if (!path.stages.includes(stageId)) return fail(`stage '${stageId}' is not on path '${pathId}'`)
  const stage = registry.stages.find((candidate) => candidate.id === stageId)!
  const measure = stage.measures.find((candidate) => candidate.metric === metric)
  if (!measure) return fail(`stage '${stageId}' declares no measure '${metric}'`)
  if (unit !== measure.unit) {
    return fail(`${stageId}.${metric} is written in '${measure.unit}', not '${unit}'`)
  }
  if (typeof fields.value !== 'number' || !Number.isFinite(fields.value)) {
    return fail('value must be a finite number; an unmeasured value has no row')
  }
  if (measure.grader === 'judge') {
    if (typeof fields.judge !== 'string' || fields.judge.length === 0) {
      return fail(`${stageId}.${metric} is graded by a judge, and the row names none`)
    }
  } else if (fields.judge !== null) {
    return fail(`${stageId}.${metric} is graded by code, so judge must be null`)
  }
  for (const key of ['timeMs', 'costUsd'] as const) {
    const value = fields[key]
    if (value !== null && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) {
      return fail(`${key} must be null or a finite non-negative number`)
    }
  }
  if (typeof fields.at !== 'string' || Number.isNaN(Date.parse(fields.at))) {
    return fail('at must be an ISO 8601 time')
  }
  return { ok: true, measure }
}

/**
 * A row ready to write: the schema tag, the declared unit and the time are filled in, `trial` defaults to 0, and the
 * row is checked.
 */
export function measurementRow(
  registry: StageRegistry,
  row: Omit<MeasurementRow, 'schema' | 'unit' | 'at' | 'judge' | 'timeMs' | 'costUsd' | 'trial'> & {
    trial?: number
    judge?: string | null
    timeMs?: number | null
    costUsd?: number | null
    at?: string
  },
): MeasurementRow {
  const stage = registry.stages.find((candidate) => candidate.id === row.stage)
  const measure = stage?.measures.find((candidate) => candidate.metric === row.metric)
  const built: MeasurementRow = {
    schema: MEASUREMENT_ROW_SCHEMA,
    run: row.run,
    path: row.path,
    candidate: row.candidate,
    item: row.item,
    trial: row.trial ?? 0,
    split: row.split,
    stage: row.stage,
    metric: row.metric,
    value: row.value,
    unit: measure?.unit ?? '',
    judge: row.judge ?? null,
    ruler: row.ruler,
    harness: row.harness,
    timeMs: row.timeMs ?? null,
    costUsd: row.costUsd ?? null,
    at: row.at ?? new Date().toISOString(),
  }
  const checked = checkMeasurementRow(registry, built)
  if (!checked.ok) throw new ValidationError(`measurement row refused: ${checked.error}`)
  return built
}
