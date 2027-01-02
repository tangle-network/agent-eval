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
 *   - OpenTelemetry spans: one member per agent instance of a trace, and, when
 *     the caller says which trace started which, one record over several traces.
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
import { canonicalString } from '../ledger-core/canonical'
import type { RolloutLine } from '../rollout/schema'
import { ROLLOUT_END_KEYS, ROLLOUT_START_KEYS } from '../supervisor-run/integrity-tree'
import { memberSpend } from '../supervisor-run/member-spend'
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
import { summarizeExecutionMeasurements } from '../trace/execution-measurements'
import { holdsCutText, isIncomplete, recordedInstant } from '../trace-analyst/entries'
import { projectOtlpFlatLine } from '../trace-analyst/otlp-span'
import { TRACE_ANALYSIS_LIMITS, type TraceEntries } from '../trace-analyst/store-contract'
import type { TraceAnalystSpan } from '../trace-analyst/types'
import {
  contractSpanKind,
  contractSpanToolName,
  isSpanError,
  spanArguments,
  spanToolBatchSize,
} from '../trace-contracts/spans'
import { aboutLostParent, lacksTeammate, missingFrom, RecordCoverage } from './coverage'

export type OrganizationSourceKind = 'runtime-run' | 'journal' | 'rollouts' | 'spans'

export interface OrganizationTokens {
  input: number
  output: number
}

export interface OrganizationToolCalls {
  total: number
  failed: number
  /**
   * Calls that name a tool and arguments this member had already called.
   * Unavailable when a call's arguments were not recorded.
   */
  repeated: Measured<number>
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
  /**
   * The entries of tool calls the member made itself. Unavailable when there is none and its
   * conversation shows that it made some.
   */
  toolCalls: Measured<OrganizationToolCalls>
  /**
   * The trace entries that hold the member's own work, with any the record names
   * and does not hold. Spans fill it. No other source can: a caller that knows
   * which trace is whose states it here.
   */
  entries: Measured<readonly TraceEntries[]>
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
  /** First and last known instant the record covers, in epoch milliseconds. */
  window: Measured<{ from: number; to: number }>
  /**
   * Why the run may have begun before `window.from`: an entry with no known start
   * may have come first. No time counted from the start is certain then.
   */
  startUnknown?: string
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
   * Trace entries that are no member's work, such as a span above every agent.
   * One that is neither here nor in a member's `entries` may be anybody's.
   */
  otherEntries?: readonly TraceEntries[]
  /**
   * Trace entries that may be anybody's: one with a lost parent, and that parent,
   * which the record names and does not hold. While there is one, no member's
   * count is certain.
   */
  ownerlessEntries?: readonly TraceEntries[]
  /**
   * Trace entries that others name as their parent and the record does not hold.
   * They stand in `ownerlessEntries` or in the `entries` of a member too.
   */
  lostParents?: readonly TraceEntries[]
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

const NO_TOOL_CALLS = unavailable('the source lists no tool calls')
const NO_ENTRIES = unavailable(
  'the source does not say which trace entries hold its work, so state them in the `entries` of the member',
)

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
        toolCalls: NO_TOOL_CALLS,
        entries: NO_ENTRIES,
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

function reportedTokens(
  usage: Pick<RolloutLine['cost'], 'tokens_in' | 'tokens_out'> | null | undefined,
): Measured<OrganizationTokens> {
  return usage?.tokens_in == null || usage.tokens_out === null
    ? unavailable('no complete token count was recorded')
    : { input: usage.tokens_in, output: usage.tokens_out }
}

/**
 * A run read through a supervisor-run reader: the journal's structure with its
 * spend, outputs and continued sessions. A role is the one the reader left on
 * the spawn row (the Runtime reader names a member that owns a journal tree a
 * supervisor and every other member a worker); this function adds none.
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
  const spend = memberSpend(tree, sources)
  const recordsOutputs = tree.closes.some((close) => close.outRef !== null)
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
        const usage = spend.members.get(member.id)
        return {
          ...member,
          role,
          label: member.label ?? (spawnById.get(member.id)?.label || null),
          endedAt: member.endedAt ?? close?.at ?? null,
          tokens: reportedTokens(isRoot ? spend.root : usage?.own),
          subtreeTokens: isRoot
            ? unavailable('the root settles no subtree spend')
            : reportedTokens(usage?.subtree),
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
    const reported = reportedTokens(line.cost)
    // Older delegating rows may include some or all of the work under the member.
    const ambiguous =
      line.cost.token_scope !== 'invocation' &&
      parent !== null &&
      (hasChildren.has(line.rollout_id) || line.role === 'supervisor')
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
          ? unavailable('the row reports its own tokens only')
          : reported),
      contexts,
      output: unavailable('rollout rows carry no reference to what a member delivered'),
      toolCalls: NO_TOOL_CALLS,
      entries: NO_ENTRIES,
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
    const at = recordedInstant(stamp)
    return at === null ? [] : [at]
  })
}

/** The first or the last instant of some stamps; null while one is not known, since it could be that one. */
function outermost(
  stamps: readonly string[],
  pick: (one: number, other: number) => number,
): number | null {
  const known = instantsOf(stamps)
  if (known.length === 0 || known.length < stamps.length) return null
  return known.reduce((outer, at) => pick(outer, at))
}

/**
 * Whether an entry may have come before every known time. One with a known start did not. Of the
 * others the record shows it by who holds or started whom: an entry starts after the one that holds
 * it, and an agent after the one that started it. The place in a file shows nothing, because many
 * exporters write a span when it ends. `starters` gives, for a trace, the one that started it.
 */
function couldComeFirst(
  spans: readonly TraceAnalystSpan[],
  starters: ReadonlyMap<string, string>,
): (span: TraceAnalystSpan) => boolean {
  const keyOf = (traceId: string, spanId: string): string => JSON.stringify([traceId, spanId])
  const byKey = new Map(spans.map((span) => [keyOf(span.trace_id, span.span_id), span]))
  const holderOf = ({ trace_id, parent_span_id: id }: TraceAnalystSpan) =>
    id === null ? undefined : byKey.get(keyOf(trace_id, id))
  return (span) => {
    const seen = new Set<TraceAnalystSpan>()
    for (let one: TraceAnalystSpan | undefined = span; one !== undefined; one = holderOf(one)) {
      if (recordedInstant(one.start_time) !== null) return false
      if (seen.has(one)) break
      seen.add(one)
    }
    // An agent that began the run itself, or whose starters form a loop, has nobody before it.
    const traces = new Set([span.trace_id])
    let starter = starters.get(span.trace_id)
    if (starter === undefined) return true
    for (; starter !== undefined; starter = starters.get(starter)) {
      if (traces.has(starter)) return true
      traces.add(starter)
    }
    return false
  }
}

/** Whether a recorded name can be an id: readers are told it as a part of a line. */
const isUsableId = (id: string): boolean =>
  id.length <= TRACE_ANALYSIS_LIMITS.identifierCharacters && !/[\p{Cc}\u2028\u2029]/u.test(id)

/** What marks a span as an agent instance's: its agent name, or its own name when it is an evaluator. */
function spanTag(span: TraceAnalystSpan): string | null {
  if (contractSpanKind(span) === 'EVALUATOR') {
    return JSON.stringify(['judge', span.agent_name ?? span.name])
  }
  return span.agent_name === null ? null : JSON.stringify(['agent', span.agent_name])
}

/** What shows a tool call in a recorded conversation: a field, a part's type or a reason to stop. */
const TOOL_CALL = /"(?:tool|function)[_-]?(?:calls?|use)\\*"(?!\s*:\s*(?:"?\[\s*\]|null))/iu

/** Whether an entry shows a tool call, asked for now or in the conversation it was given. */
const showsToolCall = (span: TraceAnalystSpan): boolean =>
  Object.entries(span.attributes).some(([name, value]) =>
    TOOL_CALL.test(`"${name.replaceAll('.', '":{"')}":${JSON.stringify(value)}`),
  )

function toolCallsOf(spans: readonly TraceAnalystSpan[]): Measured<OrganizationToolCalls> {
  const calls = spans.filter((span) => contractSpanKind(span) === 'TOOL')
  const modelCalls = spans.filter((span) => contractSpanKind(span) === 'LLM')
  // An agent's entry can repeat what others did, so it is asked only when nothing else can say.
  const conversation = modelCalls.length > 0 ? modelCalls : spans
  if (calls.length === 0 && conversation.some(showsToolCall)) {
    return unavailable('its conversation shows tool calls, and no entry holds one')
  }
  if (calls.length === 0 && conversation.some(isIncomplete)) {
    return unavailable(
      'no entry holds a tool call, and one of the entries was recorded only in part',
    )
  }
  // Requests can expose a gap, never prove execution. Count each response once
  // even when two exporters recorded it or only one included the whole batch.
  const requests = new Map<string, number>()
  for (const span of modelCalls) {
    const attrs = span.attributes
    const stopped = TOOL_CALL.test(JSON.stringify(attrs['gen_ai.response.finish_reasons']))
    const size = Math.max(stopped ? 1 : 0, spanToolBatchSize(span))
    if (size === 0) continue
    const id = attrs['gen_ai.response.id']
    const key = typeof id === 'string' && id ? `response:${id}` : `span:${span.span_id}`
    requests.set(key, Math.max(size, requests.get(key) ?? 0))
  }
  const requested = [...requests.values()].reduce((total, n) => total + n, 0)
  const seen = new Set<string>()
  let repeated = 0
  let unrecorded = 0
  for (const call of calls) {
    const args = spanArguments(call)
    // Two calls can begin alike and go on differently after the cut.
    if (!args.known || holdsCutText(args.value)) {
      unrecorded += 1
      continue
    }
    const key = canonicalString([contractSpanToolName(call) ?? call.name, args.value])
    if (seen.has(key)) repeated += 1
    seen.add(key)
  }
  const failed = calls.filter(isSpanError).length
  if (requested > calls.length) {
    const evidence = [
      `the model requested at least ${requested} tool calls and the record holds ${calls.length}`,
    ]
    if (failed > 0) evidence.push(`${failed} of the recorded calls failed`)
    if (repeated > 0) evidence.push(`${repeated} repeated an earlier recorded call`)
    return unavailable(evidence.join('. '))
  }
  return {
    total: calls.length,
    failed,
    repeated:
      unrecorded === 0
        ? repeated
        : unavailable(
            `${unrecorded} of ${calls.length} tool calls did not record all their arguments`,
          ),
  }
}

export interface OrganizationSpansOptions {
  /**
   * For a team recorded as one trace per agent: every trace id, with the id of
   * the trace whose agent started it, or null for one nobody started.
   */
  startedBy?: Readonly<Record<string, string | null>>
  /**
   * Ids of members still at work when the spans were read. Their last span is
   * not their end, so the record gives them none.
   */
  running?: readonly string[]
  /**
   * Ids that spans name as their parent and that were never entries of this run,
   * such as the request that started it. Any other parent that is not among the
   * spans is taken for a lost entry of the run.
   */
  outside?: readonly string[]
}

/** The spans of one member, in start order, and the topmost span of each of its instances. */
interface MemberSpans {
  roots: TraceAnalystSpan[]
  spans: TraceAnalystSpan[]
  /** Ids of entries of its own that the capture names and does not hold. */
  lost: readonly string[]
}

/** Ids that spans name as their parent and the capture does not hold. */
function lostParents(
  spans: readonly TraceAnalystSpan[],
  held: { has(spanId: string): boolean },
): string[] {
  const named = spans.flatMap(({ parent_span_id: id }) => (id === null ? [] : [id]))
  return [...new Set(named)].filter((id) => !held.has(id))
}

const inStartOrder = (spans: readonly TraceAnalystSpan[]): TraceAnalystSpan[] =>
  [...spans].sort(
    (a, b) => (recordedInstant(a.start_time) ?? 0) - (recordedInstant(b.start_time) ?? 0),
  )

/**
 * OpenTelemetry spans of one team. By default they are one trace, and a member
 * is one agent instance: the topmost span that names an agent, with every span
 * under it that names the same agent or none. An evaluator span is a judge, a
 * member of its own. Instances that carry one `agent.loop.id` are one member; one
 * with a line break or over 256 characters counts as none.
 *
 * With `startedBy` they are one trace per agent: each trace is one member, by
 * its trace id, under the member whose trace started it. Several traces without
 * it are several records (`organizationRecordsFromOtlpText`).
 */
export function organizationRecordFromSpans(
  runRecordId: string,
  spans: readonly TraceAnalystSpan[],
  options: OrganizationSpansOptions = {},
): OrganizationRecordOutcome {
  const outside = new Set(options.outside)
  const inside = spans.find((span) => outside.has(span.span_id))
  if (inside !== undefined) {
    return fail(`outside of ${runRecordId} names ${inside.span_id}, which is one of its spans`)
  }
  const recorded = spans.map((span) =>
    span.parent_span_id !== null && outside.has(span.parent_span_id)
      ? { ...span, parent_span_id: null }
      : span,
  )
  const byTrace = new Map<string, TraceAnalystSpan[]>()
  for (const span of recorded) {
    const rows = byTrace.get(span.trace_id)
    if (rows === undefined) byTrace.set(span.trace_id, [span])
    else rows.push(span)
  }
  if (options.startedBy !== undefined) {
    return recordFromTraces(runRecordId, byTrace, options.startedBy, options)
  }
  if (byTrace.size > 1) {
    return fail(
      `spans of ${runRecordId} come from ${byTrace.size} traces; a record reads one, unless startedBy says which trace started which`,
    )
  }
  return recordFromTrace(runRecordId, recorded, options)
}

/** A team recorded as one trace per agent. */
function recordFromTraces(
  runRecordId: string,
  byTrace: ReadonlyMap<string, readonly TraceAnalystSpan[]>,
  startedBy: Readonly<Record<string, string | null>>,
  options: OrganizationSpansOptions,
): OrganizationRecordOutcome {
  if (byTrace.size === 0) return fail(`no spans for ${runRecordId}`)
  const unrecorded = Object.keys(startedBy).filter((traceId) => !byTrace.has(traceId))
  if (unrecorded.length > 0) {
    return fail(`startedBy of ${runRecordId} names traces with no spans: ${unrecorded.join(', ')}`)
  }
  const drafts = new Map<string, MemberSpans>()
  const parents = new Map<string, Measured<string | null>>()
  for (const [traceId, spans] of byTrace) {
    if (!Object.hasOwn(startedBy, traceId)) {
      return fail(`startedBy of ${runRecordId} says nothing about trace ${traceId}`)
    }
    const ordered = inStartOrder(spans)
    if (new Set(spans.map((span) => span.span_id)).size !== spans.length) {
      return fail(`duplicate span ids in trace ${traceId} of ${runRecordId}`)
    }
    const top = ordered.find((span) => span.parent_span_id === null) ?? ordered[0]!
    const parent = startedBy[traceId]!
    // The first entry of a started agent can name the one that started it, in the other trace.
    const starter = parent === null ? [] : (byTrace.get(parent) ?? [])
    const held = new Set([...spans, ...starter].map((span) => span.span_id))
    drafts.set(traceId, { roots: [top], spans: ordered, lost: lostParents(spans, held) })
    parents.set(
      traceId,
      parent === null || byTrace.has(parent)
        ? parent
        : unavailable(
            `trace ${parent}, which started it, is not in this capture. If it is no part of this run, state null for ${traceId} in \`startedBy\`. If it is, pass its spans too.`,
          ),
    )
  }
  const spans = [...byTrace.values()].flat()
  return recordFromMembers(runRecordId, spans, drafts, parents, options, NO_CAVEATS)
}

function recordFromTrace(
  runRecordId: string,
  spans: readonly TraceAnalystSpan[],
  options: OrganizationSpansOptions,
): OrganizationRecordOutcome {
  const byId = new Map(spans.map((span) => [span.span_id, span]))
  if (byId.size !== spans.length) return fail(`duplicate span ids in ${runRecordId}`)

  // The nearest ancestor that names an agent: found, not reachable (with the reason), or none above.
  type Above = { span: TraceAnalystSpan } | { gap: string } | null
  const taggedAbove = (span: TraceAnalystSpan): Above => {
    const seen = new Set<string>([span.span_id])
    for (let parentId = span.parent_span_id; parentId !== null; ) {
      const parent = byId.get(parentId)
      if (parent === undefined) {
        const advice = aboutLostParent(parentId)
        return { gap: `ancestor span ${parentId} is not in this capture. ${advice}` }
      }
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
    return typeof value === 'string' && value.length > 0 && isUsableId(`loop:${value}`)
      ? value
      : null
  }
  const memberIdOf = (root: TraceAnalystSpan): string => {
    const loop = loopId(root)
    return loop === null ? root.span_id : `loop:${loop}`
  }

  const drafts = new Map<string, MemberSpans>()
  const ownerOf = new Map<string, string>()
  const nobodys: string[] = []
  // A lost entry may be the work of any member: nothing here says who it was.
  const lost = lostParents(spans, byId)
  const ownerless = [...lost]
  let unownedTokenSpans = 0
  for (const span of inStartOrder(spans)) {
    const holder = holderOf(span)
    if (holder === null) {
      // With a gap above it, the capture does not say whose it is.
      const unplaced = taggedAbove(span) === null ? nobodys : ownerless
      unplaced.push(span.span_id)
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
    const draft = drafts.get(id) ?? { roots: [], spans: [], lost: [] }
    drafts.set(id, draft)
    if (!draft.roots.includes(root)) draft.roots.push(root)
    draft.spans.push(span)
    ownerOf.set(span.span_id, id)
  }
  if (drafts.size === 0) return fail(`no span of ${runRecordId} names an agent`)

  const parentOf = (id: string, draft: MemberSpans): Measured<string | null> => {
    const above = taggedAbove(draft.roots[0]!)
    if (above === null) return null
    if ('gap' in above) return unavailable(above.gap)
    const parent = ownerOf.get(above.span.span_id)
    return parent === undefined || parent === id
      ? unavailable('the instance starts under a span of its own loop')
      : parent
  }
  const parents = new Map([...drafts].map(([id, draft]) => [id, parentOf(id, draft)]))
  // Instances that share a name and a parent, with no loop id to say whether they are one member.
  const unsplit = new Map<string, number>()
  for (const [id, draft] of drafts) {
    const root = draft.roots[0]!
    if (loopId(root) !== null) continue
    const key = JSON.stringify([spanTag(root), parents.get(id)])
    unsplit.set(key, (unsplit.get(key) ?? 0) + 1)
  }
  const ambiguous = [...unsplit.values()].filter((count) => count > 1)
  const caveats = {
    members:
      ambiguous.length === 0
        ? null
        : `${ambiguous.reduce((sum, count) => sum + count, 0)} agent instances share a name and a parent with no loop id, so the trace does not say whether they are one member or several`,
    tokens:
      unownedTokenSpans === 0
        ? null
        : `${unownedTokenSpans} spans report tokens that the capture places under no agent`,
  }
  return recordFromMembers(runRecordId, spans, drafts, parents, options, caveats, {
    nobodys,
    ownerless,
    lost,
  })
}

function recordFromMembers(
  runRecordId: string,
  spans: readonly TraceAnalystSpan[],
  drafts: ReadonlyMap<string, MemberSpans>,
  parents: ReadonlyMap<string, Measured<string | null>>,
  options: OrganizationSpansOptions,
  caveats: OrganizationRecord['caveats'],
  /** Ids of entries in the one trace that no member owns; `lost` are the `ownerless` not held. */
  unowned: Record<'nobodys' | 'ownerless' | 'lost', readonly string[]> = {
    nobodys: [],
    ownerless: [],
    lost: [],
  },
): OrganizationRecordOutcome {
  const running = new Set(options.running)
  const strangers = [...running].filter((id) => !drafts.has(id))
  if (strangers.length > 0) {
    return fail(`running of ${runRecordId} names no member: ${strangers.join(', ')}`)
  }
  const hasChildren = new Set(
    [...parents.values()].flatMap((parent) => (typeof parent === 'string' ? [parent] : [])),
  )
  const traceOf = (id: string): string => drafts.get(id)!.roots[0]!.trace_id
  const startedTraces = new Set(
    [...parents].flatMap(([id, parent]) =>
      typeof parent === 'string' && traceOf(id) !== traceOf(parent) ? [parent] : [],
    ),
  )
  const lostFrom = (traceId: string, ids: readonly string[]): string | null => {
    const entries = ids.map((id) => ({ name: `entry ${id} of trace ${traceId}`, parentId: id }))
    return missingFrom('the capture', entries)
  }
  const trace_id = spans[0]!.trace_id
  const entriesOf = (span_ids: readonly string[]): TraceEntries[] =>
    span_ids.length === 0 ? [] : [{ trace_id, span_ids }]
  const nobodys = entriesOf(unowned.nobodys)
  const ownerless = entriesOf(unowned.ownerless)
  const unownedLost = lostFrom(trace_id, unowned.lost)
  const allLost = entriesOf(unowned.lost)
  for (const [id, { lost }] of drafts) {
    if (lost.length > 0) allLost.push({ trace_id: traceOf(id), span_ids: lost })
  }
  const coverage = new RecordCoverage({
    members: [...drafts.keys()],
    missing: new Map(
      [...drafts].flatMap(([id, { lost }]) => {
        const reason = lostFrom(traceOf(id), lost)
        return reason === null ? [] : [[id, reason] as const]
      }),
    ),
    elsewhere: unownedLost,
    teammate: lacksTeammate(parents),
    ownerless: { entries: unowned.ownerless.length, missing: unownedLost },
  })
  const members = [...drafts].map(([id, draft]): OrganizationMember => {
    const root = draft.roots[0]!
    const uncounted = coverage.whyNot({ about: [id], read: [id] })
    const measured = summarizeExecutionMeasurements(
      draft.spans.map((span) => ({
        id: span.span_id,
        ...(span.parent_span_id === null ? {} : { parentId: span.parent_span_id }),
        attributes: span.attributes,
        kind: contractSpanKind(span),
      })),
    )
    const starts = draft.spans.map((span) => span.start_time)
    const ends = draft.spans.map((span) => span.end_time)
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
      if (startedTraces.has(id)) {
        tokens = unavailable(
          'the trace of this member reports one total and does not say whether it covers the traces it started',
        )
        subtreeTokens = tokens
      } else if (hasChildren.has(id)) {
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
      role: contractSpanKind(root) === 'EVALUATOR' ? 'judge' : null,
      label: root.agent_name ?? root.name,
      startedAt: outermost(starts, Math.min),
      endedAt: running.has(id) ? null : outermost(ends, Math.max),
      tokens,
      subtreeTokens,
      contexts:
        conversations.size === 0
          ? unavailable('no span of this member carries a conversation id')
          : [...conversations],
      output: unavailable('the span projection carries no reference to what a member delivered'),
      toolCalls: uncounted === null ? toolCallsOf(draft.spans) : unavailable(uncounted),
      entries: [
        {
          trace_id: root.trace_id,
          span_ids: [...draft.spans.map((span) => span.span_id), ...draft.lost],
        },
      ],
    }
  })
  const instants = instantsOf(spans.flatMap((span) => [span.start_time, span.end_time]))
  const starters = new Map(
    [...parents].flatMap(([id, parent]) =>
      typeof parent === 'string' && traceOf(id) !== traceOf(parent)
        ? [[traceOf(id), traceOf(parent)] as const]
        : [],
    ),
  )
  const early = spans.find(couldComeFirst(spans, starters))
  const noLinks = 'the span projection keeps no link between spans'
  return {
    succeeded: true,
    value: {
      runRecordId,
      source: 'spans',
      members,
      window:
        instants.length === 0
          ? unavailable('no span carries an instant')
          : {
              from: instants.reduce((first, at) => Math.min(first, at)),
              to: instants.reduce((last, at) => Math.max(last, at)),
            },
      ...(early === undefined
        ? {}
        : {
            startUnknown: `the record does not say when the run began: entry ${early.span_id} of trace ${early.trace_id} has no known start, and nothing shows that it came later`,
          }),
      messages: unavailable(`${noLinks}, so it cannot show a message between members`),
      deliveries: unavailable(`${noLinks}, so it cannot show a delivery between members`),
      reads: NO_STORED_READS,
      judges: members.filter((member) => member.role === 'judge').map((member) => member.id),
      ...(nobodys.length === 0 ? {} : { otherEntries: nobodys }),
      ...(ownerless.length === 0 ? {} : { ownerlessEntries: ownerless }),
      ...(allLost.length === 0 ? {} : { lostParents: allLost }),
      caveats,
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
