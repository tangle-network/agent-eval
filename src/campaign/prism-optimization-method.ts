import { randomBytes } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { contentHash } from '../verdict-cache'
import {
  openExternalOptimizerExecutionLog,
  openExternalOptimizerObservationLog,
} from './external-optimizer-observations'
import {
  closeExternalOptimizerResources,
  type ExternalOptimizerModelProxy,
  optimizerProcessSignal,
  runExternalOptimizerProcess,
  runWithCleanup,
  startExternalOptimizerCallback,
  startExternalOptimizerModelProxy,
} from './external-optimizer-process'
import { inspectExternalOptimizerRuntime } from './external-optimizer-runtime'
import {
  type ExternalTextOptimizationMethodConfig,
  type ExternalTextOptimizerContext,
  externalTextOptimizationMethod,
} from './external-text-optimization'
import type { OptimizationMethod } from './optimization-method'
import {
  assertOptimizerModel,
  type OpenAICompatibleOptimizerModel,
  snapshotOptimizerModel,
} from './optimizer-model'
import type { SearchRunIdentity } from './search-ledger-recording'
import type { Scenario } from './types'

const optimizerPackage = 'agent-harness-optimizer'
const module = 'agent_eval_rpc.prism_bridge'
const prismRevision = '0d7652b42296c8df07532fa3787fc956250741e7'
const sourceUrl = 'https://github.com/airbnb/agent-harness-optimizer.git'

type RuntimeIdentity = Awaited<ReturnType<typeof inspectExternalOptimizerRuntime>>

export interface PrismOptimizationMethodConfig<TScenario extends Scenario, TArtifact>
  extends Omit<
    ExternalTextOptimizationMethodConfig<TScenario, TArtifact>,
    'run' | 'source' | 'resume' | 'searchLedger'
  > {
  optimizer: OpenAICompatibleOptimizerModel
  python?: string
  generations: number
  candidatesPerGeneration: number
  maxConcurrentEvaluations: number
  /** The independent callback score required to count as a pass on PRISM's binary scale. */
  passScore: number
  searchLedger?: { identity: SearchRunIdentity; path?: string }
}

/** Run Airbnb PRISM's prompt-only search on Eval's independently scored candidate cases. */
export function prismOptimizationMethod<TScenario extends Scenario, TArtifact>(
  config: PrismOptimizationMethodConfig<TScenario, TArtifact>,
): OptimizationMethod<TScenario, TArtifact> {
  assertOptimizerModel(config.optimizer, 'prismOptimizationMethod: optimizer')
  const {
    python,
    generations,
    candidatesPerGeneration,
    maxConcurrentEvaluations,
    passScore,
    searchLedger,
    ...options
  } = config
  const settings = { generations, candidatesPerGeneration, maxConcurrentEvaluations, passScore }
  const { optimizer: rawOptimizer, ...methodOptions } = options
  const optimizer = snapshotOptimizerModel(rawOptimizer)
  for (const [field, value] of Object.entries({
    generations,
    candidatesPerGeneration,
    maxConcurrentEvaluations,
  })) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`prismOptimizationMethod: ${field} must be a positive safe integer`)
    }
  }
  if (!Number.isFinite(settings.passScore)) {
    throw new Error('prismOptimizationMethod: passScore must be finite')
  }
  const runner = python === undefined ? undefined : { command: python }
  const timeoutMs = methodOptions.timeoutMs ?? 30 * 60 * 1000
  return {
    name: methodOptions.name,
    async optimize(input) {
      if (
        typeof input.baselineSurface !== 'string' ||
        input.trainScenarios.length === 0 ||
        input.selectionScenarios.length === 0
      ) {
        throw new Error('PRISM requires a prompt surface and separate training and selection cases')
      }
      const runtime = await inspectExternalOptimizerRuntime({
        label: methodOptions.name,
        package: optimizerPackage,
        module,
        runner,
        timeoutMs,
        signal: input.runOptions.signal,
      })
      if (
        runtime.optimizer.sourceUrl !== sourceUrl ||
        runtime.optimizer.revision !== prismRevision
      ) {
        throw new Error(
          `PRISM requires ${optimizerPackage} installed from ${sourceUrl}@${prismRevision}`,
        )
      }
      const method = externalTextOptimizationMethod<TScenario, TArtifact>({
        ...methodOptions,
        ...(searchLedger ? { searchLedger: { ...searchLedger, optimizer: 'PRISM' } } : {}),
        source: { kind: 'package', ...runtime.optimizer },
        evaluationId: contentHash({
          ref: methodOptions.evaluationId,
          model: optimizer.model,
          callRef: optimizer.callRef,
          modelBudget: optimizer.budget,
          servedModelPolicy: optimizer.servedModelPolicy ?? 'exact',
          settings,
        }),
        run: (context) => runPrism(context, runtime, optimizer, settings, timeoutMs, runner),
      })
      return method.optimize(input)
    },
  }
}

async function runPrism(
  context: ExternalTextOptimizerContext,
  runtime: RuntimeIdentity,
  optimizer: OpenAICompatibleOptimizerModel,
  settings: Pick<
    PrismOptimizationMethodConfig<Scenario, unknown>,
    'generations' | 'candidatesPerGeneration' | 'maxConcurrentEvaluations' | 'passScore'
  >,
  timeoutMs: number,
  runner: { command: string } | undefined,
) {
  const trainIds = context.trainSet.map(({ id }) => id)
  const train = new Set(trainIds)
  const storage = context.storage
  const observationLog = openExternalOptimizerObservationLog({
    storage,
    path: `${context.artifactDir}/observations.jsonl`,
  })
  const callback = await startExternalOptimizerCallback({
    token: randomBytes(32).toString('hex'),
    maxEvaluations: context.maxEvaluations,
    evaluate: async (request, signal, measured) => {
      const result = await context.evaluate(request, signal, measured)
      if (train.has(request.exampleId) && result.info.status === 'scored') return result
      const { scenarioId, dimensions, scores, status } = result.info
      return { score: result.score, info: { scenarioId, dimensions, scores, status } }
    },
    answered: context.answered,
    observe: observationLog.observe,
    signal: context.signal,
  })
  let modelProxy: ExternalOptimizerModelProxy | undefined
  return runWithCleanup({
    label: context.name,
    cleanup: () => closeExternalOptimizerResources({ label: context.name, callback, modelProxy }),
    run: async () => {
      const executionLog = openExternalOptimizerExecutionLog({
        storage,
        path: `${context.artifactDir}/model-executions.jsonl`,
      })
      modelProxy = await startExternalOptimizerModelProxy({
        ...optimizer,
        costLedger: context.cost,
        phase: 'prism.outer-model',
        actor: 'prism',
        recordExecution: executionLog.observe,
        anthropicEndpoint: true,
        signal: context.signal,
      })
      let diagnostics = { stdout: '', stderr: '' }
      const result = await runExternalOptimizerProcess<{
        bestCandidate: string
        stoppedBeforeProposal?: boolean
      }>({
        label: context.name,
        tempPrefix: 'agent-eval-prism-',
        module,
        runner,
        timeoutMs,
        ...optimizerProcessSignal(context.signal, modelProxy),
        onDiagnostics: (output) => {
          diagnostics = output
        },
        input: {
          ...settings,
          runtime,
          runId: context.runId,
          objective: context.objective,
          background: context.background,
          trainIds,
          selectionIds: context.selectionSet.map(({ id }) => id),
          seedCandidate: context.seedCandidate,
          outputDir: context.artifactDir,
          seed: context.seed,
          timeoutMs,
          evaluator: { url: callback.url, token: callback.token },
          model: {
            id: optimizer.model,
            origin: new URL(modelProxy.baseUrl).origin,
            token: modelProxy.apiKey,
            maxOutputTokens: optimizer.budget.maxOutputTokensPerRequest,
            timeoutMs: optimizer.budget.requestTimeoutMs ?? 300_000,
          },
        },
      })
      modelProxy.assertExecutionComplete()
      await writeFile(`${context.artifactDir}/process-output.json`, JSON.stringify(diagnostics))
      if (modelProxy.successfulCompletions() === 0 && result.stoppedBeforeProposal !== true) {
        throw new Error(
          `${context.name}: PRISM completed no admitted model calls. stdout=${diagnostics.stdout} stderr=${diagnostics.stderr}`,
        )
      }
      return {
        bestCandidate: result.bestCandidate,
        resumed: false,
        observations: observationLog.summary(),
        modelExecution: {
          model: optimizer.model,
          callRef: optimizer.callRef,
          log: executionLog.summary(),
        },
        costAccounting: {
          kind: modelProxy.requestAttempts() > 0 ? 'metered' : 'no-paid-work',
        } as const,
      }
    },
  })
}
