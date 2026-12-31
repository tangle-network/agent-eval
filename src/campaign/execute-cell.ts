/**
 * One campaign cell, end to end: cache reuse, dispatch with per-cell abort +
 * timeout, judge scoring, cost settlement proof, failure receipts, and the
 * persisted cell result. `runCampaign` owns the schedule; this module owns
 * everything that happens inside a single cell.
 */

import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { type AgentProblemReport, parseAgentProblemReport } from '@tangle-network/agent-interface'
import { toW3CTraceId } from '@tangle-network/agent-trace-contract'
import type { AgentProfileHarness } from '../agent-profile-cell'
import type { AgentReport } from '../agent-report'
import {
  CostAccountingIncompleteError,
  type CostLedgerHandle,
  type CostReceipt,
} from '../cost-ledger'
import { ValidationError } from '../errors'
import {
  BackendIntegrityError,
  summarizeAgentReceiptIntegrity,
} from '../integrity/backend-integrity'
import type { RunTokenUsage } from '../run-record'
import { checkReportedProblems } from './agent-problems'
import {
  cachedCellReceiptProblem,
  cacheIssueRequiresExplicitRerun,
  cellAgentReceipts,
  invalidCachedCellsError,
  type JudgeFailureReason,
  judgeFailureOnResume,
  judgeServedModelsFromReceipts,
  judgeSnapshotMismatch,
  readCachedCell,
  withCurrentAgentEvidence,
} from './cell-cache'
import { cellAttemptDirectory, cellDirectory, stableCostTagsFor } from './cell-schedule'
import { openCheckpoints, PAID_BY_DISPATCH, sealAttempt } from './checkpoint-writer'
import { campaignScenarioIdentity, judgeFailedOn } from './coverage'
import { runJudgeCell } from './judge-cell'
import type {
  CampaignCellFailureReceipt,
  CampaignCellRetryPolicy,
  RunCampaignOptions,
} from './run-campaign'
import { SearchLanePausedError } from './search-kernel-contract'
import type { SearchTraceRef } from './search-ledger-types'
import type { CampaignStorage } from './storage'
import type {
  CampaignArtifactWriter,
  CampaignCellResult,
  CampaignCostMeter,
  DispatchContext,
  JudgeScore,
  Scenario,
  TraceSpan,
} from './types'

interface ExecuteCellArgs<TScenario extends Scenario, TArtifact> {
  slot: { scenario: TScenario; rep: number; cellId: string; cellSeed: number }
  opts: RunCampaignOptions<TScenario, TArtifact>
  manifestHash: string
  resumable: boolean
  now: () => Date
  storage: CampaignStorage
  buildTraceWriter: NonNullable<RunCampaignOptions<TScenario, TArtifact>['buildTraceWriter']>
  signal: AbortSignal
  dispatchTimeoutMs?: number
  dispatchShutdownTimeoutMs: number
  costLedger: CostLedgerHandle
  costPhase: string
  runAttemptId: string
  /** 1-based attempt number for this slot under `cellRetry`. */
  attempt: number
  cellRetry?: CampaignCellRetryPolicy<TArtifact>
  /** Served judge models observed before this run reused any cache. */
  liveJudgeServedModels?: Readonly<Record<string, string>>
  /** Fires when the cell's failure is final — never for an attempt that
   *  `cellRetry` will dispatch again. */
  onFailure?: (failure: CellFailure) => void
}

export interface CellFailure {
  stage: 'dispatch' | 'judge'
  judge?: string
  cause: unknown
}

export interface ExecuteCellResult<TArtifact> {
  cell: CampaignCellResult<TArtifact>
  artifactsByPath: Record<string, string>
  failure?: CellFailure
  /** True when `cellRetry` will dispatch this slot again: `cell` is not final
   *  and must not enter the campaign result. */
  retry?: boolean
  /** Set on a reused cell with a judge's reported failure, unless failures are reused as well. */
  failedJudges?: FailedJudgesOnResume
}

/** What a resume did about the judges that had reported a failure on a reused cell. */
export interface FailedJudgesOnResume {
  /** Why the cell still holds a failure. Absent when every judge has scored it now. */
  kept?: 'still-failing' | Exclude<JudgeFailureReason, 'judge-failed'>
  /** What went wrong while asking. None of it stops the run. */
  problems: string[]
}

type CellArgs<TScenario extends Scenario, TArtifact> = ExecuteCellArgs<TScenario, TArtifact>

/** A cached cell is reused only when its receipts still match the ledger; invalid cache entries need
 *  an explicit rerun. `stored` is the text the checks were made on. */
function reuseCachedCell<TScenario extends Scenario, TArtifact>(
  args: CellArgs<TScenario, TArtifact>,
  cachePath: string,
  stableCostTags: ReturnType<typeof stableCostTagsFor>,
): { result: ExecuteCellResult<TArtifact>; stored: string } | undefined {
  const cached = readCachedCell<TArtifact>({
    storage: args.storage,
    cachePath,
    cellId: args.slot.cellId,
    manifestHash: args.manifestHash,
  })
  if (
    cached.status === 'miss' &&
    cacheIssueRequiresExplicitRerun(cached.reason) &&
    !args.opts.rerunInvalidCachedCells
  ) {
    throw invalidCachedCellsError([{ cellId: args.slot.cellId, reason: cached.reason }])
  }
  if (cached.status === 'hit' && (!cached.cell.error || args.opts.reuseFailedCells)) {
    const receiptProblem = cachedCellReceiptProblem(cached.cell, args.costLedger, stableCostTags)
    if (receiptProblem === undefined) {
      const snapshotProblem = judgeSnapshotMismatch(cached.cell, args.liveJudgeServedModels)
      if (snapshotProblem !== undefined) {
        if (!args.opts.rerunInvalidCachedCells) {
          throw invalidCachedCellsError([
            {
              cellId: args.slot.cellId,
              reason: 'judge-snapshot-mismatch',
              detail: snapshotProblem,
            },
          ])
        }
        return undefined
      }
      const cell = withCurrentAgentEvidence(cached.cell, args.costLedger, stableCostTags)
      enforceDispatchUsage(
        cell,
        cellAgentReceipts(cell, args.costLedger, stableCostTags),
        args.opts.expectUsage ?? 'warn',
      )
      return {
        result: { cell: { ...cell, cached: true }, artifactsByPath: {} },
        stored: cached.text,
      }
    }
    if (!args.opts.rerunInvalidCachedCells) {
      throw invalidCachedCellsError([
        {
          cellId: args.slot.cellId,
          reason: 'invalid-cost-receipts',
          detail: receiptProblem,
        },
      ])
    }
  }
  return undefined
}

/**
 * A judge can report a failure instead of throwing: a panel that lost one of its models does. The
 * worker's output is good, so the cell is stored, and a later run asks those judges again about
 * the stored output without running the worker. The stored cell is good without them, so nothing
 * that goes wrong here stops the run: a judge that throws keeps the failure it reported before.
 *
 * Only `cached-result.json` changes. The attempt's own `result.json`, which a search reads first
 * (`storedCell` in presets/optimization-surface-nodes.ts), stays as the attempt wrote it.
 */
async function askFailedJudgesAgain<TScenario extends Scenario, TArtifact>(
  args: CellArgs<TScenario, TArtifact>,
  reused: ExecuteCellResult<TArtifact>,
  stored: string,
  cachePath: string,
  stableCostTags: ReturnType<typeof stableCostTagsFor>,
): Promise<ExecuteCellResult<TArtifact>> {
  const { cell } = reused
  const { costLedger, costPhase, opts, storage } = args
  const { judges = [], maxJudgeRepeats } = opts
  if (opts.reuseFailedCells || args.signal.aborted) return reused
  const onResume = { judges, costLedger, stableCostTags, maxJudgeRepeats }
  const reason = judgeFailureOnResume(cell, onResume)
  if (reason === undefined) return reused
  if (reason !== 'judge-failed') return { ...reused, failedJudges: { kept: reason, problems: [] } }

  const costTags = { ...stableCostTags, runAttemptId: args.runAttemptId }
  const attemptCostTags = { ...costTags, attemptNumber: String(args.attempt) }
  const judgeScores = { ...cell.judgeScores }
  const problems: string[] = []
  for (const judge of judges.filter(({ name }) => judgeFailedOn(cell, name))) {
    if (args.signal.aborted) break
    const one = { ...args, opts: { ...opts, judges: [judge] } }
    const judged = await judgeArtifact(one, cell.artifact, attemptCostTags)
    Object.assign(judgeScores, judged.judgeScores)
    if (judged.errorMessage !== undefined) problems.push(judged.errorMessage)
  }
  // A judge that gave up on a call may still have returned a score, so this waits in any case. A
  // call that never settles stays open in the ledger, which refuses new paid work by itself.
  await waitForFailedCellCostSettlement({
    costLedger,
    costPhase,
    costTags,
    cellId: args.slot.cellId,
    timeoutMs: args.dispatchShutdownTimeoutMs,
  }).catch((error: Error) => problems.push(error.message))
  const receipts = costLedger.list({ channel: 'judge', tags: costTags })
  const callIds = receipts.map(({ callId }) => callId)
  const { judgeServedModels } = judgeServedEvidence(receipts)
  const settled: CampaignCellResult<TArtifact> = {
    ...cell,
    judgeScores,
    costCallIds: [...new Set([...(cell.costCallIds ?? []), ...callIds])].sort(),
    ...(judgeServedModels
      ? { judgeServedModels: { ...cell.judgeServedModels, ...judgeServedModels } }
      : {}),
  }
  if (storage.read(cachePath) === stored) {
    storage.write(cachePath, JSON.stringify({ ...settled, cached: false }), { durable: true })
  } else {
    problems.push('another process changed the stored cell, so these judge scores are not stored')
  }
  const stillFailing = judges.some(({ name }) => judgeFailedOn(settled, name))
  return {
    ...reused,
    cell: settled,
    failedJudges: { ...(stillFailing ? { kept: 'still-failing' as const } : {}), problems },
  }
}

/** The directories, writers, abort chain and dispatch context of one execution attempt. */
function openAttempt<TScenario extends Scenario, TArtifact>(
  args: CellArgs<TScenario, TArtifact>,
  cellDir: string,
  attemptCostTags: Record<string, string>,
) {
  const { storage } = args
  const attempt = { runAttemptId: args.runAttemptId, number: args.attempt }
  const attemptDir = cellAttemptDirectory(cellDir, attempt)
  const artifactDir = join(attemptDir, 'artifacts')
  const traceDir = join(attemptDir, 'trace')
  storage.ensureDir(artifactDir)
  storage.ensureDir(traceDir)
  const attemptPrefix = relative(cellDir, attemptDir).split(sep).join('/')
  const artifactsByPath: Record<string, string> = {}
  const identityPath = join(attemptDir, 'identity.json')
  storage.write(
    identityPath,
    JSON.stringify(
      {
        ...attempt,
        manifestHash: args.manifestHash,
        cellId: args.slot.cellId,
        scenarioId: args.slot.scenario.id,
        scenarioDigest: campaignScenarioIdentity(args.slot.scenario).scenarioDigest,
        rep: args.slot.rep,
        seed: args.slot.cellSeed,
        startedAt: args.now().toISOString(),
      },
      null,
      2,
    ),
    // `readAttempts` takes an attempt without one for an attempt that did no work.
    { durable: true },
  )
  artifactsByPath[`${args.slot.cellId}/${attemptPrefix}/identity.json`] = identityPath
  // The search ledger finds a settled cell through this file and the attempt's result.
  storage.write(join(cellDir, 'latest-attempt.json'), JSON.stringify(attempt), { durable: true })
  const trace = args.buildTraceWriter(args.slot.cellId, traceDir, attempt)
  const paid = { started: false }
  const artifacts: CampaignArtifactWriter = {
    async write(path, content) {
      const fullPath = resolve(artifactDir, path)
      const artifactPath = relative(artifactDir, fullPath)
      if (
        !artifactPath ||
        artifactPath === '..' ||
        artifactPath.startsWith(`..${sep}`) ||
        isAbsolute(artifactPath)
      ) {
        throw new Error('Artifact path must remain inside this execution attempt')
      }
      storage.ensureDir(join(fullPath, '..'))
      storage.write(fullPath, content)
      artifactsByPath[
        `${args.slot.cellId}/${attemptPrefix}/artifacts/${artifactPath.split(sep).join('/')}`
      ] = fullPath
      return fullPath
    },
    async writeJson(path, value) {
      return artifacts.write(path, JSON.stringify(value, null, 2))
    },
  }

  // Per-cell abort signal, chained to the campaign signal. The dispatch sees
  // THIS signal so a timeout (below) can abort just this cell's in-flight work
  // without tearing down sibling cells — and a signal-honoring dispatch
  // releases its open request instead of leaking it past the deadline.
  const cellAbort = new AbortController()
  const onCampaignAbort = () => cellAbort.abort((args.signal as { reason?: unknown }).reason)
  const cost: CampaignCostMeter = {
    async runPaidCall(input) {
      paid.started = true
      const result = await args.costLedger.runPaidCall({
        ...input,
        channel: input.channel ?? 'agent',
        phase: args.costPhase,
        actor: input.actor,
        tags: { ...attemptCostTags, ...PAID_BY_DISPATCH },
        signal: cellAbort.signal,
      })
      if (result.receipt) {
        trace.span(`cost.${result.receipt.actor}`, { amountUsd: result.receipt.costUsd }).end()
      }
      return result
    },
  }

  const placement = args.opts.cellPlacement?.({
    scenario: args.slot.scenario,
    rep: args.slot.rep,
  })

  if (args.signal.aborted) cellAbort.abort((args.signal as { reason?: unknown }).reason)
  else args.signal.addEventListener('abort', onCampaignAbort, { once: true })

  // The harness builds this attempt's runtime reported; the cell keeps the distinct ones.
  const observedHarnesses: AgentProfileHarness[] = []
  let observedExecutionRunId: string | undefined
  // What the agent reported about its own run, kept as it reported it until the cell settles.
  const agentReports: { status?: AgentReport; problems: AgentProblemReport[]; settled: boolean } = {
    problems: [],
    settled: false,
  }
  const retained = openCheckpoints({
    storage,
    attemptDir,
    cellId: args.slot.cellId,
    ledger: args.costLedger,
    tags: attemptCostTags,
    signal: cellAbort.signal,
  })
  const ctx: DispatchContext = {
    cellId: args.slot.cellId,
    runAttemptId: args.runAttemptId,
    rep: args.slot.rep,
    seed: args.slot.cellSeed,
    signal: cellAbort.signal,
    trace,
    artifacts,
    cost,
    placement,
    observeHarness(receipt) {
      const id = typeof receipt?.harness === 'string' ? receipt.harness.trim() : ''
      if (!id) throw new ValidationError('observeHarness: the receipt names no harness')
      const version =
        typeof receipt.harnessVersion === 'string' ? receipt.harnessVersion.trim() : ''
      observedHarnesses.push({ id, ...(version ? { version } : {}) })
    },
    observeExecutionRun(runId) {
      if (typeof runId !== 'string' || !runId.trim()) {
        throw new ValidationError('observeExecutionRun: the receipt names no execution run')
      }
      if (observedExecutionRunId !== undefined && observedExecutionRunId !== runId) {
        throw new ValidationError(
          'observeExecutionRun: the attempt already names another execution run',
        )
      }
      observedExecutionRunId = runId
    },
    reportProblem(input) {
      if (agentReports.settled) {
        return {
          recorded: false,
          issues: [
            `input: cell '${args.slot.cellId}' has settled; its dispatch ended before this report`,
          ],
        }
      }
      const parsed = parseAgentProblemReport(input)
      if (!parsed.success) return { recorded: false, issues: parsed.issues }
      agentReports.problems.push(parsed.report)
      return { recorded: true }
    },
    observeAgentReport(report) {
      if (typeof report?.source !== 'string' || !report.source.trim()) {
        throw new ValidationError('observeAgentReport: the report names no source')
      }
      agentReports.status = report
    },
    checkpoint: retained.checkpoint,
  }
  return {
    retained,
    observedHarnesses,
    agentReports,
    get observedExecutionRunId() {
      return observedExecutionRunId
    },
    attempt,
    attemptDir,
    attemptPrefix,
    artifactsByPath,
    trace,
    paid,
    cellAbort,
    onCampaignAbort,
    ctx,
  }
}

type OpenAttempt<TScenario extends Scenario, TArtifact> = ReturnType<
  typeof openAttempt<TScenario, TArtifact>
>

/** Dispatch the scenario under the per-cell abort and the dispatch deadline. A failure is recorded, not thrown. */
async function dispatchCell<TScenario extends Scenario, TArtifact>(
  args: CellArgs<TScenario, TArtifact>,
  run: OpenAttempt<TScenario, TArtifact>,
) {
  const { cellAbort, onCampaignAbort, ctx } = run
  let artifact: TArtifact | undefined
  let errorMessage: string | undefined
  let failure: CellFailure | undefined
  let dispatched: Promise<TArtifact> | undefined
  const timeoutMs = args.dispatchTimeoutMs
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined
  let removeAbortListener: () => void = () => undefined
  try {
    dispatched = Promise.resolve(args.opts.dispatch(args.slot.scenario, ctx))
    const aborted = new Promise<never>((_resolve, reject) => {
      const rejectAbort = () => {
        const reason = cellAbort.signal.reason
        reject(reason instanceof Error ? reason : new Error(String(reason ?? 'dispatch aborted')))
      }
      if (cellAbort.signal.aborted) {
        rejectAbort()
        return
      }
      cellAbort.signal.addEventListener('abort', rejectAbort, { once: true })
      removeAbortListener = () => cellAbort.signal.removeEventListener('abort', rejectAbort)
    })
    if (timeoutMs !== undefined && timeoutMs > 0) {
      // A dispatch that never settles (stalled model request, exhausted runtime
      // resource, a stream that never closes) must NOT hang the cell — and with
      // it the lane, the campaign, the loop, the CI job — forever. Race it
      // against the deadline; on timeout, abort the cell and fail it LOUD.
      artifact = await Promise.race([
        dispatched,
        aborted,
        new Promise<never>((_, reject) => {
          timeoutTimer = setTimeout(() => {
            const timeoutError = new Error(
              `dispatch exceeded ${timeoutMs}ms for cell '${args.slot.cellId}' — aborted and failed loud (no silent hang)`,
            )
            reject(timeoutError)
            cellAbort.abort(timeoutError)
          }, timeoutMs)
          if (typeof (timeoutTimer as { unref?: () => void }).unref === 'function')
            (timeoutTimer as { unref: () => void }).unref()
        }),
      ])
    } else {
      artifact = await Promise.race([dispatched, aborted])
    }
  } catch (err) {
    errorMessage = err instanceof Error ? err.message : String(err)
    failure = { stage: 'dispatch', cause: err }
  } finally {
    run.retained.close()
    if (timeoutTimer) clearTimeout(timeoutTimer)
    removeAbortListener()
    args.signal.removeEventListener('abort', onCampaignAbort)
  }
  return { artifact, errorMessage, failure, dispatched }
}

/** A dispatch that ignored cancellation, or paid calls that never settled, mean no trustworthy cell result exists. */
async function awaitCellShutdown<TScenario extends Scenario, TArtifact>(
  args: CellArgs<TScenario, TArtifact>,
  run: OpenAttempt<TScenario, TArtifact>,
  dispatched: Promise<TArtifact> | undefined,
  costTags: Record<string, string>,
): Promise<void> {
  const { trace, paid } = run
  if (dispatched) {
    const dispatchSettled = await settlesWithin(dispatched, args.dispatchShutdownTimeoutMs)
    if (!dispatchSettled) {
      await trace.flush()
      throw new CostAccountingIncompleteError(
        `dispatch for cell '${args.slot.cellId}' ignored cancellation and did not stop within ${args.dispatchShutdownTimeoutMs}ms; no campaign result was produced`,
      )
    }
  }
  if (!paid.started) return
  if (typeof args.costLedger.waitForIdle !== 'function') {
    await trace.flush()
    throw new CostAccountingIncompleteError(
      `cost ledger for cell '${args.slot.cellId}' cannot prove that paid calls stopped`,
    )
  }
  const paidCallsSettled = await args.costLedger.waitForIdle({
    timeoutMs: args.dispatchShutdownTimeoutMs,
    filter: { channel: 'agent', phase: args.costPhase, tags: costTags },
  })
  if (!paidCallsSettled) {
    await trace.flush()
    throw new CostAccountingIncompleteError(
      `paid calls for cell '${args.slot.cellId}' did not settle within ${args.dispatchShutdownTimeoutMs}ms; no campaign result was produced`,
    )
  }
}

/** The agent spend of this attempt, as reported by the canonical ledger summary. */
function measureAgentUsage<TScenario extends Scenario, TArtifact>(
  args: CellArgs<TScenario, TArtifact>,
  costTags: Record<string, string>,
) {
  const agentCost = args.costLedger.summary({ channel: 'agent', tags: costTags })
  const tokenUsage: RunTokenUsage = {
    input: agentCost.inputTokens,
    output: agentCost.outputTokens,
    ...(agentCost.usageComplete ? {} : { tokensKnown: false as const }),
    ...(agentCost.reasoningTokens !== undefined && agentCost.reasoningTokens > 0
      ? { reasoning: agentCost.reasoningTokens }
      : {}),
    ...(agentCost.cachedTokens > 0 ? { cached: agentCost.cachedTokens } : {}),
    ...(agentCost.cacheWriteTokens !== undefined && agentCost.cacheWriteTokens > 0
      ? { cacheWrite: agentCost.cacheWriteTokens }
      : {}),
  }
  return { agentCost, tokenUsage }
}

/**
 * Run judges (only if we have an artifact). A judge that throws invalidates
 * the cell — recorded as `error`, NOT folded into a fake composite:0 (a fake
 * zero is indistinguishable from a real zero and poisons every aggregate).
 */
async function judgeArtifact<TScenario extends Scenario, TArtifact>(
  args: CellArgs<TScenario, TArtifact>,
  artifact: TArtifact | undefined,
  attemptCostTags: Record<string, string>,
) {
  const judgeScores: Record<string, JudgeScore> = {}
  let errorMessage: string | undefined
  let failure: CellFailure | undefined
  let fatalCellError: unknown
  if (artifact !== undefined) {
    for (const judge of args.opts.judges ?? []) {
      if (judge.appliesTo && !judge.appliesTo(args.slot.scenario)) continue
      try {
        const score = await runJudgeCell(judge, {
          artifact,
          scenario: args.slot.scenario,
          signal: args.signal,
          costLedger: args.costLedger,
          costPhase: args.costPhase,
          costTags: attemptCostTags,
        })
        judgeScores[judge.name] = score
      } catch (err) {
        errorMessage = `judge '${judge.name}' failed: ${err instanceof Error ? err.message : String(err)}`
        failure = { stage: 'judge', judge: judge.name, cause: err }
        if (err instanceof CostAccountingIncompleteError) fatalCellError = err
        break
      }
    }
  }
  return { judgeScores, errorMessage, failure, fatalCellError }
}

function judgeServedEvidence(receipts: ReadonlyArray<CostReceipt>): {
  judgeServedModels?: Record<string, string[]>
} {
  const judgeServedModels = judgeServedModelsFromReceipts(receipts)
  return judgeServedModels === undefined ? {} : { judgeServedModels }
}

/** Write the failure receipt and decide whether `cellRetry` dispatches this slot again. */
function recordCellFailure<TScenario extends Scenario, TArtifact>(
  args: CellArgs<TScenario, TArtifact>,
  run: OpenAttempt<TScenario, TArtifact>,
  failure: CellFailure,
  cell: CampaignCellResult<TArtifact>,
  costTags: Record<string, string>,
  fatalCellError: unknown,
): boolean {
  const { attemptDir, attemptPrefix, artifactsByPath } = run
  const receipt: CampaignCellFailureReceipt<TArtifact> = {
    schemaVersion: 1,
    runAttemptId: args.runAttemptId,
    recordedAt: args.now().toISOString(),
    failure: {
      stage: failure.stage,
      ...(failure.judge ? { judge: failure.judge } : {}),
      error: serializeCellError(failure.cause),
    },
    cell,
    cost: args.costLedger.summary({ phase: args.costPhase, tags: costTags }),
  }
  // A retried attempt keeps its evidence in its own execution directory
  // and never fires `onFailure` — a
  // retryable failure is not a campaign error until attempts are exhausted.
  // A cancelled campaign and a fatal accounting error are never retried.
  const retry =
    args.cellRetry !== undefined &&
    args.attempt < args.cellRetry.attempts &&
    !args.signal.aborted &&
    fatalCellError === undefined &&
    args.cellRetry.retryable(receipt.failure)
  const failurePath = join(attemptDir, 'failure-receipt.json')
  args.storage.write(failurePath, JSON.stringify(receipt, null, 2))
  artifactsByPath[`${args.slot.cellId}/${attemptPrefix}/failure-receipt.json`] = failurePath
  if (!retry) args.onFailure?.(failure)
  return retry
}

export async function executeCell<TScenario extends Scenario, TArtifact>(
  args: ExecuteCellArgs<TScenario, TArtifact>,
): Promise<ExecuteCellResult<TArtifact>> {
  const storage = args.storage
  const cellDir = cellDirectory(args.opts.runDir, args.slot.cellId)
  storage.ensureDir(cellDir)
  const stableCostTags = stableCostTagsFor(args.opts, args.slot)
  const costTags = { ...stableCostTags, runAttemptId: args.runAttemptId }
  const attemptCostTags = { ...costTags, attemptNumber: String(args.attempt) }

  // Resumability: cache key = (manifestHash, scenarioId, rep)
  const cachePath = join(cellDir, 'cached-result.json')
  if (args.resumable) {
    const reused = reuseCachedCell(args, cachePath, stableCostTags)
    if (reused) {
      const { result, stored } = reused
      if (result.cell.error) return result
      if (!args.cellRetry?.retryResult?.(result.cell.artifact)) {
        return askFailedJudgesAgain(args, result, stored, cachePath, stableCostTags)
      }
    }
  }

  const startMs = Date.now()
  const run = openAttempt(args, cellDir, attemptCostTags)
  const { attempt, attemptDir, attemptPrefix, artifactsByPath, trace, agentReports, retained } = run
  const dispatch = await dispatchCell(args, run)
  const dispatchMs = Date.now() - retained.startedMs
  await awaitCellShutdown(args, run, dispatch.dispatched, costTags)
  if (dispatch.failure?.cause instanceof SearchLanePausedError) {
    await run.trace.flush()
    throw dispatch.failure.cause
  }
  const { artifact } = dispatch
  const { agentCost, tokenUsage } = measureAgentUsage(args, costTags)
  try {
    enforceDispatchUsage(
      { cellId: args.slot.cellId, artifact },
      args.costLedger.list({ channel: 'agent', tags: costTags }),
      args.opts.expectUsage ?? 'warn',
    )
  } catch (error) {
    await trace.flush()
    throw error
  }

  const judged = await judgeArtifact(args, artifact, attemptCostTags)
  const failure = judged.failure ?? dispatch.failure
  const errorMessage = judged.failure ? judged.errorMessage : dispatch.errorMessage
  const { judgeScores, fatalCellError } = judged
  if (failure) {
    await waitForFailedCellCostSettlement({
      costLedger: args.costLedger,
      costPhase: args.costPhase,
      costTags,
      cellId: args.slot.cellId,
      timeoutMs: args.dispatchShutdownTimeoutMs,
    })
  }
  const costCallIds = args.costLedger
    .list({ tags: costTags })
    .map((receipt) => receipt.callId)
    .sort()
  // Dispatch and judging are done and every paid call has settled, so the
  // flushed trace is final; its reference goes on the cell, the failure
  // receipt and the cache alike.
  await trace.flush()
  const capturedTrace: SearchTraceRef = trace.traceRef?.() ?? {
    unknown: `the trace writer of campaign cell ${args.slot.cellId} exposes no trace identity`,
  }
  const traceRef =
    'traceId' in capturedTrace &&
    capturedTrace.execRunId === null &&
    run.observedExecutionRunId !== undefined
      ? { ...capturedTrace, execRunId: run.observedExecutionRunId }
      : capturedTrace

  agentReports.settled = true
  const agentReport = attemptAgentReport(agentReports.status, agentReports.problems)
  const settled = withCurrentAgentEvidence<TArtifact>(
    {
      manifestHash: args.manifestHash,
      attempt,
      cellId: args.slot.cellId,
      scenarioId: args.slot.scenario.id,
      rep: args.slot.rep,
      artifact: (artifact ?? null) as TArtifact,
      judgeScores,
      ...(agentCost.costBreakdown ? { costBreakdown: agentCost.costBreakdown } : {}),
      costUsd: agentCost.totalCostUsd,
      costProvenance: agentCost.costProvenance,
      costCallIds,
      tokenUsage,
      durationMs: Date.now() - startMs,
      dispatchMs,
      seed: args.slot.cellSeed,
      cached: false,
      ...harnessEvidence(run.observedHarnesses),
      traceRef,
      ...judgeServedEvidence(args.costLedger.list({ channel: 'judge', tags: attemptCostTags })),
      ...(args.attempt > 1 ? { retryAttempts: args.attempt - 1 } : {}),
      attemptEnd: sealAttempt(args.costLedger, attemptCostTags, artifact),
      ...(retained.taken.length > 0 ? { checkpoints: retained.taken } : {}),
      ...(agentReport ? { agentReport } : {}),
      ...(failure ? { errorStage: failure.stage } : {}),
      ...(failure?.judge ? { errorJudge: failure.judge } : {}),
      error: errorMessage,
    },
    args.costLedger,
    costTags,
  )
  // Reported problems are read against the settled cell before anything persists it, so the
  // failure receipt, the result and the cache all carry the same verdicts.
  const cell = args.opts.problemCheckers?.length
    ? await checkReportedProblems(settled, args.slot.scenario, args.opts.problemCheckers)
    : settled

  let retry = failure
    ? recordCellFailure(args, run, failure, cell, costTags, fatalCellError)
    : false

  const resultPath = join(attemptDir, 'result.json')
  storage.write(resultPath, JSON.stringify(cell), { durable: true })
  artifactsByPath[`${args.slot.cellId}/${attemptPrefix}/result.json`] = resultPath

  if (!failure) {
    retry =
      args.cellRetry !== undefined &&
      args.attempt < args.cellRetry.attempts &&
      !args.signal.aborted &&
      args.cellRetry.retryResult?.(cell.artifact) === true
  }

  if (!errorMessage && args.resumable && !retry) {
    storage.write(cachePath, JSON.stringify(cell), { durable: true })
  }

  if (fatalCellError !== undefined) throw fatalCellError
  return { cell, artifactsByPath, ...(failure ? { failure } : {}), ...(retry ? { retry } : {}) }
}

/**
 * The attempt's agent report: the status it observed, with every problem it reported after any
 * the status report already carried. Problems alone read as status `null` from `report_problem`.
 */
function attemptAgentReport(
  status: AgentReport | undefined,
  problems: readonly AgentProblemReport[],
): AgentReport | undefined {
  const all = [...(status?.problems ?? []), ...problems.map((report) => ({ report }))]
  if (status === undefined && all.length === 0) return undefined
  const base: AgentReport = status ?? { status: null, source: 'report_problem' }
  return {
    status: base.status,
    source: base.source,
    ...(base.evidenceRef === undefined ? {} : { evidenceRef: base.evidenceRef }),
    ...(all.length > 0 ? { problems: all } : {}),
  }
}

/** The distinct harness builds an attempt reported, and the single one when they agree. */
function harnessEvidence(
  observed: readonly AgentProfileHarness[],
): Pick<CampaignCellResult<unknown>, 'resolvedHarnesses' | 'resolvedHarness'> {
  const byKey = new Map(observed.map((h) => [JSON.stringify([h.id, h.version ?? null]), h]))
  const harnesses = [...byKey.values()]
  if (harnesses.length === 0) return {}
  return {
    resolvedHarnesses: harnesses,
    ...(harnesses.length === 1 ? { resolvedHarness: harnesses[0] } : {}),
  }
}

async function waitForFailedCellCostSettlement(input: {
  costLedger: CostLedgerHandle
  costPhase: string
  costTags: Record<string, string>
  cellId: string
  timeoutMs: number
}): Promise<void> {
  const filter = { phase: input.costPhase, tags: input.costTags }
  if (input.costLedger.summary(filter).pendingCalls === 0) return
  if (typeof input.costLedger.waitForIdle !== 'function') {
    throw new CostAccountingIncompleteError(
      `cost ledger for failed cell '${input.cellId}' cannot prove that paid calls stopped`,
    )
  }
  const settled = await input.costLedger.waitForIdle({
    timeoutMs: input.timeoutMs,
    filter,
  })
  if (!settled || input.costLedger.summary(filter).pendingCalls > 0) {
    throw new CostAccountingIncompleteError(
      `paid calls for failed cell '${input.cellId}' did not settle within ${input.timeoutMs}ms; no complete failure receipt was produced`,
    )
  }
}

function serializeCellError(error: unknown): {
  name: string
  message: string
  stack?: string
} {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      ...(error.stack ? { stack: error.stack } : {}),
    }
  }
  return { name: 'NonErrorThrown', message: String(error) }
}

function settlesWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let completed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (value: boolean): void => {
      if (completed) return
      completed = true
      if (timer) clearTimeout(timer)
      resolve(value)
    }
    timer = setTimeout(() => finish(false), timeoutMs)
    promise.then(
      () => finish(true),
      () => finish(true),
    )
  })
}

/**
 * Per-dispatch stub guard over the cell's agent receipts, by the rule
 * `summarizeAgentReceiptIntegrity` applies: a call shows work when it reports
 * tokens, or a positive charge, or it was declared free before it ran
 * (`maximumCharge: { externallyEnforcedMaximumUsd: 0 }`) and settled at $0.
 * A cell that produced an artifact fails the guard when it recorded no agent
 * call through `ctx.cost.runPaidCall`, or recorded only calls that show no
 * work: a zero-token call that reports $0 is what a provider that dropped
 * usage returns. `'warn'` logs a failure, `'assert'` throws it (fail-fast),
 * and `'off'` skips the check.
 */
function enforceDispatchUsage(
  cell: Pick<CampaignCellResult<unknown>, 'cellId' | 'artifact'>,
  agentReceipts: readonly CostReceipt[],
  mode: 'assert' | 'warn' | 'off',
): void {
  if (mode === 'off') return
  if (cell.artifact === null || cell.artifact === undefined) return
  const report = summarizeAgentReceiptIntegrity(agentReceipts)
  if (report.realRecords > 0) return
  const calls = report.totalRecords
  const fix =
    'report its usage, or declare a call that cannot spend with maximumCharge: { externallyEnforcedMaximumUsd: 0 }'
  const msg =
    calls === 0
      ? `cell '${cell.cellId}' produced an artifact but recorded no agent call through ctx.cost.runPaidCall, so nothing shows the dispatch did work (a stub, or calls paid outside the ledger); record each call and ${fix}`
      : `cell '${cell.cellId}' recorded ${calls} agent call${calls === 1 ? '' : 's'} through ctx.cost.runPaidCall, and none reports tokens or a charge or was declared free: a zero-token call that reports $0 is what a provider that dropped usage returns; ${fix}`
  if (mode === 'assert') {
    throw new BackendIntegrityError(`expectUsage: ${msg}`, { ...report, diagnosis: msg })
  }
  // eslint-disable-next-line no-console
  console.warn(`[runCampaign] expectUsage: ${msg}`)
}

/**
 * The default writer keeps an attempt's ended spans in `<attempt>/trace/spans.jsonl`.
 * Its trace id is the W3C id of the attempt's run, `<runAttemptId>/<cellId>/attempt-<n>`,
 * derived by the trace contract's one run-id rule, and every span it writes
 * carries it as `traceId`, so the id finds the file and the file proves the id.
 * A span opened and never ended is not written; `traceRef` counts it as dropped.
 */
export function defaultBuildTraceWriter(
  storage: CampaignStorage,
): NonNullable<RunCampaignOptions<Scenario, unknown>['buildTraceWriter']> {
  return (cellId, dir, attempt) => {
    const traceId = toW3CTraceId(`${attempt.runAttemptId}/${cellId}/attempt-${attempt.number}`)
    const spans: Array<Record<string, unknown>> = []
    const open = new Set<Record<string, unknown>>()
    let flushed: { written: number; dropped: number } | undefined
    return {
      span(name, attributes) {
        const startMs = Date.now()
        const record: Record<string, unknown> = {
          name,
          cellId,
          startMs,
          ...(attributes ?? {}),
          traceId,
        }
        open.add(record)
        const finish: TraceSpan = {
          end(endAttrs) {
            record.durationMs = Date.now() - startMs
            if (endAttrs) Object.assign(record, endAttrs)
            record.traceId = traceId
            open.delete(record)
            spans.push(record)
          },
          setAttribute(key, value) {
            record[key] = value
          },
        }
        return finish
      },
      async flush() {
        storage.write(join(dir, 'spans.jsonl'), spans.map((s) => JSON.stringify(s)).join('\n'))
        flushed = { written: spans.length, dropped: open.size }
      },
      traceRef() {
        if (flushed === undefined) {
          return { unknown: `the trace of campaign cell ${cellId} was never flushed` }
        }
        return {
          traceId,
          execRunId: null,
          spansWritten: flushed.written,
          spansDropped: flushed.dropped,
        }
      },
    }
  }
}
