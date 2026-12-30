import { roundDecimal as round } from '../math/round-decimal'
import { summarizeNumberSeries } from '../statistics'
import type { Analysis } from './analyze-context'
import type { SpendFacts, TotalUsd, WorkerTokens } from './analyze-spend'
import { settles } from './settled-account'
import { parseJsonl, workerSourceKey } from './source-facts'
import {
  type DecisionMetrics,
  type EconomicsMetrics,
  isUnavailable,
  type PerWorkerRow,
  type SpendMeasurements,
  type SupervisorRunSources,
  unavailable,
} from './types'

const NO_CACHE_COUNTERS = 'at least one input receipt lacks this cache counter'

const NO_CACHE_BREAKDOWN =
  'Runtime recorded cacheBreakdownKnown:false — the provider reported a total without splitting cache reads from writes'

function cacheTokens(
  journal: SpendFacts['workerSpend'],
  field: 'cacheRead' | 'cacheWrite',
  limit: string | null,
  sessions?: WorkerTokens['sq'],
) {
  if (limit !== null) return unavailable(limit)
  if (!journal.cacheBreakdownKnown) return unavailable(NO_CACHE_BREAKDOWN)
  const measured = field === 'cacheRead' ? journal.cacheReadKnown : journal.cacheWriteKnown
  const joined = sessions?.[field]
  if (
    (!measured && (journal.tokensIn > 0 || journal.tokensUnknownCount > 0)) ||
    (joined === undefined && (!measured || (sessions?.input ?? 0) > 0))
  ) {
    return unavailable(NO_CACHE_COUNTERS)
  }
  return journal[field] + (joined ?? 0)
}

/** One row per worker log, plus the capture gaps of the root and every worker. */
export function buildPerWorker(a: Analysis): PerWorkerRow[] {
  const { src, gaps, tree, rootId, spawnsForSource, spawnForSource, closeById } = a
  const { members } = a.spend
  const noteCaptureGaps = (
    owner: string,
    captures: SupervisorRunSources['rootWorkspaceCaptures'],
  ): void => {
    if (captures === null || captures?.length === 0) {
      gaps.push(`${owner} workspaceCapture: no retained output capture evidence`)
    } else if (captures !== undefined) {
      for (const [index, capture] of captures.entries()) {
        const source = `${owner} workspaceCapture[${index + 1}]`
        if (capture.projectionGap !== null) gaps.push(`${source}: ${capture.projectionGap}`)
        if (capture.coverageComplete === false) {
          gaps.push(
            `${source}: ${capture.incompleteReason ?? 'provider reported incomplete coverage'}`,
          )
        }
        if (capture.coverageComplete === null && capture.projectionGap === null) {
          gaps.push(`${source}: capture coverage was not recorded`)
        }
      }
    }
  }
  noteCaptureGaps(`root ${rootId ?? src.runRef}`, src.rootWorkspaceCaptures)
  const perWorker: PerWorkerRow[] = (src.workers ?? []).map((w) => {
    noteCaptureGaps(`worker ${w.workerId ?? w.label}`, w.workspaceCaptures)
    const f = tree.workerLogs.get(workerSourceKey(w))
    const matchingSpawns = spawnsForSource(w)
    const spawn = spawnForSource(w)
    const close = spawn === null ? null : (closeById.get(spawn.id) ?? null)
    const usage = spawn === null ? null : members.get(spawn.id)?.own
    const memberIds = new Set(matchingSpawns.map((candidate) => candidate.id))
    const ambiguous = matchingSpawns.some((candidate) => a.spend.ambiguous.has(candidate.id))
    const prices = Array.from(memberIds, (id) => members.get(id)?.own.usd ?? null)
    const passed = close?.valid ?? f?.passed ?? null
    const matchingRoles = new Set(matchingSpawns.map((candidate) => candidate.role))
    const matchingRuntimes = new Set(matchingSpawns.map((candidate) => candidate.runtime))
    const matchingProfiles = new Set(matchingSpawns.map((candidate) => candidate.profileDigest))
    const journalWallMs =
      spawn?.at !== null &&
      spawn?.at !== undefined &&
      close?.at !== null &&
      close?.at !== undefined &&
      close.at >= spawn.at
        ? close.at - spawn.at
        : null
    return {
      workerId: w.workerId ?? null,
      worker: w.label,
      role: matchingRoles.size === 1 ? (matchingSpawns[0]?.role ?? null) : null,
      runtime: matchingRuntimes.size === 1 ? (matchingSpawns[0]?.runtime ?? null) : null,
      profileDigest:
        matchingProfiles.size === 1 ? (matchingSpawns[0]?.profileDigest ?? null) : null,
      placement: spawn === null ? null : (tree.placements.get(spawn.id) ?? null),
      status: close?.status ?? null,
      failure: close?.reason ?? null,
      infra: close?.infra ?? null,
      wallMs: f?.started != null && f.finishedAt != null ? f.finishedAt - f.started : journalWallMs,
      tokensIn: ambiguous ? null : (w.tokensIn ?? usage?.tokens_in ?? null),
      tokensOut: ambiguous ? null : (w.tokensOut ?? usage?.tokens_out ?? null),
      usd:
        prices.length > 0 && prices.every((price): price is number => price !== null)
          ? prices.reduce((total, price) => total + price, 0)
          : null,
      patchBytes: w.patchBytes ?? f?.finishedPatchBytes ?? null,
      passed,
      score: close?.score ?? f?.score ?? null,
      workspaceCaptures: w.workspaceCaptures ?? null,
    }
  })
  return perWorker
}

/** The supervisor brain's tokens, cache and USD. */
function buildBrainSpend(a: Analysis, f: SpendFacts, t: TotalUsd): EconomicsMetrics['brain'] {
  const { src, gap, journalMissing, haveJournal } = a
  const { account, brain } = f
  const settledTokens = settles(account?.root, 'tokens')
  const settledUsd = settles(account?.root, 'usd')
  const noTokens = settledTokens
    ? null
    : (f.limit(src.limits.managerTokens, 'tokens') ??
      (haveJournal ? f.brainTokensUnreported : journalMissing))
  const noUsd = settledUsd
    ? null
    : (f.limit(t.usdLimit, 'usd') ?? (haveJournal ? f.brainUsdUnreported : journalMissing))
  const journal =
    src.limits.managerTokens ??
    (haveJournal
      ? `journal metered events (n=${brain.meteredCount})${
          brain.usdKnownCount > 0 && brain.usdUnknownCount > 0
            ? ` — ${brain.usdUnknownCount} unpriced`
            : ''
        }`
      : journalMissing)
  return {
    tokensIn: noTokens === null ? brain.tokensIn : gap('brain.tokensIn', noTokens),
    tokensOut: noTokens === null ? brain.tokensOut : unavailable(noTokens),
    usd: noUsd === null ? round(brain.usd, 6) : unavailable(noUsd),
    cacheRead: cacheTokens(brain, 'cacheRead', noTokens),
    cacheWrite: cacheTokens(brain, 'cacheWrite', noTokens),
    source: `${spendSource('root', settledTokens, settledUsd, journal)}${f.unmeteredRoot}`,
  }
}

/** Name the record behind each channel of one role's spend. */
function spendSource(role: 'root' | 'children', tokens: boolean, usd: boolean, journal: string) {
  if (!tokens && !usd) return journal
  const settled = `result.json spentSplit.${role}`
  return tokens && usd ? settled : `${settled} (${tokens ? 'tokens' : 'usd'} only); ${journal}`
}

/** The workers' tokens, cache and USD. */
function buildWorkerSpend(
  a: Analysis,
  f: SpendFacts,
  t: TotalUsd,
  w: WorkerTokens,
): EconomicsMetrics['workers'] {
  const { src, journalMissing, haveJournal } = a
  const { account, workers, rootChildSpends, workerUsdUnknownNodes } = f
  const { sq, workerTokenLimit, workerIn, workerOut } = w
  const settledUsd = settles(account?.children, 'usd')
  const noUsd = settledUsd
    ? null
    : (f.limit(t.usdLimit, 'usd') ?? (haveJournal ? f.workerUsdUnreported : journalMissing))
  const source = a.spend.childMeters.length ? 'journal spend with meters' : 'journal settled spend'
  const journal = `${
    workerTokenLimit !== null
      ? workerTokenLimit
      : sq !== null
        ? `${source} + ${sq.store} sessions (n=${sq.sessions})`
        : `${source} only — ${src.harnessMissingReason ?? 'harness session store unavailable'}`
  }${
    workerUsdUnknownNodes.length > 0 && workerUsdUnknownNodes.length < rootChildSpends.length
      ? ` — ${workerUsdUnknownNodes.length} unpriced`
      : ''
  }`
  return {
    tokensIn: workerIn,
    tokensOut: workerOut,
    cacheRead: cacheTokens(workers, 'cacheRead', workerTokenLimit, sq),
    cacheWrite: cacheTokens(workers, 'cacheWrite', workerTokenLimit, sq),
    usd: noUsd === null ? round(workers.usd, 6) : unavailable(noUsd),
    source: spendSource('children', w.settled, settledUsd, journal),
  }
}

export function buildEconomics(
  a: Analysis,
  f: SpendFacts,
  t: TotalUsd,
  w: WorkerTokens,
  e: EconomicsParts,
): EconomicsMetrics {
  const { src, gap, journalMissing, tree, workersGapReason } = a
  const { totalUsd, totalUsdSource } = t
  const { decision, spend, perWorker } = e
  const wallDistribution = summarizeNumberSeries(
    perWorker.map((w) => w.wallMs).filter((w): w is number => w !== null),
  )

  const brainCalls = parseJsonl(src.brainLog)
  return {
    resourceRecords:
      src.journal === null && !tree.resourceRecords?.length
        ? unavailable(journalMissing)
        : (tree.resourceRecords ?? []),
    brain: buildBrainSpend(a, f, t),
    brainTruncations:
      src.brainLog === null
        ? gap(
            'brain.brainTruncations',
            src.brainLogMissingReason ??
              (src.supRunDir === null
                ? 'no Runtime supervisor run directory'
                : 'brain.jsonl absent — this source has no brain-call tap, so truncation cannot be ruled out'),
          )
        : brainCalls.filter((c) => c.finish_reason === 'length').length,
    workers: buildWorkerSpend(a, f, t, w),
    spend,
    totalUsd,
    totalUsdSource,
    costPerAcceptedPatchUsd: isUnavailable(totalUsd)
      ? unavailable(totalUsd.unavailable)
      : isUnavailable(decision.accepted)
        ? unavailable(decision.accepted.unavailable)
        : decision.accepted === 0
          ? unavailable('no accepted worker patch (cost has no denominator)')
          : round(totalUsd / decision.accepted, 6),
    workerWallMsDistribution:
      wallDistribution === null
        ? unavailable(
            src.workers === null ? workersGapReason : 'no worker start/finish pairs captured',
          )
        : wallDistribution,
    perWorker: src.workers === null ? unavailable(workersGapReason) : perWorker,
  }
}

export interface EconomicsParts {
  decision: DecisionMetrics
  spend: SpendMeasurements
  perWorker: PerWorkerRow[]
}
