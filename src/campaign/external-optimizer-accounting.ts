import type { CostLedgerSummary } from '../cost-ledger'
import type { OpenAICompatibleOptimizerModel } from './optimizer-model'

export interface ExternalOptimizerTokenUsage {
  inputTokens: number
  outputTokens: number
  totalTokens: number
  calls: number
  /** Provider requests, including failed attempts before a successful call. */
  requestAttempts?: number
  /**
   * Requests among `requestAttempts` that the agent-eval proxy refused for its
   * request or cost limit; they never reached the model.
   */
  refusedAttempts?: number
}

const TOKEN_USAGE_FIELDS = ['inputTokens', 'outputTokens', 'totalTokens', 'calls'] as const

/** Whether another attempt may still spend: only when every earlier model call is accounted for. */
export function priorExternalOptimizerUsageIsComplete(
  summary: CostLedgerSummary,
  budget: OpenAICompatibleOptimizerModel['budget'],
): boolean {
  return summary.usageComplete && (budget.maxCostUsd === undefined || summary.accountingComplete)
}

export function assertPriorExternalOptimizerUsage(
  summary: CostLedgerSummary,
  budget: OpenAICompatibleOptimizerModel['budget'],
  name: string,
): void {
  if (!priorExternalOptimizerUsageIsComplete(summary, budget)) {
    throw new Error(`${name}: cannot resume optimizer-model work with incomplete bounded usage`)
  }
  if (
    summary.totalCalls > budget.maxRequests ||
    (budget.maxCostUsd !== undefined && summary.totalCostUsd > budget.maxCostUsd + Number.EPSILON)
  ) {
    throw new Error(`${name}: prior optimizer-model usage exceeds the configured budget`)
  }
}

export function assertExternalOptimizerTokenUsage(
  usage: ExternalOptimizerTokenUsage | undefined,
  name: string,
  optimizer: string,
): void {
  if (usage === undefined) return
  for (const field of TOKEN_USAGE_FIELDS) {
    if (!Number.isSafeInteger(usage[field]) || usage[field] < 0) {
      throw new Error(`${name}: ${optimizer} bridge returned invalid tokenUsage.${field}`)
    }
  }
  if (usage.totalTokens !== usage.inputTokens + usage.outputTokens) {
    throw new Error(`${name}: ${optimizer} bridge returned inconsistent tokenUsage.totalTokens`)
  }
  if (
    usage.requestAttempts !== undefined &&
    (!Number.isSafeInteger(usage.requestAttempts) || usage.requestAttempts < usage.calls)
  ) {
    throw new Error(`${name}: ${optimizer} bridge returned invalid tokenUsage.requestAttempts`)
  }
  if (
    usage.refusedAttempts !== undefined &&
    (!Number.isSafeInteger(usage.refusedAttempts) ||
      usage.refusedAttempts < 0 ||
      usage.requestAttempts === undefined ||
      usage.refusedAttempts > usage.requestAttempts - usage.calls)
  ) {
    throw new Error(`${name}: ${optimizer} bridge returned invalid tokenUsage.refusedAttempts`)
  }
}

export function assertExternalOptimizerCompletionCount(
  upstream: ExternalOptimizerTokenUsage | undefined,
  requestAttempts: number,
  successfulCompletions: number,
  name: string,
  optimizer: string,
  /** Requests the proxy refused for its request or cost limit; the optimizer counts them too. */
  refusedRequests = 0,
): void {
  if (!upstream) {
    throw new Error(`${name}: ${optimizer} did not report optimizer token usage`)
  }
  if (
    !Number.isSafeInteger(requestAttempts) ||
    !Number.isSafeInteger(successfulCompletions) ||
    !Number.isSafeInteger(refusedRequests) ||
    refusedRequests < 0 ||
    requestAttempts < 0 ||
    successfulCompletions < 0 ||
    successfulCompletions > requestAttempts
  ) {
    throw new Error(`${name}: optimizer model proxy returned invalid request counts`)
  }
  if (upstream.calls !== successfulCompletions) {
    throw new Error(
      `${name}: ${optimizer} reported ${upstream.calls} successful model calls but the proxy completed ${successfulCompletions} across ${requestAttempts} attempts`,
    )
  }
  if (upstream.refusedAttempts !== undefined && upstream.refusedAttempts !== refusedRequests) {
    throw new Error(
      `${name}: ${optimizer} counted ${upstream.refusedAttempts} refused model attempts but the proxy refused ${refusedRequests}`,
    )
  }
  if (
    upstream.requestAttempts !== undefined &&
    upstream.requestAttempts !== requestAttempts + refusedRequests
  ) {
    throw new Error(
      `${name}: ${optimizer} reported ${upstream.requestAttempts} model attempts but the proxy admitted ${requestAttempts} and refused ${refusedRequests}`,
    )
  }
}
