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
import { assertSearchOrderSeed, SEARCH_ORDER_SALT, searchSeededOrder } from './search-kernel-order'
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
  'units are the distinct unitIds of the dataset tasks less the excluded units; in the seeded order of the units, the first units are the test split, the next the selection split, the next the train split, and the rest stay unused; every task of a unit goes with its unit'

const PINNED_DRAW_RULE =
  'the dataset owner registered the unit ids of each split; every registered unit must still be available, and every task of a unit stays in its split'

type PinnedUnits = Readonly<Record<SearchSplit, readonly string[]>>

export interface SearchTaskDrawOptions {
  /** The dataset at a pinned revision. */
  dataset: SearchSourceRef
  /** Every task the dataset offers this search. */
  tasks: readonly SearchTask[]
  seed: number
  /** Units of each split. Their sum may not exceed the dataset's units less
   * the excluded ones. */
  units: Readonly<Record<SearchSplit, number>>
  /** Exact split membership from the dataset owner. Refuse unavailable units instead of replacing them. */
  pinnedUnits?: PinnedUnits
  /** Unit ids no split may take: for example the units another search holds
   * as sealed evidence in the shared final-evidence ledger. Recorded with the
   * draw, so it can be made again from its record. Default: none. */
  exclude?: readonly string[]
}

/** The record the header binds: enough to make the draw again. */
export interface SearchTaskDraw {
  kind: 'search-task-draw'
  rule: string
  dataset: SearchSourceRef
  seed: number
  pinnedUnits?: PinnedUnits
  sizes: Record<SearchSplit, number>
  /** The dataset's tasks in taskId order. */
  tasks: SearchTask[]
  taskSetDigest: SearchLedgerHash
  /** Dataset units the draw was not allowed to take, in code-unit order. */
  excluded: string[]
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
  assertSearchOrderSeed(seed, 'drawSearchTasks')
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
  // Only units the dataset holds are excluded, so the record names exactly
  // the units the draw could not take.
  const excluded = [...new Set(options.exclude ?? [])]
    .filter((unitId) => byUnit.has(unitId))
    .sort(compareCodeUnits)
  const closed = new Set(excluded)
  const open = [...byUnit.keys()].filter((unitId) => !closed.has(unitId))
  const wanted = sizes.train + sizes.selection + sizes.test
  if (wanted > open.length) {
    throw new Error(
      `drawSearchTasks: the splits ask for ${wanted} units, but the dataset holds ${byUnit.size}, ${excluded.length} of them excluded; a search larger than its task pool is refused`,
    )
  }
  const order = searchSeededOrder(open, seed, SEARCH_ORDER_SALT.taskDraw)
  const pinned = options.pinnedUnits
  const assigned = new Set<string>()
  function unitsFor(split: SearchSplit, start: number): string[] {
    if (pinned === undefined) return order.slice(start, start + sizes[split])
    const ids = pinned[split]
    if (!Array.isArray(ids) || ids.length !== sizes[split]) {
      throw new Error(`drawSearchTasks: pinned ${split} must name exactly ${sizes[split]} units`)
    }
    for (const id of ids) {
      if (!byUnit.has(id) || closed.has(id) || assigned.has(id)) {
        throw new Error(`drawSearchTasks: a pinned ${split} unit is absent, excluded or repeated`)
      }
      assigned.add(id)
    }
    return [...ids].sort(compareCodeUnits)
  }
  const test = unitsFor('test', 0)
  const selection = unitsFor('selection', sizes.test)
  const train = unitsFor('train', sizes.test + sizes.selection)
    const unused =
      pinned === undefined ? order.slice(wanted) : order.filter((id) => !assigned.has(id))
  const tasksOf = (unitIds: readonly string[]): SearchTask[] =>
    unitIds.flatMap((unitId) => byUnit.get(unitId)!)
  return {
    draw: {
      kind: 'search-task-draw',
      rule: pinned === undefined ? TASK_DRAW_RULE : PINNED_DRAW_RULE,
      ...(pinned === undefined ? {} : { pinnedUnits: { train, selection, test } }),
      dataset: options.dataset,
      seed,
      sizes,
      tasks: sorted,
      taskSetDigest: searchTaskSetDigest(sorted),
      excluded,
      units: { train, selection, test, unused },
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
  if (draw.rule !== TASK_DRAW_RULE && draw.rule !== PINNED_DRAW_RULE) {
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
      exclude: draw.excluded,
      ...(draw.rule === PINNED_DRAW_RULE ? { pinnedUnits: draw.pinnedUnits } : {}),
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
