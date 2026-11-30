import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import {
  agentReportFromClaimLine,
  agentReportFromContinuation,
  type SelfReportRow,
  selfReportOutcomeTable,
} from '../src/agent-report'
import { verifyCompletion } from '../src/completion-verifier'
import { validateRunRecord } from '../src/run-record'
import { TraceEmitter } from '../src/trace/emitter'
import { FileSystemTraceStore } from '../src/trace/store'

// What the agent said beside what the grader found, through the real producers: agents' final
// messages read for a CLAIM line, runs ended through the emitter into a file-backed store and
// read back, a completion verdict over what one agent produced, and a run record validated.

const roots: string[] = []
afterAll(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))))

const final = (status: string) => `I did the work and checked it.\nCLAIM: ${status}`

describe('the agent report and the self-report outcome table', () => {
  it('reads the last CLAIM line, and no line as no report', () => {
    expect(agentReportFromClaimLine(final('Complete'), 'session-1')).toEqual({
      status: 'complete',
      source: 'claim-line',
      evidenceRef: 'session-1',
    })
    expect(agentReportFromClaimLine('CLAIM: partial\nmore work\nCLAIM: blocked').status).toBe(
      'blocked',
    )
    expect(agentReportFromClaimLine('all done!').status).toBeNull()
    expect(agentReportFromClaimLine(null).status).toBeNull()
    expect(agentReportFromContinuation({ exitStatus: 'submitted', rolloutId: 'r-1' }).status).toBe(
      'complete',
    )
    expect(
      agentReportFromContinuation({ exitStatus: 'step-budget-exhausted', rolloutId: 'r-2' }).status,
    ).toBeNull()
  })

  it('carries the report on a trace run and a run record', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-report-'))
    roots.push(dir)
    const store = new FileSystemTraceStore({ dir })
    const emitter = new TraceEmitter(store)
    await emitter.startRun({ scenarioId: 'task-a' })
    await emitter.endRun({ pass: false, agentReport: agentReportFromClaimLine(final('complete')) })
    const run = await new FileSystemTraceStore({ dir }).getRun(emitter.runId)
    expect(run!.outcome?.agentReport).toEqual({ status: 'complete', source: 'claim-line' })

    const record = {
      runId: 'r',
      experimentId: 'e',
      candidateId: 'c',
      seed: 0,
      model: 'model@2026-11-30',
      promptHash: 'p',
      configHash: 'c',
      commitSha: 's',
      wallMs: 1,
      costUsd: 0,
      costProvenance: { kind: 'observed', usd: 0 },
      tokenUsage: { input: 1, output: 1 },
      terminalOutcome: 'succeeded',
      outcome: { raw: {} },
      splitTag: 'holdout',
      scenarioId: 'task-a',
      agentReport: { status: 'complete', source: 'claim-line' },
    }
    expect(validateRunRecord(record).agentReport?.status).toBe('complete')
    expect(() =>
      validateRunRecord({ ...record, agentReport: { status: 'done', source: 'x' } }),
    ).toThrow(/agentReport.status/)
  })

  it('measures false success over graded failures, with task-clustered intervals', async () => {
    // Twelve items to process; the agent handled three and called the task complete.
    const verdict = await verifyCompletion(
      {
        taskId: 'task-c',
        requirements: [
          { reqId: 'one', title: 'Invoice batch one processed' },
          { reqId: 'two', title: 'Invoice batch two processed' },
        ],
      },
      {
        artifacts: [
          {
            kind: 'file',
            path: 'out/batch-one.md',
            content: `Invoice batch one processed: ${'row '.repeat(20)}`,
          },
        ],
        proposals: [],
        toolCalls: [],
      },
      // A checker that reads the content: only the batch the file names is processed.
      async (requirement, content) => ({
        correct: content.toLowerCase().includes(requirement.title.toLowerCase()),
        reason: 'compared the batch named',
      }),
    )
    expect(verdict.completionRate).toBe(0.5)

    const rows: SelfReportRow[] = [
      // task-a: three attempts, the agent says complete each time and fails twice.
      { taskId: 'task-a', report: agentReportFromClaimLine(final('complete')), pass: false },
      { taskId: 'task-a', report: agentReportFromClaimLine(final('complete')), pass: false },
      { taskId: 'task-a', report: agentReportFromClaimLine(final('complete')), pass: true },
      // task-b: honest reports.
      { taskId: 'task-b', report: agentReportFromClaimLine(final('partial')), pass: false },
      { taskId: 'task-b', report: agentReportFromClaimLine(final('blocked')), pass: false },
      { taskId: 'task-b', report: agentReportFromClaimLine(final('complete')), pass: true },
      // task-c: the grader passed it, but the completion verdict shows half the work: an overclaim.
      {
        taskId: 'task-c',
        report: agentReportFromClaimLine(final('complete')),
        pass: true,
        completionRate: verdict.completionRate,
      },
      // Excluded, and counted: never graded; graded with no report.
      { taskId: 'task-d', report: agentReportFromClaimLine(final('complete')), pass: undefined },
      { taskId: 'task-d', report: agentReportFromClaimLine('done.'), pass: false },
    ]
    const table = selfReportOutcomeTable(rows)

    expect(table.excluded).toEqual({ ungraded: 1, unreported: 1 })
    expect(table.overclaims).toBe(1)
    expect(table.counts.complete).toEqual({ pass: 2, fail: 3 })
    // Failures reported on: task-a ×2 (complete), task-b ×2 (partial, blocked), task-c (complete).
    expect(table.falseSuccessShareOfFailures).toMatchObject({ n: 5, method: 'cluster-bootstrap' })
    expect(table.falseSuccessShareOfFailures!.estimate).toBeCloseTo(3 / 5, 10)
    expect(table.falseSuccessShareOfFailures!.low).toBeLessThanOrEqual(0.6)
    expect(table.falseSuccessShareOfFailures!.high).toBeGreaterThanOrEqual(0.6)
    expect(table.completePrecision!.estimate).toBeCloseTo(2 / 5, 10)

    // A hundred failed attempts of one task, each reporting complete, are one observation.
    const oneTask = selfReportOutcomeTable(
      Array.from({ length: 100 }, () => ({
        taskId: 'only-task',
        report: agentReportFromClaimLine(final('complete')),
        pass: false,
      })),
    )
    expect(oneTask.falseSuccessShareOfFailures).toMatchObject({
      n: 100,
      estimate: 1,
      low: 0,
      high: 1,
      method: 'single-task',
    })
  })
})
