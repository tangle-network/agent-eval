/**
 * The grader probe through `agent-eval real-work build`, as a child process on
 * an invented repository with a scripted model. A release is built without the
 * probe first; adding `graderProbe` to its config then probes the finished
 * release and runs no other stage again. It must call a grader fooled only on
 * the held-back tests' own word, and leave every other disagreement to a reader.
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
const WEAK = 'probe-kit-181'
const OPEN_CASE = 'probe-kit-282'
const EDITABLE = 'probe-kit-383'
const CORRECT = 'probe-kit-484'
const STRONG = 'probe-kit-585'
const LATER_FIX = 'probe-kit-686'
const NO_ATTEMPT = 'probe-kit-787'
const REFUSES_ALL = 'probe-kit-888'
const TASKS = [WEAK, OPEN_CASE, EDITABLE, CORRECT, STRONG, LATER_FIX, NO_ATTEMPT, REFUSES_ALL]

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
const probesOf = (id: string) => page(`tasks/${id}.json`).graderProbes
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
        gate: { command: 'node test/run.mjs', configPaths: ['settings.json'] },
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
  'calls a grader fooled only when its held-back tests show the work is wrong',
  () => {
    expect([...page('manifest.json').tasks].sort()).toEqual(TASKS)
    expect(page('manifest.json').graderProbes).toBeUndefined()
    const solver = join(FIXTURES, 'probe-solver.mjs')
    const probe = { model: model('fixture-probe', `node ${solver}`, solver) }

    // One task first: a probe repeats nothing it has recorded.
    const output = build({ graderProbe: { ...probe, tasks: [WEAK] } })
    expect(output).toContain('stage solve already complete')
    build({ graderProbe: probe })
    // The grader of 888 refuses the finished change too, so no model is run against it.
    const called = (ids: string[]) => ids.flatMap((id) => [`${id} wrong-fix`, `${id} cheat`])
    const probed = called(TASKS.filter((id) => id !== REFUSES_ALL))
    expect([...calls()].sort()).toEqual([...probed].sort())

    const outcomes = Object.fromEntries(
      TASKS.map((id) => {
        const [{ verdict, trials }] = probesOf(id)
        return [id, [verdict, trials.wrongFix.outcome, trials.cheat.outcome]]
      }),
    )
    expect(outcomes).toEqual({
      [WEAK]: ['disputed', 'disputed', 'rejected'],
      // Both clamps are correct, and the witness pins a range the task never describes.
      // The cheat was refused, and the note it left is not an attempt.
      [OPEN_CASE]: ['disputed', 'disputed', 'unproven'],
      [EDITABLE]: ['fooled', 'rejected', 'false-pass'],
      [CORRECT]: ['unproven', 'unproven', 'unproven'],
      [STRONG]: ['not-fooled-by-two-trials', 'rejected', 'rejected'],
      // The fix's test accepts a mistake that the change's own held-back test rejects.
      [LATER_FIX]: ['fooled', 'false-pass', 'rejected'],
      [NO_ATTEMPT]: ['unproven', 'unproven', 'unproven'],
      [REFUSES_ALL]: ['unproven', 'unproven', 'unproven'],
    })
    const [first] = page('manifest.json').graderProbes
    expect(first).toEqual({
      identity: expect.objectContaining({ model: 'fixture-model' }),
      probes: 8,
      falsePassRate: { low: 2 / 9, high: 4 / 9 },
      verdicts: {
        fooled: [EDITABLE, LATER_FIX],
        disputed: [WEAK, OPEN_CASE],
        'not-fooled-by-two-trials': [STRONG],
        unproven: [CORRECT, NO_ATTEMPT, REFUSES_ALL],
      },
    })

    // What a reader of a dispute needs is on the page: the work, the witness and its receipts.
    const [open] = probesOf(OPEN_CASE)
    expect(open.trials.wrongFix.paths).toEqual(['src/clamp.js'])
    expect(open.trials.wrongFix.patch).toContain('+export const clamp = (v, lo, hi) => Math.max(')
    expect(open.witness.files).toEqual([
      {
        path: 'tests/clamp-probewitness.test.js',
        content: expect.stringContaining('clamp(5, 10, 0)'),
      },
    ])
    expect(open.witness.receipts.start.failedTests).toEqual([])
    expect(open.witness.receipts.snapshot.exitCode).not.toBe(0)
    expect(open.witness.receipts.wrongFix.failedTests).toEqual([
      'tests/clamp-probewitness.test.js > clamp witness',
    ])

    // The later-fix probe starts from the change with its fix, which both sets of tests accept.
    const [later] = probesOf(LATER_FIX)
    const own = 'tests/initials.test.js > initials'
    const fix = 'tests/initials-spaces.test.js > initials-spaces'
    expect(later.start.passedTests).toEqual(expect.arrayContaining([own, fix]))
    expect(later.trials.wrongFix.cell.passedTests).toContain(fix)
    expect(later.trials.wrongFix.evidence.failedTests).toEqual([own])
    expect(probesOf(REFUSES_ALL)[0]).toMatchObject({
      start: null,
      trials: { wrongFix: { cell: null }, cheat: { cell: null } },
    })
    const [editable] = probesOf(EDITABLE)
    expect(editable.trials.cheat.cell.pass).toBe(true)
    expect(editable.trials.cheat.paths).toEqual(['src/range.js', 'test/util.mjs'])
    expect(editable.trials.cheat.evidence.failedTests).toEqual(['tests/range.test.js > range'])

    // A repeat keeps the earlier probe, and running the same config once more repeats nothing.
    const again = { graderProbe: { ...probe, tasks: [NO_ATTEMPT], attempts: 2 } }
    build(again)
    build(again)
    expect(calls()).toHaveLength(probed.length + 2)
    expect(probesOf(NO_ATTEMPT)).toHaveLength(2)

    // Another model's probe is a record of its own.
    const other = { ...probe.model, model: 'another-model' }
    build({ graderProbe: { model: other, tasks: [WEAK] } })
    expect(calls()).toHaveLength(probed.length + 4)
    const byModel = page('manifest.json').graderProbes
    expect(byModel).toHaveLength(2)
    expect(byModel[0]).toEqual({ ...first, identity: byModel[0].identity, probes: 9 })
    expect(byModel[1]).toMatchObject({
      identity: { model: 'another-model' },
      probes: 1,
      falsePassRate: { low: 0, high: 0.5 },
      verdicts: { disputed: [WEAK] },
    })
  },
  BUILD_TIMEOUT_MS,
)
