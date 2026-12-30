import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { isRecord } from '../llm-client/json'
import { contentHash } from '../verdict-cache'
import {
  openExternalOptimizerExecutionLog,
  openExternalOptimizerObservationLog,
} from './external-optimizer-observations'
import {
  closeExternalOptimizerResources,
  type ExternalOptimizerRunnerCommand,
  optimizerProcessSignal,
  removeCredentialEnvironment,
  runExternalOptimizerProcess,
  runWithCleanup,
  startExternalOptimizerCallback,
  startExternalOptimizerModelProxy,
} from './external-optimizer-process'
import { externalOptimizerRunnerIdentity } from './external-optimizer-run-config'
import {
  type ExternalTextOptimizationMethodConfig,
  externalTextOptimizationMethod,
} from './external-text-optimization'
import type { OptimizationMethod } from './optimization-method'
import {
  assertOptimizerModel,
  type OpenAICompatibleOptimizerModel,
  snapshotOptimizerModel,
} from './optimizer-model'
import type { Scenario } from './types'

const source = Object.freeze({
  kind: 'package' as const,
  package: 'skydiscover',
  version: '0.2.0',
  sourceUrl: 'https://github.com/skydiscover-ai/skydiscover',
  revision: '0d932b690670a7e544388ad362e9876c8bd256a0',
})
const worker = 'agent_eval_rpc.skydiscover_solution_bridge'

export interface SkyDiscoverSolutionMethodConfig<TScenario extends Scenario, TArtifact>
  extends Omit<
    ExternalTextOptimizationMethodConfig<TScenario, TArtifact>,
    'name' | 'source' | 'run' | 'resume' | 'searchLedger'
  > {
  /** Bound on official solution iterations. The strategy remains fixed. */
  iterations: number
  /** Max concurrent case evaluations per candidate. Defaults to 1. */
  evaluationWorkers?: number
  /** Format of the single source document sent to the caller for evaluation. Defaults to Python. */
  sourceFormat?: 'python' | 'yaml'
  /** Exact owner model route. Python receives only the metered loopback endpoint. */
  optimizer: OpenAICompatibleOptimizerModel
  /** Python with the Eval bridge and the pinned official SkyDiscover checkout. */
  runner?: ExternalOptimizerRunnerCommand
}

/** Run official SkyDiscover solution search with its pinned strategy.
 * The bridge does not enable strategy evolution or variation code generation.
 * Candidate code is only passed to the caller's Eval dispatch and judge. */
export function skyDiscoverSolutionOptimizationMethod<TScenario extends Scenario, TArtifact>(
  config: SkyDiscoverSolutionMethodConfig<TScenario, TArtifact>,
): OptimizationMethod<TScenario, TArtifact> {
  const { iterations, evaluationWorkers = 1, sourceFormat = 'python', timeoutMs = 90_000 } = config
  if (!Number.isSafeInteger(iterations) || iterations < 1 || iterations >= Number.MAX_SAFE_INTEGER)
    throw new Error('SkyDiscover solution iterations must be a positive safe integer')
  if (!Number.isSafeInteger(evaluationWorkers) || evaluationWorkers < 1)
    throw new Error('SkyDiscover evaluationWorkers must be a positive safe integer')
  if (sourceFormat !== 'python' && sourceFormat !== 'yaml')
    throw new Error('SkyDiscover source format must be python or yaml')
  assertOptimizerModel(config.optimizer, 'SkyDiscover optimizer')
  const optimizer = snapshotOptimizerModel(config.optimizer)
  const identity = externalOptimizerRunnerIdentity(config.runner, worker)
  const runner = {
    command: identity.command,
    args: identity.args,
    limits: identity.limits,
    env: removeCredentialEnvironment(config.runner?.env ?? {}),
  }
  return externalTextOptimizationMethod({
    ...config,
    searchLedger: undefined,
    name: 'skydiscover-fixed-strategy',
    source,
    evaluationId: contentHash({
      evaluator: config.evaluationId,
      iterations,
      ...(evaluationWorkers === 1 ? {} : { evaluationWorkers }),
      ...(sourceFormat === 'yaml' ? { sourceFormat } : {}),
      optimizer: {
        model: optimizer.model,
        callRef: optimizer.callRef,
        budget: optimizer.budget,
        servedModelPolicy: optimizer.servedModelPolicy ?? 'exact',
      },
      runner: identity,
    }),
    timeoutMs,
    resume: 'never',
    async run(context) {
      if (typeof context.seedCandidate !== 'string')
        throw new Error('SkyDiscover solution search requires one source string')
      const examples = [...context.trainSet, ...context.selectionSet].map(({ id }) => id)
      if (!examples.length) throw new Error('SkyDiscover requires train or selection cases')
      const effectiveWorkers = Math.min(evaluationWorkers, context.maxEvaluations, examples.length)
      const { storage } = context
      const executions = openExternalOptimizerExecutionLog({
        storage,
        path: join(context.artifactDir, 'model-executions.jsonl'),
      })
      const evaluations = openExternalOptimizerObservationLog({
        storage,
        path: join(context.artifactDir, 'observations.jsonl'),
      })
      const scored = new Map<string, Set<string>>()
      const callback = await startExternalOptimizerCallback({
        token: randomBytes(24).toString('hex'),
        maxEvaluations: context.maxEvaluations,
        evaluate: async (request, signal, measured) => {
          if (typeof request.candidate !== 'string') throw new Error('Expected one source string')
          const result = await context.evaluate(request, signal, measured)
          if (result.info.status === 'scored') {
            const cases = scored.get(request.candidate) ?? new Set<string>()
            cases.add(request.exampleId)
            scored.set(request.candidate, cases)
          }
          return result
        },
        answered: context.answered,
        observe: evaluations.observe,
        signal: context.signal,
      })
      let modelProxy: Awaited<ReturnType<typeof startExternalOptimizerModelProxy>> | undefined
      return runWithCleanup({
        label: context.name,
        run: async () => {
          modelProxy = await startExternalOptimizerModelProxy({
            ...optimizer,
            costLedger: context.cost,
            phase: 'search',
            actor: context.name,
            recordExecution: executions.observe,
            signal: context.signal,
          })
          const output = await runExternalOptimizerProcess<unknown>({
            label: context.name,
            tempPrefix: 'eval-skydiscover-',
            module: worker,
            runner,
            timeoutMs,
            ...optimizerProcessSignal(context.signal, modelProxy),
            input: {
              baseline: context.seedCandidate,
              sourceFormat,
              objective: context.objective,
              seed: context.seed,
              examples,
              iterations,
              evaluationWorkers: effectiveWorkers,
              evaluationUrl: callback.url,
              evaluationToken: callback.token,
              model: optimizer.model,
              modelUrl: modelProxy.baseUrl,
              modelToken: modelProxy.apiKey,
              maxOutputTokens: optimizer.budget.maxOutputTokensPerRequest,
              requestTimeout: Math.max(1, Math.ceil(timeoutMs / 1000)),
              expectedRevision: source.revision,
              outputDir: join(context.artifactDir, 'skydiscover'),
            },
          })
          modelProxy.assertExecutionComplete()
          const failures = modelProxy.failures()
          if (failures.length) throw new AggregateError(failures, 'SkyDiscover model calls failed')
          if (
            !isRecord(output) ||
            typeof output.candidate !== 'string' ||
            output.revision !== source.revision ||
            output.version !== source.version ||
            (sourceFormat === 'yaml' && output.sourceFormat !== sourceFormat)
          ) {
            throw new Error('SkyDiscover result lacks a candidate or the pinned worker identity')
          }
          if (effectiveWorkers > 1 && output.evaluationWorkers !== effectiveWorkers)
            throw new Error('SkyDiscover worker does not support the requested evaluationWorkers')
          if (scored.get(output.candidate)?.size !== examples.length)
            throw new Error('SkyDiscover selected a candidate without complete Eval scores')
          return {
            bestCandidate: output.candidate,
            resumed: false,
            observations: evaluations.summary(),
            modelExecution: {
              model: optimizer.model,
              callRef: optimizer.callRef,
              log: executions.summary(),
            },
            costAccounting: { kind: 'metered' as const },
          }
        },
        cleanup: () =>
          closeExternalOptimizerResources({
            label: context.name,
            callback,
            ...(modelProxy ? { modelProxy } : {}),
          }),
      })
    },
  })
}
