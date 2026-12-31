import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createChatClient } from '../src/analyst/chat-client'
import { openFindingsLedger } from '../src/analyst/index'
import { chatSystemOneTransport } from '../src/app-grade'
import { CostLedger, type RunPaidCallInput } from '../src/cost-ledger'
import { decisionMeasuredChange } from '../src/meta-eval'
import {
  answers,
  finishes,
  forecast,
  invocation,
  persistedCosts,
} from './_fixtures/decision-forecast'

let directory: string
let path: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'decision-forecast-'))
  path = join(directory, 'ledger.jsonl')
})
afterEach(() => rm(directory, { recursive: true, force: true }))

function ok<T>(
  result: { succeeded: true; value: T } | { succeeded: false; error: { message: string } },
): T {
  if (!result.succeeded) throw new Error(result.error.message)
  return result.value
}

describe('numeric questions', () => {
  it('routes on a stated probability and scores each question type by its own rule', async () => {
    // Stated P(finishes), the rework distribution, and what was observed later.
    const cases = [
      [0.75, [0, 1, 0], 'true', '2'],
      [0.75, [0, 1, 0], 'true', '1'],
      [0.25, [1, 0, 0], 'false', '0'],
      [0.25, [0, 0.5, 0.5], 'true', '2'],
    ] as const
    let asked = 0
    const point = forecast(path, async () => answers(cases[asked]![0], cases[asked++]![1]))
    const records = []
    for (const index of cases.keys()) {
      records.push(ok(await point.decide(invocation(`case-${index}`))).record!)
    }
    expect(records.map((record) => record.action)).toEqual(['act', 'act', 'record', 'record'])
    expect(records[0]!.answers).toMatchObject({
      finishes: { value: 0.75, choice: 'true', probabilities: { true: 0.75, false: 0.25 } },
      effort: { value: 1, choice: '1', reason: 'record-only' },
    })
    expect(records[3]!.answers.effort).toMatchObject({ value: 1.5, choice: '1' })
    // A choice has no number of its own.
    expect(records[0]!.answers.risk).not.toHaveProperty('value')
    expect(ok(await point.decide(invocation('case-3'))).record).toEqual(records[3])

    // The number itself, or one level's probability, becomes a measure for a later outcome.
    const change = { record: records[3]!, at: 0, unit: 'run' }
    expect(
      decisionMeasuredChange({
        ...change,
        questions: { finishes: true, effort: true, risk: true },
      }).measures,
    ).toEqual({ finishes: 0.25, effort: 1.5 })
    expect(
      decisionMeasuredChange({ ...change, questions: { finishes: 'false', effort: '2' } }).measures,
    ).toEqual({ finishes: 0.75, effort: 0.5 })

    const label = (index: number, labels: Record<string, string>) =>
      point.observe({
        runId: 'run',
        invocationId: `case-${index}`,
        labels,
        at: '2026-12-31T00:00:00Z',
        evidenceRefs: [{ kind: 'artifact', uri: 'artifact://observed' }],
      })
    expect(await label(0, { finishes: 'yes' })).toMatchObject({ error: { kind: 'invalid' } })
    expect(await label(0, { effort: '3' })).toMatchObject({ error: { kind: 'invalid' } })
    for (const [index, [, , finished, effort]] of cases.entries()) {
      ok(await label(index, { finishes: finished, effort }))
    }
    const report = ok(await point.reliability())
    // Only the routing question decides completeness; `risk` was never labeled.
    expect(report).toMatchObject({ labeled: 4, missingOutcomes: 0 })
    expect(Object.keys(report.questions).sort()).toEqual(['effort', 'finishes'])
    expect(report.questions.finishes).toMatchObject({
      n: 4,
      forecastError: { rule: 'brier', value: (0.0625 * 3 + 0.5625) / 4 },
      curve: {
        outcomeMetric: 'observed-yes',
        bins: [
          { n: 2, evalMean: 0.25, outcomeMean: 0.5 },
          { n: 2, evalMean: 0.75, outcomeMean: 1 },
        ],
      },
    })
    // Off by one level costs half of a full miss: 0.5, 0, 0, and 0.125 for the split.
    expect(report.questions.effort).toMatchObject({
      forecastError: { rule: 'ranked-probability', value: 0.15625 },
      curve: { outcomeMetric: 'observed-level' },
    })
  })

  it('refuses a policy that leaves out an answer the question allows', () => {
    const record = { action: 'record' } as const
    const partial = { minimumProbability: 0, minimumMargin: 0, options: { true: record } }
    expect(() => forecast(path, async () => null, { finishes: partial })).toThrow(/every option/)
  })
})

describe('a reserved decision without a result', () => {
  it('is evaluated once per named resume after its process is killed', async () => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', join(import.meta.dirname, '_fixtures/decision-forecast.ts')],
      {
        env: { ...process.env, DECISION_FORECAST_HOLD: path },
        stdio: ['ignore', 'pipe', 'inherit'],
      },
    )
    const exited = once(child, 'exit')
    try {
      const [line] = await once(child.stdout!, 'data', { signal: AbortSignal.timeout(30_000) })
      expect(String(line)).toContain('called')
    } finally {
      child.kill('SIGKILL')
    }
    await exited

    let calls = 0
    const evaluate = async () => {
      calls += 1
      return answers(0.75, [1, 0, 0])
    }
    const costs = persistedCosts(path)
    const point = forecast(path, evaluate, {}, costs)
    const input = invocation('killed')
    const fresh = invocation('fresh')
    expect(ok(await point.decide(input))).toMatchObject({ record: null, action: 'escalate' })
    expect(await point.decide(input, { resume: ' ' })).toMatchObject({
      error: { kind: 'invalid' },
    })
    expect(
      await point.decide(invocation('killed', { changed: 'yes' }), { resume: 'after-restart' }),
    ).toMatchObject({ error: { kind: 'invalid' } })

    // The killed call is still pending in the cost ledger, which refuses new paid work.
    const [killed] = costs.listPending()
    expect(killed).toMatchObject({ state: 'interrupted' })
    const unsettled = {
      succeeded: false,
      error: { kind: 'unavailable', message: expect.stringContaining(`'${killed!.callId}'`) },
    }
    expect(await point.decide(input, { resume: 'after-restart' })).toMatchObject(unsettled)
    expect(await point.decide(fresh)).toMatchObject(unsettled)
    expect(calls).toBe(0)
    expect(ok(await point.reliability())).toMatchObject({ decisions: 0, unresolved: 1 })
    expect(ok(await point.decide(input))).toMatchObject({ record: null, action: 'escalate' })
    costs.reconcile(killed!.callId, {
      model: 'forecaster',
      inputTokens: 1,
      outputTokens: 0,
      actualCostUsd: 0,
    })

    const resumed = (
      await Promise.all([
        point.decide(input, { resume: 'after-restart' }),
        point.decide(input, { resume: 'after-restart' }),
      ])
    ).map(ok)
    expect(calls).toBe(1)
    const decided = resumed.find((value) => value.record)!
    expect(decided).toMatchObject({ action: 'act', replayed: false })
    expect(ok(await point.decide(input)).record).toEqual(decided.record)
    expect(ok(await point.decide(input, { resume: 'again' })).record).toEqual(decided.record)
    expect(calls).toBe(1)
    expect(ok(await point.decide(fresh))).toMatchObject({ action: 'act', replayed: false })
    expect(calls).toBe(2)
    expect(ok(await point.reliability())).toMatchObject({
      attempts: 3, // The killed call may have been paid for. The refused ones were not.
      decisions: 2,
      unresolved: 0,
    })
    // The caller that lost the race for the resume name was admitted, and cost nothing.
    expect(costs.summary()).toMatchObject({ unresolvedCalls: 0, accountingComplete: true })
  }, 60_000)

  it('is not made while its budget is used up, and is made once there is budget', async () => {
    let calls = 0
    const point = forecast(path, async () => {
      calls += 1
      return answers(0.75, [1, 0, 0])
    })
    const input = invocation('unfunded')
    const maximumCharge = { externallyEnforcedMaximumUsd: 1 }
    const spent = new CostLedger({ costCeilingUsd: 1 })
    await spent.runPaidCall({
      actor: 'earlier',
      channel: 'evaluation',
      phase: 'earlier',
      maximumCharge,
      execute: async () => null,
      receipt: () => ({
        model: 'forecaster',
        inputTokens: 1,
        outputTokens: 1,
        actualCostUsd: 0.5,
      }),
    })
    for (const _ of ['first', 'again'])
      expect(await point.decide(input, { maximumCharge, costLedger: spent })).toMatchObject({
        succeeded: false,
        error: { kind: 'budget-exhausted' },
      })
    expect(calls).toBe(0)
    expect(ok(await point.reliability())).toMatchObject({ attempts: 0, decisions: 0 })
    const costLedger = new CostLedger({ costCeilingUsd: 2 })
    expect(ok(await point.decide(input, { maximumCharge, costLedger }))).toMatchObject({
      action: 'act',
      replayed: false,
    })
    expect(calls).toBe(1)
  })

  it('is not told to ask again when asking again cannot help', async () => {
    const point = forecast(path, async () => answers(0.75, [1, 0, 0]))
    // A capped ledger refuses every call that states no maximum charge.
    const refused = await point.decide(invocation('uncapped'), {
      costLedger: new CostLedger({ costCeilingUsd: 1 }),
    })
    expect(refused).toMatchObject({
      error: { kind: 'unavailable', message: expect.stringContaining('maximumCharge') },
    })
    expect(!refused.succeeded && refused.error.message).not.toMatch(/ask again/i)
  })

  it('stays open when it is cancelled before the model is called', async () => {
    let calls = 0
    const point = forecast(path, async () => {
      calls += 1
      return answers(0.75, [1, 0, 0])
    })
    const stop = new AbortController()
    class CancelledAtAdmission extends CostLedger {
      override runPaidCall<T>(call: RunPaidCallInput<T>) {
        stop.abort()
        return super.runPaidCall(call)
      }
    }
    const input = invocation('cancelled')
    expect(
      await point.decide(input, { signal: stop.signal, costLedger: new CancelledAtAdmission() }),
    ).toMatchObject({ succeeded: false, error: { kind: 'unavailable' } })
    expect(calls).toBe(0)
    expect(ok(await point.decide(input))).toMatchObject({ action: 'act', replayed: false })
    expect(calls).toBe(1)
  })

  it('can be resumed when it is cancelled while its intent is written', async () => {
    let calls = 0
    const point = forecast(path, async () => {
      calls += 1
      return answers(0.75, [1, 0, 0])
    })
    const stop = new AbortController()
    class CancelledAtIntent extends CostLedger {
      override runPaidCall<T>(call: RunPaidCallInput<T>) {
        return super.runPaidCall({
          ...call,
          execute: (signal, callId) => {
            // The admitted call first writes the intent, so this comes while that is under way.
            const running = call.execute(signal, callId)
            stop.abort()
            return running
          },
        })
      }
    }
    const input = invocation('cancelled-at-intent')
    const costLedger = new CancelledAtIntent()
    const cancelled = await point.decide(input, { signal: stop.signal, costLedger })
    const reserved = ok(await point.decide(input))
    expect(reserved, 'the cancelled call was recorded as the decision').toMatchObject({
      record: null,
      action: 'escalate',
    })
    expect(cancelled).toMatchObject({
      error: { kind: 'unavailable', message: expect.stringContaining('Pass a resume name') },
    })
    expect(calls).toBe(0)
    expect(await costLedger.waitForIdle()).toBe(true)
    expect(costLedger.summary()).toMatchObject({ unresolvedCalls: 0, accountingComplete: true })
    expect(ok(await point.decide(input, { resume: 'after-cancel' }))).toMatchObject({
      action: 'act',
      replayed: false,
    })
    expect(calls).toBe(1)
  })

  it('waits for a cancelled call that is still running, which cannot be settled by hand', async () => {
    const input = invocation('behind-late-call')
    const reserved = Promise.withResolvers<void>()
    void forecast(path, () => {
      reserved.resolve()
      return new Promise(() => undefined)
    }).decide(input)
    await reserved.promise

    const costs = new CostLedger()
    const answer = Promise.withResolvers<null>()
    const stop = new AbortController()
    const late = costs.runPaidCall({
      callId: 'late-call',
      actor: 'other',
      channel: 'evaluation',
      phase: 'other',
      signal: stop.signal,
      execute: () => {
        queueMicrotask(() => stop.abort())
        return answer.promise
      },
      receipt: () => ({ model: 'forecaster', inputTokens: 1, outputTokens: 1, actualCostUsd: 0 }),
    })
    expect((await late).succeeded).toBe(false)
    expect(costs.listPending()).toMatchObject([{ callId: 'late-call', state: 'late' }])
    const point = forecast(path, async () => answers(0.75, [1, 0, 0]), {}, costs)
    const refused = await point.decide(input, { resume: 'after-late-call' })
    expect(refused).toMatchObject({
      error: { kind: 'unavailable', message: expect.stringContaining("Wait for 'late-call'") },
    })
    answer.resolve(null)
    expect(await costs.waitForIdle()).toBe(true)
    expect(ok(await point.decide(input, { resume: 'after-late-call' }))).toMatchObject({
      action: 'act',
      replayed: false,
    })
  })

  it('decides by the first recorded result and keeps the receipt of a later one', async () => {
    const original = Promise.withResolvers<unknown>()
    const called = Promise.withResolvers<void>()
    const slow = forecast(path, () => {
      called.resolve()
      return original.promise
    }).decide(invocation('slow'))
    await called.promise
    const resumed = ok(
      await forecast(path, async () => answers(0.75, [1, 0, 0])).decide(invocation('slow'), {
        resume: 'second',
      }),
    )
    original.resolve(answers(0.25, [1, 0, 0]))
    expect(ok(await slow)).toMatchObject({ record: resumed.record, replayed: true, action: 'act' })
    const { findings } = ok(await openFindingsLedger({ path }).read())
    expect(
      findings
        .filter((finding) => finding.area === 'decision-superseded')
        .map((finding) => finding.metadata!.decision_point),
    ).toMatchObject([
      { answers: { finishes: { value: 0.25 } }, receipt: { inputTokens: 1, outputTokens: 1 } },
    ])
    expect(ok(await forecast(path, async () => null).reliability())).toMatchObject({
      attempts: 2,
      decisions: 1,
      unresolved: 0,
    })
  })
})

describe('what the transport and the ledger say', () => {
  it('escalates when a chat transport cannot say which model answered', async () => {
    // Two unknown models are not the same model, so naming one in a certificate changes nothing.
    for (const [servedModel, certified] of [
      [undefined, 'forecaster'],
      [null, 'forecaster'],
      [null, 'unreported'],
      ['forecaster', 'forecaster'],
    ] as const) {
      const client = createChatClient({
        transport: 'custom',
        chat: async ({ model }) => ({
          content: JSON.stringify({
            answers: {
              finishes: { probabilities: { true: 0.9, false: 0.1 } },
              effort: { probabilities: { 0: 1, 1: 0, 2: 0 } },
              risk: { probabilities: { tests: 0.75, scope: 0.25 } },
            },
          }),
          model: model!,
          servedModel,
          usage: { promptTokens: 1, completionTokens: 1 },
          costUsd: 0,
          durationMs: 1,
          raw: {},
        }),
      })
      const pricing = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 }
      const judge = { ref: 'forecaster', model: 'forecaster', client, pricing, bound: pricing }
      const file = join(directory, `${servedModel}-${certified}.jsonl`)
      const point = forecast(file, chatSystemOneTransport({ judge }), {
        finishes: finishes(certified),
      })
      const { record } = ok(await point.decide(invocation('chat')))
      expect(record).toMatchObject(
        servedModel
          ? { servedModel, action: 'act', answers: { finishes: { reason: 'threshold' } } }
          : {
              servedModel: null,
              action: 'escalate',
              answers: { finishes: { reason: 'model-mismatch' } },
            },
      )
    }
  })

  it('names the missing head file of a copied ledger before it calls the model', async () => {
    let calls = 0
    const evaluate = async () => {
      calls += 1
      return answers(0.75, [1, 0, 0])
    }
    ok(await forecast(path, evaluate).decide(invocation('one')))
    await rm(`${path}.head`)
    expect(await forecast(path, evaluate).decide(invocation('two'))).toMatchObject({
      error: { kind: 'unavailable', message: expect.stringContaining(`${path}.head`) },
    })
    expect(calls).toBe(1)
  })

  it('hands the evaluator the whole state and keeps none of its text', async () => {
    const secret = ['ghp', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('_')
    const state = { message: `The deploy failed; the token was ${secret}. Retry it.` }
    let received: unknown
    const point = forecast(path, async (request) => {
      received = request.state
      return answers(0.75, [1, 0, 0])
    })
    ok(await point.decide(invocation('secret', state)))
    expect(received).toEqual(state)
    const journal = await readFile(path, 'utf8')
    expect(journal).not.toContain(secret)
    expect(journal).not.toContain('The deploy failed')
  })
})
