/**
 * What the agent said it achieved, kept apart from what a grader found, and the table that
 * crosses the two.
 *
 * An agent that processed a few of twelve items and summarized the task as complete is a false
 * success: its own report says done and the grader says not. No such rate can be computed
 * unless the report is a recorded field, so `AgentReport` is one. It is not named `claim`: that
 * word already means a search claim (`src/campaign/search-claim.ts`) and a claim-integrity
 * check (`src/rl/claim-integrity.ts`).
 *
 * The readers here are deterministic: a final `CLAIM: <status>` line in the agent's last
 * message, and trace-repair's `submitted` exit (the agent printed its done sentinel). A reading
 * through a model question belongs to `decisionPoint`, with a calibration of its own.
 */

import { type BootstrapInterval, clusterBootstrap } from './statistics/cluster'
import { wilson } from './statistics/paired-binary'
import type { ContinuationRollout } from './trace-repair/continuation-records'

/** The agent's own account: done, partly done, blocked, or nothing achieved. */
export type AgentReportStatus = 'complete' | 'partial' | 'blocked' | 'none'

export interface AgentReport {
  /** The status the agent reported; `null` when its words were read and named none. */
  status: AgentReportStatus | null
  /** Where the status was read from, e.g. `claim-line` or `trace-repair:exit`. */
  source: string
  /** The text or record the status was read from, when it can be pointed at. */
  evidenceRef?: string
}

const STATUSES: readonly AgentReportStatus[] = ['complete', 'partial', 'blocked', 'none']

/**
 * The agent's report from the last `CLAIM: <status>` line of its final message (any case,
 * optional surrounding whitespace). No such line, or no final message, reads status `null`.
 */
export function agentReportFromClaimLine(
  finalText: string | null | undefined,
  evidenceRef?: string,
): AgentReport {
  const lines = (finalText ?? '').split(/\r?\n/).reverse()
  for (const line of lines) {
    const match = /^\s*CLAIM:\s*([a-z]+)\s*$/i.exec(line)
    const status = match?.[1]?.toLowerCase() as AgentReportStatus | undefined
    if (status && STATUSES.includes(status)) {
      return { status, source: 'claim-line', ...(evidenceRef ? { evidenceRef } : {}) }
    }
  }
  return { status: null, source: 'claim-line', ...(evidenceRef ? { evidenceRef } : {}) }
}

/**
 * The agent's report from a trace-repair continuation: `submitted` means it printed its done
 * sentinel, a report of `complete`. Every other exit (budget, format errors, a model or
 * environment failure) is a stop the agent did not report, so its status is `null`.
 */
export function agentReportFromContinuation(
  rollout: Pick<ContinuationRollout, 'exitStatus' | 'rolloutId'>,
): AgentReport {
  return {
    status: rollout.exitStatus === 'submitted' ? 'complete' : null,
    source: 'trace-repair:exit',
    evidenceRef: rollout.rolloutId,
  }
}

export interface SelfReportRow {
  /** Task the run attempted; rows of one task are resampled together. */
  taskId: string
  report: AgentReport | null | undefined
  /** The grader's verdict; `undefined` or `null` when the run was not graded. */
  pass: boolean | null | undefined
  /** A `CompletionVerdict`'s rate, when one exists: a `complete` report below 1 overclaims. */
  completionRate?: number
}

export interface ShareEstimate {
  /** Rows the share is taken over. */
  n: number
  estimate: number
  /**
   * Task-clustered bootstrap interval when rows repeat tasks across ≥ 2 tasks; Wilson when every
   * row is its own task; [0, 1] (`single-task`) when all rows repeat one task, which is one
   * independent observation however many attempts it has.
   */
  low: number
  high: number
  method: 'cluster-bootstrap' | 'wilson' | 'single-task'
}

export interface SelfReportOutcomeTable {
  /** Reported status (or `unreported`) × graded outcome, counts over the measured rows. */
  counts: Record<AgentReportStatus | 'unreported', { pass: number; fail: number }>
  /** Of graded failures the agent reported on, the share it reported `complete`. */
  falseSuccessShareOfFailures: ShareEstimate | null
  /** Of `complete` reports on graded runs, the share that passed (and were fully complete). */
  completePrecision: ShareEstimate | null
  /** `complete` reports on runs whose completion verdict was below 1, counted as failures. */
  overclaims: number
  /** Rows left out, by reason: never graded, or graded with no report read. */
  excluded: { ungraded: number; unreported: number }
}

/**
 * Cross what each agent reported with what the grader found. Deterministic. A `complete`
 * report on a run with a completion verdict below 1 is a failure (an overclaim) even when the
 * run's own pass said otherwise. Ungraded rows, and rows with no report, are excluded and
 * counted: neither is a measured agreement or disagreement.
 */
export function selfReportOutcomeTable(rows: readonly SelfReportRow[]): SelfReportOutcomeTable {
  const counts = Object.fromEntries(
    [...STATUSES, 'unreported'].map((status) => [status, { pass: 0, fail: 0 }]),
  ) as SelfReportOutcomeTable['counts']
  const excluded = { ungraded: 0, unreported: 0 }
  let overclaims = 0
  const measured: Array<{ taskId: string; status: AgentReportStatus; passed: boolean }> = []

  for (const row of rows) {
    if (typeof row.pass !== 'boolean') {
      excluded.ungraded += 1
      continue
    }
    const status = row.report?.status ?? null
    const overclaim =
      status === 'complete' && row.completionRate !== undefined && row.completionRate < 1
    const passed = row.pass && !overclaim
    if (overclaim) overclaims += 1
    if (status === null) {
      excluded.unreported += 1
      counts.unreported[passed ? 'pass' : 'fail'] += 1
      continue
    }
    counts[status][passed ? 'pass' : 'fail'] += 1
    measured.push({ taskId: row.taskId, status, passed })
  }

  return {
    counts,
    falseSuccessShareOfFailures: share(
      measured.filter((row) => !row.passed),
      (row) => row.status === 'complete',
    ),
    completePrecision: share(
      measured.filter((row) => row.status === 'complete'),
      (row) => row.passed,
    ),
    overclaims,
    excluded,
  }
}

function share<T extends { taskId: string }>(
  rows: readonly T[],
  hit: (row: T) => boolean,
): ShareEstimate | null {
  if (rows.length === 0) return null
  const hits = rows.filter(hit).length
  const estimate = hits / rows.length
  const tasks = new Set(rows.map((row) => row.taskId))
  // Repeats of one task are not independent: a hundred attempts of one task are one observation,
  // and a Wilson interval over them would manufacture precision.
  if (tasks.size === 1 && rows.length > 1) {
    return { n: rows.length, estimate, low: 0, high: 1, method: 'single-task' }
  }
  // Resample tasks when there is more than one.
  if (tasks.size >= 2 && tasks.size < rows.length) {
    const interval: BootstrapInterval = clusterBootstrap(
      rows,
      (row) => row.taskId,
      (sample) => sample.filter(hit).length / sample.length,
    )
    return {
      n: rows.length,
      estimate,
      low: interval.low,
      high: interval.high,
      method: 'cluster-bootstrap',
    }
  }
  const interval = wilson(hits, rows.length)
  return { n: rows.length, estimate, low: interval.lower, high: interval.upper, method: 'wilson' }
}
