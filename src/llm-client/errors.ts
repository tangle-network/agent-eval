import { AgentEvalError } from '../errors'
import type { LlmCallResult } from './contract'

export class LlmCallError extends AgentEvalError {
  constructor(
    message: string,
    public readonly status: number,
    public readonly body: string,
    public readonly model: string,
  ) {
    super('judge', message)
  }
}

/** A provider response completed and incurred measurable usage, but its content
 *  could not satisfy the caller's response contract. The response envelope is
 *  retained so accounting can commit the receipt before the error propagates. */
export class LlmResponseError extends AgentEvalError {
  constructor(
    message: string,
    public readonly result: LlmCallResult,
    options?: { cause?: unknown },
  ) {
    super('judge', message, options)
  }
}

/**
 * The provider ended the answer on its output cap (`finishReason` `length`). The content is
 * a prefix, so no verdict, score or finding is read from it: the slot is unmeasured, never a
 * recovered answer and never a zero. `result` is the billed response when there is one, so
 * accounting keeps the receipt (`costReceiptFromLlmError`).
 */
export class LlmTruncatedError extends AgentEvalError {
  constructor(
    message: string,
    public readonly model: string,
    public readonly result?: LlmCallResult,
    options?: { cause?: unknown },
  ) {
    super('judge', message, options)
  }
}

/** Throw {@link LlmTruncatedError} when a completed response ended on its output cap. */
export function assertNotTruncated(result: LlmCallResult, actor: string): void {
  if (result.finishReason !== 'length') return
  throw new LlmTruncatedError(
    `${actor}: the answer ended on the output cap (finishReason=length, ` +
      `${result.usage.completionTokens} completion tokens, model=${result.model}); it is unmeasured`,
    result.model,
    result,
  )
}
