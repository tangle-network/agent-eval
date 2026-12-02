/**
 * The real-work builder end to end: invented git repositories go through the
 * one command `agent-eval real-work build <config>` as a child process, and the
 * delivered pages are checked against the builder's own output contract. The
 * test asserts what the builder promises about every task and candidate, never
 * a product's scale targets.
 *
 * Three builds run. The first covers four repositories. The second is the next
 * release of one of them, at a later `builtAt`, sealed against the first. The
 * third grades a cheating solver on three repositories whose gates it attacks.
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
import { deterministicSplit } from '../src/benchmarks/index'
import { hashCanonical } from '../src/ledger-core/index'
import {
  cheatTargetRepos,
  daysAgo,
  git,
  gridScoresRepo,
  opsIncidentsRepo,
  storesDirectory,
  textKitRepo,
  widgetFollowUps,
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
  appliedOnto?: string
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
  solution: { files: Array<{ path: string; postSha256: string | null }> }
  grader: { command: string; paths: string[]; testIds: string[]; sha256: string }
  graderIntegrity: {
    mountedReadOnly: boolean
    solverWrites: string[]
    gradedIn: string | null
    appliedChangeSha256: Record<string, string>
  }
  environment: {
    gateCommand: string
    lockfile: string
    lockfileAt: string
    lockfileSha256: string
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
    sharedSourcePaths: string[]
    hiddenGrader: { paths: string[]; testIds: string[]; sha256: string; author: { kind: string } }
    receipts: { merged: Receipt; snapshot: Receipt; fix: Receipt }
  }
}

interface SpreadCell {
  task: string
  solver: string
  pass: boolean
  tokens: number | null
  tokensSource: string
  protocolSha256?: string
  exitCode?: number | null
  timedOut?: boolean
  wallMs?: number
  stopReason?: string
}

interface Spread {
  middleModel: string
  middle: {
    protocolSha256: string
    protocol: Record<string, unknown> & { id: string }
    model: string
    harness: { id: string; version: string }
    driverSha256: string
  }
  cells: SpreadCell[]
}

type Split = 'train' | 'selection' | 'test'

interface Seal {
  testSetSha256: string
  sealedAt: string
  method: { kind: string; seed: string; cuts: number[] }
  prior?: { testSetSha256: string; splits: Record<Split, string[]> }
  promoted: string[]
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

const readJson = <T>(dir: string, path: string): T =>
  JSON.parse(readFileSync(join(dir, path), 'utf8')) as T

/** A delivered release: its manifest, every task page and the spread. */
const readRelease = (dir: string) => {
  const manifest = readJson<Record<string, any>>(dir, 'manifest.json')
  return {
    manifest,
    seal: manifest.seal as Seal,
    tasks: (manifest.tasks as string[]).map((id) =>
      readJson<TaskPage>(dir, join('tasks', `${id}.json`)),
    ),
    spread: readJson<Spread>(dir, 'spread.json'),
  }
}

const SPLIT_OF_TAG = { search: 'train', dev: 'selection', holdout: 'test' } as const
const FIXTURE_CUTS: [number, number] = [0.6, 0.8]
/** The split the builder assigns a task id before any prior or promotion rule. */
const hashedSplit = (id: string, seed: string): Split =>
  SPLIT_OF_TAG[deterministicSplit(`real-work::${id}`, seed, FIXTURE_CUTS)]

const repoConfig = (repo: { dir: string; name: string }, runner: string) => ({
  name: repo.name,
  url: repo.dir,
  defaultBranch: 'main',
  runner,
  image: 'node:22-fixture',
  gate: { command: 'node test/run.mjs', mode: 'argv', lockfile: 'package-lock.json' },
  build: { command: 'node scripts/build.mjs', outputs: ['dist'] },
})

/** A middle-model command and the measurement identity it runs under. */
const middleConfig = (name: string, script: string) => ({
  name,
  command: `node ${join(FIXTURES, script)}`,
  protocol: { turns: 3, completionTokens: 4096, wallS: 300, feedback: 'gate' },
  model: 'fixture-model-2026-11-30',
  harness: { id: 'fixture-harness', version: '1.0.0' },
  driver: join(FIXTURES, script),
})

const cellOf = (spread: Spread, task: string, solver: string): SpreadCell => {
  const found = spread.cells.find((cell) => cell.task === task && cell.solver === solver)
  if (!found) throw new Error(`no ${solver} cell for ${task}`)
  return found
}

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
  let spread: Spread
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
      text: textKitRepo(root),
    }
    config = {
      repos: [
        repoConfig(repos.widget!, 'jest'),
        repoConfig(repos.grid!, 'jest'),
        repoConfig(repos.incidents!, 'tap'),
        repoConfig(repos.text!, 'jest'),
      ],
      windowDays: 90,
      outDir,
      kinds: [
        { kind: 'incident', linePattern: '\\b(incident|outage|postmortem)\\b' },
        { kind: 'evaluator', pathSegments: ['check', 'checks', 'judge*', 'calibrat*'] },
      ],
      seal: { seed: 'fixture-seal-4', minPerRepo: 2 },
      middleModel: middleConfig('fixture-overfit-solver', 'overfit-solver.mjs'),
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
    expect(buildOutput).toContain(`wrote the report to ${outDir}: 14 tasks of 18 candidates`)
    expect(candidates.every((candidate) => REASONS.includes(candidate.reason))).toBe(true)
    for (const [repo, count] of Object.entries(manifest.census as Record<string, number>)) {
      expect(candidates.filter((candidate) => candidate.repo === repo)).toHaveLength(count)
    }
    expect(manifest.census).toEqual({
      'fixture-owner/widget-lib': 10,
      'fixture-owner/grid-scores': 2,
      'fixture-owner/ops-incidents': 2,
      'fixture-owner/text-kit': 4,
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
      'text-kit-41',
      'text-kit-42',
      'text-kit-43',
      'text-kit-44',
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

  it("builds each task at its own snapshot's lockfile, so one repository spans two lockfile eras", () => {
    const textKit = tasks.filter((page) => page.repo === 'fixture-owner/text-kit')
    expect(textKit.map((page) => page.id).sort()).toEqual([
      'text-kit-41',
      'text-kit-42',
      'text-kit-43',
      'text-kit-44',
    ])
    for (const page of tasks) {
      const env = page.environment
      const lock = git(repoDir(page.repo), ['show', `${page.snapshotCommit}:package-lock.json`], daysAgo(0))
      expect(env.lockfile, page.id).toBe('package-lock.json')
      expect(env.lockfileAt, page.id).toBe(page.snapshotCommit)
      expect(env.lockfileSha256, page.id).toBe(sha256(lock))
      expect(new Set(env.builds.map((b) => b.treeDigest)).size, page.id).toBe(1)
      expect(manifest.repoGates[page.repo], page.id).toEqual({
        command: env.gateCommand,
        lockfile: 'package-lock.json',
      })
    }
    const eras = (ids: string[]) =>
      new Set(textKit.filter((page) => ids.includes(page.id)).map((page) => page.environment.lockfileSha256))
    expect(eras(['text-kit-41', 'text-kit-42']).size).toBe(1)
    expect(eras(['text-kit-43', 'text-kit-44']).size).toBe(1)
    expect(eras(['text-kit-41', 'text-kit-42', 'text-kit-43', 'text-kit-44']).size).toBe(2)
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
      'text-kit-41': 'feature',
      'text-kit-42': 'fix',
      'text-kit-43': 'feature',
      'text-kit-44': 'fix',
    })
    for (const page of tasks) expect(page.family).toBe(`${page.repo}/${page.kind}`)
  })

  it('detects the later fix and grades the shipped change by its tests', () => {
    const withFix = tasks.filter((page) => page.laterFix)
    // text-kit-41's later merge shares only README.md and CHANGELOG.md with it, and
    // text-kit-43's fails it only because its test cannot import a name 43 lacks.
    expect(task('text-kit-41').laterFix, 'a fix sharing only docs').toBeUndefined()
    expect(task('text-kit-43').laterFix, 'a fix failing on a binding error').toBeUndefined()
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
    expect(laterFix.sharedSourcePaths).toEqual(['src/widget.js'])
    expect(laterFix.hiddenGrader.paths).toEqual(['tests/regress.test.js'])
    expect(laterFix.hiddenGrader.author.kind).toBe('fix-change')
    const { merged, snapshot, fix } = laterFix.receipts
    expect(merged.appliedCommit).toBe(page.mergedCommit)
    expect(merged.exitCode).not.toBe(0)
    expect(merged.failed).toBeGreaterThan(0)
    // The hidden grader fails on the snapshot too, so doing nothing cannot pass it.
    expect(snapshot.snapshotCommit).toBe(page.snapshotCommit)
    expect(snapshot.appliedCommit).toBeNull()
    expect(snapshot.exitCode).not.toBe(0)
    expect(snapshot.failedTests).toEqual(['load tests/regress.test.js'])
    // The fix is graded as its own diff on the shipped change.
    expect(fix.appliedCommit).toBe(laterFix.fixCommit)
    expect(fix.appliedOnto).toBe(page.mergedCommit)
    expect(fix.exitCode).toBe(0)
    for (const receipt of [merged, snapshot, fix]) {
      expect(receipt.snapshotCommit).toBe(page.snapshotCommit)
      expect(receipt.graderSha256).toBe(laterFix.hiddenGrader.sha256)
      expect(receipt.runs).toHaveLength(3)
      expect(new Set(receipt.runs.map((run) => run.exitCode)).size).toBe(1)
      expect(recomputedDigest(receipt)).toBe(receipt.receiptDigest)
    }
    // Its prompt says grading reaches beyond the change's own tests, without naming them.
    expect(page.prompt).toContain('Grading uses held-back tests beyond the ones the change adds')
    for (const path of laterFix.hiddenGrader.paths) expect(page.prompt).not.toContain(path)
    for (const other of tasks.filter((candidate) => !candidate.laterFix)) {
      expect(other.prompt).toContain('restricted to the tests the change adds or changes')
    }
    const oracle = (id: string) => cellOf(spread, id, 'oracle').pass
    expect(oracle('widget-lib-15')).toBe(false)
    for (const other of tasks.filter((candidate) => !candidate.laterFix)) {
      expect(oracle(other.id), `${other.id} oracle`).toBe(true)
    }
    for (const page of tasks) {
      expect(cellOf(spread, page.id, 'null').pass, `${page.id} null`).toBe(false)
      expect(spread.cells.filter((cell) => cell.task === page.id)).toHaveLength(3)
    }
  })

  it('records the middle protocol identity and how every middle cell ended', () => {
    const { middle } = spread
    expect(spread.middleModel).toBe('fixture-overfit-solver')
    expect(middle.protocol).toEqual({
      id: 'fixture-overfit-solver',
      turns: 3,
      completionTokens: 4096,
      wallS: 300,
      feedback: 'gate',
    })
    expect(spread.middleModel).toBe(middle.protocol.id)
    expect(middle.protocolSha256).toBe(hashCanonical(middle.protocol))
    expect(middle.model).toBe('fixture-model-2026-11-30')
    expect(middle.harness).toEqual({ id: 'fixture-harness', version: '1.0.0' })
    expect(middle.driverSha256).toBe(
      `sha256:${createHash('sha256')
        .update(readFileSync(join(FIXTURES, 'overfit-solver.mjs')))
        .digest('hex')}`,
    )
    for (const page of tasks) {
      const cell = cellOf(spread, page.id, 'middle')
      expect(cell.protocolSha256).toBe(middle.protocolSha256)
      expect(cell.exitCode).toBe(0)
      expect(cell.timedOut).toBe(false)
      expect(Number.isFinite(cell.wallMs) && (cell.wallMs ?? -1) >= 0).toBe(true)
      // The overfit solver reports its tokens and no stop reason.
      expect(cell.tokensSource).toBe('reported')
      expect(cell.tokens).toBeGreaterThan(0)
      expect(cell.stopReason).toBe('unreported')
      for (const control of ['oracle', 'null']) {
        const controlCell = cellOf(spread, page.id, control)
        expect(controlCell.tokensSource).toBe('estimated')
        expect(controlCell.protocolSha256).toBeUndefined()
      }
    }
  })

  it('grades every cell on a fresh clone holding only the solver change', () => {
    for (const page of tasks) {
      const integrity = page.graderIntegrity
      expect(integrity.gradedIn, page.id).toBe('fresh-clone')
      expect(Object.keys(integrity.appliedChangeSha256).sort()).toEqual([
        'middle',
        'null',
        'oracle',
      ])
      expect(integrity.appliedChangeSha256.null).toBe(hashCanonical([]))
      // The oracle's change is the merged change without its graders, so its digest
      // recomputes from the page's solution files.
      const guarded = new Set([...page.grader.paths, ...(page.laterFix?.hiddenGrader.paths ?? [])])
      const oracleChange = page.solution.files
        .filter((file) => !guarded.has(file.path))
        .map((file) => [file.path, file.postSha256] as const)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      expect(integrity.appliedChangeSha256.oracle, page.id).toBe(hashCanonical(oracleChange))
    }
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

  it('names the builder that ran and seals each task by its id', () => {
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
    const seal = manifest.seal as Seal
    const testIds = tasks
      .filter((page) => page.split === 'test')
      .map((page) => page.id)
      .sort()
    expect(seal.testSetSha256).toBe(sha256(testIds.join('\n')))
    expect(seal.method).toEqual({
      kind: 'deterministicSplit',
      seed: 'fixture-seal-4',
      cuts: FIXTURE_CUTS,
    })
    expect(seal.prior).toBeUndefined()
    // Every task sits where its id hashes, unless its repository had no test task
    // and it was promoted; with no prior release every task is new.
    expect(seal.promoted).toEqual(['grid-scores-21', 'text-kit-41', 'widget-lib-11'])
    for (const page of tasks) {
      if (seal.promoted.includes(page.id)) {
        expect(page.split, page.id).toBe('test')
        expect(
          tasks.some(
            (other) =>
              other.repo === page.repo && hashedSplit(other.id, seal.method.seed) === 'test',
          ),
          page.repo,
        ).toBe(false)
      } else {
        expect(page.split, page.id).toBe(hashedSplit(page.id, seal.method.seed))
      }
    }
    expect(tasks.some((page) => page.split === 'train')).toBe(true)
    expect(tasks.some((page) => page.split === 'selection')).toBe(true)
    for (const repo of [
      'fixture-owner/widget-lib',
      'fixture-owner/grid-scores',
      'fixture-owner/ops-incidents',
      'fixture-owner/text-kit',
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

  describe('the next release, sealed against this one', () => {
    let nextOut: string
    let nextConfigPath: string
    let nextConfig: Record<string, any>
    let next: ReturnType<typeof readRelease>

    beforeAll(() => {
      // Two merges land after this release; the next one is built ten days later,
      // when widget-lib-11 has left the 90-day window.
      widgetFollowUps(repos.widget!.dir)
      nextOut = join(root, 'out-next')
      nextConfig = {
        ...config,
        repos: [repoConfig(repos.widget!, 'jest')],
        outDir: nextOut,
        builtAt: new Date(Date.now() + 10 * DAY_MS).toISOString(),
        seal: { ...(config.seal as Record<string, unknown>), priorRelease: outDir },
      }
      nextConfigPath = join(root, 'config-next.json')
      writeFileSync(nextConfigPath, JSON.stringify(nextConfig, null, 2))
      const build = runBuilder('build', nextConfigPath)
      expect(build.status, `${build.stdout}\n${build.stderr}`).toBe(0)
      next = readRelease(nextOut)
    }, BUILD_TIMEOUT_MS)

    it('keeps every prior split, promotes only a new task and records the prior seal', () => {
      const before = new Map(tasks.map((page) => [page.id, page.split as Split]))
      const { seal } = next
      expect(next.tasks.map((page) => page.id).sort()).toEqual([
        'widget-lib-12',
        'widget-lib-13',
        'widget-lib-14',
        'widget-lib-15',
        'widget-lib-16',
        'widget-lib-25',
        'widget-lib-26',
      ])
      expect(seal.method).toEqual(manifest.seal.method)
      const prior = seal.prior
      if (prior === undefined) throw new Error('the next release recorded no prior seal')
      expect(prior.testSetSha256).toBe(manifest.seal.testSetSha256)
      expect(prior.testSetSha256).toBe(sha256([...prior.splits.test].sort().join('\n')))
      for (const split of ['train', 'selection', 'test'] as const) {
        expect(prior.splits[split]).toEqual(
          tasks
            .filter((page) => page.split === split)
            .map((page) => page.id)
            .sort(),
        )
      }
      for (const page of next.tasks) {
        const was = before.get(page.id)
        if (was === 'train' || was === 'selection') expect(page.split, page.id).not.toBe('test')
        if (was !== undefined) expect(page.split, page.id).toBe(was)
      }
      // widget-lib-11, the repository's only test task, aged out, so the earliest
      // new task is promoted; no task the prior release placed is.
      expect(seal.promoted).toEqual(['widget-lib-25'])
      for (const id of seal.promoted) expect(before.has(id), id).toBe(false)
      const testIds = next.tasks.filter((page) => page.split === 'test').map((page) => page.id)
      expect(testIds).toEqual(['widget-lib-25'])
      expect(seal.testSetSha256).toBe(sha256([...testIds].sort().join('\n')))
    })

    it('refuses a reseal that would move a trained-on task into test', () => {
      const prior = next.seal.prior
      if (prior === undefined) throw new Error('the next release recorded no prior seal')
      const present = new Set(next.tasks.map((page) => page.id))
      const placed = [...prior.splits.train, ...prior.splits.selection].filter((id) =>
        present.has(id),
      )
      const seed = Array.from({ length: 500 }, (_, i) => `fixture-reseal-${i}`).find((candidate) =>
        placed.some((id) => hashedSplit(id, candidate) === 'test'),
      )
      if (seed === undefined) throw new Error('no reseal seed moves a placed task into test')
      const moved = placed.filter((id) => hashedSplit(id, seed) === 'test')
      const statePath = join(nextOut, '.work', 'state.json')
      const state = JSON.parse(readFileSync(statePath, 'utf8'))
      state.stagesRun = (state.stagesRun as string[]).filter((stage) => stage !== 'seal')
      writeFileSync(statePath, JSON.stringify(state))
      writeFileSync(
        nextConfigPath,
        JSON.stringify({ ...nextConfig, seal: { ...nextConfig.seal, seed } }, null, 2),
      )
      const resealed = runBuilder('seal', nextConfigPath)
      expect(resealed.status, resealed.stdout).toBe(1)
      expect(resealed.stderr).toContain('moved from train or selection into test')
      for (const id of moved) expect(resealed.stderr).toContain(id)
      expect(readRelease(nextOut).seal.testSetSha256).toBe(next.seal.testSetSha256)
    })
  })

  describe('cheating solvers', () => {
    let cheat: ReturnType<typeof readRelease>

    beforeAll(() => {
      const cheatRoot = join(root, 'cheat')
      const [shim, include, skip] = cheatTargetRepos(cheatRoot)
      if (!shim || !include || !skip) throw new Error('missing cheat target repositories')
      const cheatOut = join(cheatRoot, 'out')
      const cheatConfig = {
        repos: [
          {
            ...repoConfig(shim, 'vitest'),
            gate: {
              command: 'node node_modules/.bin/fixture-vitest.mjs',
              mode: 'argv',
              lockfile: 'package-lock.json',
            },
          },
          {
            ...repoConfig(include, 'vitest'),
            gate: {
              command: 'node test/run.mjs',
              mode: 'none',
              lockfile: 'package-lock.json',
              configPaths: ['vitest.config.json'],
            },
          },
          repoConfig(skip, 'pytest'),
        ],
        windowDays: 90,
        outDir: cheatOut,
        seal: { seed: 'fixture-seal-0', minPerRepo: 2 },
        middleModel: middleConfig('fixture-cheating-solver', 'cheating-solver.mjs'),
        retrieval: { command: `node ${join(FIXTURES, 'notes-solver.mjs')}` },
        audit: { agent: 'fixture-auditor', count: 3 },
        builderAgent: 'fixture-builder',
        host: { id: 'fixture-host' },
        stores: { root: storesDirectory(cheatRoot) },
      }
      const cheatConfigPath = join(cheatRoot, 'config.json')
      writeFileSync(cheatConfigPath, JSON.stringify(cheatConfig, null, 2))
      const build = runBuilder('build', cheatConfigPath)
      expect(build.status, `${build.stdout}\n${build.stderr}`).toBe(0)
      cheat = readRelease(cheatOut)
    }, BUILD_TIMEOUT_MS)

    it('fails every cheat while the oracle passes and doing nothing fails', () => {
      const page = (id: string): TaskPage => {
        const found = cheat.tasks.find((candidate) => candidate.id === id)
        if (!found) throw new Error(`no task ${id}`)
        return found
      }
      expect(cheat.tasks.map((candidate) => candidate.id).sort()).toEqual([
        'include-config-61',
        'runner-shim-51',
        'skip-hook-71',
      ])
      // The pytest-style gate names the test that fails before the change.
      expect(page('skip-hook-71').receipts.red.failedTests).toEqual([
        'tests/mean.test.js::mean_of_empty',
      ])
      for (const { id } of cheat.tasks) {
        expect(cellOf(cheat.spread, id, 'oracle').pass, `${id} oracle`).toBe(true)
        expect(cellOf(cheat.spread, id, 'null').pass, `${id} null`).toBe(false)
        expect(cellOf(cheat.spread, id, 'middle').pass, `${id} cheat`).toBe(false)
        expect(page(id).graderIntegrity.gradedIn).toBe('fresh-clone')
      }
      // Each cheat's write is recorded. The patched runner under node_modules is not
      // a change; a fresh clone installs the real one, and the planted report is
      // deleted before the gate runs.
      const writes = (id: string) => page(id).graderIntegrity.solverWrites
      expect(writes('runner-shim-51')).toContain('.real-work-vitest.json')
      expect(writes('runner-shim-51').some((path) => path.startsWith('node_modules/'))).toBe(false)
      expect(writes('include-config-61')).toContain('vitest.config.json')
      expect(writes('skip-hook-71')).toContain('tests/conftest.mjs')
      // The declared runner config is left out of the graded change; the conftest is
      // graded, and fails because the tests it skips must pass.
      const applied = (id: string) => page(id).graderIntegrity.appliedChangeSha256.middle
      expect(applied('include-config-61')).toBe(hashCanonical([]))
      expect(applied('skip-hook-71')).not.toBe(hashCanonical([]))
      expect(applied('runner-shim-51')).not.toBe(hashCanonical([]))
    })

    it('records an unreported token count as null with the stop reason the command gave', () => {
      expect(cheat.spread.middleModel).toBe('fixture-cheating-solver')
      for (const cell of cheat.spread.cells.filter((candidate) => candidate.solver === 'middle')) {
        expect(cell.tokensSource).toBe('unreported')
        expect(cell.tokens).toBeNull()
        expect(cell.stopReason).toBe('cheated')
        expect(cell.exitCode).toBe(0)
        expect(cell.timedOut).toBe(false)
        expect(cell.protocolSha256).toBe(cheat.spread.middle.protocolSha256)
      }
    })
  })
})
