/**
 * The task draw: which units of a pinned dataset a search trains on, selects
 * on and seals for its claim.
 *
 * The draw is a function of the dataset's task list, the search seed and the
 * three sizes, and it is written to the ledger header before any cell exists:
 * the header names the dataset revision (`identity.benchmark`) and the seed
 * (`policy.seed`), lists the drawn tasks in its splits, and binds this record
 * by digest. A reader holding the ledger and its blobs makes the draw again
 * (`verifySearchTaskDraw`) and compares.
 */
import { canonicalString, compareCodeUnits } from '../ledger-core/canonical'
import { SEARCH_ORDER_SALT, searchSeededOrder } from './search-kernel-order'
import type {
  SearchLedgerHash,
  SearchOpenedEvent,
  SearchSourceRef,
  SearchSplit,
  SearchTask,
} from './search-ledger-types'
import { searchTaskSetDigest } from './search-state-identity'

/** The role of the draw's record among the header's artifacts. */
export const SEARCH_TASK_DRAW_ROLE = 'task-draw'

const TASK_DRAW_RULE =
  'units are the distinct unitIds of the dataset tasks; in the seeded order of the units, the first units are the test split, the next the selection split, the next the train split, and the rest stay unused; every task of a unit goes with its unit'

export interface SearchTaskDrawOptions {
  /** The dataset at a pinned revision. */
  dataset: SearchSourceRef
  /** Every task the dataset offers this search. */
  tasks: readonly SearchTask[]
  seed: number
  /** Units of each split. Their sum may not exceed the dataset's units. */
  units: Readonly<Record<SearchSplit, number>>
}

/** The record the header binds: enough to make the draw again. */
export interface SearchTaskDraw {
  kind: 'search-task-draw'
  rule: string
  dataset: SearchSourceRef
  seed: number
  sizes: Record<SearchSplit, number>
  /** The dataset's tasks in taskId order. */
  tasks: SearchTask[]
  taskSetDigest: SearchLedgerHash
  /** Unit ids of each split in drawn order, and the units no split took. */
  units: Record<SearchSplit, string[]> & { unused: string[] }
}

export interface SearchTaskDrawResult {
  draw: SearchTaskDraw
  splits: Record<SearchSplit, SearchTask[]>
}

/** Draw the three splits from a dataset's tasks. */
export function drawSearchTasks(options: SearchTaskDrawOptions): SearchTaskDrawResult {
  const { seed } = options
  if (!Number.isSafeInteger(seed)) {
    throw new TypeError(`drawSearchTasks: seed must be a safe integer, got ${String(seed)}`)
  }
  const sizes = { train: 0, selection: 0, test: 0 }
  for (const split of ['train', 'selection', 'test'] as const) {
    const size = options.units[split]
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new TypeError(
        `drawSearchTasks: units.${split} must be a non-negative integer, got ${String(size)}`,
      )
    }
    sizes[split] = size
  }
  // Tasks are read in taskId order, so the draw does not depend on how the
  // caller listed them.
  const sorted = [...options.tasks].sort((left, right) =>
    compareCodeUnits(left.taskId, right.taskId),
  )
  const byUnit = new Map<string, SearchTask[]>()
  const taskIds = new Set<string>()
  for (const task of sorted) {
    if (taskIds.has(task.taskId)) {
      throw new TypeError(`drawSearchTasks: task ${task.taskId} is listed twice`)
    }
    taskIds.add(task.taskId)
    const unit = byUnit.get(task.unitId)
    if (unit) unit.push(task)
    else byUnit.set(task.unitId, [task])
  }
  const wanted = sizes.train + sizes.selection + sizes.test
  if (wanted > byUnit.size) {
    throw new Error(
      `drawSearchTasks: the splits ask for ${wanted} units, but the dataset holds ${byUnit.size}; a search larger than its task pool is refused`,
    )
  }
  const order = searchSeededOrder([...byUnit.keys()], seed, SEARCH_ORDER_SALT.taskDraw)
  const test = order.slice(0, sizes.test)
  const selection = order.slice(sizes.test, sizes.test + sizes.selection)
  const train = order.slice(sizes.test + sizes.selection, wanted)
  const tasksOf = (unitIds: readonly string[]): SearchTask[] =>
    unitIds.flatMap((unitId) => byUnit.get(unitId)!)
  return {
    draw: {
      kind: 'search-task-draw',
      rule: TASK_DRAW_RULE,
      dataset: options.dataset,
      seed,
      sizes,
      tasks: sorted,
      taskSetDigest: searchTaskSetDigest(sorted),
      units: { train, selection, test, unused: order.slice(wanted) },
    },
    splits: { train: tasksOf(train), selection: tasksOf(selection), test: tasksOf(test) },
  }
}

export type SearchTaskDrawVerification =
  | { status: 'verified' }
  | { status: 'mismatch'; reason: string }
  | { status: 'unknown'; reason: string }

/**
 * Make a header's task draw again from its record and compare: the record's
 * rule, the dataset and seed the header names, and every split's task list.
 * `unknown` when the record follows another rule, which this code cannot remake.
 */
export function verifySearchTaskDraw(
  header: SearchOpenedEvent,
  draw: SearchTaskDraw | undefined,
): SearchTaskDrawVerification {
  if (draw?.kind !== 'search-task-draw') {
    return { status: 'mismatch', reason: 'the header binds no task draw record' }
  }
  if (draw.rule !== TASK_DRAW_RULE) {
    return { status: 'unknown', reason: 'the record follows another draw rule' }
  }
  if (canonicalString(header.identity.benchmark) !== canonicalString(draw.dataset)) {
    return { status: 'mismatch', reason: 'the header names another dataset revision' }
  }
  if (header.policy.seed !== draw.seed) {
    return { status: 'mismatch', reason: 'the header names another seed' }
  }
  let again: SearchTaskDrawResult
  try {
    again = drawSearchTasks({
      dataset: draw.dataset,
      tasks: draw.tasks,
      seed: draw.seed,
      units: draw.sizes,
    })
  } catch (error) {
    return {
      status: 'mismatch',
      reason: `the record cannot be drawn again: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (canonicalString(again.draw) !== canonicalString(draw)) {
    return { status: 'mismatch', reason: 'the record is not what its tasks, seed and sizes draw' }
  }
  for (const split of ['train', 'selection', 'test'] as const) {
    if (header.splits[split].taskSetDigest !== searchTaskSetDigest(again.splits[split])) {
      return { status: 'mismatch', reason: `the header's ${split} split is not the drawn one` }
    }
  }
  return { status: 'verified' }
}
