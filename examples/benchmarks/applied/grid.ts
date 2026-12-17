import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { link, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { createHarborBenchmarkAdapter } from '../../../src/benchmarks/harbor'
import { runAgentMatrix } from '../../../src/matrix/runner'
import { project } from './board'
import {
  admit,
  type Cell,
  cell,
  cells,
  config,
  json,
  type Plan,
  plan,
  price,
  type Receipt,
  seal,
} from './contract'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    run: { type: 'string' },
    config: { type: 'string' },
    dataset: { type: 'string' },
    driver: { type: 'string' },
    setup: { type: 'string' },
    task: { type: 'string' },
    replay: { type: 'boolean' },
    board: { type: 'string' },
    workers: { type: 'string' },
    attempts: { type: 'string' },
  },
})
function required(value: string | undefined, flag: string) {
  if (!value?.trim()) throw Error('missing --' + flag)
  return resolve(value)
}
const run = required(values.run, 'run')
const bytesDigest = async (path: string) =>
  'sha256:' +
  createHash('sha256')
    .update(await readFile(path))
    .digest('hex')
const key = (c: Cell) => seal(c).slice(7)
const slot = (c: Cell) => join(run, 'cells', key(c))

async function atomic(file: string, data: unknown, replace = false) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = file + '.' + randomUUID()
  await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  if (replace) return rename(tmp, file)
  try {
    await link(tmp, file)
  } finally {
    await unlink(tmp)
  }
}
async function inventory(c: Plan['config']) {
  const adapter = createHarborBenchmarkAdapter({
    id: c.suite.id,
    datasetDir: required(values.dataset, 'dataset'),
    source: { revision: c.suite.revision, url: c.suite.source },
    tasks: c.taskIds,
    grade: async () => {
      throw Error('inventory does not execute a verifier')
    },
  })
  const items = await adapter.loadAll()
  return items.map(({ id, payload }) => {
    if (!payload.assetIdentity || payload.resources.gpus !== 0)
      throw Error('requires a pinned CPU task: ' + id)
    return { id, digest: payload.assetIdentity.digest, directory: payload.taskDir }
  })
}
async function frozen() {
  const envelope = (await json(join(run, 'plan.json'))) as { digest: string; plan: unknown }
  const p = plan.parse(envelope.plan)
  if (seal(p) !== envelope.digest || seal(p.tasks.map((t) => t.id)) !== seal(p.config.taskIds))
    throw Error('plan seal or task roster mismatch')
  return p
}
const grade = z.object({
  score: z.number().finite(),
  solved: z.boolean().nullable(),
  checkerSandboxId: z.string().min(1),
  graderWallMs: z.number().finite().nonnegative(),
})
async function verifyFiles(dir: string, r: Receipt) {
  const file = join(dir, 'grade.json')
  const native = grade.parse(await json(file))
  if (
    native.checkerSandboxId !== r.checkerSandboxId ||
    native.score !== r.score ||
    native.solved !== r.solved ||
    r.gradeDigest !== (await bytesDigest(file)) ||
    r.artifactDigest !== (await bytesDigest(join(dir, 'candidate')))
  )
    throw Error('native grade or evidence digest differs from the receipt')
}
async function loadReceipt(p: Plan, c: Cell) {
  const dir = slot(c)
  const ref = (await json(join(dir, 'accepted.json'))) as { attempt: string; digest: string }
  if (!/^[0-9a-f-]{36}$/.test(ref.attempt)) throw Error('invalid attempt id')
  const attempt = join(dir, ref.attempt)
  const r = admit(p, c, await json(join(attempt, 'receipt.json')))
  if (seal(r) !== ref.digest) throw Error('accepted receipt changed')
  await verifyFiles(attempt, r)
  return r
}
function execute(file: string, args: string[]) {
  return new Promise<{ code: number; reason: string }>((done, reject) => {
    // Driver owns the private native logs. Its exit status and stderr (the reason line it prints on a refusal or
    // infrastructure failure, never a credential: it handles secret names only) are safe to record.
    const child = spawn(file, args, { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => (stderr = (stderr + chunk).slice(-2000)))
    child.once('error', reject)
    child.once('close', (code) => done({ code: code ?? 1, reason: stderr.trim() }))
  })
}
async function exists(file: string) {
  try {
    await stat(file)
    return true
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw e
  }
}
async function attemptCell(p: Plan, c: Cell, driver: string, directory: string, retries: number) {
  if (await exists(join(slot(c), 'accepted.json'))) return loadReceipt(p, c)
  for (let i = 0; i < retries; i++) {
    const id = randomUUID(),
      dir = join(slot(c), id)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const request = join(dir, 'request.json')
    await atomic(request, { cell: c, planFile: join(run, 'plan.json'), directory, attempt: id })
    const { code, reason } = await execute(driver, [request, dir])
    await atomic(join(dir, 'exit.json'), { code, reason })
    // 75 is a retryable infrastructure failure. A policy or quota refusal halts this wave.
    if (code === 75) continue
    if (code !== 0) throw Error('driver refused cell, exit ' + code + ', attempt ' + id + ': ' + reason.slice(-500))
    const r = admit(p, c, await json(join(dir, 'receipt.json')))
    await verifyFiles(dir, r)
    await atomic(join(slot(c), 'accepted.json'), { attempt: id, digest: seal(r) })
    return r
  }
  throw Error('retry budget exhausted for ' + key(c))
}
function positive(v: string | undefined, fallback: number) {
  const n = v === undefined ? fallback : Number(v)
  if (!Number.isSafeInteger(n) || n < 1) throw Error('expected positive integer')
  return n
}
async function main() {
  if (positionals.length !== 1) throw Error('choose seal, run or publish')
  const command = positionals[0]
  if (command === 'seal') {
    const c = config.parse(await json(required(values.config, 'config')))
    const tasks = (await inventory(c)).map(({ id, digest }) => ({ id, digest }))
    const p = plan.parse({
      version: 1,
      config: c,
      tasks,
      driverDigest: await bytesDigest(required(values.driver, 'driver')),
    })
    await atomic(join(run, 'plan.json'), { digest: seal(p), plan: p })
    console.log('sealed', seal(p), cells(p).length, 'cells')
    return
  }
  const p = await frozen()
  if (command === 'publish') {
    const dir = required(values.board, 'board')
    const rows: Receipt[] = []
    for (const c of cells(p)) rows.push(await loadReceipt(p, c))
    const first = cells(p)[0]!
    const replay = await loadReceipt(p, { ...first, replay: true })
    const record = project(p, rows, replay)
    await atomic(join(dir, p.config.suite.id + '.json'), record, true)
    console.log('wrote', record.digest, rows.length, 'graded cells')
    return
  }
  if (command !== 'run') throw Error('unknown command ' + command)
  const driver = required(values.driver, 'driver')
  if ((await bytesDigest(driver)) !== p.driverDigest)
    throw Error('driver bytes differ from sealed plan')
  const inventoryRows = await inventory(p.config)
  if (seal(inventoryRows.map(({ id, digest }) => ({ id, digest }))) !== seal(p.tasks))
    throw Error('materialized tasks differ from sealed roster')
  const tasks = inventoryRows.filter((t) => !values.task || values.task === t.id)
  const setups = p.config.setups.filter((s) => !values.setup || values.setup === s.id)
  if (!tasks.length || !setups.length) throw Error('selected setup/task outside roster')
  const replay = values.replay === true
  if (
    replay &&
    (tasks.length !== 1 ||
      setups.length !== 1 ||
      tasks[0]!.id !== p.tasks[0]!.id ||
      setups[0]!.id !== p.config.setups[0]!.id)
  )
    throw Error('replay the first registered setup and task explicitly')
  const controller = new AbortController()
  let failed = false
  const attempts = positive(values.attempts, 2)
  await runAgentMatrix({
    axes: [
      { name: 'task', values: tasks.map((t) => ({ id: t.id, value: t.directory })) },
      { name: 'setup', values: setups.map((s) => ({ id: s.id, value: s })) },
    ],
    signal: controller.signal,
    reps: replay ? 1 : p.config.repetitions,
    maxConcurrency: positive(values.workers, 1),
    runCell: async (scheduled) => {
      const c = cell.parse({
        task: scheduled.axes.task!.id,
        setup: scheduled.axes.setup!.id,
        repetition: scheduled.rep,
        replay,
      })
      try {
        if (replay) await loadReceipt(p, { ...c, replay: false })
        const r = await attemptCell(p, c, driver, String(scheduled.axes.task!.value), attempts)
        console.log('graded', c.task, c.setup, c.repetition, seal(r))
        return {
          output: r,
          verdict: { valid: true, score: r.score },
          costUsd: price(setups.find((s) => s.id === c.setup)!, r),
          durationMs: r.agentWallMs,
        }
      } catch (error) {
        failed = true
        controller.abort()
        console.error('cell ungraded', c.task, c.setup, (error as Error).message)
        throw error
      }
    },
  })
  if (failed) process.exitCode = 1
}
main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
