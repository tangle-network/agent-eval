/**
 * Cell resumability: reading, validating, and refusing cached cell results.
 * A cache entry is reusable only when its cost receipts are identified and
 * restorable — an unidentifiable receipt blocks the campaign rather than
 * silently re-spending or silently reusing unaccounted work.
 */

import type { CostLedgerHandle, CostReceipt } from '../cost-ledger'
import { CostAccountingIncompleteError } from '../cost-ledger'
import { hashCanonical } from '../ledger-core/canonical'
import { type CellScheduleSlot, cellCachePath, stableCostTagsFor } from './cell-schedule'
import { judgeFailedOn } from './coverage'
import { campaignCellCostProvenance } from './run-record'
import type { CampaignStorage } from './storage'
import type { CampaignCellResult, Scenario } from './types'

export function assertScheduleCachesReusable<TScenario extends Scenario>(args: {
  schedule: CellScheduleSlot<TScenario>[]
  runDir: string
  manifestHash: string
  storage: CampaignStorage
  costLedger: CostLedgerHandle
  costTags?: Readonly<Record<string, string>>
  rerunInvalidCachedCells: boolean
  /** Served judge models a live call just observed, by judge name. */
  liveJudgeServedModels?: Readonly<Record<string, string>>
}): void {
  const blocked: InvalidCachedCell[] = []
  for (const slot of args.schedule) {
    const cached = readCachedCell<unknown>({
      storage: args.storage,
      cachePath: cellCachePath(args.runDir, slot.cellId),
      cellId: slot.cellId,
      manifestHash: args.manifestHash,
    })
    if (cached.status === 'hit') {
      const receiptProblem = cachedCellReceiptProblem(
        cached.cell,
        args.costLedger,
        stableCostTagsFor({ runDir: args.runDir, costTags: args.costTags }, slot),
      )
      if (receiptProblem !== undefined && !args.rerunInvalidCachedCells) {
        blocked.push({
          cellId: slot.cellId,
          reason: 'invalid-cost-receipts',
          detail: receiptProblem,
        })
      }
      const snapshotProblem = judgeSnapshotMismatch(cached.cell, args.liveJudgeServedModels)
      if (snapshotProblem !== undefined && !args.rerunInvalidCachedCells) {
        blocked.push({
          cellId: slot.cellId,
          reason: 'judge-snapshot-mismatch',
          detail: snapshotProblem,
        })
      }
    } else if (cacheIssueRequiresExplicitRerun(cached.reason) && !args.rerunInvalidCachedCells) {
      blocked.push({ cellId: slot.cellId, reason: cached.reason })
    }
  }
  if (blocked.length > 0) throw invalidCachedCellsError(blocked)
}

export function modelEvidenceFromReceipts(
  receipts: ReadonlyArray<Pick<CostReceipt, 'model' | 'servedModels' | 'error'>>,
): Pick<CampaignCellResult<unknown>, 'resolvedModels' | 'resolvedModel'> {
  // A failed call's receipt names the requested id or `unknown`, not a served model, so a cell
  // whose calls all failed reports none.
  const served = receipts.filter((receipt) => receipt.error === undefined)
  const models = [...new Set(served.flatMap(({ model, servedModels }) => servedModels ?? [model]))]
  if (models.length === 0) return {}
  return {
    resolvedModels: models,
    ...(models.length === 1 ? { resolvedModel: models[0] } : {}),
  }
}

/** Every distinct model a cell's paid-call receipts reported, without surrounding space. */
export function cellReceiptModels(
  cell: Pick<CampaignCellResult<unknown>, 'resolvedModels' | 'resolvedModel'>,
): string[] {
  const reported = cell.resolvedModels ?? (cell.resolvedModel ? [cell.resolvedModel] : [])
  return [...new Set(reported.map((model) => model.trim()).filter(Boolean))]
}

/** The settled agent-channel receipts a cell names in `costCallIds`. */
export function cellAgentReceipts(
  cell: Pick<CampaignCellResult<unknown>, 'costCallIds'>,
  costLedger: CostLedgerHandle,
  stableCostTags: Record<string, string>,
): CostReceipt[] {
  const callIds = new Set(cell.costCallIds ?? [])
  return costLedger
    .list({ channel: 'agent', tags: stableCostTags })
    .filter((receipt) => callIds.has(receipt.callId))
}

/** Reconcile a live or resumed cell with its agent receipts. Model identity and accounting
 * completeness are independent: a failed call may report complete usage without a served model. */
export function withCurrentAgentEvidence<TArtifact>(
  source: CampaignCellResult<TArtifact>,
  costLedger: CostLedgerHandle,
  stableCostTags: Record<string, string>,
): CampaignCellResult<TArtifact> {
  const receipts = cellAgentReceipts(source, costLedger, stableCostTags)
  const cell = { ...source }
  delete cell.resolvedModel
  delete cell.resolvedModels
  // An empty ledger is a zero subtotal, not evidence that the dispatch consumed nothing: an agent
  // that paid outside the ledger leaves no receipt. A receipt that explicitly reports zero stays.
  if (receipts.length === 0) {
    cell.tokenUsage = { ...cell.tokenUsage, tokensKnown: false }
    if (cell.costProvenance.kind === 'observed' && cell.costUsd === 0) {
      cell.costProvenance = { kind: 'uncaptured', usd: null }
    }
  }
  return Object.assign(cell, modelEvidenceFromReceipts(receipts))
}

export function cachedCellReceiptProblem(
  cached: CampaignCellResult<unknown>,
  costLedger: CostLedgerHandle,
  stableCostTags: Record<string, string>,
): string | undefined {
  // The producer explicitly retained an empty receipt set for an unmetered cell. Reusing it
  // preserves unknown accounting; it does not assert that missing paid work was free.
  const unmetered =
    cached.costCallIds?.length === 0 &&
    cached.costProvenance.kind === 'uncaptured' &&
    cached.tokenUsage.tokensKnown === false &&
    cached.costUsd === 0 &&
    cached.tokenUsage.input === 0 &&
    cached.tokenUsage.output === 0
  const reportsPaidActivity =
    (cached.costProvenance.kind !== 'observed' && !unmetered) ||
    cached.costUsd > 0 ||
    cached.tokenUsage.input > 0 ||
    cached.tokenUsage.output > 0
  if (cached.costCallIds === undefined) {
    // Legacy caches did not distinguish a deterministic judge from an
    // unrecorded paid judge, so any saved judge result still needs IDs there.
    if (reportsPaidActivity || Object.keys(cached.judgeScores).length > 0) {
      return 'does not identify its ledger receipts'
    }
    return undefined
  }
  if (
    !Array.isArray(cached.costCallIds) ||
    cached.costCallIds.some((callId) => typeof callId !== 'string' || callId.trim().length === 0) ||
    new Set(cached.costCallIds).size !== cached.costCallIds.length
  ) {
    return 'has invalid ledger receipt IDs'
  }
  // Current caches write [] explicitly when every dispatch and judge was free.
  if (cached.costCallIds.length === 0 && reportsPaidActivity) {
    return 'does not identify its ledger receipts'
  }
  const restoredCallIds = new Set(
    costLedger.list({ tags: stableCostTags }).map((receipt) => receipt.callId),
  )
  const missingCallIds = cached.costCallIds.filter((callId) => !restoredCallIds.has(callId))
  if (missingCallIds.length > 0) {
    return `is missing ledger receipt(s): ${missingCallIds.join(', ')}`
  }
  return undefined
}

export type CacheIssueReason =
  | 'missing'
  | 'manifest-mismatch'
  | 'cell-mismatch'
  | 'missing-cost-provenance'
  | 'invalid-cost-provenance'
  | 'invalid-cost-receipts'
  | 'judge-snapshot-mismatch'
  | 'corrupt'

/** Resumes that may pay to ask one cell's failed judges again, unless the campaign sets its own. */
export const DEFAULT_MAX_JUDGE_REPEATS = 3

/** What a resume does with a cell whose judge reported a failure; only `judge-failed` is asked. */
export type JudgeFailureReason = 'judge-failed' | 'judge-failed-unverified' | 'judge-failed-limit'

/**
 * Whether a resume asks the failed judges of a stored cell again, or why it does not. Undefined
 * when no judge reported a failure. The plan and the run both decide here.
 */
export function judgeFailureOnResume(
  cell: CampaignCellResult<unknown>,
  input: {
    judges: ReadonlyArray<{ name: string }>
    costLedger: CostLedgerHandle
    stableCostTags: Record<string, string>
    maxJudgeRepeats?: number
  },
): JudgeFailureReason | undefined {
  if (cell.error || !input.judges.some(({ name }) => judgeFailedOn(cell, name))) return undefined
  // Without its digest, or with another one, the stored output may not be what the worker returned.
  const returned = cell.attemptEnd?.returned
  if (returned === undefined || returned !== hashCanonical(cell.artifact)) {
    return 'judge-failed-unverified'
  }
  // Every run that paid a judge for this cell left receipts under its own attempt id. A judge the
  // ledger refused left none, so a refusal does not use up a repeat.
  const callIds = new Set(cell.costCallIds)
  const paidRuns = new Set(
    input.costLedger
      .list({ channel: 'judge', tags: input.stableCostTags })
      .filter(({ callId }) => callIds.has(callId))
      .map(({ tags }) => tags?.runAttemptId),
  )
  paidRuns.delete(cell.attempt?.runAttemptId)
  return paidRuns.size < (input.maxJudgeRepeats ?? DEFAULT_MAX_JUDGE_REPEATS)
    ? 'judge-failed'
    : 'judge-failed-limit'
}

export type CacheRead<TArtifact> =
  /** `text` is what the cell was read from. */
  | { status: 'hit'; cell: CampaignCellResult<TArtifact>; text: string }
  | { status: 'miss'; reason: CacheIssueReason }

export function readCachedCell<TArtifact>(args: {
  storage: CampaignStorage
  cachePath: string
  cellId: string
  manifestHash: string
}): CacheRead<TArtifact> {
  const raw = args.storage.read(args.cachePath)
  if (raw === undefined) {
    return {
      status: 'miss',
      reason: args.storage.exists(args.cachePath) ? 'corrupt' : 'missing',
    }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { status: 'miss', reason: 'corrupt' }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { status: 'miss', reason: 'corrupt' }
  }
  const cached = parsed as CampaignCellResult<TArtifact>
  if (cached.cellId !== args.cellId) return { status: 'miss', reason: 'cell-mismatch' }
  if (cached.manifestHash !== args.manifestHash) {
    return { status: 'miss', reason: 'manifest-mismatch' }
  }
  try {
    campaignCellCostProvenance(cached)
    return { status: 'hit', cell: cached, text: raw }
  } catch {
    return {
      status: 'miss',
      reason:
        cached.costProvenance === undefined ? 'missing-cost-provenance' : 'invalid-cost-provenance',
    }
  }
}

export function cacheIssueRequiresExplicitRerun(reason: CacheIssueReason): boolean {
  return (
    reason === 'cell-mismatch' ||
    reason === 'missing-cost-provenance' ||
    reason === 'invalid-cost-provenance' ||
    reason === 'invalid-cost-receipts' ||
    reason === 'judge-snapshot-mismatch' ||
    reason === 'corrupt'
  )
}

/** Successful judge-channel receipts, grouped by judge name. A failed call names the
 * requested id or `unknown`, so it is not evidence of the build that scored the cell. */
export function judgeServedModelsFromReceipts(
  receipts: ReadonlyArray<Pick<CostReceipt, 'channel' | 'actor' | 'model' | 'error'>>,
): Record<string, string[]> | undefined {
  const byJudge = new Map<string, string[]>()
  for (const receipt of receipts) {
    if (receipt.channel !== 'judge' || receipt.error !== undefined) continue
    const model = receipt.model.trim()
    if (!model) continue
    const list = byJudge.get(receipt.actor) ?? []
    if (!list.includes(model)) list.push(model)
    byJudge.set(receipt.actor, list)
  }
  return byJudge.size === 0 ? undefined : Object.fromEntries(byJudge)
}

/**
 * Why a cached cell's judge builds are not the ones a live call just observed.
 * A judge the live run did not observe is left alone. No live observation, and
 * a cell written before judge builds were recorded, are not a mismatch.
 */
export function judgeSnapshotMismatch(
  cached: Pick<CampaignCellResult<unknown>, 'judgeServedModels'>,
  live: Readonly<Record<string, string>> | undefined,
): string | undefined {
  if (live === undefined || cached.judgeServedModels === undefined) return undefined
  const problems: string[] = []
  for (const [judge, served] of Object.entries(cached.judgeServedModels)) {
    const observed = live[judge]
    if (observed === undefined) continue
    if (served.length !== 1 || served[0] !== observed) {
      problems.push(`${judge}: cached ${served.join(', ') || 'none'}, live ${observed}`)
    }
  }
  return problems.length === 0 ? undefined : problems.join('; ')
}

interface InvalidCachedCell {
  cellId: string
  reason: CacheIssueReason
  detail?: string
}

export function invalidCachedCellsError(
  cells: ReadonlyArray<InvalidCachedCell>,
): CostAccountingIncompleteError {
  const details = cells
    .map((cell) => `${cell.cellId} (${cell.reason}${cell.detail ? `: ${cell.detail}` : ''})`)
    .join(', ')
  return new CostAccountingIncompleteError(
    `runCampaign: cached cell(s) require explicit paid re-dispatch: ${details}; ` +
      'refusing to begin campaign. Inspect planCampaignRun, then set ' +
      'rerunInvalidCachedCells: true to rerun only these cells while retaining valid caches, ' +
      'or resumable: false when a full rerun is intended.',
  )
}
