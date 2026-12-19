import { type HarnessSession, readSessionInput } from '@tangle-network/harness-sessions'
import { clamp01 } from '../../run-score'
import { numberField, record, stringField, timestampMs } from './code-agent-fields'
import { emptyMetrics, penalizeErrors } from './code-agent-session-metrics'
import type { CodeAgentSessionMetrics } from './code-agent-session-types'

/**
 * A native session's metrics, from the shared reader's fold. Counts come from the session's own
 * record tally (`HarnessSession.tally.records`), keyed as each harness names its records, so a
 * count here is the count of those native records; usage, cost and wall time come from the folded
 * session.
 */
function sessionMetrics(
  harness: string,
  entries: Record<string, unknown>[],
): { metrics: CodeAgentSessionMetrics; session: HarnessSession; tally: (key: string) => number } {
  const session = readSessionInput(harness, { records: entries })
  const metrics = emptyMetrics(entries.length)
  metrics.inputTokens = session.usage?.input ?? 0
  metrics.outputTokens = session.usage?.output ?? 0
  metrics.reasoningTokens = session.usage?.reasoning ?? 0
  metrics.cachedTokens = session.usage?.cacheRead ?? 0
  metrics.cacheWriteTokens = session.usage?.cacheWrite ?? 0
  const costs = session.modelCalls.flatMap((c) => (c.costUsd === null ? [] : [c.costUsd]))
  metrics.observedCostUsd = costs.reduce((a, b) => a + b, 0)
  metrics.observedCostCaptured = costs.length > 0
  if (session.startedAt !== null && session.endedAt !== null)
    metrics.wallMs = Math.max(0, Date.parse(session.endedAt) - Date.parse(session.startedAt))
  return { metrics, session, tally: (key) => session.tally.records[key] ?? 0 }
}

export function claudeCodeMetrics(entries: Record<string, unknown>[]): CodeAgentSessionMetrics {
  const { metrics, tally } = sessionMetrics('claude-code', entries)
  metrics.userMessages = tally('record:user')
  metrics.assistantMessages = tally('record:assistant')
  metrics.prLinks = tally('record:pr-link')
  metrics.fileSnapshots = tally('record:file-history-snapshot')
  metrics.reasoningItems = tally('content:thinking')
  metrics.toolCalls = tally('content:tool_use')
  metrics.toolOutputs = tally('content:tool_result')
  metrics.toolErrors = tally('content:tool_result:error')
  metrics.wallMs = recordSpanMs(entries)
  metrics.processScore = claudeProcessScore(metrics)
  return metrics
}

export function openCodeMetrics(entries: Record<string, unknown>[]): CodeAgentSessionMetrics {
  const { metrics, tally } = sessionMetrics('opencode', entries)
  metrics.userMessages = tally('role:user')
  metrics.assistantMessages = tally('role:assistant')
  metrics.turnsCompleted = tally('finish:stop')
  metrics.turnsAborted = tally('finish:error')
  metrics.reasoningItems = tally('part:reasoning')
  metrics.toolCalls = tally('part:tool')
  metrics.toolOutputs = tally('part:tool:completed') + tally('part:tool:error')
  metrics.toolErrors = tally('part:tool:error')
  metrics.patchAttempts = tally('part:patch')
  metrics.patchSuccesses = tally('part:patch')
  metrics.processScore = terminalProcessScore(metrics)
  return metrics
}

export function kimiCodeMetrics(entries: Record<string, unknown>[]): CodeAgentSessionMetrics {
  const { metrics, session, tally } = sessionMetrics('kimi-code', entries)
  metrics.userMessages = tally('role:user') + tally('message:TurnBegin')
  metrics.assistantMessages = tally('role:assistant') + tally('content:text')
  metrics.turnsStarted = tally('message:TurnBegin')
  metrics.turnsCompleted = tally('message:TurnEnd')
  metrics.turnsAborted = tally('message:StepInterrupted')
  metrics.reasoningItems = tally('message:StepBegin') + tally('content:think')
  metrics.toolCalls = tally('message:ToolCall')
  metrics.toolOutputs = tally('message:ToolResult')
  // A background task that timed out or exited nonzero failed a tool the agent started.
  metrics.toolErrors = tally('ToolResult:error') + session.tally.backgroundFailures
  metrics.wallMs = recordSpanMs(entries)
  metrics.processScore = terminalProcessScore(metrics)
  return metrics
}

/** A native Pi session's metrics, from the shared reader's fold. */
export function piSessionMetrics(entries: Record<string, unknown>[]): CodeAgentSessionMetrics {
  const metrics = emptyMetrics(entries.length)
  const session = readSessionInput('pi', { records: entries })
  metrics.userMessages = session.messages.filter(
    (m) => m.role === 'user' && m.actor === 'human',
  ).length
  metrics.assistantMessages = session.messages.filter(
    (m) => m.role === 'assistant' && m.actor === 'agent',
  ).length
  metrics.reasoningItems = session.messages.reduce(
    (n, m) => n + m.parts.filter((p) => p.type === 'reasoning').length,
    0,
  )
  metrics.toolCalls = session.toolCalls.length
  metrics.toolOutputs = session.toolCalls.filter((c) => c.result !== null).length
  metrics.toolErrors = session.toolCalls.filter((c) => c.result?.isError === true).length
  metrics.unclassifiedErrors = session.modelCalls.filter((c) => c.error !== null).length
  metrics.turnsStarted = metrics.userMessages
  if (session.ending.status === 'completed') metrics.turnsCompleted = 1
  if (session.ending.status === 'aborted' || session.ending.status === 'error')
    metrics.turnsAborted = 1
  metrics.inputTokens = session.usage?.input ?? 0
  metrics.outputTokens = session.usage?.output ?? 0
  metrics.reasoningTokens = session.usage?.reasoning ?? 0
  metrics.cachedTokens = session.usage?.cacheRead ?? 0
  metrics.cacheWriteTokens = session.usage?.cacheWrite ?? 0
  const costs = session.modelCalls.flatMap((c) => (c.costUsd === null ? [] : [c.costUsd]))
  metrics.observedCostUsd = costs.reduce((a, b) => a + b, 0)
  metrics.observedCostCaptured = costs.length > 0
  if (session.startedAt !== null && session.endedAt !== null)
    metrics.wallMs = Math.max(0, Date.parse(session.endedAt) - Date.parse(session.startedAt))
  metrics.processScore = terminalProcessScore(metrics)
  return metrics
}

export function piGraphMetrics(entries: Record<string, unknown>[]): CodeAgentSessionMetrics {
  const metrics = emptyMetrics(entries.length)
  let bestReliabilityScore: number | undefined

  for (const entry of entries) {
    const nodes = Array.isArray(entry.nodes) ? entry.nodes : []
    const edges = Array.isArray(entry.edges) ? entry.edges : []
    metrics.graphNodes += nodes.length
    metrics.graphEdges += edges.length

    for (const node of nodes) {
      const obj = record(node)
      const ir = record(obj?.ir) ?? obj
      const kind = stringField(ir ?? {}, 'kind')
      if (kind === 'ActionCandidate') metrics.actionCandidates += 1
      if (kind === 'ToolInvocation') metrics.toolCalls += 1
      if (kind === 'ToolResult') metrics.toolOutputs += 1
      if (kind === 'VerificationReport') metrics.verificationReports += 1
      if (kind === 'CompletionDecision') {
        metrics.completionDecisions += 1
        metrics.turnsCompleted += 1
      }
    }

    const averageReliability = numberField(entry, 'averageNodeReliability')
    if (averageReliability !== undefined)
      bestReliabilityScore = maxOptional(bestReliabilityScore, averageReliability)
    const pessimisticPath = numberField(entry, 'pessimisticPathEstimate')
    if (pessimisticPath !== undefined)
      bestReliabilityScore = maxOptional(bestReliabilityScore, pessimisticPath)

    const rows = Array.isArray(entry.rows) ? entry.rows : []
    metrics.reliabilityRows += rows.length
    for (const row of rows) {
      const obj = record(row)
      if (!obj) continue
      const lift = numberField(obj, 'lift')
      if (lift !== undefined) metrics.reliabilityLift = Math.max(metrics.reliabilityLift, lift)
      const validated = numberField(obj, 'validatedSuccessEstimate')
      if (validated !== undefined)
        bestReliabilityScore = maxOptional(bestReliabilityScore, validated)
    }
  }

  metrics.processScore =
    bestReliabilityScore !== undefined
      ? clamp01(bestReliabilityScore)
      : metrics.completionDecisions > 0
        ? 1
        : 0
  return metrics
}

/**
 * Wall time across the entries intake was given, from each entry's own `timestamp` at the
 * precision it was written (Kimi writes fractional seconds), and 0 when fewer than one is dated.
 */
function recordSpanMs(entries: Record<string, unknown>[]): number {
  let first: number | undefined
  let last: number | undefined
  for (const entry of entries) {
    const at = timestampMs(entry.timestamp)
    if (at === undefined) continue
    first = first === undefined ? at : Math.min(first, at)
    last = last === undefined ? at : Math.max(last, at)
  }
  return first === undefined || last === undefined ? 0 : Math.max(0, last - first)
}

function claudeProcessScore(metrics: CodeAgentSessionMetrics): number {
  const base = metrics.prLinks > 0 ? 1 : metrics.assistantMessages > 0 ? 0.75 : 0
  return penalizeErrors(base, metrics)
}

function terminalProcessScore(metrics: CodeAgentSessionMetrics): number {
  const terminalTurns = metrics.turnsCompleted + metrics.turnsAborted
  const base =
    terminalTurns > 0
      ? metrics.turnsCompleted / terminalTurns
      : metrics.assistantMessages > 0
        ? 0.75
        : metrics.toolCalls > 0
          ? 0.5
          : 0
  return penalizeErrors(base, metrics)
}

function maxOptional(current: number | undefined, next: number): number {
  return current === undefined ? next : Math.max(current, next)
}
