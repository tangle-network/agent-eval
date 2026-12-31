import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import {
  type CampaignResult,
  campaignCoverage,
  createRunCostLedger,
  fsCampaignStorage,
  type JudgeConfig,
  planCampaignRun,
  type RunCampaignOptions,
  runCampaign,
  type Scenario,
} from '../../src/campaign'
import { cellCachePath } from '../../src/campaign/cell-schedule'
import { runProfileMatrix } from '../../src/campaign/presets/run-profile-matrix'
import { ensembleJudge } from '../../src/judge-panel'

/** The worker, its drafts and every judge in this file are synthetic. */
interface Draft {
  synthetic: true
  text: string
}

type Options = RunCampaignOptions<Scenario, Draft>

/** One task, a worker that writes a new draft each time it runs, and the given judges. */
function campaign(judges: JudgeConfig<Draft>[]) {
  const runDir = mkdtempSync(join(tmpdir(), 'failed-judge-resume-'))
  onTestFinished(() => rmSync(runDir, { recursive: true, force: true }))
  const worker = { runs: 0 }
  const options = (): Options => ({
    runDir,
    scenarios: [{ id: 'task', kind: 'synthetic' }],
    dispatchRef: 'worker/1',
    expectUsage: 'off',
    judges,
    dispatch: async () => {
      worker.runs += 1
      return { synthetic: true, text: `draft ${worker.runs}` }
    },
  })
  return {
    runDir,
    worker,
    plan: (over: Partial<Options> = {}) => planCampaignRun({ ...options(), ...over }),
    cachePath: cellCachePath(runDir, 'task:0'),
    run: (over: Partial<Options> = {}) => runCampaign({ ...options(), ...over }),
  }
}

type Answer = 'reports a failure' | 'throws' | 'scores'

/** A free judge that gives the next answer each time it is asked, and notes that it was. */
function answering(name: string, answers: Answer[], asked: string[] = []): JudgeConfig<Draft> {
  return {
    name,
    judgeVersion: `${name}/1`,
    dimensions: [],
    score() {
      asked.push(name)
      const answer = answers.shift()
      if (answer === undefined) throw new Error(`judge '${name}' was asked once too often`)
      if (answer === 'throws') throw new Error('synthetic judge failure')
      const score = { composite: answer === 'scores' ? 1 : 0, dimensions: {}, notes: '' }
      return answer === 'scores' ? score : { ...score, failed: true }
    },
  }
}

/** A judge that pays `costUsd` for one call of at most 0.6 and then reports a failure. */
function payingAndFailing(costUsd: number, asked: string[]): JudgeConfig<Draft> {
  return {
    name: 'paid',
    judgeVersion: 'paid/1',
    dimensions: [],
    async score({ costLedger, costPhase, costTags, signal }) {
      asked.push('paid')
      const paid = await costLedger!.runPaidCall({
        channel: 'judge',
        phase: costPhase ?? 'judge',
        actor: 'paid',
        model: 'synthetic-model',
        signal,
        tags: { ...costTags },
        maximumCharge: { externallyEnforcedMaximumUsd: 0.6 },
        execute: async () => costUsd,
        receipt: (actualCostUsd) => ({
          model: 'synthetic-model',
          inputTokens: 1,
          outputTokens: 1,
          actualCostUsd,
        }),
      })
      if (!paid.succeeded && !paid.receipt) throw paid.error
      return { composite: 0, dimensions: {}, notes: '', failed: true }
    },
  }
}

/** Every warning the campaign prints during the test. */
function warnings(): string[] {
  const printed: string[] = []
  const warn = vi.spyOn(console, 'warn').mockImplementation((text) => void printed.push(text))
  onTestFinished(() => warn.mockRestore())
  return printed
}

const complete = ({ cells, scenarios, reps }: CampaignResult<Draft>) =>
  campaignCoverage(cells, scenarios, reps, true).complete

it('asks a panel that lost a model again about the stored draft, and runs no worker', async () => {
  const asked: string[] = []
  let outage = true
  const panel = ensembleJudge({
    name: 'panel',
    judgeVersion: 'panel/1',
    dimensions: ['quality'],
    models: ['model-a', 'model-b'],
    crossFamily: false,
    async scoreWith(model, { artifact }) {
      asked.push(`${model} on ${(artifact as Draft).text}`)
      if (model === 'model-b' && outage) throw new Error('synthetic outage')
      return { model, perDimension: { quality: model === 'model-a' ? 0.25 : 0.75 } }
    },
  })
  const steady: JudgeConfig<Draft> = {
    name: 'steady',
    judgeVersion: 'steady/1',
    dimensions: [],
    score() {
      asked.push('steady')
      return { composite: 1, dimensions: {}, notes: '' }
    },
  }
  const { run, plan, worker } = campaign([panel, steady])

  const first = await run()
  expect(first.cells[0]!.error).toBeUndefined()
  expect(first.cells[0]!.judgeScores.panel).toMatchObject({
    composite: 0.25,
    failedJudges: ['model-b'],
  })
  expect(complete(first)).toBe(false)
  expect(asked).toHaveLength(3)

  // The model is still down. Both panel models see the same draft, and the other judge is done.
  const second = await run()
  expect(asked).toHaveLength(5)
  expect(asked.slice(3).sort()).toEqual(['model-a on draft 1', 'model-b on draft 1'])
  expect(complete(second)).toBe(false)

  expect(plan()).toMatchObject({
    cellsToJudge: 1,
    cells: [{ status: 'cached', reason: 'judge-failed' }],
  })
  await run({ reuseFailedCells: true })
  expect(asked).toHaveLength(5)

  outage = false
  const third = await run()
  expect(third.cells[0]).toMatchObject({ cached: true, artifact: { text: 'draft 1' } })
  expect(third.cells[0]!.judgeScores.panel!.composite).toBe(0.5)
  expect(third.cells[0]!.judgeScores.panel!.failedJudges).toBeUndefined()
  expect(complete(third)).toBe(true)
  // Every judge call that was paid for the cell stays on it.
  expect(third.cells[0]!.costCallIds).toEqual(
    expect.arrayContaining([...first.cells[0]!.costCallIds!, ...second.cells[0]!.costCallIds!]),
  )

  expect(plan().cells[0]!.reason).toBeUndefined()
  const fourth = await run()
  expect(fourth.cells[0]!.judgeScores).toEqual(third.cells[0]!.judgeScores)
  expect(asked).toHaveLength(7)
  expect(worker.runs).toBe(1)
})

it('keeps the draft while a judge fails again', async () => {
  const answers: Answer[] = ['reports a failure', 'throws', 'scores']
  const { run, worker } = campaign([answering('judge', answers)])
  const printed = warnings()
  await run()

  const second = await run()
  expect(answers).toEqual(['scores'])
  expect(second.cells[0]).toMatchObject({ cached: true, judgeScores: { judge: { failed: true } } })
  expect(complete(second)).toBe(false)
  expect(printed).toEqual([
    expect.stringContaining('Judged again and still failing: 1.'),
    expect.stringContaining("1 cached cell(s). First, 'task:0': judge 'judge' failed: synthetic"),
  ])

  const third = await run()
  expect(third.cells[0]!.judgeScores.judge).toEqual({ composite: 1, dimensions: {}, notes: '' })
  expect(complete(third)).toBe(true)
  expect(worker.runs).toBe(1)
})

it('asks every failed judge again when the first one throws', async () => {
  const asked: string[] = []
  const { run } = campaign([
    answering('a', ['reports a failure', 'throws', 'scores'], asked),
    answering('b', ['reports a failure', 'scores'], asked),
  ])
  warnings()
  await run()
  const second = await run()
  expect(asked).toEqual(['a', 'b', 'a', 'b'])
  expect(second.cells[0]!.judgeScores).toMatchObject({ a: { failed: true }, b: { composite: 1 } })
  expect(complete(await run())).toBe(true)
  expect(asked).toEqual(['a', 'b', 'a', 'b', 'a'])
})

it('loads the cell when a paid judge call hangs, and when a crash left one open', async () => {
  let asked = 0
  const hanging: JudgeConfig<Draft> = {
    name: 'hanging',
    judgeVersion: 'hanging/1',
    dimensions: [],
    async score({ costLedger, costPhase, costTags }) {
      asked += 1
      if (asked === 1) return { composite: 0, dimensions: {}, notes: '', failed: true }
      const abort = new AbortController()
      const call = costLedger!.runPaidCall({
        channel: 'judge',
        phase: costPhase ?? 'judge',
        actor: 'hanging',
        model: 'synthetic-model',
        signal: abort.signal,
        tags: { ...costTags },
        execute: () => new Promise<never>(() => {}),
        receipt: () => ({ model: 'synthetic-model', inputTokens: 0, outputTokens: 0 }),
      })
      abort.abort(new Error('synthetic judge timeout'))
      const paid = await call
      if (!paid.succeeded) throw paid.error
      throw new Error('a call that never ends has ended')
    },
  }
  const { run, plan, cachePath, worker } = campaign([hanging])
  const printed = warnings()
  await run()
  const stored = readFileSync(cachePath, 'utf8')
  const kept = { cached: true, judgeScores: { hanging: { failed: true } } }

  const hung = await run({ dispatchShutdownTimeoutMs: 50 })
  expect(hung.cells[0]).toMatchObject(kept)
  expect(printed).toEqual([
    expect.stringContaining('Judged again and still failing: 1.'),
    expect.stringMatching(
      /did not settle within 50ms.* 1 paid call\(s\) are still open, .* createRunCostLedger.*listPending\(\)/,
    ),
  ])

  // A new ledger reads the open call from disk, as after a crash, and refuses new paid work.
  const after = await run()
  expect(after.cells[0]).toMatchObject(kept)
  expect(printed[3]).toMatch(/1 unresolved call\(s\) must be reconciled .* are still open, /)
  expect(asked).toBe(3)
  expect(JSON.parse(readFileSync(cachePath, 'utf8'))).toEqual(JSON.parse(stored))
  // Nothing was paid, so no repeat is used up.
  expect(plan().cellsToJudge).toBe(1)
  expect(worker.runs).toBe(1)
})

it("throws the run's own error when the ledger cannot count open calls", async () => {
  const { run, runDir } = campaign([answering('judge', ['reports a failure', 'throws'])])
  const scenarios = ['task', 'stuck'].map((id) => ({ id, kind: 'synthetic' }))
  const printed = warnings()
  await run({ scenarios, cellFilter: ({ scenario }) => scenario.id === 'task' })

  const costLedger = createRunCostLedger({ storage: fsCampaignStorage(), runDir })
  const summary = costLedger.summary.bind(costLedger)
  let broken = false
  costLedger.summary = (filter) => {
    if (broken) throw new Error('synthetic ledger failure')
    return summary(filter)
  }
  const resumed = run({
    scenarios,
    costLedger,
    maxConcurrency: 1,
    dispatchTimeoutMs: 50,
    dispatchShutdownTimeoutMs: 50,
    dispatch: () => {
      broken = true
      return new Promise<never>(() => {})
    },
  })
  await expect(resumed).rejects.toThrow('ignored cancellation')
  expect(printed.at(-1)).toMatch(
    /'task:0': .* could not say how many paid calls are still open: synthetic ledger failure$/,
  )
})

it('counts a paid call that settles after its judge gave up on it', async () => {
  let asked = 0
  const impatient: JudgeConfig<Draft> = {
    name: 'impatient',
    judgeVersion: 'impatient/1',
    dimensions: [],
    async score({ costLedger, costPhase, costTags }) {
      asked += 1
      const failed = { composite: 0, dimensions: {}, notes: 'gave up', failed: true }
      if (asked === 1) return failed
      const limit = new AbortController()
      const call = costLedger!.runPaidCall({
        channel: 'judge',
        phase: costPhase ?? 'judge',
        actor: 'impatient',
        model: 'synthetic-model',
        signal: limit.signal,
        tags: { ...costTags },
        execute: () => new Promise<void>((resolve) => setTimeout(resolve, 100)),
        receipt: () => ({
          model: 'synthetic-model',
          inputTokens: 1,
          outputTokens: 1,
          actualCostUsd: 0.01,
        }),
      })
      limit.abort(new Error('synthetic judge timeout'))
      await call
      return failed
    },
  }
  const { run, plan } = campaign([impatient])
  warnings()
  await run()
  expect((await run()).cells[0]!.costCallIds).toHaveLength(1)
  expect(plan({ maxJudgeRepeats: 1 }).cells[0]!.reason).toBe('judge-failed-limit')
  await run({ maxJudgeRepeats: 1 })
  expect(asked).toBe(2)
})

it.each([
  { spend: 'reaches the ceiling', costUsd: 0.6, refusal: 'would exceed ceiling 1' },
  { spend: 'breaks its own maximum', costUsd: 0.9, refusal: 'exceeded its enforced maximum' },
])('loads the cell when the judge spend $spend', async ({ costUsd, refusal }) => {
  const asked: string[] = []
  const free = answering('free', ['reports a failure', 'scores'], asked)
  const { run, plan, worker } = campaign([payingAndFailing(costUsd, asked), free])
  const printed = warnings()
  await run({ costCeiling: 1 })

  const second = await run({ costCeiling: 1 })
  expect(asked).toEqual(['paid', 'free', 'paid', 'free'])
  expect(second.cells[0]).toMatchObject({
    cached: true,
    judgeScores: { paid: { failed: true }, free: { composite: 1 } },
  })
  expect(printed).toEqual([
    expect.stringContaining('Judged again and still failing: 1.'),
    expect.stringContaining(refusal),
  ])
  expect(second.cells[0]!.costCallIds).toHaveLength(1)
  expect(plan().cellsToJudge).toBe(1)
  expect(worker.runs).toBe(1)
})

it('stops paying for a judge that fails for good, and plans no more calls', async () => {
  const asked: string[] = []
  const { run, plan } = campaign([payingAndFailing(0.01, asked)])
  const printed = warnings()
  for (let runs = 0; runs < 5; runs += 1) await run()
  // The first run, then three resumes. The fifth run loads the cell.
  expect(asked).toHaveLength(4)
  expect(plan()).toMatchObject({ cellsToJudge: 0, cells: [{ reason: 'judge-failed-limit' }] })
  const stillFailing = expect.stringContaining('Judged again and still failing: 1.')
  expect(printed).toEqual([
    stillFailing,
    stillFailing,
    stillFailing,
    expect.stringMatching(/At maxJudgeRepeats \(3\): 1; raise it .* resumable: false/),
  ])

  await run({ maxJudgeRepeats: 4 })
  expect(asked).toHaveLength(5)
})

it('neither plans nor asks a judge about a cell stored without its digest', async () => {
  const answers: Answer[] = ['reports a failure', 'scores']
  const { run, plan, cachePath } = campaign([answering('judge', answers)])
  const printed = warnings()
  await run()
  const { attemptEnd, ...older } = JSON.parse(readFileSync(cachePath, 'utf8'))
  expect(attemptEnd.returned).toMatch(/^sha256:/)
  writeFileSync(cachePath, JSON.stringify(older))

  expect(plan().cells[0]!.reason).toBe('judge-failed-unverified')
  expect(plan()).toMatchObject({ cellsCached: 1, cellsToJudge: 0 })
  const loaded = await run()
  expect(loaded.cells[0]).toMatchObject({ cached: true, judgeScores: { judge: { failed: true } } })
  expect(answers).toEqual(['scores'])
  expect(printed).toEqual([expect.stringMatching(/matching digest: 1; .* resumable: false/)])
})

it('keeps the stored cell that another process changed during the judging', async () => {
  const judge = answering('judge', ['reports a failure', 'scores'])
  let duringJudging = () => {}
  const { run, cachePath } = campaign([
    {
      ...judge,
      score(input) {
        duringJudging()
        return judge.score(input)
      },
    },
  ])
  const printed = warnings()
  await run()
  const other = `${readFileSync(cachePath, 'utf8')}\n`
  duringJudging = () => writeFileSync(cachePath, other)
  const second = await run()
  expect(second.cells[0]!.judgeScores.judge).toMatchObject({ composite: 1 })
  expect(readFileSync(cachePath, 'utf8')).toBe(other)
  expect(printed).toEqual([expect.stringContaining('another process changed the stored cell')])
})

it('keeps the stored cell that another process changed after it was checked', async () => {
  const answers: Answer[] = ['reports a failure', 'scores']
  const { run, cachePath } = campaign([answering('judge', answers)])
  warnings()
  await run()
  const other = `${readFileSync(cachePath, 'utf8')}\n`
  // The retry rule sees the output after the cell was read and before its judges are asked.
  const retryResult = () => {
    writeFileSync(cachePath, other)
    return false
  }
  await run({ cellRetry: { attempts: 1, retryable: () => false, retryResult } })
  expect(answers).toEqual([])
  expect(readFileSync(cachePath, 'utf8')).toBe(other)
})

it('warns once however many cells had a problem', async () => {
  const scenarios = ['one', 'two', 'three'].map((id) => ({ id, kind: 'synthetic' }))
  const failures: Answer[] = ['reports a failure', 'reports a failure', 'reports a failure']
  const { run } = campaign([answering('judge', [...failures, 'throws', 'throws', 'throws'])])
  const printed = warnings()
  await run({ scenarios })
  await run({ scenarios })
  expect(printed).toEqual([
    expect.stringContaining('Judged again and still failing: 3.'),
    expect.stringMatching(/went wrong on 3 cached cell\(s\)\. First, /),
  ])
})

it('lets a profile matrix set the limit', async () => {
  const runDir = mkdtempSync(join(tmpdir(), 'failed-judge-matrix-'))
  onTestFinished(() => rmSync(runDir, { recursive: true, force: true }))
  const asked: string[] = []
  const failures: Answer[] = ['reports a failure', 'reports a failure', 'reports a failure']
  warnings()
  const matrix = async (over: { maxJudgeRepeats?: number }) => {
    const { campaigns } = await runProfileMatrix<Scenario, Draft>({
      profiles: [{ name: 'synthetic', model: { default: 'synthetic/model@2026-12-01' } }],
      scenarios: [{ id: 'task', kind: 'synthetic' }],
      judges: [answering('judge', failures, asked)],
      dispatch: async () => ({ synthetic: true, text: 'draft' }),
      runDir,
      commitSha: 'synthetic',
      integrity: 'off',
      ...over,
    })
    return Object.values(campaigns)[0]!.cells[0]!
  }
  await matrix({})
  await matrix({})
  expect(asked).toHaveLength(2)
  expect(await matrix({ maxJudgeRepeats: 0 })).toMatchObject({
    cached: true,
    judgeScores: { judge: { failed: true } },
  })
  expect(asked).toHaveLength(2)
})
