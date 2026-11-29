import { isRecord } from '../llm-client/json'
import {
  assertJsonValue,
  assertNoCredentialValues,
  resolveExternalOptimizerCallbackLimits,
} from './external-optimizer-process'
import { snapshotExternalOptimizerRunner } from './external-optimizer-run-config'
import type {
  GepaAdaptiveEngineRun,
  GepaEngineOptions,
  GepaEngineRun,
  GepaOptimizationMethodConfig,
  GepaOptimizationRecipe,
} from './gepa-optimization-method'
import {
  assertOptimizerModel,
  type OpenAICompatibleOptimizerModel,
  snapshotOptimizerModel,
} from './optimizer-model'
import type { Scenario } from './types'

export const GEPA_DEFAULT_MAX_CANDIDATE_CHARS = 200_000
export const GEPA_DEFAULT_MAX_EVIDENCE_CHARS = 100_000
export const GEPA_DEFAULT_TIMEOUT_MS = 30 * 60 * 1000

/**
 * GEPA engines that drive a `claude` CLI subprocess. With
 * `optimizer.anthropicEndpoint: true` their model traffic is metered through
 * the loopback proxy's Anthropic route instead of being refused.
 */
const GEPA_AGENT_CLI_ENGINES: ReadonlySet<string> = new Set(['autoresearch', 'meta_harness'])

export function gepaRecipeHasAgentCliEngine(recipe: GepaOptimizationRecipe): boolean {
  return recipeEngineOptions(recipe).some((run) => GEPA_AGENT_CLI_ENGINES.has(run.engine))
}

const MAX_TIMER_DELAY_MS = 2_147_483_647

export function snapshotGepaOptimizationConfig<TScenario extends Scenario, TArtifact>(
  config: GepaOptimizationMethodConfig<TScenario, TArtifact>,
): GepaOptimizationMethodConfig<TScenario, TArtifact> {
  const runner = snapshotExternalOptimizerRunner(config.runner)
  return {
    ...config,
    recipe: structuredClone(config.recipe),
    ...(config.contrastiveEvidence
      ? { contrastiveEvidence: { ...config.contrastiveEvidence } }
      : {}),
    ...(config.engineModules ? { engineModules: [...config.engineModules] } : {}),
    ...(config.optimizer ? { optimizer: snapshotOptimizerModel(config.optimizer) } : {}),
    ...(config.evaluationCallbackLimits
      ? { evaluationCallbackLimits: { ...config.evaluationCallbackLimits } }
      : {}),
    ...(runner ? { runner } : {}),
  }
}

export function assertGepaOptimizationConfig<TScenario extends Scenario, TArtifact>(
  config: GepaOptimizationMethodConfig<TScenario, TArtifact>,
): void {
  if (
    typeof config.objective !== 'string' ||
    !config.objective.trim() ||
    config.objective.trim() !== config.objective
  ) {
    throw new Error('gepaOptimizationMethod: objective must be trimmed and non-empty')
  }
  if (
    typeof config.evaluationId !== 'string' ||
    !config.evaluationId.trim() ||
    config.evaluationId.trim() !== config.evaluationId
  ) {
    throw new Error('gepaOptimizationMethod: evaluationId must be trimmed and non-empty')
  }
  if (
    config.name !== undefined &&
    (typeof config.name !== 'string' || !config.name.trim() || config.name.trim() !== config.name)
  ) {
    throw new Error('gepaOptimizationMethod: name must be trimmed and non-empty')
  }
  if (
    config.background !== undefined &&
    (typeof config.background !== 'string' ||
      !config.background.trim() ||
      config.background.trim() !== config.background)
  ) {
    throw new Error('gepaOptimizationMethod: background must be trimmed and non-empty')
  }
  if (
    config.resume !== undefined &&
    config.resume !== 'never' &&
    config.resume !== 'if-compatible' &&
    config.resume !== 'required'
  ) {
    throw new Error(
      "gepaOptimizationMethod: resume must be 'never', 'if-compatible', or 'required'",
    )
  }
  if (config.trustResumeState !== undefined && typeof config.trustResumeState !== 'boolean') {
    throw new Error('gepaOptimizationMethod: trustResumeState must be a boolean')
  }
  assertRecipe(config.recipe)
  const contrast = config.contrastiveEvidence
  if (
    contrast !== undefined &&
    (!contrast ||
      typeof contrast.judge !== 'string' ||
      !contrast.judge.trim() ||
      contrast.judge.trim() !== contrast.judge ||
      typeof contrast.dimension !== 'string' ||
      !contrast.dimension.trim() ||
      contrast.dimension.trim() !== contrast.dimension ||
      !Number.isFinite(contrast.failureAtMost) ||
      !Number.isFinite(contrast.successAtLeast) ||
      contrast.failureAtMost >= contrast.successAtLeast)
  ) {
    throw new Error(
      'gepaOptimizationMethod: contrastiveEvidence requires a trimmed judge and dimension and strictly ordered finite thresholds',
    )
  }
  if (
    config.resume !== undefined &&
    config.resume !== 'never' &&
    gepaRecipeSupportsResume(config.recipe) &&
    config.trustResumeState !== true
  ) {
    throw new Error(
      'gepaOptimizationMethod: resumable GEPA pickle state requires trustResumeState: true',
    )
  }
  if (
    config.maxCandidateChars !== undefined &&
    (!Number.isSafeInteger(config.maxCandidateChars) || config.maxCandidateChars <= 0)
  ) {
    throw new Error('gepaOptimizationMethod: maxCandidateChars must be a positive safe integer')
  }
  if (
    config.maxEvidenceChars !== undefined &&
    (!Number.isSafeInteger(config.maxEvidenceChars) || config.maxEvidenceChars <= 0)
  ) {
    throw new Error('gepaOptimizationMethod: maxEvidenceChars must be a positive safe integer')
  }
  if (
    config.timeoutMs !== undefined &&
    (!Number.isSafeInteger(config.timeoutMs) ||
      config.timeoutMs <= 0 ||
      config.timeoutMs > MAX_TIMER_DELAY_MS)
  ) {
    throw new Error(`gepaOptimizationMethod: timeoutMs must be between 1 and ${MAX_TIMER_DELAY_MS}`)
  }
  const evidenceLimit = config.maxEvidenceChars ?? GEPA_DEFAULT_MAX_EVIDENCE_CHARS
  if (
    JSON.stringify(config.objective).length > evidenceLimit ||
    JSON.stringify(config.background ?? '').length > evidenceLimit
  ) {
    throw new Error(
      'gepaOptimizationMethod: objective and background must each fit maxEvidenceChars',
    )
  }
  assertEngineModules(config.engineModules)
  resolveExternalOptimizerCallbackLimits(
    config.evaluationCallbackLimits,
    'gepaOptimizationMethod: evaluationCallbackLimits',
  )
  if (config.optimizer !== undefined) {
    assertOptimizerModel(config.optimizer, 'gepaOptimizationMethod: optimizer')
    if (config.engineModules?.length) {
      throw new Error(
        'gepaOptimizationMethod: optimizer cannot be combined with engineModules because proxied reflection requires the built-in GEPA engine',
      )
    }
    assertProxiedGepaRecipe(config.recipe, config.optimizer)
  }
}

export function gepaRecipeSupportsResume(recipe: GepaOptimizationRecipe): boolean {
  return recipe.kind === 'engine' && recipe.run.engine === 'gepa'
}

export function gepaRecipeEvaluationLimit(
  recipe: GepaOptimizationRecipe,
  selectionScenarioCount: number,
): number {
  if (recipe.kind === 'adaptive-sequential') return recipe.maxEvaluations
  const runs =
    recipe.kind === 'engine'
      ? [recipe.run]
      : recipe.kind === 'sequential' || recipe.kind === 'best-of' || recipe.kind === 'vote'
        ? [...recipe.runs]
        : [...recipe.explore, recipe.continueWith]
  let total = 0
  for (const run of runs) {
    total = addEvaluationLimit(total, run.maxEvaluations)
  }
  if (recipe.kind === 'vote' && selectionScenarioCount > 0) {
    total = addEvaluationLimit(total, recipe.runs.length * selectionScenarioCount)
  }
  return total
}

export function assertGepaComponentRecipe(recipe: GepaOptimizationRecipe, name: string): void {
  const unsupported = recipeEngineOptions(recipe).find((run) => run.engine !== 'gepa')
  if (unsupported) {
    throw new Error(
      `${name}: component surfaces require GEPA's 'gepa' engine; '${unsupported.engine}' accepts one text candidate`,
    )
  }
}

export function defaultGepaMethodName(recipe: GepaOptimizationRecipe): string {
  if (recipe.kind === 'engine') return `gepa:${recipe.run.engine}`
  if (recipe.kind === 'omni') {
    return `gepa:omni:${recipe.continueWith.engine}`
  }
  return `gepa:${recipe.kind}`
}

function assertEngineModules(engineModules: readonly string[] | undefined): void {
  if (engineModules === undefined) return
  if (!Array.isArray(engineModules)) {
    throw new Error('gepaOptimizationMethod: engineModules must be an array')
  }
  const seen = new Set<string>()
  for (const module of engineModules) {
    if (
      typeof module !== 'string' ||
      !module ||
      !/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*$/.test(module)
    ) {
      throw new Error(
        'gepaOptimizationMethod: engineModules must contain public dotted Python module names',
      )
    }
    if (seen.has(module)) {
      throw new Error('gepaOptimizationMethod: engineModules must not contain duplicates')
    }
    seen.add(module)
  }
}

function assertRecipe(recipe: GepaOptimizationRecipe): void {
  if (!recipe || typeof recipe !== 'object') {
    throw new Error('gepaOptimizationMethod: recipe is required')
  }
  if (recipe.kind === 'engine') {
    assertEngineRun(recipe.run, 'recipe.run')
    return
  }
  if (recipe.kind === 'sequential') {
    assertEngineRuns(recipe.runs, 'recipe.runs', 1)
    return
  }
  if (recipe.kind === 'adaptive-sequential') {
    assertAdaptiveEngineRuns(recipe.runs, 'recipe.runs')
    assertPositiveSafeInteger(recipe.maxEvaluations, 'recipe.maxEvaluations')
    assertPositiveSafeInteger(recipe.plateauEvaluations, 'recipe.plateauEvaluations')
    if (recipe.patience !== undefined) {
      assertPositiveSafeInteger(recipe.patience, 'recipe.patience')
    }
    if (
      recipe.minEvaluationsPerStage !== undefined &&
      (!Number.isSafeInteger(recipe.minEvaluationsPerStage) || recipe.minEvaluationsPerStage < 0)
    ) {
      throw new Error(
        'gepaOptimizationMethod: recipe.minEvaluationsPerStage must be a non-negative safe integer',
      )
    }
    if (
      recipe.improvementEpsilon !== undefined &&
      (!Number.isFinite(recipe.improvementEpsilon) || recipe.improvementEpsilon < 0)
    ) {
      throw new Error(
        'gepaOptimizationMethod: recipe.improvementEpsilon must be a non-negative finite number',
      )
    }
    if (recipe.cycle !== undefined && typeof recipe.cycle !== 'boolean') {
      throw new Error('gepaOptimizationMethod: recipe.cycle must be a boolean')
    }
    if (recipe.maxSwitches !== undefined) {
      assertPositiveSafeInteger(recipe.maxSwitches, 'recipe.maxSwitches')
    }
    if (recipe.maxConcurrency !== undefined) {
      assertPositiveSafeInteger(recipe.maxConcurrency, 'recipe.maxConcurrency')
    }
    return
  }
  if (recipe.kind === 'best-of' || recipe.kind === 'vote') {
    assertEngineRuns(recipe.runs, 'recipe.runs', 2)
    assertParallelControls(recipe)
    return
  }
  if (recipe.kind === 'omni') {
    assertEngineRuns(recipe.explore, 'recipe.explore', 2)
    assertEngineRun(recipe.continueWith, 'recipe.continueWith')
    assertParallelControls(recipe)
    return
  }
  throw new Error('gepaOptimizationMethod: unsupported recipe')
}

function assertEngineRuns(runs: readonly GepaEngineRun[], label: string, minimum: number): void {
  if (!Array.isArray(runs) || runs.length < minimum) {
    throw new Error(
      `gepaOptimizationMethod: ${label} must contain at least ${minimum} bounded engine run${minimum === 1 ? '' : 's'}`,
    )
  }
  for (const [index, run] of runs.entries()) {
    assertEngineRun(run, `${label}[${index}]`)
  }
}

function assertAdaptiveEngineRuns(runs: readonly GepaAdaptiveEngineRun[], label: string): void {
  if (!Array.isArray(runs) || runs.length < 2) {
    throw new Error(
      `gepaOptimizationMethod: ${label} must contain at least two bounded engine runs`,
    )
  }
  for (const [index, run] of runs.entries()) {
    assertEngineOptions(run, `${label}[${index}]`)
  }
}

function assertEngineRun(run: GepaEngineRun, label: string): void {
  assertEngineOptions(run, label)
  assertPositiveSafeInteger(run.maxEvaluations, `${label}.maxEvaluations`)
}

function assertEngineOptions(run: GepaEngineOptions, label: string): void {
  if (!run || typeof run !== 'object') {
    throw new Error(`gepaOptimizationMethod: ${label} is required`)
  }
  if (typeof run.engine !== 'string' || !run.engine.trim() || run.engine.trim() !== run.engine) {
    throw new Error(`gepaOptimizationMethod: ${label}.engine must be a trimmed non-empty string`)
  }
  if (
    run.maxProposerCostUsd !== undefined &&
    (!Number.isFinite(run.maxProposerCostUsd) || run.maxProposerCostUsd <= 0)
  ) {
    throw new Error(
      `gepaOptimizationMethod: ${label}.maxProposerCostUsd must be a positive finite number when supplied`,
    )
  }
  if (run.maxConcurrency !== undefined) {
    assertPositiveSafeInteger(run.maxConcurrency, `${label}.maxConcurrency`)
  }
  if (run.stopAtScore !== undefined && !Number.isFinite(run.stopAtScore)) {
    throw new Error(`gepaOptimizationMethod: ${label}.stopAtScore must be a finite number`)
  }
  if (run.sandbox !== undefined && typeof run.sandbox !== 'boolean') {
    throw new Error(`gepaOptimizationMethod: ${label}.sandbox must be a boolean`)
  }
  assertJsonValue(run.engineConfig ?? {}, `gepaOptimizationMethod: ${label}.engineConfig`)
  assertNoCredentialValues(run.engineConfig ?? {}, `gepaOptimizationMethod: ${label}.engineConfig`)
  if (run.engine === 'gepa') {
    const nestedEngine = isRecord(run.engineConfig?.engine) ? run.engineConfig.engine : undefined
    if (nestedEngine && Object.hasOwn(nestedEngine, 'seed')) {
      throw new Error(
        `gepaOptimizationMethod: ${label}.engineConfig.engine.seed conflicts with the comparison seed; the bridge forwards the run seed`,
      )
    }
  }
}

function assertProxiedGepaRecipe(
  recipe: GepaOptimizationRecipe,
  optimizer: OpenAICompatibleOptimizerModel,
): void {
  for (const [index, run] of recipeEngineOptions(recipe).entries()) {
    if (GEPA_AGENT_CLI_ENGINES.has(run.engine)) {
      assertProxiedAgentCliEngine(run, index, optimizer)
      continue
    }
    if (run.engine !== 'gepa') {
      throw new Error(
        `gepaOptimizationMethod: optimizer requires GEPA's 'gepa' engine; recipe engine ${index} is '${run.engine}'`,
      )
    }
    const reflection = isRecord(run.engineConfig?.reflection)
      ? run.engineConfig.reflection
      : undefined
    if (reflection && Object.hasOwn(reflection, 'reflection_lm')) {
      throw new Error(
        'gepaOptimizationMethod: optimizer replaces engineConfig.reflection.reflection_lm; remove the duplicate setting',
      )
    }
    const reflectionOptions = isRecord(reflection?.reflection_lm_kwargs)
      ? reflection.reflection_lm_kwargs
      : undefined
    if (
      reflectionOptions &&
      [
        'api_base',
        'api_key',
        'api_url',
        'base_url',
        'endpoint',
        'messages',
        'model',
        'stream',
      ].some((key) => Object.hasOwn(reflectionOptions, key))
    ) {
      throw new Error(
        'gepaOptimizationMethod: proxied reflection transport settings belong in optimizer',
      )
    }
  }
}

function assertProxiedAgentCliEngine(
  run: GepaEngineOptions,
  index: number,
  optimizer: OpenAICompatibleOptimizerModel,
): void {
  if (optimizer.anthropicEndpoint !== true) {
    throw new Error(
      `gepaOptimizationMethod: agent engine '${run.engine}' (recipe engine ${index}) requires optimizer.anthropicEndpoint: true so the claude CLI meters through the loopback proxy`,
    )
  }
  // Both agent engines pass `--model engineConfig.model` to the CLI and the
  // flag beats the injected ANTHROPIC_MODEL, so a mismatch would 400 on every
  // CLI call at run time. Require the exact proxied model at config time.
  if (run.engineConfig?.model !== optimizer.model) {
    throw new Error(
      `gepaOptimizationMethod: recipe engine ${index} ('${run.engine}') must set engineConfig.model to the optimizer model '${optimizer.model}'`,
    )
  }
  // Anthropic extended thinking has no canonical execution-owner mapping. The
  // injected environment disables adaptive thinking; a fixed thinking budget
  // would force the CLI to request it and fail every call.
  if (run.engineConfig && Object.hasOwn(run.engineConfig, 'max_thinking_tokens')) {
    throw new Error(
      `gepaOptimizationMethod: recipe engine ${index} ('${run.engine}') cannot set engineConfig.max_thinking_tokens through the Anthropic endpoint`,
    )
  }
}

function assertParallelControls(recipe: { maxWorkers?: number }): void {
  if (recipe.maxWorkers !== undefined) {
    assertPositiveSafeInteger(recipe.maxWorkers, 'recipe.maxWorkers')
  }
}

function assertPositiveSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`gepaOptimizationMethod: ${label} must be a positive safe integer`)
  }
}

function recipeEngineOptions(recipe: GepaOptimizationRecipe): readonly GepaEngineOptions[] {
  if (recipe.kind === 'engine') return [recipe.run]
  if (recipe.kind === 'omni') return [...recipe.explore, recipe.continueWith]
  return recipe.runs
}

function addEvaluationLimit(total: number, increment: number): number {
  const next = total + increment
  if (!Number.isSafeInteger(next)) {
    throw new Error('gepaOptimizationMethod: recipe evaluation limit exceeds safe integer range')
  }
  return next
}
