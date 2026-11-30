import { mkdtemp, readFile, readlink, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { compareOptimizationMethods, skyDiscoverSolutionOptimizationMethod } from '../../src/campaign'
import { runExternalOptimizerProcess } from '../../src/campaign/external-optimizer-process'

const python = process.env.AGENT_EVAL_TEST_EVOX_PYTHON?.trim()
const worker = fileURLToPath(new URL('./fixtures/evox_worker.py', import.meta.url))
const bridge = fileURLToPath(new URL(
  '../../clients/python/src/agent_eval_rpc/skydiscover_solution_bridge.py', import.meta.url,
))
const model = 'local-model'
const pythonBaseline = 'def triangle(n):\n    total = 0\n    for i in range(1, n + 1):\n        total += i\n    return total\n'
const yamlBaseline = 'entry: triangle\nnodes:\n  triangle:\n    task: sum-in-loop\n'
const proofs = [
  {
    language: 'python',
    sourceFormat: undefined,
    evaluationWorkers: undefined,
    baseline: pythonBaseline,
    optimized: 'def triangle(n):\n    return n * (n + 1) // 2\n',
  },
  {
    language: 'yaml',
    sourceFormat: 'yaml',
    evaluationWorkers: 2,
    baseline: yamlBaseline,
    optimized: yamlBaseline.replace('sum-in-loop', 'closed-form'),
  },
] as const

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

async function measure(input: unknown, signal?: AbortSignal) {
  return runExternalOptimizerProcess<Execution>({
    label: 'official SkyDiscover EvoX proof',
    tempPrefix: 'eval-evox-',
    module: 'skydiscover',
    input,
    runner: { command: python!, args: [worker] },
    timeoutMs: 10_000,
    signal,
  })
}

const officialIt = python ? it : it.skip
officialIt.each(proofs)('scores EvoX $language candidates through Eval and keeps final cases outside search', async ({
  language, sourceFormat, evaluationWorkers, baseline, optimized,
}) => {
  const outer = process.env.AGENT_EVAL_EVOX_OUTER_NETNS
  if (!outer || outer === await readlink('/proc/self/ns/net')) {
    throw new Error('Run the EvoX proof with its isolated network launcher')
  }
  const runDir = await mkdtemp(join(tmpdir(), 'eval-evox-campaign-'))
  const modelReceipts: unknown[] = []
  const dispatched = new Set<string>()
  const searchTasks = new Set(['train', 'train-2', 'selection'])
  let allowScoring!: () => void
  const overlap = new Promise<void>((resolve) => { allowScoring = resolve })
  let activeSearchEvaluations = 0
  let peakSearchEvaluations = 0
  try {
    const method = skyDiscoverSolutionOptimizationMethod<Case, Execution>({
      objective: 'Reduce executed lines while preserving the exact triangular sum.',
      evaluationId: `triangle-${language}-line-count-v1`,
      iterations: 3,
      sourceFormat,
      evaluationWorkers,
      maxEvaluations: 12,
      maxOptimizerCostUsd: 0,
      runner: { command: python!, args: [bridge] },
      optimizer: {
        model,
        callRef: 'deterministic-evox-wire-fixture-v1',
        budget: {
          maxRequests: 10,
          maxOutputTokensPerRequest: 8192,
          maxRequestBytes: 256_000,
          maxResponseBytes: 32_000,
          pricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
        },
        call: async ({ request }) => {
          if (JSON.stringify(request.messages).includes('EvolvedProgramDatabase'))
            throw new Error('Fixed-strategy proof received a meta-strategy generation request')
          const probe = request.maxTokens === 1
          const inputTokens = 11
          const outputTokens = probe ? 1 : 13
          modelReceipts.push(probe)
          return {
            succeeded: true,
            response: {
              model,
              servedModel: model,
              content: probe ? 'ok' : `\`\`\`${language}\n${optimized}\`\`\``,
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
      },
    })
    const result = await compareOptimizationMethods<Case, Execution>({
      methods: [method],
      baselineSurface: baseline,
      trainScenarios: [scenario('train', 11), scenario('train-2', 23)],
      selectionScenarios: [scenario('selection', 18)],
      testScenarios: [scenario('test-1', 97), scenario('test-2', 323)],
      dispatchWithSurface: async (candidate, task, context) => {
        dispatched.add(task.id)
        const executionInput = { candidate, number: task.number, language }
        if (!searchTasks.has(task.id)) return measure(executionInput, context.signal)
        activeSearchEvaluations += 1
        peakSearchEvaluations = Math.max(peakSearchEvaluations, activeSearchEvaluations)
        if (activeSearchEvaluations === evaluationWorkers) allowScoring()
        try {
          if (evaluationWorkers !== undefined) {
            await Promise.race([overlap, delay(2_000, undefined, { signal: context.signal, ref: false })])
          }
          return await measure(executionInput, context.signal)
        } finally {
          activeSearchEvaluations -= 1
        }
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
    expect(result.best.provenance).toMatchObject({
      optimizerModel: model,
      optimizerCallRef: 'deterministic-evox-wire-fixture-v1',
      modelExecutions: { calls: modelReceipts.length, failed: 0 },
    })
    const observations = result.best.provenance?.observations
    if (!observations) throw new Error('Missing SkyDiscover optimizer evidence')
    const lines = await readFile(observations.path, 'utf8')
    const evaluated = lines.trim().split('\n').map((line) => JSON.parse(line)).filter(
      (row): row is { candidate: string; exampleId: string } => row.kind === 'evaluation',
    )
    expect(observations.evaluations).toBe(evaluated.length)
    expect(observations.evaluations).toBeLessThanOrEqual(12)
    expect(peakSearchEvaluations).toBe(evaluationWorkers ?? 1)
    expect(evaluated).toEqual(expect.arrayContaining([
      expect.objectContaining({ measurement: expect.objectContaining({ source: 'measured' }) }),
    ]))
    expect(dispatched).toEqual(new Set([...searchTasks, 'test-1', 'test-2']))
    expect(new Set(evaluated.map(({ exampleId }) => exampleId))).toEqual(searchTasks)
    expect(new Set(evaluated.map(({ candidate }) => candidate.trim()))).toEqual(
      new Set([baseline.trim(), optimized.trim()]),
    )
  } finally {
    await rm(runDir, { force: true, recursive: true })
  }
}, 120_000)
