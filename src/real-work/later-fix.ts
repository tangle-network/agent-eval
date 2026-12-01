/**
 * Later fixes. A merged change that a later merge fixed is graded by the fix's
 * tests: the snapshot and the shipped change must fail them and the fix must
 * pass them, so an oracle that replays the shipped change scores below 100%
 * there.
 *
 * A fix merges on the default branch within seven days after the change and
 * before the build, touches a source file the change touched (see
 * `isSourcePath`), and brings tests the change does not hold back. Its tests
 * grade the change only when:
 *
 * - the snapshot fails them, over three agreeing runs;
 * - the shipped change fails them on assertions, never because a test file
 *   failed to load or a name is not defined;
 * - the shipped change with the fix's own diff applied passes them. A diff
 *   that does not apply leaves the task ordinary.
 */

import { join } from 'node:path'
import { compareCodeUnits } from '../ledger-core/canonical'
import type { RealWorkRepo } from './config'
import { applyChangeOnto, changedFiles, type MergedChange } from './git-history'
import { type Grader, graderAt, isSourcePath, isTestFile } from './grader'
import {
  type Receipt,
  type ReceiptHost,
  receiptVerdict,
  runsAgree,
  type TakenReceipt,
  takeReceipt,
} from './receipts'

export const LATER_FIX_DAYS = 7
const DAY_MS = 86_400_000

export interface LaterFix {
  fixCommit: string
  fixMergedAt: string
  touchedPaths: string[]
  /** The source paths both the change and the fix touch, sorted. Never empty. */
  sharedSourcePaths: string[]
  hiddenGrader: {
    paths: string[]
    testIds: string[]
    sha256: string
    author: { kind: 'fix-change'; ref: string }
  }
  /**
   * `merged`: the shipped change. `snapshot`: the snapshot alone. `fix`: the
   * shipped change with the fix's own diff applied, so `appliedCommit` is the
   * fix and `appliedOnto` the shipped change.
   */
  receipts: { merged: Receipt; snapshot: Receipt; fix: Receipt }
}

export interface LaterFixCandidate {
  merge: MergedChange
  testPaths: string[]
  touchedPaths: string[]
  sharedSourcePaths: string[]
}

export function findLaterFixes(
  cache: string,
  task: { mergedCommit: string; snapshotCommit: string; mergedAt: string; heldBackPaths: string[] },
  merges: readonly MergedChange[],
  options: { untilMs: number; generatedOnly: readonly string[] },
): LaterFixCandidate[] {
  const sourcePaths = new Set(
    changedFiles(cache, task.snapshotCommit, task.mergedCommit)
      .map((file) => file.path)
      .filter((path) => isSourcePath(path, options.generatedOnly)),
  )
  const mergedAt = Date.parse(task.mergedAt)
  const fixes: LaterFixCandidate[] = []
  for (const merge of merges) {
    if (merge.mergedCommit === task.mergedCommit) continue
    const at = Date.parse(merge.mergedAt)
    const after = at - mergedAt
    if (!(after > 0 && after <= LATER_FIX_DAYS * DAY_MS) || at > options.untilMs) continue
    const touchedPaths = changedFiles(cache, merge.snapshotCommit, merge.mergedCommit).map(
      (file) => file.path,
    )
    const testPaths = touchedPaths.filter(isTestFile)
    if (testPaths.length === 0) continue
    const sharedSourcePaths = touchedPaths
      .filter((path) => sourcePaths.has(path))
      .sort(compareCodeUnits)
    if (sharedSourcePaths.length === 0) continue
    if (testPaths.some((path) => task.heldBackPaths.includes(path))) continue
    fixes.push({ merge, testPaths, touchedPaths, sharedSourcePaths })
  }
  return fixes
}

/**
 * Why the shipped change's failure is not an assertion failure, or null when
 * it is one: a test the fix's run executed never ran on the shipped change (its
 * file failed to load), or a failure reads as a load or binding error.
 */
export function loadOrBindingFailure(merged: TakenReceipt, fixed: TakenReceipt): string | null {
  const executed = new Set([...merged.receipt.passedTests, ...merged.receipt.failedTests])
  const missing = [...fixed.receipt.passedTests, ...fixed.receipt.failedTests].filter(
    (name) => !executed.has(name),
  )
  if (missing.length > 0) return `the shipped change never ran ${missing.join(', ')}`
  if (merged.loadOrBindingErrors.length > 0) {
    return `the shipped change fails to load or bind ${merged.loadOrBindingErrors.join(', ')}`
  }
  return null
}

/**
 * The later-fix record for one candidate fix, or null when its receipts do not
 * show the snapshot and the shipped change failing the fix's tests on
 * assertions and the fix's diff on the shipped change passing them.
 */
export async function buildLaterFix(
  cache: string,
  repo: RealWorkRepo,
  task: { id: string; mergedCommit: string; snapshotCommit: string },
  fix: LaterFixCandidate,
  run: { workRoot: string; machine: Omit<ReceiptHost, 'runId'> },
): Promise<{ laterFix: LaterFix; grader: Grader } | null> {
  const fixOnMerged = applyChangeOnto(
    cache,
    { from: fix.merge.snapshotCommit, to: fix.merge.mergedCommit },
    task.mergedCommit,
  )
  if (fixOnMerged === null) return null
  const grader = graderAt(cache, repo, fix.merge.mergedCommit, fix.testPaths)
  const receiptFor = (
    name: string,
    applied: string | null,
    appliedOnto?: { base: string; result: string },
  ) =>
    takeReceipt(cache, join(run.workRoot, `${task.id}-${name}`), {
      repo,
      snapshot: task.snapshotCommit,
      applied,
      ...(appliedOnto === undefined ? {} : { appliedOnto }),
      grader,
      machine: run.machine,
    })
  const merged = await receiptFor('later-fix-merged', task.mergedCommit)
  if (merged.environmentError) return null
  if (!(runsAgree(merged.receipt.runs) && receiptVerdict(merged.receipt).fails)) return null
  const snapshot = await receiptFor('later-fix-snapshot', null)
  if (snapshot.environmentError) return null
  if (!(runsAgree(snapshot.receipt.runs) && receiptVerdict(snapshot.receipt).fails)) return null
  const fixed = await receiptFor('later-fix-fix', fix.merge.mergedCommit, {
    base: task.mergedCommit,
    result: fixOnMerged,
  })
  if (fixed.environmentError) return null
  if (!(runsAgree(fixed.receipt.runs) && receiptVerdict(fixed.receipt).passes)) return null
  if (loadOrBindingFailure(merged, fixed) !== null) return null
  const testIds = [
    ...new Set([
      ...fixed.receipt.failedTests,
      ...fixed.receipt.passedTests,
      ...merged.receipt.failedTests,
    ]),
  ]
  return {
    laterFix: {
      fixCommit: fix.merge.mergedCommit,
      fixMergedAt: fix.merge.mergedAt,
      touchedPaths: fix.touchedPaths,
      sharedSourcePaths: fix.sharedSourcePaths,
      hiddenGrader: {
        paths: grader.paths,
        testIds,
        sha256: grader.sha256,
        author: { kind: 'fix-change', ref: fix.merge.authorEmail },
      },
      receipts: { merged: merged.receipt, snapshot: snapshot.receipt, fix: fixed.receipt },
    },
    grader,
  }
}
