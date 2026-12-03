/**
 * organization record — who took part in one run, read from its run record.
 *
 * A design is a program; what it built is only visible afterwards, in the
 * record of the run. This module reads that record into one source-neutral
 * shape, from the general sources the package reads:
 *
 *   - a Runtime run record (`SupervisorRunSources`): the spawn journal gives
 *     members, parents, instants, spend, delivered-output references and
 *     continued sessions; the coordination log gives messages; the journal's
 *     delivered `data` edges give deliveries. Structure comes from
 *     `readTeamStructure`, spend from `parseSupervisorTree`: one parser each.
 *   - a spawn journal and coordination log alone: the same structure, no spend.
 *   - harness sessions and any other `tangle.rollout.v1` rows: one member per
 *     row, joined by `parent_rollout_id`.
 *   - OpenTelemetry spans of one trace: one member per agent instance.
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
  type TeamStructureDelivery,
  teamShapeInputFromSources,
} from '../analyst/team-shape'
import type { RolloutLine } from '../rollout/schema'
import { ROLLOUT_END_KEYS, ROLLOUT_START_KEYS } from '../supervisor-run/integrity-tree'
import { type MeteredRow, parseSupervisorTree } from '../supervisor-run/source-facts'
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
import { summarizeExecutionMeasurements } from '../trace/execution-measurements'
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
  /** The role the source, or its reader, names for the member; null when it names none. */
  role: string | null
  /** The source's own task label for the member; null when it names none. */
  label: string | null
  /** Epoch milliseconds; null when the record carries no instant. */
  startedAt: number | null
  endedAt: number | null
  /** Tokens of the member's own model calls. */
  tokens: Measured<OrganizationTokens>
  /** Tokens of the member and everything under it. For a member with no children it equals `tokens`. */
  subtreeTokens: Measured<OrganizationTokens>
  /**
   * Identities of the conversations the member worked in. Two members that
   * share one read the same context: a continued session, a copied context.
   */
  contexts: Measured<readonly string[]>
  /**
   * Reference to what the member delivered; equal references are the same
   * answer. Null when the member ended and delivered nothing. Unavailable when
   * the source records no deliveries or the member has not ended.
   */
  output: Measured<string | null>
}

export interface OrganizationMessage {
  /** Unavailable when the record names a sender it does not join to a member. */
  from: Measured<string>
  to: string
  at: number | null
  kind: string
}

/** Something `owner` produced reached `reader`. */
export interface OrganizationTransfer {
  owner: Measured<string>
  reader: Measured<string>
  at: number | null
}

export interface OrganizationRecord {
  /** The run record's identity; a search cell joins to it. */
  runRecordId: string
  source: OrganizationSourceKind
  members: readonly OrganizationMember[]
  /** First and last instant the record covers, in epoch milliseconds. */
  window: Measured<{ from: number; to: number }>
  messages: Measured<readonly OrganizationMessage[]>
  /** Payloads the run's graph bound from one member's output to another's input. */
  deliveries: Measured<readonly OrganizationTransfer[]>
  /**
   * One member reading state another stored. No source this module reads
   * records it; a caller that has such a record fills it.
   */
  reads: Measured<readonly OrganizationTransfer[]>
  /** Members the source marks as judges of the run's work. */
  judges: Measured<readonly string[]>
  /**
   * What the reading could not settle about the record as a whole; null when
   * settled. `members`: the record does not say how its activity splits into
   * members, so every feature that depends on the split is unavailable.
   * `tokens`: tokens were spent that no member accounts for, so no total is.
   */
  caveats: { members: string | null; tokens: string | null }
}

export type OrganizationRecordOutcome =
  | { succeeded: true; value: OrganizationRecord }
  | { succeeded: false; error: { message: string } }

const fail = (message: string): OrganizationRecordOutcome => ({
  succeeded: false,
  error: { message },
})

const NO_CAVEATS: OrganizationRecord['caveats'] = { members: null, tokens: null }

const NO_STORED_READS = unavailable('the source records no member reading state another stored')

function transfers(
  deliveries: readonly TeamStructureDelivery[] | typeof NOT_OBSERVABLE,
): OrganizationRecord['deliveries'] {
  if (deliveries === NOT_OBSERVABLE) {
    return unavailable('the journal holds no data edge row, so it cannot show a delivery')
  }
  return deliveries.map((row) => ({
    owner:
      row.owner === NOT_OBSERVABLE
        ? unavailable('the source node is not bound to one member')
        : row.owner,
    reader:
      row.reader === NOT_OBSERVABLE
        ? unavailable('the destination is not a member of this record')
        : row.reader,
    at: row.at,
  }))
}

/** A spawn journal and coordination log alone: members, parents, messages and deliveries, no spend. */
export function organizationRecordFromJournal(input: TeamShapeInput): OrganizationRecordOutcome {
  const structure = readTeamStructure(input)
  if (!structure.succeeded) return structure
  const { agents, exchanges, deliveries, window } = structure.value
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
        contexts: unavailable(
          'a journal read for structure alone does not say which sessions a member continued',
        ),
        output: unavailable('a journal read for structure alone carries no delivered output'),
      })),
      window:
        window === null
          ? unavailable('no row of the record carries an instant')
          : { from: Date.parse(window.from), to: Date.parse(window.to) },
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
      deliveries: transfers(deliveries),
      reads: NO_STORED_READS,
      judges: unavailable('a spawn journal names no judge'),
      caveats: NO_CAVEATS,
    },
  }
}

const addTokens = (a: OrganizationTokens, b: OrganizationTokens): OrganizationTokens => ({
  input: a.input + b.input,
  output: a.output + b.output,
})

/** The tokens of metered rows; unavailable when there is none or one reports no count. */
function meteredTokens(rows: readonly MeteredRow[], none: string): Measured<OrganizationTokens> {
  if (rows.length === 0) return unavailable(none)
  const unknown = rows.filter((row) => !row.spend.tokensKnown).length
  if (unknown > 0) return unavailable(`${unknown} of ${rows.length} metered rows report no count`)
  return rows.reduce<OrganizationTokens>(
    (sum, row) =>
      addTokens(sum, { input: row.spend.tokens.input, output: row.spend.tokens.output }),
    { input: 0, output: 0 },
  )
}

/**
 * A run read through a supervisor-run reader: the journal's structure with its
 * spend, outputs and continued sessions. A role is the one the reader left on
 * the spawn row (the Runtime reader names a member that owns a journal tree a
 * supervisor and every other member a worker); this function adds none.
 *
 * Tokens follow Runtime's journal: a worker's settled spend is its own work.
 * A member that drives a tree of its own settles with the work of the members
 * under it only; its own turns are metered under its id in the tree it owns,
 * and its parent's tree carries one more metered row under its id with the
 * inference of its whole subtree. So such a member's own tokens are its
 * metered rows in its own tree, and its subtree's are its settled spend plus
 * the rows its parent's tree holds for it.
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
  const meteredById = new Map<string, MeteredRow[]>()
  for (const row of tree.meteredRows) {
    meteredById.set(row.id, [...(meteredById.get(row.id) ?? []), row])
  }
  const recordsOutputs = tree.closes.some((close) => close.outRef !== null)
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
  // A member below the root that drives a tree of its own: its own turns and its subtree's.
  const driverTokens = (
    id: string,
  ): { tokens: Measured<OrganizationTokens>; subtreeTokens: Measured<OrganizationTokens> } => {
    const parentTree = tree.spawnTrees.get(id) ?? null
    if (parentTree === null) {
      const flat = unavailable(
        'the journal does not say which tree each metered row of this driving member is in',
      )
      return { tokens: flat, subtreeTokens: flat }
    }
    const rows = meteredById.get(id) ?? []
    const tokens = meteredTokens(
      rows.filter((row) => row.tree !== parentTree),
      'no metered row in the tree this member drives reports its own turns',
    )
    const rehomed = meteredTokens(
      rows.filter((row) => row.tree === parentTree),
      "the parent's tree holds no metered row of this member's subtree",
    )
    const work = settledTokens(id)
    return {
      tokens,
      subtreeTokens: isUnavailable(work)
        ? work
        : isUnavailable(rehomed)
          ? rehomed
          : addTokens(work, rehomed),
    }
  }
  const rootSpend = () => ({
    tokens: rootTokens(),
    subtreeTokens: unavailable('the root settles no subtree spend'),
  })
  // A member that drives a tree delegates, is named a supervisor by the reader, or meters.
  const spendOf = (id: string, role: string | null) => {
    if (delegating.has(id) || role === 'supervisor' || meteredById.has(id)) {
      return driverTokens(id)
    }
    const settled = settledTokens(id)
    return { tokens: settled, subtreeTokens: settled }
  }
  const contextsOf = (id: string): Measured<readonly string[]> => {
    const contexts: string[] = []
    const seen = new Set<string>()
    for (let at: string | null = id; at !== null && !seen.has(at); ) {
      const spawn = spawnById.get(at)
      if (spawn === undefined) {
        return unavailable(`the record holds no valid spawn row for ${at}`)
      }
      seen.add(at)
      contexts.push(at)
      at = spawn.continues
    }
    return contexts
  }
  const from = tree.startedAt ?? tree.firstEventAt
  const to = tree.completedAt ?? tree.lastEventAt
  return {
    succeeded: true,
    value: {
      ...structure.value,
      source: 'runtime-run',
      window: from === null || to === null ? structure.value.window : { from, to },
      members: structure.value.members.map((member) => {
        const close = closeById.get(member.id)
        const isRoot = member.id === tree.rootId
        const role = member.role ?? spawnById.get(member.id)?.role ?? null
        const spend = isRoot ? rootSpend() : spendOf(member.id, role)
        return {
          ...member,
          role,
          label: member.label ?? (spawnById.get(member.id)?.label || null),
          endedAt: member.endedAt ?? close?.at ?? null,
          tokens: spend.tokens,
          subtreeTokens: spend.subtreeTokens,
          contexts: contextsOf(member.id),
          output: !recordsOutputs
            ? unavailable('no settled row of this record names a delivered output')
            : close === undefined
              ? unavailable('the member has no settled row')
              : close.outRef,
        }
      }),
      judges: unavailable('a Runtime journal names no judge'),
    },
  }
}

function firstInstant(metrics: Record<string, unknown>, keys: readonly string[]): number | null {
  for (const key of keys) {
    const value = metrics[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string') {
      const ms = Date.parse(value)
      if (!Number.isNaN(ms)) return ms
    }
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
  const hasChildren = new Set(
    lines.flatMap((line) => (line.parent_rollout_id === null ? [] : [line.parent_rollout_id])),
  )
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
    const reported: Measured<OrganizationTokens> =
      input === null || output === null
        ? unavailable('the row reports no token count')
        : { input, output }
    // A writer may put a delegating or supervising row's own calls, the work under it, or
    // both in its cost block; the row does not say which.
    const ambiguous =
      parent !== null && (hasChildren.has(line.rollout_id) || line.role === 'supervisor')
        ? unavailable(
            'a supervising row below the root does not say whether its tokens are its own, the work under it, or both',
          )
        : null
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
      startedAt: firstInstant(line.outcome.metrics, ROLLOUT_START_KEYS),
      endedAt: firstInstant(line.outcome.metrics, ROLLOUT_END_KEYS),
      tokens: ambiguous ?? reported,
      subtreeTokens:
        ambiguous ??
        (hasChildren.has(line.rollout_id)
          ? unavailable('a root row reports its own tokens only')
          : reported),
      contexts,
      output: unavailable('rollout rows carry no reference to what a member delivered'),
    }
  })
  const roots = members.filter((member) => member.parent === null)
  const root = roots.length === 1 ? roots[0]! : null
  return {
    succeeded: true,
    value: {
      runRecordId,
      source: 'rollouts',
      members,
      window:
        root === null
          ? unavailable(`the record has ${roots.length} root rows, so no one row bounds the run`)
          : root.startedAt === null || root.endedAt === null
            ? unavailable('the root row carries no start or no end instant')
            : { from: root.startedAt, to: root.endedAt },
      messages: unavailable('rollout rows carry no exchange between members'),
      deliveries: unavailable('rollout rows carry no delivery between members'),
      reads: NO_STORED_READS,
      judges: members.filter((member) => member.role === 'judge').map((member) => member.id),
      caveats: NO_CAVEATS,
    },
  }
}

function instantsOf(stamps: readonly string[]): number[] {
  return stamps.flatMap((stamp) => {
    const at = spanEpochMillis(stamp)
    return at === null ? [] : [at]
  })
}

/** What marks a span as an agent instance's: its agent name, or its own name when it is an evaluator. */
function spanTag(span: TraceAnalystSpan): string | null {
  if (span.kind === 'EVALUATOR') return JSON.stringify(['judge', span.agent_name ?? span.name])
  return span.agent_name === null ? null : JSON.stringify(['agent', span.agent_name])
}

/**
 * OpenTelemetry spans of one trace. A member is one agent instance: the
 * topmost span that names an agent, with every span under it that names the
 * same agent or none. An evaluator span is a judge, a member of its own.
 * Instances that carry one `agent.loop.id` are one member. Spans of several
 * traces are several records (`organizationRecordsFromOtlpText`).
 */
export function organizationRecordFromSpans(
  runRecordId: string,
  spans: readonly TraceAnalystSpan[],
): OrganizationRecordOutcome {
  const traces = new Set(spans.map((span) => span.trace_id))
  if (traces.size > 1) {
    return fail(`spans of ${runRecordId} come from ${traces.size} traces; a record reads one`)
  }
  const byId = new Map(spans.map((span) => [span.span_id, span]))
  if (byId.size !== spans.length) return fail(`duplicate span ids in ${runRecordId}`)

  // The nearest ancestor that names an agent: found, not reachable (with the reason), or none above.
  type Above = { span: TraceAnalystSpan } | { gap: string } | null
  const taggedAbove = (span: TraceAnalystSpan): Above => {
    const seen = new Set<string>([span.span_id])
    for (let parentId = span.parent_span_id; parentId !== null; ) {
      const parent = byId.get(parentId)
      if (parent === undefined) return { gap: `ancestor span ${parentId} is not in this capture` }
      if (seen.has(parentId)) return { gap: `the parents of span ${parentId} form a loop` }
      if (spanTag(parent) !== null) return { span: parent }
      seen.add(parentId)
      parentId = parent.parent_span_id
    }
    return null
  }
  // The span that names the agent a span works for: itself, or its nearest ancestor that names one.
  const holderOf = (span: TraceAnalystSpan): TraceAnalystSpan | null => {
    if (spanTag(span) !== null) return span
    const above = taggedAbove(span)
    return above !== null && 'span' in above ? above.span : null
  }
  // The topmost span of the instance a span that names an agent belongs to.
  const instanceRoot = new Map<string, TraceAnalystSpan>()
  const rootOf = (span: TraceAnalystSpan): TraceAnalystSpan => {
    const path = [span]
    const onPath = new Set([span.span_id])
    let top = instanceRoot.get(span.span_id) ?? span
    while (!instanceRoot.has(top.span_id)) {
      const above = taggedAbove(top)
      if (above === null || 'gap' in above || spanTag(above.span) !== spanTag(top)) break
      if (onPath.has(above.span.span_id)) break
      top = instanceRoot.get(above.span.span_id) ?? above.span
      onPath.add(top.span_id)
      path.push(top)
    }
    top = instanceRoot.get(top.span_id) ?? top
    for (const visited of path) instanceRoot.set(visited.span_id, top)
    return top
  }
  const loopId = (root: TraceAnalystSpan): string | null => {
    const value = root.attributes[ATTR.loopId]
    return typeof value === 'string' && value.length > 0 ? value : null
  }
  const memberIdOf = (root: TraceAnalystSpan): string => {
    const loop = loopId(root)
    return loop === null ? root.span_id : `loop:${loop}`
  }

  interface Draft {
    roots: TraceAnalystSpan[]
    spans: TraceAnalystSpan[]
  }
  const drafts = new Map<string, Draft>()
  const ownerOf = new Map<string, string>()
  let unownedTokenSpans = 0
  const ordered = [...spans].sort(
    (a, b) => (spanEpochMillis(a.start_time) ?? 0) - (spanEpochMillis(b.start_time) ?? 0),
  )
  for (const span of ordered) {
    const holder = holderOf(span)
    if (holder === null) {
      if (
        firstNumberAttr(span.attributes, LLM_INPUT_TOKEN_ATTR_KEYS) !== null ||
        firstNumberAttr(span.attributes, LLM_OUTPUT_TOKEN_ATTR_KEYS) !== null
      ) {
        unownedTokenSpans += 1
      }
      continue
    }
    const root = rootOf(holder)
    const id = memberIdOf(root)
    const draft = drafts.get(id) ?? { roots: [], spans: [] }
    drafts.set(id, draft)
    if (!draft.roots.includes(root)) draft.roots.push(root)
    draft.spans.push(span)
    ownerOf.set(span.span_id, id)
  }
  if (drafts.size === 0) return fail(`no span of ${runRecordId} names an agent`)

  const parentOf = (id: string, draft: Draft): Measured<string | null> => {
    const above = taggedAbove(draft.roots[0]!)
    if (above === null) return null
    if ('gap' in above) return unavailable(above.gap)
    const parent = ownerOf.get(above.span.span_id)
    return parent === undefined || parent === id
      ? unavailable('the instance starts under a span of its own loop')
      : parent
  }
  const parents = new Map([...drafts].map(([id, draft]) => [id, parentOf(id, draft)]))
  const hasChildren = new Set(
    [...parents.values()].flatMap((parent) => (typeof parent === 'string' ? [parent] : [])),
  )
  // Instances that share a name and a parent, with no loop id to say whether they are one member.
  const unsplit = new Map<string, number>()
  for (const [id, draft] of drafts) {
    const root = draft.roots[0]!
    if (loopId(root) !== null) continue
    const key = JSON.stringify([spanTag(root), parents.get(id)])
    unsplit.set(key, (unsplit.get(key) ?? 0) + 1)
  }
  const ambiguous = [...unsplit.values()].filter((count) => count > 1)

  const members = [...drafts].map(([id, draft]): OrganizationMember => {
    const root = draft.roots[0]!
    const measured = summarizeExecutionMeasurements(
      draft.spans.map((span) => ({
        id: span.span_id,
        ...(span.parent_span_id === null ? {} : { parentId: span.parent_span_id }),
        attributes: span.attributes,
        kind: span.kind,
      })),
    )
    const starts = instantsOf(draft.spans.map((span) => span.start_time))
    const ends = instantsOf(draft.spans.map((span) => span.end_time))
    const conversations = new Set(
      draft.spans.flatMap((span) => {
        const value = span.attributes[ATTR.conversationId]
        return typeof value === 'string' && value.length > 0 ? [value] : []
      }),
    )
    let tokens: Measured<OrganizationTokens>
    let subtreeTokens: Measured<OrganizationTokens> = unavailable(
      'spans report each call, not a total for the members under one',
    )
    if (measured.modelCallCount > 0) {
      tokens =
        measured.tokenUsage.tokensKnown === false
          ? unavailable('a model call of this member reports no token count')
          : { input: measured.tokenUsage.input, output: measured.tokenUsage.output }
    } else if (measured.aggregate !== undefined) {
      const total = {
        input: measured.aggregate.tokenUsage.input,
        output: measured.aggregate.tokenUsage.output,
      }
      if (hasChildren.has(id)) {
        tokens = unavailable(
          'the spans of this member report one total that covers the members under it',
        )
        subtreeTokens = total
      } else tokens = total
    } else tokens = unavailable('no span of this member reports tokens')
    if (!hasChildren.has(id)) subtreeTokens = tokens
    return {
      id,
      parent: parents.get(id)!,
      role: root.kind === 'EVALUATOR' ? 'judge' : null,
      label: root.agent_name ?? root.name,
      startedAt: starts.length === 0 ? null : Math.min(...starts),
      endedAt: ends.length === 0 ? null : Math.max(...ends),
      tokens,
      subtreeTokens,
      contexts:
        conversations.size === 0
          ? unavailable('no span of this member carries a conversation id')
          : [...conversations],
      output: unavailable('the span projection carries no reference to what a member delivered'),
    }
  })
  const instants = instantsOf(spans.flatMap((span) => [span.start_time, span.end_time]))
  const noLinks = 'the span projection keeps no link between spans'
  return {
    succeeded: true,
    value: {
      runRecordId,
      source: 'spans',
      members,
      window:
        instants.length === 0
          ? unavailable('no span of the trace carries an instant')
          : { from: Math.min(...instants), to: Math.max(...instants) },
      messages: unavailable(`${noLinks}, so it cannot show a message between members`),
      deliveries: unavailable(`${noLinks}, so it cannot show a delivery between members`),
      reads: NO_STORED_READS,
      judges: members.filter((member) => member.role === 'judge').map((member) => member.id),
      caveats: {
        members:
          ambiguous.length === 0
            ? null
            : `${ambiguous.reduce((sum, count) => sum + count, 0)} agent instances share a name and a parent with no loop id, so the trace does not say whether they are one member or several`,
        tokens:
          unownedTokenSpans === 0
            ? null
            : `${unownedTokenSpans} spans report tokens that the capture places under no agent`,
      },
    },
  }
}

export interface OtlpOrganizationRecords {
  /** One reading per trace in the text, in the order each trace first appears. */
  traces: Array<{ traceId: string; outcome: OrganizationRecordOutcome }>
  /** Lines that are not a JSON span row. */
  unreadableLines: number
}

/**
 * Flat OTLP span lines (JSONL), as an exporter writes them: one record per
 * trace, its run record id the trace id.
 */
export function organizationRecordsFromOtlpText(text: string): OtlpOrganizationRecords {
  const byTrace = new Map<string, TraceAnalystSpan[]>()
  let unreadableLines = 0
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let span: TraceAnalystSpan | null = null
    try {
      const raw: unknown = JSON.parse(line)
      if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
        span = projectOtlpFlatLine(raw as Record<string, unknown>)
      }
    } catch {
      span = null
    }
    if (span === null) unreadableLines += 1
    else byTrace.set(span.trace_id, [...(byTrace.get(span.trace_id) ?? []), span])
  }
  return {
    traces: [...byTrace].map(([traceId, spans]) => ({
      traceId,
      outcome: organizationRecordFromSpans(traceId, spans),
    })),
    unreadableLines,
  }
}
