/**
 * `runCampaign` — Pass A substrate primitive. ONE function that orchestrates
 * scenarios → dispatch → artifacts → judges → aggregates, with full
 * reproducibility (seed + manifest hash), cell-level resumability, bootstrap
 * CIs, and the `LabeledScenarioStore` capture flywheel.
 *
 * Improvement loops (optimizer / gate / autoOnPromote) ride on top of this
 * primitive but live in `presets/run-improvement-loop.ts`. This file keeps
 * the core orchestrator minimal — Phase 1 of the Pass A track.
 */

import { mapConcurrent } from '../concurrency'
import type { CostLedgerHandle, CostLedgerSummary } from '../cost-ledger'
import { compareCodeUnits } from '../ledger-core/canonical'
import type { ProblemChecker } from './agent-problems'
import { computeManifestHash, dispatchRefFor } from './campaign-manifest'
import { computeAggregates } from './cell-aggregates'
import {
  assertScheduleCachesReusable,
  DEFAULT_MAX_JUDGE_REPEATS,
  readCachedCell,
} from './cell-cache'
import { buildCellSchedule, cellCachePath } from './cell-schedule'
import { assertCampaignDesign, campaignScenarioIdentity, campaignSplitDigest } from './coverage'
import {
  type CellFailure,
  defaultBuildTraceWriter,
  type ExecuteCellResult,
  executeCell,
  type FailedJudgesOnResume,
} from './execute-cell'
import { type CampaignMeasurement, campaignMeasurements } from './measurement'
import { resolveRunDir } from './run-dir'
import { type CampaignStorage, createRunCostLedger, fsCampaignStorage } from './storage'
import type {
  CampaignCellResult,
  CampaignResult,
  CampaignTraceWriter,
  DispatchFn,
  JudgeConfig,
  LabeledScenarioStore,
  Scenario,
  TraceSpan,
} from './types'

export {
  type CampaignRunPlan,
  type CampaignRunPlanCell,
  type PlanCampaignRunOptions,
  planCampaignRun,
} from './plan-campaign-run'

export interface RunCampaignOptions<TScenario extends Scenario, TArtifact> {
  measurement?: CampaignMeasurement<TScenario, TArtifact>
  scenarios: TScenario[]
  dispatch: DispatchFn<TScenario, TArtifact>
  /** Abort active dispatches when the owning operation is cancelled. */
  signal?: AbortSignal
  /**
   * Stable identity for the dispatch behavior, included in the manifest/cache
   * key. Set this when the same function name can run different models,
   * prompts, tools, or external config.
   */
  dispatchRef?: string
  /** When supplied, refuse work if the current campaign differs from its preview. */
  expectedManifestHash?: string
  judges?: JudgeConfig<TArtifact, TScenario>[]
  /** Required for reproducibility. Default 42. */
  seed?: number
  /** Per-scenario replicates for CI bands. Default 1; raise to 5+ for
   *  bootstrap-tight intervals on critical eval. */
  reps?: number
  /** When true (default), completed cells are cached by
   *  (manifestHash, scenarioId, rep, generation). Re-runs skip cached cells. A judge that
   *  reported a failure on one is asked again about the stored output; the worker is not run.
   *  Such a judge must be able to score from the stored output alone: a path in it to a workspace
   *  that has been cleaned up still matches the digest, and can get a real score of 0. */
  resumable?: boolean
  /**
   * How many resumes may pay to ask the failed judges of one cell again before the cell keeps
   * their failure. Default 3; 0 never asks again. The count is per cell, not per judge, and comes
   * from receipts: a failed call that reached the provider counts, so three quick resumes during
   * one outage use it up. A judge that the cost ledger refused does not count, and one that makes
   * no call through the ledger has no limit.
   */
  maxJudgeRepeats?: number
  /**
   * Optional explicit cell selection. The campaign manifest and split digest
   * still describe the complete declared scenario × replicate design; this
   * only limits the rows executed by this invocation.
   */
  cellFilter?: (input: { scenario: TScenario; rep: number }) => boolean
  /**
   * Where a cell stands in the run order: lower starts first, and equal cells keep the declared
   * order, which finishes every repetition of a scenario before the next one. Ids, seeds and the
   * manifest do not depend on it.
   */
  cellOrder?: (input: { scenario: TScenario; rep: number }) => number
  /**
   * Reuse a cached cell that has an error instead of dispatching it again, and
   * a cell with a judge's reported failure without asking that judge again.
   * The default retries failed cells, preserving normal campaign behaviour.
   */
  reuseFailedCells?: boolean
  /**
   * Explicitly rerun only cached cells whose saved result is unreadable or
   * has missing/invalid cost provenance. Valid cached cells remain reusable.
   * Default false refuses to begin work when any such cache entry exists.
   */
  rerunInvalidCachedCells?: boolean
  /** Optional store — when present, every artifact + judge score is captured
   *  with the configured `captureSource`. Capture is default ON; pass `'off'`
   *  to disable. */
  labeledStore?: LabeledScenarioStore | 'off'
  captureSource?: 'production-trace' | 'eval-run' | 'manual' | 'red-team' | 'synthetic'
  captureSourceVersionHash?: string
  /** Hard spend cap. Each paid call reserves its enforced maximum before dispatch. */
  costCeiling?: number
  /** Shared spend account. Improvement loops pass one ledger through every
   *  campaign so the ceiling and returned total are run-wide. */
  costLedger?: CostLedgerHandle
  /** Attribution label for receipts recorded by this campaign. */
  costPhase?: string
  /** Additional immutable receipt tags supplied by an owning workflow. */
  costTags?: Readonly<Record<string, string>>
  /** Max concurrent cells. Default 2. */
  maxConcurrency?: number
  /**
   * Stop after the first dispatch or judge error. The failed cell is persisted
   * before active sibling cells are aborted and drained, then the campaign
   * rejects with the exact error thrown by that dispatch or judge.
   * Default false preserves the normal behavior of returning failed cells and
   * continuing the remaining schedule.
   * With `cellRetry`, a retryable failure is not an error yet: this abort
   * fires only when a cell's final attempt fails.
   */
  abortOnCellError?: boolean
  /**
   * Opt-in bounded in-run retry of a failed cell. Absent by default: a failed
   * cell is final on its first attempt. A retried attempt re-runs the SAME
   * slot — same `cellId`, same `seed`, same cost tags — so the schedule,
   * manifest, and pairing are unchanged. An attempt that failed because the
   * campaign was cancelled is never retried.
   */
  cellRetry?: CampaignCellRetryPolicy<TArtifact>
  /** Once per final persisted cell, including cache hits, in completion order. */
  onCellSettled?: (cell: CampaignCellResult<TArtifact>, scenario: TScenario) => void | Promise<void>
  /**
   * Checkers that read each problem an agent reported through `ctx.reportProblem` against its
   * settled cell, in order; the first that answers decides, and a problem none answers stays
   * unverified. They run once, when a dispatched cell settles and before it persists; a cached
   * cell keeps the verdicts it was stored with (`checkReportedProblems` reads a recorded cell).
   * `failureReasonProblemChecker()` reads the cell's dispatch failure; a host adds checkers that
   * read the task's workspace or run its reference check.
   */
  problemCheckers?: ReadonlyArray<ProblemChecker<TScenario, TArtifact>>
  /**
   * Per-cell dispatch deadline in ms. A `dispatch` that neither resolves nor
   * rejects within this window is a hang (a stalled model request, an
   * exhausted runtime resource, a backend that never closes its stream). When
   * set, the cell's `ctx.signal` is aborted. A dispatch that stops is recorded
   * as an error (`dispatch exceeded <N>ms`). A dispatch that ignores
   * cancellation rejects the campaign without publishing incomplete cost data.
   * `undefined`/`0` means unbounded.
   */
  dispatchTimeoutMs?: number
  /**
   * Time allowed for an aborted dispatch and its paid calls to stop before the
   * campaign rejects without producing a result. Default 5 seconds. A failed judge that is asked
   * again and gives up on a paid call without aborting it can hold each such cell for all of it.
   */
  dispatchShutdownTimeoutMs?: number
  /** Required: where artifacts + traces land. A bare name (not an absolute path)
   *  resolves to the shared `~/.tangle/traces/<repo>/runs/<name>` root so run
   *  bundles never pollute a repo working tree. Pass an absolute path to override. */
  runDir: string
  /** Subject repo for the shared run-dir root (defaults to the CWD basename).
   *  Only consulted when `runDir` is a bare name. */
  repo?: string
  /**
   * Span capture. `'on'` (default) gives each execution attempt the trace
   * writer from `buildTraceWriter`, else one that keeps the attempt's spans in
   * `<attempt>/trace/spans.jsonl` in `storage`. `'off'` captures none: every
   * span a dispatch, paid call or judge opens is discarded, and each cell's
   * `traceRef` is unknown with that reason. It cannot be combined with
   * `buildTraceWriter`, and `runImprovementLoop` refuses it when a proposer is
   * wired, because candidates could not be traced back to their spans.
   */
  tracing?: 'on' | 'off'
  /**
   * Per-cell usage expectation — the early, fine-grained sibling of the
   * batch `assertRealBackend` guard. A cell that produced an artifact (no
   * error) is a stub when it recorded no agent call through
   * `ctx.cost.runPaidCall`, or recorded only calls that report no tokens and
   * no positive charge and were not declared free. A free call (a local
   * retrieval) declares `maximumCharge: { externallyEnforcedMaximumUsd: 0 }`
   * before it runs and passes when it settles at $0; a zero-token call that
   * reports $0 without that declaration is what dropped usage looks like. Modes:
   *   - `'warn'` (default) — log the offending cell loudly, keep going.
   *   - `'assert'` — throw `BackendIntegrityError` on the first such cell
   *     (fail-fast; recommended for CI campaigns expecting real LLM calls).
   *   - `'off'` — no check (replay / deterministic-only / offline analysis).
   */
  expectUsage?: 'assert' | 'warn' | 'off'
  /** Test seam — override the wall clock for deterministic tests. */
  now?: () => Date
  /**
   * Override the trace writer. The supplied directory and attempt belong to
   * this execution attempt. Implement `traceRef` so each cell names the trace
   * its spans went to; without it the cell's trace is unknown.
   */
  buildTraceWriter?: (
    cellId: string,
    dir: string,
    attempt: { runAttemptId: string; number: number },
  ) => CampaignTraceWriter
  /** Storage backend for run/cell dirs, the resumability cache, artifacts,
   *  and trace spans. Default: the Node filesystem (`fsCampaignStorage`).
   *  Pass `inMemoryCampaignStorage()` to run in a filesystem-less runtime
   *  (Cloudflare Workers, Deno, edge) — the `CampaignResult` is still
   *  produced; artifacts/traces just aren't persisted to disk. */
  storage?: CampaignStorage
  /**
   * Optional per-cell placement strategy. Returns an opaque string the
   * substrate forwards as `ctx.placement` to the Dispatch — placement-aware
   * Dispatches (e.g. `httpDispatch` from `/adapters/http`) use it to route
   * each cell to the right worker, region, or sandbox. When unset, every
   * cell receives `ctx.placement = undefined` and behaves identically to
   * the in-process case.
   *
   * @example
   *   cellPlacement: ({ scenario }) => scenario.tags?.includes('eu') ? 'eu-west' : 'us-east'
   */
  cellPlacement?: (input: {
    scenario: TScenario
    rep: number
    generation?: number
  }) => string | undefined
}

/** The writer `tracing: 'off'` gives every attempt: it keeps no span and names no trace. */
function discardingTraceWriter(cellId: string): CampaignTraceWriter {
  const span: TraceSpan = { end: () => undefined, setAttribute: () => undefined }
  return {
    span: () => span,
    flush: async () => undefined,
    traceRef: () => ({
      unknown: `tracing is off for the campaign that measured cell ${cellId}`,
    }),
  }
}

/** Durable `<attempt>/failure-receipt.json` written before a failed cell can
 * trigger campaign-wide cancellation. The cell records dispatch measurements;
 * `cost` covers every settled agent and judge call attributed to this exact run
 * attempt. */
export interface CampaignCellFailureReceipt<TArtifact = unknown> {
  schemaVersion: 1
  runAttemptId: string
  recordedAt: string
  failure: {
    stage: 'dispatch' | 'judge'
    judge?: string
    error: {
      name: string
      message: string
      stack?: string
    }
  }
  cell: CampaignCellResult<TArtifact>
  cost: CostLedgerSummary
}

/**
 * Bounded in-run retry of failed cells. Every attempt dispatches the same
 * slot and charges the shared cost ledger, so the final cell's `costUsd`,
 * `tokenUsage`, and `costCallIds` cover all attempts. Each retried attempt
 * keeps its artifacts, trace, result, and failure receipt in a separate
 * execution directory, including attempts resumed in a later invocation.
 * The final cell records the retry count as `retryAttempts`.
 */
export interface CampaignCellRetryPolicy<TArtifact = unknown> {
  /** Total attempts per cell, including the first. A positive safe integer. */
  attempts: number
  /** Decides whether a failed attempt is dispatched again. Receives the
   *  receipt's `failure` record. `transientDispatchFailure()` is the
   *  ready-made predicate for infrastructure hiccups (502/503/504, dropped
   *  streams, admission rejections). */
  retryable: (failure: CampaignCellFailureReceipt['failure']) => boolean
  /** Retry a measured artifact without classifying it as a dispatch failure. */
  retryResult?: (artifact: TArtifact) => boolean
}

/** The served ids a fresh call to each observable judge reports, when a cached cell recorded some. */
async function liveJudgeServedModelsForResume<TArtifact, TScenario extends Scenario>(args: {
  judges: JudgeConfig<TArtifact, TScenario>[]
  schedule: ReadonlyArray<{ cellId: string }>
  runDir: string
  manifestHash: string
  storage: CampaignStorage
  signal?: AbortSignal
}): Promise<Record<string, string> | undefined> {
  const recorded = args.schedule.some((slot) => {
    const cached = readCachedCell({
      storage: args.storage,
      cachePath: cellCachePath(args.runDir, slot.cellId),
      cellId: slot.cellId,
      manifestHash: args.manifestHash,
    })
    return cached.status === 'hit' && cached.cell.judgeServedModels !== undefined
  })
  if (!recorded) return undefined
  const live: Record<string, string> = {}
  let observed = false
  for (const judge of args.judges) {
    if (judge.observeServedModel === undefined) continue
    observed = true
    const served = await judge.observeServedModel(args.signal ?? new AbortController().signal)
    if (typeof served === 'string' && served.trim()) live[judge.name] = served.trim()
  }
  return observed ? live : undefined
}

/**
 * Core campaign orchestrator: fan scenarios through dispatch, score with judges, aggregate bootstrap CIs, and persist reproducible `CampaignResult` records.
 */
export async function runCampaign<TScenario extends Scenario, TArtifact>(
  opts: RunCampaignOptions<TScenario, TArtifact>,
): Promise<CampaignResult<TArtifact, TScenario>> {
  const seed = opts.seed ?? 42
  const reps = opts.reps ?? 1
  const resumable = opts.resumable ?? true
  const now = opts.now ?? (() => new Date())
  const judges = opts.judges ?? []
  const storage = opts.storage ?? fsCampaignStorage()
  const costPhase = opts.costPhase ?? 'campaign'
  const dispatchShutdownTimeoutMs = opts.dispatchShutdownTimeoutMs ?? 5_000

  assertCampaignDesign(opts.scenarios, reps)
  if (!Number.isSafeInteger(dispatchShutdownTimeoutMs) || dispatchShutdownTimeoutMs <= 0) {
    throw new Error('runCampaign: dispatchShutdownTimeoutMs must be a positive safe integer')
  }
  const cellRetry = opts.cellRetry
  if (cellRetry !== undefined) {
    if (!Number.isSafeInteger(cellRetry.attempts) || cellRetry.attempts < 1) {
      throw new Error(
        'runCampaign: cellRetry.attempts must be a positive safe integer (total attempts, including the first)',
      )
    }
    if (typeof cellRetry.retryable !== 'function') {
      throw new Error('runCampaign: cellRetry.retryable must be a function')
    }
    if (cellRetry.retryResult !== undefined && typeof cellRetry.retryResult !== 'function') {
      throw new Error('runCampaign: cellRetry.retryResult must be a function')
    }
  }

  if (opts.tracing !== undefined && opts.tracing !== 'on' && opts.tracing !== 'off') {
    throw new Error("runCampaign: tracing must be 'on' or 'off'")
  }
  if (opts.tracing === 'off' && opts.buildTraceWriter !== undefined) {
    throw new Error(
      "runCampaign: tracing 'off' discards every span, so it cannot be combined with buildTraceWriter; set one",
    )
  }
  const buildTraceWriter =
    opts.tracing === 'off'
      ? discardingTraceWriter
      : (opts.buildTraceWriter ?? defaultBuildTraceWriter(storage))

  if (typeof opts.runDir !== 'string' || opts.runDir.trim().length === 0) {
    throw new Error('runCampaign: runDir is required and must be a non-empty string')
  }
  const manifestHash = computeManifestHash({
    scenarios: opts.scenarios,
    judges: judges as unknown as JudgeConfig<unknown>[],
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
  if (opts.expectedManifestHash !== undefined && opts.expectedManifestHash !== manifestHash) {
    throw new Error('runCampaign: campaign manifest differs from the supplied preview')
  }
  opts.runDir = resolveRunDir(opts.runDir, opts.repo)
  storage.ensureDir(opts.runDir)
  const costLedger =
    opts.costLedger ??
    createRunCostLedger({
      storage,
      runDir: opts.runDir,
      costCeilingUsd: opts.costCeiling,
    })
  if (opts.costCeiling !== undefined && costLedger.costCeilingUsd !== opts.costCeiling) {
    throw new Error('runCampaign: costCeiling must match the shared CostLedger ceiling')
  }
  const maxConcurrency = opts.maxConcurrency ?? 2
  const maxJudgeRepeats = opts.maxJudgeRepeats ?? DEFAULT_MAX_JUDGE_REPEATS

  const splitDigest = campaignSplitDigest(opts.scenarios, reps)

  const startedAt = now()
  const runAttemptId = globalThis.crypto.randomUUID()
  const cells: CampaignCellResult<TArtifact>[] = []
  const artifactsByPath: Record<string, string> = {}

  // Build the cell schedule (scenario × rep).
  const schedule = buildCellSchedule(opts.scenarios, seed, reps).filter((slot) =>
    opts.cellFilter ? opts.cellFilter({ scenario: slot.scenario, rep: slot.rep }) : true,
  )
  const { cellOrder } = opts
  if (cellOrder) schedule.sort((a, b) => cellOrder(a) - cellOrder(b))

  const liveJudgeServedModels = resumable
    ? await liveJudgeServedModelsForResume({
        judges,
        schedule,
        runDir: opts.runDir,
        manifestHash,
        storage,
        signal: opts.signal,
      })
    : undefined

  if (resumable) {
    // Execution reads each cache again so another process cannot replace a
    // checked file between this whole-schedule refusal and per-cell reuse.
    assertScheduleCachesReusable({
      schedule,
      runDir: opts.runDir,
      manifestHash,
      storage,
      costLedger,
      costTags: opts.costTags,
      rerunInvalidCachedCells: opts.rerunInvalidCachedCells ?? false,
      liveJudgeServedModels,
    })
  }

  const measurements = campaignMeasurements({
    runDir: opts.runDir,
    invocation: runAttemptId,
    scenarios: opts.scenarios,
    storage,
    dispatchRef: dispatchRefFor(opts.dispatch, opts.dispatchRef),
    measurement: opts.measurement,
  })
  artifactsByPath['measurements/rows.jsonl'] = measurements.file

  // Concurrency-limited execution.
  const campaignAbort = new AbortController()
  const onOwnerAbort = (): void => campaignAbort.abort(opts.signal?.reason)
  if (opts.signal?.aborted) campaignAbort.abort(opts.signal.reason)
  else opts.signal?.addEventListener('abort', onOwnerAbort, { once: true })
  const campaignSignal = campaignAbort.signal
  const cellsRef = cells
  const failedJudges: Array<FailedJudgesOnResume & { cellId: string }> = []
  let firstLaneFailure: { cause: unknown } | undefined
  let firstCellFailure: CellFailure | undefined
  try {
    await mapConcurrent(
      schedule,
      maxConcurrency,
      async (slot, _index, signal) => {
        try {
          let attempt = 1
          let result: ExecuteCellResult<TArtifact>
          while (true) {
            result = await executeCell({
              slot,
              opts,
              manifestHash,
              resumable,
              now,
              storage,
              buildTraceWriter,
              signal,
              dispatchTimeoutMs: opts.dispatchTimeoutMs,
              dispatchShutdownTimeoutMs,
              costLedger,
              costPhase,
              runAttemptId,
              attempt,
              liveJudgeServedModels,
              cellRetry,
              onFailure: opts.abortOnCellError
                ? (failure) => {
                    if (firstCellFailure === undefined) {
                      firstCellFailure = failure
                      campaignAbort.abort(failure.cause)
                    }
                  }
                : undefined,
            })
            Object.assign(artifactsByPath, result.artifactsByPath)
            if (!result.retry) break
            attempt += 1
          }
          if (result.failedJudges) {
            failedJudges.push({ cellId: slot.cellId, ...result.failedJudges })
          }
          await measurements.record(result.cell, slot.scenario, now().toISOString())
          cellsRef.push(result.cell)
          await opts.onCellSettled?.(result.cell, slot.scenario)
          if (opts.labeledStore && opts.labeledStore !== 'off' && !result.cell.error) {
            await opts.labeledStore
              .observe({
                scenario: slot.scenario,
                artifact: result.cell.artifact,
                judgeScores: result.cell.judgeScores,
                source: opts.captureSource ?? 'eval-run',
                sourceVersionHash: opts.captureSourceVersionHash ?? 'unknown',
                capturedAt: now().toISOString(),
                redactionStatus: 'raw',
              })
              .catch((error) => {
                console.warn(
                  `[runCampaign] capture failed for ${result.cell.cellId}: ${error instanceof Error ? error.message : String(error)}`,
                )
              })
          }
        } catch (error) {
          firstLaneFailure ??= { cause: error }
          campaignAbort.abort(error)
          throw error
        }
      },
      campaignSignal,
    )
  } catch (error) {
    if (firstCellFailure) throw firstCellFailure.cause
    if (firstLaneFailure) throw firstLaneFailure.cause
    // Owner cancellation returns the settled prefix, as the campaign always has.
    if (!opts.signal?.aborted) throw error
  } finally {
    opts.signal?.removeEventListener('abort', onOwnerAbort)
    warnAboutFailedJudges(failedJudges, { costLedger, runDir: opts.runDir, maxJudgeRepeats })
  }

  const endedAt = now()
  cellsRef.sort((a, b) => compareCodeUnits(a.cellId, b.cellId))

  const campaignCost = costLedger.summary({ tags: { runDir: opts.runDir } })
  const aggregates = computeAggregates(
    cellsRef,
    judges as unknown as JudgeConfig<TArtifact>[],
    seed,
    campaignCost,
  )

  return {
    manifestHash,
    splitDigest,
    seed,
    reps,
    startedAt: startedAt.toISOString(),
    endedAt: endedAt.toISOString(),
    durationMs: endedAt.getTime() - startedAt.getTime(),
    cells: cellsRef,
    aggregates,
    runDir: opts.runDir,
    artifactsByPath,
    scenarios: opts.scenarios.map(campaignScenarioIdentity),
  }
}

/** One warning per run for failures that stay on reused cells, and one for what went wrong while
 *  their judges were asked again. */
function warnAboutFailedJudges(
  reused: ReadonlyArray<FailedJudgesOnResume & { cellId: string }>,
  run: { costLedger: CostLedgerHandle; runDir: string; maxJudgeRepeats: number },
): void {
  const count = (why: FailedJudgesOnResume['kept']) =>
    reused.filter(({ kept }) => kept === why).length
  const failing = count('still-failing')
  const limited = count('judge-failed-limit')
  const unverified = count('judge-failed-unverified')
  if (failing + limited + unverified > 0) {
    const parts = [
      failing && `Judged again and still failing: ${failing}.`,
      limited &&
        `At maxJudgeRepeats (${run.maxJudgeRepeats}): ${limited}; raise it to ask their judges again, or run the worker again.`,
      unverified &&
        `Output without a matching digest: ${unverified}; only running the worker again scores them.`,
      limited + unverified > 0 && 'resumable: false or a new runDir runs the worker again.',
    ]
    console.warn(
      `[runCampaign] ${failing + limited + unverified} cached cell(s) keep a judge's reported failure. ${parts.filter(Boolean).join(' ')}`,
    )
  }
  const troubled = reused.filter(({ problems }) => problems.length > 0)
  const [first] = troubled
  if (first === undefined) return
  console.warn(
    `[runCampaign] asking failed judges again went wrong on ${troubled.length} cached cell(s). First, '${first.cellId}': ${first.problems.join('; ')}${aboutOpenCalls(run)}`,
  )
}

/** What a warning adds about paid calls that nobody settled. The run's own error may be on its way
 *  out, so a ledger that throws here must not take its place. */
function aboutOpenCalls(run: { costLedger: CostLedgerHandle; runDir: string }): string {
  try {
    // Late and interrupted calls block the ledger now. One a judge walked away from blocks the
    // next run.
    const open = Math.max(
      run.costLedger.summary().unresolvedCalls,
      run.costLedger.summary({ tags: { runDir: run.runDir } }).pendingCalls,
    )
    if (open === 0) return ''
    return `. ${open} paid call(s) are still open, and new paid work is refused until each is reconciled: const ledger = createRunCostLedger({ storage, runDir }); for (const call of ledger.listPending()) ledger.reconcile(call.callId, receipt, { failed: true }); see docs/retained-work.md`
  } catch (error) {
    return `. The cost ledger could not say how many paid calls are still open: ${error instanceof Error ? error.message : String(error)}`
  }
}
