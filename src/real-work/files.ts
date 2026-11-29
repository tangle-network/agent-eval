/**
 * File walks, byte digests and durable JSON writes for the real-work builder.
 * `sha256Of` hashes raw bytes (a file, a log, a line); structured values go
 * through the package's one canonical encoder.
 */

import { createHash } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import type { LedgerHash } from '../ledger-core/canonical'

export function sha256Of(content: string | Buffer): LedgerHash {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`
}

/**
 * Every non-directory entry under `root`, as sorted `/`-separated relative
 * paths. Symlinks are listed and never followed, so a package manager's
 * virtual store is walked once, through its real directory.
 */
export function walkFiles(root: string, skipDirectories: readonly string[] = ['.git']): string[] {
  const out: string[] = []
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name)
      if (entry.isDirectory()) {
        if (!skipDirectories.includes(entry.name)) walk(full)
      } else {
        out.push(relative(root, full).split(sep).join('/'))
      }
    }
  }
  walk(root)
  return out.sort()
}

/** Write JSON through a temporary file and a rename, so a reader never sees half a file. */
export function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`)
  renameSync(temporary, path)
}

export function readJsonFile(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'))
}

export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** Write a file and make it read-only: how a grader is mounted into a checkout. */
export function writeReadOnly(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  try {
    chmodSync(path, 0o644)
  } catch {
    // The file does not exist yet.
  }
  writeFileSync(path, content)
  chmodSync(path, 0o444)
}
