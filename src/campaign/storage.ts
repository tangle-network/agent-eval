import { createRequire } from 'node:module'
import { join, sep } from 'node:path'
import { CostLedger } from '../cost-ledger'
import { ownTemporaryPath, writeLedgerFileAtomically } from '../ledger-core/journal-file'
import { appendSearchLedgerLine, tryWithSearchLedgerFileLock } from './search-ledger-file'

/**
 * `CampaignStorage` — the filesystem seam `runCampaign` writes through
 * (run/cell dirs, the resumability cache, per-cell artifacts, trace spans).
 *
 * The default (`fsCampaignStorage`) is the Node filesystem — identical
 * behavior to the inline `node:fs` calls it replaces, so existing CLI
 * consumers are unaffected. `inMemoryCampaignStorage` keeps everything in a
 * `Map`, so the substrate runs in environments WITHOUT a filesystem
 * (Cloudflare Workers, Deno Deploy, other edge runtimes) — the campaign
 * still produces its `CampaignResult` (cells + aggregates) in memory;
 * artifacts/traces simply aren't persisted to disk.
 *
 * Paths are opaque keys to the in-memory adapter — it does not parse them,
 * so the same `join(...)`-built paths work unchanged across both adapters.
 */
export interface CampaignStorage {
  /** `filesystem` for the Node filesystem, whose paths durable journals such
   * as the search ledger may open directly; any other storage keeps those
   * journals in itself. */
  readonly kind?: 'filesystem' | 'memory'
  /** Ensure a directory exists (recursive). No-op for in-memory. */
  ensureDir(dir: string): void
  /** Does this path exist (as a written file or an ensured dir)? */
  exists(path: string): boolean
  /** Read a UTF-8 file; `undefined` when missing or unreadable. */
  read(path: string): string | undefined
  /** Write a file (string or bytes). Parent dir is assumed ensured. A write that fails part way
   * should leave the earlier file as it was: a resume refuses a cell file that is cut short.
   * `durable` asks to return only when the file would outlive a machine that stops. It is set where
   * a lost file costs paid work or a journal names it; a storage may ignore it. */
  write(path: string, content: string | Uint8Array, options?: { durable?: boolean }): void
  /** Append only when the current UTF-8 byte length matches `expectedBytes`.
   * Returns the new length, or undefined when another writer won. */
  append(path: string, content: string, expectedBytes: number): number | undefined
  /** Names of the files and directories directly inside `dir`; `[]` when it is
   * missing. Reading retained attempts needs it. */
  list?(dir: string): string[]
}

const CAMPAIGN_FILE_CONTEXT = {
  subject: 'campaign file',
  integrityError: (message: string, options?: { cause?: unknown }) => new Error(message, options),
}

/** Node-filesystem storage — the default. Lazily requires `node:fs` so the
 *  module imports cleanly in non-Node runtimes (where the caller passes
 *  `inMemoryCampaignStorage` instead and never constructs this).
 *
 *  `createRequire(import.meta.url)` is the ESM-native lazy require — a bare
 *  `require` is a ReferenceError under `"type": "module"`, which is exactly
 *  the shape this package publishes. */
export function fsCampaignStorage(): CampaignStorage {
  const nodeRequire = createRequire(import.meta.url)
  const { existsSync, mkdirSync, readdirSync, readFileSync, statSync } = nodeRequire(
    'node:fs',
  ) as typeof import('node:fs')
  return {
    kind: 'filesystem',
    ensureDir(dir) {
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    },
    exists(path) {
      return existsSync(path)
    },
    read(path) {
      try {
        return readFileSync(path, 'utf8')
      } catch {
        return undefined
      }
    },
    write(path, content, { durable = false } = {}) {
      // Two processes may write one file, so each has a temporary file of its own. A sync holds up
      // every cell of this process, so only the files that need one wait for it.
      writeLedgerFileAtomically(path, content, CAMPAIGN_FILE_CONTEXT, {
        temporaryPath: ownTemporaryPath(path),
        newFileMode: 0o666,
        sync: durable,
      })
    },
    append(path, content, expectedBytes) {
      const result = tryWithSearchLedgerFileLock(path, () => {
        let actualBytes = 0
        try {
          actualBytes = statSync(path).size
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
        if (actualBytes !== expectedBytes) return undefined
        appendSearchLedgerLine(path, content)
        return expectedBytes + Buffer.byteLength(content)
      })
      return result.acquired ? result.value : undefined
    },
    list(dir) {
      try {
        return readdirSync(dir)
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException
        if (code === 'ENOENT' || code === 'ENOTDIR') return []
        throw error
      }
    },
  }
}

/** In-memory storage for filesystem-less runtimes. Artifacts + trace spans
 *  live in a `Map` for the duration of the run; the `CampaignResult` is
 *  fully populated, but nothing is persisted to disk. */
export function inMemoryCampaignStorage(): CampaignStorage {
  const files = new Map<string, string | Uint8Array>()
  const dirs = new Set<string>()
  return {
    kind: 'memory',
    ensureDir(dir) {
      dirs.add(dir)
    },
    exists(path) {
      return files.has(path) || dirs.has(path)
    },
    read(path) {
      const value = files.get(path)
      if (value === undefined) return undefined
      return typeof value === 'string' ? value : new TextDecoder().decode(value)
    },
    write(path, content) {
      files.set(path, content)
    },
    append(path, content, expectedBytes) {
      const current = files.get(path)
      const currentText =
        current === undefined
          ? ''
          : typeof current === 'string'
            ? current
            : new TextDecoder().decode(current)
      const currentBytes = new TextEncoder().encode(currentText).byteLength
      if (currentBytes !== expectedBytes) return undefined
      files.set(path, `${currentText}${content}`)
      return currentBytes + new TextEncoder().encode(content).byteLength
    },
    list(dir) {
      const prefix = `${dir}${sep}`
      const inside = [...files.keys(), ...dirs].filter((path) => path.startsWith(prefix))
      return [...new Set(inside.map((path) => path.slice(prefix.length).split(sep)[0]!))]
    },
  }
}

/** Open the durable spend account stored beside a logical run. */
export function createRunCostLedger(input: {
  storage: CampaignStorage
  runDir: string
  costCeilingUsd?: number
  /** Set false for read-only inspection that must not create the run directory. */
  ensureRunDir?: boolean
}): CostLedger {
  const path = join(input.runDir, 'cost-ledger.jsonl')
  if (input.ensureRunDir ?? true) input.storage.ensureDir(input.runDir)
  return new CostLedger({
    costCeilingUsd: input.costCeilingUsd,
    persistence: {
      read: () => {
        const stored = input.storage.read(path)
        if (stored === undefined && input.storage.exists(path)) {
          throw new Error(`CostLedger: cannot read existing event log '${path}'`)
        }
        const events = stored ?? ''
        return {
          revision: String(new TextEncoder().encode(events).byteLength),
          events,
        }
      },
      append: (expectedRevision, event) => {
        const expectedBytes = Number(expectedRevision)
        if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 0) {
          throw new Error(`CostLedger: invalid storage revision '${expectedRevision}'`)
        }
        const next = input.storage.append(path, event, expectedBytes)
        return next === undefined ? undefined : String(next)
      },
    },
  })
}
