/**
 * organization record — who took part in one run, read from its run record.
 *
 * A design is a program; what it built is only visible afterwards, in the
 * record of the run. This module reads that record into one source-neutral
 * shape, from the three general sources the package reads:
 *
 *   - a Runtime run record (`SupervisorRunSources`): the spawn journal gives
 *     members, parents, instants, spend, delivered-output references and
 *     continued sessions; the coordination log gives messages; the journal's
 *     delivered `data` edges give reads. Structure comes from
 *     `readTeamStructure`, spend from `parseSupervisorTree`: one parser each.
 *   - harness sessions and any other `tangle.rollout.v1` rows: one member per
 *     row, joined by `parent_rollout_id`.
 *   - OpenTelemetry spans: one member per agent the spans name.
 *
 * Every field a source cannot show is `unavailable` with the reason, never a
 * zero or an empty list. An empty list is a measurement: the source can show
 * the fact and showed none.
 */

import { ATTR } from '@tangle-network/agent-trace-contract'
import {
  NOT_OBSERVABLE,
  readTeamStructure,
  type TeamShapeInput,
  teamShapeInputFromSources,
} from '../analyst/team-shape'
import type { RolloutLine } from '../rollout/schema'
import { parseSupervisorTree } from '../supervisor-run/source-facts'
import {
  isUnavailable,
  type Measured,
  type SupervisorRunSources,
  unavailable,
} from '../supervisor-run/types'
import {
  firstNumberAttr,
  LLM_INPUT_TOKEN_ATTR_KEYS,
  LLM_OUTPUT_TOKEN_ATTR_KEYS,
} from '../trace/attribute-vocabulary'
import { projectOtlpFlatLine, spanEpochMillis } from '../trace-analyst/otlp-span'
import type { TraceAnalystSpan } from '../trace-analyst/types'

export type OrganizationSourceKind = 'runtime-run' | 'journal' | 'rollouts' | 'spans'

export interface OrganizationTokens {
  input: number
  output: number
}

export interface OrganizationMember {
  id: string
  /** Null for a root; unavailable when the record does not place the member. */
  parent: Measured<string | null>
  /** The source's own role word for the member; null when it names none. */
  role: string | null
  /** The source's own task label for the member; null when it names none. */
  label: string | null
  /** Epoch milliseconds; null when the record carries no instant. */
  startedAt: number | null
  endedAt: number | null
  /** Tokens of the member's own model calls. */
  tokens: Measured<OrganizationTokens>
  /** Tokens of the member and everything under it, when the source reports that instead. */
  subtreeTokens: Measured<OrganizationTokens>
  /**
   * Identities of the conversations the member worked in. Two members that
   * share one read the same context: a continued session, a copied context.
   */
  contexts: Measured<readonly string[]>
  /** Reference to what the member delivered; equal references are the same answer. */
  output: string | null
}

export interface OrganizationMessage {
  /** Unavailable when the record names a sender it does not join to a member. */
  from: Measured<string>
  to: string
  at: number | null
  kind: string
}

/** `reader` received state that `owner` produced. */
export interface OrganizationRead {
  owner: Measured<string>
  reader: Measured<string>
  at: number | null
}

export interface OrganizationRecord {
  /** The run record's identity; a search cell joins to it. */
  runRecordId: string
  source: OrganizationSourceKind
  members: readonly OrganizationMember[]
  messages: Measured<readonly OrganizationMessage[]>
  reads: Measured<readonly OrganizationRead[]>
  /** Members the source marks as judges of the run's work. */
  judges: Measured<readonly string[]>
}

export type OrganizationRecordOutcome =
  | { succeeded: true; value: OrganizationRecord }
  | { succeeded: false; error: { message: string } }

const fail = (message: string): OrganizationRecordOutcome => ({
  succeeded: false,
  error: { message },
})

/** A structure-only journal and coordination log: members, parents, messages and reads, no spend. */
export function organizationRecordFromJournal(input: TeamShapeInput): OrganizationRecordOutcome {
  const structure = readTeamStructure(input)
  if (!structure.succeeded) return structure
  const { agents, exchanges, reads } = structure.value
  const noSpend = unavailable('a journal read for structure alone carries no spend')
  return {
    succeeded: true,
    value: {
      runRecordId: input.runRef,
      source: 'journal',
      members: agents.map((agent) => ({
        id: agent.id,
        parent:
          agent.parent === NOT_OBSERVABLE
            ? unavailable('the record does not place this member under a parent')
            : agent.parent,
        role: agent.role,
        label: agent.label,
        startedAt: agent.spawnedAt,
        endedAt: agent.settledAt,
        tokens: noSpend,
        subtreeTokens: noSpend,
        contexts: [agent.id],
        output: null,
      })),
      messages:
        exchanges === NOT_OBSERVABLE
          ? unavailable('the run kept no coordination log')
          : exchanges.map((row) => ({
              from:
                row.from === NOT_OBSERVABLE
                  ? unavailable('the sender is an owner digest no record joins to a member')
                  : row.from,
              to: row.to,
              at: row.at,
              kind: row.type,
            })),
      reads:
        reads === NOT_OBSERVABLE
          ? unavailable('the journal holds no edge rows, so it cannot show a read')
          : reads.map((row) => ({
              owner:
                row.owner === NOT_OBSERVABLE
                  ? unavailable('the source node is not one labelled member')
                  : row.owner,
              reader:
                row.reader === NOT_OBSERVABLE
                  ? unavailable('the destination is not a member of this record')
                  : row.reader,
              at: row.at,
            })),
      judges: unavailable('a spawn journal names no judge'),
    },
  }
}

/**
 * A run read through a supervisor-run reader: the journal's structure with its
 * spend, outputs and continued sessions. A member whose spawn row names no
 * role takes the supervisor-run reading of the tree: the root and any member
 * that delegates is a `supervisor`, every other member a `worker`.
 */
export function organizationRecordFromSources(
  sources: SupervisorRunSources,
): OrganizationRecordOutcome {
  const input = teamShapeInputFromSources(sources)
  if (!input.succeeded) return input
  const structure = organizationRecordFromJournal(input.value)
  if (!structure.succeeded) return structure
  const tree = parseSupervisorTree(sources)
  const spawnById = new Map(tree.spawns.filter((s) => s.valid).map((s) => [s.id, s]))
  const closeById = new Map(tree.closes.map((c) => [c.id, c]))
  const delegating = new Set(
    structure.value.members.flatMap((m) => (typeof m.parent === 'string' ? [m.parent] : [])),
  )
  const rootTokens = (): Measured<OrganizationTokens> => {
    if (sources.limits.managerTokens !== null) return unavailable(sources.limits.managerTokens)
    if (tree.brain.tokensUnknownCount > 0) {
      return unavailable(
        `${tree.brain.tokensUnknownCount} of ${tree.brain.meteredCount} root spend rows report no token count`,
      )
    }
    if (tree.brain.tokensKnownCount === 0) return unavailable('no root spend row reports tokens')
    return { input: tree.brain.tokensIn, output: tree.brain.tokensOut }
  }
  const settledTokens = (id: string): Measured<OrganizationTokens> => {
    if (sources.limits.workerTokens !== null) return unavailable(sources.limits.workerTokens)
    const close = closeById.get(id)
    if (close === undefined) return unavailable('the member has no settled row')
    if (!close.hasSpend) return unavailable('the settled row carries no spend')
    if (!close.spend.tokensKnown) return unavailable('the settled row reports no token count')
    return { input: close.spend.tokens.input, output: close.spend.tokens.output }
  }
  const contextsOf = (id: string, seen = new Set<string>()): string[] => {
    if (seen.has(id)) return []
    seen.add(id)
    const continued = spawnById.get(id)?.continues ?? null
    return continued === null ? [id] : [id, ...contextsOf(continued, seen)]
  }
  return {
    succeeded: true,
    value: {
      ...structure.value,
      source: 'runtime-run',
      members: structure.value.members.map((member) => {
        const spawn = spawnById.get(member.id)
        const close = closeById.get(member.id)
        const isRoot = member.id === tree.rootId
        const settled = settledTokens(member.id)
        return {
          ...member,
          role:
            spawn?.role ??
            member.role ??
            (isRoot || delegating.has(member.id) ? 'supervisor' : 'worker'),
          label: spawn?.label || member.label,
          endedAt: member.endedAt ?? close?.at ?? null,
          tokens: isRoot
            ? rootTokens()
            : delegating.has(member.id)
              ? unavailable(
                  'the settled spend of a member that delegates covers its subtree; the record does not separate its own',
                )
              : settled,
          subtreeTokens: isRoot ? unavailable('the root settles no subtree spend') : settled,
          contexts: contextsOf(member.id),
          output: close?.outRef ?? null,
        }
      }),
    },
  }
}

function instant(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const ms = Date.parse(value)
    return Number.isNaN(ms) ? null : ms
  }
  return null
}

/**
 * Rollout rows of one run: harness sessions, or a supervision tree written as
 * rows. A row whose parent is not among the rows is unplaced, not a root.
 */
export function organizationRecordFromRollouts(
  runRecordId: string,
  lines: readonly RolloutLine[],
): OrganizationRecordOutcome {
  if (lines.length === 0) return fail(`no rollout rows for ${runRecordId}`)
  const ids = new Set(lines.map((line) => line.rollout_id))
  if (ids.size !== lines.length) return fail(`duplicate rollout ids in ${runRecordId}`)
  const own = new Map<string, Measured<readonly string[]>>()
  for (const line of lines) {
    const sessions = (line.provenance.attempts ?? []).flatMap((attempt) => [
      ...(attempt.providerSessionId === null ? [] : [attempt.providerSessionId]),
      ...attempt.nativeSessionIds,
    ])
    own.set(
      line.rollout_id,
      line.messages.length === 0
        ? unavailable(
            `the row carries no conversation, so a copied context cannot be seen${line.provenance.gap === undefined ? '' : `: ${line.provenance.gap}`}`,
          )
        : [...new Set([line.rollout_id, ...sessions])],
    )
  }
  const members: OrganizationMember[] = lines.map((line) => {
    const metrics = line.outcome.metrics
    const parent = line.parent_rollout_id
    const mine = own.get(line.rollout_id)!
    const copied = line.messages.some((message) => message.is_copied_context === true)
    const inherited = copied && parent !== null ? own.get(parent) : undefined
    const contexts: Measured<readonly string[]> =
      isUnavailable(mine) || inherited === undefined
        ? mine
        : isUnavailable(inherited)
          ? unavailable('the row copied context from a parent whose conversations are not recorded')
          : [...new Set([...mine, ...inherited])]
    const { tokens_in: input, tokens_out: output } = line.cost
    return {
      id: line.rollout_id,
      parent:
        parent === null
          ? null
          : ids.has(parent)
            ? parent
            : unavailable(`parent row ${parent} is not in this record`),
      role: line.role,
      label: null,
      startedAt: instant(metrics.spawned_at) ?? instant(metrics.started_at),
      endedAt: instant(metrics.settled_at) ?? instant(metrics.completed_at),
      tokens:
        input === null || output === null
          ? unavailable('the row reports no token count')
          : { input, output },
      subtreeTokens: unavailable('a rollout row reports its own tokens only'),
      contexts,
      output: null,
    }
  })
  return {
    succeeded: true,
    value: {
      runRecordId,
      source: 'rollouts',
      members,
      messages: unavailable('rollout rows carry no exchange between members'),
      reads: unavailable('rollout rows carry no read between members'),
      judges: members.filter((member) => member.role === 'judge').map((member) => member.id),
    },
  }
}

/**
 * OpenTelemetry spans of one run. A member is an agent a span names; a span
 * that names none belongs to its nearest ancestor that does. An evaluator span
 * is a judge under its own name.
 */
export function organizationRecordFromSpans(
  runRecordId: string,
  spans: readonly TraceAnalystSpan[],
): OrganizationRecordOutcome {
  const byId = new Map(spans.map((span) => [span.span_id, span]))
  const named = (span: TraceAnalystSpan): string | null =>
    span.agent_name ?? (span.kind === 'EVALUATOR' ? span.name : null)
  const memberOf = (span: TraceAnalystSpan): string | null => {
    const seen = new Set<string>()
    for (let at: TraceAnalystSpan | undefined = span; at !== undefined; ) {
      if (seen.has(at.span_id)) return null
      seen.add(at.span_id)
      const name = named(at)
      if (name !== null) return name
      at = at.parent_span_id === null ? undefined : byId.get(at.parent_span_id)
    }
    return null
  }
  const parentMemberOf = (span: TraceAnalystSpan, self: string): string | null => {
    const seen = new Set<string>([span.span_id])
    let at = span.parent_span_id === null ? undefined : byId.get(span.parent_span_id)
    while (at !== undefined && !seen.has(at.span_id)) {
      seen.add(at.span_id)
      const name = named(at)
      if (name !== null && name !== self) return name
      at = at.parent_span_id === null ? undefined : byId.get(at.parent_span_id)
    }
    return null
  }
  interface Draft {
    parent: string | null
    judge: boolean
    startedAt: number | null
    endedAt: number | null
    tokens: OrganizationTokens | null
    contexts: Set<string>
  }
  const drafts = new Map<string, Draft>()
  const ordered = [...spans].sort(
    (a, b) => (spanEpochMillis(a.start_time) ?? 0) - (spanEpochMillis(b.start_time) ?? 0),
  )
  for (const span of ordered) {
    const id = memberOf(span)
    if (id === null) continue
    let draft = drafts.get(id)
    if (draft === undefined) {
      draft = {
        parent: null,
        judge: false,
        startedAt: null,
        endedAt: null,
        tokens: null,
        contexts: new Set(),
      }
      drafts.set(id, draft)
    }
    if (named(span) === id) {
      draft.parent ??= parentMemberOf(span, id)
      if (span.kind === 'EVALUATOR') draft.judge = true
    }
    const start = spanEpochMillis(span.start_time)
    const end = spanEpochMillis(span.end_time)
    if (start !== null) draft.startedAt = Math.min(start, draft.startedAt ?? start)
    if (end !== null) draft.endedAt = Math.max(end, draft.endedAt ?? end)
    const input = firstNumberAttr(span.attributes, LLM_INPUT_TOKEN_ATTR_KEYS)
    const output = firstNumberAttr(span.attributes, LLM_OUTPUT_TOKEN_ATTR_KEYS)
    if (input !== null || output !== null) {
      draft.tokens = {
        input: (draft.tokens?.input ?? 0) + (input ?? 0),
        output: (draft.tokens?.output ?? 0) + (output ?? 0),
      }
    }
    const conversation = span.attributes[ATTR.conversationId]
    if (typeof conversation === 'string' && conversation.length > 0) {
      draft.contexts.add(conversation)
    }
  }
  if (drafts.size === 0) return fail(`no span of ${runRecordId} names an agent`)
  return {
    succeeded: true,
    value: {
      runRecordId,
      source: 'spans',
      members: [...drafts].map(([id, draft]) => ({
        id,
        parent: draft.parent,
        role: draft.judge ? 'judge' : null,
        label: null,
        startedAt: draft.startedAt,
        endedAt: draft.endedAt,
        tokens: draft.tokens ?? unavailable('no span of this member reports tokens'),
        subtreeTokens: unavailable('spans report each call, not a subtree total'),
        contexts:
          draft.contexts.size === 0
            ? unavailable('no span of this member carries a conversation id')
            : [...draft.contexts],
        output: null,
      })),
      messages: unavailable('the span projection carries no link between members'),
      reads: unavailable('the span projection carries no read between members'),
      judges: [...drafts].filter(([, draft]) => draft.judge).map(([id]) => id),
    },
  }
}

/** Flat OTLP span lines (JSONL), as an exporter writes them. */
export function organizationRecordFromOtlpText(
  runRecordId: string,
  text: string,
): OrganizationRecordOutcome {
  const spans: TraceAnalystSpan[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const raw: unknown = JSON.parse(line)
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue
      const span = projectOtlpFlatLine(raw as Record<string, unknown>)
      if (span !== null) spans.push(span)
    } catch {
      // A line that is not JSON is not a span; the reading goes on without it.
    }
  }
  return organizationRecordFromSpans(runRecordId, spans)
}
