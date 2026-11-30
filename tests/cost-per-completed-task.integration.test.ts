import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createChatClient } from '../src/analyst/chat-client'
import { CostLedger } from '../src/cost-ledger'
import { CostTracker } from '../src/cost-tracker'
import { costReceiptFromLlm, costReceiptFromLlmError } from '../src/llm-client'

// Cost per completed task through the one owner of the figure, CostLedger: real paid calls over
// the package's HTTP transport to a local OpenAI-compatible provider that reports each call's
// cost, the way a scenario's agent turns are charged. The only fake is the provider.

let server: Server
let baseUrl: string
beforeAll(async () => {
  server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const request = JSON.parse(body) as { model: string }
    // A priced model reports $0.10 a call; an unpriced one reports no cost.
    const priced = request.model === 'priced/model'
    res.setHeader('content-type', 'application/json')
    res.setHeader('connection', 'close')
    res.end(
      JSON.stringify({
        model: request.model,
        choices: [{ message: { content: 'done' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200 },
        ...(priced ? { cost_usd: 0.1 } : {}),
      }),
    )
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
})
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))

const client = () =>
  createChatClient({
    transport: 'openai-compatible',
    apiKey: 'fixture-only',
    baseUrl,
    maximumAttempts: 1,
    minIntervalMs: 0,
  })

async function scenario(ledger: CostLedger, model: string, id: string) {
  const chat = client()
  const request = { model, messages: [{ role: 'user' as const, content: `run ${id}` }] }
  const paid = await ledger.runPaidCall({
    channel: 'agent',
    phase: 'scenario',
    actor: id,
    model,
    execute: (signal, callId) => chat.chat(request, { signal, idempotencyKey: callId }),
    receipt: costReceiptFromLlm,
    receiptFromError: costReceiptFromLlmError,
  })
  expect(paid.succeeded).toBe(true)
}

describe('cost per completed task', () => {
  it('divides all spend, failures included, by the tasks that completed', async () => {
    const ledger = new CostLedger()
    // Ten scenarios at $0.10 each; two pass. One completed task cost $0.50, not $0.10.
    for (let i = 0; i < 10; i++) await scenario(ledger, 'priced/model', `scenario-${i}`)
    ledger.markCompleted(2)
    expect(ledger.summary().totalCostUsd).toBeCloseTo(1, 10)
    expect(ledger.costPerCompletedTask()).toBeCloseTo(0.5, 10)
  })

  it('reports no figure while any call is unpriced, instead of counting it as $0', async () => {
    const ledger = new CostLedger()
    await scenario(ledger, 'priced/model', 'priced')
    await scenario(ledger, 'unpriced/model', 'unpriced')
    ledger.markCompleted(1)
    expect(ledger.summary().costProvenance.usd).toBeNull()
    expect(ledger.costPerCompletedTask()).toBeNull()
  })
})

// The deprecated CostTracker, as its pinned callers feed it: usage and cost read off each real
// response, one scenario per call.
async function tracked(tracker: CostTracker, model: string, id: string, passed: boolean) {
  const response = await client().chat({
    model,
    messages: [{ role: 'user', content: `run ${id}` }],
  })
  const raw = response.raw as { cost_usd?: number }
  tracker.record({
    scenarioId: id,
    model,
    inputTokens: response.usage.promptTokens,
    outputTokens: response.usage.completionTokens,
    ...(raw.cost_usd === undefined ? {} : { actualCostUsd: raw.cost_usd }),
  })
  tracker.markOutcome(id, passed)
}

describe('CostTracker cost per completed task (deprecated, for pinned callers)', () => {
  it('divides all spend, failures included, by completed scenarios', async () => {
    const tracker = new CostTracker()
    for (let i = 0; i < 10; i++) await tracked(tracker, 'priced/model', `scenario-${i}`, i < 2)
    const summary = tracker.summary()
    expect(summary.totalCostUsd).toBeCloseTo(1, 10)
    expect(summary.costPerCompletedTaskUsd).toBeCloseTo(0.5, 10)
    expect(summary.costPerCompletedTaskUnavailable).toBeNull()
  })

  it('gives null with a reason for an unpriced call or a verdict with no usage, never 0 or a drop', async () => {
    const unpriced = new CostTracker()
    await tracked(unpriced, 'priced/model', 'priced', true)
    await tracked(unpriced, 'unpriced/model', 'unpriced', false)
    expect(unpriced.summary()).toMatchObject({
      costComplete: false,
      costPerCompletedTaskUsd: null,
      costPerCompletedTaskUnavailable: 'unpriced',
    })

    const noUsage = new CostTracker()
    await tracked(noUsage, 'priced/model', 'with-usage', true)
    expect(noUsage.recordVerdict({ verdict: 'fail' }, 'compile-gate')).toBeNull()
    expect(noUsage.summary()).toMatchObject({
      scenarioCount: 2,
      completedCount: 1,
      costPerCompletedTaskUsd: null,
      costPerCompletedTaskUnavailable: 'usage-missing',
    })
  })
})
