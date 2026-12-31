import { randomBytes } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { errorMessage } from '../errors'
import { contentHash } from '../verdict-cache'
import { campaignSplitDigest } from './coverage'
import {
  assertExternalOptimizerCompletionCount,
  assertPriorExternalOptimizerUsage,
  priorExternalOptimizerUsageIsComplete,
} from './external-optimizer-accounting'
import type { ExternalOptimizerEvaluationObservation } from './external-optimizer-contracts'
import {
  openExternalOptimizerExecutionLog,
  openExternalOptimizerObservationLog,
  readExternalOptimizerObservationArtifact,
} from './external-optimizer-observations'
import {
  closeExternalOptimizerResources,
  type ExternalOptimizerModelProxy,
  optimizerProcessSignal,
  removeCredentialEnvironment,
  resolveExternalOptimizerCallbackLimits,
  runExternalOptimizerProcess,
  runWithCleanup,
  startExternalOptimizerCallback,
  startExternalOptimizerModelProxy,
} from './external-optimizer-process'
import {
  externalOptimizerCompatibleRunKey,
  externalOptimizerRunKey,
  openExternalOptimizerRunBudget,
} from './external-optimizer-run-budget'
import { externalOptimizerRunnerIdentity, snapshotJson } from './external-optimizer-run-config'
import {
  assertExternalOptimizerRunBinding,
  inspectExternalOptimizerRuntime,
  observedExternalOptimizerRuntime,
} from './external-optimizer-runtime'
import {
  createExternalTextEvaluator,
  decodeExternalTextCandidate,
  describeExternalScenario,
  type ExternalOptimizationExample,
  type ExternalTextEvaluationResponse,
  encodeExternalTextCandidate,
  mapExternalScenarios,
} from './external-text-optimization'
import { readGepaCandidatePopulationArtifact } from './gepa-candidate-population'
import {
  assertGepaComponentRecipe,
  GEPA_DEFAULT_MAX_CANDIDATE_CHARS,
  GEPA_DEFAULT_MAX_EVIDENCE_CHARS,
  GEPA_DEFAULT_TIMEOUT_MS,
  gepaRecipeEvaluationLimit,
  gepaRecipeHasAgentCliEngine,
  gepaRecipeSupportsResume,
} from './gepa-optimization-config'
import type { GepaOptimizationMethodConfig, GepaRunnerCommand } from './gepa-optimization-method'
import { assertGepaBridgeOutput, type GepaBridgeOutput } from './gepa-optimization-result'
import { type GepaFinishedRun, openGepaRunAttempts } from './gepa-run-attempts'
import { assertGepaSearchLedger, recordGepaSearch } from './gepa-search-import'
import {
  type GepaSelectionEvidence,
  gepaEarlierEvaluations,
  gepaKeepsBaseline,
  gepaSelectionEvidence,
  gepaSelectionWarnings,
} from './gepa-selection-evidence'
import {
  combineComparisonCosts,
  costFromLedgerSummary,
  optimizationTokenUsageFromSummary,
} from './optimization-cost'
import type {
  OptimizationMethodInput,
  OptimizationMethodProvenance,
  OptimizationMethodResult,
} from './optimization-method'
import type { OpenAICompatibleOptimizerModel } from './optimizer-model'
import type { SearchAttemptAccounting } from './search-ledger'
import { fsCampaignStorage } from './storage'
import type { MutableSurface, Scenario } from './types'

function anthropicShimEnvironment(
  proxy: Pick<ExternalOptimizerModelProxy, 'baseUrl' | 'apiKey'>,
  optimizer: OpenAICompatibleOptimizerModel,
): Record<string, string> {
  return {
    // The Anthropic SDK appends /v1/messages itself; inject the origin.
    ANTHROPIC_BASE_URL: new URL(proxy.baseUrl).origin,
    ANTHROPIC_AUTH_TOKEN: proxy.apiKey,
    ANTHROPIC_MODEL: optimizer.model,
    // Background haiku-class calls must carry the one admitted model id.
    ANTHROPIC_SMALL_FAST_MODEL: optimizer.model,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    // The proxy refuses thinking requests; adaptive thinking stays off.
    CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING: '1',
    // Align the CLI's requested max_tokens with the per-request cap. The
    // engines only setdefault this variable, so the injected value wins.
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(
      Math.min(optimizer.budget.maxOutputTokensPerRequest, 64_000),
    ),
    // The synthesized SSE sends its first byte after the owner call
    // completes; keep the CLI deadline above the proxy's request deadline.
    API_TIMEOUT_MS: String((optimizer.budget.requestTimeoutMs ?? 300_000) + 60_000),
  }
}

/** Spend the optimizer booked to its own candidate generation. Unknown stays
 *  unknown: the bridge reports proposer cost only when the engine measured it. */
function optimizerAccounting(
  tokenUsage: { inputTokens?: number; outputTokens?: number } | undefined,
  proposerCostUsd: number | undefined,
): SearchAttemptAccounting {
  return {
    tokens:
      tokenUsage?.inputTokens === undefined || tokenUsage.outputTokens === undefined
        ? { status: 'unknown', reason: 'the optimizer bridge reported no token usage' }
        : {
            status: 'known',
            inputTokens: tokenUsage.inputTokens,
            outputTokens: tokenUsage.outputTokens,
            cachedTokens: 0,
          },
    cost:
      proposerCostUsd === undefined
        ? {
            status: 'unknown',
            knownLowerBoundUsd: 0,
            reason: 'the optimizer bridge reported no proposer cost',
          }
        : { status: 'known', usd: proposerCostUsd, source: 'provider' },
  }
}

/** What the GEPA run key is hashed over; fields added later join only when enabled so earlier run keys keep their identity. */
function gepaRunMaterial<TScenario extends Scenario, TArtifact>(
  config: GepaOptimizationMethodConfig<TScenario, TArtifact>,
  input: OptimizationMethodInput<TScenario, TArtifact>,
  parts: {
    name: string
    runtimeIdentity: Awaited<ReturnType<typeof inspectExternalOptimizerRuntime>>
    bridgeRunner: GepaOptimizationMethodConfig<TScenario, TArtifact>['runner']
    seedCandidate: ReturnType<typeof encodeExternalTextCandidate>
    trainSet: readonly ExternalOptimizationExample[]
    selectionSet: readonly ExternalOptimizationExample[]
    maxCandidateChars: number
    maxPopulationCandidates: number
    maxEvidenceChars: number
  },
) {
  const {
    name,
    runtimeIdentity,
    bridgeRunner,
    seedCandidate,
    trainSet,
    selectionSet,
    maxCandidateChars,
    maxPopulationCandidates,
    maxEvidenceChars,
  } = parts
  return {
    optimizer: 'gepa',
    runtime: runtimeIdentity,
    method: name,
    evaluationId: config.evaluationId,
    dispatchRef: input.runOptions.dispatchRef ?? null,
    seed: input.seed,
    recipe: snapshotJson(config.recipe, 'GEPA run settings'),
    engineModules: config.engineModules ?? [],
    objective: config.objective,
    background: config.background ?? '',
    seedCandidate,
    trainSet,
    selectionSet,
    // `trainSet` holds what the optimizer sees of a scenario, which may be its id alone.
    trainSplit: campaignSplitDigest(input.trainScenarios, input.runOptions.reps ?? 1),
    selectionSplit:
      input.selectionScenarios.length > 0
        ? campaignSplitDigest(input.selectionScenarios, input.runOptions.reps ?? 1)
        : null,
    maxCandidateChars,
    maxPopulationCandidates,
    maxEvidenceChars,
    ...(config.contrastiveEvidence ? { contrastiveEvidence: config.contrastiveEvidence } : {}),
    evaluationCallbackLimits: resolveExternalOptimizerCallbackLimits(
      config.evaluationCallbackLimits,
    ),
    optimizerModel: config.optimizer
      ? {
          model: config.optimizer.model,
          callRef: config.optimizer.callRef,
          budget: config.optimizer.budget,
          // Included only when enabled so pre-existing run keys keep
          // their identity.
          ...(config.optimizer.anthropicEndpoint === true ? { anthropicEndpoint: true } : {}),
        }
      : null,
    runner: externalOptimizerRunnerIdentity(bridgeRunner, 'agent_eval_rpc.gepa_bridge'),
    trustResumeState: config.trustResumeState === true,
  }
}

/** Starts the callback server the GEPA bridge calls back into: evaluations are counted against the run budget and observed into the log. */
async function startGepaCallback<TScenario extends Scenario, TArtifact>(
  config: GepaOptimizationMethodConfig<TScenario, TArtifact>,
  input: OptimizationMethodInput<TScenario, TArtifact>,
  parts: {
    runDir: string
    runId: string
    runBudget: ReturnType<typeof openExternalOptimizerRunBudget>
    observationLog: ReturnType<typeof openExternalOptimizerObservationLog>
    evaluationLimit: number
    maxCandidateChars: number
    maxEvidenceChars: number
  },
) {
  const {
    runDir,
    runId,
    runBudget,
    observationLog,
    evaluationLimit,
    maxCandidateChars,
    maxEvidenceChars,
  } = parts
  const signal = input.runOptions.signal
  const scenarioById = mapExternalScenarios(
    input.trainScenarios,
    input.selectionScenarios,
    'GEPA bridge',
  )
  const evaluate = createExternalTextEvaluator({
    input,
    label: 'GEPA bridge',
    runDir,
    compatibleRunId: runId,
    costPhase: 'gepa.external-evaluation',
    costTags: runBudget.attemptTags,
    costLedger: input.costLedger,
    scenarioById,
    maxCandidateChars,
    maxEvidenceChars,
    describeArtifact: config.describeArtifact,
    contrastiveEvidence: config.contrastiveEvidence,
  })
  let attemptEvaluationCount = 0
  return startExternalOptimizerCallback({
    token: randomBytes(32).toString('hex'),
    maxEvaluations: evaluationLimit,
    acceptEvaluation: () => {
      const accepted = runBudget.acceptEvaluation()
      if (accepted === undefined) return undefined
      attemptEvaluationCount += 1
      return attemptEvaluationCount
    },
    evaluate: async (...request) => gepaSideInfo(await evaluate(...request)),
    answered: evaluate.answered,
    observe: observationLog.observe,
    ...(config.evaluationCallbackLimits ? { limits: config.evaluationCallbackLimits } : {}),
    ...(signal ? { signal } : {}),
  })
}

/**
 * GEPA reads `<component>_specific_info` only while it revises that component, merged over the
 * fields every component's revision reads.
 */
function gepaSideInfo({ score, info }: ExternalTextEvaluationResponse) {
  const { componentEvidence = {}, ...shared } = info
  return {
    score,
    info: {
      ...shared,
      ...Object.fromEntries(
        Object.entries(componentEvidence).map(([name, evidence]) => [
          `${name}_specific_info`,
          { componentEvidence: evidence },
        ]),
      ),
    },
  }
}

/** The settled inputs of one GEPA run: its identity, budget and earlier attempts. */
export async function prepareGepaRun<TScenario extends Scenario, TArtifact>(
  config: GepaOptimizationMethodConfig<TScenario, TArtifact>,
  input: OptimizationMethodInput<TScenario, TArtifact>,
  name: string,
) {
  const signal = input.runOptions.signal
  signal?.throwIfAborted()
  if (typeof input.baselineSurface !== 'string' && input.baselineSurface.kind !== 'components') {
    throw new Error(`${name}: GEPA bridge supports text and component surfaces`)
  }
  const contrastiveEvidence = config.contrastiveEvidence
  if (contrastiveEvidence) {
    if ((input.runOptions.reps ?? 1) < 2) {
      throw new Error(`${name}: contrastiveEvidence requires at least two replicates`)
    }
    const judge = input.judges.find(
      ({ name: judgeName }) => judgeName === contrastiveEvidence.judge,
    )
    if (!judge?.dimensions.some(({ key }) => key === contrastiveEvidence.dimension)) {
      throw new Error(`${name}: contrastiveEvidence refers to an unconfigured judge or dimension`)
    }
  }
  const expectsComponents = typeof input.baselineSurface !== 'string'
  if (expectsComponents) {
    assertGepaComponentRecipe(config.recipe, name)
  }

  const started = Date.now()
  const maxCandidateChars = config.maxCandidateChars ?? GEPA_DEFAULT_MAX_CANDIDATE_CHARS
  const maxEvidenceChars = config.maxEvidenceChars ?? GEPA_DEFAULT_MAX_EVIDENCE_CHARS
  const timeoutMs = config.timeoutMs ?? GEPA_DEFAULT_TIMEOUT_MS
  const storage = input.runOptions.storage ?? fsCampaignStorage()
  const runDir = `${input.runDir}/gepa`
  storage.ensureDir(runDir)
  const costLedger = input.costLedger
  const attemptId = randomBytes(16).toString('hex')
  const resume = config.resume ?? 'never'
  const bridgeRunner =
    config.optimizer && config.runner
      ? {
          ...config.runner,
          env: removeCredentialEnvironment(config.runner.env ?? {}),
        }
      : config.runner
  const runtimeIdentity = await inspectExternalOptimizerRuntime({
    label: name,
    package: 'gepa',
    module: 'agent_eval_rpc.gepa_bridge',
    engineModules: config.engineModules,
    ...(bridgeRunner ? { runner: bridgeRunner } : {}),
    timeoutMs,
    ...(signal ? { signal } : {}),
  })
  const seedCandidate = encodeExternalTextCandidate(input.baselineSurface)
  const trainSet = input.trainScenarios.map((scenario) =>
    describeExternalScenario(scenario, 'GEPA', maxEvidenceChars, config.describeScenario),
  )
  const selectionSet = input.selectionScenarios.map((scenario) =>
    describeExternalScenario(scenario, 'GEPA', maxEvidenceChars, config.describeScenario),
  )
  const evaluationLimit = gepaRecipeEvaluationLimit(config.recipe, input.selectionScenarios.length)
  const maxPopulationCandidates = Math.min(Number.MAX_SAFE_INTEGER, evaluationLimit + 1)
  const populationScenarioIds = (selectionSet.length > 0 ? selectionSet : trainSet).map(
    (scenario) => scenario.id,
  )
  const runMaterial = gepaRunMaterial(config, input, {
    name,
    runtimeIdentity,
    bridgeRunner,
    seedCandidate,
    trainSet,
    selectionSet,
    maxCandidateChars,
    maxPopulationCandidates,
    maxEvidenceChars,
  })
  const compatibleRunId = externalOptimizerCompatibleRunKey(runMaterial)
  const resumable = resume !== 'never' && gepaRecipeSupportsResume(config.recipe)
  const runId = externalOptimizerRunKey({
    material: runMaterial,
    attemptId,
    resumeEnabled: resumable,
  })
  const runBudget = openExternalOptimizerRunBudget({
    storage,
    runDir,
    runKey: runId,
    attemptId,
    maxEvaluations: evaluationLimit,
  })
  const observationPath = (attempt: string) => `${runDir}/observations-${attempt}.jsonl`
  const attempts = resumable
    ? openGepaRunAttempts({ storage, runDir, runId, observationPath })
    : undefined

  return {
    signal,
    expectsComponents,
    started,
    maxCandidateChars,
    maxEvidenceChars,
    timeoutMs,
    storage,
    runDir,
    costLedger,
    attemptId,
    resume,
    bridgeRunner,
    runtimeIdentity,
    seedCandidate,
    trainSet,
    selectionSet,
    evaluationLimit,
    maxPopulationCandidates,
    populationScenarioIds,
    compatibleRunId,
    runId,
    runBudget,
    observationPath,
    attempts,
    name,
    config,
    input,
  }
}

export type GepaPreparedRun<TScenario extends Scenario, TArtifact> = Awaited<
  ReturnType<typeof prepareGepaRun<TScenario, TArtifact>>
>

/** Start one attempt of an unfinished run: its logs, its callback, and what came before. */
export async function startGepaAttempt<TScenario extends Scenario, TArtifact>(
  run: GepaPreparedRun<TScenario, TArtifact>,
) {
  const { storage, runDir, runId, runBudget, attemptId, config, input } = run
  const { evaluationLimit, maxCandidateChars, maxEvidenceChars } = run
  const attempt = run.attempts?.join(attemptId)
  const observationLog = openExternalOptimizerObservationLog({
    storage,
    path: run.observationPath(attemptId),
  })
  const executionLog = config.optimizer
    ? openExternalOptimizerExecutionLog({
        storage,
        path: `${runDir}/model-executions-${attemptId}.jsonl`,
      })
    : undefined
  const callback = await startGepaCallback(config, input, {
    runDir,
    runId,
    runBudget,
    observationLog,
    evaluationLimit,
    maxCandidateChars,
    maxEvidenceChars,
  })
  return {
    ...run,
    earlierObservations: attempt?.earlierObservations ?? [],
    observationLog,
    executionLog,
    callback,
    /** Save the result of a resumable run, so that no later call measures again. */
    finish: (finished: GepaFinishedRun) => attempt?.finish(finished),
  }
}

export type GepaRun<TScenario extends Scenario, TArtifact> = Awaited<
  ReturnType<typeof startGepaAttempt<TScenario, TArtifact>>
>

/** Start the optimizer model proxy when one is configured, run the GEPA bridge, and release the resources either way. */
export async function runBridge<TScenario extends Scenario, TArtifact>(
  ctx: GepaRun<TScenario, TArtifact>,
) {
  const {
    signal,
    maxCandidateChars,
    maxEvidenceChars,
    timeoutMs,
    runDir,
    costLedger,
    attemptId,
    resume,
    bridgeRunner,
    runtimeIdentity,
    seedCandidate,
    trainSet,
    selectionSet,
    maxPopulationCandidates,
    populationScenarioIds,
    compatibleRunId,
    runId,
    runBudget,
    earlierObservations,
    evaluationLimit,
    executionLog,
    callback,
    name,
    config,
    input,
  } = ctx
  const earlierEvaluations = gepaEarlierEvaluations(earlierObservations, populationScenarioIds)
  const runnerEnv = bridgeRunner?.env ?? {}
  let modelProxy: ExternalOptimizerModelProxy | undefined
  // Injected at spawn time only, after the run keys are computed, so the
  // per-run port and ephemeral token never enter run identity.
  const bridgeRunnerForSpawn = (): GepaRunnerCommand | undefined => {
    if (!modelProxy) return bridgeRunner
    const anthropicChildEnv =
      config.optimizer?.anthropicEndpoint === true && gepaRecipeHasAgentCliEngine(config.recipe)
        ? anthropicShimEnvironment(modelProxy, config.optimizer)
        : undefined
    if (!bridgeRunner && !anthropicChildEnv) return bridgeRunner
    return {
      ...(bridgeRunner ?? {}),
      env: {
        ...removeCredentialEnvironment(runnerEnv),
        ...(anthropicChildEnv ?? {}),
      },
    }
  }
  const closeResources = () =>
    closeExternalOptimizerResources({
      label: name,
      callback,
      ...(modelProxy ? { modelProxy } : {}),
    })
  const { result, outputDir } = await runWithCleanup({
    label: `${name} optimizer resources`,
    run: async () => {
      if (config.optimizer) {
        const priorOptimizerUsage = costLedger.summary({
          phase: 'gepa.optimizer-model',
          tags: runBudget.runTags,
        })
        assertPriorExternalOptimizerUsage(priorOptimizerUsage, config.optimizer.budget, name)
        modelProxy = await startExternalOptimizerModelProxy({
          call: config.optimizer.call,
          callRef: config.optimizer.callRef,
          recordExecution: executionLog!.observe,
          model: config.optimizer.model,
          budget: config.optimizer.budget,
          ...(config.optimizer.servedModelPolicy
            ? { servedModelPolicy: config.optimizer.servedModelPolicy }
            : {}),
          ...(config.optimizer.anthropicEndpoint === true ? { anthropicEndpoint: true } : {}),
          costLedger,
          phase: 'gepa.optimizer-model',
          actor: name,
          tags: { ...runBudget.attemptTags },
          initialUsage: {
            requests: priorOptimizerUsage.totalCalls,
            ...(priorOptimizerUsage.costProvenance.kind === 'uncaptured'
              ? {}
              : { costUsd: priorOptimizerUsage.totalCostUsd }),
          },
          ...(signal ? { signal } : {}),
        })
      }
      const outputDir = `${runDir}/external`
      await mkdir(outputDir, { recursive: true })
      const result = await runExternalOptimizerProcess<GepaBridgeOutput>({
        label: 'GEPA bridge',
        tempPrefix: 'agent-eval-gepa-',
        module: 'agent_eval_rpc.gepa_bridge',
        input: {
          attemptId,
          compatibleRunId,
          runId,
          runtimeIdentity,
          resume,
          trustedResumeState: config.trustResumeState === true,
          remainingEvaluations: Math.max(0, evaluationLimit - runBudget.acceptedEvaluations()),
          ...(earlierEvaluations.length > 0 ? { earlierEvaluations } : {}),
          evaluationId: config.evaluationId,
          seed: input.seed,
          callbackUrl: callback.url,
          callbackToken: callback.token,
          timeoutMs,
          engineModules: config.engineModules ?? [],
          recipe: config.recipe,
          objective: config.objective,
          ...(config.background ? { background: config.background } : {}),
          seedCandidate,
          trainSet,
          selectionSet,
          maxCandidateChars,
          maxPopulationCandidates,
          maxEvidenceChars,
          outputDir,
          ...(modelProxy && config.optimizer
            ? {
                modelProxy: {
                  baseUrl: modelProxy.baseUrl,
                  apiKey: modelProxy.apiKey,
                  model: config.optimizer.model,
                  budget: config.optimizer.budget,
                  ...(config.optimizer.anthropicEndpoint === true
                    ? { anthropicEndpoint: true }
                    : {}),
                },
              }
            : {}),
        },
        runner: bridgeRunnerForSpawn(),
        timeoutMs,
        ...optimizerProcessSignal(signal, modelProxy),
      })
      return { result, outputDir }
    },
    cleanup: closeResources,
  })
  return { result, outputDir, modelProxy }
}

/**
 * Keep the bridge's selection before any check can throw. The bridge writes its
 * output to a temporary directory that is removed on return, so without this
 * copy a failed check discards the search's pick with it.
 */
export function persistGepaSelection<TScenario extends Scenario, TArtifact>(
  ctx: GepaRun<TScenario, TArtifact>,
  result: GepaBridgeOutput,
  outputDir: string,
): string {
  const path = `${outputDir}/selection-${ctx.attemptId}.json`
  ctx.storage.write(path, `${JSON.stringify(result, null, 1)}\n`, { durable: true })
  return path
}

/** Check the bridge output against the run it was started for, and return the candidate population it reports. */
export function verifyBridgeResult<TScenario extends Scenario, TArtifact>(
  ctx: GepaRun<TScenario, TArtifact>,
  result: GepaBridgeOutput,
): ReturnType<typeof readGepaCandidatePopulationArtifact> | null {
  const {
    signal,
    expectsComponents,
    maxCandidateChars,
    storage,
    resume,
    runtimeIdentity,
    evaluationLimit,
    maxPopulationCandidates,
    populationScenarioIds,
    compatibleRunId,
    runId,
    callback,
    name,
    config,
  } = ctx
  signal?.throwIfAborted()
  assertGepaBridgeOutput(
    result,
    name,
    maxCandidateChars,
    config.recipe.kind,
    evaluationLimit,
    maxPopulationCandidates,
    populationScenarioIds,
    expectsComponents,
    config.recipe.kind === 'engine' && config.recipe.run.engine === 'gepa',
  )
  assertExternalOptimizerRunBinding({
    label: name,
    runtime: runtimeIdentity,
    returnedSource: result.upstream,
    compatibleRunId,
    runId,
    returnedRunId: result.runId,
    resume,
    resumed: result.resumed,
  })
  if (callback.evaluations() !== result.totalEvaluations) {
    throw new Error(
      `${name}: GEPA reported ${result.totalEvaluations} evaluations but the callback received ${callback.evaluations()}`,
    )
  }
  const population = result.candidatePopulation
    ? readGepaCandidatePopulationArtifact({ summary: result.candidatePopulation, storage })
    : null
  if (population) {
    const selected = population.candidates[population.bestIndex]
    const selectedHash = contentHash({
      kind: 'external-text-candidate',
      candidate: result.bestCandidate,
    })
    if (selected?.candidateHash !== selectedHash) {
      throw new Error(`${name}: GEPA candidate population identifies a different winner`)
    }
  }
  return population
}

/**
 * What the run returns: GEPA's choice, or the baseline when that choice is measurably worse. A
 * resumed run judges by the measurements of all its attempts.
 */
export function gepaSelection<TScenario extends Scenario, TArtifact>(
  ctx: GepaRun<TScenario, TArtifact>,
  result: GepaBridgeOutput,
  population: ReturnType<typeof verifyBridgeResult>,
): { evidence: GepaSelectionEvidence | undefined; winner: MutableSurface } {
  const evidence = population
    ? gepaSelectionEvidence(
        population,
        contentHash({ kind: 'external-text-candidate', candidate: ctx.seedCandidate }),
        gepaObservations(ctx),
      )
    : undefined
  const winner = gepaKeepsBaseline(evidence) ? ctx.seedCandidate : result.bestCandidate
  return { evidence, winner: decodeExternalTextCandidate(winner) }
}

/** What the search ledger says the proposer spent. The bridge counts its own attempt only. */
export function gepaGenerationAccounting<TScenario extends Scenario, TArtifact>(
  ctx: GepaRun<TScenario, TArtifact>,
  result: GepaBridgeOutput,
): SearchAttemptAccounting {
  if (!result.resumed && ctx.earlierObservations.length === 0) {
    return optimizerAccounting(result.tokenUsage, result.proposerCostUsd)
  }
  const reason = 'the optimizer bridge counts only the last attempt of a resumed run'
  return {
    tokens: { status: 'unknown', reason },
    cost: { status: 'unknown', knownLowerBoundUsd: result.proposerCostUsd ?? 0, reason },
  }
}

/** What this attempt and the run's earlier ones observed, oldest first. */
export function gepaObservations<TScenario extends Scenario, TArtifact>(
  ctx: GepaRun<TScenario, TArtifact>,
): ExternalOptimizerEvaluationObservation[] {
  const own = readExternalOptimizerObservationArtifact({
    summary: ctx.observationLog.summary(),
    storage: ctx.storage,
  })
  return [...ctx.earlierObservations, ...own.observations]
}

function gepaSearchOpening<TScenario extends Scenario, TArtifact>(
  run: GepaPreparedRun<TScenario, TArtifact>,
  searchLedger: NonNullable<GepaOptimizationMethodConfig<TScenario, TArtifact>['searchLedger']>,
) {
  const { storage, runDir, evaluationLimit, runId, name, input } = run
  return {
    name,
    path: searchLedger.path ?? `${runDir}/search-ledger.jsonl`,
    searchId: runId,
    identity: searchLedger.identity,
    storage,
    seed: input.seed,
    baselineSurface: input.baselineSurface,
    trainScenarios: input.trainScenarios,
    selectionScenarios: input.selectionScenarios,
    evaluationLimit,
    repsPerEvaluation: input.runOptions.reps ?? 1,
  }
}

/** Refuse a run whose search ledger could not take its history, before it spends anything. */
export async function assertGepaSearchHistory<TScenario extends Scenario, TArtifact>(
  run: GepaPreparedRun<TScenario, TArtifact>,
): Promise<void> {
  const { searchLedger } = run.config
  if (searchLedger) await assertGepaSearchLedger(gepaSearchOpening(run, searchLedger))
}

/**
 * The method result of a finished run, with its search recorded when a ledger is configured.
 * Every recipe records its search. One whose engines keep no population enters its candidates
 * with `unknown` edges, as SkillOpt's. Repeating it for the same run adds nothing to the ledger.
 */
export async function recordGepaSearchHistory<TScenario extends Scenario, TArtifact>(
  run: GepaPreparedRun<TScenario, TArtifact>,
  { outcome, generationAccounting }: GepaFinishedRun,
  observations: ExternalOptimizerEvaluationObservation[],
): Promise<OptimizationMethodResult> {
  const { searchLedger } = run.config
  if (!searchLedger) return outcome
  const summary = outcome.provenance?.gepaCandidatePopulation
  const population = summary
    ? readGepaCandidatePopulationArtifact({ summary, storage: run.storage })
    : null
  const selected = outcome.winnerSurface
  const searchHistory = await recordGepaSearch({
    ...gepaSearchOpening(run, searchLedger),
    ...(population ? { population, selected } : { population: null, selected }),
    observations: { observations },
    generationAccounting,
  })
  return { ...outcome, searchHistory }
}

/** Evaluation and optimizer-model cost, with the proxy's completeness checks. */
export function gepaCosts<TScenario extends Scenario, TArtifact>(
  ctx: GepaRun<TScenario, TArtifact>,
  result: GepaBridgeOutput,
  modelProxy: ExternalOptimizerModelProxy | undefined,
) {
  const { costLedger, runtimeIdentity, runBudget } = ctx
  const evaluationCost = costFromLedgerSummary(
    costLedger.summary({
      phase: 'gepa.external-evaluation',
      tags: runBudget.runTags,
    }),
  )
  const optimizerSummary = costLedger.summary({
    phase: 'gepa.optimizer-model',
    tags: runBudget.runTags,
  })
  const optimizerReceipts = costLedger.list({
    phase: 'gepa.optimizer-model',
    tags: runBudget.runTags,
  })
  const optimizerCost = costFromLedgerSummary(optimizerSummary)
  const reportedProposerCost = result.proposerCostUsd ?? 0
  const usageFailures = modelProxy ? gepaUsageCheck(ctx, result, modelProxy) : []
  const tokenUsage = modelProxy
    ? optimizationTokenUsageFromSummary(optimizerSummary, optimizerReceipts)
    : undefined
  const runtime = observedExternalOptimizerRuntime(runtimeIdentity)
  const combinedCost = modelProxy
    ? combineComparisonCosts([
        { label: 'evaluation', cost: evaluationCost },
        { label: 'optimizer model', cost: optimizerCost },
      ])
    : undefined
  // A failed usage check leaves the spend unproven, not the search: the pick
  // stands and the cost reports itself incomplete.
  const meteredCost =
    combinedCost && usageFailures.length > 0
      ? {
          ...combinedCost,
          accountingComplete: false,
          incompleteReasons: [
            ...combinedCost.incompleteReasons,
            ...usageFailures.map((failure) => `usage check failed: ${failure}`),
          ],
        }
      : combinedCost
  const externalTotalCostUsd = evaluationCost.totalCostUsd + reportedProposerCost
  return { evaluationCost, tokenUsage, runtime, meteredCost, externalTotalCostUsd }
}

/**
 * The proxy's completeness checks against the bridge's own counts. Each failure
 * is returned, never thrown: by now the search has finished and its selection
 * is persisted, so a count disagreement marks the spend unproven instead.
 */
function gepaUsageCheck<TScenario extends Scenario, TArtifact>(
  ctx: GepaRun<TScenario, TArtifact>,
  result: GepaBridgeOutput,
  modelProxy: ExternalOptimizerModelProxy,
): string[] {
  const { costLedger, runBudget, name, config } = ctx
  const failures: string[] = []
  const check = (assertion: () => void) => {
    try {
      assertion()
    } catch (error) {
      failures.push(errorMessage(error))
    }
  }
  check(() => modelProxy.assertExecutionComplete())
  // The bridge's httpx hooks observe exactly the reflection (OpenAI-wire)
  // traffic. Anthropic-wire calls come from the claude CLI, which cannot
  // self-report counts; their receipts are cross-checked below.
  const wires = modelProxy.wireUsage()
  check(() =>
    assertExternalOptimizerCompletionCount(
      result.tokenUsage,
      wires.openai.requestAttempts,
      wires.openai.successfulCompletions,
      name,
      'GEPA',
      wires.openai.refusedRequests,
    ),
  )
  if (config.optimizer?.anthropicEndpoint === true) {
    const anthropicReceipts = costLedger.list({
      phase: 'gepa.optimizer-model',
      tags: { ...runBudget.attemptTags, wire: 'anthropic' },
    })
    if (anthropicReceipts.length !== wires.anthropic.requestAttempts) {
      failures.push(
        `${name}: the Anthropic endpoint admitted ${wires.anthropic.requestAttempts} model calls but the ledger holds ${anthropicReceipts.length} receipts`,
      )
    }
  }
  return failures
}

/**
 * How GEPA's own evaluation total differs from the evaluations this attempt was
 * charged. The published package also counts answers it got for free, which this
 * side counted too; nothing measures any other cause, so none is claimed.
 */
function evaluationCountGap(
  upstream: number | undefined,
  charged: number,
  reused: number,
): OptimizationMethodProvenance['evaluationCountGap'] {
  if (upstream === undefined || upstream === charged) return undefined
  const evaluations = upstream - charged
  const explained = evaluations === reused
  return {
    evaluations,
    explained,
    reason: explained
      ? `GEPA also counts the ${reused} repeated evaluation(s) that were answered for free`
      : `unexplained: GEPA counted ${upstream} evaluations, but this run was charged ${charged} and answered ${reused} for free`,
  }
}

/**
 * Whether the same call can still go on: only an outage of the model ended the search. With a
 * failed call of unknown usage the next attempt would be refused, so then the run is finished.
 */
function gepaCanGoOn<TScenario extends Scenario, TArtifact>(
  ctx: GepaRun<TScenario, TArtifact>,
  result: GepaBridgeOutput,
): boolean {
  const { attempts, config, costLedger, runBudget } = ctx
  if (!attempts || !config.optimizer || !result.failedCallsAtStop) return false
  const usage = costLedger.summary({
    phase: 'gepa.optimizer-model',
    tags: runBudget.runTags,
  })
  return priorExternalOptimizerUsageIsComplete(usage, config.optimizer.budget)
}

/** The method result: the winning surface, its cost and the provenance of the run. */
export function buildGepaOutcome<TScenario extends Scenario, TArtifact>(
  ctx: GepaRun<TScenario, TArtifact>,
  result: GepaBridgeOutput,
  outputDir: string,
  selection: ReturnType<typeof gepaSelection>,
  modelProxy: ExternalOptimizerModelProxy | undefined,
  costs: ReturnType<typeof gepaCosts<TScenario, TArtifact>>,
): OptimizationMethodResult {
  const { started, compatibleRunId, runId, runBudget, observationLog, executionLog, config } = ctx
  const { callback } = ctx
  const observations = observationLog.summary()
  const countGap = evaluationCountGap(
    result.upstreamReportedEvaluations,
    callback.evaluations(),
    callback.reusedEvaluations(),
  )
  const { evidence: selectionEvidence, winner } = selection
  const attempts = modelProxy?.requestAttempts() ?? 0
  const proposals = modelProxy?.successfulCompletions() ?? 0
  const failedModelCalls = result.failedCallsAtStop
  const canGoOn = gepaCanGoOn(ctx, result)
  const warnings = [
    ...(result.warnings ?? []),
    ...(countGap && !countGap.explained ? [countGap.reason] : []),
    ...(attempts > proposals
      ? [
          `${attempts - proposals} of ${attempts} optimizer model call(s) gave no usable reply; the first: ${modelProxy?.firstUnusableReply() ?? 'the provider answered with an error status'}`,
        ]
      : []),
    ...(ctx.attempts && failedModelCalls
      ? [
          `an outage of the optimizer model ended the search after ${failedModelCalls} failed calls in a row. ${
            canGoOn
              ? 'The run is not finished, and its search ledger is not written yet: make the same call again when the model answers'
              : 'The usage of a failed call is unknown, so the same call cannot go on: raise maxEvaluations, which starts a new run'
          }`,
        ]
      : []),
    ...(proposals > 0 && observations.submittedCandidates <= 1
      ? [
          `${proposals} optimizer model call(s) succeeded but no new candidate was ever scored; read GEPA's run log in artifactDir for why each proposal was dropped`,
        ]
      : []),
    ...gepaSelectionWarnings(selectionEvidence),
  ]
  const { evaluationCost, tokenUsage, runtime, meteredCost, externalTotalCostUsd } = costs
  return {
    winnerSurface: winner,
    cost: modelProxy
      ? meteredCost!
      : {
          totalCostUsd: externalTotalCostUsd,
          costProvenance:
            result.proposerCostAccounting === 'reported' &&
            evaluationCost.costProvenance.kind !== 'uncaptured'
              ? { kind: 'estimated', usd: externalTotalCostUsd }
              : { kind: 'uncaptured', usd: null },
          accountingComplete: false,
          incompleteReasons: [
            ...evaluationCost.incompleteReasons,
            result.proposerCostAccounting === 'reported'
              ? 'GEPA proposer cost is externally reported and has no agent-eval receipt'
              : 'GEPA proposer cost is unavailable',
            ...(result.resumed
              ? ['GEPA proposer cost before this resumed attempt is unavailable']
              : []),
          ],
        },
    durationMs: Date.now() - started,
    provenance: {
      ...runtime,
      ...(config.optimizer
        ? {
            optimizerModel: config.optimizer.model,
            optimizerCallRef: config.optimizer.callRef,
          }
        : {}),
      ...(modelProxy ? { optimizerModelRequests: modelProxy.wireUsage().openai } : {}),
      ...(modelProxy && config.optimizer?.anthropicEndpoint === true
        ? { anthropicEndpoint: modelProxy.wireUsage().anthropic }
        : {}),
      compatibleRunId,
      runId,
      resumed: result.resumed,
      seedApplied: result.seedApplied,
      evaluationCount: runBudget.acceptedEvaluations(),
      reusedEvaluationCount: callback.reusedEvaluations(),
      ...(result.upstreamReportedEvaluations !== undefined
        ? { upstreamReportedEvaluations: result.upstreamReportedEvaluations }
        : {}),
      ...(countGap ? { evaluationCountGap: countGap } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(canGoOn && failedModelCalls ? { unfinished: { failedModelCalls } } : {}),
      artifactDir: outputDir,
      ...(tokenUsage ? { tokenUsage } : {}),
      observations,
      ...(result.candidatePopulation
        ? { gepaCandidatePopulation: result.candidatePopulation }
        : {}),
      ...(selectionEvidence ? { gepaSelectionEvidence: selectionEvidence } : {}),
      ...(executionLog ? { modelExecutions: executionLog.summary() } : {}),
    },
  }
}
