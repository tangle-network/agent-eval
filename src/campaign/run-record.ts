import type { AgentProfileCell } from '../agent-profile-cell'
import type { CostProvenance } from '../cost-ledger'
import type {
  JudgeScoresRecord,
  RunCostProvenance,
  RunOutcome,
  RunRecord,
  RunSearchCoordinates,
  RunSplitTag,
  RunTerminalOutcome,
  RunTraceRef,
} from '../run-record'
import { validateRunRecord } from '../run-record'
import { mean } from '../statistics/mean'
import type { CampaignCellResult, JudgeScore } from './types'

interface CampaignCellRunRecordOptions {
  /** With `search`, this must be `searchCellRunId(search)`. */
  runId: string
  experimentId: string
  candidateId: string
  model: string
  servedModels?: string[]
  promptHash: string
  configHash: string
  commitSha: string
  splitTag: RunSplitTag
  seed?: number
  scenarioId?: string
  /** Estimated total for a cell that proved no spend at all. A cell that
   *  proved part of its spend keeps that floor instead. */
  defaultCostUsd?: number
  agentProfile?: AgentProfileCell
  raw?: Record<string, number>
  search?: RunSearchCoordinates
}

interface CampaignCellQualityProjection {
  score?: number
  judgeScores?: JudgeScoresRecord
  successfulJudgeScores: Record<string, JudgeScore>
  failedJudges: string[]
  raw: Record<string, number>
}

/**
 * A campaign cell carried a judge score without a `dimensions` record.
 *
 * Two exported types share the name `JudgeScore`: the campaign verdict
 * (`{ dimensions, composite, notes }` from `@tangle-network/agent-eval/campaign`)
 * and the root export's flat per-dimension row (`{ judgeName, dimension, score }`
 * from `@tangle-network/agent-eval`). Campaign aggregation accepts only the
 * campaign shape; the flat shape previously crashed here with an opaque
 * TypeError deep inside aggregation.
 */
export class CampaignJudgeScoreShapeError extends TypeError {
  constructor(judgeName: string) {
    super(
      `campaign cell judge '${judgeName}' carries a score without a 'dimensions' record. ` +
        `Use the campaign JudgeScore ({ dimensions, composite, notes }) from ` +
        `'@tangle-network/agent-eval/campaign'; the root export's JudgeScore ` +
        `({ judgeName, dimension, score }) is a different type with the same name.`,
    )
    this.name = 'CampaignJudgeScoreShapeError'
  }
}

interface CampaignCellExecutionEvidence {
  terminalOutcome: RunTerminalOutcome
  executionErrorCount?: number
  judgeErrorCount?: number
  unclassifiedErrorCount?: number
  terminalFailureReason?: string
}

/**
 * Project one campaign cell into the canonical run format.
 *
 * A dispatch error establishes terminal execution failure. A judge error only
 * establishes that quality measurement failed after dispatch completed.
 * Failures without a stage remain unknown. No failure becomes a zero-quality
 * label.
 */
export function campaignCellToRunRecord<TArtifact>(
  cell: CampaignCellResult<TArtifact>,
  options: CampaignCellRunRecordOptions,
): RunRecord {
  const quality = projectCampaignCellQuality(cell)
  const execution = campaignCellExecutionEvidence(cell)
  const judgeErrorCount = Math.max(
    quality.raw.judge_error_count ?? 0,
    execution.judgeErrorCount ?? 0,
  )
  const costProvenance = campaignCellRunCostProvenance(cell, options.defaultCostUsd)
  const costUsd = costProvenance.usd
  const raw: Record<string, number> = {
    ...finiteMetrics(options.raw),
    ...quality.raw,
    rep: cell.rep,
    duration_ms: cell.durationMs,
    ...(costUsd === null ? {} : { cost_usd: costUsd }),
    tokens_input: cell.tokenUsage.input,
    tokens_output: cell.tokenUsage.output,
    tokens_known: cell.tokenUsage.tokensKnown === false ? 0 : 1,
    latency_ms: cell.durationMs,
    ...(cell.dispatchMs === undefined ? {} : { dispatch_ms: cell.dispatchMs }),
    ...(execution.executionErrorCount === undefined
      ? {}
      : { execution_error_count: execution.executionErrorCount }),
    ...(judgeErrorCount > 0 ? { judge_error_count: judgeErrorCount } : {}),
    ...(execution.unclassifiedErrorCount === undefined
      ? {}
      : { unclassified_error_count: execution.unclassifiedErrorCount }),
  }
  if (typeof cell.generation === 'number') raw.generation = cell.generation
  if (cell.tokenUsage.reasoning !== undefined) {
    raw.tokens_reasoning = cell.tokenUsage.reasoning
  }
  if (cell.tokenUsage.cached !== undefined) raw.tokens_cached = cell.tokenUsage.cached
  if (cell.tokenUsage.cacheWrite !== undefined) {
    raw.tokens_cache_write = cell.tokenUsage.cacheWrite
  }
  if (cell.tokenUsage.tokensKnown !== false && costUsd !== null && costUsd > 0) {
    raw.tokens_per_dollar = (cell.tokenUsage.input + cell.tokenUsage.output) / costUsd
  }
  if (costUsd !== null && quality.score !== undefined && quality.score > 0.01) {
    raw.cost_per_quality = costUsd / quality.score
  }

  const traceRef = campaignCellRunTraceRef(cell)
  const outcome: RunOutcome = {
    raw,
    ...(quality.judgeScores ? { judgeScores: quality.judgeScores } : {}),
  }
  if (quality.score !== undefined) {
    if (options.splitTag === 'holdout') outcome.holdoutScore = quality.score
    else outcome.searchScore = quality.score
  }

  return validateRunRecord({
    runId: options.runId,
    experimentId: options.experimentId,
    candidateId: options.candidateId,
    seed: options.seed ?? cell.seed,
    model: options.model,
    ...(options.servedModels === undefined ? {} : { servedModels: [...options.servedModels] }),
    promptHash: options.promptHash,
    configHash: options.configHash,
    commitSha: options.commitSha,
    wallMs: cell.durationMs,
    costUsd,
    costProvenance,
    tokenUsage: { ...cell.tokenUsage },
    terminalOutcome: execution.terminalOutcome,
    ...(execution.terminalFailureReason
      ? { terminalFailureReason: execution.terminalFailureReason }
      : {}),
    outcome,
    splitTag: options.splitTag,
    scenarioId: options.scenarioId ?? cell.scenarioId,
    ...(options.agentProfile ? { agentProfile: options.agentProfile } : {}),
    ...(cell.resolvedHarness ? { resolvedHarness: { ...cell.resolvedHarness } } : {}),
    ...(cell.resolvedHarnesses && cell.resolvedHarnesses.length > 0
      ? { resolvedHarnesses: cell.resolvedHarnesses.map((harness) => ({ ...harness })) }
      : {}),
    ...(options.search ? { search: options.search } : {}),
    ...(traceRef ? { traceRef } : {}),
    ...(cell.agentReport ? { agentReport: structuredClone(cell.agentReport) } : {}),
  })
}

/**
 * The trace the cell's measuring attempt wrote, as a RunRecord names it. A
 * cell whose trace is unknown (a writer with no trace identity, tracing off,
 * a record from before cells named their trace) leaves the record without
 * one, so an unknown trace never reads as a known one.
 */
function campaignCellRunTraceRef<TArtifact>(
  cell: CampaignCellResult<TArtifact>,
): RunTraceRef | undefined {
  const ref = cell.traceRef
  if (ref === undefined || !('traceId' in ref)) return undefined
  return {
    traceId: ref.traceId,
    ...(ref.execRunId === null ? {} : { execRunId: ref.execRunId }),
  }
}

/**
 * A cell's cost as a RunRecord states it. An uncaptured cell's `costUsd` is
 * the spend its receipts proved, so a positive one is the run's floor. The
 * caller's `defaultCostUsd` stands in only when nothing was proved: a proven
 * floor is never replaced by a guess.
 */
function campaignCellRunCostProvenance<TArtifact>(
  cell: CampaignCellResult<TArtifact>,
  defaultCostUsd: number | undefined,
): RunCostProvenance {
  const provenance = campaignCellCostProvenance(cell)
  if (provenance.kind !== 'uncaptured') return provenance
  if (cell.costUsd > 0) return { kind: 'lower-bound', usd: null, knownLowerBoundUsd: cell.costUsd }
  return defaultCostUsd === undefined ? provenance : { kind: 'estimated', usd: defaultCostUsd }
}

/**
 * Validate the cost fields that cross campaign cache and RunRecord boundaries.
 * `costUsd` is a known subtotal for uncaptured cells, but it must equal the
 * authoritative total whenever that total is observed or estimated.
 */
export function campaignCellCostProvenance<TArtifact>(
  cell: Pick<CampaignCellResult<TArtifact>, 'cellId' | 'costUsd' | 'costProvenance'>,
): CostProvenance {
  if (!Number.isFinite(cell.costUsd) || cell.costUsd < 0) {
    throw new Error(`campaign cell '${cell.cellId}' has invalid costUsd`)
  }
  const provenance = cell.costProvenance
  if (!provenance || typeof provenance !== 'object') {
    throw new Error(`campaign cell '${cell.cellId}' has no costProvenance`)
  }
  if (provenance.kind === 'uncaptured') {
    if (provenance.usd !== null) {
      throw new Error(`campaign cell '${cell.cellId}' has invalid uncaptured costProvenance`)
    }
    return { kind: 'uncaptured', usd: null }
  }
  if (
    (provenance.kind !== 'observed' && provenance.kind !== 'estimated') ||
    !Number.isFinite(provenance.usd) ||
    provenance.usd < 0
  ) {
    throw new Error(`campaign cell '${cell.cellId}' has invalid costProvenance`)
  }
  if (provenance.usd !== cell.costUsd) {
    throw new Error(`campaign cell '${cell.cellId}' has costUsd inconsistent with costProvenance`)
  }
  return { kind: provenance.kind, usd: provenance.usd }
}

function campaignCellExecutionEvidence<TArtifact>(
  cell: CampaignCellResult<TArtifact>,
): CampaignCellExecutionEvidence {
  if (cell.errorStage === 'dispatch') {
    return {
      terminalOutcome: 'failed',
      executionErrorCount: 1,
      ...(cell.error ? { terminalFailureReason: cell.error } : {}),
    }
  }
  if (cell.errorStage === 'judge') {
    return {
      terminalOutcome: 'succeeded',
      executionErrorCount: 0,
      judgeErrorCount: 1,
    }
  }
  if (!cell.error) {
    return { terminalOutcome: 'succeeded', executionErrorCount: 0 }
  }
  return {
    terminalOutcome: 'unknown',
    unclassifiedErrorCount: 1,
  }
}

/**
 * Produce the only task-quality view used by campaign aggregates and exports.
 *
 * Successful judge results remain available for diagnosis after another judge
 * fails, but a task score exists only for an error-free cell whose reported
 * judge values are all finite.
 */
export function projectCampaignCellQuality<TArtifact>(
  cell: CampaignCellResult<TArtifact>,
): CampaignCellQualityProjection {
  if (cell.errorStage === 'dispatch') {
    return { successfulJudgeScores: {}, failedJudges: [], raw: {} }
  }

  const perJudge: Record<string, Record<string, number>> = {}
  const successfulJudgeScores: Record<string, JudgeScore> = {}
  const dimensionValues = new Map<string, number[]>()
  const composites: number[] = []
  const notes: string[] = []
  const failedJudges = new Set<string>(
    cell.errorStage === 'judge' ? [cell.errorJudge ?? 'unknown-judge'] : [],
  )
  const raw: Record<string, number> = {}

  for (const [judgeName, score] of Object.entries(cell.judgeScores)) {
    const dimensionsShape = (score as { dimensions?: unknown }).dimensions
    if (
      typeof dimensionsShape !== 'object' ||
      dimensionsShape === null ||
      Array.isArray(dimensionsShape)
    ) {
      throw new CampaignJudgeScoreShapeError(judgeName)
    }
    const finiteDimensions = Object.values(score.dimensions).every(Number.isFinite)
    if (score.failed || !Number.isFinite(score.composite) || !finiteDimensions) {
      failedJudges.add(judgeName)
      continue
    }

    composites.push(score.composite)
    successfulJudgeScores[judgeName] = score
    const dimensions = { ...score.dimensions }
    perJudge[judgeName] = dimensions
    for (const [dimension, value] of Object.entries(dimensions)) {
      raw[`${judgeName}.${dimension}`] = value
      const values = dimensionValues.get(dimension) ?? []
      values.push(value)
      dimensionValues.set(dimension, values)
    }
    if (score.notes) notes.push(`${judgeName}: ${score.notes}`)
    for (const failedJudge of score.failedJudges ?? []) {
      failedJudges.add(`${judgeName}/${failedJudge}`)
    }
  }

  if (failedJudges.size > 0) raw.judge_error_count = failedJudges.size
  const sortedFailedJudges = [...failedJudges].sort()
  if (composites.length === 0) {
    return {
      successfulJudgeScores,
      failedJudges: sortedFailedJudges,
      raw,
    }
  }

  const composite = mean(composites)
  const perDimMean = Object.fromEntries(
    [...dimensionValues.entries()].map(([dimension, values]) => [dimension, mean(values)]),
  )
  const complete =
    cell.error === undefined && cell.errorStage === undefined && failedJudges.size === 0
  if (complete) raw.composite = composite

  return {
    ...(complete ? { score: composite } : {}),
    raw,
    successfulJudgeScores,
    failedJudges: sortedFailedJudges,
    judgeScores: {
      perJudge,
      perDimMean,
      composite,
      ...(sortedFailedJudges.length > 0 ? { failedJudges: sortedFailedJudges } : {}),
      ...(notes.length > 0 ? { notes: notes.join(' | ') } : {}),
    },
  }
}

function finiteMetrics(metrics: Record<string, number> | undefined): Record<string, number> {
  const finite: Record<string, number> = {}
  for (const [key, value] of Object.entries(metrics ?? {})) {
    if (Number.isFinite(value)) finite[key] = value
  }
  return finite
}
