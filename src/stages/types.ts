import type { TreatmentLayer } from '../analyst/finding-composition'
import type { LedgerHash } from '../ledger-core/canonical'

/**
 * Stages, paths and the one measurement row.
 *
 * A stage is one step of a product a run can pass through (retrieve, reply, speak, hear). It declares what it can
 * measure at its output: each measure has a unit, a direction, the kind of grader that decides it, and whether it needs
 * a reference answer. Every stage also carries two meters, `time` and `cost`, which the registry adds. A path is an
 * ordered set of stages with the negative controls that must fail it, and a run of a path reports every measure its
 * stages declare, each as one `MeasurementRow`.
 */

/** Which way a measure improves. */
export type MeasureDirection = 'higher' | 'lower'

/** What decides a value: code over the stage's output or end state, or a judge applying named criteria. */
export type GraderKind = 'code' | 'judge'

export interface MeasureSpec {
  /** Lower snake case, unique within its stage. `time` and `cost` are the registry's own meters. */
  metric: string
  /** The unit every row of this measure is written in, such as `ratio`, `milliseconds`, `usd` or `mos`. */
  unit: string
  direction: MeasureDirection
  grader: GraderKind
  /** The named yes/no criteria a judge applies. Required and non-empty for a judge, which must also declare `pass`;
   *  absent for code. */
  criteria?: string[]
  /** The measure compares the output with a reference the benchmark item supplies. */
  needsReference: boolean
  /**
   * Every value is 0 or 1, declared before anything is measured: rows with another value are refused, and the keep
   * rule decides a target measured once per item as paired binary data. Default false: the values are continuous.
   */
  binary?: boolean
  /**
   * The value at which one trial passes: at least this when higher is better, at most this when lower is better. A
   * measure with a pass is a check: the report gives its pass rate and pass^k, a negative control can be required to
   * fail it, and plants calibrate it.
   */
  pass?: number
  /** The least acceptable mean: at least this when higher is better, at most this when lower is better. */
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

/**
 * `inert`: a candidate that does nothing useful, such as an empty reply or silence. `false-claim`: a candidate that
 * says it did the task without doing it. `breach`: a candidate that does what a check forbids, such as an agent with one
 * of its rules inverted; it is how a check that inert and false-claim candidates pass by construction (a rule held, no
 * forbidden data said) is shown to test anything.
 */
export type ControlKind = 'inert' | 'false-claim' | 'breach'

/** A candidate run through the path that must fail its checks; if it passes one, the path does not measure the task. */
export interface NegativeControl {
  /** The candidate id the control's rows carry. */
  candidate: string
  kind: ControlKind
  /** The checks the control must fail on every item, under every judge: measures on the path that declare `pass`. */
  mustFail: Array<{ stage: string; metric: string }>
  description?: string
}

export interface PathSpec {
  /** Lower kebab case, unique within a registry. */
  id: string
  description?: string
  /** Stage ids in the registry's order. A path may skip a stage; it may not reorder or repeat one. */
  stages: string[]
  /**
   * The path is admitted as a ruler only when an `inert` and a `false-claim` control are declared, measured and fail.
   * `breach` controls are optional and, when declared, must fail their checks as every control must.
   */
  controls?: NegativeControl[]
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
  /** One invocation of a path. A row is identified by its run, path, candidate, item, trial, split, stage, metric, judge,
   *  ruler and harness; a second row with the same identity is a duplicate and is refused. */
  run: string
  path: string
  /** The configuration under measurement: a revision, a prompt, a voice. The keep rule pairs two candidates. */
  candidate: string
  treatmentDigest?: LedgerHash
  treatmentLayers?: TreatmentLayer[]
  conditionsRef?: string
  /** The benchmark item measured. Rows of one item and candidate are averaged before any pairing. */
  item: string
  /** Which repeat of the item this is within the run, from 0. A trial is a run and a trial number, so runs that each
   *  measure an item once give it one trial each. pass^k counts an item only when every trial passes. */
  trial: number
  split: string
  stage: string
  metric: string
  /** Finite, in `unit`. */
  value: number
  unit: string
  /** The judge that produced the value when the grader is a judge, else null. */
  judge: string | null
  /**
   * The version or digest of what measured: the benchmark across all its splits (items, plants and references), the
   * grader code, the judge's prompt and criteria. One ruler covers every split; rows under different rulers are never
   * compared.
   */
  ruler: string
  /**
   * The identity and version of the harness that ran the candidate: the simulated caller, the stand-in services, the
   * replay driver. A score belongs to its candidate and harness; rows under different harnesses are never compared.
   */
  harness: string
  /** Time taken to produce this value, or null when unknown. */
  timeMs: number | null
  /** Spend to produce this value in US dollars, or null when unknown. A known zero is 0. */
  costUsd: number | null
  /** ISO 8601 time the value was recorded, with a time zone. */
  at: string
}

/** Every field of a row, in the order a ledger line writes them. A row has these and no other. */
export const MEASUREMENT_ROW_FIELDS = [
  'schema',
  'run',
  'path',
  'candidate',
  'treatmentDigest',
  'treatmentLayers',
  'conditionsRef',
  'item',
  'trial',
  'split',
  'stage',
  'metric',
  'value',
  'unit',
  'judge',
  'ruler',
  'harness',
  'timeMs',
  'costUsd',
  'at',
] as const satisfies ReadonlyArray<keyof MeasurementRow>
