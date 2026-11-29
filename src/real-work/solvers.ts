/**
 * The controls that show a task separates setups. The oracle applies the real
 * change, the null solver does nothing, and the middle model is the caller's
 * command. The retrieval control is a caller's command with search over the
 * stores alone. Every verdict comes from a real grader run.
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { RealWorkConfig, RealWorkRepo } from './config'
import type { Grader } from './grader'
import { type Solver, type SolverReport, solverRun } from './harness'
import { runCommand, tokenizeCommand } from './process'

export interface ChangeFileContent {
  path: string
  /** Null when the change deleted the file. */
  content: string | null
}

export interface SpreadCell {
  task: string
  solver: 'oracle' | 'null' | 'middle'
  pass: boolean
  runId: string
  tokens: number
  /** `reported` by the solver, or `estimated` at four bytes a token from the prompt and the applied change. */
  tokensSource: 'reported' | 'estimated'
}

const BYTES_PER_TOKEN = 4

/** The last `TOKENS <n>` line a solver printed, which is how it reports its usage. */
function reportedTokens(output: string): number | null {
  const line = output
    .split('\n')
    .reverse()
    .find((candidate) => /^TOKENS\s+\d+$/.test(candidate.trim()))
  return line === undefined ? null : Number(line.trim().split(/\s+/)[1])
}

function applyChange(workdir: string, files: readonly ChangeFileContent[]): number {
  let bytes = 0
  for (const file of files) {
    const dest = join(workdir, file.path)
    if (file.content === null) {
      rmSync(dest, { force: true })
    } else {
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, file.content)
      bytes += Buffer.byteLength(file.content)
    }
  }
  return bytes
}

/** Applies every file of the real change except the graders, which only the harness writes. */
export function oracleSolver(
  change: readonly ChangeFileContent[],
  guarded: ReadonlySet<string>,
): Solver {
  return async ({ workdir }) => ({
    kind: 'apply-merged-change',
    tokens: null,
    appliedBytes: applyChange(
      workdir,
      change.filter((file) => !guarded.has(file.path)),
    ),
  })
}

export const nullSolver: Solver = async () => ({ kind: 'no-op', tokens: null, appliedBytes: 0 })

/**
 * The caller's model, invoked as `<command> <workdir> <gate> <prompt>`. A
 * model that exits nonzero has still attempted the task and is graded; a
 * command that cannot start is a measurement failure and stops the build.
 */
export function middleSolver(model: RealWorkConfig['middleModel']): Solver {
  return async ({ workdir, repo, prompt }) => {
    const argv = [...tokenizeCommand(model.command), workdir, repo.gate?.command ?? '', prompt]
    const res = await runCommand(argv, { timeoutMs: model.timeout })
    if (!res.spawned) throw new Error(`the middle model command did not start: ${res.stderr}`)
    return {
      kind: 'model',
      tokens: reportedTokens(`${res.stdout}\n${res.stderr}`),
      appliedBytes: 0,
    }
  }
}

/**
 * The notes-only control, invoked as `<command> <workdir> <prompt> <storesRoot>`
 * with the allowed tools in `REAL_WORK_RETRIEVAL_TOOLS`. It must attempt the
 * task, so a failing command stops the build instead of reading as a miss.
 */
export function retrievalSolver(
  retrieval: RealWorkConfig['retrieval'],
  storesRoot: string,
): Solver {
  return async ({ workdir, prompt }) => {
    const argv = [...tokenizeCommand(retrieval.command), workdir, prompt, storesRoot]
    const res = await runCommand(argv, {
      timeoutMs: retrieval.timeout,
      env: { REAL_WORK_RETRIEVAL_TOOLS: retrieval.tools.join(',') },
    })
    if (!res.ok) throw new Error(`the retrieval solver failed: ${res.stdout}\n${res.stderr}`)
    return {
      kind: 'notes-only',
      tokens: reportedTokens(`${res.stdout}\n${res.stderr}`),
      appliedBytes: 0,
      tools: [...retrieval.tools],
    }
  }
}

export async function runSolverCell(
  workdir: string,
  task: { id: string; prompt: string; solverSnapshot: string },
  run: { repo: RealWorkRepo; grader: Grader; solver: Solver; name: SpreadCell['solver'] },
): Promise<{ cell: SpreadCell; wrote: string[]; report: SolverReport }> {
  const {
    run: graded,
    wrote,
    report,
  } = await solverRun(workdir, {
    repo: run.repo,
    snapshot: task.solverSnapshot,
    grader: run.grader,
    solver: run.solver,
    prompt: task.prompt,
  })
  const estimated = Math.max(
    1,
    Math.ceil((Buffer.byteLength(task.prompt) + report.appliedBytes) / BYTES_PER_TOKEN),
  )
  return {
    cell: {
      task: task.id,
      solver: run.name,
      pass: graded.exitCode === 0 && graded.failed === 0 && graded.passed >= 1,
      runId: randomUUID(),
      tokens: report.tokens ?? estimated,
      tokensSource: report.tokens === null ? 'estimated' : 'reported',
    },
    wrote,
    report,
  }
}
