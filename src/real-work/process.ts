/**
 * Process execution for the real-work builder.
 *
 * Git plumbing runs synchronously: it is short, local and its output is the
 * data the builder reads. A repository's gate, its environment build and every
 * solver command are someone else's programs, so they run through
 * `runBoundedProcess`, which bounds them in time and kills their whole process
 * group. No command passes through a shell.
 */

import { spawnSync } from 'node:child_process'
import { runBoundedProcess } from '../bounded-process'

export interface CommandOutcome {
  /** The command ran and exited 0 within its bound. */
  ok: boolean
  exitCode: number
  stdout: string
  stderr: string
  /** False when the program could not be started at all. */
  spawned: boolean
  timedOut: boolean
  /** Wall-clock time from start to exit, measured by the builder. */
  wallMs: number
}

/** The identity and date of every commit the builder writes, so equal trees give equal commits. */
export const BUILDER_COMMIT_ENV: Readonly<Record<string, string>> = {
  GIT_AUTHOR_NAME: 'Real-work builder',
  GIT_AUTHOR_EMAIL: 'real-work-builder@localhost',
  GIT_COMMITTER_NAME: 'Real-work builder',
  GIT_COMMITTER_EMAIL: 'real-work-builder@localhost',
  GIT_AUTHOR_DATE: '1970-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '1970-01-01T00:00:00Z',
}

const GIT_MAX_BUFFER = 256 * 1024 * 1024
const COMMAND_MAX_OUTPUT = 64 * 1024 * 1024

/**
 * Split a command string into an argument vector. Single and double quotes
 * group words; nothing else is interpreted, because no shell reads the result.
 */
export function tokenizeCommand(command: string): string[] {
  const argv: string[] = []
  let current = ''
  let inWord = false
  let quote: string | null = null
  for (const char of command) {
    if (quote !== null) {
      if (char === quote) quote = null
      else current += char
    } else if (char === '"' || char === "'") {
      quote = char
      inWord = true
    } else if (/\s/.test(char)) {
      if (inWord) argv.push(current)
      current = ''
      inWord = false
    } else {
      current += char
      inWord = true
    }
  }
  if (quote !== null) throw new Error(`unterminated quote in command: ${command}`)
  if (inWord) argv.push(current)
  return argv
}

export interface GitOptions {
  cwd?: string
  env?: Readonly<Record<string, string>>
  /** Written to git's standard input. */
  input?: string
}

export function git(args: readonly string[], options: GitOptions = {}): CommandOutcome {
  const start = Date.now()
  const result = spawnSync('git', args, {
    cwd: options.cwd,
    encoding: 'utf8',
    maxBuffer: GIT_MAX_BUFFER,
    env: { ...process.env, ...options.env },
    input: options.input,
  })
  const spawned = result.error === undefined
  return {
    ok: spawned && result.status === 0,
    exitCode: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: spawned ? (result.stderr ?? '') : String(result.error?.message),
    spawned,
    timedOut: false,
    wallMs: Date.now() - start,
  }
}

/** Run git and return its stdout, or throw with its stderr. */
export function gitOrThrow(args: readonly string[], options: GitOptions = {}): string {
  const result = git(args, options)
  if (!result.ok) throw new Error(`git ${args.join(' ')} failed: ${result.stderr.trim()}`)
  return result.stdout
}

export async function runCommand(
  argv: readonly string[],
  options: { cwd?: string; env?: Record<string, string>; timeoutMs: number },
): Promise<CommandOutcome> {
  const [program, ...args] = argv
  if (program === undefined) throw new Error('cannot run an empty command')
  const result = await runBoundedProcess({
    command: program,
    args,
    cwd: options.cwd,
    env: options.env,
    envMode: 'merge',
    timeoutMs: options.timeoutMs,
    maxOutputBytes: COMMAND_MAX_OUTPUT,
  })
  const killed = result.killedByTimeout || result.killedBySignal
  return {
    ok: result.spawned && !killed && result.exitCode === 0,
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr:
      result.runnerError === undefined ? result.stderr : `${result.stderr}\n${result.runnerError}`,
    spawned: result.spawned,
    timedOut: result.killedByTimeout,
    wallMs: result.wallMs,
  }
}
