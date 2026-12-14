import { once } from 'node:events'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runCampaign } from '../src/campaign'
import { inMemoryCampaignStorage } from '../src/campaign/storage'
import {
  CORRECTNESS_CHECKER_MAX_TOKENS,
  CostLedger,
  costReceiptFromLlmError,
  createChatClient,
  createLlmCorrectnessChecker,
  LlmTruncatedError,
  llmJudge,
  runIntentMatchJudge,
  verifyCompletion,
} from '../src/index'

// One local OpenAI-compatible endpoint stands in for the provider. Each `-cut` model answers
// the way a model does when it hits its output cap: finish_reason `length`, and content that
// is a prefix. Some prefixes still parse, or would have been closed into a verdict; none may
// be read as one. The `-whole` models answer in full.

const JUDGE_CUT = 'fixture/judge-cut@2026-12-01'
const JUDGE_WHOLE = 'fixture/judge-whole@2026-12-01'
const CHECKER = 'fixture/checker@2026-12-01'
const INTENT_CUT = 'fixture/intent-cut@2026-12-01'

interface Seen {
  model: string
  maxTokens: unknown
  user: string
}
const seen: Seen[] = []
let server: Server
let baseUrl = ''

async function bodyOf(request: IncomingMessage): Promise<Record<string, unknown>> {
  let text = ''
  for await (const chunk of request) text += chunk
  return JSON.parse(text) as Record<string, unknown>
}

function answer(model: string, content: string, finishReason: 'stop' | 'length') {
  return {
    model,
    choices: [{ message: { content }, finish_reason: finishReason }],
    usage: { prompt_tokens: 50, completion_tokens: finishReason === 'length' ? 200 : 12 },
  }
}

beforeAll(async () => {
  server = createServer(async (request, response) => {
    const body = await bodyOf(request)
    const model = String(body.model)
    const messages = body.messages as Array<{ content: string }>
    const user = messages.at(-1)?.content ?? ''
    seen.push({ model, maxTokens: body.max_tokens, user })
    response.setHeader('content-type', 'application/json')
    const reply =
      model === JUDGE_CUT
        ? // A whole, parseable object that still ended on the cap.
          answer(model, '{"dimensions":{"accuracy":1},"notes":"ok"}', 'length')
        : model === JUDGE_WHOLE
          ? answer(model, '{"dimensions":{"accuracy":1},"notes":"ok"}', 'stop')
          : model === CHECKER
            ? user.includes('Requirement: Vendor pricing comparison')
              ? // The prefix the old recovery closed into a measured fail.
                answer(model, '{"correct": false, "reason": "the deliv', 'length')
              : answer(model, '{"correct": true, "reason": "the register is present"}', 'stop')
            : // A parseable intent-match reply that still ended on the cap.
              answer(model, '{"score": 0.9, "evidence": "the brief"}', 'length')
    response.end(JSON.stringify(reply))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
})

afterAll(async () => {
  server.closeAllConnections()
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  )
})

const client = () =>
  createChatClient({
    transport: 'openai-compatible',
    apiKey: 'fixture-only',
    baseUrl,
    maximumAttempts: 1,
    minIntervalMs: 0,
  })

const scenarios = ['s1', 's2'].map((id) => ({ id, kind: 'fixture' }))

describe('an answer that ended on the output cap is unmeasured', () => {
  it('fails the judge cell, not scores it, even when the prefix parses', async () => {
    const run = (model: string, runDir: string) =>
      runCampaign({
        scenarios,
        storage: inMemoryCampaignStorage(),
        runDir,
        judges: [
          llmJudge('grader', 'Score accuracy from 0 to 1.', {
            chat: client(),
            model,
            dimensions: ['accuracy'],
          }),
        ],
        dispatch: async () => 'the agent answered',
      })

    const cut = await run(JUDGE_CUT, 'mem://truncation-cut')
    expect(cut.aggregates.cellsJudgeFailed).toBe(2)
    for (const cell of cut.cells) {
      expect(cell.judgeScores.grader).toBeUndefined()
      expect(cell.error).toMatch(/output cap \(finishReason=length/)
    }
    // The cut-off calls were billed, and the campaign ledger still holds them.
    expect(cut.aggregates.cost).toMatchObject({ totalCalls: 2, outputTokens: 400 })

    const whole = await run(JUDGE_WHOLE, 'mem://truncation-whole')
    expect(whole.aggregates.cellsJudgeFailed).toBe(0)
    expect(whole.cells.map((cell) => cell.judgeScores.grader?.composite)).toEqual([1, 1])
  })

  it('keeps the billed receipt of a cut-off judge answer', async () => {
    const ledger = new CostLedger()
    const judge = llmJudge('grader', 'Score accuracy from 0 to 1.', {
      chat: client(),
      model: JUDGE_CUT,
      dimensions: ['accuracy'],
      costLedger: ledger,
    })
    const error = await judge
      .score({
        artifact: 'x',
        scenario: { id: 's1', kind: 'fixture' },
        signal: new AbortController().signal,
      })
      .then(
        () => undefined,
        (caught: unknown) => caught,
      )
    expect(error).toBeInstanceOf(LlmTruncatedError)
    expect(costReceiptFromLlmError(error as Error)).toMatchObject({
      model: JUDGE_CUT,
      outputTokens: 200,
    })
    expect(ledger.list()).toEqual([
      expect.objectContaining({ model: JUDGE_CUT, outputTokens: 200, status: 'settled' }),
    ])
  })

  it('leaves a requirement unmeasured, not failed, when the checker answer is cut off', async () => {
    seen.length = 0
    const checker = createLlmCorrectnessChecker(client(), { model: CHECKER })
    const verdict = await verifyCompletion(
      {
        taskId: 'planning-pack',
        requirements: [
          { reqId: 'pricing', title: 'Vendor pricing comparison' },
          { reqId: 'risks', title: 'Migration risk register' },
        ],
      },
      {
        artifacts: [
          {
            kind: 'file',
            path: 'reports/planning.md',
            content: [
              '## Vendor pricing comparison',
              'Acme charges 120 per seat a year and Globex 95.',
              '## Migration risk register',
              'Risk one: data loss during the export.',
            ].join('\n'),
          },
        ],
        proposals: [],
        toolCalls: [],
      },
      checker,
    )
    const pricing = verdict.requirements.find((r) => r.reqId === 'pricing')!
    const risks = verdict.requirements.find((r) => r.reqId === 'risks')!
    expect(pricing.unmeasured).toBe(true)
    expect(pricing.unmeasuredReason).toMatch(/output cap \(finishReason=length\)/)
    expect(pricing.satisfied).toBe(false)
    expect(risks).toMatchObject({ satisfied: true })
    expect(risks.unmeasured).toBeUndefined()
    // The cut-off requirement leaves the denominator instead of counting as a fail.
    expect(verdict.completionRate).toBe(1)
    // No second call at the same cap, and every call had room for thinking and the verdict.
    const pricingCalls = seen.filter((call) =>
      call.user.includes('Requirement: Vendor pricing comparison'),
    )
    expect(pricingCalls).toHaveLength(1)
    expect(new Set(seen.map((call) => call.maxTokens))).toEqual(
      new Set([CORRECTNESS_CHECKER_MAX_TOKENS]),
    )
    expect(CORRECTNESS_CHECKER_MAX_TOKENS).toBeGreaterThanOrEqual(4096)
  })

  it('reports a cut-off intent-match answer unavailable, not a score', async () => {
    const result = await runIntentMatchJudge(
      {
        userRequest: 'Build a todo app.',
        sourceFiles: [{ path: 'index.html', content: '<ul id="todos"></ul>' }],
      },
      { chat: client(), model: INTENT_CUT },
    )
    expect(result.available).toBe(false)
    expect(result.error).toMatch(/output cap \(finishReason=length/)
  })
})
