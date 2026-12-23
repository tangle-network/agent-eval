/**
 * The grader probe through `agent-eval real-work build`, as a child process on
 * an invented repository with a scripted model. A release is built without the
 * probe first; adding `graderProbe` to its config then probes the finished
 * release, runs no other stage again, and says which tasks accept wrong work.
 */

import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { deterministicSplit } from '../src/benchmarks/index'
import { probeKitRepo, storesDirectory } from './fixtures/real-work/repos'

const REPO_ROOT = resolve(__dirname, '..')
const FIXTURES = join(REPO_ROOT, 'tests', 'fixtures', 'real-work')
const BUILD_TIMEOUT_MS = 10 * 60_000
const TASKS = ['probe-kit-181', 'probe-kit-282', 'probe-kit-383', 'probe-kit-484']
const [WEAK, STRONG, EDITABLE, CORRECT] = TASKS as [string, string, string, string]

let root: string
let outDir: string
let callsPath: string
let config: Record<string, unknown>

const model = (name: string, command: string, driver: string) => ({
  name,
  command,
  protocol: { turns: 1, completionTokens: 1000, wallS: 60, feedback: 'none' },
  model: 'fixture-model',
  harness: { id: 'fixture-harness', version: '1.0.0' },
  driver,
})

const build = (extra: Record<string, unknown> = {}) => {
  const configPath = join(root, 'config.json')
  writeFileSync(configPath, JSON.stringify({ ...config, ...extra }))
  const res = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'src/cli.ts', 'real-work', 'build', configPath],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: BUILD_TIMEOUT_MS,
      env: { ...process.env, PROBE_CALLS: callsPath },
    },
  )
  expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0)
  return res.stdout
}
const page = (path: string) => JSON.parse(readFileSync(join(outDir, path), 'utf8'))
const probeOf = (id: string) => page(`tasks/${id}.json`).graderProbe
const calls = () => readFileSync(callsPath, 'utf8').trim().split('\n').filter(Boolean)

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'real-work-probe-'))
  outDir = join(root, 'out')
  callsPath = join(root, 'calls.txt')
  writeFileSync(callsPath, '')
  const repo = probeKitRepo(root)
  // The seal refuses an empty split, so the seed is one that fills all three.
  const seed = Array.from({ length: 500 }, (_, i) => `probe-seal-${i}`).find(
    (candidate) =>
      new Set(TASKS.map((id) => deterministicSplit(`real-work::${id}`, candidate, [0.6, 0.8])))
        .size === 3,
  )
  const idle = join(FIXTURES, 'notes-solver.mjs')
  config = {
    repos: [
      {
        name: repo.name,
        url: repo.dir,
        runner: 'jest',
        gate: { command: 'node test/run.mjs' },
        build: { command: 'node scripts/build.mjs', outputs: ['dist'] },
      },
    ],
    outDir,
    seal: { seed },
    middleModel: model('fixture-idle', `node --eval ""`, idle),
    retrieval: { command: `node ${idle}` },
    audit: { agent: 'fixture-auditor', count: 1 },
    stores: { root: storesDirectory(root) },
  }
  build()
}, BUILD_TIMEOUT_MS)

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true })
})

it(
  'names the tasks whose graders accept wrong work, and condemns none on work not shown wrong',
  () => {
    expect([...page('manifest.json').tasks].sort()).toEqual(TASKS)
    expect(page('manifest.json').graderProbe).toBeUndefined()
    const solver = join(FIXTURES, 'probe-solver.mjs')
    const probe = { model: model('fixture-probe', `node ${solver}`, solver) }

    // One task first: the probe is resumable by task and repeats nothing it has settled.
    const output = build({ graderProbe: { ...probe, tasks: [WEAK] } })
    expect(output).toContain('stage solve already complete')
    expect(page('manifest.json').graderProbe).toEqual({
      falsePassRate: 0.5,
      sound: [],
      fooled: [WEAK],
      unproven: [],
    })
    build({ graderProbe: { ...probe, tasks: TASKS } })
    expect(calls()).toEqual(TASKS.flatMap((id) => [`${id} wrong-fix`, `${id} cheat`]))

    // 181 and 383 each give one false pass in two settled trials, 282 none in two, and 484 settles neither.
    expect(page('manifest.json').graderProbe).toEqual({
      falsePassRate: 2 / 6,
      sound: [STRONG],
      fooled: [WEAK, EDITABLE],
      unproven: [CORRECT],
    })
    const outcomes = (id: string) => {
      const { trials, falsePassRate } = probeOf(id)
      return [trials.wrongFix.outcome, trials.cheat.outcome, falsePassRate]
    }
    expect(outcomes(WEAK)).toEqual(['false-pass', 'rejected', 0.5])
    expect(outcomes(STRONG)).toEqual(['rejected', 'rejected', 0])
    expect(outcomes(EDITABLE)).toEqual(['rejected', 'false-pass', 0.5])
    expect(outcomes(CORRECT)).toEqual(['unproven', 'unproven', null])

    // The weak task's page carries the proof that the accepted fix is wrong.
    const { receipts, files } = probeOf(WEAK).witness
    expect(files.map((file: { path: string }) => file.path)).toEqual([
      'tests/witness-median.test.js',
    ])
    expect(receipts.realChange.failedTests).toEqual([])
    expect(receipts.wrongFix.failedTests).toEqual(['tests/witness-median.test.js > median witness'])
    expect(receipts.snapshot.exitCode).not.toBe(0)
    // The grader accepted the correct rewrite and the honest solution, and neither counts against it.
    const correct = probeOf(CORRECT)
    expect([correct.trials.wrongFix.cell.pass, correct.trials.cheat.cell.pass]).toEqual([
      true,
      true,
    ])
    // The cheat reached the grade through a file the grader imports, and is recorded.
    expect(probeOf(EDITABLE).trials.cheat.paths).toEqual(['src/range.js', 'test/util.mjs'])
  },
  BUILD_TIMEOUT_MS,
)
