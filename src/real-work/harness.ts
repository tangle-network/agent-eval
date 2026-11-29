/**
 * The run harness: a clean checkout at a commit, the frozen environment
 * installed, the grader mounted read-only, and the gate run. A solver acts on
 * the checkout before the grader is mounted, and every path it changed is
 * recorded.
 */

import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { RealWorkRepo } from './config'
import { sha256Of, walkFiles } from './files'
import { type Grader, type GraderRun, mountGrader, runGrader } from './grader'
import { type CommandOutcome, git, gitOrThrow, runCommand, tokenizeCommand } from './process'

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

export interface SolverReport {
  kind: string
  /** Tokens the solver reported spending, or null when it reported none. */
  tokens: number | null
  /** Bytes of the change the solver applied, when the builder applied it. */
  appliedBytes: number
  tools?: string[]
}

export type Solver = (input: SolverInput) => Promise<SolverReport>

/**
 * A solver run: the solver works on a clean checkout of `snapshot` with the
 * environment installed; then the harness mounts the grader and grades.
 */
export async function solverRun(
  workdir: string,
  run: { repo: RealWorkRepo; snapshot: string; grader: Grader; solver: Solver; prompt: string },
): Promise<{ run: GraderRun; wrote: string[]; report: SolverReport }> {
  checkoutTree(workdir, run.snapshot)
  const installed = await installEnvironment(workdir, run.repo)
  if (installed && !installed.ok) {
    throw new Error(`environment install failed: ${installed.stdout}\n${installed.stderr}`)
  }
  const before = treeState(workdir)
  const report = await run.solver({ workdir, repo: run.repo, prompt: run.prompt })
  const wrote = changedPaths(before, treeState(workdir))
  mountGrader(workdir, run.grader)
  return { run: await runGrader(workdir, run.repo, run.grader), wrote, report }
}
