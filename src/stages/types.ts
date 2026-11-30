/**
 * Stages, paths and the one measurement row.
 *
 * A stage is one step of a product a run can pass through (retrieve, reply, speak, hear). It declares what it can
 * measure at its output: each measure has a unit, a direction, and whether it needs a reference answer or a judge.
 * Every stage also carries two meters, `time` and `cost`, which the registry adds. A path is an ordered set of stages,
 * and a run of a path reports every measure its stages declare, each as one `MeasurementRow`.
 */

/** Which way a measure improves. */
export type MeasureDirection = 'higher' | 'lower'

export interface MeasureSpec {
  /** Lower snake case, unique within its stage. `time` and `cost` are the registry's own meters. */
  metric: string
  /** The unit every row of this measure is written in, such as `ratio`, `milliseconds`, `usd` or `mos`. */
  unit: string
  direction: MeasureDirection
  /** The measure compares the output with a reference the benchmark item supplies. */
  needsReference: boolean
  /** A judge produces the value, and every row names it. */
  needsJudge: boolean
  /** The least acceptable value: at least this when higher is better, at most this when lower is better. */
  floor?: number
  description?: string
}

export interface StageSpec {
  /** Lower kebab case, unique within a registry. */
  id: string
  description?: string
  /** What the stage measures at its output, without `time` and `cost`. */
  measures: MeasureSpec[]
}

/** A stage as the registry holds it: its declared measures followed by `time` and `cost`. */
export interface RegisteredStage {
  id: string
  description?: string
  measures: readonly MeasureSpec[]
}

export interface PathSpec {
  /** Lower kebab case, unique within a registry. */
  id: string
  description?: string
  /** Stage ids in the registry's order. A path may skip a stage; it may not reorder or repeat one. */
  stages: string[]
}

export interface StageRegistry {
  /** Stages in the order a run passes through them. */
  stages: readonly RegisteredStage[]
  paths: readonly PathSpec[]
}

/** The schema tag every measurement row carries. */
export const MEASUREMENT_ROW_SCHEMA = 'agent-eval/measurement-row/v1'

/**
 * One measured value. Every stage on every path writes this row and no other, so a reader of the ledger needs no
 * knowledge of the system that produced it. A value that could not be measured has no row: an absent row is never a
 * zero.
 */
export interface MeasurementRow {
  schema: typeof MEASUREMENT_ROW_SCHEMA
  /** One invocation of a path. */
  run: string
  path: string
  /** The configuration under measurement: a revision, a prompt, a voice. The keep rule pairs two candidates. */
  candidate: string
  /** The benchmark item measured. Rows of one item and candidate are averaged before any pairing. */
  item: string
  split: string
  stage: string
  metric: string
  /** Finite, in `unit`. */
  value: number
  unit: string
  /** The judge that produced the value when the measure needs one, else null. */
  judge: string | null
  /** Time taken to produce this value, or null when unknown. */
  timeMs: number | null
  /** Spend to produce this value in US dollars, or null when unknown. A known zero is 0. */
  costUsd: number | null
  /** ISO 8601 time the value was recorded. */
  at: string
}
