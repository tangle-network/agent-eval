/**
 * Lane blocks: every cell of one task unit runs on one lane.
 *
 * A unit's cells are the block a paired comparison is made in: the control and
 * every other arm on the same tasks. Lanes differ in what serves them, so a
 * block spread over two lanes would mix a lane's effect into the difference
 * between arms. Placement here is a function of the unit alone, never of the
 * node, so a block cannot split.
 */
import { compareCodeUnits } from '../ledger-core/canonical'
import type { SearchLane } from './search-kernel-contract'
import { SEARCH_ORDER_SALT, searchSeededOrder } from './search-kernel-order'
import type { SearchTask } from './search-ledger-types'
import type { SearchStateView } from './search-state'

export interface SearchLaneBlocks {
  /** The lane every cell of the task's unit runs on. */
  place(taskId: string): string
}

/**
 * Assign each unit one lane. Units in a seeded order take the lanes' slots in
 * turn, a lane of capacity c offering c slots, so each lane's share of the
 * units follows its capacity. A unit that already has cells in the ledger
 * keeps their lane, so a restart with other lanes still never splits a block.
 */
export function searchLaneBlocks(input: {
  lanes: readonly SearchLane[]
  tasks: readonly SearchTask[]
  seed: number
  /** The ledger so far: its cells fix the lane of every unit they name. */
  state?: SearchStateView
}): SearchLaneBlocks {
  const slots = [...input.lanes]
    .sort((left, right) => compareCodeUnits(left.name, right.name))
    .flatMap((lane) => Array.from({ length: lane.capacity }, () => lane.name))
  if (slots.length === 0) throw new TypeError('searchLaneBlocks: no lane offers a slot')
  const unitOf = new Map(input.tasks.map((task) => [task.taskId, task.unitId]))
  const laneOf = new Map<string, string>()
  const units = searchSeededOrder(
    [...new Set(unitOf.values())],
    input.seed,
    SEARCH_ORDER_SALT.laneBlock,
  )
  for (const [index, unitId] of units.entries()) {
    laneOf.set(unitId, slots[index % slots.length]!)
  }
  if (input.state) {
    for (const { unitId, lanes } of searchLaneBlockReport(input.state).blocks) {
      if (lanes.length === 1) laneOf.set(unitId, lanes[0]!)
    }
  }
  return {
    place(taskId) {
      const unitId = unitOf.get(taskId)
      const lane = unitId === undefined ? undefined : laneOf.get(unitId)
      if (lane === undefined) {
        throw new Error(`searchLaneBlocks: task ${taskId} is not a task of this search`)
      }
      return lane
    },
  }
}

export interface SearchLaneBlockReport {
  /** Each unit with a placed cell and the lanes its cells were placed on, in unitId order. */
  blocks: Array<{ unitId: string; lanes: string[]; cells: number }>
  /** Units whose cells were placed on more than one lane; empty when every block held. */
  split: string[]
}

/** Read from a ledger whether every unit's cells stayed on one lane. */
export function searchLaneBlockReport(state: SearchStateView): SearchLaneBlockReport {
  const byUnit = new Map<string, { lanes: Set<string>; cells: number }>()
  for (const cell of state.cells()) {
    if (cell.lane === null) continue
    const block = byUnit.get(cell.unitId) ?? { lanes: new Set<string>(), cells: 0 }
    block.lanes.add(cell.lane)
    block.cells += 1
    byUnit.set(cell.unitId, block)
  }
  const blocks = [...byUnit.entries()]
    .sort(([left], [right]) => compareCodeUnits(left, right))
    .map(([unitId, block]) => ({
      unitId,
      lanes: [...block.lanes].sort(compareCodeUnits),
      cells: block.cells,
    }))
  return {
    blocks,
    split: blocks.filter((block) => block.lanes.length > 1).map((block) => block.unitId),
  }
}
