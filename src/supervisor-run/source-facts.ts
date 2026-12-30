import { isRecord } from '../llm-client/json'
import { expandJournalEventGroup } from './journal-event-group'
import {
  type Measured,
  type NamedResourceReceipt,
  type ResourceSpendRecord,
  type SupervisorRunNodeRole,
  type SupervisorRunSources,
  unavailable,
  type WorkerPlacement,
} from './types'

// ---------------------------------------------------------------------------
// Journal shapes — structurally parsed. The journal is the contract, not the type.
// ---------------------------------------------------------------------------

interface JournalEvent {
  kind?: unknown
  id?: unknown
  parent?: unknown
  label?: unknown
  role?: unknown
  profileDigest?: unknown
  ownedTreeRoot?: unknown
  runtime?: unknown
  status?: unknown
  verdict?: unknown
  reason?: unknown
  infra?: unknown
  seq?: unknown
  at?: unknown
  spend?: unknown
  spent?: unknown
  outRef?: unknown
  continues?: unknown
}

interface Tokens {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  inputKnown?: boolean
  outputKnown?: boolean
  cacheReadKnown?: boolean
  cacheWriteKnown?: boolean
  /** False when the event carried no cache counters at all — not "zero cached". */
  hasCache: boolean
  /**
   * False only when the record carried `cacheBreakdownKnown: false` — Runtime's mark for a
   * provider that reported a total without splitting cache reads from cache writes. The
   * counters that ARE present are then a partial split, never a measured "zero cached".
   */
  breakdownKnown: boolean
}

interface SpendLike {
  readonly resources?: Measured<readonly NamedResourceReceipt[]>
  tokens: Tokens
  /** Both counts are present and the source considers the token receipt complete. */
  tokensKnown: boolean
  usd: number
  /** The receipt carries a measured price. An estimate can still appear in `usd`. */
  usdKnown: boolean
}

export function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {}
}

function recordedAmount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

/** An unflagged legacy price is measured unless the receipt identifies it as an estimate. */
function measuredUsd(amount: unknown, receipt: Record<string, unknown>): number | null {
  return receipt.usdKnown === true ||
    (receipt.usdKnown === undefined && receipt.usdEstimated === undefined)
    ? recordedAmount(amount)
    : null
}

function readResources(value: unknown): Measured<readonly NamedResourceReceipt[]> {
  if (value === undefined) return unavailable('resource map not recorded')
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return unavailable('resource map is malformed')
  }
  return Object.entries(value).map(([name, raw]) => {
    const entry = asRecord(raw)
    return {
      name: name.trim() ? name : unavailable('resource name is empty'),
      unit:
        typeof entry.unit === 'string' && entry.unit.trim()
          ? entry.unit
          : unavailable('resource unit is missing or invalid'),
      amount:
        typeof entry.amount === 'number' && Number.isFinite(entry.amount) && entry.amount >= 0
          ? entry.amount
          : unavailable('resource amount is missing or invalid'),
      known:
        typeof entry.known === 'boolean'
          ? entry.known
          : unavailable('resource completeness is missing or invalid'),
    }
  })
}

export function readSpend(v: unknown): SpendLike {
  const rec = asRecord(v)
  const tok = asRecord(rec.tokens)
  const input = recordedAmount(tok.input)
  const output = recordedAmount(tok.output)
  const cacheRead = recordedAmount(tok.cacheRead ?? tok.cache_read)
  const cacheWrite = recordedAmount(tok.cacheWrite ?? tok.cache_write)
  const usd = recordedAmount(rec.usd)
  const counted =
    (rec.tokensKnown === undefined || rec.tokensKnown === true) &&
    (tok.tokensKnown === undefined || tok.tokensKnown === true)
  const breakdownKnown = tok.cacheBreakdownKnown === undefined || tok.cacheBreakdownKnown === true
  return {
    tokens: {
      input: input ?? 0,
      output: output ?? 0,
      cacheRead: cacheRead ?? 0,
      cacheWrite: cacheWrite ?? 0,
      inputKnown: counted && input !== null,
      outputKnown: counted && output !== null,
      cacheReadKnown: counted && breakdownKnown && cacheRead !== null,
      cacheWriteKnown: counted && breakdownKnown && cacheWrite !== null,
      hasCache: cacheRead !== null || cacheWrite !== null,
      breakdownKnown,
    },
    resources: readResources(rec.resources),
    tokensKnown: counted && input !== null && output !== null,
    usd: usd ?? 0,
    usdKnown: measuredUsd(usd, rec) !== null,
  }
}

export function parseJsonl(text: string | null): Record<string, unknown>[] {
  return parseJsonlWithDiagnostics(text).rows
}

interface ParsedJsonl {
  readonly rows: Record<string, unknown>[]
  readonly invalidRows: number
}

function parseJsonlWithDiagnostics(text: string | null): ParsedJsonl {
  if (text === null) return { rows: [], invalidRows: 0 }
  const out: Record<string, unknown>[] = []
  let invalidRows = 0
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (isRecord(parsed)) {
        out.push(parsed)
      } else {
        invalidRows += 1
      }
    } catch {
      invalidRows += 1
    }
  }
  return { rows: out, invalidRows }
}

export function parseJsonRecord(text: string | null): Record<string, unknown> | null {
  if (text === null) return null
  try {
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function ms(at: unknown): number | null {
  if (typeof at !== 'string') return null
  const t = Date.parse(at)
  return Number.isFinite(t) ? t : null
}

// ---------------------------------------------------------------------------
// The supervision tree, as parsed from the journal event stream.
// ---------------------------------------------------------------------------

export interface SpawnRow {
  /** Zero-based row among parsed journal objects. */
  sourceRow: number
  id: string
  parent: string | null
  label: string
  /** Null when the source did not explicitly record a role. */
  role: SupervisorRunNodeRole | null
  /** Exact canonical AgentProfile digest, when the source recorded one. */
  profileDigest: string | null
  /** Exact execution runtime tag, when the source recorded one. */
  runtime: string | null
  /** Runtime tree key declared by a driving node when it differs from the node id. */
  ownedTreeRoot?: string
  /** The node whose held session this spawn continues, when the row names one. */
  continues: string | null
  at: number | null
  /** False when identity, parentage, label, or role was malformed. */
  valid: boolean
  invalidFields: readonly string[]
}

export interface CloseRow {
  id: string
  kind: 'settled' | 'cancelled'
  status: string | null
  /** String verdict from flat journals, or valid/invalid for a structured verdict. */
  verdict: string | null
  /** Structured verdict validity, when recorded. */
  valid: boolean | null
  /** Structured verdict score, preserved without boolean coercion. */
  score: number | null
  /** The verdict exactly as the journal carried it. */
  rawVerdict: unknown | null
  /** Terminal failure detail exactly as recorded. */
  reason: string | null
  /** Whether Runtime classified the failure as infrastructure-caused. */
  infra: boolean | null
  at: number | null
  spend: SpendLike
  /** Reference to what the node delivered, when its settled row names one; equal references are the same answer. */
  outRef: string | null
  /** False when the close event carried no spend object — not "spent nothing". */
  hasSpend: boolean
}

export interface WorkerLogFacts {
  /** Position in `SupervisorRunSources.workers`, retained for exact evidence paths. */
  sourceIndex: number
  workerId: string | null
  label: string
  /** `false` means the artifact was missing; a captured empty artifact is `true`. */
  inboxCaptured: boolean
  eventsCaptured: boolean
  inboxInvalidRows: number
  eventsInvalidRows: number
  started: number | null
  /** True once a `finished` event was seen — independent of whether its `at` parsed. */
  finished: boolean
  finishedAt: number | null
  passed: boolean | null
  /** Numeric score exactly as the finished event recorded it. */
  score: number | null
  /** `patchBytes` as reported by the finished event (not the patch file's size). */
  finishedPatchBytes: number | null
  evidenceBytes: number
  /** Unique queued request ids, or null when exact accounting is unavailable. */
  steersQueued: number | null
  /** Unique matched request ids acknowledged as delivered, or null when unavailable. */
  steersDelivered: number | null
  steersQueuedUnavailable: string | null
  steersDeliveredUnavailable: string | null
  questions: number
  steerRequests: SteerRequestFact[]
  steerAcknowledgements: SteerAcknowledgementFact[]
}

export interface SteerRequestFact {
  /** Durable inbox request id; null when the row did not retain one. */
  requestId: string | null
  row: number
}

export interface SteerAcknowledgementFact {
  /** Worker event request id; null when the event cannot be correlated. */
  requestId: string | null
  /** `null` means the acknowledgement omitted delivery status. */
  delivered: boolean | null
  row: number
}

/**
 * The tree + timeline the report is computed from, exposed because the rollout-row
 * minter needs exactly the same parse (one parser, two consumers).
 */
export interface SupervisorTreeFacts {
  readonly resourceRecords?: readonly ResourceSpendRecord[]
  readonly rootId: string | null
  readonly spawns: readonly SpawnRow[]
  readonly closes: readonly CloseRow[]
  readonly workerSpawns: readonly SpawnRow[]
  readonly workerCloses: readonly CloseRow[]
  /** Sums of reporting root meters, with the coverage of each channel. */
  readonly brain: {
    /** Reported subtotals. The per-counter flags mark which totals cover every meter. */
    tokensIn: number
    tokensOut: number
    cacheRead: number
    cacheWrite: number
    inputKnown?: boolean
    outputKnown?: boolean
    cacheReadKnown?: boolean
    cacheWriteKnown?: boolean
    hasCache: boolean
    cacheBreakdownKnown: boolean
    tokensKnownCount: number
    tokensUnknownCount: number
    usd: number
    usdKnownCount: number
    usdUnknownCount: number
    meteredCount: number
  }
  readonly workerLogs: ReadonlyMap<string, WorkerLogFacts>
  /** Every worker source row, including duplicate identities that a map cannot retain. */
  readonly workerLogRows: readonly WorkerLogFacts[]
  /** Every non-empty input journal line; a group occupies one line regardless of its size. */
  readonly journalRows: number
  /**
   * Journal lines this parser could not interpret at all: invalid JSON, non-objects, and
   * JSON objects carrying no record shape it recognizes.
   *
   * This count is what separates "the run was empty" from "the input was unreadable".
   * Zero spawns with zero invalid rows is a positive claim that nothing happened; it must
   * only ever be made about bytes the parser actually understood.
   */
  readonly journalInvalidRows: number
  /** The `journalInvalidRows` subset that was not valid JSON, or not a JSON object. */
  readonly journalMalformedJsonRows: number
  /**
   * Records recognized but deliberately not folded into the tree, counted by kind — the
   * runtime envelope's `begin` header and the `waiting` / `woken` wait-node events. Kept
   * separate from `journalInvalidRows` because these rows were understood, not rejected.
   */
  readonly journalIgnoredRowsByKind: Readonly<Record<string, number>>
  /**
   * Every metered event read, root-attributed or not. `brain.meteredCount` covers only the
   * root's own spend. Event counters count each group member, while journalRows and
   * journalInvalidRows count input lines. Without groups, journalRows equals
   * spawns + closes + journalMeteredRows + ignored + journalInvalidRows.
   */
  readonly journalMeteredRows: number
  /**
   * Every metered event, with the journal tree it was written in. A nested driver meters
   * its own turns under its id in the tree it owns, and its parent journals the driver
   * inference of the driver's whole subtree as one more metered event under the same id in
   * the parent's tree; the driver's settled `spent` is the work of the nodes under it only.
   */
  readonly meteredRows: readonly MeteredRow[]
  /** The journal tree each node's first spawn row was written in; null for a flat row. */
  readonly spawnTrees: ReadonlyMap<string, string | null>
  /** Where each node ran, from its last known materialization and execution receipts. */
  readonly placements: ReadonlyMap<string, WorkerPlacement>
  /** Which dialect(s) the journal's rows were actually written in. */
  readonly journalDialect: SupervisorJournalDialect
  /** Parsed once with the journal and worker artifacts. */
  readonly state: Record<string, unknown> | null
  readonly startedAt: number | null
  readonly completedAt: number | null
  /**
   * First and last stamped tree events (spawned / settled / cancelled /
   * metered) in the journal — the bounds of observed activity. They derive a
   * lower-bound wall for a store that writes no completion stamp.
   */
  readonly firstEventAt: number | null
  readonly lastEventAt: number | null
}

interface VerdictFacts {
  label: string | null
  valid: boolean | null
  score: number | null
  raw: unknown | null
}

function readVerdict(v: unknown): VerdictFacts {
  if (typeof v === 'string') return { label: v, valid: null, score: null, raw: v }
  if (typeof v !== 'object' || v === null) {
    return { label: null, valid: null, score: null, raw: null }
  }
  const rec = v as Record<string, unknown>
  const valid = typeof rec.valid === 'boolean' ? rec.valid : null
  return {
    label: valid === null ? null : valid ? 'valid' : 'invalid',
    valid,
    score: typeof rec.score === 'number' && Number.isFinite(rec.score) ? rec.score : null,
    raw: v,
  }
}

export function workerSourceKey(
  worker: NonNullable<SupervisorRunSources['workers']>[number],
): string {
  return worker.workerId ?? worker.label
}

// ---------------------------------------------------------------------------
// Journal dialects — the two shapes a supervision journal is actually written in.
// ---------------------------------------------------------------------------

/**
 * How a journal's rows were shaped on disk.
 *
 * `flat` — one event object per line (`{kind:'spawned', id, ...}`). Claude Code
 * and other adapters may synthesize this shape for the pure analyzer.
 *
 * `runtime-envelope` — the records `agent-runtime`'s `FileSpawnJournal` writes:
 * a `{kind:'begin', root, at}` header followed by `{kind:'event', root, event}`
 * or atomic `{kind:'events', root, events:[...]}` envelopes. It is
 * the layout `createFileRunContext(dir)` produces at `<dir>/spawn-journal.jsonl`.
 * This dialect is READ, not tolerated: agent-runtime is the writer, so a reader
 * that could not interpret it was the defect, and `journalDialect` records which
 * shape the bytes actually had so an unexpected one is never invisible.
 *
 * `mixed` — rows of both shapes in one file. `none` — no interpretable row at all.
 */
export type SupervisorJournalDialect = 'none' | 'flat' | 'runtime-envelope' | 'mixed'

type JournalRowDialect = 'flat' | 'runtime-envelope'

/** Event kinds this parser folds into the tree. */
const TREE_EVENT_KINDS = ['spawned', 'settled', 'cancelled', 'metered'] as const
type TreeEventKind = (typeof TREE_EVENT_KINDS)[number]

/**
 * Event kinds `agent-runtime` journals that this parser recognizes but does not model as
 * tree nodes: `waiting` arms a wait node and `woken` settles it. They are counted by kind
 * rather than dropped, so "understood, not modeled" can never be mistaken for "absent".
 */
const UNMODELLED_EVENT_KINDS: readonly string[] = ['waiting', 'woken']

function treeEventKind(value: unknown): TreeEventKind | null {
  return (TREE_EVENT_KINDS as readonly unknown[]).includes(value) ? (value as TreeEventKind) : null
}

type JournalRowReading =
  | {
      outcome: 'event'
      dialect: JournalRowDialect
      kind: TreeEventKind
      event: JournalEvent
    }
  | { outcome: 'ignored'; dialect: JournalRowDialect; kind: string; event?: object }
  | { outcome: 'unreadable' }

/**
 * Classify one parsed journal row. Every row lands in exactly one outcome — interpreted,
 * recognized-but-not-modeled, or unreadable — because a row that falls through silently is
 * how a run with events reads as a run with none.
 */
function readJournalRow(row: Record<string, unknown>): JournalRowReading {
  const kind = row.kind
  if (typeof kind !== 'string') return { outcome: 'unreadable' }

  // agent-runtime's FileSpawnJournal record header. It carries no event.
  if (kind === 'begin' && typeof row.root === 'string') {
    return { outcome: 'ignored', dialect: 'runtime-envelope', kind: 'begin' }
  }
  if (kind === 'event') {
    const inner = row.event
    if (typeof inner !== 'object' || inner === null || Array.isArray(inner)) {
      return { outcome: 'unreadable' }
    }
    const innerKind = (inner as Record<string, unknown>).kind
    if (typeof innerKind !== 'string') return { outcome: 'unreadable' }
    const tree = treeEventKind(innerKind)
    if (tree !== null) {
      return {
        outcome: 'event',
        dialect: 'runtime-envelope',
        kind: tree,
        event: inner as JournalEvent,
      }
    }
    // The envelope proves this IS a journaled event, so an unmodelled kind is recorded by
    // name rather than called unreadable — the caller sees exactly what went uncounted.
    return { outcome: 'ignored', dialect: 'runtime-envelope', kind: innerKind, event: inner }
  }

  const tree = treeEventKind(kind)
  if (tree !== null) {
    return { outcome: 'event', dialect: 'flat', kind: tree, event: row as JournalEvent }
  }
  if (UNMODELLED_EVENT_KINDS.includes(kind)) {
    return { outcome: 'ignored', dialect: 'flat', kind }
  }
  // A bare object with an unknown `kind` could be any record at all — unlike the envelope
  // case there is no evidence it is a journal event, so it counts as unreadable (fail closed).
  return { outcome: 'unreadable' }
}

function summarizeDialect(seen: ReadonlySet<JournalRowDialect>): SupervisorJournalDialect {
  if (seen.size === 0) return 'none'
  if (seen.size > 1) return 'mixed'
  return seen.has('runtime-envelope') ? 'runtime-envelope' : 'flat'
}

/** One spawned event as a row; a field that is present but unusable marks the row invalid. */
function spawnRowOf(
  ev: JournalEvent,
  id: string,
  sourceRow: number,
  rootId: string | null,
): SpawnRow {
  const parent = typeof ev.parent === 'string' && ev.parent.length > 0 ? ev.parent : null
  const label = typeof ev.label === 'string' ? ev.label : ''
  const invalidFields: string[] = []
  if (id.length === 0) invalidFields.push('id')
  const parentOmittedForFirstRoot = ev.parent === undefined && rootId === null
  if (
    ev.parent !== null &&
    !parentOmittedForFirstRoot &&
    !(typeof ev.parent === 'string' && ev.parent.length > 0)
  ) {
    invalidFields.push('parent')
  }
  if (label.length === 0) invalidFields.push('label')
  if (ev.role !== undefined && ev.role !== 'supervisor' && ev.role !== 'worker') {
    invalidFields.push('role')
  }
  if (
    ev.profileDigest !== undefined &&
    !(typeof ev.profileDigest === 'string' && ev.profileDigest.length > 0)
  ) {
    invalidFields.push('profileDigest')
  }
  if (ev.runtime !== undefined && !(typeof ev.runtime === 'string' && ev.runtime.length > 0)) {
    invalidFields.push('runtime')
  }
  const role: SupervisorRunNodeRole | null =
    ev.role === 'supervisor' || ev.role === 'worker' ? ev.role : null
  const valid = invalidFields.length === 0
  const ownedTreeRoot = nonEmptyString(ev.ownedTreeRoot)
  if (valid && parent === null && rootId === null) rootId = id
  return {
    sourceRow,
    id,
    parent,
    label,
    role,
    profileDigest:
      typeof ev.profileDigest === 'string' && ev.profileDigest.length > 0 ? ev.profileDigest : null,
    runtime: typeof ev.runtime === 'string' && ev.runtime.length > 0 ? ev.runtime : null,
    ...(ownedTreeRoot === null ? {} : { ownedTreeRoot }),
    continues: nonEmptyString(asRecord(ev.continues).ofWorker),
    at: ms(ev.at),
    valid,
    invalidFields,
  }
}

/** A settled event as a close row, with its verdict and spend. */
function settledCloseOf(ev: JournalEvent, id: string): CloseRow {
  const verdict = readVerdict(ev.verdict)
  return {
    id,
    kind: 'settled',
    status: typeof ev.status === 'string' ? ev.status : null,
    verdict: verdict.label,
    valid: verdict.valid,
    score: verdict.score,
    rawVerdict: verdict.raw,
    reason: typeof ev.reason === 'string' ? ev.reason : null,
    infra: typeof ev.infra === 'boolean' ? ev.infra : null,
    at: ms(ev.at),
    spend: readSpend(ev.spent),
    outRef: typeof ev.outRef === 'string' && ev.outRef.length > 0 ? ev.outRef : null,
    hasSpend: recordOrNull(ev.spent) !== null,
  }
}

/** A cancelled event as a close row: it carries no verdict and no spend. */
function cancelledCloseOf(ev: JournalEvent, id: string): CloseRow {
  return {
    id,
    kind: 'cancelled',
    status: 'cancelled',
    verdict: typeof ev.reason === 'string' ? ev.reason : null,
    valid: null,
    score: null,
    rawVerdict: typeof ev.reason === 'string' ? ev.reason : null,
    reason: typeof ev.reason === 'string' ? ev.reason : null,
    infra: null,
    at: ms(ev.at),
    spend: readSpend(undefined),
    outRef: typeof ev.outRef === 'string' && ev.outRef.length > 0 ? ev.outRef : null,
    hasSpend: false,
  }
}

/** One metered event and the journal tree it was written in; `tree` is null for a flat row. */
export interface MeteredRow {
  id: string
  tree: string | null
  spend: SpendLike
  at: number | null
  /** This tree, node, meter sequence and timestamp already occurred in the journal. */
  repeated?: true
}

/** What the journal rows add up to: spawn and close rows, the root, and the rows set aside. */
interface JournalReading {
  spawns: SpawnRow[]
  closes: CloseRow[]
  rootId: string | null
  unreadableRows: number
  ignoredByKind: Map<string, number>
  dialectsSeen: Set<JournalRowDialect>
  resourceRecords: ResourceSpendRecord[]
  meteredRows: MeteredRow[]
  spawnTrees: Map<string, string | null>
  placements: Map<string, WorkerPlacement>
}

/** Keep where a node ran. A receipt that says `unknown` never erases an earlier known one. */
function notePlacement(
  placements: Map<string, WorkerPlacement>,
  event: Record<string, unknown>,
): void {
  const id = nonEmptyString(event.id)
  const receipt = recordOrNull(event.receipt)
  const bound = recordOrNull(event.binding)
  if (id === null || (receipt ?? bound) === null) return
  const known = receipt?.status === 'known'
  const model = known ? recordOrNull(receipt.model) : null
  const ran = recordOrNull((known ? receipt : bound)?.execution)
  const kind = nonEmptyString(ran?.kind)
  const ranAs = nonEmptyString(ran?.id)
  const execution = kind === null || ranAs === null ? null : { kind, id: ranAs }
  const attempt = bound?.status === 'known' || execution !== null ? bound : null
  if (!known && attempt === null) return
  const last = placements.get(id)
  placements.set(id, {
    backend: (known ? nonEmptyString(receipt.backend) : null) ?? last?.backend ?? null,
    model: (model?.status === 'known' ? nonEmptyString(model.id) : null) ?? last?.model ?? null,
    execution: execution ?? last?.execution ?? null,
    attemptId: nonEmptyString(attempt?.attemptId) ?? last?.attemptId ?? null,
    binding:
      (recordOrNull(attempt?.descriptor) as WorkerPlacement['binding']) ?? last?.binding ?? null,
  })
}

function readJournal(events: Record<string, unknown>[]): JournalReading {
  const spawns: SpawnRow[] = []
  const closes: CloseRow[] = []
  let rootId: string | null = null
  let unreadableRows = 0
  const ignoredByKind = new Map<string, number>()
  const dialectsSeen = new Set<JournalRowDialect>()
  const resourceRecords: ResourceSpendRecord[] = []
  const meteredRows: MeteredRow[] = []
  const metersSeen = new Set<string>()
  const spawnTrees = new Map<string, string | null>()
  const placements = new Map<string, WorkerPlacement>()
  for (const [sourceRow, row] of events.entries()) {
    const expanded = expandJournalEventGroup(row)
    if (!expanded.succeeded) {
      unreadableRows += 1
      continue
    }
    if (expanded.value.length === 0) {
      dialectsSeen.add('runtime-envelope')
      ignoredByKind.set('events', (ignoredByKind.get('events') ?? 0) + 1)
    }
    for (const [eventIndex, eventRow] of expanded.value.entries()) {
      const reading = readJournalRow(eventRow)
      if (reading.outcome === 'unreadable') {
        unreadableRows += 1
        continue
      }
      dialectsSeen.add(reading.dialect)
      if (reading.outcome === 'ignored') {
        ignoredByKind.set(reading.kind, (ignoredByKind.get(reading.kind) ?? 0) + 1)
        notePlacement(placements, asRecord(reading.event))
        continue
      }
      const { kind, event: ev } = reading
      const id = typeof ev.id === 'string' ? ev.id : ''
      const tree = nonEmptyString(eventRow.root)
      if (kind === 'metered' || kind === 'settled' || kind === 'cancelled') {
        const field = kind === 'metered' ? 'spend' : 'spent'
        const prefix =
          row.kind === 'events'
            ? `events[${eventIndex}].`
            : reading.dialect === 'runtime-envelope'
              ? 'event.'
              : ''
        resourceRecords.push({
          nodeId: id || null,
          kind,
          source: `journal.rows[${sourceRow}].${prefix}${field}.resources`,
          resources: readResources(asRecord(kind === 'metered' ? ev.spend : ev.spent).resources),
        })
      }
      if (kind === 'spawned') {
        const spawn = spawnRowOf(ev, id, sourceRow, rootId)
        if (spawn.valid && spawn.parent === null && rootId === null) rootId = id
        if (!spawnTrees.has(id)) spawnTrees.set(id, tree)
        spawns.push(spawn)
      } else if (kind === 'settled') {
        closes.push(settledCloseOf(ev, id))
      } else if (kind === 'cancelled') {
        closes.push(cancelledCloseOf(ev, id))
      } else if (kind === 'metered') {
        // Deferred: rows are attributed after the loop, once the root is known, so a metered
        // event that precedes the root spawn is never misattributed.
        const at = ms(ev.at)
        const meter: MeteredRow = { id, tree, spend: readSpend(ev.spend), at }
        // A scoped meter sequence can restart after resume. Never collapse equal
        // amounts, separate trees or a later turn with a reused sequence.
        if (tree !== null && Number.isSafeInteger(ev.seq) && at !== null) {
          const key = JSON.stringify([tree, id, ev.seq, at])
          if (metersSeen.has(key)) meter.repeated = true
          metersSeen.add(key)
        }
        meteredRows.push(meter)
      } else {
        // `TREE_EVENT_KINDS` and these branches are one contract: adding a kind to the set
        // without a branch here would silently drop its rows, which is the defect this
        // accounting exists to prevent. The compiler refuses the omission.
        const unhandled: never = kind
        throw new Error(`unhandled journal event kind ${JSON.stringify(unhandled)}`)
      }
    }
  }
  return {
    spawns,
    closes,
    rootId,
    unreadableRows,
    ignoredByKind,
    dialectsSeen,
    resourceRecords,
    meteredRows,
    spawnTrees,
    placements,
  }
}

/** Fold disjoint receipts, keeping completeness per channel alongside the observed sum. */
export function foldSpend(
  rows: readonly { spend: SpendLike; repeated?: true }[],
): SupervisorTreeFacts['brain'] {
  let tokensIn = 0
  let tokensOut = 0
  let cacheRead = 0
  let cacheWrite = 0
  let usd = 0
  let tokensKnownCount = 0
  let usdKnownCount = 0
  let hasCache = false
  let cacheBreakdownKnown = true
  let inputKnown = rows.length > 0
  let outputKnown = rows.length > 0
  let cacheReadKnown = rows.length > 0
  let cacheWriteKnown = rows.length > 0
  for (const row of rows) {
    const spend = row.repeated ? readSpend(null) : row.spend
    const { tokens } = spend
    if (tokens.inputKnown) tokensIn += tokens.input
    if (tokens.outputKnown) tokensOut += tokens.output
    if (tokens.cacheReadKnown) cacheRead += tokens.cacheRead
    if (tokens.cacheWriteKnown) cacheWrite += tokens.cacheWrite
    inputKnown &&= tokens.inputKnown === true
    outputKnown &&= tokens.outputKnown === true
    // A zero-input bookkeeping debit has no prompt to classify. It cannot erase
    // another turn's cache receipt, or establish a cache counter on its own.
    const noPrompt =
      spend.tokensKnown && tokens.input === 0 && !tokens.hasCache && tokens.breakdownKnown
    cacheReadKnown &&= tokens.cacheReadKnown === true || noPrompt
    cacheWriteKnown &&= tokens.cacheWriteKnown === true || noPrompt
    hasCache ||= tokens.hasCache
    cacheBreakdownKnown &&= tokens.breakdownKnown
    if (spend.tokensKnown) tokensKnownCount++
    if (spend.usdKnown) {
      usd += spend.usd
      usdKnownCount++
    }
  }
  return {
    tokensIn,
    tokensOut,
    cacheRead,
    cacheWrite,
    usd,
    inputKnown,
    outputKnown,
    cacheReadKnown: hasCache && cacheReadKnown,
    cacheWriteKnown: hasCache && cacheWriteKnown,
    hasCache,
    cacheBreakdownKnown,
    tokensKnownCount,
    usdKnownCount,
    tokensUnknownCount: rows.length - tokensKnownCount,
    usdUnknownCount: rows.length - usdKnownCount,
    meteredCount: rows.length,
  }
}

/** Steer counts from a worker's inbox and acknowledgements, or the reason they cannot be stated exactly. */
function accountSteers(facts: WorkerLogFacts): void {
  const requestsById = new Map<string, number>()
  for (const request of facts.steerRequests) {
    if (request.requestId === null) continue
    requestsById.set(request.requestId, (requestsById.get(request.requestId) ?? 0) + 1)
  }
  const acknowledgementsById = new Map<string, SteerAcknowledgementFact[]>()
  for (const acknowledgement of facts.steerAcknowledgements) {
    if (acknowledgement.requestId === null) continue
    const matches = acknowledgementsById.get(acknowledgement.requestId) ?? []
    matches.push(acknowledgement)
    acknowledgementsById.set(acknowledgement.requestId, matches)
  }
  const queueProblems: string[] = []
  if (!facts.inboxCaptured) queueProblems.push('inbox absent')
  if (!facts.eventsCaptured) queueProblems.push('events absent')
  if (facts.inboxInvalidRows > 0) queueProblems.push('inbox contains malformed rows')
  if (facts.eventsInvalidRows > 0) queueProblems.push('events contain malformed rows')
  if (facts.steerRequests.some((request) => request.requestId === null)) {
    queueProblems.push('queued request id missing')
  }
  if ([...requestsById.values()].some((count) => count > 1)) {
    queueProblems.push('queued request id duplicated')
  }
  if (facts.steerAcknowledgements.some((acknowledgement) => acknowledgement.requestId === null)) {
    queueProblems.push('acknowledgement request id missing')
  }
  if ([...acknowledgementsById.keys()].some((id) => !requestsById.has(id))) {
    queueProblems.push('acknowledgement has no queued request')
  }
  if (queueProblems.length === 0) {
    facts.steersQueued = requestsById.size
  } else {
    facts.steersQueuedUnavailable = [...new Set(queueProblems)].join('; ')
  }

  const deliveryProblems = [...queueProblems]
  if ([...acknowledgementsById.values()].some((rows) => rows.length > 1)) {
    deliveryProblems.push('acknowledgement request id duplicated')
  }
  if (facts.steerAcknowledgements.some((acknowledgement) => acknowledgement.delivered === null)) {
    deliveryProblems.push('acknowledgement delivery status missing')
  }
  if (deliveryProblems.length === 0) {
    facts.steersDelivered = [...requestsById.keys()].filter((id) => {
      const acknowledgement = acknowledgementsById.get(id)
      return acknowledgement?.length === 1 && acknowledgement[0]?.delivered === true
    }).length
  } else {
    facts.steersDeliveredUnavailable = [...new Set(deliveryProblems)].join('; ')
  }
}

/** Everything one worker's inbox and event log say: timing, verdict, questions and steer accounting. */
function readWorkerLog(
  w: NonNullable<SupervisorRunSources['workers']>[number],
  sourceIndex: number,
): WorkerLogFacts {
  const facts: WorkerLogFacts = {
    sourceIndex,
    workerId: w.workerId ?? null,
    label: w.label,
    inboxCaptured: w.inbox !== null,
    eventsCaptured: w.events !== null,
    inboxInvalidRows: 0,
    eventsInvalidRows: 0,
    started: null,
    finished: false,
    finishedAt: null,
    passed: null,
    score: null,
    finishedPatchBytes: null,
    evidenceBytes: 0,
    steersQueued: null,
    steersDelivered: null,
    steersQueuedUnavailable: null,
    steersDeliveredUnavailable: null,
    questions: 0,
    steerRequests: [],
    steerAcknowledgements: [],
  }
  const parsedInbox = parseJsonlWithDiagnostics(w.inbox)
  const parsedEvents = parseJsonlWithDiagnostics(w.events)
  facts.inboxInvalidRows = parsedInbox.invalidRows
  facts.eventsInvalidRows = parsedEvents.invalidRows
  for (const [row, req] of parsedInbox.rows.entries()) {
    if (typeof req.message !== 'string' || req.message.trim().length === 0) continue
    facts.steerRequests.push({
      requestId: typeof req.id === 'string' && req.id.length > 0 ? req.id : null,
      row,
    })
  }
  for (const [row, ev] of parsedEvents.rows.entries()) {
    const kind = ev.kind
    if (kind === 'message') {
      if (ev.direction === 'up') {
        facts.questions += 1
        continue
      }
      facts.steerAcknowledgements.push({
        requestId:
          typeof ev.requestId === 'string' && ev.requestId.length > 0 ? ev.requestId : null,
        delivered: typeof ev.delivered === 'boolean' ? ev.delivered : null,
        row,
      })
    } else if (kind === 'started') {
      facts.started = ms(ev.at)
    } else if (kind === 'finished') {
      facts.finished = true
      facts.finishedAt = ms(ev.at)
      facts.passed = typeof ev.passed === 'boolean' ? ev.passed : null
      facts.score = typeof ev.score === 'number' && Number.isFinite(ev.score) ? ev.score : null
      facts.finishedPatchBytes = typeof ev.patchBytes === 'number' ? ev.patchBytes : null
      facts.evidenceBytes = typeof ev.evidence === 'string' ? ev.evidence.length : 0
    }
  }
  accountSteers(facts)
  return facts
}

/** The earliest and latest stamped event across spawns, closes and metered rows. */
function eventSpan(
  spawns: SpawnRow[],
  closes: CloseRow[],
  meteredRows: JournalReading['meteredRows'],
): { firstEventAt: number | null; lastEventAt: number | null } {
  let firstEventAt: number | null = null
  let lastEventAt: number | null = null
  const widenEventSpan = (at: number | null): void => {
    if (at === null) return
    if (firstEventAt === null || at < firstEventAt) firstEventAt = at
    if (lastEventAt === null || at > lastEventAt) lastEventAt = at
  }
  for (const spawn of spawns) widenEventSpan(spawn.at)
  for (const close of closes) widenEventSpan(close.at)
  for (const metered of meteredRows) widenEventSpan(metered.at)
  return { firstEventAt, lastEventAt }
}

export function parseSupervisorTree(src: SupervisorRunSources): SupervisorTreeFacts {
  const parsedJournal = parseJsonlWithDiagnostics(src.journal)
  const events = parsedJournal.rows
  const state = parseJsonRecord(src.state)

  const {
    spawns,
    closes,
    rootId,
    unreadableRows,
    ignoredByKind,
    dialectsSeen,
    resourceRecords,
    meteredRows,
    spawnTrees,
    placements,
  } = readJournal(events)
  const rootTree = rootId === null ? null : (spawnTrees.get(rootId) ?? rootId)
  const brain = foldSpend(
    meteredRows.filter((row) => row.id === rootId && (row.tree === null || row.tree === rootTree)),
  )

  const workerSpawns = spawns.filter((s) => s.valid && s.id !== rootId)
  const workerIds = new Set(workerSpawns.map((s) => s.id))
  const workerCloses = closes.filter((c) => workerIds.has(c.id))

  const workerLogs = new Map<string, WorkerLogFacts>()
  const workerLogRows: WorkerLogFacts[] = []
  for (const [sourceIndex, w] of (src.workers ?? []).entries()) {
    const facts = readWorkerLog(w, sourceIndex)
    workerLogRows.push(facts)
    workerLogs.set(workerSourceKey(w), facts)
  }

  const startedAt = ms(state?.startedAt) ?? spawns[0]?.at ?? null
  const rootClose = rootId === null ? null : closes.find((close) => close.id === rootId)
  const completedAt = ms(state?.completedAt) ?? rootClose?.at ?? null

  const { firstEventAt, lastEventAt } = eventSpan(spawns, closes, meteredRows)

  const result = parseJsonRecord(src.result)
  if (result && Object.hasOwn(result, 'spentTotal')) {
    resourceRecords.push({
      nodeId: rootId,
      kind: 'result',
      source: 'result.spentTotal.resources',
      resources: readResources(asRecord(result.spentTotal).resources),
    })
  }

  return {
    resourceRecords,
    rootId,
    spawns,
    closes,
    workerSpawns,
    workerCloses,
    brain,
    workerLogs,
    workerLogRows,
    journalRows: events.length + parsedJournal.invalidRows,
    journalInvalidRows: parsedJournal.invalidRows + unreadableRows,
    journalMalformedJsonRows: parsedJournal.invalidRows,
    journalIgnoredRowsByKind: Object.fromEntries(ignoredByKind),
    journalMeteredRows: meteredRows.length,
    meteredRows,
    spawnTrees,
    placements,
    journalDialect: summarizeDialect(dialectsSeen),
    state,
    startedAt,
    completedAt,
    firstEventAt,
    lastEventAt,
  }
}

/** A recorded non-empty string; whitespace is retained as source evidence. */
export function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

export function recordOrNull(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null
}
