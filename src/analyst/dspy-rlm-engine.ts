import {
  assertExternalOptimizerModelBudget,
  type ExternalOptimizerModelCall,
  type ExternalOptimizerModelExecutionObservation,
  type ExternalOptimizerModelProxy,
  type ExternalOptimizerRunnerCommand,
  removeCredentialEnvironment,
  resolveExternalOptimizerCallbackLimits,
  resolveExternalOptimizerProcessLimits,
} from '../campaign/external-optimizer-contracts'
import { startExternalOptimizerModelProxy } from '../campaign/external-optimizer-model-proxy'
import { runWithCleanup } from '../campaign/external-optimizer-resources'
import { runExternalOptimizerProcess } from '../campaign/external-optimizer-subprocess'
import type { CustomTokenPricing } from '../cost-ledger'
import { LlmTruncatedError } from '../llm-client/errors'
import { isRecord } from '../llm-client/json'
import { resolveModelPricing } from '../metrics'
import { REPORT_JSON_SCHEMA } from './chat-trace-engine'
import {
  DEFAULT_TRACE_ANALYST_OUTPUT_TOKENS,
  resolveTraceAnalystLimits,
  type TraceAnalysisEngine,
  type TraceAnalysisEngineResult,
  type TraceAnalystLimits,
  traceAnalystInvestigationCostCeiling,
  traceAnalystModelRequestBudget,
} from './engine'
import { decodeRawFindingArray, describeRejectedRow } from './finding-codec'
import { startTraceToolCallback, type TraceToolCallbackLimits } from './trace-tool-callback'

const DEFAULT_TIMEOUT_MS = 10 * 60_000
const DEFAULT_MAX_MODEL_REQUEST_BYTES = 16 * 1024 * 1024
const DEFAULT_MAX_MODEL_RESPONSE_BYTES = 4 * 1024 * 1024
const DEFAULT_TRACE_TOOL_TIMEOUT_MS = 60_000
const MAX_TIMER_DELAY_MS = 2_147_483_647
const BRIDGE_MODULE = 'agent_eval_rpc.dspy_rlm_bridge'
/** Bumped whenever this engine's execution behavior changes. */
const DSPY_RLM_ENGINE_VERSION = '2.0.5'

export interface DspyRlmTraceEngineOptions {
  /** Caller-owned execution path. Agent Eval never receives provider credentials. */
  call: ExternalOptimizerModelCall
  /** Stable public identity for the caller-owned path, such as an AgentProfile digest. */
  callRef: string
  /** Persist the finite execution record returned for every admitted call. */
  recordExecution: (observation: ExternalOptimizerModelExecutionObservation) => void
  model: string
  /** Exact provider rates. Required when the model is absent from the pricing table. */
  pricing?: CustomTokenPricing
  /**
   * Maximum provider spend for one investigation.
   * Default: {@link traceAnalystInvestigationCostCeiling}, which covers every
   * model call the investigation may make, input included.
   */
  maxCostUsd?: number
  /**
   * Whether the model route enforces `max_tokens`.
   *
   * `enforced` (default) refuses a completion past the requested cap.
   * `advisory` accepts it and records the overrun on the execution receipt.
   * Use `advisory` for a route that cannot honour the cap, such as Claude
   * Code through CLI Bridge. The cost ceiling still bounds spend.
   */
  outputTokenCap?: 'enforced' | 'advisory'
  /**
   * When the investigation submits no findings, ask the model once more for
   * the chat engine's report schema. A prose reply to that call stays empty
   * findings. Default: off, so an explicit empty submission is the answer.
   */
  structuredReport?: boolean
  /** Controller response cap. Default: {@link DEFAULT_TRACE_ANALYST_OUTPUT_TOKENS}. */
  maxOutputTokens?: number
  /**
   * Thinking tokens one controller turn may bill on top of its completion.
   * A reasoning model bills these beyond `maxOutputTokens`, so the cost
   * reservation must cover them. Default: four times the completion cap.
   */
  maxReasoningTokens?: number
  /** Maximum caller-owned model invocations. Default derives from the analysis limits. */
  maxModelRequests?: number
  /** Maximum model request bytes. Default: 16 MiB. */
  maxModelRequestBytes?: number
  /** Maximum model response bytes. Default: 4 MiB. */
  maxModelResponseBytes?: number
  /** Deadline for one caller-owned model invocation. Default: the whole analysis deadline. */
  modelRequestTimeoutMs?: number
  /** Trace-tool loopback request/response byte limits. */
  traceToolLimits?: Partial<TraceToolCallbackLimits>
  /** Deadline for one Python-to-Node trace-tool call. Default: 60 seconds. */
  traceToolTimeoutMs?: number
  /**
   * How the controller's reasoning and code fields are obtained.
   *
   * `tolerant` parses marker output strictly first, then recovers the fields
   * deterministically from prose plus a fenced code block — the shape coding
   * models naturally emit — at no extra model cost. `two-step` extracts with a
   * second call per turn. `chat` accepts marker output only. Default:
   * `tolerant`.
   */
  controlAdapter?: 'chat' | 'two-step' | 'tolerant'
  /** Python command used to load agent-eval-rpc[dspy]. Default: python. */
  runner?: ExternalOptimizerRunnerCommand
  /** Whole investigation deadline. Default: 10 minutes. */
  timeoutMs?: number
}

/** Use the official DSPy RLM as a bounded recursive trace-analysis engine. */
export function createDspyRlmTraceEngine(options: DspyRlmTraceEngineOptions): TraceAnalysisEngine {
  assertOptions(options)
  const maxOutputTokens = options.maxOutputTokens ?? DEFAULT_TRACE_ANALYST_OUTPUT_TOKENS
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens <= 0) {
    throw new TypeError('DSPy RLM maxOutputTokens must be a positive safe integer')
  }
  const controlAdapter = options.controlAdapter ?? 'tolerant'
  const maxReasoningTokens = options.maxReasoningTokens ?? maxOutputTokens * 4
  if (!Number.isSafeInteger(maxReasoningTokens) || maxReasoningTokens < 0) {
    throw new TypeError('DSPy RLM maxReasoningTokens must be a non-negative safe integer')
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  assertTimerDelay(timeoutMs, 'timeoutMs')
  if (
    options.outputTokenCap !== undefined &&
    options.outputTokenCap !== 'enforced' &&
    options.outputTokenCap !== 'advisory'
  ) {
    throw new TypeError('DSPy RLM outputTokenCap must be enforced or advisory')
  }
  const outputTokenCap = options.outputTokenCap ?? 'enforced'
  const pricing = options.pricing ?? pricingForModel(options.model)
  const costCeilingFor = (limits: Pick<TraceAnalystLimits, 'maxIterations' | 'maxLlmCalls'>) =>
    options.maxCostUsd ??
    traceAnalystInvestigationCostCeiling({
      pricing,
      maxOutputTokens,
      maxReasoningTokens,
      maxModelRequests: resolveMaxModelRequests(options.maxModelRequests, limits),
    })
  const maxCostUsd = costCeilingFor(resolveTraceAnalystLimits(undefined))
  if (!Number.isFinite(maxCostUsd) || maxCostUsd <= 0) {
    throw new TypeError('DSPy RLM maxCostUsd must be positive and finite')
  }
  const maxModelRequestBytes = options.maxModelRequestBytes ?? DEFAULT_MAX_MODEL_REQUEST_BYTES
  const maxModelResponseBytes = options.maxModelResponseBytes ?? DEFAULT_MAX_MODEL_RESPONSE_BYTES
  const modelRequestTimeoutMs = options.modelRequestTimeoutMs ?? timeoutMs
  const traceToolTimeoutMs = options.traceToolTimeoutMs ?? DEFAULT_TRACE_TOOL_TIMEOUT_MS
  assertExternalOptimizerModelBudget(
    {
      maxCostUsd,
      maxRequests: options.maxModelRequests ?? 1,
      maxRequestBytes: maxModelRequestBytes,
      maxResponseBytes: maxModelResponseBytes,
      maxOutputTokensPerRequest: maxOutputTokens,
      maxReasoningTokensPerRequest: maxReasoningTokens,
      pricing,
      requestTimeoutMs: modelRequestTimeoutMs,
    },
    'DSPy RLM model limits',
  )
  resolveExternalOptimizerCallbackLimits(options.traceToolLimits, 'DSPy RLM trace tool limits')
  assertTimerDelay(traceToolTimeoutMs, 'traceToolTimeoutMs')

  const runner = sanitizedRunner(options.runner)
  const processLimits = resolveExternalOptimizerProcessLimits(runner?.limits)
  return {
    id: 'dspy-rlm',
    description: 'Official DSPy RLM with bounded trace tools and metered model calls.',
    model: options.model,
    version: DSPY_RLM_ENGINE_VERSION,
    executionConfig: {
      bridge_module: BRIDGE_MODULE,
      call_ref: options.callRef,
      model: options.model,
      pricing: { ...pricing },
      max_cost_usd: maxCostUsd,
      cost_ceiling: options.maxCostUsd === undefined ? 'investigation' : 'caller',
      max_output_tokens: maxOutputTokens,
      max_reasoning_tokens: maxReasoningTokens,
      output_token_cap: outputTokenCap,
      control_adapter: controlAdapter,
      timeout_ms: timeoutMs,
      max_model_requests: options.maxModelRequests ?? null,
      max_request_bytes: maxModelRequestBytes,
      max_response_bytes: maxModelResponseBytes,
      model_request_timeout_ms: modelRequestTimeoutMs,
      trace_tool_limits: options.traceToolLimits ?? null,
      trace_tool_timeout_ms: traceToolTimeoutMs,
      process_limits: processLimits,
      runner: runner ? 'caller-supplied' : 'default',
      runner_command: runner?.command ?? null,
      ...(options.structuredReport === true ? { structured_report: true } : {}),
    },
    async analyze(request) {
      const callback = await startTraceToolCallback({
        tools: request.tools,
        maxCalls: request.limits.maxToolCalls,
        ...(options.traceToolLimits ? { limits: options.traceToolLimits } : {}),
        ...(request.signal ? { signal: request.signal } : {}),
      })
      let modelProxy: ExternalOptimizerModelProxy | undefined
      const modelExecutions: ExternalOptimizerModelExecutionObservation[] = []
      const result = await runWithCleanup({
        label: 'DSPy RLM trace-analysis resources',
        run: async () => {
          modelProxy = await startExternalOptimizerModelProxy({
            call: options.call,
            callRef: options.callRef,
            recordExecution: (observation) => {
              modelExecutions.push(structuredClone(observation))
              options.recordExecution(observation)
            },
            model: options.model,
            outputTokenCap,
            budget: {
              maxCostUsd: costCeilingFor(request.limits),
              maxRequests: resolveMaxModelRequests(options.maxModelRequests, request.limits),
              maxRequestBytes: maxModelRequestBytes,
              maxResponseBytes: maxModelResponseBytes,
              maxOutputTokensPerRequest: maxOutputTokens,
              maxReasoningTokensPerRequest: maxReasoningTokens,
              requestTimeoutMs: modelRequestTimeoutMs,
              pricing,
            },
            costLedger: request.costLedger,
            channel: 'analyst',
            phase: request.costPhase,
            actor: request.analystId,
            ...(request.costTags ? { tags: request.costTags } : {}),
            ...(request.signal ? { signal: request.signal } : {}),
          })
          request.log?.('trace analyst engine started', {
            engine: 'dspy-rlm',
            model: options.model,
            tools: request.tools.map((tool) => tool.name),
            limits: request.limits,
          })
          const raw = await runExternalOptimizerProcess<unknown>({
            label: 'DSPy RLM trace analysis',
            tempPrefix: 'agent-eval-dspy-rlm-',
            module: BRIDGE_MODULE,
            input: {
              operation: 'analyze',
              question: request.question,
              instructions: request.instructions,
              modelProxy: {
                baseUrl: modelProxy.baseUrl,
                apiKey: modelProxy.apiKey,
                model: options.model,
                maxOutputTokens,
              },
              toolCallback: {
                url: callback.url,
                token: callback.token,
                timeoutMs: traceToolTimeoutMs,
              },
              toolSpecs: request.tools.map(({ name, description, parameters }) => ({
                name,
                description,
                parameters,
              })),
              controlAdapter,
              ...(options.structuredReport === true ? { reportSchema: REPORT_JSON_SCHEMA } : {}),
              limits: {
                maxIterations: request.limits.maxIterations,
                maxLlmCalls: request.limits.maxLlmCalls,
                maxOutputChars: request.limits.maxOutputChars,
              },
              // Omitted entirely when the caller supplied none, so a request
              // without structured inputs sends the payload it always sent.
              ...(request.taskInputs ? { taskInputs: request.taskInputs } : {}),
            },
            ...(runner ? { runner } : {}),
            additionalArgs: ['--max-input-bytes', String(processLimits.maxInputBytes)],
            timeoutMs,
            ...(request.signal ? { signal: request.signal } : {}),
          })
          const parsed = parseBridgeOutput(raw, (index, reason) => {
            request.log?.('finding rejected: bridge row failed schema validation', {
              engine: 'dspy-rlm',
              index,
              reason,
            })
          })
          const successfulCompletions = modelProxy.successfulCompletions()
          const requestAttempts = modelProxy.requestAttempts()
          if (parsed.modelCalls !== successfulCompletions) {
            throw new Error(
              `DSPy RLM reported ${parsed.modelCalls} model calls, but the provider proxy recorded ${successfulCompletions}`,
            )
          }
          modelProxy.assertExecutionComplete()
          // The program read every answer it was sent; one cut off at the output cap makes
          // the investigation's findings unmeasured, whatever the bridge salvaged from it.
          const truncated = modelExecutions.filter(
            (observation) => observation.succeeded && observation.finishReason === 'length',
          ).length
          if (truncated > 0) {
            throw new LlmTruncatedError(
              `DSPy RLM: ${truncated} of ${modelExecutions.length} model answers ended on the output cap (finishReason=length); the analysis is unmeasured`,
              options.model,
            )
          }
          return {
            ...parsed,
            toolCalls: callback.calls(),
            runtime: {
              ...parsed.runtime,
              modelRequestAttempts: requestAttempts,
              modelSuccessfulCompletions: successfulCompletions,
              modelExecutions,
            },
          } satisfies TraceAnalysisEngineResult
        },
        cleanup: async () => {
          const results = await Promise.allSettled([
            ...(modelProxy ? [modelProxy.close()] : []),
            callback.close(),
          ])
          const errors = results.flatMap((entry) =>
            entry.status === 'rejected' ? [entry.reason] : [],
          )
          if (errors.length > 0) {
            throw new AggregateError(errors, 'DSPy RLM resource cleanup failed')
          }
          if (modelProxy) {
            request.recordActivity?.({
              modelCalls: modelProxy.successfulCompletions(),
              toolCalls: callback.calls(),
            })
          }
        },
      })
      request.log?.('trace analyst engine completed', {
        engine: 'dspy-rlm',
        model_calls: result.modelCalls,
        model_request_attempts: result.runtime.modelRequestAttempts,
        tool_calls: result.toolCalls,
        findings: result.findings.length,
      })
      return result
    },
  }
}

function parseBridgeOutput(
  value: unknown,
  onRejectedFinding: (index: number, reason: string) => void,
): Omit<TraceAnalysisEngineResult, 'toolCalls'> {
  if (!isRecord(value)) throw new Error('DSPy RLM bridge output must be an object')
  if (typeof value.answer !== 'string' || !value.answer.trim()) {
    throw new Error('DSPy RLM bridge returned no answer')
  }
  // Findings are model output: one malformed row is model noise, not a bridge
  // fault, and the rest of the paid investigation must survive it. The codec
  // is the same decoder the Python side runs, so a row this bridge accepts is
  // a row the optimizer could report, and vice versa.
  const decoded = decodeRawFindingArray(value.findings)
  if (decoded.topLevelError !== undefined) {
    throw new Error(`DSPy RLM bridge findings must be an array: ${decoded.topLevelError}`)
  }
  for (const row of decoded.rejected) onRejectedFinding(row.index, describeRejectedRow(row))
  if (!Array.isArray(value.trajectory)) {
    throw new Error('DSPy RLM bridge trajectory must be an array')
  }
  if (!Number.isSafeInteger(value.modelCalls) || (value.modelCalls as number) <= 0) {
    throw new Error('DSPy RLM bridge modelCalls must be a positive safe integer')
  }
  if (!isRecord(value.runtime)) {
    throw new Error('DSPy RLM bridge runtime must be an object')
  }
  // The bridge decodes first, so a row it refused is not in `findings` for the decoder above.
  const { rejectedFindings: refusedByBridge = [], ...runtime } = value.runtime
  if (!Array.isArray(refusedByBridge)) {
    throw new Error('DSPy RLM bridge rejectedFindings must be an array')
  }
  return {
    answer: value.answer,
    findings: decoded.accepted,
    rejectedFindings: [...refusedByBridge.map(bridgeRejection), ...decoded.rejected].map(
      describeRejectedRow,
    ),
    trajectory: value.trajectory,
    modelCalls: value.modelCalls as number,
    runtime,
  }
}

function bridgeRejection(row: unknown): Parameters<typeof describeRejectedRow>[0] {
  const { path, code, message }: Record<string, unknown> = isRecord(row) ? row : {}
  if (typeof path !== 'string' || typeof code !== 'string' || typeof message !== 'string') {
    throw new Error('DSPy RLM bridge rejectedFindings must hold path, code and message')
  }
  return { path, code, message }
}

function assertOptions(options: DspyRlmTraceEngineOptions): void {
  for (const [name, value] of [
    ['callRef', options.callRef],
    ['model', options.model],
  ] as const) {
    if (typeof value !== 'string' || !value.trim() || value !== value.trim()) {
      throw new TypeError(`DSPy RLM ${name} must be a trimmed non-empty string`)
    }
  }
  if (typeof options.call !== 'function') {
    throw new TypeError('DSPy RLM call must be a function')
  }
  if (typeof options.recordExecution !== 'function') {
    throw new TypeError('DSPy RLM recordExecution must be a function')
  }
  if (
    options.maxModelRequests !== undefined &&
    (!Number.isSafeInteger(options.maxModelRequests) || options.maxModelRequests <= 0)
  ) {
    throw new TypeError('DSPy RLM maxModelRequests must be a positive safe integer')
  }
}

function resolveMaxModelRequests(
  configured: number | undefined,
  limits: { maxIterations: number; maxLlmCalls: number },
): number {
  if (configured !== undefined) return configured
  return traceAnalystModelRequestBudget(limits)
}

function assertTimerDelay(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_TIMER_DELAY_MS) {
    throw new TypeError(`DSPy RLM ${field} must be between 1 and ${MAX_TIMER_DELAY_MS}`)
  }
}

function pricingForModel(model: string): CustomTokenPricing {
  const pricing = resolveModelPricing(model)
  if (!pricing) {
    throw new Error(
      `no pricing is configured for '${model}'; provide DspyRlmTraceEngineOptions.pricing`,
    )
  }
  return {
    inputUsdPerMillion: pricing.input * 1_000,
    outputUsdPerMillion: pricing.output * 1_000,
  }
}

function sanitizedRunner(
  runner: ExternalOptimizerRunnerCommand | undefined,
): ExternalOptimizerRunnerCommand | undefined {
  if (!runner) return undefined
  return {
    ...(runner.command ? { command: runner.command } : {}),
    ...(runner.args ? { args: runner.args } : {}),
    ...(runner.env ? { env: removeCredentialEnvironment(runner.env) } : {}),
    ...(runner.limits ? { limits: { ...runner.limits } } : {}),
  }
}
