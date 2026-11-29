import { randomBytes } from 'node:crypto'
import { mkdtemp, readlink, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { compareOptimizationMethods, externalTextOptimizationMethod } from '../../src/campaign'
import {
  closeExternalOptimizerResources,
  runExternalOptimizerProcess,
  startExternalOptimizerCallback,
  startExternalOptimizerModelProxy,
} from '../../src/campaign/external-optimizer-process'

const upstream = 'https://github.com/skydiscover-ai/skydiscover'
const revision = '0d932b690670a7e544388ad362e9876c8bd256a0'
const version = '0.2.0'
const python = process.env.AGENT_EVAL_TEST_EVOX_PYTHON?.trim()
const worker = fileURLToPath(new URL('./fixtures/evox_worker.py', import.meta.url))
const model = 'local-model'
const baseline = 'def triangle(n):\n    total = 0\n    for i in range(1, n + 1):\n        total += i\n    return total\n'
const optimized = 'def triangle(n):\n    return n * (n + 1) // 2\n'

interface Case {
  id: string
  kind: 'deterministic-code'
  number: number
}

interface Execution {
  value: number
  steps: number
}

function scenario(id: string, number: number): Case {
  return { id, kind: 'deterministic-code', number }
}

async function runPython<T>(mode: 'discover' | 'measure', input: unknown, signal?: AbortSignal) {
  return runExternalOptimizerProcess<T>({
    label: 'official SkyDiscover EvoX proof',
    tempPrefix: 'eval-evox-',
    module: 'skydiscover',
    input,
    runner: { command: python!, args: [worker, mode] },
    timeoutMs: mode === 'discover' ? 90_000 : 10_000,
    signal,
  })
}

const officialIt = python ? it : it.skip
officialIt('scores EvoX programs through Eval and keeps final cases outside search', async () => {
  const outer = process.env.AGENT_EVAL_EVOX_OUTER_NETNS
  if (!outer || outer === await readlink('/proc/self/ns/net')) {
    throw new Error('Run the EvoX proof with its isolated network launcher')
  }
  const runDir = await mkdtemp(join(tmpdir(), 'eval-evox-campaign-'))
  const evaluated: Array<{ candidate: string; exampleId: string }> = []
  const modelReceipts: unknown[] = []
  const dispatched = new Set<string>()
  try {
    const method = externalTextOptimizationMethod<Case, Execution>({
      name: 'official-skydiscover-evox',
      source: { kind: 'package', package: 'skydiscover', sourceUrl: upstream, version, revision },
      objective: 'Reduce executed lines while preserving the exact triangular sum.',
      evaluationId: 'triangle-python-line-count-v1',
      maxEvaluations: 8,
      maxOptimizerCostUsd: 0,
      timeoutMs: 100_000,
      resume: 'never',
      async run(context) {
        const callback = await startExternalOptimizerCallback({
          token: randomBytes(24).toString('hex'),
          maxEvaluations: context.maxEvaluations,
          signal: context.signal,
          evaluate: async (request) => {
            if (typeof request.candidate !== 'string') throw new Error('Expected Python source')
            evaluated.push({ candidate: request.candidate, exampleId: request.exampleId })
            return context.evaluate(request)
          },
        })
        let proxy: Awaited<ReturnType<typeof startExternalOptimizerModelProxy>> | undefined
        try {
          proxy = await startExternalOptimizerModelProxy({
            model,
            callRef: 'deterministic-evox-wire-fixture-v1',
            costLedger: context.cost,
            phase: 'search',
            actor: 'evox-fixture',
            budget: {
              maxRequests: 8,
              maxOutputTokensPerRequest: 8192,
              maxRequestBytes: 256_000,
              maxResponseBytes: 32_000,
              pricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
            },
            signal: context.signal,
            recordExecution: (record) => modelReceipts.push(record),
            call: async ({ request }) => {
              const probe = request.maxTokens === 1
              const inputTokens = 11
              const outputTokens = probe ? 1 : 13
              return {
                succeeded: true,
                response: {
                  model,
                  servedModel: model,
                  content: probe ? 'ok' : `\`\`\`python\n${optimized}\`\`\``,
                  usage: {
                    promptTokens: inputTokens,
                    completionTokens: outputTokens,
                    totalTokens: inputTokens + outputTokens,
                    captured: true,
                  },
                  costUsd: 0,
                  durationMs: 0,
                  finishReason: 'stop',
                  raw: {},
                },
                receipt: { model, inputTokens, outputTokens, actualCostUsd: 0 },
                execution: { kind: 'deterministic-protocol-fixture', probe, model },
              }
            },
          })
          const result = await runPython<{
            candidate: string
            score: number
            revision: string
            version: string
          }>('discover', {
            baseline: context.seedCandidate,
            examples: [...context.trainSet, ...context.selectionSet].map(({ id }) => id),
            objective: context.objective,
            evaluationUrl: callback.url,
            evaluationToken: callback.token,
            model,
            modelUrl: proxy.baseUrl,
            modelToken: proxy.apiKey,
            expectedRevision: revision,
            outputDir: join(context.artifactDir, 'sky'),
          }, context.signal)
          proxy.assertExecutionComplete()
          expect(result).toMatchObject({ revision, version, score: 1 })
          return { bestCandidate: result.candidate, resumed: false, costAccounting: { kind: 'metered' } }
        } finally {
          await closeExternalOptimizerResources({
            label: 'EvoX callbacks',
            callback,
            ...(proxy ? { modelProxy: proxy } : {}),
          })
        }
      },
    })
    const result = await compareOptimizationMethods<Case, Execution>({
      methods: [method],
      baselineSurface: baseline,
      trainScenarios: [scenario('train', 11)],
      selectionScenarios: [scenario('selection', 18)],
      testScenarios: [scenario('test-1', 97), scenario('test-2', 323)],
      dispatchWithSurface: async (candidate, task, context) => {
        dispatched.add(task.id)
        return runPython<Execution>('measure', { candidate, number: task.number }, context.signal)
      },
      judges: [{
        name: 'exact-arithmetic',
        dimensions: [{ key: 'quality', description: 'Correct value in fewer executed lines' }],
        score: async ({ scenario: task, artifact }) => {
          const correct = task.number * (task.number + 1) / 2
          const quality = artifact.value === correct ? (artifact.steps <= 2 ? 1 : 0.5) : 0
          return { dimensions: { quality }, composite: quality, notes: '' }
        },
      }],
      runDir,
      costCeiling: 0,
      expectUsage: 'off',
      optimizationRunOptions: { expectUsage: 'off' },
      seed: 7,
      resamples: 40,
    })
    expect(String(result.best.winnerSurface).trim()).toBe(optimized.trim())
    expect(result.best).toMatchObject({ baselineComposite: 0.5, winnerComposite: 1 })
    expect(result.best.optimizationCost).toMatchObject({
      accountingComplete: true,
      totalCostUsd: 0,
    })
    expect(result.best.provenance?.tokenUsage?.calls).toBe(modelReceipts.length)
    expect(modelReceipts.length).toBeGreaterThan(0)
    expect(dispatched).toEqual(new Set(['train', 'selection', 'test-1', 'test-2']))
    expect(new Set(evaluated.map(({ exampleId }) => exampleId))).toEqual(new Set(['train', 'selection']))
    expect(new Set(evaluated.map(({ candidate }) => candidate.trim()))).toEqual(
      new Set([baseline.trim(), optimized.trim()]),
    )
  } finally {
    await rm(runDir, { force: true, recursive: true })
  }
}, 120_000)
