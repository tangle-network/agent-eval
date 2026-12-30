/**
 * Supervisor-run analysis — the multi-agent analogue of single-rollout trace
 * analysis. A solo rollout is one invocation with a transcript; a supervisor
 * run is a TREE of invocations (a brain that spawns, steers, and settles
 * workers) plus the event timeline that connects them. `src/trace-analyst`
 * answers "what happened inside one session"; this module answers "what did
 * the tree do" — did the brain steer anyone mid-task, how many spawn waves,
 * how concurrent, how idle, what did each role cost, what came back.
 *
 * The nodes of that tree are NOT a new shape: they are `tangle.rollout.v1`
 * rows (`src/rollout`), keyed by `parent_rollout_id`, with `role` already
 * spanning `supervisor` / `worker`. `supervisorRunRolloutLines` mints them.
 * What rollout rows deliberately do NOT carry is the inter-invocation event
 * timeline (spawn/settle/steer instants), which is what every structural
 * metric here is computed from — so the reader consumes the journal event
 * stream and emits rollout rows, rather than maintaining a parallel node type.
 *
 * ## UNAVAILABLE ≠ ZERO
 *
 * Every metric whose backing artifact can be missing is typed
 * `Measured<T> = T | { unavailable: reason }`. A supervisor that steered
 * nobody reports `steers: 0`; a supervisor whose worker logs were never
 * written reports `steers: unavailable — <reason>`. The two have driven
 * opposite conclusions about the same architecture, so they never collapse.
 */

import type { RolloutLine, RolloutWorkspaceCapture } from '../rollout/schema'
import type { SeriesDistribution } from '../statistics'

// ---------------------------------------------------------------------------
// Unavailable-aware metric type.
// ---------------------------------------------------------------------------

/** A metric that could not be computed, with the reason its artifact was missing. */
export interface Unavailable {
  readonly unavailable: string
}

/** A metric value, or the reason it is unknown. NEVER collapse `unavailable` to 0. */
export type Measured<T> = T | Unavailable

export function unavailable(reason: string): Unavailable {
  return { unavailable: reason }
}

export function isUnavailable(v: unknown): v is Unavailable {
  return typeof v === 'object' && v !== null && typeof (v as Unavailable).unavailable === 'string'
}

/** Render a measured scalar for the markdown/headline: `0` and `unavailable` stay distinct. */
export function showMeasured(v: Measured<number | string | boolean | null>): string {
  if (isUnavailable(v)) return `unavailable — ${v.unavailable}`
  if (v === null) return 'null'
  return String(v)
}

// ---------------------------------------------------------------------------
// Source contract — deliberately source-agnostic.
// ---------------------------------------------------------------------------

/** The two invocation roles a recursive supervision tree can contain. */
export type SupervisorRunNodeRole = 'supervisor' | 'worker'

/** Turn-level transcript coverage for one worker. */
export interface WorkerTurnCoverage {
  readonly dispatched: number
  readonly retained: number
}

/** A native harness session receipt: the retained artifact, or the store's reason there is none. */
export type WorkerNativeSession =
  | {
      readonly status: 'available'
      readonly ref: string
      /** False when Runtime stored a partial copy (the session may continue past it). Absent on
       *  receipts that do not say. */
      readonly coverageComplete?: boolean
      /** Stored files the harness writes its conversation to. Zero means the receipt holds other
       *  native files only (a model cache, a config). Absent when the descriptor does not list
       *  files or the harness has no known session layout. */
      readonly sessionFiles?: number
    }
  | { readonly status: 'unavailable'; readonly reason: string }

/**
 * One worker's logs, as read. `null` means the artifact did not exist; `''`
 * means the artifact was captured and contained no rows.
 */
export interface WorkerLogSource {
  /**
   * Stable journal node id. Readers should set this whenever their source has
   * one; `label` remains the compatibility join for older stores.
   */
  readonly workerId?: string
  /** Human-readable task label. It is not required to be unique. */
  readonly label: string
  /** Worker event stream — started / progress / finished / message events (JSONL). */
  readonly events: string | null
  /** The durable steer queue — one line per steer request (JSONL). */
  readonly inbox: string | null
  /** Worker patch byte length, or null when absent. */
  readonly patchBytes: number | null
  /** Where this worker's transcript lives, for the rollout row. Null = no such artifact. */
  readonly transcriptRef?: string | null
  /**
   * Harness turns this worker dispatched, and how many left a retained output (the turn's own
   * event stream). A settled worker with fewer retained than dispatched lost those turns' record.
   * Null or absent = the store does not record turns.
   */
  readonly turns?: WorkerTurnCoverage | null
  /**
   * The store's receipt for this worker's native harness session: the harness's own session
   * files, which are the only record of what its native subagents did. Null or absent = the
   * store kept no receipt for this worker.
   */
  readonly nativeSession?: WorkerNativeSession | null
  /** Capture receipts in output order. Null means none were retained; absent means this reader has no channel. */
  readonly workspaceCaptures?: readonly RolloutWorkspaceCapture[] | null
  /** Where this worker's delivered patch lives. Null = the store keeps no patch per worker. */
  readonly patchPath?: string | null
  /** This worker's own inference tokens, when the store records them per worker. */
  readonly tokensIn?: number | null
  readonly tokensOut?: number | null
  readonly cacheRead?: number | null
  readonly cacheWrite?: number | null
}

/**
 * Facts a SOURCE structurally cannot express, each with the reason.
 *
 * The difference between "the artifact is missing" and "this store never
 * records that fact" is the difference between a run that spent $0 and a
 * harness that does not price inference — and the second harness is where a
 * store-specific assumption becomes a fabricated zero. A reader declares its
 * limits once; the analyzer reports `unavailable` for everything downstream.
 *
 * `null` on a field means the source DOES carry that fact.
 */
export interface SourceLimits {
  /** Override aggregate coverage limits when individual invocation receipts stand on their own. */
  readonly perInvocation?: Pick<SourceLimits, 'managerTokens' | 'spendUsd'>
  /** Reason manager input/output token totals are unavailable (null = recorded). */
  readonly managerTokens: string | null
  /** Reason worker input/output token totals are unavailable (null = recorded). */
  readonly workerTokens: string | null
  /** Reason inference spend has no price in this store (null = the store prices it). */
  readonly spendUsd: string | null
  /** Reason workers carry no pass/fail verdict (null = verdicts are recorded). */
  readonly workerVerdicts: string | null
  /** Reason no delivered artifact (patch/diff) is retained per worker (null = retained). */
  readonly deliverables: string | null
}

/** A source that carries every fact the analyzer can use. */
export const NO_SOURCE_LIMITS: SourceLimits = {
  managerTokens: null,
  workerTokens: null,
  spendUsd: null,
  workerVerdicts: null,
  deliverables: null,
}

/**
 * Everything the pure analyzer reads — already-read bytes, never paths. Each
 * field is `null` when its artifact was absent, which is what turns the
 * dependent metrics into `unavailable` rather than 0.
 *
 * This is the whole input contract. Any store that can produce these strings
 * (a Runtime run, an object-store archive, a database, or a test fixture) is a
 * valid source; the Runtime reader is one implementation.
 */
export interface SupervisorRunSources {
  /** Stable identity of the run being analyzed (a directory, a run id, a URL). */
  readonly runRef: string
  readonly instanceId: string | null
  /** Which arm/variant of a comparison this run is, when the run belongs to one. */
  readonly arm: string | null
  /** Identity of the supervision-tree store this was read from; null = none found. */
  readonly supRunDir: string | null
  /**
   * Supervision journal — spawned / settled / cancelled / metered events (JSONL).
   * Recursive readers put `role: 'supervisor' | 'worker'` on spawned rows;
   * settled `verdict` may be a string or `{ valid, score, ... }`.
   */
  readonly journal: string | null
  /**
   * Source-specific reason `journal` is null. The analyzer uses it verbatim as
   * the `unavailable` reason on every journal-dependent metric, so another
   * layout names its own journal file instead of inheriting a path assumption.
   */
  readonly journalMissingReason?: string
  /** Per-brain-call tap (JSONL): finish_reason, completion tokens, requested max tokens. */
  readonly brainLog: string | null
  /** Source-specific reason `brainLog` is absent. */
  readonly brainLogMissingReason?: string
  /** Supervisor state document (JSON). */
  readonly state: string | null
  /** Supervisor progress stream (JSONL). */
  readonly progress: string | null
  /** Per-worker logs; `null` = the worker log store itself was missing. */
  readonly workers: readonly WorkerLogSource[] | null
  /** Why `workers` is null (only set when it is). */
  readonly workersMissingReason: string | null
  /**
   * Runtime `result.json`, the `SupervisedResult` returned by `supervise()`.
   */
  readonly result: string | null
  /**
   * Runtime's terminal failure record (`failure.json`), written when
   * `supervise()` threw before a result landed. `null` = the store was read and
   * holds no such record; `undefined` = the store has no failure document.
   */
  readonly failure?: string | null
  /**
   * The output of the node that stopped the graph, read for a `stopped`
   * no-winner `result.json`: the last node in `result.tree.nodes` and its
   * output blob. Absent when the source has no such record.
   */
  readonly graphStop?: GraphStopSource
  /**
   * Judge verdict document (JSON), or the matching ledger row re-encoded as
   * one. Runners that write the verdict straight to a ledger leave no judge
   * document, so the ledger row is the same fact from the same run — not a
   * substitute measurement.
   */
  readonly judge: string | null
  /** Where `judge` came from, for the report's provenance line. */
  readonly judgeSource: string | null
  /** Delivered unified-diff patch text. */
  readonly patch: string | null
  /** Outer-driver log (used for the driver's steer verbs + deadline evidence). */
  readonly driverLog: string | null
  /**
   * Runtime `coordination-log.jsonl` (JSONL of `{ runId, seq, at, event }`):
   * questions, steers, answers and peer mail between nodes. Absent for stores
   * that keep no coordination log; null when the Runtime run dir has none.
   */
  readonly coordinationLog?: string | null
  /**
   * Worker tokens recovered from a harness session store; null = store unavailable.
   * `store` names the store in the report's provenance line (e.g. `opencode`).
   */
  readonly harnessWorkerTokens: {
    store: string
    sessions: number
    input: number
    output: number
    /** Cached prompt tokens, when the store counts them separately. */
    cacheRead?: number
    cacheWrite?: number
  } | null
  readonly harnessMissingReason: string | null
  /** What this store structurally cannot record. See `SourceLimits`. */
  readonly limits: SourceLimits
  /**
   * Where the ROOT invocation's transcript lives. Any store that does not
   * retain one must set this to `null`, or omit the path entirely.
   */
  readonly rootTranscriptRef?: string | null
  /** Root capture receipts in output order; null means no retained receipt. */
  readonly rootWorkspaceCaptures?: readonly RolloutWorkspaceCapture[] | null
  /**
   * The `traces` CLI command that covers this run's harness-session layer.
   * Null falls back to the analyzer's default (an opencode worker fleet).
   */
  readonly traceCommand: string | null
}

/**
 * A source of supervisor-run bytes. Implementations own their storage layout;
 * the analyzer only ever sees `SupervisorRunSources`.
 */
export interface SupervisorRunReader {
  /** Stable identity of what this reader points at (for logs and report labels). */
  readonly runRef: string
  read(): Promise<SupervisorRunSources>
}

// ---------------------------------------------------------------------------
// Report shape.
// ---------------------------------------------------------------------------

export const SUPERVISOR_RUN_SCHEMA = 'tangle.supervisor-run@1'
export const SUPERVISOR_RUN_ROLLUP_SCHEMA = 'tangle.supervisor-run-rollup@1'

export interface SteerBreakdown {
  /** Stable journal node id when the reader retained one. */
  readonly workerId: string | null
  readonly worker: string
  /** Steer requests durably queued to this worker's inbox. */
  readonly queued: number
  /** Steers the worker's executor actually accepted (control event `delivered:true`). */
  readonly delivered: number
}

export interface OrchestrationMetrics {
  readonly workersSpawned: Measured<number>
  readonly workersSettled: Measured<number>
  readonly workersCancelled: Measured<number>
  /** THE HEADLINE: mid-task steers the brain sent to live workers. 0 ≠ unavailable. */
  readonly steers: Measured<number>
  readonly steersDelivered: Measured<number>
  readonly steersByWorker: Measured<readonly SteerBreakdown[]>
  /** Outer-driver `supervisor_steer` tool calls seen in the driver log (a second steer path). */
  readonly driverSteerCalls: Measured<number>
  /**
   * Spawn waves. A wave is a maximal run of worker spawns with no settle/cancel between
   * them: wave N+1 begins at the first spawn issued after at least one worker from an
   * earlier wave has settled. Structural, not a time threshold — no tunable constant.
   */
  readonly waves: Measured<number>
  readonly waveSizes: Measured<readonly number[]>
  readonly maxConcurrency: Measured<number>
  /** Direct-child spawns issued after that parent's first direct-child settlement. */
  readonly respawns: Measured<number>
  /** Labels spawned more than once by the same parent. */
  readonly repeatedLabels: Measured<readonly string[]>
  /** Longest parent chain below the root, in worker hops. */
  readonly delegationDepth: Measured<number>
  readonly timeToFirstSpawnMs: Measured<number>
  readonly supervisorWallMs: Measured<number>
  /**
   * Which measurement `supervisorWallMs` holds — never a silent substitution.
   * `stamps`: explicit start and completion stamps. `journal-span`: the start
   * stamp (or first stamped event) to the last stamped journal event — a
   * lower bound, derived when the store wrote no completion stamp. `idleMs`,
   * `idlePct`, and `workerUtilization` cover the same span. Unavailable
   * exactly when `supervisorWallMs` is, with the same reason.
   */
  readonly supervisorWallSource: Measured<'stamps' | 'journal-span'>
  /** Wall time inside the supervisor run with ZERO live workers. */
  readonly idleMs: Measured<number>
  readonly idlePct: Measured<number>
  /** sum(worker wall) / supervisor wall. >1 means real parallelism. */
  readonly workerUtilization: Measured<number>
}

export interface DecisionMetrics {
  readonly settledByStatus: Measured<Record<string, number>>
  readonly settledVerdicts: Measured<Record<string, number>>
  /**
   * Workers whose recorded verdict was green. A store that retains a delivered patch also
   * requires patch bytes; a store that retains none accepts the verdict alone, because the
   * verdict IS the acceptance decision that store recorded. `emptyPass` — the split that
   * needs patch bytes — is what reads unavailable there.
   */
  readonly accepted: Measured<number>
  /** Worker settled with a failing verify. */
  readonly rejected: Measured<number>
  /** Worker verified green but delivered no patch bytes — output with nothing to accept. */
  readonly emptyPass: Measured<number>
  /** Direct-child settlements a parent observed before issuing its next direct-child spawn. */
  readonly observeThenRespawn: Measured<number>
  /** Parent-local respawns with no direct-child settlement in front of them. */
  readonly respawnWithoutEvidence: Measured<number>
  /** Steer + question traffic on the live down/up legs — the only "review while running" signal. */
  readonly reviewActions: Measured<number>
  readonly workerEvidenceBytes: Measured<number>
}

export interface RoleSpend {
  readonly tokensIn: Measured<number>
  readonly tokensOut: Measured<number>
  /**
   * Cached prompt tokens read/written. On a harness that caches aggressively
   * these dwarf `tokensIn`, so a report that omits them understates the context
   * each invocation actually consumed. `unavailable` = the store has no such counter.
   */
  readonly cacheRead: Measured<number>
  readonly cacheWrite: Measured<number>
  readonly usd: Measured<number>
  readonly source: string
}

/** Where Runtime ran a worker, from the last known receipts its journal holds for that worker. */
export interface WorkerPlacement {
  /** The backend the profile was materialized onto, such as `bridge` or `tangle-sandbox`. */
  readonly backend: string | null
  /** The model the materialization receipt names. */
  readonly model: string | null
  /** The backend's own identity for the execution: a session, environment, request or process. */
  readonly execution: { readonly kind: string; readonly id: string } | null
  /** The last attempt bound to a transport, and how the backend described it. */
  readonly attemptId: string | null
  readonly binding: Readonly<Record<string, string | number | boolean | null>> | null
}

export interface PerWorkerRow {
  /** Stable journal node id when the reader retained one. */
  readonly workerId: string | null
  readonly worker: string
  /** Explicit journal role after the worker source was joined to its spawn. */
  readonly role: SupervisorRunNodeRole | null
  /** Exact execution runtime tag from the spawn event. */
  readonly runtime: string | null
  /** Exact canonical AgentProfile digest from the spawn event. */
  readonly profileDigest: string | null
  /** Null when no receipt named where this worker ran. */
  readonly placement: WorkerPlacement | null
  /** Terminal lifecycle status exactly as recorded. */
  readonly status: string | null
  /** Terminal failure detail exactly as recorded. */
  readonly failure: string | null
  /** Runtime infrastructure classification, when recorded. */
  readonly infra: boolean | null
  readonly wallMs: number | null
  /**
   * This worker's own use, without the workers it hired: Runtime's settled `ownSpent`, else its
   * journal receipts. `null` = this store does not attribute tokens per worker, never zero.
   */
  readonly tokensIn: number | null
  readonly tokensOut: number | null
  readonly usd: number | null
  readonly patchBytes: number | null
  readonly passed: boolean | null
  /** Numeric verdict score exactly as recorded; null means no score was recorded. */
  readonly score: number | null
  /** Exact Runtime capture receipts in journal order; null means capture evidence is unknown. */
  readonly workspaceCaptures: readonly RolloutWorkspaceCapture[] | null
}

/**
 * `SeriesDistribution` (from `../statistics`) over per-worker wall
 * milliseconds. The fold itself is `summarizeNumberSeries`, exported for any
 * series — fleet wall medians, tokens-per-claim spreads — not only wall.
 */
export type WallDistribution = SeriesDistribution

/** One spend measurement and the number of source records behind it. */
export interface SpendMeasurement {
  readonly usd: Measured<number>
  /** Source records folded into `usd`; 0 when the measurement is unavailable. */
  readonly records: number
  /**
   * Records the store wrote with `usdKnown: false` — work that HAPPENED at a price the
   * provider never reported. Those records are NOT folded into `usd`, so a run with any
   * of them has a `usd` that is a floor on real spend, never the measured total. Dropping
   * the whole channel instead would discard the records that DID carry a price.
   */
  readonly unknownRecords: number
  /** True exactly when `unknownRecords > 0`: `usd` covers some of the run, not all of it. */
  readonly partial: boolean
  /** Node ids behind `unknownRecords`, in journal order. Empty when none. */
  readonly unknownNodes: readonly string[]
}

/**
 * The run's total inference spend, measured two ways.
 *
 * `closeRecord` is the spend the store recorded as settled when the run
 * closed (`result.json` `spentTotal.usd`) — the billing-shaped answer, reported whenever that
 * record says it is complete, whatever the journal is missing. `journalDerived` is the
 * spend execution observably consumed (journal `metered` + `settled` rows) —
 * the execution-accounting answer. Neither is canonical for the other's
 * question. The two cover different records at different moments, so
 * divergence between them is itself a signal (a dropped settlement, a
 * double meter, spend after the close) — read it, never average it away.
 */
export interface SpendMeasurements {
  readonly journalDerived: SpendMeasurement
  readonly closeRecord: SpendMeasurement
}

/** One source receipt; unknown amounts remain lower bounds when known is false. */
export interface NamedResourceReceipt {
  readonly name: Measured<string>
  readonly unit: Measured<string>
  readonly amount: Measured<number>
  readonly known: Measured<boolean>
}

/** Recorded spend evidence. Inclusive parent and child records must not be summed together. */
export interface ResourceSpendRecord {
  readonly nodeId: string | null
  readonly source: string
  readonly kind: 'metered' | 'settled' | 'cancelled' | 'result'
  readonly resources: Measured<readonly NamedResourceReceipt[]>
}

export interface EconomicsMetrics {
  /** Per-journal-record resource receipts, without cross-node aggregation. */
  readonly resourceRecords?: Measured<readonly ResourceSpendRecord[]>
  /** Driver/brain inference: Runtime's settled `spentSplit.root`, else journal `metered` events. */
  readonly brain: RoleSpend
  /**
   * Brain completions that came back `finish_reason: "length"` — output TRUNCATED. Any value
   * above 0 means the supervisor planned into a wall and then acted on the half-written plan,
   * which is a defect and not a cost figure. The journal's `metered` rows carry token counts
   * but no finish reason, so this reads the per-call brain tap; a run whose supervisor
   * predates that tap reports `unavailable`, never 0.
   */
  readonly brainTruncations: Measured<number>
  /**
   * Worker inference: Runtime's settled `spentSplit.children`, else journal `settled` spend plus
   * the harness session join.
   */
  readonly workers: RoleSpend
  /** Both total-spend measurements, each with its own record count. */
  readonly spend: SpendMeasurements
  /**
   * What the whole run cost: Runtime's settled total when the run wrote its own account
   * (`result.json` with `spentSplit`), else the journal-derived sum. Stated only when complete;
   * otherwise it names the nodes left unpriced, and `spend.journalDerived` holds the floor.
   */
  readonly totalUsd: Measured<number>
  /** The record `totalUsd` was read from, or why there is none. */
  readonly totalUsdSource: string
  readonly costPerAcceptedPatchUsd: Measured<number>
  readonly workerWallMsDistribution: Measured<WallDistribution>
  readonly perWorker: Measured<readonly PerWorkerRow[]>
}

export interface PatchStats {
  readonly files: number
  readonly linesAdded: number
  readonly linesRemoved: number
  readonly testFilesTouched: readonly string[]
}

/** Which record a run's terminal status was read from, so no source is a silent substitution. */
export type SupervisorStatusSource =
  /** Runtime's `result.json` `kind`: the `SupervisedResult` discriminant, read verbatim. */
  | 'runtime-result'
  /** Runtime's `failure.json`: `supervise()` threw before a result landed. */
  | 'runtime-failure'

/** The last settled node of a `stopped` graph and the output that stopped it. */
export interface GraphStopSource {
  /** The node's `label`; null when the node or its label is absent. */
  readonly label: string | null
  /** The parsed output blob; undefined when it could not be read. */
  readonly output?: unknown
  /** Why `output` is absent; null when it was read. */
  readonly absent: string | null
}

/** The error a run directory recorded. */
export interface TerminalFailure {
  /**
   * Which record carried the error: Runtime's `failure.json`, the driver
   * rejection inside a `driver-failed` no-winner `result.json`, or the output
   * of the node whose result stopped the graph (`graph-stop`, a `stopped`
   * no-winner with no error).
   */
  readonly source: 'runtime-failure' | 'runtime-result' | 'graph-stop'
  /**
   * `error.name` exactly as recorded; for `graph-stop`, the stopping node's
   * label. Null when the record has none.
   */
  readonly name: string | null
  /**
   * `error.message` exactly as recorded; for `graph-stop`, the `reason` of the
   * stopping node's output. Null when the record has none.
   */
  readonly message: string | null
  /** ISO timestamp the record carries; null when it carries none. */
  readonly at: string | null
  /**
   * True when the directory also holds a settled `result.json`. Runtime writes
   * `failure.json` only when `supervise()` threw, never after a settle, and
   * refuses to re-enter a settled directory, so a failure beside a result is
   * the throw of an earlier attempt that a later attempt outlived. The status
   * is the settled result's; this record explains the retry, not the outcome.
   */
  readonly earlierAttempt: boolean
}

export interface OutcomeMetrics {
  /**
   * The run's terminal status, exactly as its Runtime record spells it:
   * `winner` / `no-winner`, or `failed` for a Runtime failure record.
   * `supStatusSource` names the record it came from.
   */
  readonly supStatus: Measured<string>
  readonly supStatusSource: Measured<SupervisorStatusSource>
  /**
   * Runtime's `reason` on a `no-winner` result (`all-children-down`,
   * `budget-exhausted`, `aborted`, `driver-failed`). `null` = the terminal
   * record carries no reason (a winner or a failure record).
   */
  readonly supReason: Measured<string | null>
  /**
   * The recorded error: Runtime's `failure.json`, or the driver rejection a
   * `driver-failed` no-winner carries. `null` = the run recorded a result and
   * no error. A `failure.json` beside a settled result is reported with
   * `earlierAttempt: true`. Unavailable when the store has no terminal record.
   */
  readonly failure: Measured<TerminalFailure | null>
  readonly supVerdict: Measured<string>
  readonly delivered: Measured<boolean>
  readonly judgeResolved: Measured<boolean | null>
  readonly judgeScore: Measured<number | null>
  readonly judgePassed: Measured<number | null>
  readonly judgeTotal: Measured<number | null>
  readonly verifyPass: Measured<boolean>
  readonly verifyRc: Measured<number>
  readonly patch: Measured<PatchStats>
  /** Which document the judge fields came from (a judge file, a ledger row, or nothing). */
  readonly judgeSource: string | null
}

export interface SupervisorRunReport {
  readonly schema: typeof SUPERVISOR_RUN_SCHEMA
  /** The `runRef` of the sources this report was computed from. */
  readonly runRef: string
  readonly instanceId: string | null
  readonly arm: string | null
  readonly supervisorId: Measured<string>
  readonly supervisorProfileDigest: Measured<string>
  readonly generatedAt: string
  readonly orchestration: OrchestrationMetrics
  readonly decision: DecisionMetrics
  readonly economics: EconomicsMetrics
  readonly outcome: OutcomeMetrics
  /** Exact root capture receipts; null means capture evidence is unknown. */
  readonly rootWorkspaceCaptures: readonly RolloutWorkspaceCapture[] | null
  /** Artifacts that were missing, in read order — the provenance of every `unavailable`. */
  readonly gaps: readonly string[]
  /** The `traces` CLI command that covers the harness-session layer for this run. */
  readonly traceCommand: string
}

export interface RollupCellRow {
  /** Per-source receipts remain attached to their comparison cell. */
  readonly resourceRecords?: Measured<readonly ResourceSpendRecord[]>
  readonly instanceId: string | null
  readonly arm: string | null
  readonly steers: Measured<number>
  readonly waves: Measured<number>
  readonly utilization: Measured<number>
  readonly idlePct: Measured<number>
  readonly resolved: Measured<boolean | null>
  readonly usd: Measured<number>
}

export interface SupervisorRunRollup {
  readonly schema: typeof SUPERVISOR_RUN_ROLLUP_SCHEMA
  readonly cells: number
  readonly steersTotal: Measured<number>
  readonly cellsWithSteers: Measured<number>
  readonly cellsWithUnavailableSteers: number
  readonly wavesMean: Measured<number>
  readonly maxConcurrencyMax: Measured<number>
  readonly utilizationMean: Measured<number>
  readonly idlePctMean: Measured<number>
  readonly workersSpawnedTotal: Measured<number>
  readonly acceptedTotal: Measured<number>
  /**
   * Sum of the per-run collapsed `totalUsd`. Prefer `spendUsd`: this total
   * mixes close-record and journal-derived cells without saying which.
   */
  readonly usdTotal: Measured<number>
  /**
   * Fleet spend measured two ways. `runs` is each measurement's own
   * denominator — the cells where that measurement was available. The two
   * sums cover different run sets, so comparing the values without their
   * denominators manufactures a phantom divergence.
   */
  readonly spendUsd: {
    readonly journalDerived: { readonly value: Measured<number>; readonly runs: number }
    readonly closeRecord: { readonly value: Measured<number>; readonly runs: number }
  }
  readonly resolvedCount: Measured<number>
  readonly perCell: readonly RollupCellRow[]
}

/**
 * A supervision tree expressed in the canonical rollout row type: one
 * `RolloutLine` per invocation, joined by `parent_rollout_id`. The root row
 * carries `role: 'supervisor'`; nested supervisors retain that role and leaf
 * invocations carry `role: 'worker'`.
 */
export interface SupervisorRunTree {
  readonly rootId: string | null
  readonly nodes: readonly RolloutLine[]
  /** Typed reasons a rollout field could not be recovered, in read order. */
  readonly gaps: readonly SupervisorRunTreeGap[]
}

/** Stable machine-readable reasons emitted while minting a supervisor tree. */
export type SupervisorRunTreeGapCode =
  | 'journal-unavailable'
  | 'source-row-malformed'
  | 'root-spawn-unavailable'
  | 'root-reward-unavailable'
  | 'child-reward-unavailable'
  | 'node-role-unavailable'
  | 'workspace-capture-unavailable'
  | 'workspace-capture-incomplete'
  | 'node-schema-invalid'
  | 'transcript-capture-incomplete'

export interface SupervisorRunTreeGap {
  readonly code: SupervisorRunTreeGapCode
  readonly message: string
  readonly nodeId?: string
  readonly count?: number
}
