import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import {
  type CampaignResult,
  campaignCoverage,
  type JudgeConfig,
  planCampaignRun,
  type RunCampaignOptions,
  runCampaign,
  type Scenario,
} from '../../src/campaign'
import { cellCachePath } from '../../src/campaign/cell-schedule'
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
    plan: () => planCampaignRun(options()),
    run: (over: Partial<Options> = {}) => runCampaign({ ...options(), ...over }),
  }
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

  expect(plan().cells).toMatchObject([{ status: 'cached', reason: 'judge-failed' }])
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

it('keeps the draft while a judge fails again, and loads a cell stored without its digest', async () => {
  const answers = ['reports a failure', 'throws', 'scores']
  const judge: JudgeConfig<Draft> = {
    name: 'judge',
    judgeVersion: 'judge/1',
    dimensions: [],
    score() {
      const answer = answers.shift()
      if (answer === 'throws') throw new Error('synthetic judge failure')
      if (answer === undefined) throw new Error('the judge was asked once too often')
      const score = { composite: answer === 'scores' ? 1 : 0, dimensions: {}, notes: '' }
      return answer === 'scores' ? score : { ...score, failed: true }
    },
  }
  const { run, runDir, worker } = campaign([judge])
  const first = await run()
  const { cellId } = first.cells[0]!
  const path = cellCachePath(runDir, cellId)

  // An older cell names no digest of its output. It loads as it was stored.
  const stored = readFileSync(path, 'utf8')
  const { attemptEnd, ...older } = JSON.parse(stored)
  expect(attemptEnd.returned).toMatch(/^sha256:/)
  writeFileSync(path, JSON.stringify(older))
  const stillFailed = { cached: true, judgeScores: { judge: { failed: true } } }
  expect((await run()).cells[0]).toMatchObject(stillFailed)
  expect(answers).toEqual(['throws', 'scores'])
  writeFileSync(path, stored)

  const second = await run()
  expect(answers).toEqual(['scores'])
  expect(second.cells[0]).toMatchObject(stillFailed)
  expect(complete(second)).toBe(false)

  const third = await run()
  expect(third.cells[0]!.judgeScores.judge).toEqual({ composite: 1, dimensions: {}, notes: '' })
  expect(complete(third)).toBe(true)
  expect(worker.runs).toBe(1)
})
