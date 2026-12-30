import { execFile, spawn } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it, onTestFinished } from 'vitest'
import {
  type DispatchContext,
  inMemoryCampaignStorage,
  type JudgeConfig,
  runArms,
  type Scenario,
  scoreCheckpoints,
} from '../src/campaign'
import { compare, routes } from '../examples/compare-organizations'
import { hashCanonical } from '../src/ledger-core/canonical'
import {
  type AnytimeAnalysis,
  analyzeAnytime,
  renderAnytimePage,
  shareableAnytime,
} from '../src/reporting'

/** Synthetic work: a quality planted by the test and read by the judge through noise. */
interface Work {
  synthetic: true
  quality: number
  text: string
}
const work = (quality: number, text: string): Work => ({ synthetic: true, quality, text })

const noisy: JudgeConfig<Work, Scenario> = {
  name: 'noisy',
  dimensions: [{ key: 'quality', description: 'synthetic quality' }],
  judgeVersion: '1',
  score: ({ artifact }) => {
    // Fixed by the work itself, so the same version always gets the same score.
    const draw = Number.parseInt(hashCanonical(artifact).slice(7, 15), 16) / 0xffffffff
    const composite = Math.min(1, Math.max(0, artifact.quality + (draw - 0.5) * 0.3))
    return { dimensions: { quality: composite }, composite, notes: 'planted quality plus noise' }
  },
}

const directory = () => {
  const dir = mkdtempSync(join(tmpdir(), 'anytime-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
const metered = (tokens: number) => ({ meter: { tokens, source: 'synthetic meter' } })
const pay = (ctx: DispatchContext, tokens: number, during: () => Promise<void> = async () => {}) =>
  ctx.cost.runPaidCall({
    actor: 'worker',
    model: 'gpt-4.1',
    execute: during,
    receipt: () => ({
      model: 'gpt-4.1',
      inputTokens: tokens,
      outputTokens: 0,
      actualCostUsd: tokens / 1e6,
    }),
  })
const at = ({ curves }: AnytimeAnalysis, arm: string, budget: number) =>
  curves.find((point) => point.arm === arm && point.at === budget)!

it('compares submitted work at the declared budget, not looks, size, time or the runs that survived', async () => {
  const storage = inMemoryCampaignStorage()
  const runDir = 'mem://organizations'
  const tasks = Array.from({ length: 24 }, (_, i) => ({ id: `task-${i}`, kind: 'synthetic' }))
  const once = (name: string, quality: number) => async (task: Scenario, ctx: DispatchContext) => {
    const done = work(quality, `${name} on ${task.id}`)
    await ctx.checkpoint!(done, metered(900))
    return done
  }
  await runArms<Scenario, Work>({
    runDir,
    storage,
    tasks,
    baseline: 'steady',
    budget: { axis: 'tokens', cap: 9_000, decideAt: 1_000 },
    expectUsage: 'off',
    arms: {
      steady: { ref: 'steady@1', run: once('steady', 0.5) },
      // The same true quality, looked at twenty times.
      restless: {
        ref: 'restless@1',
        run: async (task, ctx) => {
          let latest = work(0.5, 'none')
          for (let i = 1; i <= 20; i++) {
            latest = work(0.5, `restless ${i} on ${task.id}`)
            await ctx.checkpoint!(latest, metered(i * 50))
          }
          return latest
        },
      },
      // Five members and nine times the tokens for the baseline's exact work.
      crowd: {
        ref: 'crowd@1',
        run: async (task, ctx) => {
          const same = work(0.5, `steady on ${task.id}`)
          for (let i = 1; i <= 5; i++) {
            await ctx.checkpoint!(same, { member: `m${i}`, ...metered(i * 1_600 - 700) })
          }
          return same
        },
      },
      strong: { ref: 'strong@1', run: once('strong', 0.75) },
      weak: { ref: 'weak@1', run: once('weak', 0.25) },
      // As strong as strong, on the two thirds of the tasks where it survives.
      fragile: {
        ref: 'fragile@1',
        run: async (task, ctx) => {
          if (Number(task.id.slice(5)) % 3 === 0) {
            await ctx.checkpoint!(work(0.75, `fragile draft on ${task.id}`), metered(100))
            throw new Error('synthetic provider outage')
          }
          return once('fragile', 0.75)(task, ctx)
        },
      },
    },
  })
  await scoreCheckpoints({ runDir, storage, tasks, judges: [noisy] })
  const analysis = analyzeAnytime({ runDir, storage, target: 0.6 })
  const verdicts = Object.fromEntries(analysis.decision.map((row) => [row.arm, row]))

  const [steady, restless] = [at(analysis, 'steady', 1_000), at(analysis, 'restless', 1_000)]
  expect(restless.bestObserved.looks).toBe(480)
  expect(restless.bestObserved.mean! - steady.bestObserved.mean!).toBeGreaterThan(0.1)
  expect(verdicts.restless!.verdict).toBe('not-shown')
  expect(Math.abs(verdicts.restless!.observed.delta)).toBeLessThan(0.05)

  expect(at(analysis, 'crowd', 1_000).submitted).toEqual(steady.submitted)
  expect(verdicts.crowd).toMatchObject({ verdict: 'not-shown', why: expect.stringContaining('tie') })
  expect(analysis.distinctSubmitted).toMatchObject({ steady: 24, crowd: 24, restless: 480 })

  // Controls: a real difference is found in both directions.
  expect(verdicts.strong!.verdict).toBe('better')
  expect(verdicts.weak!.verdict).toBe('worse')

  // The survivors alone would win; the runs that died are in the answer.
  expect(verdicts.fragile).toMatchObject({ verdict: 'not-shown', unread: 8 })
  expect(verdicts.fragile!.observed.promote).toBe(true)
  expect(verdicts.fragile!.why).toContain('depends on leaving out 8')
  expect(at(analysis, 'fragile', 1_000).submitted).toMatchObject({ assigned: 24, read: 16 })
  const { bounds, mean } = at(analysis, 'fragile', 1_000).submitted
  expect(bounds.low).toBeCloseTo((mean! * 16) / 24)
  expect(bounds.high).toBeCloseTo((mean! * 16 + 8) / 24)

  // The meter is no receipt, so what a success cost is unknown rather than free.
  const target = Object.fromEntries(analysis.target!.map((row) => [row.arm, row]))
  expect(target.strong).toEqual({ arm: 'strong', reached: 24, of: 24, spendPerSuccess: null })
  expect(target.weak!.reached).toBe(0)

  // Another axis chosen after the run can describe, never decide.
  const exploratory = analyzeAnytime({ runDir, storage, axis: 'elapsedMs' })
  expect(exploratory.decision).toEqual([])
  expect(exploratory.notShown[0]).toContain('exploratory')
})

it('gives no credit for earlier work once the arm returned something that could not be retained', async () => {
  const storage = inMemoryCampaignStorage()
  const runDir = 'mem://unretained'
  const tasks = Array.from({ length: 24 }, (_, i) => ({ id: `task-${i}`, kind: 'synthetic' }))
  await runArms<Scenario, unknown>({
    runDir,
    storage,
    tasks,
    baseline: 'steady',
    budget: { axis: 'elapsedMs', cap: 60_000, decideAt: 60_000 },
    expectUsage: 'off',
    arms: {
      steady: { ref: '1', run: async (task) => work(0.5, `steady on ${task.id}`) },
      lost: {
        ref: '1',
        run: async (task, ctx) => {
          await ctx.checkpoint!(work(0.9, `draft on ${task.id}`))
          await new Promise((resolve) => setTimeout(resolve, 25))
          return new Map([['answer', task.id]])
        },
      },
    },
  })
  await scoreCheckpoints<Scenario, Work>({ runDir, storage, tasks, judges: [noisy] })
  const analysis = analyzeAnytime({ runDir, storage, target: 0.6 })
  expect(at(analysis, 'lost', 60_000).submitted).toMatchObject({
    read: 0,
    missing: { unscored: 24 },
  })
  expect(analysis.decision).toMatchObject([{ arm: 'lost', verdict: 'not-shown', unread: 24 }])
  expect(analysis.target).toMatchObject([{ arm: 'steady' }, { arm: 'lost', reached: 0, of: 24 }])
  // Until it returned, the draft was what it had to show.
  const early = analysis.curves.filter(({ arm }) => arm === 'lost')
  expect(Math.max(...early.map(({ submitted }) => submitted.read))).toBeGreaterThan(0)
  expect(renderAnytimePage(analysis)).toContain('<td>not retained</td>')
})

it('keeps every assigned run and says why it has no reading, also while the run is going', async () => {
  const runDir = directory()
  let live: AnytimeAnalysis | undefined
  const tasks = [{ id: 'one', kind: 'synthetic' }]
  await runArms<Scenario, Work>({
    runDir,
    tasks,
    baseline: 'a-solo',
    budget: { axis: 'tokens', cap: 1_000, decideAt: 200, alsoAt: [50] },
    maxConcurrency: 1,
    dispatchTimeoutMs: 1_500,
    expectUsage: 'off',
    arms: {
      'a-solo': {
        ref: '1',
        run: async (_task, ctx) => {
          await pay(ctx, 100)
          await ctx.checkpoint!(work(0.4, 'draft'))
          await pay(ctx, 500)
          await ctx.checkpoint!(work(0.9, 'private notes'), { submitted: false })
          return work(0.6, 'answer')
        },
      },
      'b-outage': {
        ref: '1',
        run: async (_task, ctx) => {
          await pay(ctx, 120)
          ctx.trace.span('mark.handoff', { label: 'to the editor', member: 'writer' }).end()
          await ctx.checkpoint!(work(0.7, 'good draft'))
          live = analyzeAnytime({ runDir })
          throw new Error('synthetic provider outage')
        },
      },
      'c-unformed': {
        ref: '1',
        run: async () => {
          throw new Error('synthetic: no second member joined')
        },
      },
      'd-in-flight': {
        ref: '1',
        run: async (_task, ctx) => {
          await pay(ctx, 10, async () => {
            await ctx.checkpoint!(work(0.5, 'written during a call'))
            await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve))
            throw ctx.signal.reason
          })
          throw ctx.signal.reason
        },
      },
    },
  })
  const reasons = (analysis: AnytimeAnalysis, budget: number) =>
    Object.fromEntries(
      analysis.arms.map(({ arm }) => {
        const { submitted } = at(analysis, arm, budget)
        const missing = Object.entries(submitted.missing).find(([, count]) => count > 0)
        return [arm, submitted.mean ?? missing?.[0]]
      }),
    )
  expect(reasons(live!, 200)).toEqual({
    'a-solo': 'unscored',
    'b-outage': 'stopped-early',
    'c-unformed': 'no-attempt',
    'd-in-flight': 'no-attempt',
  })
  expect(live!.notShown).toContain('Quality: nothing has been judged yet.')

  const exact: JudgeConfig<Work, Scenario> = {
    ...noisy,
    name: 'exact',
    score: ({ artifact: { quality } }) => ({
      dimensions: { quality },
      composite: quality,
      notes: 'as planted',
    }),
  }
  await scoreCheckpoints({ runDir, tasks, judges: [exact] })
  const formed = (error?: string) => ({ formed: !error?.includes('joined'), reason: error })
  const analysis = analyzeAnytime({ runDir, formation: ({ error }) => formed(error) })
  // Receipts were settled here, so it does not say that no model was called.
  expect(analysis.notShown.join(' ')).not.toContain('no run recorded a model call')
  expect(reasons(analysis, 50)).toMatchObject({
    'a-solo': 'nothing-submitted',
    'b-outage': 'nothing-submitted',
  })
  expect(reasons(analysis, 200)).toEqual({
    'a-solo': 0.4,
    'b-outage': 'stopped-early',
    'c-unformed': 'nothing-submitted',
    'd-in-flight': 'spend-unknown',
  })
  const pathOf = (arm: string) => analysis.paths.find((path) => path.arm === arm)!
  expect(pathOf('d-in-flight').points).toMatchObject([{ at: null, value: 0.5 }])
  expect(pathOf('b-outage').marks).toMatchObject([
    { kind: 'handoff', label: 'to the editor', member: 'writer' },
  ])
  // Work kept but not offered raises the best score seen, never the arm's own.
  expect(at(analysis, 'a-solo', 1_000)).toMatchObject({
    submitted: { mean: 0.6 },
    bestObserved: { mean: 0.9, looks: 3 },
  })
  expect(analysis.populations.map(({ formation }) => formation.formed)).toEqual([1, 1, 0, 1])
  expect(analysis.decision.map(({ verdict }) => verdict)).toEqual(Array(3).fill('not-shown'))

  // An agent that fails keeps what it handed in; a service that fails it does not.
  const fault = analyzeAnytime({ runDir, failure: () => 'agent' })
  expect(reasons(fault, 200)['b-outage']).toBe(0.7)

  // Two versions of one judge are never mixed.
  await scoreCheckpoints({ runDir, tasks, judges: [{ ...exact, judgeVersion: '2' }] })
  expect(() => analyzeAnytime({ runDir })).toThrow("judge 'exact' scored under")
})

it('reads the same submitted scores as a script that knows only the files, for real arms and a program', async () => {
  const runDir = directory()
  const budgetMs = 120
  const analysis = await compare({ runDir, tasks: routes('towns', 2, 30), budgetMs, reps: 2 })
  expect(analysis.paths.map(({ attempt }) => attempt?.ended)).toEqual(Array(20).fill('finished'))

  // The arms are programs, and the page says so before it shows any curve.
  const shown = renderAnytimePage(analysis)
  for (const limit of ['not an agent', 'take turns', 'no run recorded a model call']) {
    expect(shown).toContain(limit)
    expect(shown.indexOf(limit)).toBeLessThan(shown.indexOf('<h2>Every run'))
  }

  const read = (...path: string[]) => readFileSync(join(runDir, ...path), 'utf8')
  const scores = new Map<string, number>()
  for (const name of readdirSync(join(runDir, 'checkpoint-scores'))) {
    if (!name.endsWith('.json')) continue
    const { taskId, sha256, score } = JSON.parse(read('checkpoint-scores', name))
    scores.set(`${taskId} ${sha256}`, score.composite)
  }
  const { cells } = JSON.parse(read('arms.json')) as {
    cells: Array<{ cellId: string; arm: string; taskId: string }>
  }
  for (const { arm } of analysis.arms) {
    const values = cells
      .filter((cell) => cell.arm === arm)
      .flatMap(({ cellId, taskId }) => {
        const { runAttemptId, number } = JSON.parse(read(cellId, 'latest-attempt.json'))
        const rows = read(cellId, 'attempts', runAttemptId, `attempt-${number}`, 'checkpoints.jsonl')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
          .filter((row) => row.submitted && row.elapsedMs <= budgetMs)
        const latest = rows.at(-1)
        return latest ? [scores.get(`${taskId} ${latest.sha256}`)!] : []
      })
    const { submitted } = at(analysis, arm, budgetMs)
    expect(submitted.read).toBe(values.length)
    if (values.length === 4) {
      expect(submitted.mean).toBeCloseTo(values.reduce((sum, value) => sum + value, 0) / 4, 12)
    }
  }
  expect(analysis.decision.map(({ verdict }) => verdict)).toEqual(Array(4).fill('not-shown'))
})

it('opens the exact versions of a killed run from the command line', async () => {
  const runDir = directory()
  const script = fileURLToPath(new URL('./campaign/checkpoints-test-process.ts', import.meta.url))
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', script, runDir], {
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    child.stdout.on('data', () => child.kill('SIGKILL'))
    child.on('error', reject)
    child.on('exit', (_code, signal) =>
      signal === 'SIGKILL' ? resolve() : reject(new Error('the run ended before it was killed')),
    )
  })
  await scoreCheckpoints<Scenario, unknown>({
    runDir,
    tasks: [{ id: 'essay', kind: 'synthetic' }],
    judges: [
      {
        name: 'length',
        dimensions: [{ key: 'length', description: 'synthetic' }],
        judgeVersion: '1',
        score: () => ({ dimensions: { length: 0.5 }, composite: 0.5, notes: 'long enough' }),
      },
    ],
  })
  const [page, data] = [join(runDir, 'page.html'), join(runDir, 'page.json')]
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
  const { stdout } = await promisify(execFile)(process.execPath, [
    ...['--import', 'tsx', cli, 'anytime', runDir],
    ...['--out', page, '--data', data],
  ])
  expect(stdout).toContain('Whether relay beats the baseline')
  const html = readFileSync(page, 'utf8')
  const link = html.match(/<a href="#(r\d+v2)">/)![1]
  const version = html.slice(html.indexOf(`id="${link}"`)).split('</article>')[0]!
  expect(version).toContain('second draft')
  expect(version).toContain('naïve')
  expect(version).toContain('long enough')
  expect(html).toContain('no result: killed, or still running')
  expect(html).not.toMatch(/<script|https?:\/\//)
  const exported = JSON.parse(readFileSync(data, 'utf8')) as AnytimeAnalysis
  expect(exported.paths.map(({ attempt }) => attempt!.ended)).toEqual(['unsettled', 'unsettled'])
})

it('removes credentials, personal data and local paths unless the page is private', async () => {
  const runDir = directory()
  const secret = 'sk-ant-api03-synthetic0000000000000000'
  const planted = [
    ...[secret, 'synthetic.person@example.com', homedir()],
    ...['/workspace/customer-x', 'customer y', 'customer-z', runDir],
  ]
  const kept = ['an ordinary draft', 'https://example.com/home/page', 'GET /api/v1/users']
  await runArms<Scenario, string>({
    runDir,
    tasks: [{ id: 'one', kind: 'synthetic' }],
    baseline: 'solo',
    expectUsage: 'off',
    arms: {
      solo: {
        ref: '1',
        run: async (_task, ctx) => {
          await ctx.checkpoint!('<script>alert(1)</script> an ordinary draft')
          await ctx.checkpoint!(`the key is ${secret}`)
          await ctx.checkpoint!('write to synthetic.person@example.com', { label: 'mail' })
          await ctx.checkpoint!(
            'read /workspace/customer-x/private.txt, then https://example.com/home/page and GET /api/v1/users',
          )
          await ctx.checkpoint!(String.raw`saved to C:\\work\\customer-z\\out.txt`)
          throw new Error(`could not read ${homedir()}/notes.txt or '/mnt/customer y/notes.txt'`)
        },
      },
    },
  })
  const analysis = analyzeAnytime({ runDir })
  for (const text of [renderAnytimePage(analysis), JSON.stringify(shareableAnytime(analysis))]) {
    for (const value of planted) expect(text).not.toContain(value)
    for (const value of kept) expect(text).toContain(value)
  }
  const own = renderAnytimePage(analysis, { private: true })
  for (const value of planted.slice(0, -1)) expect(own).toContain(value)
  expect(own).not.toContain('<script>')
})
