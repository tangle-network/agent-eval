import { existsSync, readFileSync } from 'node:fs'
import { ValidationError } from '../errors'
import { LockedJsonlAppender } from '../locked-jsonl-appender'
import { checkMeasurementRow } from './registry'
import type { MeasurementRow, StageRegistry } from './types'

/** An append-only JSONL file of measurement rows that every path of a registry writes to. */
export interface MeasurementLedger {
  readonly file: string
  /** Checks every row against the registry, then appends them all; one refused row refuses the batch. */
  append(rows: readonly MeasurementRow[]): Promise<void>
}

export function openMeasurementLedger(file: string, registry: StageRegistry): MeasurementLedger {
  const appender = new LockedJsonlAppender(file)
  return {
    file,
    async append(rows) {
      const refused = rows.flatMap((row, index) => {
        const checked = checkMeasurementRow(registry, row)
        return checked.ok ? [] : [`row ${index + 1}: ${checked.error}`]
      })
      if (refused.length > 0) {
        throw new ValidationError(
          `measurement ledger ${file} refused the batch: ${refused.join('; ')}`,
        )
      }
      for (const row of rows) await appender.append(row)
    },
  }
}

/** The ledger's rows, and each line that is not a row of the registry with its reason; a bad line is never skipped. */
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
      if (checked.ok) rows.push(parsed as MeasurementRow)
      else invalid.push({ line: index + 1, error: checked.error })
    })
  return { rows, invalid }
}
