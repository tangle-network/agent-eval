import { TREATMENT_LAYERS } from '../analyst/finding-composition'
import { ValidationError } from '../errors'
import { LEDGER_HASH_PATTERN } from '../ledger-core/canonical'
import {
  MEASUREMENT_ROW_FIELDS,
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
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/
const CONTROL_KINDS = ['inert', 'false-claim', 'breach'] as const

/** Registries built by `defineStageRegistry`: only a validated registry is read. */
const DEFINED = new WeakSet<StageRegistry>()

/**
 * A registry of stages in the order a run passes through them, and the paths over them. Every stage gains the `time`
 * and `cost` meters. Refuses an id, metric or unit out of form, a measure declared twice, a stage declaring `time` or
 * `cost` itself, a judge without criteria or a pass, a path naming an unknown stage, a path that repeats or reorders stages, and a
 * negative control whose checks are not checks on its path. The registry is a frozen copy of its input.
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
      measures: [...stage.measures, TIME_METER, COST_METER].map(copyMeasure),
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
          `${where}: kind must be one of ${CONTROL_KINDS.map((kind) => `'${kind}'`).join(', ')}`,
        )
      }
      if (control.mustFail.length === 0)
        throw new ValidationError(`${where} names no check it must fail`)
      const named = new Set<string>()
      for (const check of control.mustFail) {
        const name = `${check.stage}.${check.metric}`
        if (named.has(name)) throw new ValidationError(`${where} names ${name} twice`)
        named.add(name)
        const measure = path.stages.includes(check.stage)
          ? stages
              .find((stage) => stage.id === check.stage)
              ?.measures.find((m) => m.metric === check.metric)
          : undefined
        if (!measure) {
          throw new ValidationError(`${where}: ${name} is not a measure on the path`)
        }
        if (measure.pass === undefined) {
          throw new ValidationError(`${where}: ${name} declares no pass, so it is not a check`)
        }
      }
    }
  }
  const registry: StageRegistry = deepFreeze({
    stages,
    paths: input.paths.map((path) => ({
      id: path.id,
      ...(path.description === undefined ? {} : { description: path.description }),
      stages: [...path.stages],
      ...(path.controls === undefined
        ? {}
        : {
            controls: path.controls.map((c) => ({
              candidate: c.candidate,
              kind: c.kind,
              mustFail: c.mustFail.map((m) => ({ stage: m.stage, metric: m.metric })),
              ...(c.description === undefined ? {} : { description: c.description }),
            })),
          }),
    })),
  })
  DEFINED.add(registry)
  return registry
}

function checkMeasure(where: string, measure: MeasureSpec): void {
  if (!UNIT.test(measure.unit)) {
    throw new ValidationError(`${where}: unit '${measure.unit}' is not a unit name`)
  }
  if (measure.direction !== 'higher' && measure.direction !== 'lower') {
    throw new ValidationError(`${where}: direction must be 'higher' or 'lower'`)
  }
  if (typeof measure.needsReference !== 'boolean') {
    throw new ValidationError(`${where}: needsReference must be true or false`)
  }
  if (measure.binary !== undefined && typeof measure.binary !== 'boolean') {
    throw new ValidationError(`${where}: binary must be true or false`)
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
    if (measure.pass === undefined) {
      throw new ValidationError(
        `${where}: a judge decides a check, so declare the pass its criteria decide; plants calibrate it there`,
      )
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

function copyMeasure(measure: MeasureSpec): MeasureSpec {
  return {
    ...measure,
    ...(measure.criteria === undefined ? {} : { criteria: [...measure.criteria] }),
  }
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    for (const inner of Object.values(value)) deepFreeze(inner)
    Object.freeze(value)
  }
  return value
}

/** Refuses a registry that `defineStageRegistry` did not build, since nothing else validated it. */
export function assertRegistry(registry: StageRegistry): void {
  if (!DEFINED.has(registry)) {
    throw new ValidationError(
      'the stage registry must come from defineStageRegistry, of the same installed copy of @tangle-network/agent-eval as the function reading it',
    )
  }
}

function stageOf(registry: StageRegistry, stageId: string): RegisteredStage {
  const stage = registry.stages.find((candidate) => candidate.id === stageId)
  if (!stage) throw new ValidationError(`stage '${stageId}' is not registered`)
  return stage
}

/** The path, from a registry `defineStageRegistry` built. */
export function pathOf(registry: StageRegistry, pathId: string): PathSpec {
  assertRegistry(registry)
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
  assertRegistry(registry)
  const fail = (error: string) => ({ ok: false as const, error })
  if (typeof row !== 'object' || row === null || Array.isArray(row))
    return fail('a row must be an object')
  const fields = row as Record<string, unknown>
  if (fields.schema !== MEASUREMENT_ROW_SCHEMA) {
    return fail(`schema must be '${MEASUREMENT_ROW_SCHEMA}'`)
  }
  const extra = Object.keys(fields).filter(
    (key) => !(MEASUREMENT_ROW_FIELDS as readonly string[]).includes(key),
  )
  if (extra.length > 0) return fail(`a row has no field ${extra.map((k) => `'${k}'`).join(', ')}`)
  if ('treatmentDigest' in fields || 'treatmentLayers' in fields || 'conditionsRef' in fields) {
    if (
      typeof fields.treatmentDigest !== 'string' ||
      !LEDGER_HASH_PATTERN.test(fields.treatmentDigest)
    )
      return fail('treatmentDigest must identify the assigned definition')
    if (
      !Array.isArray(fields.treatmentLayers) ||
      !fields.treatmentLayers.every((layer) => TREATMENT_LAYERS.includes(layer)) ||
      new Set(fields.treatmentLayers).size !== fields.treatmentLayers.length
    )
      return fail('treatmentLayers must list distinct treatment layers')
    if (typeof fields.conditionsRef !== 'string' || !fields.conditionsRef.trim())
      return fail('conditionsRef must name the cell conditions receipt')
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
  const measure = stageOf(registry, stageId).measures.find(
    (candidate) => candidate.metric === metric,
  )
  if (!measure) return fail(`stage '${stageId}' declares no measure '${metric}'`)
  if (unit !== measure.unit) {
    return fail(`${stageId}.${metric} is written in '${measure.unit}', not '${unit}'`)
  }
  if (typeof fields.value !== 'number' || !Number.isFinite(fields.value)) {
    return fail('value must be a finite number; an unmeasured value has no row')
  }
  if (measure.binary && fields.value !== 0 && fields.value !== 1) {
    return fail(`${stageId}.${metric} is binary, so its value is 0 or 1, not ${fields.value}`)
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
  if (
    typeof fields.at !== 'string' ||
    !ISO_TIME.test(fields.at) ||
    Number.isNaN(Date.parse(fields.at))
  ) {
    return fail('at must be an ISO 8601 time with a time zone')
  }
  return { ok: true, measure }
}

/** What makes a row the one value it is; two rows with the same identity are duplicates. */
export function rowIdentity(row: MeasurementRow): string {
  return JSON.stringify([
    row.run,
    row.path,
    row.candidate,
    row.item,
    row.trial,
    row.split,
    row.stage,
    row.metric,
    row.judge,
    row.ruler,
    row.harness,
  ])
}

/** The row with exactly the row's fields, in ledger order. */
export function normalizeRow(row: MeasurementRow): MeasurementRow {
  return Object.fromEntries(
    MEASUREMENT_ROW_FIELDS.filter((key) => row[key] !== undefined).map((key) => [key, row[key]]),
  ) as unknown as MeasurementRow
}

/**
 * Refuses rows a reader was handed that are not rows of the registry or repeat one another, naming the first few.
 * Every reader (the report, the controls, the keep rule) calls it, so rows built in memory are held to the ledger's
 * checks.
 */
export function checkRows(registry: StageRegistry, rows: readonly MeasurementRow[]): void {
  const problems: string[] = []
  const seen = new Map<string, number>()
  rows.forEach((row, index) => {
    const checked = checkMeasurementRow(registry, row)
    if (!checked.ok) {
      problems.push(`row ${index + 1}: ${checked.error}`)
      return
    }
    const identity = rowIdentity(row)
    const first = seen.get(identity)
    if (first !== undefined) problems.push(`row ${index + 1} repeats row ${first + 1}`)
    else seen.set(identity, index)
  })
  if (problems.length > 0) {
    const shown = problems.slice(0, 5).join('; ')
    throw new ValidationError(
      `${problems.length} rows refused: ${shown}${problems.length > 5 ? '; ...' : ''}`,
    )
  }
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
  assertRegistry(registry)
  const stage = registry.stages.find((candidate) => candidate.id === row.stage)
  const measure = stage?.measures.find((candidate) => candidate.metric === row.metric)
  if (!measure) {
    throw new ValidationError(
      `measurement row refused: stage '${row.stage}' declares no measure '${row.metric}'`,
    )
  }
  const built: MeasurementRow = {
    schema: MEASUREMENT_ROW_SCHEMA,
    run: row.run,
    path: row.path,
    candidate: row.candidate,
    ...(row.treatmentDigest === undefined ? {} : { treatmentDigest: row.treatmentDigest }),
    ...(row.treatmentLayers === undefined ? {} : { treatmentLayers: row.treatmentLayers }),
    ...(row.conditionsRef === undefined ? {} : { conditionsRef: row.conditionsRef }),
    item: row.item,
    trial: row.trial ?? 0,
    split: row.split,
    stage: row.stage,
    metric: row.metric,
    value: row.value,
    unit: measure.unit,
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
