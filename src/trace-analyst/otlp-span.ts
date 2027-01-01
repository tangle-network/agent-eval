/**
 * Canonical OTLP-flat-line readers shared by every consumer of the
 * OTLP-JSONL wire shape (one OTLP span per line; the form
 * `flattenOtlpExportToNdjson` produces and the form AppWorld / HALO
 * emit via their OpenInference OTLP exporter).
 *
 * `OtlpFileTraceStore` indexes spans with these; `otlpToRunRecords`
 * aggregates spans into `RunRecord`s with the same readers. One parser,
 * one vocabulary — a divergence between the analyst's view of a trace and
 * the RunRecord projected from it is a class of bug this consolidation
 * removes by construction.
 *
 * Vocabulary. The readers understand BOTH dialects that appear in the
 * wild:
 *   - the substrate's own `llm.*` / `tool.*` / `span.kind` attributes
 *     (`flattenSpanAttributes` in `trace/otel.ts`), and
 *   - the OpenInference / inference-export attributes AppWorld / HALO
 *     emit (`openinference.span.kind`, `inference.observation_kind`,
 *     `inference.llm.input_tokens`, `llm.token_count.prompt`, …).
 *
 * Pure, no I/O.
 */

import { ATTR, declaredSpanKind } from '@tangle-network/agent-trace-contract'
import { LLM_MODEL_ATTR_KEYS, TOOL_NAME_ATTR_KEYS } from '../trace/otlp-attributes'
import type { TraceAnalystSpan, TraceAnalystSpanStatus } from './types'

/** What stands for a time that nobody recorded: the epoch, as exporters write it. */
export const UNKNOWN_INSTANT = new Date(0).toISOString()

/** The structural fields a flat OTLP-JSONL line projects to: the analyst's span view. */
export type ProjectedOtlpSpan = TraceAnalystSpan & { status_message: string | undefined }

/**
 * Project one parsed OTLP-JSONL object to `ProjectedOtlpSpan`, or `null`
 * when the line is missing the mandatory `trace_id` + `span_id`.
 */
export function projectOtlpFlatLine(raw: Record<string, unknown>): ProjectedOtlpSpan | null {
  const trace_id = rawStringField(raw, 'trace_id') ?? rawStringField(raw, 'traceId')
  const span_id = rawStringField(raw, 'span_id') ?? rawStringField(raw, 'spanId')
  if (!trace_id || !span_id) return null

  const rawParentId =
    rawStringField(raw, 'parent_span_id') ?? rawStringField(raw, 'parentSpanId') ?? null
  const parent_id = normalizeParentSpanId(trace_id, span_id, rawParentId)
  const name = rawStringField(raw, 'name') ?? 'unknown'
  const start_time = rawStringField(raw, 'start_time') ?? rawStringField(raw, 'startTime') ?? ''
  const end_time =
    rawStringField(raw, 'end_time') || rawStringField(raw, 'endTime') || UNKNOWN_INSTANT

  const status = readOtlpStatus(raw)
  const attributes = extractOtlpAttributes(raw)

  const service_name =
    asString(attributes['service.name']) ??
    asString(attributes['resource.attributes.service.name']) ??
    null
  const agent_name =
    asString(attributes['agent.name']) ??
    asString(attributes['inference.agent.name']) ??
    asString(attributes['inference.agent_name']) ??
    asString(attributes[ATTR.agentName]) ??
    asString(attributes['tangle.node.label']) ??
    null
  const model_name = firstStringAttr(attributes, LLM_MODEL_ATTR_KEYS)
  const tool_name = firstStringAttr(attributes, TOOL_NAME_ATTR_KEYS)

  const kind = declaredSpanKind({ attributes }).kind ?? 'UNKNOWN'

  let duration_ms = 0
  if (start_time && end_time) {
    const a = spanEpochMillis(start_time)
    const b = spanEpochMillis(end_time)
    if (a !== null && b !== null) duration_ms = Math.max(0, b - a)
  }

  return {
    trace_id,
    span_id,
    parent_span_id: parent_id && parent_id.length > 0 ? parent_id : null,
    name,
    kind,
    start_time,
    end_time,
    duration_ms,
    status: status.code,
    status_message: status.message,
    service_name,
    agent_name,
    model_name,
    tool_name,
    attributes,
  }
}

function normalizeParentSpanId(
  traceId: string,
  spanId: string,
  parentId: string | null,
): string | null {
  if (!parentId) return null
  const prefix = `${traceId}:`
  return spanId.startsWith(prefix) && !parentId.startsWith(prefix)
    ? `${prefix}${parentId}`
    : parentId
}

function readOtlpStatus(raw: Record<string, unknown>): {
  code: TraceAnalystSpanStatus
  message: string | undefined
} {
  const status = raw.status
  if (status && typeof status === 'object' && !Array.isArray(status)) {
    const codeRaw = (status as Record<string, unknown>).code
    const code: TraceAnalystSpanStatus =
      codeRaw === 'STATUS_CODE_OK' || codeRaw === 'OK'
        ? 'OK'
        : codeRaw === 'STATUS_CODE_ERROR' || codeRaw === 'ERROR'
          ? 'ERROR'
          : 'UNSET'
    const messageRaw = (status as Record<string, unknown>).message
    const message = typeof messageRaw === 'string' && messageRaw.length > 0 ? messageRaw : undefined
    return { code, message }
  }
  return { code: 'UNSET', message: undefined }
}

/**
 * Flatten OTLP `attributes` + `resource.attributes` into a single
 * dotted-key map. Span attributes override resource attributes when keys
 * overlap. Nested objects/arrays are preserved as-is.
 *
 * `span.events` holds what was recorded inside the span, such as the messages
 * of a conversation. Without it a span would look whole to a reader who was
 * never shown them. `span.dropped` is there for a span whose recorder left out a part.
 */
export function extractOtlpAttributes(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const resource = raw.resource
  if (resource && typeof resource === 'object' && !Array.isArray(resource)) {
    const ra = (resource as Record<string, unknown>).attributes
    if (ra && typeof ra === 'object' && !Array.isArray(ra)) {
      for (const [k, v] of Object.entries(ra as Record<string, unknown>)) {
        out[k] = v
      }
    }
  }
  const spanAttrs = raw.attributes
  if (spanAttrs && typeof spanAttrs === 'object' && !Array.isArray(spanAttrs)) {
    for (const [k, v] of Object.entries(spanAttrs as Record<string, unknown>)) {
      out[k] = v
    }
  }
  if (Array.isArray(raw.events) && raw.events.length > 0) out['span.events'] = raw.events
  const { dropped_attributes_count: attributes, dropped_events_count: events } = droppedCounts(raw)
  if (attributes + events > 0) {
    out[DROPPED_PARTS] = `left out by the recorder: attributes ${attributes}, events ${events}`
  }
  return out
}

/** The attribute that says how much of a span its recorder left out. */
export const DROPPED_PARTS = 'span.dropped'

/**
 * How many attributes and events of a span its recorder left out. OpenTelemetry counts what went
 * over a limit, on the span, on each of its events and on the resource.
 */
export function droppedCounts(raw: Record<string, unknown>): {
  dropped_attributes_count: number
  dropped_events_count: number
} {
  const count = (from: unknown, snake: string, camel: string): number => {
    if (typeof from !== 'object' || from === null) return 0
    const stated = from as Record<string, unknown>
    const value = Number(stated[snake] ?? stated[camel])
    return value > 0 ? value : 0
  }
  const parts = [raw, raw.resource, ...(Array.isArray(raw.events) ? raw.events : [])]
  return {
    dropped_attributes_count: parts.reduce<number>(
      (sum, part) => sum + count(part, 'dropped_attributes_count', 'droppedAttributesCount'),
      0,
    ),
    dropped_events_count: count(raw, 'dropped_events_count', 'droppedEventsCount'),
  }
}

function rawStringField(raw: Record<string, unknown>, key: string): string | undefined {
  const v = raw[key]
  return typeof v === 'string' ? v : undefined
}

export function asString(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null
}

/** First non-empty string value across a list of candidate attribute keys. */
export function firstStringAttr(
  attrs: Record<string, unknown>,
  keys: readonly string[],
): string | null {
  for (const k of keys) {
    const s = asString(attrs[k])
    if (s !== null) return s
  }
  return null
}

/** The last instant a `Date` can hold, in epoch millis. */
const LAST_INSTANT = 8.64e15

/**
 * Parse a span timestamp to epoch millis, or null when empty, unparseable or no
 * date at all, as a count of nanoseconds in a millisecond field is. The
 * OTLP readers accept BOTH ISO-8601 and epoch-millis-string dialects, so raw
 * string comparison (`<`, `localeCompare`) mis-orders across dialects and
 * `Date.parse` returns NaN for a bare epoch-millis string.
 */
export function spanEpochMillis(ts: string | undefined | null): number | null {
  if (!ts) return null
  const n = /^\d+$/.test(ts) ? Number(ts) : Date.parse(ts)
  return Number.isNaN(n) || n > LAST_INSTANT ? null : n
}

/** The last time a span states: its end, or its start while the end is not known. */
export const lastStatedTime = (span: Pick<TraceAnalystSpan, 'start_time' | 'end_time'>): string =>
  compareSpanTime(span.end_time, span.start_time) < 0 ? span.start_time : span.end_time

/**
 * Order comparator for span timestamps across mixed ISO/epoch dialects.
 * Timestamps that are no instant sort as epoch 0 (earliest), never NaN (which
 * would make the sort non-deterministic).
 */
export function compareSpanTime(a: string, b: string): number {
  return (spanEpochMillis(a) ?? 0) - (spanEpochMillis(b) ?? 0)
}
