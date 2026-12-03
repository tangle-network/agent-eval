/**
 * Campaign measurements as search-ledger facts.
 *
 * A search executor that measures a node with a one-cell `runCampaign` gets
 * back a `CampaignCellResult`; `cell-settled` records its outcome, accounting
 * and identity. A proposer that makes paid calls leaves cost receipts;
 * `operation-recorded` records their accounting and what ran. These are the
 * one mapping between the two, shared by `runOptimization` and by executors
 * and proposers outside this package.
 */

import type { CostReceipt } from '../cost-ledger'
import type { JudgePlantRecord } from '../meta-eval/plants'
import { isMixedModelList, MIXED_MODELS, modelHasSnapshot } from '../run-record'
import { cellReceiptModels } from './cell-cache'
import { projectCampaignCellQuality } from './run-record'
import type { SearchCellResult } from './search-kernel'
import type {
  SearchArtifactRef,
  SearchAttemptAccounting,
  SearchExecutionIdentity,
  SearchModelIdentity,
  SearchOperationRecordedEvent,
  SearchTaskOutcome,
  SearchTraceRef,
  SearchUnknown,
} from './search-ledger-types'
import { searchTokenAccounting } from './search-token-accounting'
import type { CampaignCellResult } from './types'

/**
 * The facts `cell-settled` records about one campaign cell, without its
 * artifact. JSON-safe, so a producer that measures cells out of process (the
 * external-optimizer evaluation callback) can keep them in its observation log
 * and record them later through the same mapping as an in-process executor.
 */
export interface CampaignCellMeasurement {
  /** The campaign's cell id, `<scenarioId>:<rep>`; unique within one campaign only. */
  cellId: string
  scenarioId: string
  rep: number
  /** The attempt that produced the result; null on a historical cached record without one. */
  attempt: { runAttemptId: string; number: number } | null
  /** runCampaign read this result from its cache instead of dispatching it. */
  cached: boolean
  outcome: SearchTaskOutcome
  accounting: SearchAttemptAccounting
  /** The model every agent receipt in the cell reported; absent for none or several. */
  resolvedModel?: string
  /** The separately reported snapshots when that attempt used multiple models. */
  resolvedModels?: string[]
  durationMs: number
  /** The trace the measuring attempt's spans went to, or unknown with the
   *  reason. Absent in observation logs written before cells carried it. */
  traceRef?: SearchTraceRef
  /** Content-addressed evidence returned by the judges of this attempt. */
  artifacts?: SearchArtifactRef[]
}

/**
 * Project a campaign cell onto what `cell-settled` records: `passed` with the
 * composite, each judge's composite and each judge dimension when every judge
 * scored it, else `errored`, never retryable, because `runCampaign` already
 * applied its own retry policy; its tokens and cost, with an uncaptured cost
 * kept as a lower bound; the attempt that produced it and the trace its spans
 * went to.
 */
export function campaignCellMeasurement<TArtifact>(
  cell: CampaignCellResult<TArtifact>,
): CampaignCellMeasurement {
  const artifacts = Object.values(cell.judgeScores).flatMap((score) => score.artifacts ?? [])
  const measurement: CampaignCellMeasurement = {
    cellId: cell.cellId,
    scenarioId: cell.scenarioId,
    rep: cell.rep,
    attempt: cell.attempt
      ? { runAttemptId: cell.attempt.runAttemptId, number: cell.attempt.number }
      : null,
    cached: cell.cached,
    outcome: campaignCellOutcome(cell),
    accounting: campaignCellAccounting(cell),
    ...(cell.resolvedModel === undefined ? {} : { resolvedModel: cell.resolvedModel }),
    ...(cell.resolvedModels && cell.resolvedModels.length > 1
      ? { resolvedModels: [...cell.resolvedModels] }
      : {}),
    durationMs: cell.durationMs,
    ...(artifacts.length > 0 ? { artifacts } : {}),
  }
  return { ...measurement, traceRef: cell.traceRef ?? campaignCellTraceUnknown(measurement) }
}

/**
 * What `cell-settled` records for one campaign cell, or for its measurement:
 * the outcome and accounting of `campaignCellMeasurement`, the model the cell
 * resolved, else the declared one, its duration, and the trace its trace
 * writer named. A cell or measurement recorded before cells carried a trace
 * keeps an unknown reference that names the attempt whose trace writer
 * received its spans.
 *
 * `judgePlants` is what the cell's judge did with the planted items it graded
 * beside the real output (`gradeWithPlants`). A scored outcome records it,
 * which is where the claim reads its judge error per node.
 */
export function campaignCellSearchResult<TArtifact>(
  cell: CampaignCellResult<TArtifact> | CampaignCellMeasurement,
  input: { execution: SearchExecutionIdentity; lane: string; judgePlants?: JudgePlantRecord },
): SearchCellResult {
  const measured = 'outcome' in cell ? cell : campaignCellMeasurement(cell)
  const measurement =
    input.judgePlants === undefined
      ? measured
      : { ...measured, outcome: withJudgePlants(measured.outcome, input.judgePlants) }
  const models = cellReceiptModels(measurement)
  const { model, servedModels: _declaredRoster, ...source } = input.execution
  const provider = model.provider
  return {
    outcome: measurement.outcome,
    accounting: measurement.accounting,
    identity: {
      ...source,
      model:
        models.length > 1
          ? {
              provider,
              alias: MIXED_MODELS,
              unknown: 'no single snapshot represents this attempt',
            }
          : models[0] === undefined
            ? model
            : searchModelIdentity(models[0], provider),
      ...(isMixedModelList(models) ? { servedModels: models } : {}),
    },
    wallMs: measurement.durationMs,
    placement: { lane: input.lane, boxId: null },
    traceRef: measurement.traceRef ?? campaignCellTraceUnknown(measurement),
    ...(measurement.artifacts === undefined ? {} : { artifacts: measurement.artifacts }),
  }
}

/** A scored outcome with its judge's plant record. An errored outcome has
 * no grade, so it records none. */
function withJudgePlants(outcome: SearchTaskOutcome, record: JudgePlantRecord): SearchTaskOutcome {
  return outcome.status === 'errored' ? outcome : { ...outcome, judgePlants: record }
}

/** The trace reference of a cell recorded before cells carried one. */
function campaignCellTraceUnknown({ cellId, attempt }: CampaignCellMeasurement): SearchUnknown {
  const prefix = `runCampaign assigns no trace id; campaign cell ${cellId}`
  return {
    unknown:
      attempt === null
        ? `${prefix} records no attempt`
        : `${prefix} wrote its spans through the trace writer of attempt ${attempt.runAttemptId}/attempt-${attempt.number}`,
  }
}

/** A provider-reported model: a snapshot when its name pins one, else a moving alias. */
export function searchModelIdentity(model: string, provider: string): SearchModelIdentity {
  return modelHasSnapshot(model)
    ? { provider, snapshot: model }
    : { provider, alias: model, unknown: 'the provider reported a moving alias, not a snapshot' }
}

function campaignCellOutcome<TArtifact>(cell: CampaignCellResult<TArtifact>): SearchTaskOutcome {
  const quality = projectCampaignCellQuality(cell)
  if (quality.score === undefined) {
    return {
      status: 'errored',
      metrics: {},
      error: {
        code: cell.errorStage ?? 'unscored',
        message: cell.error?.trim() || 'the cell produced no complete judge score',
        retryable: false,
      },
    }
  }
  const metrics: Record<string, number> = { composite: quality.score }
  for (const [judge, score] of Object.entries(quality.successfulJudgeScores)) {
    metrics[`judge.${judge}`] = score.composite
    for (const [dimension, value] of Object.entries(score.dimensions)) {
      // The prefix keeps a dimension from overwriting `composite` or a judge's
      // composite; a dotted judge name could still make two dimensions collide.
      const key = `dimension.${judge}.${dimension}`
      if (Object.hasOwn(metrics, key)) {
        throw new Error(`campaign cell ${cell.cellId}: two dimensions share the metric '${key}'`)
      }
      metrics[key] = value
    }
  }
  return { status: 'passed', score: quality.score, metrics }
}

function campaignCellAccounting<TArtifact>(
  cell: CampaignCellResult<TArtifact>,
): SearchAttemptAccounting {
  const usage = cell.tokenUsage
  return {
    tokens: searchTokenAccounting(
      { inputTokens: usage.input, outputTokens: usage.output, cachedTokens: usage.cached ?? 0 },
      usage.tokensKnown === false
        ? 'a paid call in this cell reported incomplete token usage'
        : undefined,
    ),
    cost:
      cell.costProvenance.kind === 'uncaptured'
        ? {
            status: 'unknown',
            knownLowerBoundUsd: cell.costUsd,
            reason: 'the cell recorded spend without a provider receipt',
          }
        : {
            status: 'known',
            usd: cell.costUsd,
            source: cell.costProvenance.kind === 'observed' ? 'provider' : 'pricing-table',
          },
  }
}

/** The accounting of a proposal's cost receipts: token and dollar sums, each
 * unknown with the measured portion as a lower bound when a receipt is incomplete. */
export function searchReceiptAccounting(
  receipts: ReadonlyArray<CostReceipt>,
): SearchAttemptAccounting {
  let inputTokens = 0
  let outputTokens = 0
  let cachedTokens = 0
  let usd = 0
  let tokensKnown = true
  let measuredUsage = false
  let costKnown = true
  for (const receipt of receipts) {
    if (receipt.usageUnknown === true) tokensKnown = false
    else measuredUsage = true
    inputTokens += receipt.inputTokens
    outputTokens += receipt.outputTokens
    cachedTokens += receipt.cachedTokens ?? 0
    if (receipt.costUnknown) costKnown = false
    else usd += receipt.costUsd
  }
  return {
    tokens: searchTokenAccounting(
      { inputTokens, outputTokens, cachedTokens },
      tokensKnown ? undefined : 'a candidate-generation call reported incomplete token usage',
      measuredUsage,
    ),
    cost: costKnown
      ? { status: 'known', usd, source: usd === 0 ? 'free' : 'provider' }
      : {
          status: 'unknown',
          knownLowerBoundUsd: usd,
          reason: 'a candidate-generation call recorded no provider cost',
        },
  }
}

/** What ran a proposal: a model when it made a paid call other than a judge's,
 * else deterministic code. */
export function searchProposalExecution(
  receipts: ReadonlyArray<CostReceipt>,
  provider: string,
  source: SearchOperationRecordedEvent['execution']['source'],
): SearchOperationRecordedEvent['execution'] {
  const model = receipts.find((receipt) => receipt.channel !== 'judge')?.model
  if (model === undefined) return { kind: 'deterministic', source }
  return { kind: 'model', model: searchModelIdentity(model, provider), source }
}
