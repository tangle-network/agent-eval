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

/** Names of fields that hold what an entry put out. */
export const OUTPUT_FIELD = /(?:^|[._])(?:output|result|completions?|response)(?:[._]|$)/iu
const FINISH_FIELD = /(?:finish|stop)_?reasons?$/iu
/** How a message, a part of one or a call begins, also when it is cut off in its first key. */
const MESSAGE_KEYS = [
  'role|type|id|index|parts|content|text|messages?|choices|candidates|generations',
  '(?:finish|stop)_?reason|tool_?calls|function_?call',
].join('|')
const MESSAGE_START = new RegExp(`^[[{\\s]*["'](?:[^"']*$|(?:${MESSAGE_KEYS})["'])`, 'iu')
/** The type of a part that holds only the model's own words. */
const WORDS_TYPE = /(?:^|_)text$|^(?:reasoning|thinking|refusal)$/u
const STOPPED_FOR_A_TOOL = /^(?:tool|function)[ _-]?(?:calls?|use)$/iu
/** What a requested call holds besides its name. */
const CALL_INPUTS = ['arguments', 'args', 'input', 'argumentsJson', 'parameters'] as const

/** What the name or type of a message part says it is: `tool_use`, `functionCall`, `tool-result` and their like. */
export function toolPart(name: string): 'call' | 'result' | null {
  const word = name.toLowerCase().replace(/[^a-z]/gu, '')
  if (/(?:tool|function)(?:call)?(?:result|response|output)$/u.test(word)) return 'result'
  return /(?:tool|function)(?:calls?|use)(?:name|arguments(?:json)?)?$/u.test(word) ? 'call' : null
}

/** Whether a part of an output holds only the model's own words, or what a tool returned. */
function isWordsOrResult(part: object): boolean {
  const { type, role } = part as { type?: unknown; role?: unknown }
  if (role === 'tool') return true
  return typeof type === 'string' && (WORDS_TYPE.test(type) || toolPart(type) === 'result')
}

/** A call that a model asked for, by the id it gave and the tool it named, where these are recorded. */
export interface ToolRequest {
  readonly id: string | null
  readonly tool: string | null
}

/**
 * The calls a model asked for in what one entry put out. What went into the entry is not read: it
 * holds the requests of earlier turns. An exporter can record one output in several fields, so the
 * field with the most requests stands for the entry. `cut`: that field is no longer whole, or no
 * field holds a request and one is not whole. An entry that says the model stopped for another
 * reason than a tool is never `cut`.
 */
export function spanToolRequests(span: ContractSpan): { requests: ToolRequest[]; cut: boolean } {
  const isOutput = (field: string) => OUTPUT_FIELD.test(field) || FINISH_FIELD.test(field)
  const events: unknown = span.attributes?.['span.events']
  const told = (Array.isArray(events) ? events : []).map((event: unknown) => {
    const { name, attributes } = (event ?? {}) as { name?: unknown; attributes?: unknown }
    const choice = typeof name === 'string' && /(?:choice|completion)$/iu.test(name)
    return recordedFields(attributes).filter(([field]) => choice || isOutput(field))
  })
  const fields = recordedFields(span.attributes).filter(([field]) => isOutput(field))
  const toldAs: unknown[] = told.map((event) => Object.fromEntries(event))
  const outputs: Array<[field: string, value: unknown]> = [...fields, ['', toldAs]]
  // Deep in an output, a text that is no message may be the model's own words or data.
  const mayHideCall = (text: string, holder: string, parent: object | null) =>
    isCutStructure(text) &&
    (parent === null ||
      toolPart(holder) === 'call' ||
      toldAs.includes(parent) ||
      (holder !== 'text' && MESSAGE_START.test(text) && !isWordsOrResult(parent)))
  let requests: ToolRequest[] = []
  let cut = false
  const stops: string[] = []
  for (const [field, stored] of outputs) {
    const found = new Map<string, ToolRequest>()
    let isCut = false
    walk(stored, field, (value, holder, parent) => {
      if (typeof value === 'string') {
        if (FINISH_FIELD.test(holder)) stops.push(value)
        isCut ||= mayHideCall(value, holder, parent)
      }
      const request = requestOf(value, holder)
      // One output can hold a request twice, as the provider wrote it and as a library read it.
      const key = request?.id ?? `#${found.size}`
      if (request !== null && (request.tool !== null || !found.has(key))) found.set(key, request)
      return request !== null
    })
    if (found.size > requests.length) {
      requests = [...found.values()]
      cut = isCut
    } else if (found.size === requests.length) {
      cut = found.size === 0 ? cut || isCut : cut && isCut
    }
  }
  const forTool = stops.some((stop) => STOPPED_FOR_A_TOOL.test(stop))
  cut &&= forTool || stops.length === 0
  if (requests.length === 0 && forTool && !cut) requests = [{ id: null, tool: null }]
  return { requests, cut }
}

/** The ids of calls that were refused before they ran, as the results in an entry's messages say. */
export function spanRefusedCalls(span: ContractSpan): string[] {
  const refused: string[] = []
  for (const [field, stored] of recordedFields(span.attributes)) {
    walk(stored, field, (value) => {
      if (typeof value !== 'object' || value === null) return false
      const result = value as Record<string, unknown>
      const typed =
        result.role === 'tool' ||
        (typeof result.type === 'string' && toolPart(result.type) === 'result')
      const id = firstText(
        result.tool_call_id,
        result.tool_use_id,
        ...(typed ? [result.toolCallId, result.call_id, result.id] : []),
      )
      if (id === null) return false
      let says = false
      const lookFor = (text: unknown) => {
        says ||= typeof text === 'string' && REFUSAL.test(text)
        return says
      }
      // Its text is read as it stands: a structure in it is what the tool returned.
      walk(value, '', lookFor, (text) => text)
      if (says) refused.push(id)
      return true
    })
  }
  return refused
}

/**
 * How a program says that it did not run a call. It speaks of the call itself: a tool that ran can
 * return "permission denied" too.
 */
const REFUSED =
  "(?:denied|rejected|declined|refused|not (?:approved|allowed|granted)|haven't granted)"
const REFUSAL = new RegExp(
  `^[^\\n]{0,80}?\\b(?:${[
    `tool (?:use|call|execution) (?:(?:was|is|has been) )?${REFUSED}`,
    `permissions? to use [^\\n]{1,200}? ${REFUSED}`,
    `(?:${REFUSED}|doesn't want to proceed with) (?:the|this|your) tool (?:use|call)`,
  ].join('|')})\\b`,
  'iu',
)

function requestOf(value: unknown, holder: string): ToolRequest | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const call = value as Record<string, unknown>
  const type = typeof call.type === 'string' ? call.type : ''
  // A tool that the provider runs is named by the type alone, as in `web_search_call`.
  const [, provided = null] = /^(.+)_call$/u.exec(type) ?? []
  const inner = (typeof call.function === 'object' ? (call.function ?? {}) : {}) as typeof call
  const id = firstText(call.call_id, call.toolCallId, call.tool_call_id, call.id)
  const hasInput = CALL_INPUTS.some((input) => input in call || input in inner)
  const named = firstText(call.name, call.toolName, call.tool_name, inner.name)
  const typed = toolPart(type) === 'call'
  // Other data can have a type like `phone_call`, so the item has to hold more of a call than that.
  const holdsCall = named !== null || hasInput || (id !== null && typeof call.status === 'string')
  const isItem = provided !== null && holdsCall
  if (!typed && !isItem && toolPart(holder) !== 'call') return null
  const tool = named ?? (typed ? null : provided)
  return tool === null && !hasInput ? null : { id, tool }
}

const firstText = (...values: readonly unknown[]): string | null =>
  values.find((value): value is string => typeof value === 'string' && value !== '') ?? null

/**
 * Visit every value of a structure with the field that holds it, at any depth, until `visit` says
 * it is done with one. A part that was stored as text is read as the structure it was. `parent` is
 * what holds the value directly, and null at the top.
 */
function walk(
  stored: unknown,
  field: string,
  visit: (value: unknown, holder: string, parent: object | null) => boolean,
  read: (value: unknown) => unknown = parseStructure,
): void {
  type Step = { value: unknown; holder: string; parent: object | null }
  const left: Step[] = [{ value: stored, holder: field, parent: null }]
  for (let next = left.pop(); next !== undefined; next = left.pop()) {
    const { holder, parent } = next
    const value = read(next.value)
    if (visit(value, holder, parent) || typeof value !== 'object' || value === null) continue
    for (const [key, child] of Object.entries(value)) {
      left.push({ value: child, holder: /^\d+$/u.test(key) ? holder : key, parent: value })
    }
  }
}

type Fields = Record<string, unknown>

/** Attributes as they were before an exporter wrote them as text, or a list as one field for each value in it. */
function recordedFields(attributes: unknown): Array<[field: string, value: unknown]> {
  const fields: Array<[string, unknown]> = []
  const lists = new Map<string, Fields>()
  for (const [name, value] of Object.entries(attributes ?? {})) {
    const [, list, path] = /^(.+?)\.(\d+(?:\..+)?)$/u.exec(name) ?? []
    if (list === undefined || path === undefined) {
      fields.push([name, parseJsonString(value)])
      continue
    }
    // Without a prototype, so that no name in a record can reach one.
    let node = lists.get(list) ?? (Object.create(null) as Fields)
    lists.set(list, node)
    const steps = path.split('.')
    const last = steps.pop()!
    for (const step of steps) {
      const held = node[step]
      const isOurs = typeof held === 'object' && held && Object.getPrototypeOf(held) === null
      const inner = (isOurs ? held : Object.create(null)) as Fields
      node[step] = inner
      node = inner
    }
    node[last] = value
  }
  return [...fields, ...lists]
}

const parseStructure = (value: unknown): unknown =>
  typeof value === 'string' && /^\s*[[{]/u.test(value) ? parseJsonString(value) : value

/** Whether a text begins as a structure does. One that could be parsed is no text any more. */
const isCutStructure = (text: string): boolean =>
  /^\s*(?:\{\s*["']|\[\s*[[{])/u.test(text)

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
