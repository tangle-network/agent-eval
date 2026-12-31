import { spawnSync } from 'node:child_process'
import fs, {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { AgentProfile } from '../../src/agent-profile'
import {
  createProfileMatrixPlan,
  type DispatchContext,
  fsCampaignStorage,
  type JudgeConfig,
  runCampaign,
  runProfileMatrix,
  runProfileMatrixSegment,
  type Scenario,
} from '../../src/campaign'
import { exportProductBenchmark } from '../../src/product-benchmark/export'

function directory(): string {
  const dir = mkdtempSync(join(tmpdir(), 'campaign-file-write-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const model = 'gpt-4.1-2025-04-14'
const profiles: AgentProfile[] = [{ name: 'synthetic', model: { default: model } }]
const scenarios: Scenario[] = [{ id: 'task', kind: 'synthetic' }]
const done: JudgeConfig<string, Scenario> = {
  name: 'done',
  judgeVersion: 'done/1',
  dimensions: [{ key: 'done', description: 'The synthetic task is done' }],
  score: () => ({ composite: 1, dimensions: { done: 1 }, notes: '' }),
}
const dispatch = async (_profile: AgentProfile, _scenario: Scenario, ctx: DispatchContext) => {
  const paid = await ctx.cost.runPaidCall({
    actor: 'worker',
    model,
    execute: async () => 'done',
    receipt: () => ({ model, inputTokens: 3, outputTokens: 2, actualCostUsd: 0.001 }),
  })
  if (!paid.succeeded) throw paid.error
  return paid.value
}

it('keeps the earlier file when a write stops part way', () => {
  const dir = directory()
  const path = join(dir, 'cached-result.json')
  const stored = JSON.stringify({ synthetic: 'stored before' })
  const storage = fsCampaignStorage()
  storage.write(path, stored)

  // The size limit lets the first megabyte or two through and fails the rest, as a full disk does.
  const writer = spawnSync(
    'sh',
    [
      '-c',
      'ulimit -f 2048; exec "$0" "$@"',
      process.execPath,
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `
      import { fsCampaignStorage } from './src/campaign/index.ts'
      const synthetic = 'x'.repeat(8 * 1024 * 1024)
      fsCampaignStorage().write(process.argv[1], JSON.stringify({ synthetic }))
      `,
      path,
    ],
    { encoding: 'utf8', env: { ...process.env, TSX_DISABLE_CACHE: '1' }, timeout: 60_000 },
  )
  expect(writer.stderr).toContain('EFBIG')
  expect(storage.read(path)).toBe(stored)
  expect(readdirSync(dir)).toEqual(['cached-result.json'])
}, 90_000)

/** Watches real file calls until the test ends. The modules under test import them by name. */
function watching(spies: () => void) {
  spies()
  syncBuiltinESMExports()
  onTestFinished(() => {
    vi.restoreAllMocks()
    syncBuiltinESMExports()
  })
}

it('keeps a private file private, also while it is replaced', () => {
  const path = join(directory(), 'cached-result.json')
  const open = fs.openSync as (...args: unknown[]) => number
  const opened: number[] = []
  watching(() => {
    vi.spyOn(fs, 'openSync').mockImplementation(((...args: unknown[]) => {
      const fd = open(...args)
      opened.push(fs.fstatSync(fd).mode & 0o777)
      return fd
    }) as typeof fs.openSync)
    vi.spyOn(fs, 'fchmodSync')
  })
  for (const mode of [0o600, 0o666]) {
    writeFileSync(path, 'before')
    chmodSync(path, mode)
    opened.length = 0
    fsCampaignStorage().write(path, 'after')
    const [copy, ...others] = opened.splice(0)
    expect(copy! & ~mode).toBe(0)
    expect(others).toEqual([])
    expect(readFileSync(path, 'utf8')).toBe('after')
    expect(statSync(path).mode & 0o777).toBe(mode)
    // Some mounts refuse any change of mode, and this copy was made with the right one.
    if (mode === 0o600) expect(fs.fchmodSync).not.toHaveBeenCalled()
  }
})

it('syncs only the files that hold paid work, and nothing for a resumed cell', async () => {
  const runDir = directory()
  const { fsyncSync, renameSync } = fs
  const waiting = new Set<number>()
  let syncs = 0
  let files: string[] = []
  watching(() => {
    vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
      fsyncSync(fd)
      waiting.add(fs.fstatSync(fd).ino)
      syncs += 1
    })
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      const { ino } = statSync(from)
      renameSync(from, to)
      if (waiting.delete(ino)) files.push(basename(String(to)))
    })
  })
  const run = (checkpoint: boolean) =>
    runCampaign({
      runDir: join(runDir, String(checkpoint)),
      scenarios: [{ id: 'task', kind: 'synthetic' }],
      dispatchRef: 'worker/1',
      expectUsage: 'off',
      dispatch: async (_scenario, ctx) => {
        if (checkpoint) await ctx.checkpoint?.({ synthetic: 'draft' })
        return { synthetic: true }
      },
    })

  await run(false)
  expect(files).toEqual([
    'identity.json',
    'latest-attempt.json',
    'result.json',
    'cached-result.json',
  ])
  // One for each file and one for its name.
  expect(syncs).toBe(8)
  files = []
  syncs = 0
  expect((await run(false)).cells[0]!.cached).toBe(true)
  expect({ files, syncs }).toEqual({ files: [], syncs: 0 })

  await run(true)
  expect(files).toContain('1.json')
})

it('keeps the stored file of a cell that a segment reuses', async () => {
  const runDir = directory()
  const plan = createProfileMatrixPlan({
    profiles,
    scenarios,
    judges: [done],
    commitSha: 'synthetic',
    dispatchRef: 'worker/1',
    reps: 1,
    seed: 1,
    integrity: 'off',
  })
  const run = () =>
    runProfileMatrixSegment({ plan, segmentId: 'all', rows: plan.rows, runDir, dispatch })
  const [cell] = Object.values((await run()).matrix.campaigns).flatMap(({ cells }) => cells)
  const [profile] = readdirSync(runDir).filter((name) =>
    existsSync(join(runDir, name, 'task_0', 'cached-result.json')),
  )
  const path = join(runDir, profile!, 'task_0', 'cached-result.json')
  const stored = { text: readFileSync(path, 'utf8'), ino: statSync(path).ino }
  expect(cell!.cached).toBe(false)

  const again = Object.values((await run()).matrix.campaigns).flatMap(({ cells }) => cells)
  expect(again).toMatchObject([{ cached: true }])
  expect({ text: readFileSync(path, 'utf8'), ino: statSync(path).ino }).toEqual(stored)
})

it('leaves a temporary file that a killed process left out of an exported run', async () => {
  const dir = directory()
  const runDir = join(dir, 'run')
  const { records } = await runProfileMatrix({
    profiles,
    scenarios,
    runDir,
    commitSha: 'synthetic',
    integrity: 'off',
    judges: [done],
    dispatch,
  })
  writeFileSync(join(runDir, 'records.jsonl'), records.map((row) => JSON.stringify(row)).join('\n'))
  const leftover = '.3b0e8f3c-7a52-4c1e-9d3f-0a1b2c3d4e5f.tmp'
  writeFileSync(join(runDir, leftover), '{"half')
  writeFileSync(join(runDir, '.notes.tmp'), 'synthetic')

  const outDir = join(dir, 'bundle')
  const exported = exportProductBenchmark({
    runDir,
    outDir,
    projectId: 'fixture-agent',
    benchmarkId: 'leftover',
    agentProfilePath: 'profiles/fixture.json',
    backendVersion: '1.0.0',
    substrate: {
      agentEval: '0.0.0-test',
      agentRuntime: '0.0.0-test',
      agentInterface: '0.0.0-test',
      sandbox: '0.0.0-test',
    },
  })
  const { artifacts } = JSON.parse(readFileSync(exported.recordsPath, 'utf8').split('\n')[0]!)
  const copied = dirname(join(outDir, artifacts.records))
  expect(readdirSync(copied)).toEqual(expect.arrayContaining(['records.jsonl', '.notes.tmp']))
  expect(existsSync(join(copied, leftover))).toBe(false)
  // It is not ours to delete: another process may be writing it.
  expect(existsSync(join(runDir, leftover))).toBe(true)
})

it('writes text and bytes with the permissions of an ordinary file', () => {
  const dir = directory()
  const ordinary = join(dir, 'ordinary')
  writeFileSync(ordinary, 'x')
  const storage = fsCampaignStorage()
  // A name of 255 bytes is the longest most filesystems take.
  for (const content of ['né', new Uint8Array([255, 0, 1])]) {
    const path = join(dir, 'n'.repeat(255))
    storage.write(path, content)
    expect(readFileSync(path)).toEqual(Buffer.from(content as string))
    expect(statSync(path).mode).toBe(statSync(ordinary).mode)
  }
})
