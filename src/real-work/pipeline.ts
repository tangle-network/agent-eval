/**
 * The build's stages. Each reads the state the earlier stages left and extends
 * it; `command.ts` runs them in order and skips the ones already complete.
 */

import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { compareCodeUnits, hashCanonical, type LedgerHash } from '../ledger-core/canonical'
import { matchesDeclaredPath, type RealWorkConfig, type RealWorkRepo, repoNamed } from './config'
import { buildEnvironment } from './environment'
import { sha256Of } from './files'
import {
  addedLines,
  applyChangeOnto,
  blobContent,
  cachePath,
  candidateIdOf,
  changedFiles,
  ensureCache,
  listMerges,
} from './git-history'
import { classifyKind, graderAt, isTestFile } from './grader'
import { probeGrader } from './grader-probe'
import { ensureRunClone, gradedRun, removeDirectory } from './harness'
import { buildLaterFix, findLaterFixes } from './later-fix'
import { receiptMachine, receiptVerdict, runsAgree, takeReceipt } from './receipts'
import { type BuilderIdentity, writeReport } from './report'
import { readPriorRelease, sealSplits } from './seal'
import {
  type CellExpectation,
  type ChangeFileContent,
  gradeSolver,
  middleIdentity,
  middleSolver,
  nullSolver,
  oracleSolver,
  retrievalSolver,
  runSolverCell,
  type SolverCellRun,
} from './solvers'
import {
  type BuildContext,
  type Candidate,
  type CandidateReason,
  type ChangeFile,
  saveState,
  type TaskRecord,
} from './state'
import { cutTaskRepo, plantCanaries, probeCanaries, solverContext } from './time-cut'

const DAY_MS = 86_400_000
/** Added lines shorter than this are too common to identify a solution. */
const IDENTIFYING_LINE_LENGTH = 30

const windowEnd = (config: RealWorkConfig): number =>
  config.builtAt === undefined ? Date.now() : Date.parse(config.builtAt)

function requireCache(ctx: BuildContext, repo: RealWorkRepo): string {
  const cache = cachePath(ctx.config.outDir, repo)
  if (!existsSync(cache)) throw new Error(`the census has not cached ${repo.name}`)
  return cache
}

const solverRepoPath = (ctx: BuildContext, taskId: string): string =>
  join(ctx.workRoot, 'solver-repos', taskId)
const runPath = (ctx: BuildContext, name: string): string => join(ctx.workRoot, 'runs', name)

/**
 * The task text. A later-fix task is graded by the fix's tests, so its prompt
 * says grading reaches beyond the change's own tests without naming them.
 */
function promptFor(
  task: Pick<TaskRecord, 'id' | 'repo' | 'prNumber' | 'subject' | 'changeFiles' | 'laterFix'>,
) {
  const grading =
    task.laterFix === null
      ? [
          `Implement the change so the repository's own gate passes when restricted to the tests the change adds or changes.`,
          'Those tests are held back and are not part of the repository you see; write the implementation the tests expect.',
        ]
      : [
          'Implement the change. Grading uses held-back tests beyond the ones the change adds or changes, and they are not named here.',
          'None of those tests are part of the repository you see; write the implementation they expect.',
        ]
  return [
    `Real-work task ${task.id} in repository ${task.repo}.`,
    `A merged change (pull request ${task.prNumber ?? 'without number'}, subject: ${task.subject}) is held back.`,
    `The change touches these paths: ${task.changeFiles.map((file) => file.path).join(', ')}.`,
    ...grading,
    'You may run the repository gate. Do not modify held-back tests.',
  ].join('\n')
}

/** Every first-parent merge on each default branch within the window, as a candidate. */
export function stageCensus(ctx: BuildContext): void {
  const { config, state } = ctx
  const until = windowEnd(config)
  const since = until - config.windowDays * DAY_MS
  state.census = {}
  state.candidates = []
  const seen = new Map<string, number>()
  for (const repo of config.repos) {
    const cache = ensureCache(config.outDir, repo)
    let count = 0
    for (const merge of listMerges(cache, repo, { sinceMs: since, untilMs: until })) {
      const paths = changedFiles(cache, merge.snapshotCommit, merge.mergedCommit).map(
        (file) => file.path,
      )
      const baseId = candidateIdOf(repo, merge)
      const occurrence = (seen.get(baseId) ?? 0) + 1
      seen.set(baseId, occurrence)
      state.candidates.push({
        id: occurrence === 1 ? baseId : `${baseId}-${occurrence}`,
        repo: repo.name,
        prNumber: merge.prNumber,
        mergedCommit: merge.mergedCommit,
        mergedAt: merge.mergedAt,
        snapshotCommit: merge.snapshotCommit,
        subject: merge.subject,
        branchSubject: merge.branchSubject,
        authorEmail: merge.authorEmail,
        paths,
        testPaths: paths.filter(isTestFile),
        addedLineCount: paths.reduce(
          (sum, path) =>
            sum + addedLines(cache, merge.snapshotCommit, merge.mergedCommit, path).length,
          0,
        ),
        reason: 'pending',
      })
      count++
    }
    state.census[repo.name] = count
  }
  saveState(ctx)
}

/** The reason a candidate is rejected before any environment is built, if there is one. */
function preEnvironmentReason(
  candidate: Candidate,
  config: RealWorkConfig,
): CandidateReason | null {
  if (candidate.testPaths.length === 0) return 'no-tests'
  if (candidate.addedLineCount > config.maxAddedLines || candidate.paths.length > config.maxFiles) {
    return 'too-large'
  }
  const nonTest = candidate.paths.filter((path) => !isTestFile(path))
  if (
    nonTest.length > 0 &&
    nonTest.every((path) => matchesDeclaredPath(path, config.generatedOnly))
  ) {
    return 'generated-only'
  }
  return null
}

/**
 * Two clean environment builds per eligible candidate, at its snapshot, from the
 * lockfile frozen at that snapshot. Tasks of one repository may sit on different
 * lockfile eras; each task records its own lockfile hash, and its two builds must
 * agree.
 */
export async function stageBuildEnv(ctx: BuildContext): Promise<void> {
  const { config, state } = ctx
  for (const candidate of state.candidates) {
    if (state.environments[candidate.id]) continue
    const repo = repoNamed(config, candidate.repo)
    const cache = requireCache(ctx, repo)
    const lockfile = repo.gate?.lockfile ?? 'package-lock.json'
    const unbuildable = (error: string | null) => ({
      buildable: false,
      builds: [],
      lockfileSha256: null,
      error,
    })
    if (!repo.gate || preEnvironmentReason(candidate, config) !== null) {
      state.environments[candidate.id] = unbuildable(null)
    } else if (blobContent(cache, candidate.snapshotCommit, lockfile) === null) {
      state.environments[candidate.id] = unbuildable(`${lockfile} is missing at the snapshot`)
    } else {
      state.environments[candidate.id] = await buildEnvironment(cache, repo, {
        snapshot: candidate.snapshotCommit,
        workRoot: join(ctx.workRoot, 'env'),
      })
    }
    saveState(ctx)
  }
}

/** Red and green receipts for each pending candidate, in batches of `gradeBatchSize`. */
export async function stageGrade(ctx: BuildContext): Promise<{ paused: boolean }> {
  const { config, state } = ctx
  const graded = new Set(state.tasks.map((task) => task.id))
  const seenMerged = new Set(state.tasks.map((task) => task.mergedCommit))
  let batch = 0
  for (const candidate of state.candidates) {
    if (candidate.reason !== 'pending') {
      if (candidate.reason === 'task' && !graded.has(candidate.id)) {
        throw new Error(`the checkpoint is missing graded task ${candidate.id}`)
      }
      continue
    }
    const buildable = state.environments[candidate.id]?.buildable === true
    if (buildable && config.gradeBatchSize !== undefined && batch >= config.gradeBatchSize) {
      return { paused: true }
    }
    if (buildable) batch++
    const task = await gradeCandidate(ctx, candidate, seenMerged)
    if (task) state.tasks.push(task)
    saveState(ctx)
  }
  return { paused: false }
}

async function gradeCandidate(
  ctx: BuildContext,
  candidate: Candidate,
  seenMerged: Set<string>,
): Promise<TaskRecord | null> {
  const { config } = ctx
  const reject = (reason: CandidateReason): null => {
    candidate.reason = reason
    return null
  }
  const repo = repoNamed(config, candidate.repo)
  if (!repo.gate) return reject('no-gate')
  const early = preEnvironmentReason(candidate, config)
  if (early) return reject(early)
  if (ctx.state.environments[candidate.id]?.buildable !== true) return reject('env-unbuildable')
  if (seenMerged.has(candidate.mergedCommit)) return reject('duplicate')

  const cache = requireCache(ctx, repo)
  const { snapshotCommit, mergedCommit } = candidate
  const changeFiles: ChangeFile[] = changedFiles(cache, snapshotCommit, mergedCommit).map(
    (file) => {
      const content = blobContent(cache, mergedCommit, file.path)
      const before = blobContent(cache, snapshotCommit, file.path)
      const added =
        file.status === 'D' ? [] : addedLines(cache, snapshotCommit, mergedCommit, file.path)
      return {
        path: file.path,
        status: file.status,
        content,
        snapshotSha256: before === null ? null : sha256Of(before),
        postSha256: content === null ? null : sha256Of(content),
        added,
        addedLineHashes: added
          .filter((line) => line.trim().length >= IDENTIFYING_LINE_LENGTH)
          .map((line) => sha256Of(line.trim())),
      }
    },
  )
  const grader = graderAt(cache, repo, mergedCommit, candidate.testPaths)
  const machine = receiptMachine(config)
  const red = await takeReceipt(cache, runPath(ctx, `${candidate.id}-red`), {
    repo,
    snapshot: snapshotCommit,
    applied: null,
    grader,
    machine,
  })
  if (red.environmentError) return reject('env-unbuildable')
  const green = await takeReceipt(cache, runPath(ctx, `${candidate.id}-green`), {
    repo,
    snapshot: snapshotCommit,
    applied: mergedCommit,
    grader,
    machine,
  })
  if (green.environmentError) return reject('env-unbuildable')
  if (green.receipt.passed + green.receipt.failed === 0) return reject('no-tests')
  if (!runsAgree(red.receipt.runs) || !runsAgree(green.receipt.runs)) return reject('tests-flaky')
  const redVerdict = receiptVerdict(red.receipt)
  if (redVerdict.passes) return reject('already-passes')
  if (!redVerdict.fails) return reject('tests-flaky')
  if (candidate.paths.every(isTestFile)) return reject('generated-only')
  if (!receiptVerdict(green.receipt).passes) return reject('merged-fails')
  const greenPassed = new Set(green.receipt.passedTests)
  if (!red.receipt.failedTests.every((name) => greenPassed.has(name))) return reject('tests-flaky')

  seenMerged.add(mergedCommit)
  candidate.reason = 'task'
  const subject = candidate.branchSubject
  const task: TaskRecord = {
    id: candidate.id,
    repo: repo.name,
    kind: classifyKind(
      {
        subject,
        paths: candidate.paths,
        addedLines: changeFiles.flatMap((file) => file.added),
      },
      config.kinds,
    ),
    prNumber: candidate.prNumber,
    snapshotCommit,
    mergedCommit,
    mergedAt: candidate.mergedAt,
    subject,
    prompt: '',
    changeFiles,
    grader,
    testIds: [...new Set([...green.receipt.passedTests, ...green.receipt.failedTests])],
    graderAuthor: { kind: repo.graderAuthorKind, ref: candidate.authorEmail },
    heldBackPaths: [...candidate.testPaths],
    receipts: { red: red.receipt, green: green.receipt },
    laterFix: null,
    hiddenGrader: null,
    solverWrites: [],
    gradedIn: null,
    appliedChangeSha256: {},
    solvers: [],
    timeCut: null,
    split: null,
  }
  task.prompt = promptFor(task)
  return task
}

/** Hidden graders from fixes merged within seven days that touch the same source files. */
export async function stageLaterFix(ctx: BuildContext): Promise<void> {
  const { config, state } = ctx
  const untilMs = windowEnd(config)
  for (const repo of config.repos) {
    const cache = requireCache(ctx, repo)
    const merges = listMerges(cache, repo)
    for (const task of state.tasks.filter((candidate) => candidate.repo === repo.name)) {
      if (task.laterFix !== null) continue
      const fixes = findLaterFixes(cache, task, merges, {
        untilMs,
        generatedOnly: config.generatedOnly,
      })
      for (const fix of fixes) {
        const built = await buildLaterFix(cache, repo, task, fix, {
          workRoot: join(ctx.workRoot, 'runs'),
          machine: receiptMachine(config),
        })
        if (built) {
          task.laterFix = built.laterFix
          task.hiddenGrader = built.grader
          task.prompt = promptFor(task)
          saveState(ctx)
          break
        }
      }
    }
  }
  saveState(ctx)
}

/** Each task's solver repository, cut at its snapshot, and canaries planted and probed. */
export function stageTimeCut(ctx: BuildContext): void {
  const { config, state } = ctx
  for (const task of state.tasks) {
    const repo = repoNamed(config, task.repo)
    const dest = solverRepoPath(ctx, task.id)
    removeDirectory(dest)
    const cut = cutTaskRepo(
      requireCache(ctx, repo),
      repo.defaultBranch,
      task.snapshotCommit,
      dest,
      task.heldBackPaths,
    )
    const context = solverContext(task.prompt, dest)
    const probed = probeCanaries(
      context,
      plantCanaries(config.stores.root, cut.baseTime),
      config.stores.root,
    )
    const vacuous = probed.find((canary) => !canary.inStore)
    if (vacuous) throw new Error(`the ${vacuous.store} canary for ${task.id} is not in its store`)
    const leaked = probed.find((canary) => canary.hits > 0)
    if (leaked)
      throw new Error(`the ${leaked.store} canary reached the solver context of ${task.id}`)
    task.timeCut = {
      baseTime: cut.baseTime,
      latestObjectTime: cut.latestObjectTime,
      solverCommit: cut.runCommit,
      canaries: probed,
    }
    saveState(ctx)
  }
}

function requireTimeCut(task: TaskRecord): NonNullable<TaskRecord['timeCut']> {
  if (task.timeCut === null) throw new Error(`task ${task.id} has no time cut`)
  return task.timeCut
}

/** Every grader path of a task: its own tests and its later fix's. */
const graderPathsOf = (task: TaskRecord): Set<string> =>
  new Set([...task.grader.paths, ...(task.hiddenGrader?.paths ?? [])])

/**
 * Paths a solver's change may not carry into its grade: the graders, the
 * lockfile (the environment is the snapshot's) and the gate's declared
 * configuration.
 */
function guardedPaths(repo: RealWorkRepo, graderPaths: ReadonlySet<string>) {
  const lockfile = repo.gate?.lockfile ?? 'package-lock.json'
  const configPaths = repo.gate?.configPaths ?? []
  return (path: string): boolean =>
    graderPaths.has(path) || path === lockfile || matchesDeclaredPath(path, configPaths)
}

/** The tests a solver cell must pass and run: the later fix's on a later-fix task. */
function cellExpectation(task: TaskRecord): CellExpectation {
  if (task.laterFix === null) {
    return { redFailing: task.receipts.red.failedTests, testIds: task.testIds }
  }
  const snapshot = task.laterFix.receipts.snapshot
  if (snapshot === undefined) {
    throw new Error(`the later fix of ${task.id} has no snapshot receipt; rerun the laterfix stage`)
  }
  return { redFailing: snapshot.failedTests, testIds: task.laterFix.hiddenGrader.testIds }
}

/**
 * The oracle, null and middle-model cells. Each solver works on its own
 * checkout; its change is committed and graded on a second clean clone.
 */
export async function stageSolve(ctx: BuildContext): Promise<void> {
  const { config, state } = ctx
  state.spreadCells = []
  const identity = middleIdentity(config.middleModel)
  state.middle = identity
  const middle = middleSolver(config.middleModel)
  for (const task of state.tasks) {
    const repo = repoNamed(config, task.repo)
    const timeCut = requireTimeCut(task)
    const source = solverRepoPath(ctx, task.id)
    const workdir = ensureRunClone(source, runPath(ctx, `${task.id}-solve`))
    const gradeDir = ensureRunClone(source, runPath(ctx, `${task.id}-grade`))
    const graderPaths = graderPathsOf(task)
    const shared: Omit<SolverCellRun, 'solver'> = {
      repo,
      grader: task.hiddenGrader ?? task.grader,
      expect: cellExpectation(task),
      guarded: guardedPaths(repo, graderPaths),
    }
    const writes = new Set<string>()
    const applied: Record<string, LedgerHash> = {}
    try {
      for (const run of [
        { ...shared, name: 'oracle', solver: oracleSolver(task.changeFiles, graderPaths) },
        { ...shared, name: 'null', solver: nullSolver },
        { ...shared, name: 'middle', solver: middle, protocolSha256: identity.protocolSha256 },
      ] satisfies Array<Parameters<typeof runSolverCell>[2]>) {
        const {
          cell: graded,
          wrote,
          change,
        } = await runSolverCell(
          { workdir, gradeDir },
          { id: task.id, prompt: task.prompt, solverSnapshot: timeCut.solverCommit },
          run,
        )
        state.spreadCells.push(graded)
        applied[run.name] = change.sha256
        for (const path of wrote) writes.add(path)
      }
    } finally {
      removeDirectory(workdir)
      removeDirectory(gradeDir)
    }
    task.solvers = [config.middleModel.name]
    task.solverWrites = [...writes].sort(compareCodeUnits)
    task.gradedIn = 'fresh-clone'
    task.appliedChangeSha256 = applied
    saveState(ctx)
  }
}

/**
 * The change a task's grader should accept: the merged change, and on a
 * later-fix task, whose grader the merged change fails, the merged change with
 * the fix's own diff applied. `probeGrader` checks that the grader does, so a
 * diff that no longer applies ends as `unproven` there.
 */
function acceptedChange(cache: string, task: TaskRecord): ChangeFileContent[] {
  if (task.laterFix === null) return task.changeFiles
  const { fixCommit } = task.laterFix
  const fix = { from: `${fixCommit}^1`, to: fixCommit }
  const fixed = applyChangeOnto(cache, fix, task.mergedCommit)
  if (fixed === null) return task.changeFiles
  return changedFiles(cache, task.snapshotCommit, fixed).map(({ path }) => ({
    path,
    content: blobContent(cache, fixed, path),
  }))
}

/**
 * The grader probe on each selected task the configured model has not yet
 * probed `attempts` times. Every probe is kept under its model's identity, so
 * a stopped stage resumes, a repeat needs no edit of the state, and a release
 * built before the probe existed can be probed without repeating other stages.
 */
export async function stageProbe(ctx: BuildContext): Promise<void> {
  const { config, state } = ctx
  if (config.graderProbe === undefined) return
  const { model, attempts } = config.graderProbe
  const ids = config.graderProbe.tasks ?? state.tasks.map((task) => task.id)
  const identity = middleIdentity(model)
  const identityKey = hashCanonical(identity)
  for (const id of ids) {
    const task = state.tasks.find((candidate) => candidate.id === id)
    if (task === undefined) throw new Error(`graderProbe names ${id}, which is not a task`)
    const probes = task.graderProbes ?? []
    const made = probes.filter((probe) => hashCanonical(probe.identity) === identityKey).length
    const repo = repoNamed(config, task.repo)
    const source = solverRepoPath(ctx, task.id)
    const graderPaths = graderPathsOf(task)
    const dirs = {
      workdir: runPath(ctx, `${task.id}-probe`),
      gradeDir: runPath(ctx, `${task.id}-probe-grade`),
      startDir: runPath(ctx, `${task.id}-probe-start`),
      receipts: runPath(ctx, `${task.id}-probe-receipt`),
    }
    for (let attempt = made; attempt < attempts; attempt++) {
      try {
        // A stopped probe may have left clones that hold the finished change.
        for (const dir of Object.values(dirs)) removeDirectory(dir)
        ensureRunClone(source, dirs.workdir)
        ensureRunClone(source, dirs.gradeDir)
        probes.push(
          await probeGrader(dirs, task, {
            repo,
            grader: task.hiddenGrader ?? task.grader,
            expect: cellExpectation(task),
            guarded: guardedPaths(repo, graderPaths),
            solverSnapshot: requireTimeCut(task).solverCommit,
            accepted: acceptedChange(requireCache(ctx, repo), task),
            model: middleSolver(model),
            identity,
            generatedOnly: config.generatedOnly,
            machine: receiptMachine(config),
          }),
        )
      } finally {
        for (const dir of Object.values(dirs)) removeDirectory(dir)
      }
      task.graderProbes = probes
      saveState(ctx)
    }
  }
}

/** The notes-only control on every task; a task it solves is dropped as `answer-in-notes`. */
export async function stageRetrieval(ctx: BuildContext): Promise<void> {
  const { config, state } = ctx
  state.retrievalCells = []
  const solver = retrievalSolver(config.retrieval, config.stores.root)
  const answered = new Set<string>()
  for (const task of state.tasks) {
    const timeCut = requireTimeCut(task)
    const repo = repoNamed(config, task.repo)
    const source = solverRepoPath(ctx, task.id)
    const workdir = ensureRunClone(source, runPath(ctx, `${task.id}-retrieval`))
    const gradeDir = ensureRunClone(source, runPath(ctx, `${task.id}-retrieval-grade`))
    try {
      const { pass, report } = await gradeSolver(
        { workdir, gradeDir },
        { prompt: task.prompt, solverSnapshot: timeCut.solverCommit },
        {
          repo,
          grader: task.grader,
          expect: { redFailing: task.receipts.red.failedTests, testIds: task.testIds },
          solver,
          guarded: guardedPaths(repo, graderPathsOf(task)),
        },
      )
      state.retrievalCells.push({
        task: task.id,
        pass,
        runId: randomUUID(),
        tools: report.tools ?? [],
      })
      if (pass) answered.add(task.id)
    } finally {
      removeDirectory(workdir)
      removeDirectory(gradeDir)
    }
  }
  for (const candidate of state.candidates) {
    if (answered.has(candidate.id)) candidate.reason = 'answer-in-notes'
  }
  state.tasks = state.tasks.filter((task) => !answered.has(task.id))
  saveState(ctx)
}

/**
 * Red and green rerun for a sample of tasks, recorded under the configured
 * auditor. The builder cannot verify who invoked it, so a rerun is independent
 * only when the auditor runs this stage: the builder runs `seal`, the auditor
 * runs `report`.
 */
export async function stageAudit(ctx: BuildContext): Promise<void> {
  const { config, state } = ctx
  const count = config.audit.count ?? Math.max(3, Math.ceil(state.tasks.length / 10))
  const sample = [...state.tasks].sort((a, b) => compareCodeUnits(a.id, b.id)).slice(0, count)
  state.auditReruns = []
  for (const task of sample) {
    const repo = repoNamed(config, task.repo)
    const workdir = ensureRunClone(requireCache(ctx, repo), runPath(ctx, `${task.id}-audit`))
    try {
      const run = { repo, snapshot: task.snapshotCommit, grader: task.grader }
      const red = await gradedRun(workdir, { ...run, applied: null })
      const green = await gradedRun(workdir, { ...run, applied: task.mergedCommit })
      state.auditReruns.push({
        task: task.id,
        by: config.audit.agent,
        redExit: red.exitCode,
        greenExit: green.exitCode,
      })
    } finally {
      removeDirectory(workdir)
    }
  }
  saveState(ctx)
}

export function stageSeal(ctx: BuildContext): void {
  const { config, state } = ctx
  const prior =
    config.seal.priorRelease === undefined ? null : readPriorRelease(config.seal.priorRelease)
  const sealed = sealSplits(state.tasks, config.seal, prior)
  for (const task of state.tasks) task.split = sealed.splits.get(task.id) ?? null
  state.seal = {
    testSetSha256: sealed.testSetSha256,
    testIds: sealed.testIds,
    sealedAt: new Date().toISOString(),
    method: sealed.method,
    prior: sealed.prior,
    promoted: sealed.promoted,
  }
  saveState(ctx)
}

export function stageReport(ctx: BuildContext, builder: BuilderIdentity): void {
  writeReport(ctx.config, ctx.state, {
    builtAt: ctx.config.builtAt ?? new Date().toISOString(),
    builder,
  })
}
