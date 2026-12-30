import { readSettledAccount, type SpendTotals, settledOver, settles } from './settled-account'
import {
  type CloseRow,
  foldSpend,
  type MeteredRow,
  parseJsonRecord,
  type SpawnRow,
  type SupervisorTreeFacts,
} from './source-facts'
import type { SupervisorRunSources, WorkerLogSource } from './types'

function measuredUsage(
  sum: ReturnType<typeof foldSpend>,
  priced: boolean,
  counted = true,
  worker?: WorkerLogSource,
) {
  return {
    tokens_in: worker?.tokensIn ?? (counted && sum.inputKnown ? sum.tokensIn : null),
    tokens_out: worker?.tokensOut ?? (counted && sum.outputKnown ? sum.tokensOut : null),
    cache_read: worker?.cacheRead ?? (counted && sum.cacheReadKnown ? sum.cacheRead : null),
    cache_write: worker?.cacheWrite ?? (counted && sum.cacheWriteKnown ? sum.cacheWrite : null),
    usd: priced && sum.usdKnownCount > 0 && sum.usdUnknownCount === 0 ? sum.usd : null,
  }
}

/** Runtime's settled figures for one node, with the journal's on any channel it left open. */
function settledUsage(node: SpendTotals, journal: ReturnType<typeof measuredUsage> | null) {
  const settled = measuredUsage(node, true)
  const tokens = settles(node, 'tokens')
  return {
    tokens_in: tokens ? settled.tokens_in : (journal?.tokens_in ?? null),
    tokens_out: tokens ? settled.tokens_out : (journal?.tokens_out ?? null),
    cache_read: (tokens ? settled.cache_read : null) ?? journal?.cache_read ?? null,
    cache_write: (tokens ? settled.cache_write : null) ?? journal?.cache_write ?? null,
    usd: settled.usd ?? journal?.usd ?? null,
  }
}

export interface MemberSpend {
  own: ReturnType<typeof measuredUsage>
  subtree: ReturnType<typeof measuredUsage> | null
  driver: boolean
  close?: CloseRow
  source?: WorkerLogSource
}

/**
 * What each invocation used itself and, separately, what its whole subtree used: Runtime's settled
 * figures where it completed them, and the journal's receipts for the rest.
 */
export function memberSpend(tree: SupervisorTreeFacts, sources: SupervisorRunSources) {
  const limits = sources.limits.perInvocation ?? sources.limits
  const priced = limits.spendUsd === null
  const account = readSettledAccount(parseJsonRecord(sources.result), tree)
  const root = measuredUsage(
    settledOver(account?.root, tree.brain),
    priced,
    limits.managerTokens === null,
  )
  const metersById = new Map<string, MeteredRow[]>()
  const ambiguous = new Set<string>()
  for (const row of tree.meteredRows) {
    if (row.repeated) ambiguous.add(row.id)
    const rows = metersById.get(row.id)
    if (rows) rows.push(row)
    else metersById.set(row.id, [row])
  }
  const parents = new Set(tree.workerSpawns.map((s) => s.parent))
  const closes = new Map<string, CloseRow>()
  for (const close of tree.workerCloses) {
    if (closes.has(close.id)) ambiguous.add(close.id)
    closes.set(close.id, close)
  }
  const logsById = new Map((sources.workers ?? []).map((w) => [w.workerId, w]))
  const logsByLabel = new Map(
    (sources.workers ?? []).filter((w) => w.workerId === undefined).map((w) => [w.label, w]),
  )
  const seenLabels = new Set<string>()
  const repeatedLabels = new Set<string>()
  const spawns = new Map<string, SpawnRow>()
  for (const spawn of tree.workerSpawns) {
    const { id, label } = spawn
    if (spawns.has(id)) ambiguous.add(id)
    else spawns.set(id, spawn)
    if (seenLabels.has(label)) repeatedLabels.add(label)
    seenLabels.add(label)
  }
  const members = new Map<string, MemberSpend>()
  const rootChildCloses: CloseRow[] = []
  const childMeters: MeteredRow[] = []
  const missingChildMeters = new Set<string>()
  for (const spawn of spawns.values()) {
    const close = closes.get(spawn.id)
    const source = logsById.get(spawn.id) ?? logsByLabel.get(spawn.label)
    // A label-only log for repeated spawns cannot attribute its tokens to one invocation.
    const worker =
      source?.workerId === undefined && repeatedLabels.has(spawn.label) ? undefined : source
    const meters = metersById.get(spawn.id) ?? []
    const driver =
      spawn.ownedTreeRoot !== undefined ||
      parents.has(spawn.id) ||
      spawn.role === 'supervisor' ||
      meters.length > 0
    if (ambiguous.has(spawn.id)) {
      const own = measuredUsage(foldSpend([]), false)
      members.set(spawn.id, { own, subtree: null, driver, source })
      continue
    }
    if (close && spawn.parent === tree.rootId) rootChildCloses.push(close)
    const settled = close?.hasSpend ? [close] : []
    if (!driver) {
      const own = measuredUsage(foldSpend(settled), priced, true, worker)
      members.set(spawn.id, { own, subtree: own, driver, close, source })
      continue
    }

    // A nested driver meters each turn in its own tree. Its parent re-homes
    // inference under the same id and settles the work delegated below it.
    const parentTree = tree.spawnTrees.get(spawn.id)
    const ownedTree = spawn.ownedTreeRoot ?? spawn.id
    const scoped =
      parentTree != null && parentTree !== ownedTree && meters.every((row) => row.tree !== null)
    const own = scoped ? meters.filter((r) => r.tree === ownedTree) : []
    const rehomed = scoped ? meters.filter((r) => r.tree === parentTree) : []
    // The top-level account includes only transfers into its tree. Summing
    // each driver's own meter as well would count nested calls twice.
    if (spawn.parent === tree.rootId) {
      childMeters.push(...rehomed)
      if (!rehomed.length && (spawn.ownedTreeRoot !== undefined || meters.length > 0)) {
        missingChildMeters.add(spawn.id)
      }
    }
    members.set(spawn.id, {
      own: measuredUsage(foldSpend(own), priced, true, worker),
      subtree:
        settled.length > 0 && rehomed.length > 0
          ? measuredUsage(foldSpend([...settled, ...rehomed]), priced)
          : null,
      close,
      source,
      driver,
    })
  }
  const repeated = new Set(ambiguous)
  for (const [id, member] of members) {
    const node = account?.nodes.get(id)
    if (node === undefined) continue
    member.own = settledUsage(node.own, member.own)
    member.subtree = settledUsage(node.subtree, member.subtree)
    // Repeated journal rows leave this member's cost open only while Runtime has not settled it.
    // The journal's own account still lacks them, which `repeated` keeps.
    if (settles(node.own, 'tokens') && settles(node.own, 'usd')) ambiguous.delete(id)
  }
  return {
    root,
    account,
    members,
    spawns,
    rootChildCloses,
    childMeters,
    missingChildMeters,
    repeated,
    ambiguous,
  }
}
