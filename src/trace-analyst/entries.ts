/** When the entries of a trace were recorded. */

import { spanEpochMillis } from './otlp-span'

/**
 * When something was recorded, in epoch milliseconds; null when its stamp does not say. Exporters,
 * the OTLP readers of this package among them, write the epoch itself for a time they do not know,
 * such as the end of a span that is still open.
 */
export function recordedInstant(stamp: string): number | null {
  return spanEpochMillis(stamp) || null
}
