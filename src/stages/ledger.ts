import { existsSync, readFileSync } from 'node:fs'
import type { CampaignStorage } from '../campaign/storage'
import { ValidationError } from '../errors'
import { LockedJsonlAppender } from '../locked-jsonl-appender'
import { checkMeasurementRow, checkRows, normalizeRow, rowIdentity } from './registry'
import type { MeasurementRow, StageRegistry } from './types'

/** An append-only JSONL file of measurement rows that every path of a registry writes to. */
export interface MeasurementLedger {
  readonly file: string
  /**
   * Checks every row against the registry and against the others in the batch, then appends them all in one write;
   * one refused row refuses the batch.
   */
  append(rows: readonly MeasurementRow[]): Promise<void>
}

export function openMeasurementLedger(
  file: string,
  registry: StageRegistry,
  storage?: CampaignStorage,
): MeasurementLedger {
  const appender =
    !storage || storage.kind === 'filesystem' ? new LockedJsonlAppender(file) : undefined
  let bytes = storage && !appender ? Buffer.byteLength(storage.read(file) ?? '') : 0
  return {
    file,
    async append(rows) {
      try {
        checkRows(registry, rows)
      } catch (error) {
        throw new ValidationError(
          `measurement ledger ${file} refused the batch: ${(error as Error).message}`,
        )
      }
      const normalized = rows.map(normalizeRow)
      if (appender) await appender.appendAll(normalized)
      else if (storage && normalized.length) {
        const lines = normalized.map((row) => JSON.stringify(row)).join('\n') + '\n'
        const next = storage.append(file, lines, bytes)
        if (next === undefined)
          throw new ValidationError(`measurement ledger ${file} changed before append`)
        bytes = next
      }
    },
  }
}

/**
 * The ledger's rows, and each line that is not a row of the registry, or repeats an earlier row, with its reason; a
 * bad line is never skipped silently.
 */
export interface MeasurementLedgerRead {
  rows: MeasurementRow[]
  invalid: Array<{ line: number; error: string }>
}

/** Reads a ledger. A missing file is refused, so an empty ledger is never mistaken for a missing one. */
export function readMeasurementLedger(
  file: string,
  registry: StageRegistry,
): MeasurementLedgerRead {
  if (!existsSync(file)) throw new ValidationError(`measurement ledger ${file} does not exist`)
  const rows: MeasurementRow[] = []
  const invalid: MeasurementLedgerRead['invalid'] = []
  const seen = new Map<string, number>()
  readFileSync(file, 'utf8')
    .split('\n')
    .forEach((text, index) => {
      if (text.trim().length === 0) return
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch (error) {
        invalid.push({ line: index + 1, error: `not JSON: ${(error as Error).message}` })
        return
      }
      const checked = checkMeasurementRow(registry, parsed)
      if (!checked.ok) {
        invalid.push({ line: index + 1, error: checked.error })
        return
      }
      const row = parsed as MeasurementRow
      const identity = rowIdentity(row)
      const first = seen.get(identity)
      if (first !== undefined) {
        invalid.push({ line: index + 1, error: `repeats the row on line ${first}` })
        return
      }
      seen.set(identity, index + 1)
      rows.push(row)
    })
  return { rows, invalid }
}
