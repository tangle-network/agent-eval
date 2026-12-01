/**
 * The seal: train, selection and test splits, and the digest that fixes the
 * test set.
 *
 * Each task's split is `deterministicSplit('real-work::<id>', seed, cuts)`
 * (search is train, dev is selection, holdout is test), so it depends on the
 * task's id alone and never moves when tasks are added or age out. Two rules
 * sit on top, both recorded in the seal:
 *
 * - a task the prior release held in test stays in test;
 * - a repository with at least `minPerRepo` tasks and none in test has its
 *   earliest task that is new in this release promoted to test. A task an
 *   earlier release placed in train or selection is never promoted.
 *
 * `assertSplitContinuity` refuses a seal that moves any of the prior release's
 * train or selection tasks into test.
 */

import { join } from 'node:path'
import { deterministicSplit } from '../benchmarks/types'
import { compareCodeUnits, type LedgerHash } from '../ledger-core/canonical'
import { isRecord } from '../llm-client/json'
import type { RealWorkConfig } from './config'
import { readJsonFile, sha256Of } from './files'

export type Split = 'train' | 'selection' | 'test'
export const SPLITS: readonly Split[] = ['train', 'selection', 'test']

/** Task ids by split, each list sorted. */
export type SplitSets = Record<Split, string[]>

export interface SealMethod {
  kind: 'deterministicSplit'
  seed: string
  cuts: [number, number]
}

/** The prior release's test digest and splits, read from its pages. */
export interface PriorSeal {
  testSetSha256: LedgerHash
  splits: SplitSets
}

export interface SealedSplits {
  splits: Map<string, Split>
  testIds: string[]
  testSetSha256: LedgerHash
  method: SealMethod
  prior: PriorSeal | null
  /** Tasks moved into test because their repository had none there, sorted. */
  promoted: string[]
}

const SPLIT_OF_TAG = { search: 'train', dev: 'selection', holdout: 'test' } as const

/** sha256 of the sorted test task ids joined by newlines. */
export function testSetSha256(testIds: readonly string[]): LedgerHash {
  return sha256Of([...testIds].sort(compareCodeUnits).join('\n'))
}

function setsOf(splits: ReadonlyMap<string, Split>): SplitSets {
  const sets: SplitSets = { train: [], selection: [], test: [] }
  for (const [id, split] of splits) sets[split].push(id)
  for (const split of SPLITS) sets[split].sort(compareCodeUnits)
  return sets
}

/** Refuses when a task `prev` held in train or selection is in test in `next`. */
export function assertSplitContinuity(prev: SplitSets, next: SplitSets): void {
  const test = new Set(next.test)
  const moved = [...prev.train, ...prev.selection].filter((id) => test.has(id))
  if (moved.length > 0) {
    throw new Error(
      `seal: ${moved.sort(compareCodeUnits).join(', ')} moved from train or selection into test; a task an optimizer could read never becomes held out`,
    )
  }
}

export function sealSplits(
  tasks: ReadonlyArray<{ id: string; repo: string; mergedAt: string }>,
  { seed, cuts, minPerRepo }: Pick<RealWorkConfig['seal'], 'seed' | 'cuts' | 'minPerRepo'>,
  prior: PriorSeal | null,
): SealedSplits {
  if (tasks.length === 0) throw new Error('seal: there are no tasks to split')
  const priorTest = new Set(prior?.splits.test ?? [])
  const known = new Set(prior === null ? [] : SPLITS.flatMap((split) => prior.splits[split]))
  const splits = new Map<string, Split>()
  for (const task of tasks) {
    splits.set(
      task.id,
      priorTest.has(task.id)
        ? 'test'
        : SPLIT_OF_TAG[deterministicSplit(`real-work::${task.id}`, seed, cuts)],
    )
  }

  const byRepo = new Map<string, Array<{ id: string; mergedAt: string }>>()
  for (const task of tasks) byRepo.set(task.repo, [...(byRepo.get(task.repo) ?? []), task])
  const promoted: string[] = []
  for (const repo of [...byRepo.keys()].sort(compareCodeUnits)) {
    const repoTasks = byRepo.get(repo) ?? []
    if (repoTasks.length < minPerRepo) continue
    if (repoTasks.some((task) => splits.get(task.id) === 'test')) continue
    const [first] = repoTasks
      .filter((task) => !known.has(task.id))
      .sort((a, b) => compareCodeUnits(`${a.mergedAt} ${a.id}`, `${b.mergedAt} ${b.id}`))
    if (first === undefined) continue
    splits.set(first.id, 'test')
    promoted.push(first.id)
  }

  const sets = setsOf(splits)
  if (prior !== null) assertSplitContinuity(prior.splits, sets)
  for (const split of SPLITS) {
    if (sets[split].length === 0) {
      throw new Error(
        `seal: the ${split} split of ${tasks.length} tasks is empty under seed ${seed} and cuts ${cuts.join(', ')}`,
      )
    }
  }
  return {
    splits,
    testIds: sets.test,
    testSetSha256: testSetSha256(sets.test),
    method: { kind: 'deterministicSplit', seed, cuts: [cuts[0], cuts[1]] },
    prior,
    promoted: promoted.sort(compareCodeUnits),
  }
}

/**
 * The prior release's seal, read from its delivered pages: the test digest
 * from `manifest.json` and each task's split from `tasks/<id>.json`. The
 * digest must recompute from the test tasks.
 */
export function readPriorRelease(dir: string): PriorSeal {
  const manifest = readJsonFile(join(dir, 'manifest.json'))
  if (
    !isRecord(manifest) ||
    !isRecord(manifest.seal) ||
    typeof manifest.seal.testSetSha256 !== 'string' ||
    !Array.isArray(manifest.tasks)
  ) {
    throw new Error(`${dir}/manifest.json is not a sealed real-work release`)
  }
  const splits = new Map<string, Split>()
  for (const id of manifest.tasks) {
    const page = readJsonFile(join(dir, 'tasks', `${String(id)}.json`))
    const split = isRecord(page) ? page.split : undefined
    if (split !== 'train' && split !== 'selection' && split !== 'test') {
      throw new Error(`${dir}/tasks/${String(id)}.json names no split`)
    }
    splits.set(String(id), split)
  }
  const sets = setsOf(splits)
  const recomputed = testSetSha256(sets.test)
  if (recomputed !== manifest.seal.testSetSha256) {
    throw new Error(
      `${dir}: the prior test set digest ${manifest.seal.testSetSha256} does not recompute from its test tasks (${recomputed})`,
    )
  }
  return { testSetSha256: recomputed, splits: sets }
}
