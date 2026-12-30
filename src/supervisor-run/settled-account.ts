/**
 * Runtime's own account of a settled run, read from `result.json`.
 *
 * `supervise()` folds its whole spawn forest once at settlement and writes the answer:
 * `spentTotal`, its split between the root and everyone below it (`spentSplit`), each node's own
 * share (`tree.nodes[].ownSpent`) and the nodes whose usage never arrived (`spendGaps`). Those
 * are the numbers Runtime bills and stops a run on, so a settled run is reported from them and
 * the journal is folded only for what they leave open: a run still going, one that died before it
 * settled, a record written before the split existed, or a channel the record marks incomplete.
 *
 * The record is data. This package reads its fields and never imports the code that wrote them.
 */

import { foldSpend, readSpend, recordOrNull, type SupervisorTreeFacts } from './source-facts'

export type SpendTotals = SupervisorTreeFacts['brain']
export type SpendChannel = 'tokens' | 'usd'

/** Name the first few node ids and count the rest: a fleet run can have hundreds. */
export function nameNodes(nodes: readonly unknown[]): string {
  if (nodes.length === 0) return ''
  const rest = nodes.length - 5
  return ` (${nodes.slice(0, 5).join(', ')}${rest > 0 ? ` +${rest} more` : ''})`
}

export interface SettledAccount {
  readonly total: SpendTotals
  readonly root: SpendTotals
  readonly children: SpendTotals
  /** Each node below the root: its own inference, and that plus everything under it. */
  readonly nodes: ReadonlyMap<string, { readonly own: SpendTotals; readonly subtree: SpendTotals }>
  /** Why a channel is not complete, naming the nodes Runtime lists in `spendGaps`. */
  readonly openReason: (channel: SpendChannel) => string
}

/**
 * The settled account, or null when the record predates `spentSplit` or there is no record.
 *
 * Runtime settles a root that metered no turn at a known zero. A controller that calls no model
 * looks the same there as a caller's own driver that ran one unmetered, so that zero is left open,
 * and the run's total with it.
 */
export function readSettledAccount(
  result: Record<string, unknown> | null,
  tree: SupervisorTreeFacts,
): SettledAccount | null {
  const total = recordOrNull(result?.spentTotal)
  const split = recordOrNull(result?.spentSplit)
  const root = recordOrNull(split?.root)
  const children = recordOrNull(split?.children)
  if (total === null || root === null || children === null) return null

  const open = new Map<unknown, Set<unknown>>()
  for (const gap of Array.isArray(result?.spendGaps) ? result.spendGaps : []) {
    const { id, channels } = recordOrNull(gap) ?? {}
    if (!Array.isArray(channels)) continue
    const known = open.get(id) ?? new Set()
    for (const channel of channels) known.add(channel)
    open.set(id, known)
  }
  const { tokensIn, tokensOut, usd } = foldSpend([{ spend: readSpend(root) }])
  const silentRoot = tree.brain.meteredCount === 0 && tokensIn + tokensOut + usd === 0
  const totals = (spend: Record<string, unknown>, id?: unknown, silent = false): SpendTotals =>
    foldSpend([
      {
        spend: readSpend({
          ...spend,
          ...(silent || open.get(id)?.has('tokens') ? { tokensKnown: false } : {}),
          ...(silent || open.get(id)?.has('usd') ? { usdKnown: false } : {}),
        }),
      },
    ])

  const nodes = new Map<string, { own: SpendTotals; subtree: SpendTotals }>()
  const listed = recordOrNull(result?.tree)?.nodes
  for (const entry of Array.isArray(listed) ? listed : []) {
    const node = recordOrNull(entry)
    const own = recordOrNull(node?.ownSpent)
    const subtree = recordOrNull(node?.spent)
    if (typeof node?.id !== 'string' || own === null || subtree === null) continue
    nodes.set(node.id, { own: totals(own, node.id), subtree: totals(subtree, node.id) })
  }
  return {
    total: totals(total, undefined, silentRoot),
    root: totals(root, recordOrNull(result?.tree)?.root, silentRoot),
    children: totals(children),
    nodes,
    openReason: (channel) => {
      const ids = [...open].flatMap(([id, channels]) => (channels.has(channel) ? [id] : []))
      const silent = `the root metered no turn, so its own ${channel} use is unknown`
      if (silentRoot && ids.length === 0) return silent
      return `Runtime settled this run with ${channel} incomplete${nameNodes(ids)}${silentRoot ? `; ${silent}` : ''}`
    },
  }
}

/** Whether Runtime settled this figure with every receipt for the channel in hand. */
export function settles(totals: SpendTotals | undefined, channel: SpendChannel): boolean {
  if (totals === undefined) return false
  return channel === 'usd' ? totals.usdUnknownCount === 0 : totals.tokensUnknownCount === 0
}

/** The settled figure on each channel Runtime completed; the journal's on the others. */
export function settledOver(settled: SpendTotals | undefined, journal: SpendTotals): SpendTotals {
  // Runtime can settle a complete token count without its cache split. Receipts that count the same
  // use and carry the split say more.
  const sameUse =
    journal.tokensUnknownCount === 0 &&
    journal.cacheReadKnown &&
    journal.cacheWriteKnown &&
    journal.tokensIn === settled?.tokensIn &&
    journal.tokensOut === settled.tokensOut
  const tokens = settled !== undefined && settles(settled, 'tokens') && !sameUse ? settled : journal
  const usd = settled !== undefined && settles(settled, 'usd') ? settled : journal
  return {
    ...tokens,
    meteredCount: journal.meteredCount,
    usd: usd.usd,
    usdKnownCount: usd.usdKnownCount,
    usdUnknownCount: usd.usdUnknownCount,
  }
}
