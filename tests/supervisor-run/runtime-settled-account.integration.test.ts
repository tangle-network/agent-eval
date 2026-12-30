import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import {
  analyzeSupervisorRunSources,
  type EconomicsMetrics,
  type PerWorkerRow,
  readRuntimeSupervisorRun,
  supervisorRunRolloutLines,
} from '../../src/supervisor-run/index'

// Two directories the published agent-runtime 17.0.1 wrote for a root that metered no turn of its
// own, a lead it hired (700 in, 70 out, $0.007) and a lead that one hired (300 in, 30 out). In
// `nested-settled` the second lead cost $0.003; in `nested-unpriced` no provider priced it.
const FIXTURES = join(process.cwd(), 'tests', 'fixtures', 'supervisor-run')

async function read(dir: string) {
  const sources = await readRuntimeSupervisorRun(dir)
  const { economics } = analyzeSupervisorRunSources(sources)
  return {
    economics,
    own: workers(economics).map((row) => [row.worker, row.tokensIn, row.tokensOut, row.usd]),
    rollouts: supervisorRunRolloutLines(sources).nodes.map((node) => node.cost),
  }
}

function workers({ perWorker }: EconomicsMetrics): readonly PerWorkerRow[] {
  if ('unavailable' in perWorker) throw new Error(perWorker.unavailable)
  return perWorker
}

it('reports a settled run from the account Runtime wrote', async () => {
  const { economics, own, rollouts } = await read(join(FIXTURES, 'runtime-run-nested-settled'))
  expect(economics.brain).toMatchObject({ tokensIn: 0, tokensOut: 0, usd: 0 })
  expect(economics.workers).toMatchObject({ tokensIn: 1000, tokensOut: 100, usd: 0.01 })
  expect(economics.totalUsd).toBe(0.01)
  expect(economics.spend.closeRecord).toMatchObject({ usd: 0.01, records: 1 })
  // The root called no model that Runtime saw. The report says so beside the zero.
  expect(economics.brain.source).toMatch(/^result\.json spentSplit\.root — the root metered no/)
  expect(economics.totalUsdSource).toMatch(/^result\.json spentTotal — the root metered no/)
  // Each lead holds its own turns only, so the rows add up to the run.
  expect(own).toEqual([
    ['lead', 700, 70, 0.007],
    ['sub-lead', 300, 30, 0.003],
  ])
  expect(rollouts.map((cost) => [cost.tokens_in, cost.usd])).toEqual([
    [0, 0],
    [700, 0.007],
    [300, 0.003],
  ])
})

it('withholds only the price Runtime left open, and names the leads behind it', async () => {
  const { economics, own } = await read(join(FIXTURES, 'runtime-run-nested-unpriced'))
  const open = {
    unavailable:
      'Runtime settled this run with usd incomplete (nested-unpriced:s0, nested-unpriced:s0:s0)',
  }
  expect(economics.totalUsd).toEqual(open)
  expect(economics.workers).toMatchObject({ tokensIn: 1000, tokensOut: 100, usd: open })
  expect(own).toEqual([
    ['lead', 700, 70, 0.007],
    ['sub-lead', 300, 30, null],
  ])
})

it('falls back to the journal when the process died before it settled', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'unsettled-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  await cp(join(FIXTURES, 'runtime-run-nested-settled'), dir, { recursive: true })
  await rm(join(dir, 'result.json'))
  const { economics, own } = await read(dir)
  expect(economics.totalUsd).toEqual({ unavailable: 'Runtime journal has no root metered event' })
  expect(economics.workers).toMatchObject({ tokensIn: 1000, tokensOut: 100 })
  expect(own).toEqual([
    ['lead', 700, 70, 0.007],
    ['sub-lead', 300, 30, 0.003],
  ])
})

it('keeps the journal account open when a repeated row makes it short', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'repeated-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  await cp(join(FIXTURES, 'runtime-run-nested-settled'), dir, { recursive: true })
  const journal = join(dir, 'spawn-journal.jsonl')
  const rows = (await readFile(journal, 'utf8')).trimEnd().split('\n')
  const meter = JSON.parse(rows.find((row) => row.includes('"kind":"metered"')) ?? '')
  const root = { ...meter, root: 'nested-settled', event: { ...meter.event, id: 'nested-settled' } }
  const added = [root, meter].map((row) => JSON.stringify(row))
  await writeFile(journal, `${[...rows, ...added].join('\n')}\n`)
  const { economics, own } = await read(dir)
  expect(economics.totalUsd).toBe(0.01)
  expect(own[0]).toEqual(['lead', 700, 70, 0.007])
  expect(economics.spend.journalDerived).toMatchObject({
    usd: { unavailable: '1 invocation(s) have repeated journal records' },
  })
})

it('says where each worker ran', async () => {
  const { economics } = await read(join(FIXTURES, 'runtime-run-r1-no-winner'))
  expect(workers(economics)[0]?.placement).toEqual({
    backend: 'tangle-sandbox',
    model: 'claude-sonnet-5',
    execution: { kind: 'environment', id: 'sandbox-de6bf67c1856' },
    attemptId: expect.stringContaining('meta-operator-recursion-smoke-r1:s0:attempt:'),
    binding: { kind: 'agent-environment', transport: 'provider', backend: 'tangle-sandbox' },
  })
})
