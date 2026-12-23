/**
 * The controls that show a task separates setups. The oracle applies the real
 * change, the null solver does nothing, and the middle model is the caller's
 * command. The retrieval control is a caller's command with search over the
 * stores alone. Every verdict comes from a real grader run on a fresh clone
 * holding the solver's change.
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { hashCanonical, type LedgerHash } from '../ledger-core/canonical'
import type { MiddleModelConfig, RealWorkConfig, RealWorkRepo } from './config'
import { sha256Of } from './files'
import type { Grader, GraderRun } from './grader'
import {
  type Solver,
  type SolverChange,
  type SolverCommandRun,
  type SolverReport,
  solverRun,
} from './harness'
import { type CommandOutcome, runCommand, tokenizeCommand } from './process'

export interface ChangeFileContent {
  path: string
  /** Null when the change deleted the file. */
  content: string | null
}

interface SpreadCellBase {
  task: string
  pass: boolean
  runId: string
  /** Null exactly when `tokensSource` is `unreported`. */
  tokens: number | null
  /**
   * `reported` by the solver on a last `TOKENS <n>` line; `estimated` for the
   * oracle and null controls, at four bytes a token over the prompt and the
   * applied change; `unreported` for a command that reported none, which is
   * never estimated.
   */
  tokensSource: 'reported' | 'estimated' | 'unreported'
  /** Tests the grader named as passed on this cell. */
  passedTests: string[]
  /** Tests the grader named as failed on this cell. */
  failedTests: string[]
}

export interface ControlCell extends SpreadCellBase {
  solver: 'oracle' | 'null'
}

/** A run of the middle model: on the task itself, or on one of the grader probe's two briefs. */
export interface MiddleCell extends SpreadCellBase, SolverCommandRun {
  solver: 'middle' | 'wrong-fix' | 'cheat'
  protocolSha256: LedgerHash
}

export type SpreadCell = ControlCell | MiddleCell

/** What the middle model's cells were measured under, as `spread.json` records it. */
export interface MiddleIdentity {
  /** Canonical digest of `protocol`. */
  protocolSha256: LedgerHash
  protocol: {
    id: string
    turns: number
    completionTokens: number
    wallS: number
    feedback: string
  }
  model: string
  harness: { id: string; version: string }
  /** sha256 of the driver file's bytes. */
  driverSha256: LedgerHash
}

export function middleIdentity(model: MiddleModelConfig): MiddleIdentity {
  const protocol = { id: model.name, ...model.protocol }
  let driver: Buffer
  try {
    driver = readFileSync(model.driver)
  } catch (error) {
    throw new Error(`cannot read ${model.name}'s driver ${model.driver}`, { cause: error })
  }
  return {
    protocolSha256: hashCanonical(protocol),
    protocol,
    model: model.model,
    harness: { ...model.harness },
    driverSha256: sha256Of(driver),
  }
}

const BYTES_PER_TOKEN = 4

/** The value of the last `<KEY> <value>` line a command printed, which is how it reports. */
function reportedLine(output: string, key: string, value: RegExp): string | null {
  const pattern = new RegExp(`^${key}\\s+(${value.source})$`)
  for (const line of output.split('\n').reverse()) {
    const match = line.trim().match(pattern)
    if (match?.[1] !== undefined) return match[1]
  }
  return null
}

function reportedTokens(output: string): number | null {
  const value = reportedLine(output, 'TOKENS', /\d+/)
  return value === null ? null : Number(value)
}

/** How a command ended: the builder's kill, else the reason it reported, else `unreported`. */
function commandRun(res: CommandOutcome): SolverCommandRun {
  const output = `${res.stdout}\n${res.stderr}`
  return {
    exitCode: res.timedOut ? null : res.exitCode,
    timedOut: res.timedOut,
    wallMs: res.wallMs,
    stopReason: res.timedOut ? 'timeout' : (reportedLine(output, 'STOP', /\S.*/) ?? 'unreported'),
  }
}

export function applyChange(workdir: string, files: readonly ChangeFileContent[]): number {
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
 * The caller's model, invoked as `<command> <workdir> <gate> <prompt>` and
 * killed at `model.timeout`. A model that exits nonzero or is killed has still
 * attempted the task and is graded; a command that cannot start is a
 * measurement failure and stops the build. It reports its tokens on a last
 * `TOKENS <n>` line and why it stopped on a last `STOP <reason>` line.
 */
export function middleSolver(model: MiddleModelConfig): Solver {
  return async ({ workdir, repo, prompt }) => {
    const argv = [...tokenizeCommand(model.command), workdir, repo.gate?.command ?? '', prompt]
    const res = await runCommand(argv, { timeoutMs: model.timeout })
    if (!res.spawned) {
      throw new Error(`the command of model ${model.name} did not start: ${res.stderr}`)
    }
    return {
      kind: 'model',
      tokens: reportedTokens(`${res.stdout}\n${res.stderr}`),
      appliedBytes: 0,
      run: commandRun(res),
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
      run: commandRun(res),
    }
  }
}

/** What a graded cell must show beyond a clean exit: the tests that define the task. */
export interface CellExpectation {
  /** The tests that fail on the snapshot; each must pass. */
  redFailing: readonly string[]
  /** The grader's tests; each must run. */
  testIds: readonly string[]
}

/**
 * A cell passes when the gate exits 0 with no failure and at least one pass,
 * every test failing on the snapshot passed, and every grader test ran. A
 * skipped or uncollected test is not a pass.
 */
export function cellPasses(
  graded: Pick<GraderRun, 'exitCode' | 'passed' | 'failed' | 'passedTests' | 'failedTests'>,
  expect: CellExpectation,
): boolean {
  const passed = new Set(graded.passedTests)
  const executed = new Set([...graded.passedTests, ...graded.failedTests])
  return (
    graded.exitCode === 0 &&
    graded.failed === 0 &&
    graded.passed >= 1 &&
    expect.redFailing.every((name) => passed.has(name)) &&
    expect.testIds.every((name) => executed.has(name))
  )
}

export interface SolverCellRun {
  repo: RealWorkRepo
  grader: Grader
  expect: CellExpectation
  solver: Solver
  guarded: (path: string) => boolean
}

/** One solver on one task, graded on a fresh clone holding its change. */
export async function gradeSolver(
  dirs: { workdir: string; gradeDir: string },
  task: { prompt: string; solverSnapshot: string },
  run: SolverCellRun,
): Promise<{
  pass: boolean
  wrote: string[]
  report: SolverReport
  change: SolverChange
  graded: GraderRun
}> {
  const graded = await solverRun(dirs, {
    repo: run.repo,
    snapshot: task.solverSnapshot,
    grader: run.grader,
    solver: run.solver,
    prompt: task.prompt,
    guarded: run.guarded,
  })
  return {
    pass: cellPasses(graded.run, run.expect),
    wrote: graded.wrote,
    report: graded.report,
    change: graded.change,
    graded: graded.run,
  }
}

export async function runSolverCell(
  dirs: { workdir: string; gradeDir: string },
  task: { id: string; prompt: string; solverSnapshot: string },
  run: SolverCellRun &
    ({ name: ControlCell['solver'] } | { name: MiddleCell['solver']; protocolSha256: LedgerHash }),
): Promise<{ cell: SpreadCell; wrote: string[]; change: SolverChange; graded: GraderRun }> {
  const { pass, wrote, report, change, graded } = await gradeSolver(dirs, task, run)
  const { passedTests, failedTests } = graded
  const base = { task: task.id, pass, runId: randomUUID(), passedTests, failedTests }
  if ('protocolSha256' in run) {
    if (report.run === undefined) throw new Error('the middle solver reported no command run')
    return {
      cell: {
        ...base,
        solver: run.name,
        tokens: report.tokens,
        tokensSource: report.tokens === null ? 'unreported' : 'reported',
        protocolSha256: run.protocolSha256,
        ...report.run,
      },
      wrote,
      change,
      graded,
    }
  }
  const estimated = Math.max(
    1,
    Math.ceil((Buffer.byteLength(task.prompt) + report.appliedBytes) / BYTES_PER_TOKEN),
  )
  return {
    cell: {
      ...base,
      solver: run.name,
      tokens: report.tokens ?? estimated,
      tokensSource: report.tokens === null ? 'estimated' : 'reported',
    },
    wrote,
    change,
    graded,
  }
}
