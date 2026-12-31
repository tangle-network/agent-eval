/**
 * The write half of retained work: what `ctx.checkpoint` stores while an attempt runs, and what
 * that attempt had spent when it stored it. `checkpoints.ts` reads it back.
 */

import { join } from 'node:path'
import type { CostLedgerHandle } from '../cost-ledger'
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

/**
 * Why a meter and settled receipts cannot both be right: the executor used more than the ledger
 * was charged, so work went unrecorded or the meter counted something else.
 */
export function meterExcess(
  meter: { source: string; tokens?: number | null; usd?: number | null },
  charged: Pick<CheckpointSpend, 'tokens' | 'usd'>,
): string | undefined {
  for (const axis of ['tokens', 'usd'] as const) {
    const read = meter[axis] ?? null
    const total = charged[axis]
    // Dollar sums differ in their last bits by the order they were added in.
    if (read !== null && total !== null && read > total * (1 + 1e-9)) {
      return `the executor's meter '${meter.source}' read ${read} ${axis}, above the ${total} ${OUTSIDE_LEDGER}`
    }
  }
  return undefined
}

/**
 * Why a meter cannot stand for everything the attempt has spent so far. One session's reading and
 * a whole team's look alike, however few calls there were, so the executor has to say which it is.
 */
export function meterShortfall(
  { source, covers, ...read }: NonNullable<CheckpointNote['meter']>,
  settled: { tokens: number; usd: number } = { tokens: 0, usd: 0 },
): string | undefined {
  if (covers !== 'attempt') {
    return `nothing says that the meter '${source}' read everything the attempt had spent (covers: 'attempt')`
  }
  for (const axis of ['tokens', 'usd'] as const) {
    const value = read[axis]
    if (value !== undefined && value < settled[axis] * (1 - 1e-9)) {
      return `the meter '${source}' read ${value} ${axis}, below the ${settled[axis]} that receipts had already settled`
    }
  }
  return undefined
}

/** An unknown spend that keeps what the meter read, for the receipts to be held against. */
export function unusedMeter(
  unknown: string,
  { source, tokens, usd }: NonNullable<CheckpointNote['meter']>,
): CheckpointSpend {
  const read = {
    meter: source,
    ...(tokens === undefined ? {} : { tokens }),
    ...(usd === undefined ? {} : { usd }),
  }
  return { ...unknownSpend(unknown), atLeast: read }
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
  if (usage) {
    const usd = summary.costProvenance.usd
    const tokens = usage.totalTokens
    const excess = meter && meterExcess(meter, { tokens, usd })
    if (meter && excess) return unusedMeter(excess, meter)
    return {
      tokens,
      usd,
      source: 'receipts',
      ...(usd === null ? { unknown: summary.incompleteReasons.join('; ') } : {}),
    }
  }
  const missing =
    summary.pendingCalls > 0
      ? `${summary.pendingCalls} paid call(s) had not settled`
      : receipts.length === 0
        ? NO_RECEIPT
        : summary.incompleteReasons.join('; ')
  if (!meter) return unknownSpend(missing)
  const shortfall = meterShortfall(meter, {
    tokens:
      summary.inputTokens +
      summary.cachedTokens +
      (summary.cacheWriteTokens ?? 0) +
      summary.outputTokens,
    usd: summary.totalCostUsd,
  })
  if (shortfall) return unusedMeter(shortfall, meter)
  const absent = (['tokens', 'usd'] as const).filter((axis) => meter[axis] === undefined)
  return {
    tokens: meter.tokens ?? null,
    usd: meter.usd ?? null,
    source: 'executor',
    meter: meter.source,
    covers: 'attempt',
    ...(absent.length > 0
      ? { unknown: `${missing}, and the executor's meter reported no ${absent.join(' or ')}` }
      : {}),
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
      storage.write(join(attemptDir, path), canonicalString(document))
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
}
