/**
 * The seal: train, selection and test splits, assigned deterministically from
 * the tasks' merge times and ids, and the digest that fixes the test set.
 *
 * The test split holds at least `minTest` tasks and at most `maxTestShare` of
 * all tasks; every repository with at least `minPerRepo` tasks is represented
 * in it; and train and selection each hold at least one task. Tasks are taken
 * at a stride through the merge-time order, so the test set spans the window.
 */

import { compareCodeUnits, type LedgerHash } from '../ledger-core/canonical'
import type { RealWorkConfig } from './config'
import { sha256Of } from './files'

export type Split = 'train' | 'selection' | 'test'

export interface SealedSplits {
  splits: Map<string, Split>
  testIds: string[]
  testSetSha256: LedgerHash
}

/** sha256 of the sorted test task ids joined by newlines. */
export function testSetSha256(testIds: readonly string[]): LedgerHash {
  return sha256Of([...testIds].sort(compareCodeUnits).join('\n'))
}

export function sealSplits(
  tasks: ReadonlyArray<{ id: string; repo: string; mergedAt: string }>,
  { minTest, maxTestShare, minPerRepo }: RealWorkConfig['seal'],
): SealedSplits {
  if (tasks.length === 0) throw new Error('seal: there are no tasks to split')
  const maxTest = Math.floor(tasks.length * maxTestShare)
  if (minTest > maxTest) {
    throw new Error(
      `seal: ${tasks.length} tasks cannot hold a test split of at least ${minTest} within ${maxTestShare} of all tasks (at most ${maxTest})`,
    )
  }
  const ordered = [...tasks].sort((a, b) =>
    compareCodeUnits(`${a.mergedAt} ${a.id}`, `${b.mergedAt} ${b.id}`),
  )
  const perRepo = new Map<string, number>()
  for (const task of tasks) perRepo.set(task.repo, (perRepo.get(task.repo) ?? 0) + 1)
  const bigRepos = [...perRepo].filter(([, count]) => count >= minPerRepo).map(([repo]) => repo)
  const testCount = Math.min(
    maxTest,
    Math.max(minTest, bigRepos.length, Math.ceil((tasks.length * maxTestShare) / 3)),
  )

  const test = new Set<string>()
  for (const repo of bigRepos) {
    if (test.size >= testCount) break
    const first = ordered.find((task) => task.repo === repo)
    if (first) test.add(first.id)
  }
  const pool = ordered.filter((task) => !test.has(task.id))
  const stride = Math.max(1, Math.floor(pool.length / Math.max(1, testCount - test.size)))
  for (let index = 0; test.size < testCount && index < pool.length; index += stride) {
    const task = pool[index]
    if (task) test.add(task.id)
  }
  for (const task of ordered) {
    if (test.size >= testCount) break
    test.add(task.id)
  }

  const rest = ordered.filter((task) => !test.has(task.id))
  if (rest.length < 2) {
    throw new Error(
      `seal: ${rest.length} tasks remain outside the test split; train and selection must each hold one`,
    )
  }
  const selectionCount = Math.max(1, Math.min(rest.length - 1, Math.ceil(rest.length / 4)))
  const selection = new Set(rest.slice(0, selectionCount).map((task) => task.id))
  const splits = new Map<string, Split>()
  for (const task of ordered) {
    splits.set(task.id, test.has(task.id) ? 'test' : selection.has(task.id) ? 'selection' : 'train')
  }
  const testIds = [...test].sort(compareCodeUnits)
  return { splits, testIds, testSetSha256: testSetSha256(testIds) }
}
