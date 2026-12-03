/** Seeded orders of a search: one Fisher-Yates over the repository's seeded generator. */
import { compareCodeUnits } from '../ledger-core/canonical'
import { makeRng } from '../statistics/internal'

/** One salt per purpose, so draws for different purposes are independent at one seed. */
export const SEARCH_ORDER_SALT = {
  intake: 0x494e544b,
  taskDraw: 0x5441534b,
  laneBlock: 0x4c414e45,
} as const

/**
 * `keys` in a seeded order: sorted by code unit, then shuffled with the
 * generator that `seed ^ salt` starts. The result depends on the set of keys
 * and the seed, never on the order the caller listed them in.
 */
export function searchSeededOrder(keys: readonly string[], seed: number, salt: number): string[] {
  const order = [...keys].sort(compareCodeUnits)
  const rng = makeRng((seed ^ salt) | 0)
  for (let index = order.length - 1; index > 0; index--) {
    const other = Math.floor(rng() * (index + 1))
    ;[order[index], order[other]] = [order[other]!, order[index]!]
  }
  return order
}
