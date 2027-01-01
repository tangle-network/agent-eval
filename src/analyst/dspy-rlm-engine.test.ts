import { createServer } from 'node:http'
import { describe, expect, it, vi } from 'vitest'
import { CostLedger } from '../cost-ledger'
import {
  otlpTextToTraceAnalysisStore,
  spanRecordsToTraceAnalysisStore,
} from '../trace-analyst/store-otlp'
import type { TraceAnalysisToolDescriptor } from '../trace-analyst/tools'
import { createDspyRlmTraceEngine } from './dspy-rlm-engine'
import { testModelExecutionOwner } from './model-execution.test-support'
import { askTraceQuestions } from './trace-questions'

const TEST_PRICING = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }

function dspyModelOwner(baseUrl: string, onExecution?: (observation: unknown) => void) {
  return testModelExecutionOwner({
    baseUrl,
    bearer: 'provider-secret',
    fetchImpl: fetch,
    pricing: TEST_PRICING,
    ...(onExecution ? { onExecution } : {}),
  })
}

const CHILD_SCRIPT = `
const fs = require('node:fs')
const inputPath = process.argv[process.argv.indexOf('--input') + 1]
const outputPath = process.argv[process.argv.indexOf('--output') + 1]
const input = JSON.parse(fs.readFileSync(inputPath, 'utf8'))
async function main() {
  const model = await fetch(input.modelProxy.baseUrl + '/chat/completions', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + input.modelProxy.apiKey,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: input.modelProxy.model,
      messages: [{ role: 'user', content: input.question }],
      max_tokens: input.modelProxy.maxOutputTokens,
    }),
  })
  if (!model.ok) throw new Error('model proxy failed: ' + await model.text())
  await model.json()
  const tool = await fetch(input.toolCallback.url, {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + input.toolCallback.token,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ name: 'getDatasetOverview', args: {} }),
  })
  if (!tool.ok) throw new Error('trace callback failed: ' + await tool.text())
  const toolResult = await tool.json()
  if (input.question.includes('Stop after reading')) throw new Error('interrupted after trace read')
  fs.writeFileSync(outputPath, JSON.stringify({
    answer: 'The run failed after one inspected trace.',
    findings: __FINDINGS__,
    trajectory: [{ tool: 'getDatasetOverview', result: toolResult.result }],
    modelCalls: 1,
    runtime: {
      engine: 'test-bridge',
      rejectedFindings: [{ index: 2, path: 'claim', code: 'schema', message: 'too long' }],
    },
  }))
}
main().catch((error) => {
  console.error(error)
  process.exit(1)
})
`

function childScript(findingsJson: string): string {
  return CHILD_SCRIPT.replace('__FINDINGS__', findingsJson)
}

describe('createDspyRlmTraceEngine', () => {
  it('drops invalid finding rows, keeps valid ones, and counts the rejections', async () => {
    const provider = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'investigate' } }],
          usage: { prompt_tokens: 3, completion_tokens: 2 },
        }),
      )
    })
    await new Promise<void>((resolve, reject) => {
      provider.once('error', reject)
      provider.listen(0, '127.0.0.1', () => {
        provider.off('error', reject)
        resolve()
      })
    })
    const address = provider.address()
    if (!address || typeof address === 'string') throw new Error('provider did not bind')

    const tool: TraceAnalysisToolDescriptor = {
      namespace: 'traces',
      readOnly: true,
      idempotent: true,
      name: 'getDatasetOverview',
      description: 'Return a summary.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      handler: async () => ({ total_traces: 1 }),
    }
    const validFinding = {
      severity: 'high',
      claim: 'Step 2 failed before recovery.',
      subject: 'incorrect-step-2',
      confidence: 0.9,
      evidence: [{ uri: 'trace://run-1/span/step-2' }],
    }
    const invalidFinding = { ...validFinding, subject: 'step:2' }
    const engine = createDspyRlmTraceEngine({
      ...dspyModelOwner(`http://127.0.0.1:${address.port}/v1`),
      model: 'model-a',
      pricing: TEST_PRICING,
      maxCostUsd: 0.1,
      maxOutputTokens: 64,
      runner: {
        command: process.execPath,
        args: ['-e', childScript(JSON.stringify([validFinding, invalidFinding])), '--'],
      },
      timeoutMs: 5_000,
    })

    const log = vi.fn()
    try {
      const result = await engine.analyze({
        analystId: 'failure-mode',
        question: 'What failed?',
        instructions: 'Inspect the trace.',
        tools: [tool],
        limits: {
          maxIterations: 2,
          maxLlmCalls: 1,
          maxToolCalls: 1,
          maxOutputChars: 1_000,
        },
        costLedger: new CostLedger(),
        costPhase: 'analyst.test',
        log,
      })

      expect(result.findings).toEqual([expect.objectContaining({ claim: validFinding.claim })])
      // The rows its Python side refused and the rows refused here stand in one list.
      expect(result.rejectedFindings).toEqual([
        'schema at claim: too long',
        expect.stringContaining('invalid-subject at subject: '),
      ])
      expect(result.runtime).not.toHaveProperty('rejectedFindings')
      expect(log).toHaveBeenCalledWith('finding rejected: bridge row failed schema validation', {
        engine: 'dspy-rlm',
        index: 1,
        reason: expect.stringContaining('finding-subject grammar'),
      })

      const outcomes = await askTraceQuestions({
        questions: [{ id: 'interrupted', question: 'Stop after reading the source trace.' }],
        engine,
        store: spanRecordsToTraceAnalysisStore([
          {
            trace_id: 'run-1',
            span_id: 'step-2',
            parent_span_id: null,
            name: 'worker',
            kind: 'CHAIN',
            start_time: '2026-10-01T00:00:00Z',
            end_time: '2026-10-01T00:00:01Z',
            duration_ms: 1000,
            status: 'OK',
            service_name: 'worker',
            agent_name: null,
            model_name: null,
            tool_name: null,
            attributes: {},
          },
        ]),
        costLedger: new CostLedger(),
        runId: 'interrupted-read',
      })
      expect(outcomes).toMatchObject([
        {
          status: 'failed',
          reason: expect.stringContaining('interrupted after trace read'),
          answer: null,
          findings: [],
          modelCalls: 1,
          toolCalls: 1,
        },
      ])
    } finally {
      await new Promise<void>((resolve, reject) => {
        provider.close((error) => (error ? reject(error) : resolve()))
      })
    }
  })

  it('answers no trace questions with a second report, which loses findings', async () => {
    const engine = createDspyRlmTraceEngine({
      ...dspyModelOwner('https://provider.example/v1'),
      model: 'model-a',
      pricing: TEST_PRICING,
      structuredReport: true,
    })
    const [start_time, end_time] = ['2026-10-01T09:00:00.000Z', '2026-10-01T09:01:00.000Z']
    const span = { trace_id: 'one', span_id: 'talk', name: 'chat', start_time, end_time }
    await expect(
      askTraceQuestions({
        questions: [{ id: 'any', question: 'What failed?' }],
        engine,
        store: otlpTextToTraceAnalysisStore(JSON.stringify(span)),
        costLedger: new CostLedger(),
        runId: 'structured-report',
      }),
    ).rejects.toThrow(/Turn structuredReport off/)
  })

  it('requires explicit pricing for an unknown model', () => {
    expect(() =>
      createDspyRlmTraceEngine({
        ...dspyModelOwner('https://provider.example/v1'),
        model: 'unknown-model-with-no-pricing',
      }),
    ).toThrow("no pricing is configured for 'unknown-model-with-no-pricing'")
  })
})
