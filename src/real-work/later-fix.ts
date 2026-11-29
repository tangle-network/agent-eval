/**
 * Later fixes. A merged change that a later merge fixed is graded by the fix's
 * tests: the shipped change must fail them and the fix must pass them, so an
 * oracle that replays the shipped change scores below 100% there.
 *
 * A fix merges on the default branch within seven days after the change and
 * before the build, touches a non-test file the change touched, and brings
 * tests the change does not hold back.
 */

import { join } from 'node:path'
import type { RealWorkRepo } from './config'
import { changedFiles, type MergedChange } from './git-history'
import { type Grader, graderAt, isTestFile } from './grader'
import {
  type Receipt,
  type ReceiptHost,
  receiptVerdict,
  runsAgree,
  takeReceipt,
} from './receipts'

export const LATER_FIX_DAYS = 7
const DAY_MS = 86_400_000

export interface LaterFix {
  fixCommit: string
  fixMergedAt: string
  touchedPaths: string[]
  hiddenGrader: {
    paths: string[]
    testIds: string[]
    sha256: string
    author: { kind: 'fix-change'; ref: string }
  }
  receipts: { merged: Receipt; fix: Receipt }
}

export interface LaterFixCandidate {
  merge: MergedChange
  testPaths: string[]
}

export function findLaterFixes(
  cache: string,
  task: { mergedCommit: string; snapshotCommit: string; mergedAt: string; heldBackPaths: string[] },
  merges: readonly MergedChange[],
  untilMs: number,
): LaterFixCandidate[] {
  const codePaths = new Set(
    changedFiles(cache, task.snapshotCommit, task.mergedCommit)
      .map((file) => file.path)
      .filter((path) => !isTestFile(path)),
  )
  const mergedAt = Date.parse(task.mergedAt)
  const fixes: LaterFixCandidate[] = []
  for (const merge of merges) {
    if (merge.mergedCommit === task.mergedCommit) continue
    const at = Date.parse(merge.mergedAt)
    const after = at - mergedAt
    if (!(after > 0 && after <= LATER_FIX_DAYS * DAY_MS) || at > untilMs) continue
    const paths = changedFiles(cache, merge.snapshotCommit, merge.mergedCommit).map(
      (file) => file.path,
    )
    const testPaths = paths.filter(isTestFile)
    if (testPaths.length === 0) continue
    if (!paths.some((path) => codePaths.has(path))) continue
    if (testPaths.some((path) => task.heldBackPaths.includes(path))) continue
    fixes.push({ merge, testPaths })
  }
  return fixes
}

/**
 * The later-fix record for one candidate fix, or null when its receipts do not
 * show the shipped change failing the fix's tests and the fix passing them.
 */
export async function buildLaterFix(
  cache: string,
  repo: RealWorkRepo,
  task: { id: string; mergedCommit: string; snapshotCommit: string },
  fix: LaterFixCandidate,
  run: { workRoot: string; machine: Omit<ReceiptHost, 'runId'> },
): Promise<{ laterFix: LaterFix; grader: Grader } | null> {
  const grader = graderAt(cache, repo, fix.merge.mergedCommit, fix.testPaths)
  const receiptFor = (applied: string, name: string) =>
    takeReceipt(cache, join(run.workRoot, `${task.id}-${name}`), {
      repo,
      snapshot: task.snapshotCommit,
      applied,
      grader,
      machine: run.machine,
    })
  const merged = await receiptFor(task.mergedCommit, 'later-fix-merged')
  if (merged.environmentError) return null
  const fixed = await receiptFor(fix.merge.mergedCommit, 'later-fix-fix')
  if (fixed.environmentError) return null
  const mergedFails = runsAgree(merged.receipt.runs) && receiptVerdict(merged.receipt).fails
  const fixPasses = runsAgree(fixed.receipt.runs) && receiptVerdict(fixed.receipt).passes
  if (!mergedFails || !fixPasses) return null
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
      touchedPaths: changedFiles(cache, fix.merge.snapshotCommit, fix.merge.mergedCommit).map(
        (file) => file.path,
      ),
      hiddenGrader: {
        paths: grader.paths,
        testIds,
        sha256: grader.sha256,
        author: { kind: 'fix-change', ref: fix.merge.authorEmail },
      },
      receipts: { merged: merged.receipt, fix: fixed.receipt },
    },
    grader,
  }
}
