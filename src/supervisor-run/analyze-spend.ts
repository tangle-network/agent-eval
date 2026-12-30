import { roundDecimal as round } from '../math/round-decimal'
import type { Analysis } from './analyze-context'
import { nameNodes, type SpendChannel, settledOver, settles } from './settled-account'
import { asRecord, foldSpend } from './source-facts'
import { type Measured, type SpendMeasurements, unavailable } from './types'

/** Spend records of the root and its children, split into reporting and unreporting. */
export function collectSpendFacts(a: Analysis) {
  const { tree, rootId } = a
  const { account, rootChildCloses, childMeters, missingChildMeters, ambiguous } = a.spend
  // Runtime marks a spend record `usdKnown: false` / `tokensKnown: false` when the work
  // HAPPENED but no provider receipt covered its price or its tokens. Folding such a record
  // in prices unreported work at zero; dropping the whole channel discards every record that
  // DID report. So each channel sums only the reporting records and names the rest.
  const childMeterGap =
    ambiguous.size > 0
      ? `${ambiguous.size} invocation(s) have repeated journal records`
      : missingChildMeters.size > 0
        ? `${missingChildMeters.size} child driver(s) lack a meter in the parent tree`
        : null
  const rootChildSpends = [...rootChildCloses.filter((close) => close.hasSpend), ...childMeters]
  const workerSpend = foldSpend(rootChildSpends)
  const workerUsdUnknownNodes = rootChildSpends
    .filter((close) => !close.spend.usdKnown)
    .map((close) => close.id)
  const workerTokensUnknownNodes = rootChildSpends
    .filter((close) => !close.spend.tokensKnown)
    .map((close) => close.id)
  const brainUsdUnknownNodes =
    tree.brain.usdUnknownCount > 0 && rootId !== null ? ([rootId] as const) : []
  const brainTokensUnknownNodes =
    tree.brain.tokensUnknownCount > 0 && rootId !== null ? ([rootId] as const) : []
  const usdKnownRecords = tree.brain.usdKnownCount + workerSpend.usdKnownCount
  const usdUnknownRecords = tree.brain.usdUnknownCount + workerSpend.usdUnknownCount
  const usdUnknownNodes = [...new Set([...brainUsdUnknownNodes, ...workerUsdUnknownNodes])]
  const unpriced = (unknown: number, total: number, nodes: readonly string[]): string =>
    `Runtime recorded usdKnown:false on ${unknown} of ${total} spend record(s)${nameNodes(nodes)}`
  // A token total is a bare `Measured<number>` with no record denominator beside it, so a
  // partial sum there would be an unlabelled floor — the exact collapse this module refuses.
  // Spend has `SpendMeasurement.records`/`unknownRecords` to carry the split, so it stays
  // partial; tokens go absent with the unreporting nodes named.
  const unreportedTokens = (unknown: number, total: number, nodes: readonly string[]): string =>
    `Runtime recorded tokensKnown:false on ${unknown} of ${total} spend record(s)${nameNodes(nodes)}`
  const usdPartial = usdKnownRecords > 0 && usdUnknownRecords > 0
  const usdAllUnknown = usdKnownRecords === 0 && usdUnknownRecords > 0
  // A role whose records are ALL unreported has nothing measured to report, so it stays
  // unavailable. A role with some of each keeps its sum and labels it in `source`.
  const brainTokensUnreported =
    tree.brain.tokensUnknownCount === 0
      ? null
      : unreportedTokens(
          tree.brain.tokensUnknownCount,
          tree.brain.meteredCount,
          brainTokensUnknownNodes,
        )
  const brainUsdUnreported =
    tree.brain.usdKnownCount > 0 || tree.brain.usdUnknownCount === 0
      ? null
      : unpriced(tree.brain.usdUnknownCount, tree.brain.meteredCount, brainUsdUnknownNodes)
  const workerUsdUnreported =
    workerUsdUnknownNodes.length === 0 || workerUsdUnknownNodes.length < rootChildSpends.length
      ? null
      : unpriced(workerUsdUnknownNodes.length, rootChildSpends.length, workerUsdUnknownNodes)
  return {
    /** What the report states per role: Runtime's settled figure, else the journal's. */
    brain: settledOver(account?.root, tree.brain),
    workers: settledOver(account?.children, workerSpend),
    account,
    /** A settled run names the nodes that left a channel open, not the gap in its journal. */
    limit: (journal: string | null, channel: SpendChannel): string | null =>
      journal === null ? null : (account?.openReason(channel) ?? journal),
    // Runtime settles a root that metered no turn at a known zero. True of a controller that calls
    // no model; a caller's own driver that ran one unmetered looks the same, so say which it is.
    unmeteredRoot:
      account !== null && tree.brain.meteredCount === 0
        ? ' — the root metered no turn, so Runtime settled it at zero'
        : '',
    rootChildSpends,
    workerUsdUnknownNodes,
    workerTokensUnknownNodes,
    workerSpend,
    childMeterGap,
    journalWorkerUsd: workerSpend.usd,
    usdKnownRecords,
    usdUnknownRecords,
    usdUnknownNodes,
    brainUsdUnknownNodes,
    brainTokensUnknownNodes,
    unpriced,
    unreportedTokens,
    usdPartial,
    usdAllUnknown,
    brainTokensUnreported,
    brainUsdUnreported,
    workerUsdUnreported,
  }
}

/** Worker token totals: Runtime's settled count, else journal spend plus harness session counts. */
export function measureWorkerTokens(a: Analysis, f: SpendFacts) {
  const { src, gap, haveJournal } = a
  const { account, rootChildSpends, workerTokensUnknownNodes, unreportedTokens } = f
  const settled = settles(account?.children, 'tokens')
  const sq = settled ? null : src.harnessWorkerTokens
  const workerTokenLimit = settled
    ? null
    : f.limit(src.limits.workerTokens ?? f.childMeterGap, 'tokens')
  const absent = settled
    ? null
    : (workerTokenLimit ??
      (workerTokensUnknownNodes.length > 0
        ? unreportedTokens(
            workerTokensUnknownNodes.length,
            rootChildSpends.length,
            workerTokensUnknownNodes,
          )
        : sq === null && !haveJournal
          ? (src.harnessMissingReason ??
            'harness session store unavailable and journal settled spend is 0')
          : null))
  const workerIn: Measured<number> =
    absent === null ? f.workers.tokensIn + (sq?.input ?? 0) : gap('workers.tokensIn', absent)
  const workerOut: Measured<number> =
    absent === null ? f.workers.tokensOut + (sq?.output ?? 0) : unavailable(absent)
  return { settled, sq, workerTokenLimit, workerIn, workerOut }
}

/** Total USD and the close record it is read against. */
export function measureTotalUsd(a: Analysis, f: SpendFacts) {
  const { src, gap, journalMissing, haveJournal, tree, state, result } = a
  const { account, journalWorkerUsd, usdKnownRecords, usdUnknownRecords, usdUnknownNodes } = f
  // The close record: what Runtime wrote as settled when the run closed. It carries its own
  // completeness flag: `usdKnown: false` prices only part of the run, so it is a floor.
  const spentTotal = asRecord(result?.spentTotal)
  const closeUsd =
    typeof spentTotal.usd === 'number' && Number.isFinite(spentTotal.usd) ? spentTotal.usd : null
  const closeUsdUnreported = closeUsd !== null && spentTotal.usdKnown === false
  // A store that logs tokens but never a price yields usd 0 from every sum. That
  // 0 is the store's silence, not a free run, so the limit outranks the sum.
  const usdLimit = src.limits.spendUsd ?? f.childMeterGap
  const usdUnreportedReason = f.unpriced(
    usdUnknownRecords,
    usdKnownRecords + usdUnknownRecords,
    usdUnknownNodes,
  )
  // `totalUsd` is a bare scalar, so a floor there would be an unlabelled understatement: it is
  // stated only when complete. The partial sum with its denominators is `spend.journalDerived`.
  const settledUsd = account !== null && settles(account.total, 'usd') ? account.total.usd : null
  const totalUsdGap =
    settledUsd !== null
      ? null
      : account !== null
        ? account.openReason('usd')
        : (usdLimit ??
          (!haveJournal ? journalMissing : usdUnknownRecords > 0 ? usdUnreportedReason : null))
  const totalUsd: Measured<number> =
    totalUsdGap === null
      ? round(settledUsd ?? tree.brain.usd + journalWorkerUsd, 6)
      : gap('totalUsd', totalUsdGap)
  const totalUsdSource =
    totalUsdGap ??
    (settledUsd === null
      ? 'journal metered + settled usd'
      : `result.json spentTotal${f.unmeteredRoot}`)
  return {
    stateResult: asRecord(state?.result),
    usdLimit,
    totalUsd,
    totalUsdSource,
    closeUsd,
    closeUsdUnreported,
    // A store limit describes its journal. It leaves a close record that states its own
    // completeness standing.
    closeUsdLimit: spentTotal.usdKnown === undefined ? usdLimit : null,
    usdUnreportedReason,
  }
}

export function buildSpend(a: Analysis, f: SpendFacts, t: TotalUsd): SpendMeasurements {
  const { journalMissing, haveJournal, tree, rootId } = a
  const {
    journalWorkerUsd,
    usdKnownRecords,
    usdUnknownRecords,
    usdUnknownNodes,
    usdPartial,
    usdAllUnknown,
  } = f
  const { usdLimit, closeUsd, closeUsdLimit, closeUsdUnreported, usdUnreportedReason } = t
  const journalSpendRecords = usdKnownRecords
  // `journalDerived` keeps its partial sum: `records` and `unknownRecords` state exactly
  // how much of the run it covers. Only an all-unreported channel has nothing to report.
  const journalDerivedAvailable = usdLimit === null && haveJournal && !usdAllUnknown
  const closeRecordAvailable = closeUsdLimit === null && closeUsd !== null && !closeUsdUnreported
  const spend: SpendMeasurements = {
    journalDerived: {
      usd: journalDerivedAvailable
        ? round(tree.brain.usd + journalWorkerUsd, 6)
        : unavailable(usdLimit ?? (haveJournal ? usdUnreportedReason : journalMissing)),
      records: journalDerivedAvailable ? journalSpendRecords : 0,
      unknownRecords: usdLimit === null && haveJournal ? usdUnknownRecords : 0,
      partial: journalDerivedAvailable && usdPartial,
      unknownNodes: usdLimit === null && haveJournal ? usdUnknownNodes : [],
    },
    closeRecord: {
      usd: closeRecordAvailable
        ? round(closeUsd as number, 6)
        : unavailable(
            closeUsdLimit ??
              (closeUsdUnreported
                ? 'close record incomplete: result.json spentTotal.usdKnown is false'
                : 'no close record: result.json spentTotal.usd is absent'),
          ),
      records: closeRecordAvailable ? 1 : 0,
      unknownRecords: closeUsdUnreported ? 1 : 0,
      partial: false,
      unknownNodes: closeUsdUnreported && rootId !== null ? [rootId] : [],
    },
  }
  return spend
}

export type SpendFacts = ReturnType<typeof collectSpendFacts>
export type WorkerTokens = ReturnType<typeof measureWorkerTokens>
export type TotalUsd = ReturnType<typeof measureTotalUsd>
