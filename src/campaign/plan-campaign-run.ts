import type { CostLedgerHandle } from '../cost-ledger'
import { computeManifestHash, dispatchRefFor } from './campaign-manifest'
import {
  type CacheIssueReason,
  cachedCellReceiptProblem,
  cacheIssueRequiresExplicitRerun,
  type JudgeFailureReason,
  judgeFailureOnResume,
  readCachedCell,
} from './cell-cache'
import { buildCellSchedule, cellCachePath, stableCostTagsFor } from './cell-schedule'
import { assertCampaignDesign, campaignSplitDigest } from './coverage'
import type { CampaignMeasurement } from './measurement'
import { resolveRunDir } from './run-dir'
import { type CampaignStorage, createRunCostLedger, fsCampaignStorage } from './storage'
import type { DispatchFn, JudgeConfig, Scenario } from './types'

export interface CampaignRunPlanCell {
  cellId: string
  scenarioId: string
  rep: number
  seed: number
  cachePath: string
  status: 'cached' | 'run' | 'blocked'
  /**
   * On a cached cell, what happens to a judge's reported failure. `judge-failed`: that judge is
   * asked again. The others load the cell as it is: `judge-failed-unverified` when no digest shows
   * that the stored output is what the worker returned, as in every cell stored by 4.0.0 or older,
   * and `judge-failed-limit` after `maxJudgeRepeats`.
   */
  reason?: CacheIssueReason | 'resumable-off' | JudgeFailureReason
}

export interface CampaignRunPlan {
  manifestHash: string
  splitDigest: `sha256:${string}`
  totalCells: number
  cellsCached: number
  cellsBlocked: number
  cellsToRun: number
  /** Cached cells whose failed judges are asked again, which can cost judge calls. */
  cellsToJudge: number
  cells: CampaignRunPlanCell[]
}

export interface PlanCampaignRunOptions<TScenario extends Scenario, TArtifact> {
  scenarios: TScenario[]
  measurement?: CampaignMeasurement<TScenario, TArtifact>
  dispatch?: DispatchFn<TScenario, TArtifact>
  dispatchRef?: string
  judges?: JudgeConfig<TArtifact, TScenario>[]
  seed?: number
  reps?: number
  resumable?: boolean
  /** See RunCampaignOptions.reuseFailedCells. */
  reuseFailedCells?: boolean
  /** See RunCampaignOptions.maxJudgeRepeats. */
  maxJudgeRepeats?: number
  /** See RunCampaignOptions.rerunInvalidCachedCells. */
  rerunInvalidCachedCells?: boolean
  runDir: string
  /** Subject repo for the shared run-dir root (see RunCampaignOptions.repo). */
  repo?: string
  storage?: CampaignStorage
  /** Spend account used to validate cached receipt identities. */
  costLedger?: CostLedgerHandle
  /** Receipt tags used by the campaign that produced the cached cells. */
  costTags?: Readonly<Record<string, string>>
}

/**
 * Plan a campaign WITHOUT dispatching: computes the manifest hash and the per-cell
 * run-vs-cached schedule so callers can preview cost and resumability before spending.
 */
export function planCampaignRun<TScenario extends Scenario, TArtifact>(
  opts: PlanCampaignRunOptions<TScenario, TArtifact>,
): CampaignRunPlan {
  const seed = opts.seed ?? 42
  const reps = opts.reps ?? 1
  const resumable = opts.resumable ?? true
  const storage = opts.storage ?? fsCampaignStorage()

  assertCampaignDesign(opts.scenarios, reps)

  if (typeof opts.runDir !== 'string' || opts.runDir.trim().length === 0) {
    throw new Error('planCampaignRun: runDir is required and must be a non-empty string')
  }
  opts.runDir = resolveRunDir(opts.runDir, opts.repo)
  const costLedger =
    opts.costLedger ?? createRunCostLedger({ storage, runDir: opts.runDir, ensureRunDir: false })

  const manifestHash = computeManifestHash({
    scenarios: opts.scenarios,
    judges: (opts.judges ?? []) as unknown as JudgeConfig<unknown>[],
    dispatchRef: dispatchRefFor(opts.dispatch, opts.dispatchRef),
    measurement: opts.measurement && {
      path: opts.measurement.path,
      ruler: opts.measurement.ruler,
      harness: opts.measurement.harness,
      assignments: opts.scenarios.map((s) => opts.measurement!.assignment(s)),
    },
    seed,
    reps,
  })
  const splitDigest = campaignSplitDigest(opts.scenarios, reps)

  const cells = buildCellSchedule(opts.scenarios, seed, reps).map((slot): CampaignRunPlanCell => {
    const cachePath = cellCachePath(opts.runDir, slot.cellId)
    if (!resumable) {
      return {
        cellId: slot.cellId,
        scenarioId: slot.scenario.id,
        rep: slot.rep,
        seed: slot.cellSeed,
        cachePath,
        status: 'run',
        reason: 'resumable-off',
      }
    }

    const cached = readCachedCell<unknown>({
      storage,
      cachePath,
      cellId: slot.cellId,
      manifestHash,
    })
    if (cached.status === 'hit') {
      const stableCostTags = stableCostTagsFor(
        { runDir: opts.runDir, costTags: opts.costTags },
        slot,
      )
      const receiptProblem = cachedCellReceiptProblem(cached.cell, costLedger, stableCostTags)
      if (receiptProblem !== undefined) {
        return {
          cellId: slot.cellId,
          scenarioId: slot.scenario.id,
          rep: slot.rep,
          seed: slot.cellSeed,
          cachePath,
          status: opts.rerunInvalidCachedCells ? 'run' : 'blocked',
          reason: 'invalid-cost-receipts',
        }
      }
      const reason = opts.reuseFailedCells
        ? undefined
        : judgeFailureOnResume(cached.cell, {
            judges: opts.judges ?? [],
            costLedger,
            stableCostTags,
            maxJudgeRepeats: opts.maxJudgeRepeats,
          })
      return {
        cellId: slot.cellId,
        scenarioId: slot.scenario.id,
        rep: slot.rep,
        seed: slot.cellSeed,
        cachePath,
        status: 'cached',
        ...(reason ? { reason } : {}),
      }
    }

    const blocked = cacheIssueRequiresExplicitRerun(cached.reason) && !opts.rerunInvalidCachedCells
    return {
      cellId: slot.cellId,
      scenarioId: slot.scenario.id,
      rep: slot.rep,
      seed: slot.cellSeed,
      cachePath,
      status: blocked ? 'blocked' : 'run',
      reason: cached.reason,
    }
  })

  const cellsCached = cells.filter((cell) => cell.status === 'cached').length
  const cellsBlocked = cells.filter((cell) => cell.status === 'blocked').length
  return {
    manifestHash,
    splitDigest,
    totalCells: cells.length,
    cellsCached,
    cellsBlocked,
    cellsToRun: cells.filter((cell) => cell.status === 'run').length,
    cellsToJudge: cells.filter((cell) => cell.reason === 'judge-failed').length,
    cells,
  }
}
