/**
 * The write half of retained work: what `ctx.checkpoint` stores while an attempt runs, and what
 * that attempt had spent when it stored it. `checkpoints.ts` reads it back.
 */

import { join } from 'node:path'
import type { CostLedgerHandle, CostLedgerSummary } from '../cost-ledger'
import { ValidationError } from '../errors'
import { canonicalString, hashCanonical, jsonDocument } from '../ledger-core/canonical'
import { optimizationTokenUsageFromSummary } from './optimization-cost'
import type { CampaignStorage } from './storage'
import type {
  CampaignCellResult,
  CampaignCheckpoint,
  CheckpointNote,
  CheckpointSpend,
  DispatchContext,
  MeterReading,
} from './types'

/** Rows of one attempt's checkpoints, in the order they were acknowledged. */
export const CHECKPOINT_ROWS = 'checkpoints.jsonl'
/** Why spend is unknown when an attempt neither settled nor opened a paid call. */
export const NO_RECEIPT = 'no paid call had settled a receipt'
/**
 * Tag on every call an attempt pays through `ctx.cost`, whatever its channel. It tells the arm's
 * own spend, an internal critic's included, from the judges a campaign charges to the same attempt.
 */
export const PAID_BY_DISPATCH = { paidBy: 'dispatch' } as const
/** Part of the reason when a meter read more than the ledger was charged. */
export const OUTSIDE_LEDGER = 'its settled receipts total'
/** Label a reader gives the artifact the dispatch returned. */
export const RETURNED_LABEL = 'returned'

export function unknownSpend(unknown: string): CheckpointSpend {
  return { tokens: null, usd: null, source: null, unknown }
}

/** Dollars are often written in whole cents, so readings less than half a cent apart agree. */
const HALF_A_CENT = 0.005

/** Whether `amount` is above `other` by more than rounding. */
export function isAbove(axis: 'tokens' | 'usd', amount: number, other: number): boolean {
  return amount > other * (1 + 1e-9) + (axis === 'usd' ? HALF_A_CENT : 0)
}

/**
 * Why a meter and settled receipts cannot both be right: the executor used more than the ledger
 * was charged, so work went unrecorded or the meter counted something else. When only the dollars
 * are above, the two price the same work differently, and that voids the dollars alone.
 */
export function meterExcess(
  reading: MeterReading,
  charged: Pick<CheckpointSpend, 'tokens' | 'usd'>,
): { voids: 'all' | 'usd'; reason: string } | undefined {
  for (const axis of ['tokens', 'usd'] as const) {
    const read = reading[axis]
    const total = charged[axis]
    if (read === undefined || total === null || !isAbove(axis, read, total)) continue
    const tokensAgree = axis === 'usd' && reading.tokens !== undefined && charged.tokens !== null
    return {
      voids: tokensAgree ? 'usd' : 'all',
      reason: `the executor's meter '${reading.meter}' read ${read} ${axis}, above the ${total} ${OUTSIDE_LEDGER}`,
    }
  }
  return undefined
}

/**
 * Why a meter cannot stand for everything the attempt has spent so far. One session's reading and
 * a whole team's look alike, however few calls there were, so the executor has to say which it is.
 */
export function meterShortfall(
  { source, covers, resumed, ...read }: NonNullable<CheckpointNote['meter']>,
  settled: { tokens: number; usd: number } = { tokens: 0, usd: 0 },
): string | undefined {
  if (resumed) {
    return `the meter '${source}' goes on from an earlier attempt, so it reads more than this one`
  }
  if (covers !== 'attempt') {
    return `nothing says that the meter '${source}' read everything the attempt had spent (covers: 'attempt')`
  }
  for (const axis of ['tokens', 'usd'] as const) {
    const value = read[axis]
    if (value !== undefined && isAbove(axis, settled[axis], value)) {
      return `the meter '${source}' read ${value} ${axis}, below the ${settled[axis]} that receipts had already settled`
    }
  }
  return undefined
}

/** `spend` without what an excess voids. */
export function voidSpend(
  spend: CheckpointSpend,
  { voids, reason }: { voids: 'all' | 'usd'; reason: string },
): CheckpointSpend {
  if (voids === 'all') {
    const { atLeast } = spend
    return { ...unknownSpend(reason), ...(atLeast ? { atLeast } : {}) }
  }
  return { ...spend, usd: null, unknown: spend.tokens === null ? spend.unknown : reason }
}

/**
 * What the dispatch has paid for under `tags`, on every channel. Settled receipts answer when at
 * least one exists, none is pending, every one reports its usage and no meter read more than they
 * total; otherwise the executor's own meter does, if it says that it covers the whole attempt, and
 * without one the spend is unknown with the reason. No receipt at all is unknown, not zero.
 */
export function attemptSpend(
  ledger: CostLedgerHandle,
  tags: Record<string, string>,
  meter?: CheckpointNote['meter'],
): CheckpointSpend {
  const filter = { tags: { ...tags, ...PAID_BY_DISPATCH } }
  const summary = ledger.summary(filter)
  const receipts = ledger.list(filter)
  const usage =
    receipts.length > 0 && summary.pendingCalls === 0
      ? optimizationTokenUsageFromSummary(summary, receipts)
      : undefined
  const settled = settledTotal(summary)
  // A fresh session never saw what an earlier attempt paid, so only a resumed one is reduced by it.
  const others = meter?.resumed ? otherAttempts(ledger, tags, settled) : { tokens: 0, usd: 0 }
  const reading = meter && readingWithout(meter, others)
  if (usage) {
    const usd = summary.costProvenance.usd
    const spend: CheckpointSpend = {
      tokens: usage.totalTokens,
      usd,
      source: 'receipts',
      ...(usd === null ? { unknown: summary.incompleteReasons.join('; ') } : {}),
    }
    if (!reading) return spend
    const excess = meterExcess(reading, spend)
    if (!excess) return { ...spend, atLeast: reading }
    return voidSpend({ ...spend, atLeast: { ...reading, outside: excess.voids } }, excess)
  }
  const missing =
    summary.pendingCalls > 0
      ? `${summary.pendingCalls} paid call(s) had not settled`
      : receipts.length === 0
        ? NO_RECEIPT
        : summary.incompleteReasons.join('; ')
  if (!meter || !reading) return unknownSpend(missing)
  // An open call may turn out to hold what the meter read. Without one, nothing will.
  const outside = missing === NO_RECEIPT ? meterExcess(reading, settled)?.voids : undefined
  const atLeast: MeterReading = { ...reading, ...(outside ? { outside } : {}) }
  const shortfall = meterShortfall(meter, settled)
  if (shortfall) return { ...unknownSpend(shortfall), atLeast }
  const absent = (['tokens', 'usd'] as const).filter((axis) => meter[axis] === undefined)
  return {
    tokens: meter.tokens ?? null,
    usd: meter.usd ?? null,
    source: 'executor',
    meter: meter.source,
    covers: 'attempt',
    atLeast,
    ...(absent.length > 0
      ? { unknown: `${missing}, and the executor's meter reported no ${absent.join(' or ')}` }
      : {}),
  }
}

function settledTotal(summary: CostLedgerSummary): { tokens: number; usd: number } {
  const { inputTokens, cachedTokens, cacheWriteTokens = 0, outputTokens } = summary
  return {
    tokens: inputTokens + cachedTokens + cacheWriteTokens + outputTokens,
    usd: summary.totalCostUsd,
  }
}

/** What the receipts of the cell's other attempts total. */
function otherAttempts(
  ledger: CostLedgerHandle,
  { cellId }: Record<string, string>,
  own: { tokens: number; usd: number },
): { tokens: number; usd: number } {
  if (cellId === undefined) return { tokens: 0, usd: 0 }
  const all = settledTotal(ledger.summary({ tags: { cellId, ...PAID_BY_DISPATCH } }))
  return { tokens: all.tokens - own.tokens, usd: all.usd - own.usd }
}

function readingWithout(
  { source, covers, tokens, usd }: NonNullable<CheckpointNote['meter']>,
  others: { tokens: number; usd: number },
): MeterReading {
  return {
    meter: source,
    ...(tokens === undefined ? {} : { tokens: Math.max(0, tokens - others.tokens) }),
    ...(usd === undefined ? {} : { usd: Math.max(0, usd - others.usd) }),
    ...(covers === undefined ? {} : { covers }),
  }
}

/**
 * What an attempt spent and returned, fixed as it settles. A later change to the stored result
 * cannot pass for the returned work, and work JSON cannot carry says so instead of being judged
 * as whatever the file made of it.
 */
export function sealAttempt(
  ledger: CostLedgerHandle,
  tags: Record<string, string>,
  artifact: unknown,
): NonNullable<CampaignCellResult<unknown>['attemptEnd']> {
  const spend = attemptSpend(ledger, tags)
  if (artifact === undefined || artifact === null) return { spend }
  try {
    return { spend, returned: hashCanonical(jsonDocument(artifact)) }
  } catch (cause) {
    return { spend, unretained: (cause as Error).message }
  }
}

/** The checkpoints of one attempt. Every write is complete before `checkpoint` resolves. */
export function openCheckpoints(input: {
  storage: CampaignStorage
  attemptDir: string
  cellId: string
  ledger: CostLedgerHandle
  tags: Record<string, string>
  signal: AbortSignal
}): {
  startedMs: number
  taken: CampaignCheckpoint[]
  checkpoint: NonNullable<DispatchContext['checkpoint']>
  close(): void
} {
  const { storage, attemptDir, cellId } = input
  const startedMs = Date.now()
  const taken: CampaignCheckpoint[] = []
  let rowBytes = 0
  let closed = false
  return {
    startedMs,
    taken,
    close() {
      closed = true
    },
    async checkpoint(artifact, note = {}) {
      if (closed || input.signal.aborted) {
        throw new ValidationError(
          `checkpoint: the dispatch of cell '${cellId}' has ended, so its retained work is final`,
        )
      }
      assertNote(note)
      const elapsedMs = Date.now() - startedMs
      const document = checkpointDocument(artifact)
      const seq = taken.length + 1
      const path = `checkpoints/${seq}.json`
      const row: CampaignCheckpoint = {
        seq,
        sha256: hashCanonical(document),
        path,
        elapsedMs,
        spend: attemptSpend(input.ledger, input.tags, note.meter),
        submitted: note.submitted ?? true,
        ...(note.label === undefined ? {} : { label: note.label }),
        ...(note.member === undefined ? {} : { member: note.member }),
      }
      // The bytes land before the row that names them, and the row before the acknowledgement,
      // so a killed process leaves every acknowledged version readable and no row without bytes.
      storage.ensureDir(join(attemptDir, 'checkpoints'))
      storage.write(join(attemptDir, path), canonicalString(document), { durable: true })
      const next = storage.append(
        join(attemptDir, CHECKPOINT_ROWS),
        `${JSON.stringify(row)}\n`,
        rowBytes,
      )
      if (next === undefined) {
        throw new ValidationError(
          `checkpoint: ${CHECKPOINT_ROWS} of cell '${cellId}' changed under its attempt; nothing was acknowledged`,
        )
      }
      rowBytes = next
      taken.push(row)
      return { seq, sha256: row.sha256 }
    },
  }
}

function checkpointDocument(artifact: unknown): unknown {
  try {
    const document = jsonDocument(artifact)
    canonicalString(document)
    return document
  } catch (cause) {
    throw new ValidationError(
      `checkpoint: retained work must be JSON or text; write files through ctx.artifacts under a fresh name and checkpoint a reference to them (${(cause as Error).message})`,
      { cause },
    )
  }
}

function assertNote(note: CheckpointNote): void {
  if (note.label === RETURNED_LABEL) {
    throw new ValidationError(`checkpoint: the label '${RETURNED_LABEL}' names the returned work`)
  }
  const { meter } = note
  if (meter === undefined) return
  if (typeof meter.source !== 'string' || !meter.source.trim()) {
    throw new ValidationError('checkpoint: meter.source must name the executor that reported it')
  }
  for (const axis of ['tokens', 'usd'] as const) {
    const value = meter[axis]
    if (value !== undefined && !(Number.isFinite(value) && value >= 0)) {
      throw new ValidationError(`checkpoint: meter.${axis} must be a non-negative number`)
    }
  }
  if (meter.covers !== undefined && meter.covers !== 'attempt') {
    throw new ValidationError("checkpoint: meter.covers can only be 'attempt'")
  }
  if (meter.resumed !== undefined && typeof meter.resumed !== 'boolean') {
    throw new ValidationError('checkpoint: meter.resumed must be true or false')
  }
}
