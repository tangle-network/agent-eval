import type { SearchTokenAccounting, SearchTokenCounts } from './search-ledger-types'

/** A missing remainder leaves every reported counter as a floor. Unknown receipts can
 * contain placeholder zeroes, so an all-zero floor needs a separately reported measurement. */
export function searchTokenAccounting(
  { inputTokens, outputTokens, cachedTokens }: SearchTokenCounts,
  incompleteReason?: string,
  measuredZero = false,
): SearchTokenAccounting {
  const counts = { inputTokens, outputTokens, cachedTokens }
  if (incompleteReason === undefined) return { status: 'known', ...counts }
  if (measuredZero || inputTokens > 0 || outputTokens > 0 || cachedTokens > 0) {
    return { status: 'unknown', reason: incompleteReason, cause: 'partial', lowerBound: counts }
  }
  return { status: 'unknown', reason: incompleteReason }
}
