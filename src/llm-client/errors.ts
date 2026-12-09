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

/** Why a requested reasoning effort did not run as requested. */
export type LlmReasoningEffortRefusal =
  /** The request set `thinking` to a mode the effort contradicts (`none` with thinking
   *  enabled, or a reasoning rung with thinking disabled). Refused before any call. */
  | 'contradicts-thinking'
  /** The provider answered HTTP 400 naming the effort control: this model does not accept it. */
  | 'provider-rejected'
  /** The provider accepted `none` but reported reasoning tokens: it ignored the control. */
  | 'not-honored'

/**
 * A requested reasoning effort that the call cannot run at. The effort is an axis a
 * measurement is named by, so a value a model ignores or rejects fails the call instead of
 * running it at the provider default under the requested label. `result` holds the billed
 * response when the provider answered (`not-honored`), so accounting keeps the receipt.
 */
export class LlmReasoningEffortError extends AgentEvalError {
  constructor(
    message: string,
    public readonly refusal: LlmReasoningEffortRefusal,
    public readonly effort: string,
    public readonly model: string,
    public readonly result?: LlmCallResult,
    options?: { cause?: unknown },
  ) {
    super('judge', message, options)
  }
}
