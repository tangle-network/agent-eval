import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it, onTestFinished, vi } from 'vitest'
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
import { meanConfidenceInterval } from '../src/statistics'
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

// The directory name is filesystem safe. Use the identity on disk to join it to the arm roster.
function latestAttempts(runDir: string) {
  const byCell = new Map<string, { cell: string; attempt: string }>()
  for (const name of readdirSync(runDir)) {
    const cell = join(runDir, name)
    const latest = join(cell, 'latest-attempt.json')
    if (!existsSync(latest)) continue
    const { runAttemptId, number } = JSON.parse(readFileSync(latest, 'utf8'))
    const attempt = join(cell, 'attempts', runAttemptId, `attempt-${number}`)
    const { cellId } = JSON.parse(readFileSync(join(attempt, 'identity.json'), 'utf8'))
    byCell.set(cellId, { cell, attempt })
  }
  return byCell
}

const metered = (tokens: number) => ({
  meter: { tokens, source: 'synthetic meter', covers: 'attempt' as const },
})
const pay = (
  ctx: DispatchContext,
  tokens: number,
  during: () => Promise<void> = async () => {},
  channel = 'agent',
) =>
  ctx.cost.runPaidCall({
    channel,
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
  // Even with a third lost to outages, the survivors must meet BOOTSTRAP_GATE_MIN_N.
  const tasks = Array.from({ length: 30 }, (_, i) => ({ id: `task-${i}`, kind: 'synthetic' }))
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
  expect(restless.bestObserved.looks).toBe(600)
  expect(restless.bestObserved.mean! - steady.bestObserved.mean!).toBeGreaterThan(0.1)
  expect(verdicts.restless!.verdict).toBe('not-shown')
  expect(Math.abs(verdicts.restless!.observed.delta)).toBeLessThan(0.05)

  expect(at(analysis, 'crowd', 1_000).submitted).toEqual(steady.submitted)
  expect(verdicts.crowd).toMatchObject({ verdict: 'not-shown', why: expect.stringContaining('tie') })
  expect(analysis.distinctSubmitted).toMatchObject({ steady: 30, crowd: 30, restless: 600 })

  // Controls: a real difference is found in both directions.
  expect(verdicts.strong!.verdict).toBe('better')
  expect(verdicts.weak!.verdict).toBe('worse')

  // The survivors alone would win; the runs that died are in the answer.
  expect(verdicts.fragile).toMatchObject({ verdict: 'not-shown', unread: 10 })
  expect(verdicts.fragile!.observed.promote).toBe(true)
  expect(verdicts.fragile!.why).toContain('depends on leaving out 10')
  expect(at(analysis, 'fragile', 1_000).submitted).toMatchObject({ assigned: 30, read: 20 })
  const { bounds, mean } = at(analysis, 'fragile', 1_000).submitted
  expect(bounds.low).toBeCloseTo((mean! * 20) / 30)
  expect(bounds.high).toBeCloseTo((mean! * 20 + 10) / 30)

  // The meter is no receipt, so what a success cost is unknown rather than free.
  const target = Object.fromEntries(analysis.target!.map((row) => [row.arm, row]))
  expect(target.strong).toEqual({ arm: 'strong', reached: 30, of: 30, spendPerSuccess: null })
  expect(target.weak!.reached).toBe(0)

  // Another axis chosen after the run can describe, never decide.
  const exploratory = analyzeAnytime({ runDir, storage, axis: 'elapsedMs' })
  expect(exploratory.decision).toEqual([])
  expect(exploratory.notShown[0]).toContain('exploratory')
})

const TASKS = Array.from({ length: 24 }, (_, i) => ({ id: `task-${i}`, kind: 'synthetic' }))
type Runs = (task: Scenario, ctx: DispatchContext) => Promise<Work>

/** A solo baseline that hands in 0.5 for 900 tokens, against `arms`, compared at 1,000 tokens. */
async function against(
  arms: Record<string, Runs>,
  options: {
    judges?: JudgeConfig<Work, Scenario>[]
    retry?: (work: Work) => boolean
    retryFailures?: boolean
  } = {},
) {
  const storage = inMemoryCampaignStorage()
  const runDir = 'mem://against'
  const solo: Runs = async (task, ctx) => {
    await pay(ctx, 900)
    return work(0.5, `solo on ${task.id}`)
  }
  await runArms<Scenario, Work>({
    runDir,
    storage,
    tasks: TASKS,
    baseline: 'solo',
    budget: { axis: 'tokens', cap: 2_000, decideAt: 1_000 },
    expectUsage: 'off',
    cellRetry: {
      attempts: 2,
      retryable: () => options.retryFailures === true,
      retryResult: options.retry ?? (() => false),
    },
    arms: Object.fromEntries(
      Object.entries({ solo, ...arms }).map(([arm, run]) => [arm, { ref: '1', run }]),
    ),
  })
  await scoreCheckpoints({ runDir, storage, tasks: TASKS, judges: options.judges ?? [noisy] })
  return { runDir, storage }
}
const verdictOf = ({ decision }: AnytimeAnalysis, arm: string) =>
  decision.find((row) => row.arm === arm)!

it('gives a restarted run no fresh budget', async () => {
  const started = new Set<string>()
  const analysis = analyzeAnytime(
    await against(
      {
        redraws: async (task, ctx) => {
          const again = started.has(task.id)
          started.add(task.id)
          await pay(ctx, 900)
          return work(0.75, `${again ? 'second' : 'rejected'} answer on ${task.id}`)
        },
      },
      { retry: ({ text }) => text.startsWith('rejected') },
    ),
  )
  expect(verdictOf(analysis, 'redraws').verdict).toBe('not-shown')
  expect(verdictOf(analysis, 'redraws').why).toContain('redraws: 24 started again')
  const path = analysis.paths.find(({ arm }) => arm === 'redraws')!
  expect(path).toMatchObject({ before: { tokens: 900 }, end: { tokens: 1_800 } })
  expect(path.points.map(({ at }) => at)).toEqual([1_800])

  // A process that died after its call settled and before it wrote a result: the run's ledger
  // still knows the tokens, and nobody knows the time.
  const runDir = directory()
  const run = () =>
    runArms<Scenario, Work>({
      runDir,
      tasks: TASKS.slice(0, 1),
      baseline: 'solo',
      budget: { axis: 'tokens', cap: 2_000, decideAt: 1_000 },
      expectUsage: 'off',
      arms: {
        solo: {
          ref: '1',
          run: async (_task, ctx) => {
            await pay(ctx, 900)
            return work(0.5, 'answer')
          },
        },
      },
    })
  const cellId = (await run()).cells[0]!.cellId
  const { cell, attempt } = latestAttempts(runDir).get(cellId)!
  rmSync(join(attempt, 'result.json'))
  rmSync(join(cell, 'cached-result.json'))
  await run()
  expect(analyzeAnytime({ runDir }).paths).toMatchObject([
    {
      earlier: [{ ended: 'unsettled' }],
      before: { tokens: 900, elapsedMs: null },
      end: { tokens: 1_800, elapsedMs: null },
      points: [{ at: 1_800 }],
    },
  ])
})

it('counts what an arm paid on any channel, and never what its judges cost', async () => {
  const charging: JudgeConfig<Work, Scenario> = {
    ...noisy,
    score: async (input) => {
      await input.costLedger!.runPaidCall({
        channel: 'judge',
        phase: input.costPhase!,
        actor: 'noisy',
        model: 'gpt-4.1',
        tags: input.costTags,
        execute: async () => {},
        receipt: () => ({ model: 'gpt-4.1', inputTokens: 7, outputTokens: 0, actualCostUsd: 0 }),
      })
      return noisy.score(input)
    },
  }
  const analysis = analyzeAnytime(
    await against(
      {
        led: async (task, ctx) => {
          await pay(ctx, 8_000, undefined, 'driver')
          await pay(ctx, 500)
          return work(0.75, `led on ${task.id}`)
        },
      },
      { judges: [charging] },
    ),
  )
  // By 1,000 tokens it had only been led, so it had nothing to show.
  expect(verdictOf(analysis, 'led').verdict).toBe('worse')
  expect(analysis.spend).toMatchObject([
    { arm: 'solo', inAll: { tokens: 900 }, overCap: 0 },
    { arm: 'led', inAll: { tokens: 8_500 }, overCap: 24 },
  ])
  expect(analysis.judging).toEqual({ calls: 48, tokens: 48 * 7, usd: 0 })
  expect(renderAnytimePage(analysis)).toContain('The judges cost 336 tokens')
})

it('takes no member meter for the spend of a team that works at the same time', async () => {
  /** Four members, all in an open call before any of them hands in its version. */
  const team =
    (tokens: number, meterOf: (used: number) => { tokens: number; source: string }): Runs =>
    async (task, ctx) => {
      let open = 0
      let used = 0
      let begin = () => {}
      const all = new Promise<void>((resolve) => {
        begin = resolve
      })
      await Promise.all(
        [1, 2, 3, 4].map((member) =>
          pay(ctx, tokens, async () => {
            open += 1
            if (open === 4) begin()
            await all
            used += tokens
            await ctx.checkpoint!(work(0.75, `member ${member} on ${task.id}`), {
              member: `m${member}`,
              meter: meterOf(used),
            })
          }),
        ),
      )
      return work(0.75, `team on ${task.id}`)
    }
  const shared = (tokens: number) => ({ tokens, source: 'host', covers: 'attempt' as const })
  const analysis = analyzeAnytime(
    await against({
      apart: team(900, () => ({ tokens: 900, source: 'session' })),
      together: team(200, shared),
    }),
  )
  const apart = verdictOf(analysis, 'apart')
  expect(apart.verdict).toBe('not-shown')
  expect(apart.why).toContain('apart: 24 spend unknown')
  const limits = analysis.notShown.join(' ')
  expect(limits).toContain("nothing says that the meter 'session' read everything")
  expect(analysis.spend).toMatchObject([{}, { arm: 'apart', inAll: { tokens: 3_600 } }, {}])
  // One reading of everything the four had used makes the same kind of team comparable.
  expect(verdictOf(analysis, 'together').verdict).toBe('better')
  expect(limits).toContain("together by settled receipts and the meter 'host'")
  expect(limits).toContain("24 of 24 runs place work by the meter 'host', which says that it reads")
})

it('takes a meter for the whole attempt only when it says so, however few calls there were', async () => {
  const session = (tokens: number) => ({ meter: { tokens, source: 'session' } })
  const members = async (name: string, task: Scenario, ctx: DispatchContext) => {
    await Promise.all(
      [1, 2, 3, 4].map((member) =>
        ctx.checkpoint!(work(0.75, `${name} ${member} on ${task.id}`), session(900)),
      ),
    )
    return work(0.75, `${name} on ${task.id}`)
  }
  const analysis = analyzeAnytime(
    await against({
      // Four members in one paid call. Each reads its own 900 and says nothing of the others.
      'one-call': async (task, ctx) => {
        await pay(ctx, 3_600, async () => {
          await members('one-call', task, ctx)
        })
        return work(0.75, `one-call on ${task.id}`)
      },
      // The lead reads itself while its workers spend 8,000 more in the same call.
      led: async (task, ctx) => {
        await pay(ctx, 8_900, () =>
          ctx.checkpoint!(work(0.75, `lead on ${task.id}`), session(900)).then(() => {}),
        )
        return work(0.75, `led on ${task.id}`)
      },
      // The same four members, paid where the ledger cannot see them.
      outside: (task, ctx) => members('outside', task, ctx),
    }),
  )
  for (const arm of ['one-call', 'led', 'outside']) {
    expect.soft(verdictOf(analysis, arm).verdict, arm).toBe('not-shown')
    expect.soft(verdictOf(analysis, arm).why).toContain(`${arm}: 24 spend unknown`)
  }
})

it('places no work by receipts that hold less than the arm itself read', async () => {
  const started = new Set<string>()
  // A subscription does the work and only its critic is paid through the ledger.
  const subscribed =
    (name: string, meter: { tokens: number; source: string; covers?: 'attempt' }): Runs =>
    async (task, ctx) => {
      if (meter.covers) await pay(ctx, 100)
      await ctx.checkpoint!(work(0.75, `${name} draft on ${task.id}`), { meter })
      if (!meter.covers) await pay(ctx, 100)
      return work(0.75, `${name} on ${task.id}`)
    }
  const run = await against(
    {
      whole: subscribed('whole', { tokens: 9_000, source: 'session', covers: 'attempt' }),
      unsaid: subscribed('unsaid', { tokens: 9_000, source: 'session' }),
      // Read its session only in the attempt that failed.
      again: async (task, ctx) => {
        await pay(ctx, 100)
        if (started.has(task.id)) return work(0.75, `again on ${task.id}`)
        started.add(task.id)
        await ctx.checkpoint!(work(0.75, `again draft on ${task.id}`), metered(9_000))
        throw new Error('synthetic: the session was closed')
      },
      // Its first attempt paid nothing here, and neither did most of the work of its second.
      late: async (task, ctx) => {
        const first = !started.has(`late ${task.id}`)
        started.add(`late ${task.id}`)
        if (first) throw new Error('synthetic: the session did not open')
        await ctx.checkpoint!(work(0.75, `late draft on ${task.id}`), {
          meter: { tokens: 9_000, source: 'session' },
        })
        await pay(ctx, 100)
        return work(0.75, `late on ${task.id}`)
      },
    },
    { retryFailures: true },
  )
  const analysis = analyzeAnytime(run)
  for (const arm of ['whole', 'unsaid', 'again', 'late']) {
    expect.soft(verdictOf(analysis, arm).verdict, arm).toBe('not-shown')
    expect.soft(verdictOf(analysis, arm).why).toContain(`${arm}: 24 spend unknown`)
    expect.soft(analysis.notShown.join(' ')).toContain(`That the ledger holds all ${arm} spent`)
  }
  const late = analysis.paths.filter(({ arm }) => arm === 'late')
  expect.soft(late.every(({ before }) => before.tokens === null)).toBe(true)
  // No meter gives a time, so the same runs keep theirs.
  const timed = analyzeAnytime({ ...run, axis: 'elapsedMs' })
  expect(timed.paths.every(({ points }) => points.every(({ at }) => at !== null))).toBe(true)
})

it('reads a resumed session and two meters for what they say', async () => {
  const started = new Set<string>()
  const analysis = analyzeAnytime(
    await against(
      {
        // Its second attempt resumes the session of the first, whose meter goes on.
        resumed: async (task, ctx) => {
          const first = !started.has(task.id)
          started.add(task.id)
          await pay(ctx, first ? 600 : 300)
          if (first) throw new Error('synthetic: the session was closed')
          const done = work(0.75, `resumed on ${task.id}`)
          await ctx.checkpoint!(done, { meter: { ...metered(900).meter, resumed: true } })
          return done
        },
        two: async (task, ctx) => {
          const done = work(0.75, `two on ${task.id}`)
          await ctx.checkpoint!(done, { meter: { tokens: 300, source: 'lead', covers: 'attempt' } })
          await ctx.checkpoint!(done, { meter: { tokens: 400, source: 'crew', covers: 'attempt' } })
          return done
        },
      },
      { retryFailures: true },
    ),
  )
  const path = analysis.paths.find(({ arm }) => arm === 'resumed')!
  expect.soft(path).toMatchObject({ before: { tokens: 600 }, end: { tokens: 900 } })
  expect.soft(verdictOf(analysis, 'resumed').verdict).toBe('better')
  expect(analysis.notShown.join(' ')).toContain(
    "on 24 of 24 runs it gave readings of the meters 'crew', 'lead'",
  )
})

it('takes a session for fresh unless told, and names meters that fell or were two', async () => {
  const started = new Set<string>()
  const isFirst = (name: string, task: Scenario) => {
    const first = !started.has(`${name} ${task.id}`)
    started.add(`${name} ${task.id}`)
    return first
  }
  const analysis = analyzeAnytime(
    await against(
      {
        // What the first attempt paid would hide what the second read beside its own receipts.
        fresh: async (task, ctx) => {
          const first = isFirst('fresh', task)
          await pay(ctx, first ? 600 : 100)
          if (first) throw new Error('synthetic: the session was closed')
          const done = work(0.75, `fresh on ${task.id}`)
          await ctx.checkpoint!(done, metered(700))
          return done
        },
        // Pays nothing here, and its reading counts more than this attempt.
        carried: async (task, ctx) => {
          const done = work(0.75, `carried on ${task.id}`)
          await ctx.checkpoint!(done, { meter: { ...metered(900).meter, resumed: true } })
          return done
        },
        falls: async (task, ctx) => {
          await pay(ctx, 900)
          const done = work(0.75, `falls on ${task.id}`)
          await ctx.checkpoint!(done, metered(500))
          await ctx.checkpoint!(done, metered(300))
          return done
        },
        // Two meters below the receipts, and only in the attempt that failed.
        pair: async (task, ctx) => {
          const done = work(0.75, `pair on ${task.id}`)
          await pay(ctx, 400)
          if (!isFirst('pair', task)) return done
          await ctx.checkpoint!(done, { meter: { tokens: 300, source: 'lead' } })
          await ctx.checkpoint!(done, { meter: { tokens: 350, source: 'crew' } })
          throw new Error('synthetic: the team fell apart')
        },
      },
      { retryFailures: true },
    ),
  )
  const said = analysis.notShown.join(' ')
  const path = (arm: string) => analysis.paths.find((each) => each.arm === arm)!
  expect.soft(path('fresh')).toMatchObject({ before: { tokens: 600 }, end: { tokens: null } })
  expect.soft(verdictOf(analysis, 'fresh').verdict).toBe('not-shown')
  expect.soft(said).toContain('That the ledger holds all fresh spent')
  expect.soft(path('carried').points.every(({ at }) => at === null)).toBe(true)
  // The receipts give these two their spend, and the page says what may be missing from it.
  for (const arm of ['falls', 'pair']) {
    expect.soft(verdictOf(analysis, arm).verdict, arm).toBe('better')
  }
  for (const line of [
    "falls had spent more than it says: on 24 of 24 runs a reading of 'synthetic meter' was below",
    "pair had spent more than it says: on 24 of 24 runs it gave readings of the meters 'crew', 'lead'",
  ]) {
    expect.soft(said).toContain(line)
  }
})

it('charges nothing for an attempt that provably paid nothing', async () => {
  const started = new Set<string>()
  const stumble = (name: string, task: Scenario) => {
    const key = `${name} ${task.id}`
    if (Number(task.id.slice(5)) >= 6 || started.has(key)) return
    started.add(key)
    throw new Error('synthetic: the workspace never opened')
  }
  const analysis = analyzeAnytime(
    await against(
      {
        stumbles: async (task, ctx) => {
          stumble('stumbles', task)
          await pay(ctx, 900)
          return work(0.75, `stumbles on ${task.id}`)
        },
        // Pays where the ledger cannot see it, so an empty ledger proves nothing about it.
        elsewhere: async (task, ctx) => {
          stumble('elsewhere', task)
          const done = work(0.75, `elsewhere on ${task.id}`)
          await ctx.checkpoint!(done, metered(900))
          return done
        },
      },
      { retryFailures: true },
    ),
  )
  expect(verdictOf(analysis, 'stumbles').verdict).toBe('better')
  const first = (arm: string) =>
    analysis.paths.find((path) => path.arm === arm && path.taskId === 'task-0')!
  expect(first('stumbles')).toMatchObject({
    earlier: [{ ended: 'dispatch-failed' }],
    before: { tokens: 0, usd: 0 },
    end: { tokens: 900 },
  })
  expect(first('elsewhere')).toMatchObject({ earlier: [{}], before: { tokens: null } })
  expect(verdictOf(analysis, 'elsewhere').verdict).toBe('not-shown')
})

it('scores an arm that hands in nothing at the bottom', async () => {
  const analysis = analyzeAnytime(
    await against({
      silent: async (_task, ctx) => {
        await pay(ctx, 900)
        return null as unknown as Work
      },
    }),
  )
  const silent = verdictOf(analysis, 'silent')
  expect(silent.verdict).toBe('worse')
  expect(silent.why).toContain('silent had handed in nothing on 24 of 24 runs, which score 0')
  expect(at(analysis, 'silent', 1_000).submitted).toMatchObject({ read: 24, empty: 24, mean: 0 })
})

it('prints beside a verdict who decided, the deciding interval, the spend and the collapses', async () => {
  const judge = (name: string, of: (quality: number) => number): JudgeConfig<Work, Scenario> => ({
    ...noisy,
    name,
    score: ({ artifact: { quality } }) => ({
      dimensions: { quality: of(quality) },
      composite: of(quality),
      notes: 'as planted',
    }),
  })
  const index = (task: Scenario) => Number(task.id.slice(5))
  const gains = TASKS.map((_, i) => 0.2 + (i - 11.5) * 0.01)
  const run = await against(
    {
      steady: async (task, ctx) => {
        await pay(ctx, 900)
        return work(0.5 + gains[index(task)]!, `steady on ${task.id}`)
      },
      // Much cheaper and better on average, and useless on two tasks.
      erratic: async (task, ctx) => {
        await pay(ctx, 100)
        const i = index(task)
        return work(i < 2 ? 0.05 : 0.75 + i / 1_000, `erratic on ${task.id}`)
      },
    },
    { judges: [judge('kind_judge', (q) => q), judge('harsh_judge', (q) => 1 - q)] },
  )
  const analysis = analyzeAnytime({
    ...run,
    value: (scores) => scores.kind_judge?.composite ?? null,
  })
  expect(verdictOf(analysis, 'steady').verdict).toBe('better')
  expect(verdictOf(analysis, 'erratic').verdict).toBe('better')

  // Soft, so that one run against an older source names every line it lacks.
  const page = renderAnytimePage(analysis)
  const student = meanConfidenceInterval(gains, 0.975)
  const [low, high] = [student.low!, student.high!].map((x) => Number(x.toFixed(3)))
  expect.soft(page).toContain('Decided by a value read from kind_judge')
  expect.soft(page).toContain('Whether harsh_judge would rank the arms alike')
  expect.soft(verdictOf(analysis, 'steady').why).toContain(`97.5% interval +${low} to +${high}`)
  expect.soft(page).toContain('had cost 100 tokens on average for erratic and 900 for solo')
  expect.soft(page).toContain('-0.45 on task-0')
  expect.soft(page).toContain('it lost 0.25 or more on 2 of 24 units')
  // Twenty-four units without a collapse do not show that there is none.
  expect.soft(page).toContain('24 units cannot rule one out on up to 12% of tasks')
})

it('says beside a verdict who handed in late, and what rare gains could overturn it', async () => {
  const near: JudgeConfig<Work, Scenario> = {
    ...noisy,
    name: 'near',
    score: async (input) => {
      const { composite } = await noisy.score(input)
      const quality = 0.95 * input.artifact.quality + 0.05 * composite
      return { dimensions: { quality }, composite: quality, notes: 'planted, with a little noise' }
    },
  }
  const analysis = analyzeAnytime(
    await against(
      {
        // As good as any, ten tokens too late.
        tardy: async (task, ctx) => {
          await pay(ctx, 1_010)
          return work(0.9, `tardy on ${task.id}`)
        },
        dull: async (task, ctx) => {
          await pay(ctx, 900)
          return work(0.4, `dull on ${task.id}`)
        },
        // Worse on most tasks, and far better on two.
        streaky: async (task, ctx) => {
          await pay(ctx, 900)
          return work(Number(task.id.slice(5)) < 2 ? 0.95 : 0.3, `streaky on ${task.id}`)
        },
      },
      { judges: [near] },
    ),
  )
  for (const { verdict } of analysis.decision) expect(verdict).toBe('worse')
  const page = renderAnytimePage(analysis)
  expect.soft(page).toContain('tardy handed in later on 24 of them, at 1,010 tokens')
  expect.soft(page).toContain('24 with nothing handed in, 24 of them later')
  expect.soft(page).toContain('That streaky is worse on every task: it gained 0.25 or more on 2')
  expect.soft(page).toContain('Whether dull wins big now and then: no unit gained 0.25 or more')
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
  expect(Math.max(...early.map(({ submitted: s }) => s.read - s.empty))).toBeGreaterThan(0)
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
    'a-solo': 0,
    'b-outage': 0,
  })
  expect(reasons(analysis, 200)).toEqual({
    'a-solo': 0.4,
    'b-outage': 'stopped-early',
    'c-unformed': 'spend-unknown',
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
  expect(reasons(fault, 200)).toMatchObject({ 'b-outage': 0.7, 'c-unformed': 0 })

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
  for (const limit of [
    ...['not an agent', 'take turns', 'no run recorded a model call'],
    ...['Anything about teams of agents: no model ran here', 'choose between routes by length'],
  ]) {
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
  const attempts = latestAttempts(runDir)
  for (const { arm } of analysis.arms) {
    const values = cells
      .filter((cell) => cell.arm === arm)
      .flatMap(({ cellId, taskId }) => {
        const { attempt } = attempts.get(cellId)!
        const rows = readFileSync(join(attempt, 'checkpoints.jsonl'), 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
          .filter((row) => row.submitted && row.elapsedMs <= budgetMs)
        const latest = rows.at(-1)
        return latest ? [scores.get(`${taskId} ${latest.sha256}`)!] : []
      })
    const { submitted } = at(analysis, arm, budgetMs)
    expect(submitted.read - submitted.empty).toBe(values.length)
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

it('shows arms, judges and dimensions by the names their owner gave them', async () => {
  // Every name here is also the name of a field that holds something private.
  const fields = ['mobile', 'ip', 'secret', 'user_id']
  const named: JudgeConfig<Work, Scenario> = {
    ...noisy,
    name: 'secret',
    dimensions: fields.map((key) => ({ key, description: 'synthetic' })),
    score: ({ artifact }) => ({
      dimensions: Object.fromEntries(fields.map((key) => [key, artifact.quality])),
      composite: artifact.quality,
      notes: 'planted quality',
    }),
  }
  const analysis = analyzeAnytime(
    await against(
      {
        email: async (task, ctx) => {
          await pay(ctx, 900)
          return work(0.625, `email on ${task.id}`)
        },
      },
      { judges: [named] },
    ),
  )
  const shared = shareableAnytime(analysis)
  expect.soft(shared.judges).toEqual(analysis.judges)
  expect.soft(shared.distinctSubmitted).toEqual(analysis.distinctSubmitted)
  expect
    .soft(shared.paths.map(({ points }) => points.map(({ scores }) => scores)))
    .toEqual(analysis.paths.map(({ points }) => points.map(({ scores }) => scores)))
  const page = renderAnytimePage(analysis)
  for (const name of [...fields, 'email']) expect.soft(page).toContain(name)
})

it('removes credentials, personal data and local paths unless the page is private', async () => {
  const runDir = directory()
  const secret = 'sk-ant-api03-synthetic0000000000000000'
  const planted = [
    ...[secret, 'synthetic.person@example.com', homedir()],
    ...['/workspace/customer-x', 'customer y', 'customer-z'],
    ...['customer-q', '203.0.113.9', '1 Main St', 'customer-r', '203.0.113.10', 'customer-s'],
    ...['customer-t', 'customer-u', 'customer-v', 'customer-w', 'customer-aa', 'customer-ab'],
    ...['customer-ac', '203.0.113.11', '203.0.113.12', '203.0.113.13', '203.0.113.14'],
    ...['synthetic-box', 'synthetic-owner', runDir],
  ]
  const kept = [
    ...['an ordinary draft', 'a structured draft', 'a draft as text'],
    ...['https://example.com/home/page', 'GET /api/v1/users', 'an ordinary line'],
  ]
  // The names a machine has are its own, so the test gives it some.
  const builtin = process.getBuiltinModule
  const named = vi.spyOn(process, 'getBuiltinModule').mockImplementation(((id: string) =>
    id === 'node:os'
      ? {
          ...builtin.call(process, 'node:os'),
          hostname: () => 'synthetic-box.example',
          userInfo: () => ({ username: 'synthetic-owner' }),
        }
      : builtin.call(process, id)) as typeof process.getBuiltinModule)
  onTestFinished(() => named.mockRestore())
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
          // Fields and line breaks inside structured work, as it is and as JSON text.
          await ctx.checkpoint!({
            title: 'a structured draft',
            log: 'log:\n/workspace/customer-q/private.txt',
            ip_address: '203.0.113.9',
            street_address: '1 Main St',
          })
          await ctx.checkpoint!(
            JSON.stringify({
              title: 'a draft as text',
              log: 'log:\n\t/workspace/customer-r/private.txt',
              ip_address: '203.0.113.10',
            }),
          )
          await ctx.checkpoint!('cc -I/workspace/customer-s/include C:/work/customer-t/a.c')
          await ctx.checkpoint!(String.raw`saved to C:\\work\\customer-z\\out.txt`)
          // Behind colour codes, escapes and editor links.
          await ctx.checkpoint!(
            '\u001b[31m/workspace/customer-u/a.c\u001b[0m in\u001b[1m/workspace/customer-v/b.c',
          )
          await ctx.checkpoint!(
            String.raw`log \u000a/workspace/customer-w/a.c and \/workspace\/customer-aa\/b.c`,
          )
          await ctx.checkpoint!(
            'file://localhost/workspace/customer-ab/a.c vscode://file/workspace/customer-ac/b.c',
          )
          // Fields in JSON Lines, in a fenced block and in a log line.
          await ctx.checkpoint!(
            '{"note":"an ordinary line","ip_address":"203.0.113.11"}\n{"ip_address":"203.0.113.12"}',
          )
          await ctx.checkpoint!('It said:\n```json\n{\n  "ip_address": "203.0.113.13"\n}\n```')
          await ctx.checkpoint!('got {"user": {"ip_address": "203.0.113.14"}} back')
          await ctx.checkpoint!(
            'user synthetic-owner on synthetic-box.example (synthetic-box), in synthetic-owner/app',
          )
          throw new Error(`could not read ${homedir()}/notes.txt or '/mnt/customer y/notes.txt'`)
        },
      },
    },
  })
  const analysis = analyzeAnytime({ runDir })
  for (const text of [renderAnytimePage(analysis), JSON.stringify(shareableAnytime(analysis))]) {
    // Soft, so that one run against an older source names every value it lets through.
    for (const value of planted) expect.soft(text).not.toContain(value)
    for (const value of kept) expect.soft(text).toContain(value)
  }
  const own = renderAnytimePage(analysis, { private: true })
  for (const value of planted.slice(0, -1)) expect(own).toContain(value)
  expect(own).not.toContain('<script>')
})
