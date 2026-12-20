/**
 * Where a session came from. Every native session (`codex`, `claude-code`, `opencode`, `kimi-code`,
 * `pi`) is read through @tangle-network/harness-sessions, which owns each harness's record format;
 * `pi-graph` is the graph IR a Pi graph run exports (`nodes[].ir.kind`), which is not a session.
 */

import { type HarnessSession, readSessionInput } from '@tangle-network/harness-sessions'
import { isRecord } from '../../llm-client/json'
import { record, stringField, timestampMs as timestamp } from './code-agent-fields'
import { sessionIdFromEntries } from './code-agent-identity'

export type CodeAgentSessionSource =
  | 'codex'
  | 'claude-code'
  | 'opencode'
  | 'kimi-code'
  | 'pi'
  | 'pi-graph'

export type CodeAgentSessionTerminalStatus = 'completed' | 'failed' | 'unknown'

export type CodeAgentSessionActionKind = 'tool' | 'patch' | 'terminal' | 'graph-completion'

export type CodeAgentSessionActionSurface =
  | 'tool'
  | 'mcp'
  | 'subagent'
  | 'skill'
  | 'hook'
  | 'web'
  | 'code'

export type CodeAgentSessionActionStatus = 'started' | 'completed' | 'failed' | 'unknown'

export interface CodeAgentSessionExecutionReceipt {
  exitCode: number
  startedAtMs?: number
  completedAtMs?: number
}

export interface CodeAgentSessionAction {
  id: string
  stepIndex: number
  kind: CodeAgentSessionActionKind
  surface: CodeAgentSessionActionSurface
  name: string
  status: CodeAgentSessionActionStatus
  timestampMs?: number
  costUsd?: number
  metadata: Record<string, unknown>
}

export interface CodeAgentSessionObservation {
  source: CodeAgentSessionSource
  sessionId: string
  finalText: string | null
  terminal: {
    status: CodeAgentSessionTerminalStatus
    explicit: boolean
  }
  actions: CodeAgentSessionAction[]
}

interface ObserveCodeAgentSessionOptions {
  source: CodeAgentSessionSource
  entries: unknown[]
  sourcePath?: string
  execution?: CodeAgentSessionExecutionReceipt
}

interface SessionProjection {
  finalText: string | null
  terminal: CodeAgentSessionTerminalStatus
  explicitTerminal: boolean
  actions: CodeAgentSessionAction[]
}

/**
 * Project one provider session into the exact user-visible answer and a
 * provider-neutral action stream. Raw prompts, tool inputs, and tool outputs
 * stay out of this projection; callers retain the source JSONL as evidence.
 */
export function observeCodeAgentSession(
  options: ObserveCodeAgentSessionOptions,
): CodeAgentSessionObservation {
  const entries = options.entries.filter(isRecord)
  const projection = projectionFor(options.source, entries)
  const terminal = terminalWithExecution(projection, options.execution)
  return {
    source: options.source,
    sessionId:
      sessionIdFromEntries(options.source, entries) ??
      fallbackSessionId(options.source, options.sourcePath),
    finalText: projection.finalText,
    terminal,
    actions: projection.actions,
  }
}

function projectionFor(
  source: CodeAgentSessionSource,
  entries: Record<string, unknown>[],
): SessionProjection {
  switch (source) {
    case 'codex':
    case 'claude-code':
    case 'opencode':
    case 'kimi-code':
      return sessionProjection(source, entries)
    case 'pi':
      return piSessionProjection(entries)
    case 'pi-graph':
      return piGraphProjection(entries)
  }
}

/**
 * A native session folded by the shared reader: one action per tool call, one code action per
 * patch the session tallies, one hook action per hook record it tallies, the last answer, and the
 * ending, with one terminal action when the ending is explicit. The ending is explicit when the session recorded one: a turn that completed
 * or aborted, a response that ended its turn, or a result or error record.
 */
function sessionProjection(harness: string, entries: Record<string, unknown>[]): SessionProjection {
  const session = readSessionInput(harness, { records: entries })
  const actions = toolActions(session, `${harness}-tool-call`)
  const { succeeded, failed, attempts } = session.tally.patches
  for (let n = 0; n < attempts; n += 1) {
    actions.push(
      actionFor({
        id: `patch-${actions.length}`,
        stepIndex: actions.length,
        kind: 'patch',
        surface: 'code',
        name: 'patch',
        status: n < succeeded ? 'completed' : n < succeeded + failed ? 'failed' : 'unknown',
        metadata: { sourceEventType: `${harness}-patch` },
      }),
    )
  }
  const records = session.tally.records
  // A system record a hook wrote (Claude Code's `stop_hook_summary`), tallied as `system:<subtype>`.
  for (const [key, count] of Object.entries(records)) {
    if (!key.startsWith('system:') || !key.includes('hook')) continue
    for (let n = 0; n < count; n += 1) {
      actions.push(
        actionFor({
          id: `hook-${actions.length}`,
          stepIndex: actions.length,
          kind: 'tool',
          surface: 'hook',
          name: key.slice('system:'.length),
          status: 'unknown',
          metadata: { sourceEventType: `${harness}-hook` },
        }),
      )
    }
  }
  const open = session.ending.status === 'open'
  // A result or error record is the CLI reporting its own end; the reader folds a Claude Code
  // `result` into the ending. One the reader leaves open (an `error` record a reader does not
  // fold) is an abnormal end. An earlier closed turn in a session the reader leaves open is not an
  // ending.
  const reportedEnd = (records['record:result'] ?? 0) + (records['record:error'] ?? 0) > 0
  const explicitTerminal =
    reportedEnd ||
    (!open &&
      (session.tally.turns.completed + session.tally.turns.aborted > 0 ||
        session.modelCalls.some((call) => call.stopReason === 'end_turn')))
  // The reader does not fold a result record's own verdict, so a session it closes can still have
  // ended in `is_error: true` (`error_max_turns`, `error_during_execution`). That verdict decides.
  const reportedFailure = entries.some(
    (entry) =>
      entry.type === 'result' &&
      (entry.is_error === true ||
        (typeof entry.subtype === 'string' && entry.subtype.startsWith('error'))),
  )
  const endedInFailure =
    session.ending.status === 'error' ||
    session.ending.status === 'aborted' ||
    (open && reportedEnd) ||
    reportedFailure
  if (explicitTerminal) {
    actions.push(
      actionFor({
        id: `terminal-${actions.length}`,
        stepIndex: actions.length,
        kind: 'terminal',
        surface: 'tool',
        name: session.ending.status,
        status: endedInFailure ? 'failed' : 'completed',
        timestampMs: timestamp(session.ending.at ?? session.endedAt),
        metadata: { sourceEventType: `${harness}-ending` },
      }),
    )
  }
  return {
    finalText: lastAnswer(session),
    terminal: explicitTerminal ? (endedInFailure ? 'failed' : 'completed') : 'unknown',
    explicitTerminal,
    actions,
  }
}

function toolActions(session: HarnessSession, sourceEventType: string): CodeAgentSessionAction[] {
  return session.toolCalls.map((call, index) =>
    actionFor({
      id: call.id,
      stepIndex: index,
      kind: 'tool',
      surface: surfaceForTool(call.name),
      name: call.name,
      status:
        call.status === 'completed'
          ? 'completed'
          : call.status === 'error'
            ? 'failed'
            : call.status === 'pending'
              ? 'started'
              : 'unknown',
      timestampMs: timestamp(call.startedAt),
      metadata: { sourceEventType },
    }),
  )
}

function lastAnswer(session: HarnessSession): string | null {
  const answer = [...session.messages]
    .reverse()
    .find(
      (m) =>
        m.role === 'assistant' && m.actor === 'agent' && m.parts.some((p) => p.type === 'text'),
    )
  return answer ? answer.parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n') : null
}

/** A native Pi session, folded by the shared reader: one action per tool call, the last answer, the ending. */
function piSessionProjection(entries: Record<string, unknown>[]): SessionProjection {
  const session = readSessionInput('pi', { records: entries })
  const status = session.ending.status
  return {
    finalText: lastAnswer(session),
    terminal:
      status === 'completed'
        ? 'completed'
        : status === 'error' || status === 'aborted'
          ? 'failed'
          : 'unknown',
    explicitTerminal: status !== 'open',
    actions: toolActions(session, 'pi-tool-call'),
  }
}

function piGraphProjection(entries: Record<string, unknown>[]): SessionProjection {
  const actions: CodeAgentSessionAction[] = []
  let terminal: CodeAgentSessionTerminalStatus = 'unknown'
  let explicitTerminal = false
  for (const entry of entries) {
    const nodes = Array.isArray(entry.nodes) ? entry.nodes : []
    for (const value of nodes) {
      const node = record(value)
      const ir = record(node?.ir) ?? node
      const kind = stringField(ir ?? {}, 'kind')
      if (kind === 'ToolInvocation') {
        actions.push(
          actionFor({
            id:
              stringField(ir ?? {}, 'id') ??
              stringField(node ?? {}, 'id') ??
              `tool-${actions.length}`,
            stepIndex: actions.length,
            kind: 'tool',
            surface: 'tool',
            name: stringField(ir ?? {}, 'name') ?? 'graph-tool',
            status: 'started',
            timestampMs: timestamp(ir?.createdAt),
            metadata: { sourceEventType: 'graph-node', graphKind: kind },
          }),
        )
      }
      if (kind === 'ToolResult') {
        const prior = [...actions].reverse().find((action) => action.kind === 'tool')
        if (prior) prior.status = 'completed'
      }
      if (kind === 'CompletionDecision') {
        terminal = 'completed'
        explicitTerminal = true
        actions.push(
          actionFor({
            id:
              stringField(ir ?? {}, 'id') ??
              stringField(node ?? {}, 'id') ??
              `completion-${actions.length}`,
            stepIndex: actions.length,
            kind: 'graph-completion',
            surface: 'tool',
            name: 'complete',
            status: 'completed',
            timestampMs: timestamp(ir?.createdAt),
            metadata: { sourceEventType: 'graph-node', graphKind: kind },
          }),
        )
      }
    }
  }
  return { finalText: null, terminal, explicitTerminal, actions }
}

interface CodexItemEvent {
  eventType: 'item.started' | 'item.completed'
  item: Record<string, unknown>
}

/**
 * Codex writes the same session items on two transports. The app-server stream
 * of `codex exec --json` puts an item at the top level under `item.started` or
 * `item.completed` and names its type in snake_case. A rollout file under
 * `~/.codex/sessions` wraps the same item in an `event_msg` entry under
 * `payload.item_started` or `payload.item_completed` and names its type in
 * PascalCase. Read both here so one branch serves both transports.
 */
function codexItemEvent(entry: Record<string, unknown>): CodexItemEvent | null {
  const entryType = stringField(entry, 'type')
  if (entryType === 'item.started' || entryType === 'item.completed') {
    const item = record(entry.item)
    return item ? { eventType: entryType, item } : null
  }
  if (entryType !== 'event_msg') return null
  const payload = record(entry.payload)
  const payloadType = payload ? stringField(payload, 'type') : undefined
  if (payloadType !== 'item_started' && payloadType !== 'item_completed') return null
  const item = record(payload?.item)
  if (!item) return null
  const itemType = codexItemType(stringField(item, 'type'))
  return {
    eventType: payloadType === 'item_started' ? 'item.started' : 'item.completed',
    item: itemType === undefined ? item : { ...item, type: itemType },
  }
}

/**
 * A rollout item type differs from its app-server name by case alone, except
 * `CollabAgentToolCall`, which the app-server calls `collab_tool_call`. Convert
 * the case mechanically so a new item type still arrives under a stable name.
 */
function codexItemType(itemType: string | undefined): string | undefined {
  if (itemType === undefined || !/^[A-Z]/.test(itemType)) return itemType
  if (itemType === 'CollabAgentToolCall') return 'collab_tool_call'
  return itemType.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
}

export function hasCodexTranscriptStream(entries: Record<string, unknown>[]): boolean {
  return entries.some((entry) => stringField(entry, 'type') === 'response_item')
}

/**
 * A rollout file records each turn twice: `response_item` holds the model
 * transcript and the item stream holds the execution record. The app-server
 * transport sends no `response_item` entry at all. So `response_item` keeps the
 * tool call, reasoning, and assistant message accounting wherever it is
 * present, and the item stream adds only the facts a `response_item` cannot
 * express. Counting both streams together doubles the totals: a 186-file
 * rollout corpus holds 58,752 `Reasoning` items against 58,893 `reasoning`
 * response items, and 49,694 `CommandExecution` items against 52,183 response
 * item tool calls.
 *
 * A collaboration or subagent item states no fact of its own here. Its id is
 * either the id of a response item that the same file already reports, or the
 * id of a command that ran inside the sandbox, which the enclosing response
 * item already counts. Over the same corpus, all 320 collaboration items and
 * all 523 subagent items that match a response item resolve to an action that
 * `surfaceForTool` already marks `subagent`, and the 1,434 that match nothing
 * would each add a second action for one operation.
 */
function isCodexExecutionOnlyItem(itemType: string | undefined): boolean {
  return (
    itemType === 'file_change' || itemType === 'user_message' || itemType === 'context_compaction'
  )
}

export function admittedCodexItem(
  entry: Record<string, unknown>,
  transcriptStream: boolean,
): CodexItemEvent | null {
  const event = codexItemEvent(entry)
  if (!event) return null
  if (!transcriptStream) return event
  return isCodexExecutionOnlyItem(stringField(event.item, 'type')) ? event : null
}

function terminalWithExecution(
  projection: SessionProjection,
  execution: CodeAgentSessionExecutionReceipt | undefined,
): CodeAgentSessionObservation['terminal'] {
  if (!execution) {
    return { status: projection.terminal, explicit: projection.explicitTerminal }
  }
  assertExecutionReceipt(execution)
  return {
    status: execution.exitCode !== 0 || projection.terminal === 'failed' ? 'failed' : 'completed',
    explicit: true,
  }
}

function assertExecutionReceipt(receipt: CodeAgentSessionExecutionReceipt): void {
  if (!Number.isSafeInteger(receipt.exitCode)) {
    throw new Error('code-agent execution exitCode must be a safe integer')
  }
  for (const [name, value] of [
    ['startedAtMs', receipt.startedAtMs],
    ['completedAtMs', receipt.completedAtMs],
  ] as const) {
    if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
      throw new Error(`code-agent execution ${name} must be a non-negative finite number`)
    }
  }
  if (
    receipt.startedAtMs !== undefined &&
    receipt.completedAtMs !== undefined &&
    receipt.completedAtMs < receipt.startedAtMs
  ) {
    throw new Error('code-agent execution completedAtMs precedes startedAtMs')
  }
}

function actionFor(input: CodeAgentSessionAction): CodeAgentSessionAction {
  return input
}

function surfaceForTool(name: string): CodeAgentSessionActionSurface {
  const normalized = name.toLowerCase()
  if (normalized.startsWith('mcp__') || normalized.includes('mcp_tool')) return 'mcp'
  if (
    normalized === 'task' ||
    normalized === 'agent' ||
    normalized.includes('subagent') ||
    normalized.includes('spawn_agent') ||
    normalized.includes('collab') ||
    normalized.startsWith('multi_agent') ||
    isCodexCollaborationTool(normalized)
  ) {
    return 'subagent'
  }
  if (normalized === 'skill' || normalized.includes('skill')) return 'skill'
  if (normalized.includes('hook')) return 'hook'
  if (
    normalized.includes('web_search') ||
    normalized.includes('webfetch') ||
    normalized === 'web'
  ) {
    return 'web'
  }
  if (
    normalized === 'edit' ||
    normalized === 'write' ||
    normalized.includes('patch') ||
    normalized.includes('file_change')
  ) {
    return 'code'
  }
  return 'tool'
}

/**
 * Codex serves its subagent tools from the `collaboration` and `multi_agent_v1`
 * namespaces. The namespace does not reach this function, so the tool name must
 * carry the decision. Codex names every lifecycle verb `<verb>_agent` or
 * `<verb>_agents`, and adds three message verbs that do not use that suffix.
 * A namespaced name such as `collaboration.wait_agent` keeps the verb last, so
 * only the final segment is tested.
 */
function isCodexCollaborationTool(normalized: string): boolean {
  const verb = normalized.slice(normalized.lastIndexOf('.') + 1)
  return (
    /^[a-z_]+_agents?$/.test(verb) ||
    verb === 'send_message' ||
    verb === 'send_input' ||
    verb === 'followup_task'
  )
}

function fallbackSessionId(source: CodeAgentSessionSource, sourcePath: string | undefined): string {
  return `${source}:${sourcePath ?? 'unknown-session'}`
}
