/**
 * `flattenOtlpExportToNdjson` — flatten an `OtlpExport` (the shape
 * `exportRunAsOtlp` produces) into the per-line JSON the analyst's
 * `OtlpFileTraceStore` index reads. The SDK owns OTLP decoding; this module
 * selects its collector output or applies the analyst vocabulary and ISO times.
 *
 * Pure function, no I/O — the caller does `.map(JSON.stringify).join('\n')`
 * and writes the file (consumers want control over rotation + naming).
 */

import {
  decodeOtlpTraceExport,
  type OtlpDecodedValue,
  type OtlpFlatSpan,
} from '@tangle-network/agent-trace-contract/otlp'
import type { OtlpExport } from '../trace/otel'
import {
  LLM_INPUT_TOKENS,
  LLM_MODEL_NAME,
  LLM_OUTPUT_TOKENS,
  OPENINFERENCE_SPAN_KIND,
  TOOL_NAME,
} from '../trace/otlp-attributes'
import { createOtlpFlatLine, type OtlpFlatLine } from '../trace/otlp-flat'
import { droppedCounts } from './otlp-span'

export type { OtlpFlatLine } from '../trace/otlp-flat'

export interface FlattenOtlpOptions {
  /** `'openinference'` (default) maps source per-span attributes into the
   *  canonical OpenInference vocabulary the analyst readers consume. `'none'`
   *  passes attributes through untouched. */
  attributeVocabulary?: 'openinference' | 'none'
  /** Override the numeric-kind → otlp-string mapping. */
  kindMap?: Partial<Record<number, string>>
  /** `'scalar'` (default) is the analyst line below. `'collector'` returns
   *  agent-trace-contract's lossless rows: the export's own nanosecond strings
   *  and merged resource + span attributes. */
  projection?: 'scalar' | 'collector'
}

const DEFAULT_KIND_MAP: Record<number, string> = {
  0: 'SPAN_KIND_UNSPECIFIED',
  1: 'SPAN_KIND_INTERNAL',
  2: 'SPAN_KIND_SERVER',
  3: 'SPAN_KIND_CLIENT',
  4: 'SPAN_KIND_PRODUCER',
  5: 'SPAN_KIND_CONSUMER',
}

const STATUS_MAP: Record<number, OtlpFlatLine['status']['code']> = {
  0: 'STATUS_CODE_UNSET',
  1: 'STATUS_CODE_OK',
  2: 'STATUS_CODE_ERROR',
}

function nanoToIso(nano: string): string {
  const ms = Number(nano) / 1_000_000
  return Number.isFinite(ms) ? new Date(ms).toISOString() : new Date(0).toISOString()
}

/**
 * The scalar reading leaves `''` for a list, a structure or bytes, such as the messages of a
 * conversation. Put what the export holds in that place: structures as JSON text.
 */
function restoreStructured(
  scalars: Record<string, OtlpDecodedValue>,
  recorded: Readonly<Record<string, OtlpDecodedValue>>,
): Record<string, OtlpDecodedValue> {
  for (const [key, scalar] of Object.entries(scalars)) {
    if (scalar !== '') continue
    const value = recorded[key] ?? ''
    scalars[key] = typeof value === 'object' ? JSON.stringify(value) : value
  }
  return scalars
}

type Parsed = Record<string, unknown>
const listed = (from: unknown, field: string): Parsed[] => {
  const list = (from as Parsed | null | undefined)?.[field]
  return Array.isArray(list) ? list.filter((one) => typeof one === 'object' && one !== null) : []
}

/** What the recorder left out of each span, by trace and span id. The decoder has no place for it. */
function droppedBySpan(otlpExport: unknown): Map<string, ReturnType<typeof droppedCounts>> {
  const dropped = new Map<string, ReturnType<typeof droppedCounts>>()
  for (const { resource, ...rest } of listed(otlpExport, 'resourceSpans')) {
    for (const span of listed(rest, 'scopeSpans').flatMap((scope) => listed(scope, 'spans'))) {
      const counts = droppedCounts({ ...span, resource })
      if (counts.dropped_attributes_count + counts.dropped_events_count === 0) continue
      dropped.set(JSON.stringify([span.traceId, span.spanId]), counts)
    }
  }
  return dropped
}

/** Mirror selected attributes into the OpenInference vocabulary in place. */
function applyOpenInference(attrs: Record<string, unknown>): void {
  for (const [source, target] of [
    ['llm.model', LLM_MODEL_NAME],
    ['llm.input_tokens', LLM_INPUT_TOKENS],
    ['inference.llm.input_tokens', LLM_INPUT_TOKENS],
    ['llm.output_tokens', LLM_OUTPUT_TOKENS],
    ['inference.llm.output_tokens', LLM_OUTPUT_TOKENS],
    [TOOL_NAME, 'inference.tool.name'],
  ] as const) {
    if (source in attrs && !(target in attrs)) attrs[target] = attrs[source]
  }
  if ('span.kind' in attrs && !(OPENINFERENCE_SPAN_KIND in attrs)) {
    attrs[OPENINFERENCE_SPAN_KIND] = String(attrs['span.kind']).toUpperCase()
  }
}

/**
 * By default, the analyst's line: scalar attribute values, structured ones as
 * JSON text, ISO times, named kind and status codes, and the OpenInference
 * vocabulary. With `{ projection: 'collector' }`, `decodeOtlpTraceExport`'s rows unchanged.
 */
export function flattenOtlpExportToNdjson(
  otlpExport: unknown,
  opts: FlattenOtlpOptions & { projection: 'collector' },
): OtlpFlatSpan[]
export function flattenOtlpExportToNdjson(
  otlpExport: OtlpExport,
  opts?: FlattenOtlpOptions,
): OtlpFlatLine[]
export function flattenOtlpExportToNdjson(
  otlpExport: unknown,
  opts: FlattenOtlpOptions = {},
): OtlpFlatSpan[] | OtlpFlatLine[] {
  if (opts.projection === 'collector') return decodeOtlpTraceExport(otlpExport)
  const legacy = opts
  const kindMap = { ...DEFAULT_KIND_MAP, ...legacy.kindMap }
  // Both readings give one row for each span, in the same order.
  const recorded = decodeOtlpTraceExport(otlpExport)
  const dropped = droppedBySpan(otlpExport)
  return decodeOtlpTraceExport(otlpExport, { attributeValues: 'scalar' }).map((span, index) => {
    const whole = recorded[index]!
    const attributes = restoreStructured(span.span_attributes, whole.span_attributes)
    if ((legacy.attributeVocabulary ?? 'openinference') === 'openinference')
      applyOpenInference(attributes)
    const line = createOtlpFlatLine({
      traceId: span.trace_id,
      spanId: span.span_id,
      parentSpanId: span.parent_span_id,
      name: span.name,
      kind: (span.kind === undefined ? undefined : kindMap[span.kind]) ?? 'SPAN_KIND_UNSPECIFIED',
      startTime: nanoToIso(span.start_time_unix_nano ?? ''),
      endTime: nanoToIso(span.end_time_unix_nano ?? ''),
      statusCode: STATUS_MAP[span.status_code ?? 0] ?? 'STATUS_CODE_UNSET',
      statusMessage: span.status_message,
      resource: {
        attributes: restoreStructured(span.resource_attributes, whole.resource_attributes),
      },
      attributes,
      events: span.events?.map((event, at) => ({
        name: event.name,
        timeUnixNano: event.time_unix_nano,
        ...(event.attributes
          ? {
              attributes: restoreStructured(event.attributes, whole.events?.[at]?.attributes ?? {}),
            }
          : {}),
      })),
    })
    return { ...line, ...dropped.get(JSON.stringify([span.trace_id, span.span_id])) }
  })
}
