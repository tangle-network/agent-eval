import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import {
  compareOptimizationMethods,
  type ExternalTextOptimizationMethodConfig,
  externalTextOptimizationMethod,
  type Scenario,
} from '../../src/campaign'
import { openExternalOptimizerExecutionLog } from '../../src/campaign/external-optimizer-observations'
import {
  closeExternalOptimizerResources,
  type ExternalOptimizerModelProxy,
  runWithCleanup,
  startExternalOptimizerCallback,
  startExternalOptimizerModelProxy,
} from '../../src/campaign/external-optimizer-process'
import { localOptimizerModel, startModelServer } from './official-optimizer-test-support'

type Artifact = string | { text: string }

const rawString = `private-string-head ${'middle '.repeat(500)} private-string-tail`
const rawSuppressed = 'private-suppressed-string'
const rawObject = { text: 'private-object-value' }

const trainingArtifacts = new Map<string, Artifact>([
  ['string', rawString],
  ['suppressed', rawSuppressed],
  ['object', rawObject],
])

it('honors explicit artifact descriptors across the external evaluator and model transports', async () => {
  const runDir = await mkdtemp(join(tmpdir(), 'eval-external-artifact-evidence-'))
  const server = await startModelServer('improved')
  const optimizer = localOptimizerModel(server.baseUrl)
  const judged = new Map<string, Artifact[]>()
  try {
    const method = (
      name: string,
      describeArtifact?: ExternalTextOptimizationMethodConfig<Scenario, Artifact>['describeArtifact'],
    ) =>
      externalTextOptimizationMethod<Scenario, Artifact>({
        name,
        source: { kind: 'package', package: 'external-evidence-fixture', version: '1.0.0' },
        objective: 'Choose the improved policy.',
        evaluationId: 'external-artifact-evidence',
        maxEvaluations: trainingArtifacts.size,
        maxOptimizerCostUsd: 1,
        ...(describeArtifact ? { describeArtifact } : {}),
        async run(context) {
          const executions = openExternalOptimizerExecutionLog({
            storage: context.storage,
            path: join(context.artifactDir, 'model-executions.jsonl'),
          })
          const callback = await startExternalOptimizerCallback({
            token: 'local-evidence-callback',
            maxEvaluations: context.maxEvaluations,
            evaluate: context.evaluate,
            signal: context.signal,
          })
          let modelProxy: ExternalOptimizerModelProxy | undefined
          return runWithCleanup({
            label: name,
            cleanup: () => closeExternalOptimizerResources({ label: name, callback, modelProxy }),
            async run() {
              modelProxy = await startExternalOptimizerModelProxy({
                ...optimizer,
                costLedger: context.cost,
                phase: 'search',
                actor: name,
                recordExecution: executions.observe,
                signal: context.signal,
              })
              const evidence = []
              for (const { id } of context.trainSet) {
                const response = await fetch(callback.url, {
                  method: 'POST',
                  headers: {
                    authorization: `Bearer ${callback.token}`,
                    'content-type': 'application/json',
                  },
                  body: JSON.stringify({ candidate: context.seedCandidate, exampleId: id }),
                  signal: context.signal,
                })
                if (!response.ok) throw new Error(await response.text())
                const result = (await response.json()) as { info: { artifact?: unknown } }
                evidence.push({ id, artifact: result.info.artifact })
              }
              const completion = await fetch(`${modelProxy.baseUrl}/chat/completions`, {
                method: 'POST',
                headers: {
                  authorization: `Bearer ${modelProxy.apiKey}`,
                  'content-type': 'application/json',
                },
                body: JSON.stringify({
                  model: optimizer.model,
                  max_tokens: 100,
                  messages: [{ role: 'user', content: JSON.stringify({ name, evidence }) }],
                }),
                signal: context.signal,
              })
              if (!completion.ok) throw new Error(await completion.text())
              const response = (await completion.json()) as {
                choices: [{ message: { content: string } }]
              }
              modelProxy.assertExecutionComplete()
              return {
                bestCandidate: response.choices[0].message.content,
                resumed: false,
                modelExecution: {
                  model: optimizer.model,
                  callRef: optimizer.callRef,
                  log: executions.summary(),
                },
                costAccounting: { kind: 'metered' as const },
              }
            },
          })
        },
      })

    const result = await compareOptimizationMethods<Scenario, Artifact>({
      methods: [
        method('described', (artifact, scenario) => {
          if (scenario.id === 'suppressed') return undefined
          return typeof artifact === 'string' ? 'sanitized-string' : { text: 'sanitized-object' }
        }),
        method('default'),
      ],
      baselineSurface: 'baseline',
      trainScenarios: [...trainingArtifacts.keys()].map((id) => ({ id, kind: 'training' })),
      selectionScenarios: [{ id: 'selection', kind: 'selection' }],
      testScenarios: [{ id: 'final', kind: 'assessment' }, { id: 'final-2', kind: 'assessment' }],
      dispatchWithSurface: async (surface, { id }) => trainingArtifacts.get(id) ?? String(surface),
      judges: [
        {
          name: 'exact-artifact',
          dimensions: [
            { key: 'quality', description: 'The held-out dispatch used the improved policy' },
          ],
          async score({ artifact, scenario }) {
            if (trainingArtifacts.has(scenario.id)) {
              const artifacts = judged.get(scenario.id) ?? []
              artifacts.push(artifact)
              judged.set(scenario.id, artifacts)
            }
            const quality = artifact === 'improved' ? 1 : 0
            return { composite: quality, dimensions: { quality }, notes: '' }
          },
        },
      ],
      costCeiling: 2,
      runDir,
      expectUsage: 'off',
      optimizationRunOptions: { expectUsage: 'off' },
    })

    expect(result.best.winnerSurface).toBe('improved')
    for (const [id, original] of trainingArtifacts) {
      expect(judged.get(id)).toEqual([original, original])
    }
    expect(server.requests).toHaveLength(2)
    const received = new Map(
      server.requests.map(({ body }) => {
        const messages = body.messages as [{ content: string }]
        const { name, evidence } = JSON.parse(messages[0].content) as {
          name: string
          evidence: Array<{ id: string; artifact?: unknown }>
        }
        return [name, evidence]
      }),
    )
    expect(received.get('described')).toEqual([
      { id: 'string', artifact: 'sanitized-string' },
      { id: 'suppressed' },
      { id: 'object', artifact: { text: 'sanitized-object' } },
    ])
    const fallback = received.get('default')
    const artifact = fallback?.[0]?.artifact
    expect(artifact).toContain('private-string-head')
    expect(artifact).toContain('private-string-tail')
    expect(String(artifact).length).toBeLessThan(rawString.length)
    expect(fallback?.slice(1)).toEqual([
      { id: 'suppressed', artifact: rawSuppressed },
      { id: 'object' },
    ])
  } finally {
    await server.close()
    await rm(runDir, { force: true, recursive: true })
  }
}, 30_000)
