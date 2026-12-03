import { roundDecimal } from '../math/round-decimal'
import type { SearchCostAccounting, SearchSourceRef } from './search-ledger-types'

/** Combine cost records without turning a seat's list-price value into a charge. */
export class SearchCostTotals {
  private chargedUsd = 0
  private seatUsd = 0
  private unknown = false
  private unpricedSeat = false
  private readonly bases = new Map<string, SearchSourceRef>()
  private readonly sources = new Set<Extract<SearchCostAccounting, { status: 'known' }>['source']>()

  add(cost: SearchCostAccounting): void {
    if (cost.status === 'known') {
      this.chargedUsd += cost.usd
      this.sources.add(cost.source)
      if (cost.source === 'subscription' && !cost.listPrice) this.unpricedSeat = true
    } else {
      this.chargedUsd += cost.knownLowerBoundUsd
      this.unknown = true
    }
    if (cost.listPrice) {
      this.seatUsd += cost.listPrice.usd
      for (const basis of cost.listPrice.basis) {
        this.bases.set(JSON.stringify([basis.uri, basis.revision]), basis)
      }
    }
  }

  total(digits?: number): SearchCostAccounting {
    const usd = digits === undefined ? this.chargedUsd : roundDecimal(this.chargedUsd, digits)
    const seatUsd = digits === undefined ? this.seatUsd : roundDecimal(this.seatUsd, digits)
    const valuation = this.bases.size
      ? { listPrice: { usd: seatUsd, basis: [...this.bases.values()] } }
      : {}
    if (this.unknown || (this.unpricedSeat && (this.chargedUsd > 0 || this.bases.size > 0))) {
      return {
        status: 'unknown',
        knownLowerBoundUsd: usd,
        reason: 'A component has no complete dollar amount.',
        ...valuation,
      }
    }
    const source =
      this.sources.has('subscription') && this.chargedUsd === 0
        ? 'subscription'
        : this.sources.size === 1
          ? [...this.sources][0]!
          : 'combined'
    return { status: 'known', usd, source, ...valuation }
  }
}
