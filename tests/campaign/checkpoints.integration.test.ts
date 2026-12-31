import { spawn } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, onTestFinished } from 'vitest'
import {
  createRunCostLedger,
  type DispatchContext,
  fsCampaignStorage,
  inMemoryCampaignStorage,
  type JudgeConfig,
  readArmRoster,
  readAttempts,
  readCheckpointArtifact,
  readCheckpointScores,
  runArms,
  runCampaign,
  type Scenario,
  scoreCheckpoints,
} from '../../src/campaign'
import { drafts, runDrafts } from './checkpoints-test-process'

const directory = () => {
  const dir = mkdtempSync(join(tmpdir(), 'checkpoints-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const paid = (
  ctx: DispatchContext,
  usage: { inputTokens: number; outputTokens: number; cachedTokens?: number; usd: number },
  during: () => Promise<void> = async () => {},
) =>
  ctx.cost.runPaidCall({
    actor: 'worker',
    model: 'gpt-4.1',
    execute: during,
    receipt: () => {
      const { usd, ...tokens } = usage
      return { model: 'gpt-4.1', ...tokens, actualCostUsd: usd }
    },
  })

it('keeps every acknowledged version of a killed run and lists it after the run resumes', async () => {
  const dir = directory()
  const script = fileURLToPath(new URL('./checkpoints-test-process.ts', import.meta.url))
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', script, dir], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
    })
    child.stdout.on('data', () => child.kill('SIGKILL'))
    child.on('error', reject)
    child.on('exit', (code, signal) =>
      signal === 'SIGKILL' ? resolve() : reject(new Error(`ended on its own (${code}): ${stderr}`)),
    )
  })

  const roster = readArmRoster({ runDir: dir })!
  const armOf = (cellId: string) => roster.cells.find((cell) => cell.cellId === cellId)!.arm
  const killed = readAttempts({ runDir: dir })
  expect(killed.map(({ cellId }) => armOf(cellId)).sort()).toEqual(['relay', 'solo'])
  for (const attempt of killed) {
    expect(attempt.ended).toBe('unsettled')
    expect(attempt.end).toMatchObject({ elapsedMs: null, spend: { tokens: null, source: null } })
    expect(attempt.checkpoints).toMatchObject([
      { seq: 1, submitted: true },
      { seq: 2, submitted: true, label: 'revision', member: 'editor' },
    ])
    expect([1, 2].map((seq) => readCheckpointArtifact(attempt, seq))).toEqual(
      drafts(armOf(attempt.cellId)),
    )
  }

  // The kill cut two paid calls short. Nothing new is paid for until each is accounted for.
  const refused = await runDrafts(dir)
  expect(refused.cells.map(({ error }) => error)).toEqual(
    Array(2).fill(expect.stringContaining('must be reconciled')),
  )
  const ledger = createRunCostLedger({ storage: fsCampaignStorage(), runDir: dir })
  const interrupted = ledger.listPending()
  expect(interrupted).toHaveLength(2)
  for (const { callId, model } of interrupted) {
    const unknown = { costUnknown: true, usageUnknown: true, inputTokens: 0, outputTokens: 0 }
    ledger.reconcile(callId, { model, ...unknown }, { failed: true })
  }

  const resumed = await runDrafts(dir)
  expect(resumed.cells.every((cell) => cell.error === undefined && !cell.cached)).toBe(true)
  const all = readAttempts({ runDir: dir })
  expect(all.map(({ ended }) => ended)).toEqual([
    ...['unsettled', 'unsettled', 'dispatch-failed', 'dispatch-failed'],
    ...['finished', 'finished'],
  ])
  expect(all.slice(0, 2)).toEqual(killed)
  for (const attempt of all.slice(4)) {
    expect(attempt.end.spend).toEqual({ tokens: 10, usd: 0.01, source: 'receipts' })
    expect(attempt.checkpoints.map(({ label }) => label)).toEqual([
      undefined,
      'revision',
      'returned',
    ])
    expect(readCheckpointArtifact(attempt, 3)).toEqual({
      synthetic: true,
      text: `${armOf(attempt.cellId)}: final`,
    })
  }

  // One changed byte is refused, in a retained version and in the returned work, also by a
  // reader that first looks after the change.
  const attempt = all[4]!
  for (const { seq, path } of attempt.checkpoints) {
    const file = join(attempt.dir, path)
    const text = readFileSync(file, 'utf8')
    const changed = path === 'result.json' ? text.replace(': final', ': fInal') : `${text} `
    writeFileSync(file, changed)
    const late = readAttempts({ runDir: dir }).find((read) => read.dir === attempt.dir)!
    for (const read of [attempt, late]) {
      expect(() => readCheckpointArtifact(read, seq)).toThrow('does not match its digest')
    }
  }
})

it('reports spend from settled receipts, else a meter, else unknown, and never the smaller of two', async () => {
  const runDir = directory()
  const meter = (tokens: number) => ({
    meter: { tokens, source: 'synthetic meter', covers: 'attempt' as const },
  })
  let late: Promise<unknown> | undefined
  const campaign = await runCampaign<Scenario, string>({
    runDir,
    scenarios: [
      { id: 'metered', kind: 'synthetic' },
      { id: 'exceeds', kind: 'synthetic' },
      { id: 'beside', kind: 'synthetic' },
      { id: 'before', kind: 'synthetic' },
      { id: 'cents', kind: 'synthetic' },
      { id: 'priced', kind: 'synthetic' },
      { id: 'restarts', kind: 'synthetic' },
      { id: 'corrects', kind: 'synthetic' },
      { id: 'hangs', kind: 'synthetic' },
    ],
    dispatchTimeoutMs: 1_500,
    expectUsage: 'off',
    dispatch: async (scenario, ctx) => {
      const checkpoint = ctx.checkpoint!
      if (scenario.id === 'hangs') {
        await checkpoint('before the deadline')
        await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve))
        late = checkpoint('after the deadline').catch((error: Error) => error.message)
        throw ctx.signal.reason
      }
      if (scenario.id === 'exceeds') {
        // A subscription does the work; only its critic is paid through the ledger.
        await paid(ctx, { inputTokens: 100, outputTokens: 0, usd: 0.1 })
        await checkpoint('before anyone looked')
        await checkpoint('the subscription read', { meter: { tokens: 9_000, source: 'session' } })
        return 'done'
      }
      if (scenario.id === 'beside') {
        // What the receipts total later would cover the reading, had it not been paid elsewhere.
        await paid(ctx, { inputTokens: 100, outputTokens: 0, usd: 0.1 })
        await checkpoint('a draft', { meter: { tokens: 9_000, source: 'session' } })
        await paid(ctx, { inputTokens: 10_000, outputTokens: 0, usd: 0.1 })
        return 'done'
      }
      if (scenario.id === 'before') {
        await checkpoint('a draft', meter(9_000))
        await paid(ctx, { inputTokens: 12_000, outputTokens: 0, usd: 0.1 })
        return 'done'
      }
      if (scenario.id === 'cents' || scenario.id === 'priced') {
        const usd = scenario.id === 'cents' ? 0.1273 : 0
        await paid(ctx, { inputTokens: 100, outputTokens: 0, usd })
        await checkpoint('a draft', { meter: { tokens: 100, usd: 0.13, source: 'session' } })
        return 'done'
      }
      if (scenario.id === 'restarts' || scenario.id === 'corrects') {
        const restarts = scenario.id === 'restarts'
        await checkpoint('a draft', meter(restarts ? 900 : 1_000))
        await checkpoint('after a lower reading', meter(restarts ? 100 : 995))
        return 'done'
      }
      await checkpoint('nothing paid yet')
      const usage = { inputTokens: 10, outputTokens: 5, cachedTokens: 3, usd: 0.2 }
      await paid(ctx, usage, async () => {
        await checkpoint('call open')
        await checkpoint('call open, one session', { meter: { tokens: 9, source: 'session' } })
        await checkpoint('call open, metered', meter(9))
      })
      await checkpoint('call settled', meter(1))
      await expect(checkpoint(new Uint8Array([1]))).rejects.toThrow('ctx.artifacts')
      await expect(checkpoint({ nested: [undefined] })).rejects.toThrow('ctx.artifacts')
      await expect(checkpoint(undefined)).rejects.toThrow('ctx.artifacts')
      return 'done'
    },
  })
  const attempts = readAttempts({ runDir })
  const metered = attempts.find(({ scenarioId }) => scenarioId === 'metered')!
  const settled = { tokens: 18, usd: 0.2, source: 'receipts' }
  // Soft, so that one run against an older source names every line it breaks.
  expect.soft(metered.checkpoints.map(({ spend }) => spend)).toEqual([
    { tokens: null, usd: null, source: null, unknown: expect.stringContaining('no paid call') },
    { tokens: null, usd: null, source: null, unknown: expect.stringContaining('1 paid call') },
    {
      tokens: null,
      usd: null,
      source: null,
      atLeast: { meter: 'session', tokens: 9 },
      unknown: expect.stringContaining("'session'"),
    },
    {
      tokens: 9,
      usd: null,
      source: 'executor',
      meter: 'synthetic meter',
      covers: 'attempt',
      atLeast: { meter: 'synthetic meter', tokens: 9, covers: 'attempt' },
      unknown: expect.stringContaining('no usd'),
    },
    { ...settled, atLeast: { meter: 'synthetic meter', tokens: 1, covers: 'attempt' } },
    settled,
  ])
  expect(metered.end.spend).toEqual(settled)

  // One reading above the receipts, and nothing in the attempt has a known spend.
  const exceeds = attempts.find(({ scenarioId }) => scenarioId === 'exceeds')!
  const unknown = expect.stringMatching(/9000 .*100/)
  expect(exceeds.checkpoints.map(({ spend }) => spend)).toMatchObject([
    { tokens: null, usd: null, unknown },
    { tokens: null, usd: null, unknown, atLeast: { meter: 'session', tokens: 9_000 } },
    { tokens: null, usd: null, unknown },
  ])
  expect(exceeds.end.spend).toMatchObject({ tokens: null, usd: null, unknown })

  // Later receipts do not cover what a meter read while no call was open.
  const spends = (id: string) => {
    const { checkpoints, end } = attempts.find(({ scenarioId }) => scenarioId === id)!
    return [...checkpoints.map(({ spend }) => spend), end.spend]
  }
  for (const id of ['beside', 'before']) {
    expect.soft(spends(id).map(({ tokens }) => tokens), id).toEqual([null, null, null])
  }
  // Rounding is no contradiction, and another price for the same tokens costs only the dollars.
  const amounts = (id: string) => spends(id).map(({ tokens, usd }) => [tokens, usd])
  expect.soft(amounts('cents')).toEqual(Array(3).fill([100, 0.1273]))
  expect.soft(amounts('priced')).toEqual(Array(3).fill([100, null]))
  // A lower reading is a restart or a correction, and nothing says which.
  for (const id of ['restarts', 'corrects']) {
    expect.soft(spends(id).map(({ tokens }) => tokens), id).toEqual([null, null, null, null])
  }

  const hung = attempts.find(({ scenarioId }) => scenarioId === 'hangs')!
  expect(hung).toMatchObject({ ended: 'dispatch-failed', checkpoints: [{ seq: 1 }] })
  expect(await late).toContain('has ended')
  const cell = campaign.cells.find(({ scenarioId }) => scenarioId === 'hangs')!
  expect(cell.error).toContain('dispatch exceeded')
  expect(cell.checkpoints).toHaveLength(1)
})

it('judges retained work apart from the run, once per version, without naming the arm', async () => {
  const storage = inMemoryCampaignStorage()
  const runDir = 'mem://drafts'
  const tasks = [
    { id: 'one', kind: 'synthetic', brief: 'first' },
    { id: 'two', kind: 'synthetic', brief: 'second' },
  ]
  type Task = (typeof tasks)[number]
  const seeds: Record<string, Set<number>> = {}
  const order: string[] = []
  let dispatches = 0
  const answers: unknown[] = []
  const arm = (name: string, run: (task: Task, ctx: DispatchContext) => Promise<string>) => ({
    ref: `${name}@1`,
    run: (task: Task, ctx: DispatchContext) => {
      dispatches += 1
      order.push(name)
      ;(seeds[`${task.id}:${ctx.rep}`] ??= new Set()).add(ctx.seed)
      return run(task, ctx)
    },
  })
  let flaked = false
  const options = {
    runDir,
    storage,
    tasks,
    reps: 2,
    maxConcurrency: 1,
    expectUsage: 'off' as const,
    baseline: 'steady',
    budget: { axis: 'usd' as const, cap: 2, decideAt: 1 },
    cellRetry: {
      attempts: 2,
      retryable: (failure: { error: { message: string } }) => failure.error.message === 'flake',
    },
    arms: {
      steady: arm('steady', async (task) => `shared answer to ${task.brief}`),
      breaks: arm('breaks', async (task, ctx) => {
        answers.push(await ctx.checkpoint!(`shared answer to ${task.brief}`))
        await ctx.checkpoint!(`better answer to ${task.brief}`)
        throw new Error('the team fell apart')
      }),
      flaky: arm('flaky', async (_task, ctx) => {
        await paid(ctx, { inputTokens: 100, outputTokens: 0, usd: 1 })
        if (!flaked) {
          flaked = true
          throw new Error('flake')
        }
        return 'recovered'
      }),
    },
  }
  const campaign = await runArms<Task, string>(options)

  expect(Object.values(seeds).map((set) => set.size)).toEqual([1, 1, 1, 1])
  expect(new Set(Object.values(seeds).flatMap((set) => [...set])).size).toBe(4)
  // Every arm answers a task before any repeats it, and each round starts with another arm.
  expect(order.filter((name, index) => name !== order[index - 1])).toEqual([
    ...['breaks', 'flaky', 'steady'],
    ...['flaky', 'steady', 'breaks'],
    ...['flaky', 'steady', 'breaks'],
    ...['steady', 'breaks', 'flaky'],
  ])
  expect(Object.keys(answers[0] as object).sort()).toEqual(['seq', 'sha256'])

  const roster = readArmRoster({ runDir, storage })!
  const cellsOf = (name: string) => {
    const ids = roster.cells.filter(({ arm }) => arm === name).map(({ cellId }) => cellId)
    return campaign.cells.filter(({ cellId }) => ids.includes(cellId))
  }
  expect(cellsOf('breaks').map(({ error }) => error)).toEqual(Array(4).fill('the team fell apart'))

  // Each try of a retried slot answers for its own spend, and the cell for both.
  const flakyCell = cellsOf('flaky').find(({ retryAttempts }) => retryAttempts === 1)!
  expect(flakyCell.costUsd).toBe(2)
  const tries = readAttempts({ runDir, storage }).filter(
    ({ cellId }) => cellId === flakyCell.cellId,
  )
  expect(tries.map(({ number, ended, end }) => [number, ended, end.spend])).toEqual([
    [1, 'dispatch-failed', { tokens: 100, usd: 1, source: 'receipts' }],
    [2, 'finished', { tokens: 100, usd: 1, source: 'receipts' }],
  ])

  // The distinct works: a shared and a better answer per task, and one recovery per task.
  const runLedger = storage.read('mem:/drafts/cost-ledger.jsonl')
  expect(runLedger).toBeTruthy()
  let judged = 0
  let refuse = true
  const judge = (judgeVersion: string): JudgeConfig<string, Task> => ({
    name: 'synthetic-preference',
    judgeVersion,
    dimensions: [],
    async score(input) {
      judged += 1
      expect(input.scenario).toEqual(tasks.find(({ id }) => id === input.scenario.id))
      expect(JSON.stringify(input.costTags)).not.toMatch(/steady|breaks|flaky/)
      if (refuse && input.artifact === 'recovered') throw new Error('judge unavailable')
      const call = await input.costLedger!.runPaidCall({
        channel: 'judge',
        phase: input.costPhase!,
        actor: 'synthetic-preference',
        model: 'gpt-4.1',
        tags: input.costTags,
        execute: async () => (input.artifact.startsWith('better') ? 1 : 0.5),
        receipt: () => ({
          model: 'gpt-4.1',
          inputTokens: 1,
          outputTokens: 1,
          actualCostUsd: 0.01,
        }),
      })
      if (!call.succeeded) throw call.error
      return { composite: call.value, dimensions: {}, notes: '' }
    },
  })
  const before = dispatches
  const score = (version: string) =>
    scoreCheckpoints({ runDir, storage, tasks, judges: [judge(version)] })
  const first = await score('v1')
  expect(first).toMatchObject({ scored: 4, reused: 0 })
  expect(first.unscored).toEqual(
    Array(2).fill(expect.objectContaining({ reason: 'judge unavailable' })),
  )
  refuse = false
  expect(await score('v1')).toEqual({ scored: 2, reused: 4, unscored: [] })
  expect(await score('v1')).toEqual({ scored: 0, reused: 6, unscored: [] })
  expect(judged).toBe(8)
  expect(await score('v2')).toEqual({ scored: 6, reused: 0, unscored: [] })
  const scores = readCheckpointScores({ runDir, storage })
  for (const version of ['v1', 'v2']) {
    const own = scores.filter(({ judgeVersion }) => judgeVersion === version)
    expect(own.map(({ score }) => score.composite).sort()).toEqual([0.5, 0.5, 0.5, 0.5, 1, 1])
  }
  // The work of an arm that failed is scored, and its cell stays failed.
  const failed = readAttempts({ runDir, storage }).find(
    ({ checkpoints }) => checkpoints.length === 2,
  )!
  expect(failed.ended).toBe('dispatch-failed')
  expect(scores.map(({ sha256 }) => sha256)).toContain(failed.checkpoints[1]!.sha256)
  expect(dispatches).toBe(before)
  expect(storage.read('mem:/drafts/cost-ledger.jsonl')).toBe(runLedger)

  // The plan is fixed once written.
  const { breaks: _breaks, ...fewer } = options.arms
  await expect(runArms<Task, string>({ ...options, arms: fewer })).rejects.toThrow('another plan')
  await expect(
    runArms<Task, string>({ ...options, budget: { axis: 'usd', cap: 1, decideAt: 2 } }),
  ).rejects.toThrow('no more than the cap')
  const edited = await scoreCheckpoints({
    runDir,
    storage,
    tasks: [{ ...tasks[0]!, brief: 'edited' }],
    judges: [judge('v3')],
  })
  expect(edited).toMatchObject({ scored: 0, reused: 0 })
  expect(new Set(edited.unscored.map(({ reason }) => reason))).toEqual(
    new Set([
      "task 'one' differs from the one the attempt was given",
      "task 'two' was not supplied",
    ]),
  )
  expect(dispatches).toBe(before)
})

it('loses only the work JSON cannot carry, and takes the arms in any order', async () => {
  let dispatches = 0
  const arm = (ref: string, answer: unknown) => ({
    ref,
    run: async () => {
      dispatches += 1
      return answer
    },
  })
  const tasks = [{ id: 'one', kind: 'synthetic' }]
  const options = {
    runDir: 'mem://unretained',
    storage: inMemoryCampaignStorage(),
    tasks,
    baseline: 'whole',
    expectUsage: 'off' as const,
  }
  const [whole, cut, odd] = [
    arm('whole@1', 'party \u{1f389}'),
    arm('cut@1', 'party \u{1f389}'.slice(0, 7)),
    arm('odd@1', new Map([['answer', 1]])),
  ]
  const campaign = await runArms({ ...options, arms: { whole, cut, odd } })
  expect(campaign.cells.map(({ error }) => error)).toEqual([undefined, undefined, undefined])

  const judged: unknown[] = []
  const judges: JudgeConfig<unknown, Scenario>[] = [
    {
      name: 'fixed',
      judgeVersion: 'v1',
      dimensions: [],
      score: ({ artifact }) => {
        judged.push(artifact)
        return { composite: 1, dimensions: {}, notes: '' }
      },
    },
  ]
  const pass = await scoreCheckpoints({ ...options, judges })
  expect(judged).toEqual(['party \u{1f389}'])
  expect(pass).toMatchObject({ scored: 1, reused: 0 })
  expect(pass.unscored).toHaveLength(2)
  for (const problem of ['unpaired surrogate', 'Map instance']) {
    expect(pass.unscored).toContainEqual({
      sha256: null,
      judge: 'fixed',
      reason: expect.stringContaining(problem),
    })
  }

  const again = await runArms({ ...options, arms: { odd, cut, whole } })
  expect(again.cells.every(({ cached }) => cached)).toBe(true)
  expect(dispatches).toBe(3)
})

it('changes nothing for a campaign that never checkpoints', async () => {
  let dispatches = 0
  const options = {
    runDir: directory(),
    scenarios: [{ id: 'plain', kind: 'synthetic' }],
    dispatchRef: 'never-checkpoints',
    dispatch: async () => {
      dispatches += 1
      return 'answer'
    },
    judges: [
      {
        name: 'fixed',
        judgeVersion: 'v1',
        dimensions: [{ key: 'k', description: 'd' }],
        score: () => ({ composite: 1, dimensions: { k: 1 }, notes: '' }),
      },
    ],
    reps: 2,
    expectUsage: 'off' as const,
  }
  const campaign = await runCampaign(options)
  // SHA-256 of the canonical manifest, as releases before checkpoints computed it.
  expect(campaign.manifestHash).toBe(
    'c3ea22e86563676e2ad3c3c42f5e754e514f7c02743f7f55782b6b5861a9fd58',
  )
  const { dir } = readAttempts(options)[0]!
  expect(readdirSync(dir).sort()).toEqual(['artifacts', 'identity.json', 'result.json', 'trace'])
  const cached = JSON.parse(readFileSync(join(dir, '../../../cached-result.json'), 'utf8'))
  expect(Object.keys(cached)).not.toContain('checkpoints')
  expect(cached.attemptEnd).toMatchObject({ spend: { tokens: null, usd: null, source: null } })
  expect((await runCampaign(options)).cells.every((cell) => cell.cached)).toBe(true)
  expect(dispatches).toBe(2)

  // Work of an ordinary campaign is judged against the scenario it was given, and no other.
  const { runDir, scenarios, judges } = options
  const altered = [{ ...scenarios[0]!, kind: 'altered' }]
  expect(await scoreCheckpoints({ runDir, tasks: altered, judges })).toMatchObject({
    scored: 0,
    unscored: [{ reason: expect.stringContaining('differs') }, {}],
  })
  expect(await scoreCheckpoints({ runDir, tasks: scenarios, judges })).toEqual({
    scored: 1,
    reused: 0,
    unscored: [],
  })
})
