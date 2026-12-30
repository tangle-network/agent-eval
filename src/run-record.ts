/**
 * Paper-grade RunRecord schema + runtime validator.
 *
 * Every run that participates in a promotion gate, paper table, or
 * researcher loop SHOULD be recorded as a `RunRecord`. The mandatory
 * fields are exactly those the paper "Two Loops, Three Roles" requires
 * for reproducibility: who/what/when/cost/seed/hash, plus the search vs
 * holdout split tag. A task score is optional because execution-only records
 * must preserve missing labels instead of converting errors into zero quality.
 *
 * This is intentionally NOT a replacement for the rich `Run` /
 * `ProposeReviewReport` / `ScenarioResult` types already in the
 * package. Those are runtime structures with full provenance. A
 * `RunRecord` is the analysis-time projection — the JSON-friendly
 * row you'd put in a parquet file or paste into a notebook.
 *
 * Validate at the boundary:
 *
 *   const rec = validateRunRecord(rawJson)         // throws on missing
 *   const ok  = isRunRecord(rawJson)               // boolean check
 *   const rec = parseRunRecordSafe(rawJson)        // { ok, value | error }
 *
 * The validator runs in pure TS — zod is intentionally NOT a
 * dependency.
 */

import { parseAgentProblemReport } from '@tangle-network/agent-interface'
import type { AgentProfileCell, AgentProfileHarness } from './agent-profile-cell'
import { validateAgentProfileCell } from './agent-profile-cell'
import { type AgentReport, problemKindDefect } from './agent-report'
import type { CostProvenance } from './cost-ledger'
import { ValidationError } from './errors'
// Value import of a leaf module that itself imports only this file's TYPES —
// no runtime cycle. It keeps the raw split-score derivation spelled in exactly
// one place (see `rollout/score-derivation-guard`).
import { observedScore } from './rollout/reward'
import { FAILURE_CLASSES, type FailureClass } from './trace/schema'

/** Search/dev/holdout split tag. 'search' is the paper-grade alias for the
 *  combined train+test pool that the optimizer is allowed to read. */
export type RunSplitTag = 'search' | 'dev' | 'holdout'

/**
 * Explicit execution-lifecycle result for a run.
 *
 * This is separate from task quality (`outcome`) and failure classification.
 * Producers set it only from root-run or process evidence.
 */
export type RunTerminalOutcome = 'succeeded' | 'failed' | 'cancelled' | 'incomplete' | 'unknown'

/** Explicit model value for a row that never produced a served model snapshot. */
export const UNKNOWN_MODEL = 'unknown'
/** A metered run whose provider evidence names two or more served snapshots. */
export const MIXED_MODELS = 'mixed'

/** What is wrong with a row's served models, or undefined when they are valid. */
export function servedModelsProblem(model: unknown, servedModels: unknown): string | undefined {
  if (model !== MIXED_MODELS) {
    return servedModels === undefined
      ? undefined
      : `servedModels is only for model '${MIXED_MODELS}', got model '${String(model)}'`
  }
  if (servedModels === undefined) {
    return `model '${MIXED_MODELS}' requires servedModels: list the two or more distinct model snapshots that served the call`
  }
  return isMixedModelList(servedModels)
    ? undefined
    : 'servedModels must list two or more distinct immutable model snapshots'
}

export function isMixedModelList(models: unknown): models is string[] {
  return (
    Array.isArray(models) &&
    models.length > 1 &&
    models.every((model) => typeof model === 'string' && modelHasSnapshot(model)) &&
    new Set(models).size === models.length
  )
}

export interface RunTokenUsage {
  input: number
  /** All generated tokens charged as output, including reasoning tokens. */
  output: number
  /** Present only when one or more paid calls did not report token usage.
   *  In that case, every numeric field is a known subtotal, not a measured total. */
  tokensKnown?: false
  /** Reasoning-token subset of `output`, when the provider reports it. */
  reasoning?: number
  /** Prompt tokens served from a provider cache. */
  cached?: number
  /** Prompt tokens written into a provider cache. */
  cacheWrite?: number
}

/**
 * How a run's USD amount was obtained.
 *
 * `costUsd` is the run's total, or null when the total is unknown. A run whose
 * receipts prove only part of its spend is a `lower-bound`: its total is
 * unknown, so `costUsd` and `usd` stay null, and the proven part is
 * `knownLowerBoundUsd`. A reader of the total therefore never takes a floor
 * for a total. A floor of $0 proves nothing, so it is written `uncaptured`.
 *
 * Only a RunRecord needs this kind. Every other cost shape keeps a known
 * subtotal beside `CostProvenance`, where `uncaptured` already means "at
 * least the subtotal"; a RunRecord's nullable `costUsd` cannot hold one.
 */
export type RunCostProvenance =
  | CostProvenance
  | { kind: 'lower-bound'; usd: null; knownLowerBoundUsd: number }

/**
 * The run's place in a search: one attempt at one cell. The search ledger
 * holds the lineage (the node's parents, depth and order); a RunRecord only
 * points at it.
 */
export interface RunSearchCoordinates {
  searchId: string
  nodeId: string
  /** The cell id hashes the search, node, task, split and repeat, so it is
   *  unique across candidates. */
  cellId: string
  /** Attempt number within the cell, counted from 1. */
  attempt: number
}

/** Where the run's execution record lives. */
export interface RunTraceRef {
  /** Trace id shared by every span of the run. */
  traceId: string
  /** Root run of the execution tree the run spawned, when one exists. */
  execRunId?: string
}

/**
 * The run id of one attempt at a search cell. It is unique across candidates
 * and attempts, unlike a `${scenario}:${rep}` id, which every candidate that
 * ran the same scenario shares.
 */
export function searchCellRunId(search: Pick<RunSearchCoordinates, 'cellId' | 'attempt'>): string {
  return `${search.cellId}:${search.attempt}`
}

export interface RunJudgeMetadata {
  model: string
  promptVersion: string
  /** [0,1] confidence the judge declared. Constant judge confidence
   *  across many runs is a fallback signal (see `canary.ts`). */
  confidence: number
  /** True if the judge degraded to a fallback path (rules-only,
   *  prior-call cache, etc.). The canary uses this to alert. */
  fallback: boolean
}

/**
 * Per-judge / per-dimension breakdown for runs scored by an ensemble of
 * judges over a multi-dimensional rubric.
 *
 * The collapsed `outcome.searchScore` / `holdoutScore` carries the
 * composite the gate uses. The full breakdown belongs here so consumers
 * can answer "which judge disagreed?", "which dimension dragged the
 * composite down?", and "did half the panel fail?" without re-running.
 *
 * `perJudge[judgeId][dim]` is the canonical source; `perDimMean` and
 * `composite` are convenience projections — derivable but precomputed so
 * downstream IRR primitives (`interRaterReliability`,
 * `corpusInterRaterAgreement`) and reporters don't pay the same
 * aggregation twice.
 *
 * Fail-loud discipline: judges that errored out land in `failedJudges`
 * by id. A missing key in `perJudge` is ambiguous (silent zero vs not
 * run); the explicit list makes a partial-failure recorded as such.
 */
export interface JudgeScoresRecord {
  /** Per-judge per-dimension scores. `{ "kimi-k2.6": { helpfulness: 0.8, clarity: 0.7 }, ... }`. */
  perJudge: Record<string, Record<string, number>>
  /** Per-dim mean across judges. Convenience — derivable from `perJudge`. */
  perDimMean: Record<string, number>
  /** Composite mean across successful judges. Mirrors the task score only
   *  when `failedJudges` is empty. */
  composite: number
  /** Judges that errored or returned an unparseable verdict. Recorded
   *  by id (e.g. `['glm-5.1']`) so a partial-failure case is explicit,
   *  not inferred from missing keys in `perJudge`. */
  failedJudges?: string[]
  /** Free-form notes the judges emitted (joined across judges or
   *  first-judge only — consumer's choice). */
  notes?: string
}

export interface RunOutcome {
  /** Score on the search/optimization split. Optional for holdout-only and
   *  execution-only records. */
  searchScore?: number
  /** Score on the held-out split. Optional for search-only and execution-only
   *  records. When both scores are absent, the run is explicitly unlabeled. */
  holdoutScore?: number
  /** Bag of any other metric the run produced — judge dimensions,
   *  pass/fail counters, latency stats, etc. Numeric only — keeps
   *  reporters honest. */
  raw: Record<string, number>
  /** Per-judge / per-dim breakdown. Consumers writing ensemble
   *  judgements populate this; substrate primitives like
   *  `interRaterReliability` and `corpusInterRaterAgreement` accept
   *  these records as input. Optional — single-judge or scalar-only
   *  runs leave it unset. */
  judgeScores?: JudgeScoresRecord
  /** Authenticity / realness verdict — did the run build the REAL thing on the
   *  intended infra, or fake it (see `./authenticity`)? Optional: only domains
   *  with an authenticity config populate it. Carried in the corpus so the
   *  flywheel / off-policy learning can optimize for real completion, not gamed
   *  pass-rate. `score` is 0-1; `gated` is the anti-Goodhart flag — a gated run
   *  must not count as a real success regardless of `score`. */
  realness?: { score: number; gated: boolean; reason?: string }
  /**
   * Per-check verdicts. An absent key is not used: a check that was not
   * measured is `{ passed: null }`. Truncated producers mark the checks past
   * their reported-name cap null and keep the counts elsewhere.
   */
  checks?: { id: string; passed: boolean | null }[]
  /** Set when a sealed errata record names a check and the output was not retained. */
  unmeasured?: { reason: 'grader-defect'; auditRef: string }
}

/**
 * Mandatory paper-grade fields for a single evaluation run. Optional
 * fields are extension points; mandatory fields throw if missing.
 *
 * Hash discipline:
 *   - `promptHash` is the sha256 of the EFFECTIVE prompt sent to the
 *     model (after any steering bundle merge).
 *   - `configHash` is the sha256 of the effective run config (model,
 *     temperature, tools, judges, splits). The pair (promptHash,
 *     configHash) uniquely identifies an experiment cell.
 *
 * Model snapshot discipline:
 *   - successful rows MUST encode a snapshot version. Moving aliases like `claude-sonnet-4-5`
 *     or `gpt-4o` remap silently; use `claude-sonnet-4-5-20250929` or `gpt-4o-2024-11-20`.
 *     A Claude id from 4.6 on (`claude-sonnet-5-5`) has no dated form and is the snapshot.
 *   - a failed, cancelled, incomplete, or otherwise unknown row may use
 *     `UNKNOWN_MODEL` when no served model was observed. This is an explicit
 *     absence marker, not a fabricated snapshot.
 */
export interface RunRecord {
  /** UUID for the run. */
  runId: string
  /** Logical experiment grouping (a treatment vs a baseline within
   *  the same sweep should share `experimentId`). */
  experimentId: string
  /** Stable identifier for the candidate (variant) being run. The
   *  promotion gate compares two `candidateId`s on matched items. */
  candidateId: string
  /** RNG seed for the run. Always recorded — silent re-seeding is
   *  the most common cause of non-reproducible numbers. */
  seed: number
  /** Model identifier with snapshot version, or the mixed/unknown marker. */
  model: string
  /** Exact provider snapshots when the run used more than one model. */
  servedModels?: string[]
  /** sha256 of the effective prompt (post-steering). */
  promptHash: string
  /** sha256 of the effective config. */
  configHash: string
  /** Git SHA the harness was run from. */
  commitSha: string
  /** End-to-end wall-clock duration in milliseconds. */
  wallMs: number
  /** Time spent queued before execution started, if known. */
  queueMs?: number
  /** Total USD cost, or null when the total is unknown. */
  costUsd: number | null
  /** Whether `costUsd` came from billing data or a price calculation, is only
   *  proven down to a floor, or is unavailable. */
  costProvenance: RunCostProvenance
  /** Token usage breakdown. */
  tokenUsage: RunTokenUsage
  /** Root-run or process terminal result. Never inferred from a child span. */
  terminalOutcome: RunTerminalOutcome
  /** Root-run or process failure reason. Valid only for a failed, cancelled,
   *  or incomplete terminal result; never populated from a child span. */
  terminalFailureReason?: string
  /** Judge-side metadata, if a judge was used. */
  judgeMetadata?: RunJudgeMetadata
  /** Per-split scores + raw bag. */
  outcome: RunOutcome
  /** Canonical task-failure class drawn from the shared
   *  `FAILURE_CLASSES` taxonomy. Producers set it only from task-result
   *  evidence. Execution errors belong in
   *  `outcome.raw.execution_error_count`. */
  failureClass?: FailureClass
  /** Free-form task-failure detail scoped under a non-success
   *  `failureClass`. It is invalid without that class. */
  failureMode?: string
  /** Which split this run was drawn from. */
  /** What the agent said it achieved, read from its own words; never a grade. */
  agentReport?: AgentReport
  splitTag: RunSplitTag
  /**
   * Stable scenario identifier the run observed or was scored against.
   * Comparison primitives match this identity rather than input order.
   */
  scenarioId: string
  /**
   * Canonical identity for the agent profile cell that produced this row:
   * profile artifact hash plus optional harness/model/prompt/reporting
   * dimensions. Use `agentProfile.cellId` to group persona sweeps and
   * longitudinal reports by the complete source profile, not by a loose
   * candidate label or opaque config hash.
   */
  agentProfile?: AgentProfileCell
  /**
   * The harness build the run was observed to run: read from its transcript, or reported by
   * its runtime through `ctx.observeHarness`. `agentProfile.harness` may be a declaration;
   * this field is only ever an observation. Absent when nothing observed the harness.
   */
  resolvedHarness?: AgentProfileHarness
  /**
   * Every harness build the run was observed to run. One build is also
   * `resolvedHarness`. Several builds stay here and are not collapsed onto the
   * profile's declared harness.
   */
  resolvedHarnesses?: AgentProfileHarness[]
  /** The search cell this run settled. When present, `runId` is
   *  `searchCellRunId(search)`. */
  search?: RunSearchCoordinates
  /** The run's trace and execution tree. Absent means the producer did not
   *  record where they are. */
  traceRef?: RunTraceRef
}

/**
 * Canonical task-result classification.
 *
 * A producer may omit classification, record explicit success, or attach
 * domain-specific detail to a non-success class. Detail can never stand alone.
 * Execution errors belong in `outcome.raw.execution_error_count`.
 */
export type RunTaskFailure =
  | { failureClass?: undefined; failureMode?: undefined }
  | { failureClass: 'success'; failureMode?: undefined }
  | {
      failureClass: Exclude<FailureClass, 'success'>
      failureMode?: string
    }

/**
 * Return task quality, preferring held-out evidence when both scores exist.
 *
 * RAW: no realness protection is applied. Built on `observedScore` rather
 * than repeating the split derivation, so only `rollout/reward.ts` reads the
 * raw fields. Anything that becomes training data must use `trainingScore` or
 * `trainingReward` instead.
 */
export function runTaskScore(record: RunRecord): number | undefined {
  const score = observedScore(record)
  return typeof score === 'number' && Number.isFinite(score) ? score : undefined
}

// ── Validation ───────────────────────────────────────────────────────

const MANDATORY_TOP_LEVEL = [
  'runId',
  'experimentId',
  'candidateId',
  'seed',
  'model',
  'promptHash',
  'configHash',
  'commitSha',
  'wallMs',
  'costUsd',
  'costProvenance',
  'tokenUsage',
  'terminalOutcome',
  'outcome',
  'splitTag',
  'scenarioId',
] as const

const SPLIT_TAGS: ReadonlyArray<RunSplitTag> = ['search', 'dev', 'holdout']
const TERMINAL_OUTCOMES: ReadonlyArray<RunTerminalOutcome> = [
  'succeeded',
  'failed',
  'cancelled',
  'incomplete',
  'unknown',
]

export class RunRecordValidationError extends ValidationError {
  readonly path: string
  constructor(message: string, path = '') {
    super(path ? `${message} (at ${path})` : message)
    this.path = path
  }
}

/**
 * Strict validator. Throws `RunRecordValidationError` on the first
 * missing or wrongly-typed field. Returns the input cast to
 * `RunRecord` on success — the validator does not coerce.
 */
export function validateRunRecord(input: unknown): RunRecord {
  if (input === null || typeof input !== 'object') {
    throw new RunRecordValidationError('expected object')
  }
  const obj = input as Record<string, unknown>

  for (const key of MANDATORY_TOP_LEVEL) {
    if (!(key in obj)) {
      throw new RunRecordValidationError(`missing mandatory field "${key}"`)
    }
  }

  expectString(obj.runId, 'runId')
  expectString(obj.experimentId, 'experimentId')
  expectString(obj.candidateId, 'candidateId')
  expectFiniteNumber(obj.seed, 'seed')
  expectString(obj.model, 'model')
  expectString(obj.promptHash, 'promptHash')
  expectString(obj.configHash, 'configHash')
  expectString(obj.commitSha, 'commitSha')
  expectNonNegativeNumber(obj.wallMs, 'wallMs')
  if (obj.queueMs !== undefined) expectNonNegativeNumber(obj.queueMs, 'queueMs')
  validateCost(obj.costUsd, obj.costProvenance)

  // Snapshot discipline: successful rows require a served model snapshot.
  // Non-success rows may carry the explicit absence marker when execution
  // stopped before a model identity was observed.
  if (obj.model === MIXED_MODELS || obj.servedModels !== undefined) {
    const problem = servedModelsProblem(obj.model, obj.servedModels)
    if (problem) throw new RunRecordValidationError(problem, 'servedModels')
  } else if (
    !modelHasSnapshot(obj.model as string) &&
    !(obj.model === UNKNOWN_MODEL && obj.terminalOutcome !== 'succeeded')
  ) {
    throw new RunRecordValidationError(
      `model "${obj.model}" lacks a snapshot version (use 'name@YYYY-MM-DD' or 'name-YYYYMMDD', or '${UNKNOWN_MODEL}' for a non-success row without a served model)`,
      'model',
    )
  }

  // Token usage.
  const tu = obj.tokenUsage
  if (tu === null || typeof tu !== 'object') {
    throw new RunRecordValidationError('tokenUsage must be an object', 'tokenUsage')
  }
  const tuRec = tu as Record<string, unknown>
  expectNonNegativeNumber(tuRec.input, 'tokenUsage.input')
  expectNonNegativeNumber(tuRec.output, 'tokenUsage.output')
  if (tuRec.tokensKnown !== undefined && tuRec.tokensKnown !== false) {
    throw new RunRecordValidationError(
      'tokensKnown must be false when present; omit it when token usage is complete',
      'tokenUsage.tokensKnown',
    )
  }
  if (tuRec.reasoning !== undefined) {
    expectNonNegativeNumber(tuRec.reasoning, 'tokenUsage.reasoning')
    if ((tuRec.reasoning as number) > (tuRec.output as number)) {
      throw new RunRecordValidationError(
        'reasoning tokens must be a subset of output tokens',
        'tokenUsage.reasoning',
      )
    }
  }
  if (tuRec.cached !== undefined) expectNonNegativeNumber(tuRec.cached, 'tokenUsage.cached')
  if (tuRec.cacheWrite !== undefined) {
    expectNonNegativeNumber(tuRec.cacheWrite, 'tokenUsage.cacheWrite')
  }

  // Judge metadata, optional.
  if (obj.judgeMetadata !== undefined) {
    const jm = obj.judgeMetadata
    if (jm === null || typeof jm !== 'object') {
      throw new RunRecordValidationError('judgeMetadata must be an object', 'judgeMetadata')
    }
    const jmRec = jm as Record<string, unknown>
    expectString(jmRec.model, 'judgeMetadata.model')
    expectString(jmRec.promptVersion, 'judgeMetadata.promptVersion')
    expectFiniteNumber(jmRec.confidence, 'judgeMetadata.confidence')
    if (typeof jmRec.fallback !== 'boolean') {
      throw new RunRecordValidationError(
        'judgeMetadata.fallback must be boolean',
        'judgeMetadata.fallback',
      )
    }
  }

  // Outcome.
  const out = obj.outcome
  if (out === null || typeof out !== 'object') {
    throw new RunRecordValidationError('outcome must be an object', 'outcome')
  }
  const outRec = out as Record<string, unknown>
  if (outRec.searchScore !== undefined)
    expectFiniteNumber(outRec.searchScore, 'outcome.searchScore')
  if (outRec.holdoutScore !== undefined)
    expectFiniteNumber(outRec.holdoutScore, 'outcome.holdoutScore')
  const raw = outRec.raw
  if (raw === null || typeof raw !== 'object') {
    throw new RunRecordValidationError('outcome.raw must be an object', 'outcome.raw')
  }
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    expectFiniteNumber(v, `outcome.raw.${k}`)
  }
  // Realness verdict, optional.
  if (outRec.realness !== undefined) {
    const r = outRec.realness
    if (r === null || typeof r !== 'object') {
      throw new RunRecordValidationError('outcome.realness must be an object', 'outcome.realness')
    }
    const rr = r as Record<string, unknown>
    expectFiniteNumber(rr.score, 'outcome.realness.score')
    if (typeof rr.gated !== 'boolean') {
      throw new RunRecordValidationError(
        'outcome.realness.gated must be a boolean',
        'outcome.realness.gated',
      )
    }
  }

  // Per-judge / per-dim breakdown, optional.
  if (outRec.judgeScores !== undefined) {
    validateJudgeScores(outRec.judgeScores, 'outcome.judgeScores')
  }
  if (outRec.checks !== undefined) validateOutcomeChecks(outRec.checks, 'outcome.checks')
  if (outRec.unmeasured !== undefined) validateUnmeasured(outRec.unmeasured, 'outcome.unmeasured')

  // Failure mode optional.
  if (
    obj.failureClass !== undefined &&
    (typeof obj.failureClass !== 'string' ||
      !FAILURE_CLASSES.includes(obj.failureClass as FailureClass))
  ) {
    throw new RunRecordValidationError(
      `failureClass must be one of ${FAILURE_CLASSES.join(', ')}`,
      'failureClass',
    )
  }
  if (obj.failureMode !== undefined) {
    expectString(obj.failureMode, 'failureMode')
    if (obj.failureClass === undefined || obj.failureClass === 'success') {
      throw new RunRecordValidationError(
        'failureMode requires a non-success failureClass',
        'failureMode',
      )
    }
  }

  if (
    typeof obj.terminalOutcome !== 'string' ||
    !TERMINAL_OUTCOMES.includes(obj.terminalOutcome as RunTerminalOutcome)
  ) {
    throw new RunRecordValidationError(
      `terminalOutcome must be one of ${TERMINAL_OUTCOMES.join(', ')}`,
      'terminalOutcome',
    )
  }
  if (obj.terminalFailureReason !== undefined) {
    expectString(obj.terminalFailureReason, 'terminalFailureReason')
    if (
      obj.terminalOutcome !== 'failed' &&
      obj.terminalOutcome !== 'cancelled' &&
      obj.terminalOutcome !== 'incomplete'
    ) {
      throw new RunRecordValidationError(
        'terminalFailureReason requires terminalOutcome failed, cancelled, or incomplete',
        'terminalFailureReason',
      )
    }
  }

  if (obj.agentProfile !== undefined) {
    try {
      const profile = validateAgentProfileCell(obj.agentProfile)
      if (profile.model !== undefined && profile.model !== obj.model) {
        throw new RunRecordValidationError(
          `agentProfile.model "${profile.model}" does not match model "${obj.model}"`,
          'agentProfile.model',
        )
      }
      if (profile.promptHash !== undefined && profile.promptHash !== obj.promptHash) {
        throw new RunRecordValidationError(
          `agentProfile.promptHash "${profile.promptHash}" does not match promptHash "${obj.promptHash}"`,
          'agentProfile.promptHash',
        )
      }
    } catch (error) {
      if (error instanceof RunRecordValidationError) throw error
      if (error instanceof Error) {
        throw new RunRecordValidationError(error.message, 'agentProfile')
      }
      throw error
    }
  }

  expectString(obj.scenarioId, 'scenarioId')

  if (obj.resolvedHarness !== undefined) validateHarness(obj.resolvedHarness, 'resolvedHarness')
  if (obj.resolvedHarnesses !== undefined) {
    if (!Array.isArray(obj.resolvedHarnesses) || obj.resolvedHarnesses.length === 0) {
      throw new RunRecordValidationError(
        'resolvedHarnesses must be a non-empty array',
        'resolvedHarnesses',
      )
    }
    for (const [index, harness] of obj.resolvedHarnesses.entries()) {
      validateHarness(harness, `resolvedHarnesses.${index}`)
    }
  }

  if (obj.search !== undefined) validateSearchCoordinates(obj.search, obj.runId as string)
  if (obj.traceRef !== undefined) validateTraceRef(obj.traceRef)
  if (obj.agentReport !== undefined) validateAgentReport(obj.agentReport)

  // Split tag.
  if (typeof obj.splitTag !== 'string' || !SPLIT_TAGS.includes(obj.splitTag as RunSplitTag)) {
    throw new RunRecordValidationError(
      `splitTag must be one of ${SPLIT_TAGS.join(', ')}, got ${String(obj.splitTag)}`,
      'splitTag',
    )
  }

  return input as RunRecord
}

function validateCost(costUsd: unknown, provenance: unknown): void {
  if (provenance === null || typeof provenance !== 'object') {
    throw new RunRecordValidationError('costProvenance must be an object', 'costProvenance')
  }
  const value = provenance as Record<string, unknown>
  if (
    value.kind !== 'observed' &&
    value.kind !== 'estimated' &&
    value.kind !== 'lower-bound' &&
    value.kind !== 'uncaptured'
  ) {
    throw new RunRecordValidationError(
      'costProvenance.kind must be observed, estimated, lower-bound, or uncaptured',
      'costProvenance.kind',
    )
  }
  if (value.kind === 'lower-bound') {
    if (value.usd !== null) {
      throw new RunRecordValidationError(
        'lower-bound costProvenance.usd must be null; the floor is knownLowerBoundUsd',
        'costProvenance.usd',
      )
    }
    if (costUsd !== null) {
      throw new RunRecordValidationError(
        'lower-bound cost requires costUsd to be null; a floor is not a total',
        'costUsd',
      )
    }
    expectFiniteNumber(value.knownLowerBoundUsd, 'costProvenance.knownLowerBoundUsd')
    if ((value.knownLowerBoundUsd as number) <= 0) {
      throw new RunRecordValidationError(
        "a lower bound must be positive; write a $0 floor as { kind: 'uncaptured', usd: null }",
        'costProvenance.knownLowerBoundUsd',
      )
    }
    return
  }
  // A record must never read as a total it cannot support, so an uncaptured
  // cost carries no number at all. A matrix `CellResult` keeps its known
  // subtotal instead, because a cost ceiling must charge the part it can see;
  // converting one to the other drops that subtotal.
  if (value.kind === 'uncaptured') {
    if (value.usd !== null) {
      throw new RunRecordValidationError(
        'uncaptured costProvenance.usd must be null',
        'costProvenance.usd',
      )
    }
    if (costUsd !== null) {
      throw new RunRecordValidationError('uncaptured cost requires costUsd to be null', 'costUsd')
    }
    return
  }
  expectNonNegativeNumber(costUsd, 'costUsd')
  expectNonNegativeNumber(value.usd, 'costProvenance.usd')
  if (value.usd !== costUsd) {
    throw new RunRecordValidationError(
      'costProvenance.usd must equal costUsd',
      'costProvenance.usd',
    )
  }
}

function validateSearchCoordinates(value: unknown, runId: string): void {
  if (value === null || typeof value !== 'object') {
    throw new RunRecordValidationError('search must be an object', 'search')
  }
  const search = value as Record<string, unknown>
  expectString(search.searchId, 'search.searchId')
  expectString(search.nodeId, 'search.nodeId')
  expectString(search.cellId, 'search.cellId')
  if (!Number.isSafeInteger(search.attempt) || (search.attempt as number) < 1) {
    throw new RunRecordValidationError('expected an integer from 1', 'search.attempt')
  }
  const expected = searchCellRunId(search as unknown as RunSearchCoordinates)
  if (runId !== expected) {
    throw new RunRecordValidationError(
      `runId "${runId}" must be "${expected}", the search cell and attempt it settled`,
      'runId',
    )
  }
}

const AGENT_REPORT_STATUSES = new Set(['complete', 'partial', 'blocked', 'none'])

function validateAgentReport(report: unknown): void {
  if (report === null || typeof report !== 'object') {
    throw new RunRecordValidationError('agentReport must be an object', 'agentReport')
  }
  const { status, source, evidenceRef, problems } = report as Record<string, unknown>
  if (status !== null && !(typeof status === 'string' && AGENT_REPORT_STATUSES.has(status))) {
    throw new RunRecordValidationError(
      'agentReport.status must be complete, partial, blocked, none or null',
      'agentReport.status',
    )
  }
  expectString(source, 'agentReport.source')
  if (evidenceRef !== undefined) expectString(evidenceRef, 'agentReport.evidenceRef')
  if (problems === undefined) return
  if (!Array.isArray(problems)) {
    throw new RunRecordValidationError(
      'agentReport.problems must be an array',
      'agentReport.problems',
    )
  }
  for (const [index, problem] of problems.entries()) {
    validateReportedProblem(problem, `agentReport.problems.${index}`)
  }
}

const PROBLEM_VERDICTS = new Set(['confirmed', 'refuted', 'inconclusive'])
const PROBLEM_DEFECTS = new Set(['task', 'environment'])

/** The claim is read by its owner, agent-interface; the check is this package's shape. */
function validateReportedProblem(value: unknown, field: string): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new RunRecordValidationError(`${field} must be an object`, field)
  }
  const { report, verification } = value as Record<string, unknown>
  const parsed = parseAgentProblemReport(report)
  if (!parsed.success) {
    throw new RunRecordValidationError(
      `${field}.report is not an agent problem report: ${parsed.issues.join('; ')}`,
      `${field}.report`,
    )
  }
  if (verification === undefined) return
  if (verification === null || typeof verification !== 'object' || Array.isArray(verification)) {
    throw new RunRecordValidationError(
      `${field}.verification must be an object`,
      `${field}.verification`,
    )
  }
  const check = verification as Record<string, unknown>
  if (typeof check.verdict !== 'string' || !PROBLEM_VERDICTS.has(check.verdict)) {
    throw new RunRecordValidationError(
      `${field}.verification.verdict must be confirmed, refuted or inconclusive`,
      `${field}.verification.verdict`,
    )
  }
  expectString(check.verifier, `${field}.verification.verifier`)
  expectString(check.reason, `${field}.verification.reason`)
  if (check.evidenceRef !== undefined) {
    expectString(check.evidenceRef, `${field}.verification.evidenceRef`)
  }
  if (check.defect !== undefined) {
    if (typeof check.defect !== 'string' || !PROBLEM_DEFECTS.has(check.defect)) {
      throw new RunRecordValidationError(
        `${field}.verification.defect must be task or environment`,
        `${field}.verification.defect`,
      )
    }
    if (check.verdict !== 'confirmed') {
      throw new RunRecordValidationError(
        `${field}.verification.defect charges a confirmed problem only`,
        `${field}.verification.defect`,
      )
    }
  }
  if (
    check.verdict === 'confirmed' &&
    check.defect === undefined &&
    problemKindDefect(parsed.report.kind) === null
  ) {
    throw new RunRecordValidationError(
      `${field}.verification confirms a '${parsed.report.kind}' problem without naming its defect`,
      `${field}.verification.defect`,
    )
  }
}

function validateTraceRef(value: unknown): void {
  if (value === null || typeof value !== 'object') {
    throw new RunRecordValidationError('traceRef must be an object', 'traceRef')
  }
  const ref = value as Record<string, unknown>
  expectString(ref.traceId, 'traceRef.traceId')
  if (ref.execRunId !== undefined) expectString(ref.execRunId, 'traceRef.execRunId')
}

/** Boolean validator — convenience for filtering arrays. */
export function isRunRecord(input: unknown): input is RunRecord {
  try {
    validateRunRecord(input)
    return true
  } catch {
    return false
  }
}

/** Non-throwing validator — returns a discriminated union. */
export function parseRunRecordSafe(
  input: unknown,
): { ok: true; value: RunRecord } | { ok: false; error: RunRecordValidationError } {
  try {
    return { ok: true, value: validateRunRecord(input) }
  } catch (e) {
    if (e instanceof RunRecordValidationError) return { ok: false, error: e }
    throw e
  }
}

// ── Internals ────────────────────────────────────────────────────────

function validateHarness(value: unknown, path: string): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new RunRecordValidationError('expected object', path)
  }
  const harness = value as Record<string, unknown>
  expectString(harness.id, `${path}.id`)
  if (harness.version !== undefined) expectString(harness.version, `${path}.version`)
  if (harness.hash !== undefined) expectString(harness.hash, `${path}.hash`)
}

function expectString(value: unknown, path: string): void {
  if (typeof value !== 'string' || value.length === 0) {
    throw new RunRecordValidationError(`expected non-empty string`, path)
  }
}

function expectFiniteNumber(value: unknown, path: string): void {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RunRecordValidationError(`expected finite number`, path)
  }
}

function expectNonNegativeNumber(value: unknown, path: string): void {
  expectFiniteNumber(value, path)
  if ((value as number) < 0) {
    throw new RunRecordValidationError('expected non-negative number', path)
  }
}

function validateOutcomeChecks(value: unknown, path: string): void {
  if (!Array.isArray(value)) {
    throw new RunRecordValidationError('checks must be an array', path)
  }
  for (const [index, check] of value.entries()) {
    if (check === null || typeof check !== 'object') {
      throw new RunRecordValidationError('check must be an object', `${path}.${index}`)
    }
    const rec = check as Record<string, unknown>
    expectString(rec.id, `${path}.${index}.id`)
    if (typeof rec.passed !== 'boolean' && rec.passed !== null) {
      throw new RunRecordValidationError(
        'check.passed must be a boolean or null',
        `${path}.${index}.passed`,
      )
    }
  }
}

function validateUnmeasured(value: unknown, path: string): void {
  if (value === null || typeof value !== 'object') {
    throw new RunRecordValidationError('unmeasured must be an object', path)
  }
  const rec = value as Record<string, unknown>
  if (rec.reason !== 'grader-defect') {
    throw new RunRecordValidationError(
      "unmeasured.reason must be 'grader-defect'",
      `${path}.reason`,
    )
  }
  expectString(rec.auditRef, `${path}.auditRef`)
}

function validateJudgeScores(value: unknown, path: string): void {
  if (value === null || typeof value !== 'object') {
    throw new RunRecordValidationError('judgeScores must be an object', path)
  }
  const rec = value as Record<string, unknown>

  const perJudge = rec.perJudge
  if (perJudge === null || typeof perJudge !== 'object') {
    throw new RunRecordValidationError('perJudge must be an object', `${path}.perJudge`)
  }
  for (const [judgeId, dims] of Object.entries(perJudge as Record<string, unknown>)) {
    if (dims === null || typeof dims !== 'object') {
      throw new RunRecordValidationError(
        'per-judge entry must be an object of dimension scores',
        `${path}.perJudge.${judgeId}`,
      )
    }
    for (const [dim, score] of Object.entries(dims as Record<string, unknown>)) {
      expectFiniteNumber(score, `${path}.perJudge.${judgeId}.${dim}`)
    }
  }

  const perDimMean = rec.perDimMean
  if (perDimMean === null || typeof perDimMean !== 'object') {
    throw new RunRecordValidationError('perDimMean must be an object', `${path}.perDimMean`)
  }
  for (const [dim, mean] of Object.entries(perDimMean as Record<string, unknown>)) {
    expectFiniteNumber(mean, `${path}.perDimMean.${dim}`)
  }

  expectFiniteNumber(rec.composite, `${path}.composite`)

  if (rec.failedJudges !== undefined) {
    if (!Array.isArray(rec.failedJudges)) {
      throw new RunRecordValidationError(
        'failedJudges must be an array of strings',
        `${path}.failedJudges`,
      )
    }
    for (let i = 0; i < rec.failedJudges.length; i++) {
      const id = rec.failedJudges[i]
      if (typeof id !== 'string' || id.length === 0) {
        throw new RunRecordValidationError(
          'failedJudges entry must be a non-empty string',
          `${path}.failedJudges[${i}]`,
        )
      }
    }
  }

  if (rec.notes !== undefined && typeof rec.notes !== 'string') {
    throw new RunRecordValidationError('notes must be a string', `${path}.notes`)
  }
}

/**
 * The one snapshot grammar for provider model ids: the pinned name and its snapshot token, or
 * nothing for a moving alias. A routing tier (`:free`, `:batch`) may follow the snapshot. Pinned
 * forms: one opaque `@token`, a Vertex-style `:date-token` or Bedrock-style `:0` revision, a valid
 * ISO or compact date, Router's `-MMDD`, otherwise a `-YYMM` release (`devstral-2512`), and Claude
 * ids from 4.6 on, which Anthropic serves under one fixed id with no dated form (`claude-sonnet-5`,
 * `claude-sonnet-4.6`; the id is its own snapshot, token `''`).
 * Routing selectors such as `@preset/name`, impossible dates, a token ending in `.` or `-`,
 * surrounding whitespace and older Claude aliases (`claude-sonnet-4-5`) pin nothing.
 */
export function modelSnapshot(model: string): { name: string; snapshot: string } | undefined {
  if (model.trim() !== model) return undefined
  const id = model.replace(/:(?:batch|free)$/iu, '')
  const tagged =
    /^([^@]+)@([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)$/u.exec(id) ??
    /^(.+):(date-[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?|\d(?:[\d._-]*\d)?)$/iu.exec(id)
  if (tagged) return { name: tagged[1]!, snapshot: tagged[2]! }
  const dated =
    /^(.+)-(\d{4})-(\d{2})-(\d{2})$/u.exec(id) ??
    /^(.+)-(\d{4})(\d{2})(\d{2})$/u.exec(id) ??
    /^(.+)-()(\d{2})(\d{2})$/u.exec(id)
  if (dated && validSnapshotDate(dated[2] || undefined, dated[3]!, dated[4]!))
    return { name: dated[1]!, snapshot: id.slice(dated[1]!.length + 1) }
  const release = /^(.+)-(2\d(?:0[1-9]|1[0-2]))$/u.exec(id)
  if (release) return { name: release[1]!, snapshot: release[2]! }
  const claude = /(?:^|\/)claude-[a-z]+-(\d{1,2})(?:[.-](\d{1,2}))?$/iu.exec(id)
  if (claude && Number(claude[1]) * 100 + Number(claude[2] ?? 0) >= 406)
    return { name: id, snapshot: '' }
  return undefined
}

/** Whether a model id pins a snapshot under {@link modelSnapshot}. */
export function modelHasSnapshot(model: string): boolean {
  return modelSnapshot(model) !== undefined
}

function validSnapshotDate(year: string | undefined, month: string, day: string): boolean {
  const monthNumber = Number(month)
  const dayNumber = Number(day)
  if (!Number.isInteger(monthNumber) || monthNumber < 1 || monthNumber > 12) return false

  const yearNumber = year === undefined ? undefined : Number(year)
  const leapYear =
    yearNumber === undefined ||
    (yearNumber % 4 === 0 && (yearNumber % 100 !== 0 || yearNumber % 400 === 0))
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  return Number.isInteger(dayNumber) && dayNumber >= 1 && dayNumber <= daysInMonth[monthNumber - 1]!
}
