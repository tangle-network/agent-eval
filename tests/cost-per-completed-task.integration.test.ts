import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createChatClient } from '../src/analyst/chat-client'
import { CostLedger } from '../src/cost-ledger'
import * as root from '../src/index'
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

async function scenario(ledger: CostLedger, model: string, id: string) {
  const chat = createChatClient({
    transport: 'openai-compatible',
    apiKey: 'fixture-only',
    baseUrl,
    maximumAttempts: 1,
    minIntervalMs: 0,
  })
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

  it('keeps one owner of the figure: CostTracker is retired', () => {
    expect('CostTracker' in root).toBe(false)
    expect(typeof root.CostLedger).toBe('function')
  })
})
