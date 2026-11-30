import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { BudgetBreachError, BudgetGuard } from '../src/budget-guard'
import { classifyFailure } from '../src/failure-taxonomy'
import { failureClusterView } from '../src/pipelines/failure-cluster'
import { TraceEmitter } from '../src/trace/emitter'
import { runFailureClass, runMetricExtractor } from '../src/trace/query'
import { FileSystemTraceStore } from '../src/trace/store'

// A run's class read back from a real file-backed trace store, as each producer ends its runs:
// the emitter's endRun with and without a verdict, its abortRun with the reason the caller gave,
// and a BudgetGuard refusal that ends the run it caps.

const roots: string[] = []
afterAll(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))))

async function corpus() {
  const dir = await mkdtemp(join(tmpdir(), 'run-class-'))
  roots.push(dir)
  const store = new FileSystemTraceStore({ dir })
  const runs: Record<string, string> = {}
  const run = async (name: string, end: (emitter: TraceEmitter) => Promise<void>) => {
    const emitter = new TraceEmitter(store)
    await emitter.startRun({ scenarioId: name, budget: { tokens: 1_000 } })
    await end(emitter)
    runs[name] = emitter.runId
  }

  await run('passed', (e) => e.endRun({ pass: true, score: 1 }))
  await run('scored-without-verdict', (e) => e.endRun({ score: 0.7 }))
  await run('ended-without-outcome', (e) => e.endRun())
  await run('failed', (e) => e.endRun({ pass: false, notes: 'wrong answer' }))
  await run('operator-cancelled', (e) => e.abortRun('cancelled by user'))
  await run('timed-out', (e) => e.abortRun('turn timed out after 600000ms'))
  await run('aborted-without-reason', (e) => e.abortRun(''))
  await run('budget-capped', async (e) => {
    const guard = new BudgetGuard(e, { tokens: 1_000 })
    await guard.charge({ tokens: 600 })
    const refusal = await guard.charge({ tokens: 600 }).catch((error: unknown) => error)
    expect(refusal).toBeInstanceOf(BudgetBreachError)
    await e.abortRun((refusal as BudgetBreachError).message)
  })

  // A fresh store over the same directory reads what the producers wrote.
  const reread = new FileSystemTraceStore({ dir })
  const record = async (name: string) => {
    const found = await reread.getRun(runs[name]!)
    if (!found) throw new Error(`run ${name} was not persisted`)
    return found
  }
  return { store: reread, record }
}

describe('a run class from what the run recorded', () => {
  it('classes an aborted run by its recorded reason, not always as budget_exceeded', async () => {
    const { record } = await corpus()
    expect(runFailureClass(await record('operator-cancelled'))).toBe('cancelled')
    expect(runFailureClass(await record('timed-out'))).toBe('timeout')
    expect(runFailureClass(await record('aborted-without-reason'))).toBe('unreported')
    expect(runFailureClass(await record('budget-capped'))).toBe('budget_exceeded')
  })

  it('classes a completed run nothing graded as ungraded, never success', async () => {
    const { store, record } = await corpus()
    for (const name of ['scored-without-verdict', 'ended-without-outcome']) {
      const run = await record(name)
      expect(run.status).toBe('completed')
      expect(runFailureClass(run)).toBe('ungraded')
      const classified = classifyFailure({
        run,
        spans: await store.spans({ runId: run.runId }),
        events: await store.events({ runId: run.runId }),
      })
      expect(classified.failureClass).toBe('ungraded')
      expect(classified.blame).toBe('none')
    }
    expect(runFailureClass(await record('passed'))).toBe('success')
    expect(runFailureClass(await record('failed'))).toBe('unknown')
  })

  it('gives an ungraded run no pass and no success value, where it read pass 0 and success 1', async () => {
    const { store, record } = await corpus()
    const pass = runMetricExtractor('pass')
    const success = runMetricExtractor('failureClass')
    const ungraded = await record('scored-without-verdict')
    expect(await pass(ungraded, store)).toBeNull()
    expect(await success(ungraded, store)).toBeNull()
    const passed = await record('passed')
    expect(await pass(passed, store)).toBe(1)
    expect(await success(passed, store)).toBe(1)
    const failed = await record('failed')
    expect(await pass(failed, store)).toBe(0)
    expect(await success(failed, store)).toBe(0)
  })

  it('counts ungraded runs apart from failures in the failure clusters', async () => {
    const { store } = await corpus()
    const report = await failureClusterView(store)
    expect(report.totalRuns).toBe(8)
    expect(report.ungradedRuns).toBe(2)
    expect(report.totalFailures).toBe(5)
    expect(report.clusters.map((cluster) => cluster.failureClass)).not.toContain('success')
    expect(report.clusters.reduce((sum, cluster) => sum + cluster.runCount, 0)).toBe(5)
  })
})
