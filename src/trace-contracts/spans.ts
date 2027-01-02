import {
  ATTR,
  firstNumberAttr,
  firstStringAttr,
  INPUT_TOKEN_ATTR_KEYS,
  MODEL_ATTR_KEYS,
  OUTPUT_TOKEN_ATTR_KEYS,
  resolveSpanKind,
  SPAN_KINDS,
  type SpanKind,
  TOOL_NAME_ATTR_KEYS,
} from '@tangle-network/agent-trace-contract'
import { LLM_CACHE_WRITE_TOKENS, LLM_CACHED_TOKENS } from '../trace/attribute-vocabulary'
import type { ContractSpan } from './types'

// ── Span readers ──────────────────────────────────────────────────────

// Eval kinds whose names are not contract kinds. `tool`, `llm`, and `agent`
// already resolve by upper-casing; `sandbox` and `custom` stay undeclared and
// fall through to inference.
const EVAL_KIND_TO_CONTRACT_KIND: ReadonlyMap<string, SpanKind> = new Map([
  ['judge', 'EVALUATOR'],
  ['retrieval', 'RETRIEVER'],
])

/**
 * The span's contract kind: a declared kind when recognised, else inferred.
 * A top-level `kind` counts as a declaration only when it names a contract
 * kind; OTLP words such as `SPAN_KIND_INTERNAL`, the eval kinds `sandbox` and
 * `custom`, and `UNKNOWN`, which the span projection writes when the producer
 * declared nothing, fall through to the attributes and the name.
 */
export function contractSpanKind(span: ContractSpan): SpanKind {
  const raw = typeof span.kind === 'string' ? span.kind : undefined
  const mapped =
    raw === undefined ? undefined : (EVAL_KIND_TO_CONTRACT_KIND.get(raw) ?? raw.toUpperCase())
  const declared =
    mapped !== undefined &&
    mapped !== 'UNKNOWN' &&
    (SPAN_KINDS as readonly string[]).includes(mapped)
      ? mapped
      : undefined
  const kind = resolveSpanKind({
    ...(declared === undefined ? {} : { kind: declared }),
    name: span.name,
    attributes: span.attributes ?? {},
  })
  // The Vercel AI SDK declares no kind for the entry of a tool call.
  const isToolCall = typeof span.attributes?.['ai.toolCall.name'] === 'string'
  return kind === 'UNKNOWN' && isToolCall ? 'TOOL' : kind
}

/**
 * Tool name: `span.toolName` (typed ToolSpan) → the tool-name attributes
 * (`gen_ai.tool.name`, `tool.name`, ..., `ai.toolCall.name`, `toolName`) → `span.name` when the
 * span is a TOOL span.
 */
export function contractSpanToolName(span: ContractSpan): string | undefined {
  if (typeof span.toolName === 'string') return span.toolName
  const attributes = span.attributes ?? {}
  const fromAttr =
    firstStringAttr(attributes, TOOL_NAME_ATTR_KEYS) ??
    firstStringAttr(attributes, ['ai.toolCall.name', 'toolName'])
  if (fromAttr !== undefined) return fromAttr
  if (typeof span.name === 'string' && contractSpanKind(span) === 'TOOL') return span.name
  return undefined
}

export function spanModel(span: ContractSpan): string | undefined {
  if (typeof span.model === 'string' && span.model.length > 0) return span.model
  return firstStringAttr(span.attributes ?? {}, MODEL_ATTR_KEYS)
}

/**
 * Input plus output tokens, or `undefined` when either side is unrecorded.
 * Input follows the OTel GenAI definition — prompt tokens plus any cache
 * read and cache write tokens the span records — because a cached call's
 * `INPUT_TOKEN_ATTR_KEYS` value (`llm.token_count.prompt` and its aliases)
 * carries only the uncached remainder, and a cache-heavy call can spend far
 * more on cache reads and writes than on that remainder. `llm.maxTotalTokens`
 * would otherwise pass runs at a small fraction of what they actually cost.
 */
export function spanTotalTokens(span: ContractSpan): number | undefined {
  const attributes = span.attributes ?? {}
  const input = finite(span.inputTokens) ?? firstNumberAttr(attributes, INPUT_TOKEN_ATTR_KEYS)
  const output = finite(span.outputTokens) ?? firstNumberAttr(attributes, OUTPUT_TOKEN_ATTR_KEYS)
  if (input === undefined || output === undefined) return undefined
  const cacheRead = firstNumberAttr(attributes, [LLM_CACHED_TOKENS]) ?? 0
  const cacheWrite = firstNumberAttr(attributes, [LLM_CACHE_WRITE_TOKENS]) ?? 0
  return input + output + cacheRead + cacheWrite
}

const ARGUMENT_ATTR_KEYS = [
  'gen_ai.tool.call.arguments',
  'tool.arguments',
  'ai.toolCall.args',
  'input.value',
] as const

export type ArgumentEvidence = { known: true; value: unknown } | { known: false; reason: string }

/** The call's arguments: the typed `args` field, else the argument attributes.
 *  JSON strings are parsed; an unparseable string is kept as a string. */
export function spanArguments(span: ContractSpan): ArgumentEvidence {
  if (span.argsCaptured === false || span.attributes?.['tool.args_captured'] === false) {
    return { known: false, reason: 'arguments were not captured' }
  }
  if (span.args !== undefined) return { known: true, value: parseJsonString(span.args) }
  for (const key of ARGUMENT_ATTR_KEYS) {
    const value = span.attributes?.[key]
    if (value !== undefined && value !== null) return { known: true, value: parseJsonString(value) }
  }
  return { known: false, reason: 'the span carries no argument evidence' }
}

/** Largest explicit tool batch in a model response. A recorder may mirror the
 * same reply in several attributes. Input history and offered tools say nothing
 * about which calls this response requested. */
export function spanToolBatchSize(span: ContractSpan): number {
  const attrs = span.attributes ?? {}
  const count = attrs['tangle.harness_session.requested_tool_calls']
  let size = typeof count === 'number' && Number.isSafeInteger(count) && count > 0 ? count : 0
  const direct = parseJsonString(attrs['ai.response.toolCalls'])
  if (Array.isArray(direct)) {
    size = Math.max(size, direct.filter((call) => typeof call?.toolName === 'string').length)
  }
  for (const key of ['gen_ai.output.messages', 'llm.output_messages', 'output.value']) {
    const raw = attrs[key]
    if (raw == null || (typeof raw === 'string' && !/^\s*(?:\[|\{)/u.test(raw))) continue
    const output = parseJsonString(raw)
    for (const item of Array.isArray(output) ? output : [output]) {
      const msg = parseJsonString(item)
      if (!msg || typeof msg !== 'object' || !('role' in msg) || msg.role !== 'assistant') continue
      if ('tool_calls' in msg && Array.isArray(msg.tool_calls)) {
        size = Math.max(size, msg.tool_calls.filter((call) => definitionName(call)).length)
      }
      if ('parts' in msg && Array.isArray(msg.parts)) {
        const calls = msg.parts.filter(
          (part) => part?.type === 'tool_call' || part?.type === 'tool_use',
        )
        size = Math.max(size, calls.length)
      }
    }
  }
  return size
}

type OfferedTools =
  | { recorded: false }
  | { recorded: true; names: string[] }
  | { recorded: true; unreadable: string }

/** The tool names a span records as offered to the model. */
export function spanOfferedTools(span: ContractSpan): OfferedTools {
  const raw = span.attributes?.[ATTR.toolDefinitions]
  if (raw === undefined || raw === null) return { recorded: false }
  const value = parseJsonString(raw)
  if (!Array.isArray(value)) {
    return { recorded: true, unreadable: `${ATTR.toolDefinitions} is not a list` }
  }
  const names: string[] = []
  for (const entry of value) {
    const name = typeof entry === 'string' ? entry : definitionName(entry)
    if (name === undefined) {
      return {
        recorded: true,
        unreadable: `${ATTR.toolDefinitions} has an entry without a tool name`,
      }
    }
    names.push(name)
  }
  return { recorded: true, names }
}

function definitionName(entry: unknown): string | undefined {
  if (entry === null || typeof entry !== 'object') return undefined
  const record = entry as Record<string, unknown>
  if (typeof record.name === 'string' && record.name.length > 0) return record.name
  const fn = record.function as Record<string, unknown> | undefined
  return fn !== null && typeof fn === 'object' && typeof fn.name === 'string' && fn.name.length > 0
    ? fn.name
    : undefined
}

function parseJsonString(value: unknown): unknown {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

export function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function isSpanError(span: ContractSpan): boolean {
  return typeof span.status === 'string' && /^(?:error|status_code_error)$/i.test(span.status)
}
