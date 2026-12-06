/**
 * `agent-eval later-fix <git-dir> --changes <changes.jsonl> --observed-at <time>`
 * reads which merged changes a later merge fixed within the 7-day window, from
 * one git directory, and prints one {@link ChangeOutcome} per line.
 *
 * `--changes` holds one {@link BlameFixChange} per line: the caller lists the
 * merged changes (each merge commit, its first parent, when it merged and its
 * text). Every listed change can be a later fix of another.
 *
 * Without `--reader` the outcome is blame-confirmed (no model call). With
 * `--reader <command>` each blame pair that survives the churn checks gets one
 * reading: the command is run once per pair, with no shell, given
 * `{"system": ..., "user": ...}` on stdin, and its stdout is the reply. A
 * command that fails, times out or replies with no reading leaves the pair,
 * and so the change, unknown. `--read-refs <file>` (one ref per line) limits
 * which changes are read and printed; `--max-readings <n>` caps the calls, and
 * a pair past the cap is unknown without a call. `--pairs <file>` writes every
 * candidate pair with its confirmation.
 *
 * stdout: ChangeOutcome JSONL. stderr: one JSON summary line last.
 * Exit codes: 2 for a usage or input error, 1 when git fails, 0 otherwise.
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { runBoundedProcess } from '../bounded-process'
import { errorMessage } from '../errors'
import { tokenizeCommand } from '../real-work/process'
import {
  type BlameFixChange,
  blameConfirmedFixes,
  type LaterFixReader,
  readConfirmedFixes,
} from './change-outcome'

const USAGE =
  'usage: agent-eval later-fix <git-dir> --changes <changes.jsonl> --observed-at <ISO time> [--reader <command>] [--read-refs <refs.txt>] [--max-readings <n>] [--reader-timeout <seconds>] [--pairs <out.jsonl>]'

export interface LaterFixCommandIo {
  readonly stdout: (text: string) => void
  readonly stderr: (text: string) => void
}

const PROCESS_IO: LaterFixCommandIo = {
  stdout: (text) => {
    process.stdout.write(text)
  },
  stderr: (text) => {
    process.stderr.write(text)
  },
}

interface Args {
  gitDir: string
  changes: string
  observedAt: string
  reader: string | null
  readRefs: string | null
  maxReadings: number | null
  readerTimeoutMs: number
  pairs: string | null
}

class UsageError extends Error {}

function parseArgs(argv: readonly string[]): Args {
  const args: Args = {
    gitDir: '',
    changes: '',
    observedAt: '',
    reader: null,
    readRefs: null,
    maxReadings: null,
    readerTimeoutMs: 600_000,
    pairs: null,
  }
  const value = (flag: string, index: number): string => {
    const raw = argv[index]
    if (raw === undefined) throw new UsageError(`${flag} expects a value`)
    return raw
  }
  const count = (flag: string, raw: string, min: number): number => {
    const parsed = Number(raw)
    if (!Number.isInteger(parsed) || parsed < min)
      throw new UsageError(`${flag} expects an integer of at least ${min}`)
    return parsed
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string
    if (arg === '--changes') args.changes = value(arg, ++i)
    else if (arg === '--observed-at') args.observedAt = value(arg, ++i)
    else if (arg === '--reader') args.reader = value(arg, ++i)
    else if (arg === '--read-refs') args.readRefs = value(arg, ++i)
    else if (arg === '--max-readings') args.maxReadings = count(arg, value(arg, ++i), 0)
    else if (arg === '--reader-timeout')
      args.readerTimeoutMs = count(arg, value(arg, ++i), 1) * 1000
    else if (arg === '--pairs') args.pairs = value(arg, ++i)
    else if (arg.startsWith('--')) throw new UsageError(`unknown flag "${arg}"`)
    else if (args.gitDir === '') args.gitDir = arg
    else throw new UsageError(`unexpected argument "${arg}"`)
  }
  if (args.gitDir === '') throw new UsageError('a git directory is required')
  if (args.changes === '') throw new UsageError('--changes is required')
  if (args.observedAt === '' || Number.isNaN(Date.parse(args.observedAt)))
    throw new UsageError('--observed-at expects an ISO time')
  if (args.reader === null && (args.readRefs !== null || args.maxReadings !== null))
    throw new UsageError('--read-refs and --max-readings need --reader')
  return args
}

/** Each line one change; every field is checked, so a typo is refused, not read as unknown. */
function readChanges(path: string): BlameFixChange[] {
  const changes: BlameFixChange[] = []
  const lines = readFileSync(path, 'utf8').split('\n')
  lines.forEach((line, index) => {
    if (line.trim() === '') return
    const where = `--changes ${path}: line ${index + 1}`
    let row: Record<string, unknown>
    try {
      row = JSON.parse(line) as Record<string, unknown>
    } catch {
      throw new UsageError(`${where} is not JSON`)
    }
    for (const field of ['ref', 'merge', 'parent', 'mergedAt', 'text'] as const) {
      if (typeof row[field] !== 'string' || (field !== 'text' && row[field] === ''))
        throw new UsageError(`${where}: ${field} must be a string`)
    }
    if (!/^[^#\s]+\/[^#\s]+#\d+$/.test(row.ref as string))
      throw new UsageError(`${where}: ref must be owner/repo#number`)
    if (Number.isNaN(Date.parse(row.mergedAt as string)))
      throw new UsageError(`${where}: mergedAt is not a time`)
    const change: BlameFixChange = {
      ref: row.ref as string,
      merge: row.merge as string,
      parent: row.parent as string,
      mergedAt: row.mergedAt as string,
      text: row.text as string,
    }
    if (row.paths !== undefined) {
      if (!Array.isArray(row.paths) || row.paths.some((path) => typeof path !== 'string'))
        throw new UsageError(`${where}: paths must be an array of strings`)
      change.paths = row.paths as string[]
    }
    changes.push(change)
  })
  const refs = new Set<string>()
  for (const change of changes) {
    if (refs.has(change.ref))
      throw new UsageError(`--changes ${path}: ${change.ref} is listed twice`)
    refs.add(change.ref)
  }
  return changes
}

/** The caller's reader as a {@link LaterFixReader}, with its calls counted and capped. */
function commandReader(args: Args & { reader: string }) {
  const argv = tokenizeCommand(args.reader)
  const [program, ...rest] = argv
  if (program === undefined) throw new UsageError('--reader is empty')
  const tally = { readings: 0, failed: 0, capped: 0 }
  const read: LaterFixReader = async (system, user) => {
    if (args.maxReadings !== null && tally.readings >= args.maxReadings) {
      tally.capped += 1
      return ''
    }
    tally.readings += 1
    const result = await runBoundedProcess({
      command: program,
      args: rest,
      stdin: JSON.stringify({ system, user }),
      timeoutMs: args.readerTimeoutMs,
    })
    // A failed reading is unknown: the reply is dropped, never parsed for a verdict. A reader that
    // closed stdin before the whole pair arrived judged part of it, however cleanly it exits.
    if (
      !result.spawned ||
      !result.stdinDelivered ||
      result.killedByTimeout ||
      result.killedBySignal ||
      result.exitCode !== 0
    ) {
      tally.failed += 1
      return ''
    }
    return result.stdout
  }
  return { read, tally }
}

export async function runLaterFixCommand(
  argv: readonly string[],
  io: LaterFixCommandIo = PROCESS_IO,
): Promise<number> {
  if (argv.includes('--help')) {
    io.stdout(`${USAGE}\n`)
    return 0
  }
  let args: Args
  let changes: BlameFixChange[]
  let readRefs: Set<string> | undefined
  try {
    args = parseArgs(argv)
    changes = readChanges(args.changes)
    if (args.readRefs !== null) {
      readRefs = new Set(
        readFileSync(args.readRefs, 'utf8')
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean),
      )
    }
  } catch (error) {
    io.stderr(`${errorMessage(error)}\n${USAGE}\n`)
    return 2
  }
  try {
    const summary: Record<string, number> = { changes: changes.length }
    let outcomes: object[]
    let pairs: object[]
    if (args.reader === null) {
      const result = blameConfirmedFixes(args.gitDir, changes, { observedAt: args.observedAt })
      outcomes = result.outcomes
      pairs = result.pairs
    } else {
      const { read, tally } = commandReader({ ...args, reader: args.reader })
      const result = await readConfirmedFixes(args.gitDir, changes, {
        observedAt: args.observedAt,
        read,
        ...(readRefs === undefined ? {} : { refs: readRefs }),
      })
      outcomes = result.outcomes
      pairs = result.pairs
      Object.assign(summary, tally)
    }
    if (args.pairs !== null)
      writeFileSync(args.pairs, pairs.map((pair) => `${JSON.stringify(pair)}\n`).join(''))
    io.stdout(outcomes.map((row) => `${JSON.stringify(row)}\n`).join(''))
    io.stderr(`${JSON.stringify({ ...summary, outcomes: outcomes.length, pairs: pairs.length })}\n`)
    return 0
  } catch (error) {
    io.stderr(`later-fix: ${errorMessage(error)}\n`)
    return 1
  }
}
