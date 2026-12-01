/**
 * A receipt is one grader verdict on one tree, repeated three times from a
 * clean checkout. Red is the snapshot alone; green applies the merged change.
 * `receiptDigest` is the canonical digest of the receipt without that field,
 * so anyone holding the JSON can recompute it and see an edit.
 */

import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { hashCanonical, type LedgerHash } from '../ledger-core/canonical'
import type { RealWorkConfig, RealWorkRepo } from './config'
import { sha256Of } from './files'
import type { Grader, GraderRun } from './grader'
import { ensureRunClone, gradedRun, removeDirectory } from './harness'

export const RECEIPT_RUNS = 3

export interface ReceiptHost {
  kind: string
  id: string
  runId: string
}

export interface ReceiptRun {
  exitCode: number
  failedTests: string[]
}

export interface Receipt {
  snapshotCommit: string
  appliedCommit: string | null
  /**
   * Present when `appliedCommit`'s own diff was applied onto this commit
   * instead of `appliedCommit` being checked out whole.
   */
  appliedOnto?: string
  graderSha256: LedgerHash
  /** The first failing run's verdict, or the first run's when every run passed. */
  exitCode: number
  passed: number
  failed: number
  failedTests: string[]
  passedTests: string[]
  clean: true
  host: ReceiptHost
  logSha256: LedgerHash
  ranAt: string
  runs: ReceiptRun[]
  receiptDigest: LedgerHash
}

export interface TakenReceipt {
  receipt: Receipt
  /** The environment failed to install on some run, so the receipt holds no verdict. */
  environmentError: boolean
  /** Tests or test files any run failed on a load or binding error rather than an assertion. */
  loadOrBindingErrors: string[]
}

/** Where receipts run: the configured host kind, and its id or this machine's hostname. */
export function receiptMachine(config: Pick<RealWorkConfig, 'host'>): Omit<ReceiptHost, 'runId'> {
  return { kind: config.host.kind, id: config.host.id ?? hostname() }
}

export function receiptDigestOf(
  receipt: Omit<Receipt, 'receiptDigest'> & { receiptDigest?: unknown },
): LedgerHash {
  const { receiptDigest: _digest, ...rest } = receipt
  return hashCanonical(rest)
}

export async function takeReceipt(
  cache: string,
  workdir: string,
  run: {
    repo: RealWorkRepo
    snapshot: string
    applied: string | null
    /** Grade `result`, the commit holding `applied`'s own diff applied onto `base`. */
    appliedOnto?: { base: string; result: string }
    grader: Grader
    machine: Omit<ReceiptHost, 'runId'>
  },
): Promise<TakenReceipt> {
  try {
    ensureRunClone(cache, workdir)
    const details: GraderRun[] = []
    const logs: string[] = []
    const graded = { ...run, applied: run.appliedOnto?.result ?? run.applied }
    for (let index = 0; index < RECEIPT_RUNS; index++) {
      const result = await gradedRun(workdir, graded)
      details.push(result)
      logs.push(`--- run ${index + 1} ---\n${result.log}`)
      if (result.environmentError) break
    }
    const verdict = details.find((result) => result.exitCode !== 0) ?? details[0]
    if (verdict === undefined) throw new Error('a receipt ran no grader')
    const unsigned = {
      snapshotCommit: run.snapshot,
      appliedCommit: run.applied,
      ...(run.appliedOnto === undefined ? {} : { appliedOnto: run.appliedOnto.base }),
      graderSha256: run.grader.sha256,
      exitCode: verdict.exitCode,
      passed: verdict.passed,
      failed: verdict.failed,
      failedTests: [...verdict.failedTests],
      passedTests: [...verdict.passedTests],
      clean: true as const,
      host: { ...run.machine, runId: randomUUID() },
      logSha256: sha256Of(logs.join('\n')),
      ranAt: new Date().toISOString(),
      runs: details.map((result) => ({
        exitCode: result.exitCode,
        failedTests: [...result.failedTests],
      })),
    }
    return {
      receipt: { ...unsigned, receiptDigest: receiptDigestOf(unsigned) },
      environmentError: details.some((result) => result.environmentError),
      loadOrBindingErrors: [...new Set(details.flatMap((result) => result.loadOrBindingErrors))],
    }
  } finally {
    removeDirectory(workdir)
  }
}

/** The runs agree on their exit code and on the set of failing tests. */
export function runsAgree(runs: readonly ReceiptRun[]): boolean {
  const verdicts = new Set(
    runs.map((run) => `${run.exitCode}:${[...run.failedTests].sort().join('|')}`),
  )
  return verdicts.size === 1
}

export function receiptVerdict(receipt: Receipt): { passes: boolean; fails: boolean } {
  return {
    passes: receipt.exitCode === 0 && receipt.failed === 0 && receipt.passed >= 1,
    fails: receipt.exitCode !== 0 && receipt.failed >= 1 && receipt.failedTests.length > 0,
  }
}
