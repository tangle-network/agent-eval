import type { CostLedgerHandle, CustomTokenPricing } from '../cost-ledger'
import type { TraceAnalysisToolDescriptor } from '../trace-analyst/tools'
import type { RawAnalystFinding } from './finding-signature'

/** Hard limits for one recursive trace investigation. */
export interface TraceAnalystLimits {
  /** Maximum controller iterations. */
  maxIterations: number
  /** Maximum recursive model queries issued from the controller program. */
  maxLlmCalls: number
  /** Maximum trace-store reads. */
  maxToolCalls: number
  /**
   * Maximum controller output retained between iterations. A longer entry is never shown whole:
   * of a longer tool result an engine keeps the beginning.
   */
  maxOutputChars: number
}

const DEFAULT_TRACE_ANALYST_LIMITS: Readonly<TraceAnalystLimits> = {
  maxIterations: 12,
  maxLlmCalls: 8,
  maxToolCalls: 48,
  maxOutputChars: 10_000,
}

/** Ends a tool result that was cut. */
const CUT_NOTICE = '\n…[truncated to the analyst maxOutputChars budget]'

/**
 * A tool result as a model gets it, and how many of its own characters are in that. An engine that
 * puts results into a conversation cuts them here, and what a reader was shown is told from here.
 */
export function cutToolResult(
  text: string,
  maxOutputChars: number,
): { text: string; kept: number } {
  if (text.length <= maxOutputChars) return { text, kept: text.length }
  const kept = Math.max(0, maxOutputChars - CUT_NOTICE.length)
  return { text: `${text.slice(0, kept)}${CUT_NOTICE}`, kept }
}

/**
 * Completion cap one engine turn asks for when the caller names none.
 *
 * Shared by every engine because the number is load-bearing and has one
 * failure story, not two: 4096 is below what current coding models emit for a
 * full findings array — glm-5.2 through an OpenAI-compatible gateway returns
 * 8192 and the request is rejected outright (`502 — provider reported 8192
 * completion tokens, exceeding requested limit 4096`), which failed 2 of 2
 * smoke cases before any analysis ran. Two engines holding private copies of
 * this would have to move in lockstep or diverge on spend behaviour silently.
 *
 * The cap exists to bound a single response, not to bound spend: the cost
 * ledger does that directly, so this starts above what a real report needs.
 * A route that cannot enforce the cap treats it as advisory. The response is
 * accepted, the overrun is recorded on the execution receipt, and
 * {@link traceAnalystInvestigationCostCeiling} bounds the investigation.
 */
export const DEFAULT_TRACE_ANALYST_OUTPUT_TOKENS = 16_384

/**
 * Input dollars reserved for every model call when the caller sets no ceiling.
 *
 * One dollar for the whole investigation was smaller than a warm-up's input
 * (five calls, about 117k tokens). Each call gets its own allowance.
 */
export const TRACE_ANALYST_INPUT_USD_PER_CALL = 1

/** Model calls one investigation may make from its iteration and query limits. */
export function traceAnalystModelRequestBudget(
  limits: Pick<TraceAnalystLimits, 'maxIterations' | 'maxLlmCalls'>,
): number {
  const calls = limits.maxIterations + limits.maxLlmCalls + 1
  if (!Number.isSafeInteger(calls) || calls <= 0) {
    throw new Error('trace analyst limits produce an invalid model request budget')
  }
  return calls
}

/**
 * Spend ceiling for every model call in one investigation, input included.
 *
 * Each call reserves its completion and reasoning caps plus an input
 * allowance. A ceiling of one call's output plus a single dollar refuses the
 * investigation once input from several calls arrives.
 */
export function traceAnalystInvestigationCostCeiling(args: {
  pricing: CustomTokenPricing
  maxOutputTokens: number
  maxReasoningTokens: number
  maxModelRequests: number
  inputUsdPerCall?: number
}): number {
  if (!Number.isSafeInteger(args.maxModelRequests) || args.maxModelRequests <= 0) {
    throw new TypeError('trace analyst cost ceiling requires a positive model request budget')
  }
  if (
    !Number.isFinite(args.pricing.outputUsdPerMillion) ||
    args.pricing.outputUsdPerMillion < 0 ||
    !Number.isSafeInteger(args.maxOutputTokens) ||
    args.maxOutputTokens < 0 ||
    !Number.isSafeInteger(args.maxReasoningTokens) ||
    args.maxReasoningTokens < 0
  ) {
    throw new TypeError('trace analyst cost ceiling requires finite pricing and token caps')
  }
  const outputCost =
    ((args.maxOutputTokens + args.maxReasoningTokens) * args.pricing.outputUsdPerMillion) /
    1_000_000
  const inputUsd = Math.max(
    args.inputUsdPerCall ?? TRACE_ANALYST_INPUT_USD_PER_CALL,
    outputCost * 0.25,
  )
  return Math.ceil((outputCost + inputUsd) * args.maxModelRequests * 1_000_000) / 1_000_000
}

export interface TraceAnalysisEngineRequest {
  analystId: string
  question: string
  instructions: string
  tools: readonly TraceAnalysisToolDescriptor[]
  /**
   * Task material delivered as structured input instead of fetched through
   * tools, for a subject that lives outside any trace store.
   *
   * An engine with a code environment binds these as variables, which is what
   * lets a typed program read the subject with code rather than parse it back
   * out of prompt text. An engine that cannot honour them must throw: dropping
   * them silently would answer a question about material the caller never
   * delivered.
   */
  taskInputs?: Readonly<Record<string, unknown>>
  limits: TraceAnalystLimits
  costLedger: CostLedgerHandle
  costPhase: string
  costTags?: Record<string, string>
  /** Publish the engine's final measured activity, including an investigation that throws. */
  recordActivity?: (activity: TraceAnalysisActivity) => void
  signal?: AbortSignal
  log?: (message: string, fields?: Record<string, unknown>) => void
}

/** Counts owned by the investigation engine, independent of provider billing. */
export interface TraceAnalysisActivity {
  /**
   * Successful model completions used by the engine.
   * The usage receipt may contain more provider attempts when a request fails.
   */
  modelCalls: number
  /** Trace-tool requests admitted for execution, including a tool that later fails. */
  toolCalls: number
}

/** Complete result of one recursive investigation, before registry adaptation. */
export interface TraceAnalysisEngineResult extends TraceAnalysisActivity {
  answer: string
  findings: RawAnalystFinding[]
  /**
   * Why the engine dropped each finding it was given and could not use, in the order it met them.
   * Something was reported and lost, so what `findings` leaves out is not known to be absent.
   * Absent or empty: the engine dropped none.
   */
  rejectedFindings?: readonly string[]
  /** Engine-native steps retained for audit and debugging. */
  trajectory: readonly unknown[]
  runtime: Record<string, unknown>
}

/**
 * A recursive research engine that can inspect traces with bounded tools.
 *
 * Implementations may use DSPy RLM, HALO, another upstream engine, or a
 * caller-owned implementation. The analyst definition and finding contract do
 * not change when the engine changes.
 */
export interface TraceAnalysisEngine {
  readonly id: string
  readonly description: string
  readonly model?: string
  /** Implementation version. Changes whenever execution behavior changes. */
  readonly version: string
  /**
   * Canonical JSON for every effective engine knob not already bound by
   * `version` — endpoint, budgets, timeouts, whether a credential was supplied.
   * Sealed into the exact-run execution plan, so two engines pointed at
   * different providers must not produce the same value. Never carries a
   * secret: a credential is recorded as a boolean.
   */
  readonly executionConfig: Readonly<Record<string, unknown>>
  analyze(request: TraceAnalysisEngineRequest): Promise<TraceAnalysisEngineResult>
}

export function resolveTraceAnalystLimits(
  limits: Partial<TraceAnalystLimits> | undefined,
): TraceAnalystLimits {
  const resolved = { ...DEFAULT_TRACE_ANALYST_LIMITS, ...limits }
  for (const [name, value] of Object.entries(resolved)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new TypeError(`trace analyst ${name} must be a positive safe integer`)
    }
  }
  return resolved
}
