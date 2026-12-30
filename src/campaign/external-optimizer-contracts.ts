import { constants as bufferConstants } from 'node:buffer'
import type { ChatRequest, ChatResponse } from '../analyst/chat-client'
import type { CustomTokenPricing } from '../cost-ledger'
import { costForTokenPricing } from '../cost-ledger'
import { deepFreezeCanonicalJson as deepFreezeJson } from '../ledger-core/deep-freeze'
import { isRecord } from '../llm-client/json'
import { canonicalJson } from '../verdict-cache'
import type { CampaignCellMeasurement } from './search-campaign-cell'

const MAX_TIMER_DELAY_MS = 2_147_483_647
const MAXIMUM_JSON_BYTES = Math.min(
  bufferConstants.MAX_LENGTH - 1,
  bufferConstants.MAX_STRING_LENGTH,
)

export interface ExternalOptimizerProcessLimits {
  /** Maximum serialized input written for the child process. */
  maxInputBytes: number
  /** Maximum JSON result read from the child process. */
  maxResultBytes: number
  /** Maximum stdout or stderr characters retained for diagnostics. */
  maxOutputChars: number
}

export const DEFAULT_EXTERNAL_OPTIMIZER_PROCESS_LIMITS: Readonly<ExternalOptimizerProcessLimits> =
  Object.freeze({
    maxInputBytes: 64 * 1024 * 1024,
    maxResultBytes: 4 * 1024 * 1024,
    maxOutputChars: 64_000,
  })

export interface ExternalOptimizerCallbackLimits {
  /** Maximum serialized request accepted by the loopback callback. */
  maxRequestBytes: number
  /** Maximum serialized response returned by the loopback callback. */
  maxResponseBytes: number
}

export const DEFAULT_EXTERNAL_OPTIMIZER_CALLBACK_LIMITS: Readonly<ExternalOptimizerCallbackLimits> =
  Object.freeze({
    maxRequestBytes: 1_000_000,
    maxResponseBytes: 4_000_000,
  })

export interface ExternalOptimizerRunnerCommand {
  command?: string
  args?: readonly string[]
  env?: NodeJS.ProcessEnv
  /** Child-process resource limits. Omitted fields use finite defaults. */
  limits?: Partial<ExternalOptimizerProcessLimits>
}

export type ExternalOptimizerResumeMode = 'never' | 'if-compatible' | 'required'

export type ExternalTextCandidate = string | Record<string, string>

export interface ExternalTextEvaluationRequest {
  candidate: ExternalTextCandidate
  exampleId: string
}

/**
 * Response header on every admitted evaluation: `measured` when the request
 * was charged to the evaluation limit, `reused` when an earlier evaluation of
 * the same candidate and case answered it for free. An optimizer that keeps its
 * own count reads this instead of guessing what the owner charged.
 */
export const EXTERNAL_OPTIMIZER_EVALUATION_HEADER = 'x-agent-eval-evaluation'

export interface ExternalOptimizerCallback {
  url: string
  token: string
  /** Evaluations charged to the limit. */
  evaluations: () => number
  /** Requests answered from an earlier evaluation, which cost nothing. */
  reusedEvaluations: () => number
  close: () => Promise<void>
}

export function resolveExternalOptimizerProcessLimits(
  value: Partial<ExternalOptimizerProcessLimits> | undefined,
  label = 'external optimizer process limits',
): ExternalOptimizerProcessLimits {
  const resolved = {
    ...DEFAULT_EXTERNAL_OPTIMIZER_PROCESS_LIMITS,
    ...value,
  }
  assertBoundedPositiveInteger(resolved.maxInputBytes, `${label}.maxInputBytes`, MAXIMUM_JSON_BYTES)
  assertBoundedPositiveInteger(
    resolved.maxResultBytes,
    `${label}.maxResultBytes`,
    MAXIMUM_JSON_BYTES,
  )
  assertBoundedPositiveInteger(
    resolved.maxOutputChars,
    `${label}.maxOutputChars`,
    bufferConstants.MAX_STRING_LENGTH,
  )
  return resolved
}

export function resolveExternalOptimizerCallbackLimits(
  value: Partial<ExternalOptimizerCallbackLimits> | undefined,
  label = 'external optimizer callback limits',
): ExternalOptimizerCallbackLimits {
  const resolved = {
    ...DEFAULT_EXTERNAL_OPTIMIZER_CALLBACK_LIMITS,
    ...value,
  }
  assertBoundedPositiveInteger(
    resolved.maxRequestBytes,
    `${label}.maxRequestBytes`,
    MAXIMUM_JSON_BYTES,
  )
  assertBoundedPositiveInteger(
    resolved.maxResponseBytes,
    `${label}.maxResponseBytes`,
    MAXIMUM_JSON_BYTES,
  )
  return resolved
}

type DeepReadonly<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends readonly (infer U)[]
    ? readonly DeepReadonly<U>[]
    : T extends object
      ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
      : T

/** Provider-neutral request parsed once from the optimizer's loopback protocol. */
export type ExternalOptimizerChatRequest = DeepReadonly<
  Omit<ChatRequest, 'model'> & { model: string }
>

export type ExternalOptimizerEndpointFormat =
  | 'chat-completions'
  | 'responses'
  | 'anthropic-messages'

/** One exact model request admitted by the loopback proxy. */
export interface ExternalOptimizerModelCallRequest {
  /** Stable identity allocated by the cost ledger for this paid call. */
  readonly callId: string
  /** Deeply immutable canonical request; HTTP protocol fields never cross this boundary. */
  readonly request: ExternalOptimizerChatRequest
  /** Child response shape, when the execution owner needs to retain it as evidence. */
  readonly endpointFormat?: ExternalOptimizerEndpointFormat
  readonly signal: AbortSignal
}

/** Runtime-owned result for one admitted optimizer-model call. */
export type ExternalOptimizerModelCallResult =
  | {
      readonly succeeded: true
      /** Canonical response encoded back into the child's protocol by Agent Eval. */
      readonly response: ChatResponse
      /**
       * Canonical measured usage/cost input retained by Agent Eval's cost ledger.
       * `inputTokens` is the non-cached portion, `cachedTokens` is the cache-read
       * portion, and response `promptTokens` equals their sum. Cache-write tokens
       * remain a separately billed class and are never silently added to that total.
       */
      readonly receipt: import('../cost-ledger').CostReceiptInput
      /** Opaque, finite JSON proof of the exact execution retained in provenance. */
      readonly execution: unknown
    }
  | {
      readonly succeeded: false
      /** Public failure text safe to retain and return to the child process. */
      readonly error: string
      /** Usage/cost state for the failed Runtime call. Unknown values stay unknown. */
      readonly receipt: import('../cost-ledger').CostReceiptInput
      /** Opaque, finite JSON proof of the failed exact execution. */
      readonly execution: unknown
    }

/**
 * Execution-neutral model-call seam for an external optimizer.
 *
 * The package that owns execution implements this with its exact execution
 * path. For Discovery that owner is Runtime and the identity is an
 * AgentProfile. The loopback proxy owns request validation, limits, response
 * bounds, and cost-ledger recording. A model mismatch rejects the completion
 * while retaining reported usage. Requested rates cannot price the substitute.
 * Once invoked, the callback must resolve
 * with one success/failure result. Rejecting loses the execution record and
 * therefore fails the optimizer attempt.
 */
export type ExternalOptimizerModelCall = (
  request: ExternalOptimizerModelCallRequest,
) => Promise<ExternalOptimizerModelCallResult>

/** One opaque Runtime execution record retained for one admitted model call. */
export type ExternalOptimizerModelExecutionObservation =
  | {
      readonly sequence: number
      readonly callId: string
      readonly callRef: string
      readonly path: '/v1/chat/completions' | '/v1/responses' | '/v1/messages'
      readonly model: string
      readonly succeeded: true
      readonly responseStatus: number
      readonly execution: unknown
      /** The response's finish reason when it reported one; `length` means a cut-off answer. */
      readonly finishReason?: string
      /**
       * Set when the route returned more completion tokens than requested.
       * An advisory cap records this and still returns the response. An
       * enforcing cap records it and refuses the response.
       */
      readonly outputCapOverrun?: {
        readonly completionTokens: number
        readonly requestedLimit: number
      }
      /** Set when thinking tokens exceed the declared reasoning budget. */
      readonly reasoningCapOverrun?: {
        readonly reasoningTokens: number
        readonly declaredBudget: number
      }
    }
  | {
      readonly sequence: number
      readonly callId: string
      readonly callRef: string
      readonly path: '/v1/chat/completions' | '/v1/responses' | '/v1/messages'
      readonly model: string
      readonly succeeded: false
      readonly error: string
      readonly execution: unknown
    }

/**
 * Which campaign cells answered one evaluation request. `measured`: this
 * request ran them. `reused`: an earlier request for the same candidate and
 * case ran them, and this one was answered from its result. The search ledger
 * records each distinct cell once, so a reused request adds no cell.
 */
export interface ExternalEvaluationMeasurement {
  readonly source: 'measured' | 'reused'
  readonly cells: readonly CampaignCellMeasurement[]
}

export type ExternalOptimizerEvaluationRefusalReason =
  | 'invalid-request'
  | 'evaluation-limit'
  | 'evaluation-failed'

/**
 * Durable callback-side record of every candidate submitted for scoring,
 * scored task, and callback refusal. Optimizer-internal proposals that never
 * reach this callback are outside this record's scope.
 */
export type ExternalOptimizerEvaluationObservation =
  | {
      readonly kind: 'proposal'
      readonly sequence: number
      readonly candidate: ExternalTextCandidate
      readonly candidateHash: string
    }
  | {
      readonly kind: 'evaluation'
      readonly sequence: number
      readonly candidate: ExternalTextCandidate
      readonly candidateHash: string
      readonly exampleId: string
      /** One-based number among the evaluations charged to this attempt's
       *  limit. Absent for an answer reused from an earlier evaluation, which
       *  measures nothing and is not charged. */
      readonly evaluationNumber?: number
      readonly response: unknown
      /** The campaign cells behind `response`. Absent in logs written before
       *  the callback recorded them, and for an evaluator that reports none. */
      readonly measurement?: ExternalEvaluationMeasurement
    }
  | {
      readonly kind: 'refusal'
      readonly sequence: number
      readonly reason: ExternalOptimizerEvaluationRefusalReason
      readonly candidate?: ExternalTextCandidate
      readonly candidateHash?: string
      readonly exampleId?: string
      /** The campaign cells an `evaluation-failed` refusal measured before it
       *  was refused, such as evidence no excerpt fits the bound; their spend
       *  is real. When the evaluation's campaign threw, these are the cells it
       *  settled, then each cell the throw interrupted, whose accounting is
       *  unknown. Absent for a refusal that measured nothing, and in logs
       *  written before refusals recorded them. */
      readonly measurement?: ExternalEvaluationMeasurement
    }

export interface ExternalOptimizerModelBudget {
  /** Optional optimizer-model spend ceiling, independent of task-evaluation spend. */
  maxCostUsd?: number
  /** Maximum calls into the execution owner; owner-internal retries are reported there. */
  maxRequests: number
  /** Reject a request body above this byte count. */
  maxRequestBytes: number
  /** Reject a provider response above this byte count. */
  maxResponseBytes: number
  /** Reject a request asking the provider for more output tokens. */
  maxOutputTokensPerRequest: number
  /**
   * Reasoning tokens a single response may bill beyond its completion limit.
   *
   * A reasoning model bounds only the completion by `max_tokens` and bills
   * thinking on top, so a reservation sized to the completion alone is always
   * too small and the ledger refuses the real charge. Callers that route a
   * reasoning model declare its thinking budget here; the reservation covers
   * it and a response exceeding it still fails loudly. Default: 0.
   */
  maxReasoningTokensPerRequest?: number
  /**
   * Optional rates used to estimate cost when the provider omits a valid
   * `usage.cost`. Omit when billed USD is unknown; catalog estimates are not
   * enforcement evidence.
   */
  pricing?: CustomTokenPricing
  /** Per-provider-request deadline. Default: 300,000 ms. */
  requestTimeoutMs?: number
}

/** Per-wire request accounting for the loopback proxy. */
export interface ExternalOptimizerWireCounts {
  /** Execution-owner calls admitted on this wire, including failures. */
  requestAttempts: number
  /** Successful 2xx responses recorded on this wire. */
  successfulCompletions: number
  /**
   * Requests refused because the request or cost limit was reached. They never
   * reach the execution owner, and each refusal carries
   * `EXTERNAL_OPTIMIZER_REFUSAL_HEADER` so the optimizer process counts it too.
   */
  refusedRequests: number
}

/**
 * Fixed ASCII codes carried in `EXTERNAL_OPTIMIZER_REFUSAL_HEADER` for the two
 * budget refusal kinds. A header value must be Latin-1 without control
 * characters, so the free-text reason stays in the JSON body and only the kind
 * code crosses into the header.
 */
export type ExternalOptimizerRefusalKind = 'request-limit' | 'cost-limit'

/**
 * Response header on a proxy budget refusal; its value is the fixed ASCII
 * `ExternalOptimizerRefusalKind`, while the reason text stays in the JSON body.
 */
export const EXTERNAL_OPTIMIZER_REFUSAL_HEADER = 'x-agent-eval-refusal'

export interface ExternalOptimizerModelProxy {
  /** OpenAI-compatible base URL supplied to the optimizer process. */
  baseUrl: string
  /** Ephemeral credential supplied only to the local proxy. */
  apiKey: string
  /** Execution-owner calls admitted during this proxy process, including failures. */
  requestAttempts: () => number
  /** Successful 2xx responses recorded during this proxy process. */
  successfulCompletions: () => number
  /**
   * Per-wire traffic breakdown of the totals above. The `openai` wire carries
   * the optimizer process's own client calls; the `anthropic` wire carries
   * `claude` CLI traffic when the Anthropic endpoint is enabled.
   */
  wireUsage: () => { openai: ExternalOptimizerWireCounts; anthropic: ExternalOptimizerWireCounts }
  /** Fail if an invoked caller-owned model path omitted its execution record. */
  assertExecutionComplete: () => void
  /** Failures retained by the proxy after converting them to loopback responses. */
  failures: () => readonly Error[]
  /** Why the first call that got no usable reply got none, typed provider failures included. */
  firstUnusableReply: () => string | undefined
  /**
   * Aborts at the first reply from the caller's model function that breaks its
   * contract; `reason` names the broken field. Every later reply from the same
   * function would break the same way, so an optimizer run stops on it instead
   * of spending its remaining calls. A different served model aborts only
   * before any reply was accepted, when it means the wrong model is configured.
   * A typed provider failure does not abort.
   */
  contractFault: AbortSignal
  close: () => Promise<void>
}

export function isCandidateText(value: unknown, maxChars: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxChars
}

export function isExternalTextCandidate(value: unknown): value is ExternalTextCandidate {
  if (typeof value === 'string') return value.trim().length > 0
  if (!isRecord(value)) return false
  const entries = Object.entries(value)
  return (
    entries.length > 0 &&
    entries.every(
      ([name, content]) =>
        name.trim().length > 0 && name.trim() === name && typeof content === 'string',
    )
  )
}

export function assertJsonValue(value: unknown, label: string, seen = new Set<object>()): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return
  if (typeof value === 'number' && Number.isFinite(value)) return
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new Error(`${label} must be JSON-serializable`)
    seen.add(value)
    for (const item of value) assertJsonValue(item, label, seen)
    seen.delete(value)
    return
  }
  if (typeof value === 'object') {
    if (seen.has(value)) throw new Error(`${label} must be JSON-serializable`)
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error(`${label} must be JSON-serializable`)
    }
    seen.add(value)
    for (const item of Object.values(value)) assertJsonValue(item, label, seen)
    seen.delete(value)
    return
  }
  throw new Error(`${label} must be JSON-serializable`)
}

export function assertNoCredentialValues(
  value: unknown,
  path: string,
  credentialLocation = 'runner.env',
): void {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      assertNoCredentialValues(item, `${path}[${index}]`, credentialLocation)
    }
    return
  }
  if (!isRecord(value)) return
  for (const [key, item] of Object.entries(value)) {
    if (isCredentialKey(key)) {
      throw new Error(`${path}.${key} must be supplied through ${credentialLocation}`)
    }
    assertNoCredentialValues(item, `${path}.${key}`, credentialLocation)
  }
}

export function removeCredentialEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const sanitized: Record<string, string> = {}
  for (const [key, value] of Object.entries(environment)) {
    if (value !== undefined && !isCredentialKey(key)) sanitized[key] = value
  }
  return sanitized
}

export function assertExternalOptimizerModelBudget(
  value: ExternalOptimizerModelBudget,
  label: string,
): void {
  if (!value || typeof value !== 'object') {
    throw new Error(`${label} is required`)
  }
  for (const [field, entry] of [
    ['maxRequests', value.maxRequests],
    ['maxOutputTokensPerRequest', value.maxOutputTokensPerRequest],
  ] as const) {
    if (!Number.isSafeInteger(entry) || entry <= 0) {
      throw new Error(`${label}.${field} must be a positive safe integer`)
    }
  }
  assertBoundedPositiveInteger(
    value.maxRequestBytes,
    `${label}.maxRequestBytes`,
    MAXIMUM_JSON_BYTES,
  )
  assertBoundedPositiveInteger(
    value.maxResponseBytes,
    `${label}.maxResponseBytes`,
    MAXIMUM_JSON_BYTES,
  )
  if (
    value.maxReasoningTokensPerRequest !== undefined &&
    (!Number.isSafeInteger(value.maxReasoningTokensPerRequest) ||
      value.maxReasoningTokensPerRequest < 0)
  ) {
    throw new Error(`${label}.maxReasoningTokensPerRequest must be a non-negative safe integer`)
  }
  if (
    value.maxCostUsd !== undefined &&
    (!Number.isFinite(value.maxCostUsd) || value.maxCostUsd <= 0)
  ) {
    throw new Error(`${label}.maxCostUsd must be positive and finite when supplied`)
  }
  if (
    value.requestTimeoutMs !== undefined &&
    (!Number.isSafeInteger(value.requestTimeoutMs) ||
      value.requestTimeoutMs <= 0 ||
      value.requestTimeoutMs > MAX_TIMER_DELAY_MS)
  ) {
    throw new Error(`${label}.requestTimeoutMs must be between 1 and ${MAX_TIMER_DELAY_MS}`)
  }
  if (value.pricing !== undefined) {
    costForTokenPricing(value.pricing, { inputTokens: 1, outputTokens: 1 })
  }
  if (value.maxCostUsd !== undefined && value.pricing === undefined) {
    throw new Error(`${label}.pricing is required when maxCostUsd is supplied`)
  }
}

export function safePathComponent(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, '_')
}

function assertBoundedPositiveInteger(value: number, label: string, maximum: number): void {
  if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
    throw new Error(`${label} must be an integer between 1 and ${maximum}`)
  }
}

function isCredentialKey(key: string): boolean {
  const normalized = key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/-/g, '_')
    .toLowerCase()
  const segments = normalized.split('_')
  return segments.some((segment) =>
    [
      'auth',
      'authorization',
      'cookie',
      'credential',
      'credentials',
      'key',
      'password',
      'secret',
      'session',
      'token',
    ].includes(segment),
  )
}

export function freezeJsonSnapshot(value: unknown, label: string): unknown {
  assertJsonValue(value, label)
  return deepFreezeJson(JSON.parse(canonicalJson(value)))
}
