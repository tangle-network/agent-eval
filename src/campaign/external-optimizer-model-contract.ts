import { CostReceiptCaptureError, type CostReceiptInput } from '../cost-ledger'
import type { ExternalOptimizerModelExecutionObservation } from './external-optimizer-contracts'

export type ModelProxyPath = '/v1/chat/completions' | '/v1/responses' | '/v1/messages'

export type ModelProxyWire = 'openai' | 'anthropic'

export type UnsequencedExecutionObservation =
  ExternalOptimizerModelExecutionObservation extends infer T
    ? T extends ExternalOptimizerModelExecutionObservation
      ? Omit<T, 'sequence'>
      : never
    : never

export interface ProviderProxyResponse {
  status: number
  contentType: string
  body: Uint8Array
  receipt: CostReceiptInput
  /** A Runtime-owned call failed after returning complete execution evidence. */
  modelCallFailed?: string
  /**
   * Set when an enforcing route violated the output or reasoning limit.
   * Forces a 502. An advisory route leaves this unset and records the overrun
   * on the execution receipt instead.
   */
  usageRejected?: string
}

export class RequestBodyTooLargeError extends Error {}

export class ProviderResponseTooLargeError extends Error {
  constructor() {
    super('optimizer model response exceeds maxResponseBytes')
  }
}

export class MissingModelExecutionError extends Error {}

export class ModelExecutionPersistenceError extends Error {}

export class OwnerModelContractError extends Error {}

/**
 * True when the caller's model function itself is broken: its reply, its
 * execution record or its cost receipt cannot be read. The next call would fail
 * the same way, unlike a provider failure the function reports as one.
 */
export function isModelContractFault(error: Error): boolean {
  return (
    error instanceof OwnerModelContractError ||
    error instanceof MissingModelExecutionError ||
    error instanceof ModelExecutionPersistenceError ||
    error instanceof CostReceiptCaptureError
  )
}
