import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { BudgetBreachError, BudgetGuard } from '../src/budget-guard'
import { objectiveEval, runAgentControlLoop } from '../src/index'
import { budgetBreachView } from '../src/pipelines/budget-breach'
import { budgetUseView } from '../src/pipelines/budget-use'
import { TraceEmitter } from '../src/trace/emitter'
import type { BudgetSpec } from '../src/trace/schema'
import { FileSystemTraceStore } from '../src/trace/store'

// Budget use read from real producers into a file-backed trace store: the emitter ending runs the
// agent stopped, a BudgetGuard cap, an operator cancel and an unpriced model call; and the control
// runtime, which now records its stop and its steps on the Run.

const roots: string[] = []
afterAll(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))))

async function corpus() {
  const dir = await mkdtemp(join(tmpdir(), 'budget-use-'))
  roots.push(dir)
  const store = new FileSystemTraceStore({ dir })
  const ids: Record<string, string> = {}
  const run = async (
    name: string,
    budget: BudgetSpec | undefined,
    body: (emitter: TraceEmitter, clock: { t: number }) => Promise<void>,
  ) => {
    const clock = { t: 1_000_000 }
    const emitter = new TraceEmitter(store, { now: () => clock.t })
    await emitter.startRun({ scenarioId: name, ...(budget ? { budget } : {}) })
    await body(emitter, clock)
    ids[name] = emitter.runId
  }
  const call = async (
    emitter: TraceEmitter,
    usage: { inputTokens: number; outputTokens: number; costUsd?: number },
  ) => {
    const span = await emitter.llm({ name: 'turn', model: 'model-under-test', messages: [] })
    await span.end(usage)
  }

  // The agent decided it was done at 40% of its wall clock, 15% of its tokens.
  await run('agent-ended', { wallMs: 10_000, tokens: 1_000, usd: 1 }, async (e, clock) => {
    await call(e, { inputTokens: 100, outputTokens: 50, costUsd: 0.1 })
    clock.t += 4_000
    await e.endRun({ pass: true }, { by: 'policy', steps: 2, maxSteps: 10 })
  })
  // BudgetGuard refused the charge that crossed the token cap; the caller aborted the run.
  await run('capped', { wallMs: 10_000, tokens: 1_000 }, async (e, clock) => {
    const guard = new BudgetGuard(e, { tokens: 1_000 })
    await call(e, { inputTokens: 700, outputTokens: 400, costUsd: 0.2 })
    const refusal = await guard.charge({ tokens: 1_100 }).catch((error: unknown) => error)
    expect(refusal).toBeInstanceOf(BudgetBreachError)
    clock.t += 9_000
    await e.abortRun((refusal as BudgetBreachError).message, { by: 'budget' })
  })
  // An operator cancelled it a fifth of the way in.
  await run('operator-cancelled', { wallMs: 10_000, usd: 1 }, async (e, clock) => {
    await call(e, { inputTokens: 10, outputTokens: 10 })
    clock.t += 2_000
    await e.abortRun('cancelled by user', { by: 'abort' })
  })
  // No allotment at all: unmeasurable against a budget, not 0% used.
  await run('no-allotment', undefined, async (e, clock) => {
    clock.t += 1_000
    await e.endRun({ pass: false, notes: 'wrong answer' })
  })
  // Still running: no end, so no use.
  await run('still-running', { wallMs: 10_000 }, async () => {})
  // A zero dollar allotment overrun: no finite fraction, never dropped.
  await run('zero-allotment', { usd: 0 }, async (e, clock) => {
    await call(e, { inputTokens: 5, outputTokens: 5, costUsd: 0.05 })
    clock.t += 500
    await e.endRun({ pass: true })
  })
  // A model call whose span the store refused (its payload cannot serialize): the emitter counts
  // the dropped write, and the surviving span is not the run's whole consumption.
  await run('lost-span', { tokens: 1_000, usd: 1 }, async (e, clock) => {
    await call(e, { inputTokens: 100, outputTokens: 50, costUsd: 0.1 })
    await e.llm({
      name: 'turn',
      model: 'model-under-test',
      messages: [],
      inputTokens: 900,
      outputTokens: 400,
      costUsd: 0.9,
      attributes: { size: 1n },
    })
    expect(e.captureStats().dropped).toBeGreaterThan(0)
    clock.t += 1_000
    await e.endRun({ pass: true }, { by: 'policy' })
  })
  // No model call and nothing in the ledger: its dollar use is unrecorded, not 0.
  await run('no-calls', { usd: 1 }, async (e, clock) => {
    clock.t += 500
    await e.endRun({ pass: true })
  })

  // The control runtime: two steps of five allotted, then its policy stopped.
  await runAgentControlLoop<{ count: number }, { type: 'increment' }, { count: number }>({
    intent: 'count to two',
    budget: { maxSteps: 5, maxWallMs: 600_000 },
    store,
    scenarioId: 'control-loop',
    observe: ({ history }) => ({ count: history.length }),
    validate: ({ state }) => [
      objectiveEval({ id: 'counted', passed: state.count >= 2, severity: 'critical' }),
    ],
    decide: ({ history }) =>
      history.length >= 2
        ? { type: 'stop', pass: true, reason: 'counted to two' }
        : { type: 'continue', action: { type: 'increment' } },
    act: (_action, { history }) => ({ count: history.length + 1 }),
  })

  // The control runtime: its dollar budget spent through the ledger alone (no LLM spans).
  await runAgentControlLoop<{ count: number }, { type: 'increment' }, { count: number }>({
    intent: 'spend past the cap',
    budget: { maxSteps: 5, maxCostUsd: 1 },
    store,
    scenarioId: 'control-dollar-cap',
    getActionCostUsd: () => 0.6,
    observe: ({ history }) => ({ count: history.length }),
    validate: () => [objectiveEval({ id: 'never', passed: false, severity: 'critical' })],
    decide: () => ({ type: 'continue', action: { type: 'increment' } }),
    act: (_action, { history }) => ({ count: history.length + 1 }),
  })
  // The control runtime: its own wall clock ran out, and a caller cancelled another run.
  const slowLoop = (scenarioId: string, extra: { maxWallMs?: number; signal?: AbortSignal }) =>
    runAgentControlLoop<{ count: number }, { type: 'increment' }, { count: number }>({
      intent: 'wait',
      budget: { maxSteps: 5, ...(extra.maxWallMs ? { maxWallMs: extra.maxWallMs } : {}) },
      ...(extra.signal ? { signal: extra.signal } : {}),
      store,
      scenarioId,
      observe: ({ history }) => ({ count: history.length }),
      validate: () => [objectiveEval({ id: 'never', passed: false, severity: 'critical' })],
      decide: () => ({ type: 'continue', action: { type: 'increment' } }),
      act: async (_action, { history }) => {
        await new Promise((resolve) => setTimeout(resolve, 300))
        return { count: history.length + 1 }
      },
    })
  await slowLoop('control-wall-cap', { maxWallMs: 100 })
  const cancel = new AbortController()
  setTimeout(() => cancel.abort(new Error('cancelled by user')), 100)
  await slowLoop('control-cancelled', { signal: cancel.signal })

  return { store: new FileSystemTraceStore({ dir }), ids }
}

describe('budgetUseView', () => {
  it('reports how much of each allotment a run used, including the runs that stopped early', async () => {
    const { store } = await corpus()
    const report = await budgetUseView(store)
    const byScenario = Object.fromEntries(report.runs.map((run) => [run.scenarioId, run]))
    const reading = (scenario: string, dimension: string) =>
      byScenario[scenario]!.readings.find((r) => r.dimension === dimension)

    expect(byScenario['agent-ended']!.stoppedBy).toBe('policy')
    expect(byScenario['agent-ended']!.outcome).toBe('pass')
    expect(reading('agent-ended', 'wallMs')).toMatchObject({
      used: 4_000,
      fraction: 0.4,
      source: 'timestamps',
    })
    expect(reading('agent-ended', 'tokens')).toMatchObject({
      used: 150,
      fraction: 0.15,
      source: 'llm-spans',
    })
    expect(reading('agent-ended', 'usd')!.fraction).toBeCloseTo(0.1, 10)
    expect(reading('agent-ended', 'steps')).toMatchObject({
      used: 2,
      allotted: 10,
      fraction: 0.2,
      source: 'stop',
    })

    expect(byScenario.capped!.stoppedBy).toBe('budget')
    expect(byScenario.capped!.outcome).toBe('fail')
    expect(reading('capped', 'tokens')).toMatchObject({
      used: 1_100,
      fraction: 1.1,
      ledgerUsed: 1_100,
    })
    expect(reading('capped', 'wallMs')!.fraction).toBe(0.9)

    expect(byScenario['operator-cancelled']!.stoppedBy).toBe('abort')
    expect(reading('operator-cancelled', 'wallMs')!.fraction).toBe(0.2)
    // Its model call carried no price: its dollar use is unknown, not 0.
    expect(reading('operator-cancelled', 'usd')).toMatchObject({ used: null, fraction: null })

    // A zero allotment overrun keeps its reading, with no finite fraction.
    expect(reading('zero-allotment', 'usd')).toMatchObject({
      allotted: 0,
      used: 0.05,
      fraction: null,
    })
    // No call and nothing in the ledger: unrecorded, never 0.
    expect(reading('no-calls', 'usd')).toMatchObject({ used: null, fraction: null, source: null })

    expect(report.noAllotment.runs).toBe(1)
    expect(report.unfinished.runs).toBe(1)
    // Dropped writes: tokens and dollars read unknown, never the surviving span's 150 and $0.10.
    expect(byScenario['lost-span']!.captureIncomplete).toBe(true)
    expect(reading('lost-span', 'tokens')).toMatchObject({ used: null, fraction: null })
    expect(reading('lost-span', 'usd')).toMatchObject({ used: null, fraction: null })
    expect(byScenario['agent-ended']!.captureIncomplete).toBe(false)
    expect(report.totalRuns).toBe(12)
  })

  it('reads the control runtime dollar spend from the ledger when it made no model call', async () => {
    const { store } = await corpus()
    const [capped] = await store.listRuns({ scenarioId: 'control-dollar-cap' })
    expect(capped!.stop?.by).toBe('budget')
    const report = await budgetUseView(store, { scenarioId: 'control-dollar-cap' })
    const usd = report.runs[0]!.readings.find((r) => r.dimension === 'usd')!
    expect(usd).toMatchObject({ allotted: 1, source: 'ledger' })
    expect(usd.used).toBeCloseTo(1.2, 10)
    expect(usd.fraction).toBeCloseTo(1.2, 10)
  })

  it('records a wall-clock stop as the budget and a caller cancel as an outside abort', async () => {
    const { store } = await corpus()
    const [wall] = await store.listRuns({ scenarioId: 'control-wall-cap' })
    expect(wall!.stop?.by).toBe('budget')
    expect(wall!.outcome?.failureClass).toBe('timeout')
    const [cancelled] = await store.listRuns({ scenarioId: 'control-cancelled' })
    expect(cancelled!.stop?.by).toBe('abort')
    expect(cancelled!.outcome?.failureClass).toBe('cancelled')
  })

  it('records the control runtime stop and steps on the Run, with its wall allotment', async () => {
    const { store } = await corpus()
    const [control] = await store.listRuns({ scenarioId: 'control-loop' })
    expect(control!.stop).toEqual({ by: 'policy', steps: 2, maxSteps: 5 })
    expect(control!.budget).toEqual({ wallMs: 600_000 })
    const report = await budgetUseView(store, { scenarioId: 'control-loop' })
    expect(report.runs[0]!.readings.find((r) => r.dimension === 'steps')).toMatchObject({
      used: 2,
      allotted: 5,
      fraction: 0.4,
    })
  })

  it('groups the fraction used by who stopped the run and how it ended; a breach view sees only the cap', async () => {
    const { store } = await corpus()
    const report = await budgetUseView(store)
    const wall = (stoppedBy: string) =>
      report.groups.find((g) => g.dimension === 'wallMs' && g.stoppedBy === stoppedBy)
    expect(wall('policy')!.fraction!.max).toBeLessThan(0.5)
    // Stopped by a budget: the token cap at 0.9 of its wall, the wall cap past its allotment, and
    // the dollar cap early in the runtime's default wall allotment.
    expect(wall('budget')!.measured).toBe(3)
    expect(wall('budget')!.fraction!.max).toBeGreaterThan(1)
    // Stopped from outside: the operator cancel at 0.2, and the caller-cancelled control loop early
    // in the runtime's default wall allotment.
    expect(wall('abort')!.measured).toBe(2)
    expect(wall('abort')!.fraction!.max).toBe(0.2)
    const usdAbort = report.groups.find((g) => g.dimension === 'usd' && g.stoppedBy === 'abort')!
    expect(usdAbort).toMatchObject({ measured: 0, unmeasured: 1, fraction: null })

    // The breach view sees only the two capped runs (the token cap and the control loop's dollar
    // cap); the runs that stopped early with budget left are visible only here.
    const breaches = await budgetBreachView(store)
    const breached = new Set(breaches.findings.map((f) => f.scenarioId))
    expect([...breached].sort()).toEqual(['capped', 'control-dollar-cap'])
    expect(report.runs.length).toBeGreaterThan(breached.size)
  })
})
