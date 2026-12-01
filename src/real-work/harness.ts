/**
 * The run harness: a clean checkout at a commit, the frozen environment
 * installed, the grader mounted read-only, and the gate run. A solver acts on
 * its own checkout and every path it changed is recorded; its change is then
 * committed and graded on a second clean clone, so nothing it did outside the
 * change, such as an edit under `node_modules`, reaches the grade.
 */

import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { compareCodeUnits, hashCanonical, type LedgerHash } from '../ledger-core/canonical'
import type { RealWorkRepo } from './config'
import { sha256Of, walkFiles } from './files'
import { type Grader, type GraderRun, mountGrader, runGrader } from './grader'
import {
  BUILDER_COMMIT_ENV,
  type CommandOutcome,
  git,
  gitOrThrow,
  runCommand,
  tokenizeCommand,
} from './process'

export function removeDirectory(path: string): void {
  rmSync(path, { recursive: true, force: true })
}

/**
 * A working clone of `source` at `dest`, reused when one is already there.
 * Reuse requires `dest/.git` itself: a directory inside some other checkout
 * must never be mistaken for a clone and cleaned.
 */
export function ensureRunClone(source: string, dest: string): string {
  if (existsSync(join(dest, '.git'))) return dest
  removeDirectory(dest)
  gitOrThrow(['clone', '--quiet', source, dest])
  return dest
}

/** Reset the checkout to exactly the tree of `commit`: nothing untracked, ignored or modified survives. */
export function checkoutTree(workdir: string, commit: string): void {
  git(['clean', '-q', '-f', '-d', '-x'], { cwd: workdir })
  gitOrThrow(['checkout', '--quiet', '--force', '--detach', commit], { cwd: workdir })
  git(['clean', '-q', '-f', '-d', '-x'], { cwd: workdir })
  gitOrThrow(['reset', '--hard', '-q', commit], { cwd: workdir })
}

/** Content hash of every working-tree file outside `.git` and `node_modules`. */
export function treeState(workdir: string): Map<string, string> {
  const state = new Map<string, string>()
  for (const path of walkFiles(workdir, ['.git', 'node_modules'])) {
    try {
      state.set(path, sha256Of(readFileSync(join(workdir, path))))
    } catch {
      // A path that vanished between the walk and the read was not written.
    }
  }
  return state
}

/** Paths whose content changed or appeared, and paths that disappeared. */
export function changedPaths(before: Map<string, string>, after: Map<string, string>): string[] {
  const changed = new Set<string>()
  for (const [path, hash] of after) if (before.get(path) !== hash) changed.add(path)
  for (const path of before.keys()) if (!after.has(path)) changed.add(path)
  return [...changed].sort()
}

export async function installEnvironment(
  workdir: string,
  repo: RealWorkRepo,
): Promise<CommandOutcome | null> {
  if (!repo.build) return null
  return await runCommand(tokenizeCommand(repo.build.command), {
    cwd: workdir,
    timeoutMs: repo.build.timeout,
  })
}

const environmentFailure = (installed: CommandOutcome): GraderRun => ({
  exitCode: installed.exitCode === 0 ? 1 : installed.exitCode,
  passed: 0,
  failed: 0,
  passedTests: [],
  failedTests: [],
  loadOrBindingErrors: [],
  environmentError: true,
  log: `environment install failed\n${installed.stdout}\n${installed.stderr}`,
})

/** One graded run: clean checkout at `applied` (or the snapshot), install, mount, run. */
export async function gradedRun(
  workdir: string,
  run: { repo: RealWorkRepo; snapshot: string; applied: string | null; grader: Grader },
): Promise<GraderRun> {
  checkoutTree(workdir, run.applied ?? run.snapshot)
  const installed = await installEnvironment(workdir, run.repo)
  if (installed && !installed.ok) return environmentFailure(installed)
  mountGrader(workdir, run.grader)
  return await runGrader(workdir, run.repo, run.grader)
}

export interface SolverInput {
  workdir: string
  repo: RealWorkRepo
  prompt: string
}

/** How a command solver's process ended, measured by the builder. */
export interface SolverCommandRun {
  /** Null when the builder killed the command at its timeout. */
  exitCode: number | null
  timedOut: boolean
  wallMs: number
  /** `timeout`, the reason the command reported on a last `STOP <reason>` line, or `unreported`. */
  stopReason: string
}

export interface SolverReport {
  kind: string
  /** Tokens the solver reported spending, or null when it reported none. */
  tokens: number | null
  /** Bytes of the change the solver applied, when the builder applied it. */
  appliedBytes: number
  tools?: string[]
  /** Set for a solver that is a caller's command. */
  run?: SolverCommandRun
}

export type Solver = (input: SolverInput) => Promise<SolverReport>

/** The change a solver made, as the commit it is graded on. */
export interface SolverChange {
  commit: string
  /** The paths the commit changes from the snapshot, sorted. */
  paths: string[]
  /** Canonical digest of the sorted `[path, sha256 of the new bytes or null when deleted]` pairs. */
  sha256: LedgerHash
}

const ignoredPaths = (workdir: string, paths: readonly string[]): Set<string> => {
  if (paths.length === 0) return new Set()
  // Exit 1 means no path is ignored; anything else leaves stdout empty too.
  const res = git(['check-ignore', '-z', '--stdin'], {
    cwd: workdir,
    input: `${paths.join('\0')}\0`,
  })
  return new Set(res.stdout.split('\0').filter(Boolean))
}

/** Copy one path's file or symlink from `from` to `to`, or delete it at `to` when `from` has none. */
function copyEntry(from: string, to: string): LedgerHash | null {
  let stat: ReturnType<typeof lstatSync>
  try {
    stat = lstatSync(from)
  } catch {
    rmSync(to, { force: true })
    return null
  }
  rmSync(to, { force: true, recursive: true })
  mkdirSync(dirname(to), { recursive: true })
  if (stat.isSymbolicLink()) {
    const target = readlinkSync(from)
    symlinkSync(target, to)
    return sha256Of(target)
  }
  copyFileSync(from, to)
  return sha256Of(readFileSync(to))
}

/**
 * Commit the paths a solver wrote onto `snapshot` in `gradeDir`, a clone the
 * solver never touched. Guarded paths, paths the snapshot's ignore rules
 * cover, and anything under `.git` or `node_modules` (which `treeState` never
 * lists) are left out, so a fresh checkout of the commit holds the solver's
 * change and nothing else.
 */
export function commitSolverChange(
  workdir: string,
  gradeDir: string,
  run: { snapshot: string; wrote: readonly string[]; guarded: (path: string) => boolean },
): SolverChange {
  checkoutTree(gradeDir, run.snapshot)
  const kept = run.wrote.filter((path) => !run.guarded(path))
  const ignored = ignoredPaths(gradeDir, kept)
  const paths = kept.filter((path) => !ignored.has(path)).sort(compareCodeUnits)
  const pairs = paths.map((path) => [path, copyEntry(join(workdir, path), join(gradeDir, path))])
  const index = resolve(gradeDir, '.git', 'real-work-change.index')
  const env = { GIT_INDEX_FILE: index }
  try {
    gitOrThrow(['read-tree', run.snapshot], { cwd: gradeDir, env })
    if (paths.length > 0) {
      gitOrThrow(['update-index', '--add', '--remove', '-z', '--stdin'], {
        cwd: gradeDir,
        env,
        input: `${paths.join('\0')}\0`,
      })
    }
    const tree = gitOrThrow(['write-tree'], { cwd: gradeDir, env }).trim()
    const commit = gitOrThrow(
      ['commit-tree', '--no-gpg-sign', tree, '-p', run.snapshot, '-m', 'Solver change'],
      { cwd: gradeDir, env: BUILDER_COMMIT_ENV },
    ).trim()
    return { commit, paths, sha256: hashCanonical(pairs) }
  } finally {
    rmSync(index, { force: true })
  }
}

/**
 * A solver run: the solver works on a clean checkout of `snapshot` in
 * `workdir` with the environment installed. Its change is committed in
 * `gradeDir`, a second clone of the same source, and graded there by
 * `gradedRun`: a clean checkout of the commit, a fresh install, the grader
 * mounted read-only, and the gate.
 */
export async function solverRun(
  dirs: { workdir: string; gradeDir: string },
  run: {
    repo: RealWorkRepo
    snapshot: string
    grader: Grader
    solver: Solver
    prompt: string
    guarded: (path: string) => boolean
  },
): Promise<{ run: GraderRun; wrote: string[]; report: SolverReport; change: SolverChange }> {
  const { workdir, gradeDir } = dirs
  checkoutTree(workdir, run.snapshot)
  const installed = await installEnvironment(workdir, run.repo)
  if (installed && !installed.ok) {
    throw new Error(`environment install failed: ${installed.stdout}\n${installed.stderr}`)
  }
  const before = treeState(workdir)
  const report = await run.solver({ workdir, repo: run.repo, prompt: run.prompt })
  const wrote = changedPaths(before, treeState(workdir))
  const change = commitSolverChange(workdir, gradeDir, {
    snapshot: run.snapshot,
    wrote,
    guarded: run.guarded,
  })
  const graded = await gradedRun(gradeDir, {
    repo: run.repo,
    snapshot: run.snapshot,
    applied: change.commit,
    grader: run.grader,
  })
  return { run: graded, wrote, report, change }
}
