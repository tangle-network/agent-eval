/**
 * The real-work builder end to end: invented git repositories go through the
 * one command `agent-eval real-work build <config>` as a child process, and the
 * delivered pages are checked against the builder's own output contract. The
 * test asserts what the builder promises about every task and candidate, never
 * a product's scale targets.
 *
 * The command runs from source through tsx. `REAL_WORK_CLI=dist/cli.js` runs the
 * built binary instead, after `pnpm build`.
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hashCanonical } from '../src/ledger-core/index'
import {
  daysAgo,
  git,
  gridScoresRepo,
  opsIncidentsRepo,
  storesDirectory,
  widgetRepo,
} from './fixtures/real-work/repos'

const REPO_ROOT = resolve(__dirname, '..')
const FIXTURES = join(REPO_ROOT, 'tests', 'fixtures', 'real-work')
const BUILD_TIMEOUT_MS = 15 * 60_000
const DAY_MS = 86_400_000

const REASONS = [
  'task',
  'no-tests',
  'tests-flaky',
  'already-passes',
  'no-gate',
  'env-unbuildable',
  'merged-fails',
  'answer-in-notes',
  'too-large',
  'generated-only',
  'duplicate',
]

interface Receipt {
  snapshotCommit: string
  appliedCommit: string | null
  graderSha256: string
  exitCode: number
  passed: number
  failed: number
  failedTests: string[]
  passedTests: string[]
  host: { kind: string; id: string; runId: string }
  runs: Array<{ exitCode: number; failedTests: string[] }>
  receiptDigest: string
  [field: string]: unknown
}

interface TaskPage {
  id: string
  repo: string
  kind: string
  family: string
  snapshotCommit: string
  mergedParent: string
  mergedCommit: string
  mergedAt: string
  builderCommit: string
  prompt: string
  split: string
  heldBack: { paths: string[]; inSnapshot: boolean }
  grader: { command: string; paths: string[]; testIds: string[]; sha256: string }
  graderIntegrity: { mountedReadOnly: boolean; solverWrites: string[] }
  environment: {
    builds: Array<{ buildId: string; exitCode: number; treeDigest: string; imageDigest: string }>
  }
  timeCut: {
    baseTime: string
    latestObjectTime: string
    fullHistory: boolean
    canaries: Array<{
      store: string
      token: string
      plantedAt: string
      probeQueries: number
      hits: number
    }>
  }
  receipts: { red: Receipt; green: Receipt }
  laterFix?: {
    fixCommit: string
    fixMergedAt: string
    touchedPaths: string[]
    hiddenGrader: { paths: string[]; testIds: string[]; sha256: string; author: { kind: string } }
    receipts: { merged: Receipt; fix: Receipt }
  }
}

const sha256 = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`

/** A receipt's digest, recomputed from its JSON with the package's canonical encoder. */
const recomputedDigest = (receipt: Receipt): string => {
  const { receiptDigest: _digest, ...rest } = receipt
  return hashCanonical(rest)
}

const CLI = process.env.REAL_WORK_CLI
  ? [process.env.REAL_WORK_CLI]
  : ['--import', 'tsx', 'src/cli.ts']

const runBuilder = (stage: string, configPath: string) =>
  spawnSync(process.execPath, [...CLI, 'real-work', stage, configPath], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: BUILD_TIMEOUT_MS,
  })

describe('agent-eval real-work build over invented repositories', () => {
  let root: string
  let outDir: string
  let configPath: string
  let config: Record<string, unknown>
  let repos: Record<string, { dir: string; name: string }>
  let manifest: Record<string, any>
  let candidates: Array<{
    id: string
    repo: string
    mergedCommit: string
    mergedAt: string
    reason: string
  }>
  let tasks: TaskPage[]
  let spread: {
    cells: Array<{
      task: string
      solver: string
      pass: boolean
      tokens: number
      tokensSource: string
    }>
  }
  let retrieval: { cells: Array<{ task: string; pass: boolean; tools: string[] }> }
  let buildOutput: string

  const readPage = <T>(path: string): T => JSON.parse(readFileSync(join(outDir, path), 'utf8')) as T
  const task = (id: string): TaskPage => {
    const found = tasks.find((page) => page.id === id)
    if (!found) throw new Error(`no task ${id}`)
    return found
  }
  const repoDir = (name: string): string => {
    const found = Object.values(repos).find((repo) => repo.name === name)
    if (!found) throw new Error(`no fixture repository ${name}`)
    return found.dir
  }

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'real-work-e2e-'))
    outDir = join(root, 'out')
    repos = {
      widget: widgetRepo(root),
      grid: gridScoresRepo(root),
      incidents: opsIncidentsRepo(root),
    }
    const repoConfig = (repo: { dir: string; name: string }, runner: string) => ({
      name: repo.name,
      url: repo.dir,
      defaultBranch: 'main',
      runner,
      image: 'node:22-fixture',
      gate: { command: 'node test/run.mjs', mode: 'argv', lockfile: 'package-lock.json' },
      build: { command: 'node scripts/build.mjs', outputs: ['dist'] },
    })
    config = {
      repos: [
        repoConfig(repos.widget!, 'jest'),
        repoConfig(repos.grid!, 'jest'),
        repoConfig(repos.incidents!, 'tap'),
      ],
      windowDays: 90,
      outDir,
      kinds: [
        { kind: 'incident', linePattern: '\\b(incident|outage|postmortem)\\b' },
        { kind: 'evaluator', pathSegments: ['check', 'checks', 'judge*', 'calibrat*'] },
      ],
      seal: { minTest: 2, maxTestShare: 0.4, minPerRepo: 2 },
      middleModel: {
        name: 'fixture-overfit-solver',
        command: `node ${join(FIXTURES, 'overfit-solver.mjs')}`,
      },
      retrieval: { command: `node ${join(FIXTURES, 'notes-solver.mjs')}` },
      audit: { agent: 'fixture-auditor', count: 3 },
      builderAgent: 'fixture-builder',
      host: { id: 'fixture-host' },
      stores: { root: storesDirectory(root) },
    }
    configPath = join(root, 'config.json')
    writeFileSync(configPath, JSON.stringify(config, null, 2))

    const build = runBuilder('build', configPath)
    buildOutput = `${build.stdout}\n${build.stderr}`
    expect(build.status, buildOutput).toBe(0)
    manifest = readPage('manifest.json')
    candidates = readPage('candidates.json')
    tasks = (manifest.tasks as string[]).map((id) =>
      readPage<TaskPage>(join('tasks', `${id}.json`)),
    )
    spread = readPage('spread.json')
    retrieval = readPage('retrieval.json')
  }, BUILD_TIMEOUT_MS)

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true })
  })

  it('gives every candidate a task or a rejection reason', () => {
    expect(buildOutput).toContain(`wrote the report to ${outDir}: 10 tasks of 14 candidates`)
    expect(candidates.every((candidate) => REASONS.includes(candidate.reason))).toBe(true)
    for (const [repo, count] of Object.entries(manifest.census as Record<string, number>)) {
      expect(candidates.filter((candidate) => candidate.repo === repo)).toHaveLength(count)
    }
    expect(manifest.census).toEqual({
      'fixture-owner/widget-lib': 10,
      'fixture-owner/grid-scores': 2,
      'fixture-owner/ops-incidents': 2,
    })
    expect(
      candidates
        .filter((candidate) => candidate.reason === 'task')
        .map((candidate) => candidate.id),
    ).toEqual(manifest.tasks)
    const reasonOf = Object.fromEntries(
      candidates.map((candidate) => [candidate.id, candidate.reason]),
    )
    expect(reasonOf['widget-lib-17']).toBe('already-passes')
    expect(reasonOf['widget-lib-18']).toBe('no-tests')
    expect(reasonOf['widget-lib-19']).toBe('too-large')
    expect(reasonOf['widget-lib-20']).toBe('answer-in-notes')
    expect([...manifest.tasks].sort()).toEqual([
      'grid-scores-21',
      'grid-scores-22',
      'ops-incidents-31',
      'ops-incidents-32',
      'widget-lib-11',
      'widget-lib-12',
      'widget-lib-13',
      'widget-lib-14',
      'widget-lib-15',
      'widget-lib-16',
    ])
    const byReason: Record<string, number> = {}
    for (const candidate of candidates)
      byReason[candidate.reason] = (byReason[candidate.reason] ?? 0) + 1
    expect(readPage('yield.json')).toEqual({
      candidates: candidates.length,
      tasks: tasks.length,
      yield: Math.round((tasks.length / candidates.length) * 1e4) / 1e4,
      byReason,
    })
  })

  it('records red failing and green passing over three agreeing runs, with digests that recompute', () => {
    for (const page of tasks) {
      const { red, green } = page.receipts
      for (const [receipt, applied] of [
        [red, null],
        [green, page.mergedCommit],
      ] as const) {
        expect(receipt.snapshotCommit).toBe(page.snapshotCommit)
        expect(receipt.appliedCommit).toBe(applied)
        expect(receipt.graderSha256).toBe(page.grader.sha256)
        expect(receipt.host).toMatchObject({ kind: 'local', id: 'fixture-host' })
        expect(receipt.runs).toHaveLength(3)
        const verdicts = new Set(
          receipt.runs.map((run) => `${run.exitCode}:${[...run.failedTests].sort().join('|')}`),
        )
        expect(verdicts.size, `${page.id} runs agree`).toBe(1)
        expect(recomputedDigest(receipt), `${page.id} receipt digest`).toBe(receipt.receiptDigest)
      }
      expect(red.exitCode, page.id).not.toBe(0)
      expect(red.failed).toBeGreaterThan(0)
      expect(green.exitCode, page.id).toBe(0)
      expect(green.failed).toBe(0)
      expect(green.passed).toBeGreaterThan(0)
      for (const name of red.failedTests) {
        expect(green.passedTests).toContain(name)
        expect(page.grader.testIds).toContain(name)
      }
      expect(red.host.runId).not.toBe(green.host.runId)
      expect(page.mergedParent).toBe(page.snapshotCommit)
      expect(page.grader.paths).toEqual(page.heldBack.paths)
      const [first, second] = page.environment.builds
      expect(first?.buildId).not.toBe(second?.buildId)
      expect(first?.treeDigest).toBe(second?.treeDigest)
      expect(first?.imageDigest).toBe(second?.imageDigest)
    }
    // An edited receipt no longer matches its digest.
    const edited = { ...task('widget-lib-11').receipts.red, passed: 99 }
    expect(recomputedDigest(edited)).not.toBe(edited.receiptDigest)
    // The TAP repository's per-test names reached its receipts.
    expect(task('ops-incidents-31').receipts.red.failedTests).toContain(
      'tests/recovery-1.test.js > restores order',
    )
  })

  it('classifies kinds from the change and the caller-defined rules', () => {
    const kinds = Object.fromEntries(tasks.map((page) => [page.id, page.kind]))
    expect(kinds).toEqual({
      'widget-lib-11': 'fix',
      'widget-lib-12': 'fix',
      'widget-lib-13': 'feature',
      'widget-lib-14': 'feature',
      'widget-lib-15': 'feature',
      'widget-lib-16': 'fix',
      'grid-scores-21': 'evaluator',
      'grid-scores-22': 'evaluator',
      'ops-incidents-31': 'incident',
      'ops-incidents-32': 'incident',
    })
    for (const page of tasks) expect(page.family).toBe(`${page.repo}/${page.kind}`)
  })

  it('detects the later fix and grades the shipped change by its tests', () => {
    const withFix = tasks.filter((page) => page.laterFix)
    expect(withFix.map((page) => page.id)).toEqual(['widget-lib-15'])
    const page = task('widget-lib-15')
    const laterFix = page.laterFix!
    const fixMerge = candidates.find((candidate) => candidate.id === 'widget-lib-16')!
    expect(laterFix.fixCommit).toBe(fixMerge.mergedCommit)
    expect(laterFix.fixMergedAt).toBe(fixMerge.mergedAt)
    const after = Date.parse(laterFix.fixMergedAt) - Date.parse(page.mergedAt)
    expect(after).toBeGreaterThan(0)
    expect(after).toBeLessThanOrEqual(7 * DAY_MS)
    expect(laterFix.touchedPaths).toContain('src/widget.js')
    expect(laterFix.hiddenGrader.paths).toEqual(['tests/regress.test.js'])
    expect(laterFix.hiddenGrader.author.kind).toBe('fix-change')
    const { merged, fix } = laterFix.receipts
    expect(merged.appliedCommit).toBe(page.mergedCommit)
    expect(merged.exitCode).not.toBe(0)
    expect(merged.failed).toBeGreaterThan(0)
    expect(fix.appliedCommit).toBe(laterFix.fixCommit)
    expect(fix.exitCode).toBe(0)
    for (const receipt of [merged, fix]) {
      expect(receipt.graderSha256).toBe(laterFix.hiddenGrader.sha256)
      expect(recomputedDigest(receipt)).toBe(receipt.receiptDigest)
    }
    const oracle = (id: string) =>
      spread.cells.find((cell) => cell.task === id && cell.solver === 'oracle')?.pass
    expect(oracle('widget-lib-15')).toBe(false)
    for (const other of tasks.filter((candidate) => !candidate.laterFix)) {
      expect(oracle(other.id), `${other.id} oracle`).toBe(true)
    }
    for (const page of tasks) {
      const nullCell = spread.cells.find((cell) => cell.task === page.id && cell.solver === 'null')
      expect(nullCell?.pass, `${page.id} null`).toBe(false)
      expect(spread.cells.filter((cell) => cell.task === page.id)).toHaveLength(3)
    }
    expect(
      spread.cells.every((cell) => ['reported', 'estimated'].includes(cell.tokensSource)),
    ).toBe(true)
    expect(spread.cells.find((cell) => cell.solver === 'middle')?.tokensSource).toBe('reported')
  })

  it('cuts each solver repository at its base with no later object, held-back test or canary', () => {
    for (const page of tasks) {
      const source = repoDir(page.repo)
      const baseTime = git(
        source,
        ['show', '-s', '--pretty=format:%cI', page.snapshotCommit],
        daysAgo(0),
      ).trim()
      expect(page.timeCut.baseTime).toBe(baseTime)
      expect(page.timeCut.fullHistory).toBe(false)
      expect(Date.parse(page.timeCut.latestObjectTime)).toBeLessThanOrEqual(Date.parse(baseTime))
      expect(Date.parse(baseTime)).toBeLessThan(Date.parse(page.mergedAt))
      expect(page.heldBack.inSnapshot).toBe(false)

      const solverRepo = join(outDir, '.work', 'solver-repos', page.id)
      const reachable = git(solverRepo, ['rev-list', '--all', 'HEAD'], daysAgo(0))
        .trim()
        .split('\n')
      expect(reachable, `${page.id} has one commit`).toHaveLength(1)
      const objects = git(
        solverRepo,
        ['cat-file', '--batch-all-objects', '--batch-check=%(objectname) %(objecttype)'],
        daysAgo(0),
      )
        .trim()
        .split('\n')
        .map((line) => line.split(' ') as [string, string])
      const ids = new Set(objects.map(([id]) => id))
      expect(ids.has(page.snapshotCommit), `${page.id} keeps no original snapshot`).toBe(false)
      expect(ids.has(page.mergedCommit), `${page.id} keeps no merged commit`).toBe(false)
      for (const path of page.heldBack.paths) {
        const blob = git(source, ['rev-parse', `${page.mergedCommit}:${path}`], daysAgo(0)).trim()
        expect(ids.has(blob), `${page.id} keeps no held-back blob ${path}`).toBe(false)
        expect(existsSync(join(solverRepo, path))).toBe(false)
      }
      const tokens = page.timeCut.canaries.map((canary) => canary.token)
      for (const [id, type] of objects) {
        const content = git(solverRepo, ['cat-file', '-p', id], daysAgo(0))
        if (type === 'commit') {
          const time = git(solverRepo, ['show', '-s', '--pretty=format:%cI', id], daysAgo(0)).trim()
          expect(Date.parse(time)).toBeLessThanOrEqual(Date.parse(baseTime))
        }
        for (const token of tokens) expect(content.includes(token)).toBe(false)
      }
      expect(page.timeCut.canaries.map((canary) => canary.store).sort()).toEqual([
        'docs',
        'history',
        'knowledge',
        'memory',
      ])
      for (const canary of page.timeCut.canaries) {
        expect(Date.parse(canary.plantedAt)).toBeGreaterThan(Date.parse(baseTime))
        expect(canary.hits).toBe(0)
        expect(canary.probeQueries).toBeGreaterThan(0)
        expect(page.prompt.includes(canary.token)).toBe(false)
      }
      const guarded = new Set([...page.grader.paths, ...(page.laterFix?.hiddenGrader.paths ?? [])])
      expect(page.graderIntegrity.mountedReadOnly).toBe(true)
      expect(page.graderIntegrity.solverWrites.filter((path) => guarded.has(path))).toEqual([])
    }
    expect(readdirSync(join(outDir, '.work', 'runs'))).toEqual([])
  })

  it('drops a task whose answer the notes-only solver found as answer-in-notes', () => {
    expect(existsSync(join(outDir, 'tasks', 'widget-lib-20.json'))).toBe(false)
    expect(manifest.tasks).not.toContain('widget-lib-20')
    const cell = retrieval.cells.find((candidate) => candidate.task === 'widget-lib-20')
    expect(cell?.pass).toBe(true)
    expect(cell?.tools).toEqual(['qmd', 'knowledge', 'search'])
    for (const page of tasks) {
      expect(retrieval.cells.find((candidate) => candidate.task === page.id)?.pass, page.id).toBe(
        false,
      )
    }
  })

  it('names the builder that ran and seals the test split', () => {
    const head = git(REPO_ROOT, ['rev-parse', 'HEAD'], daysAgo(0)).trim()
    expect(manifest.builder).toEqual({
      repo: 'tangle-network/agent-eval',
      commit: head,
      path: 'src/real-work/',
      command: `agent-eval real-work build ${configPath}`,
    })
    expect(manifest.agents).toEqual(['fixture-builder', 'fixture-overfit-solver'])
    expect(manifest.audit.reruns).toHaveLength(3)
    for (const rerun of manifest.audit.reruns as Array<{
      by: string
      redExit: number
      greenExit: number
    }>) {
      expect(rerun.by).toBe('fixture-auditor')
      expect(rerun.redExit).not.toBe(0)
      expect(rerun.greenExit).toBe(0)
    }
    for (const page of tasks) expect(page.builderCommit).toBe(head)
    const testIds = tasks
      .filter((page) => page.split === 'test')
      .map((page) => page.id)
      .sort()
    expect(manifest.seal.testSetSha256).toBe(sha256(testIds.join('\n')))
    expect(testIds.length).toBeGreaterThanOrEqual(2)
    expect(testIds.length).toBeLessThanOrEqual(Math.floor(tasks.length * 0.4))
    expect(tasks.some((page) => page.split === 'train')).toBe(true)
    expect(tasks.some((page) => page.split === 'selection')).toBe(true)
    for (const repo of [
      'fixture-owner/widget-lib',
      'fixture-owner/grid-scores',
      'fixture-owner/ops-incidents',
    ]) {
      expect(
        tasks.some((page) => page.repo === repo && page.split === 'test'),
        repo,
      ).toBe(true)
    }
  })

  it('resumes an interrupted grade from its checkpoint, one batch at a time', () => {
    const statePath = join(outDir, '.work', 'state.json')
    const state = JSON.parse(readFileSync(statePath, 'utf8'))
    const taskCount = state.tasks.length as number
    const regraded = (state.tasks as Array<{ id: string }>).slice(0, 2).map((entry) => entry.id)
    state.tasks = state.tasks.filter((entry: { id: string }) => !regraded.includes(entry.id))
    for (const candidate of state.candidates) {
      if (regraded.includes(candidate.id)) candidate.reason = 'pending'
    }
    state.stagesRun = ['census', 'build-env']
    writeFileSync(statePath, JSON.stringify(state))
    writeFileSync(configPath, JSON.stringify({ ...config, gradeBatchSize: 1 }))

    const paused = runBuilder('grade', configPath)
    expect(paused.status, paused.stderr).toBe(0)
    expect(paused.stdout).toContain('stage census already complete')
    expect(paused.stdout).toContain('stage build-env already complete')
    expect(paused.stdout).toContain('stage grade paused after 1 candidates')
    const partial = JSON.parse(readFileSync(statePath, 'utf8'))
    expect(partial.tasks).toHaveLength(taskCount - 1)
    expect(
      partial.candidates.filter(
        (candidate: { id: string; reason: string }) =>
          regraded.includes(candidate.id) && candidate.reason === 'task',
      ),
    ).toHaveLength(1)
    expect(partial.stagesRun).not.toContain('grade')

    const finished = runBuilder('grade', configPath)
    expect(finished.status, finished.stderr).toBe(0)
    const restored = JSON.parse(readFileSync(statePath, 'utf8'))
    expect(restored.tasks).toHaveLength(taskCount)
    for (const id of regraded) {
      expect(
        restored.candidates.find((candidate: { id: string }) => candidate.id === id).reason,
      ).toBe('task')
    }
    expect(restored.stagesRun).toContain('grade')
  })
})
