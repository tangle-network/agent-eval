/** Seeded orders of a search: one Fisher-Yates over the repository's seeded generator. */
import { compareCodeUnits } from '../ledger-core/canonical'
import { makeRng } from '../statistics/internal'

/** One salt per purpose, so draws for different purposes are independent at one seed. */
export const SEARCH_ORDER_SALT = {
  intake: 0x494e544b,
  taskDraw: 0x5441534b,
  laneBlock: 0x4c414e45,
} as const

/** The largest seed a seeded order reads whole: its generator takes 32 bits. */
export const SEARCH_ORDER_MAX_SEED = 0xffffffff

/**
 * Refuse a seed the generator would truncate. Two seeds that differ only above
 * bit 31 would draw the same order while the header records different seeds.
 */
export function assertSearchOrderSeed(seed: number, who: string): void {
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > SEARCH_ORDER_MAX_SEED) {
    throw new TypeError(
      `${who}: seed must be an integer from 0 to ${SEARCH_ORDER_MAX_SEED}, got ${String(seed)}`,
    )
  }
}

/**
 * `keys` in a seeded order: sorted by code unit, then shuffled with the
 * generator that `seed ^ salt` starts. The result depends on the set of keys
 * and the seed, never on the order the caller listed them in.
 */
export function searchSeededOrder(keys: readonly string[], seed: number, salt: number): string[] {
  assertSearchOrderSeed(seed, 'searchSeededOrder')
  const order = [...keys].sort(compareCodeUnits)
  const rng = makeRng((seed ^ salt) | 0)
  for (let index = order.length - 1; index > 0; index--) {
    const other = Math.floor(rng() * (index + 1))
    ;[order[index], order[other]] = [order[other]!, order[index]!]
  }
  return order
}
