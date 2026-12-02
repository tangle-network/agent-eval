import { createServer, type Server } from 'node:http'
import { describe, expect, it } from 'vitest'
import { CostLedger } from '../cost-ledger'
import type { TraceAnalysisToolDescriptor } from '../trace-analyst/tools'
import { createDspyRlmTraceEngine, type DspyRlmTraceEngineOptions } from './dspy-rlm-engine'
import { testModelExecutionOwner } from './model-execution.test-support'

/**
 * /ask investigations go through createDspyRlmTraceEngine and its loopback
 * model proxy. These tests use that path: a real child process, the real
 * proxy, and a local route standing in for the model.
 *
 * Claude Code through CLI Bridge ignores max_tokens (rehearsal 7: 5405
 * completion tokens against a 4096 cap). The warm-up's input, not one call's
 * reserved output, is what trips the dollar ceiling (rehearsal 6).
 */

const PRICING = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }
const LIMITS = { maxIterations: 12, maxLlmCalls: 8, maxToolCalls: 4, maxOutputChars: 8_000 }
const TOOL: TraceAnalysisToolDescriptor = {
  namespace: 'traces',
  readOnly: true,
  idempotent: true,
  name: 'getDatasetOverview',
  description: 'Read the retained trace count.',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  handler: async () => ({ total_traces: 1 }),
}

const CHILD = `
const fs = require('node:fs')
const inputPath = process.argv[process.argv.indexOf('--input') + 1]
const outputPath = process.argv[process.argv.indexOf('--output') + 1]
const input = JSON.parse(fs.readFileSync(inputPath, 'utf8'))
async function post(body) {
  const response = await fetch(input.modelProxy.baseUrl + '/chat/completions', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + input.modelProxy.apiKey,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw new Error('model proxy failed: ' + await response.text())
  return response.json()
}
async function main() {
  const calls = input.question.startsWith('load ')
    ? Number(input.question.slice('load '.length))
    : 1
  for (let n = 0; n < calls; n++) {
    await post({
      model: input.modelProxy.model,
      messages: [{ role: 'user', content: input.question.startsWith('load ')
        ? 'x'.repeat(250000)
        : input.question }],
      max_tokens: input.modelProxy.maxOutputTokens,
    })
  }
  fs.writeFileSync(outputPath, JSON.stringify({
    answer: 'Investigated the trace.',
    findings: [],
    trajectory: [],
    modelCalls: calls,
    runtime: { engine: 'test-bridge' },
  }))
}
main().catch((error) => {
  console.error(error)
  process.exit(1)
})
`

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      const address = server.address()
      if (!address || typeof address === 'string') {
        reject(new Error('provider did not bind'))
        return
      }
      resolve(address.port)
    })
  })
}

function provider(usage: { prompt_tokens: number; completion_tokens: number }): Server {
  return createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(
      JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'investigate' } }],
        usage: {
          ...usage,
          total_tokens: usage.prompt_tokens + usage.completion_tokens,
        },
      }),
    )
  })
}

async function investigate(args: {
  port: number
  question: string
  maxOutputTokens: number
  maxCostUsd?: number
  outputTokenCap?: 'enforced' | 'advisory'
  observations?: unknown[]
}) {
  const observations = args.observations ?? []
  const options = {
    ...testModelExecutionOwner({
      baseUrl: `http://127.0.0.1:${args.port}/v1`,
      bearer: 'provider-secret',
      fetchImpl: fetch,
      pricing: PRICING,
      onExecution: (observation) => {
        observations.push(observation)
      },
    }),
    model: 'claude-code/sonnet',
    pricing: PRICING,
    maxOutputTokens: args.maxOutputTokens,
    maxReasoningTokens: 0,
    ...(args.maxCostUsd === undefined ? {} : { maxCostUsd: args.maxCostUsd }),
    ...(args.outputTokenCap === undefined ? {} : { outputTokenCap: args.outputTokenCap }),
    timeoutMs: 60_000,
    runner: { command: process.execPath, args: ['-e', CHILD, '--'] },
  }
  // The cap mode is ignored until the engine accepts it, which is what the
  // red run shows: an ignoring route is still refused.
  const engine = createDspyRlmTraceEngine(options as DspyRlmTraceEngineOptions)
  return engine.analyze({
    analystId: 'ask-route',
    question: args.question,
    instructions: 'Inspect the trace.',
    tools: [TOOL],
    limits: LIMITS,
    costLedger: new CostLedger(),
    costPhase: 'ask-route',
  })
}

describe('ask investigation model route', () => {
  it('completes when the route ignores max_tokens and records the overrun', async () => {
    const server = provider({ prompt_tokens: 20, completion_tokens: 5405 })
    const port = await listen(server)
    const observations: Array<{
      outputCapOverrun?: { completionTokens: number; requestedLimit: number }
    }> = []
    try {
      const result = await investigate({
        port,
        question: 'What failed?',
        maxOutputTokens: 4096,
        outputTokenCap: 'advisory',
        observations,
      })
      expect(result.answer).toBe('Investigated the trace.')
      expect(result.modelCalls).toBe(1)
      expect(observations).toEqual([
        expect.objectContaining({
          succeeded: true,
          outputCapOverrun: { completionTokens: 5405, requestedLimit: 4096 },
        }),
      ])
    } finally {
      server.close()
    }
  })

  it('an enforcing route still refuses a completion past the requested limit', async () => {
    const server = provider({ prompt_tokens: 20, completion_tokens: 5405 })
    const port = await listen(server)
    try {
      await expect(
        investigate({
          port,
          question: 'What failed?',
          maxOutputTokens: 4096,
          outputTokenCap: 'enforced',
        }),
      ).rejects.toThrow(/5405 completion tokens, exceeding requested limit 4096/)
    } finally {
      server.close()
    }
  })

  it("the default ceiling admits an investigation whose input spans several calls", async () => {
    const server = provider({ prompt_tokens: 250_000, completion_tokens: 10 })
    const port = await listen(server)
    try {
      const result = await investigate({
        port,
        question: 'load 5',
        maxOutputTokens: 4096,
      })
      expect(result.modelCalls).toBe(5)
      expect(result.answer).toBe('Investigated the trace.')
    } finally {
      server.close()
    }
  })

  it('a pinned one-dollar ceiling still refuses several input calls', async () => {
    const server = provider({ prompt_tokens: 250_000, completion_tokens: 10 })
    const port = await listen(server)
    try {
      await expect(
        investigate({
          port,
          question: 'load 5',
          maxOutputTokens: 4096,
          maxCostUsd: 1,
        }),
      ).rejects.toThrow(/optimizer model cost limit reached/)
    } finally {
      server.close()
    }
  })
})
