/** Search execution ports, persisted proposal shape, and versioned kernel rules. */
import { hashCanonical } from '../ledger-core/canonical'
import type { SearchAllocator, SearchCellPlan } from './allocation'
import type { SearchClaimPlan, SearchClaimVerification } from './search-claim'
import type {
  RegisterSearchNodeInput,
  SearchRecorder,
  SettleSearchCellInput,
} from './search-ledger-recording'
import type {
  SearchArtifactRef,
  SearchAttemptAccounting,
  SearchCellStage,
  SearchClaim,
  SearchCloseReason,
  SearchEdgeOperator,
  SearchLedgerHash,
  SearchOpenedEvent,
  SearchOperationRecordedEvent,
  SearchProposer,
  SearchProposerKind,
  SearchSourceRef,
  SearchSplit,
  SearchTask,
  SearchUnknown,
} from './search-ledger-types'
import type { SearchPolicy } from './search-policy'
import type { SearchNode, SearchStateView } from './search-state'
import type { SearchProposerView } from './search-summary'

/**
 * Every rule the kernel's decisions depend on. Its digest is the kernel's
 * revision in a ledger's `process.executionRef`; change a value here whenever
 * a rule changes, so the revision moves with it.
 */
const KERNEL_DEFINITION = {
  name: 'tangle.search-kernel.2026-09',
  dispatch:
    'claim, then rung and root, then screen, then train; first allocated first within a stage',
  expansion:
    'when no cell waits, fewer than twice the lanes capacity run, the cap admits one proposal and its expected screens, and overspend has not taken the search past its cap',
  parents: 'a policy names at least one parent, and every parent finished its screen',
  attribution: 'a child may name its own proposal method; it keeps the kernel operation identity',
  compoundProposal:
    'an optional proposal reservation floor survives estimated holds; partial output retains and resumes its recorded children, and a failed proposal pauses the search',
  reservation: {
    hard: 'the lane per-cell maximum',
    estimate: '1.5 times the p99 of the lane settled cells once 20 settled, else the lane prior',
  },
  retries:
    'a retryable error consumes an attempt; a dated lane quota parks the same run until reset',
  rungs:
    'when a node finishes its cells, the allocator names the nodes it advances, deepest rung first; each is recorded advanced and its rung allocated when the cap admits the rung',
  resume:
    'an unrecorded operation is recorded failed at an unknown cost with floor 0; a recorded proposal is finished from its stored output; an unsettled cell is offered to adopt before it runs',
  writers: 'one kernel per ledger file on a host, by a pid lock beside the ledger',
  intake:
    'a proposer that declares an intake is asked once, after the root and before the first cell is allocated, for the artifacts the caller already holds, under a reservation of its declared intake price that the cap must admit; its output is stored on an intake-<n> operation with the count returned and the digests dropped as the root or as repeats; each remaining child is registered as a seed with no parent, in an order drawn from the search seed over the children sorted by artifact digest; an intake that returns more distinct children than it declared is recorded failed and refused, as is a codec whose digest disagrees with the node it stores; a recorded intake is finished from its stored output; a search that allocated a cell takes no new intake, and a resumed proposer whose intake identity changed is refused; a declared intake larger than the node budget is refused, and the claim prices the first screening round as the larger of one proposal and the declared intake, plus the intake price',
  divergence:
    'a node whose train mean over shared units rises above its parent while its descriptive or bootstrap selection interval against the parent lies wholly on the worse side is decided invalid when its cells finish',
  claim:
    'with a test split: after expansion stops, the claim plan is stored on the claim operation, the finalists are decided, beforeClaim records or refuses exposure on the sealed roster before test allocation or resumed dispatch, the root and finalist test cells run together, and the claim decides; the kernel refuses to start a claim without a selection split, a minimumEffect (of the claim, or of the cost outcome), a pinned judge, or (under a cap) a claim reserve for the root and as many finalists as the claim form allows (3 unless the header names a limit) plus a cap for one screening round; under a repeated outcome it also refuses an allocation that gives a test unit fewer runs than the claim reads',
  close:
    'the allocator prunes the nodes left waiting on a rung, except the policy leader; then, with a test split, the claim decides; without one, the policy leader is selected when it has a scored cell; every other undecided node is rejected',
  complete:
    'a node leads only when it has a scored cell on the ranked split and no cell there ended unscored: a final unscored outcome, or an error with no attempt left',
} as const

/** The kernel every `runSearch` ledger names as its search implementation. */
export const SEARCH_KERNEL_SOURCE: SearchSourceRef = {
  uri: 'npm:@tangle-network/agent-eval#runSearch',
  revision: hashCanonical(KERNEL_DEFINITION),
}

export { USD_TOLERANCE } from './search-ledger-constraints'
/** The operation that holds the claim's plan. */
export const CLAIM_OPERATION = 'claim'
/** Settled cells a lane needs before its own cost distribution sets its estimate. */
export const ESTIMATE_FROM_CELLS = 20
export const ESTIMATE_MARGIN = 1.5
export const DEFAULT_MAX_ATTEMPTS = 3
/** Dispatch order: claim cells first, then rungs and the root, then screens, then train. */
export const STAGE_PRIORITY: Record<SearchCellStage, number> = {
  claim: 0,
  rung: 1,
  root: 1,
  screen: 2,
  train: 3,
  external: 3,
}

/** An execution lane: a pool of slots whose cells share a cost rule. */
export interface SearchLane {
  name: string
  /** Read the seat owner's persisted quota reset as epoch milliseconds, including on resume. */
  pausedUntil?(): number | undefined
  /** Cells the lane runs at once. */
  capacity: number
  /** `hard`: the lane enforces `cellUsd` as each cell's maximum. `estimate`:
   * it cannot, and the kernel holds an estimate, recording any overshoot. */
  costCap: 'hard' | 'estimate'
  /** The enforced per-cell maximum of a hard lane; the prior estimate of an
   * estimate lane until it has settled enough cells to estimate its own. */
  cellUsd: number
}

/** The provider paused the lane until its stated reset. Work may already have been metered. */
export class SearchLanePausedError extends Error {
  constructor(readonly resumeAt: number) {
    if (!Number.isFinite(new Date(resumeAt).getTime())) {
      throw new TypeError('a search lane pause needs a finite reset instant')
    }
    super(`search lane paused until ${new Date(resumeAt).toISOString()}`)
    this.name = 'SearchLanePausedError'
  }
}

/** One attempt at one cell, as the kernel hands it to an executor. */
export interface SearchCellWork<TArtifact> {
  searchId: string
  cellId: string
  nodeId: string
  taskId: string
  unitId: string
  split: SearchSplit
  rep: number
  stage: SearchCellStage
  lane: string
  attempt: number
  /** `cellId:attempt`: the id an executor keys the attempt's run by. */
  runId: string
  artifact: TArtifact
  signal: AbortSignal
}

/** What an attempt produced: everything `cell-settled` records except the
 * coordinates the kernel owns. An environment fault is an `errored` outcome,
 * not a rejection; a rejection stops the search. */
export type SearchCellResult = Omit<SettleSearchCellInput, 'cellId' | 'attempt'>

/** The executor port: lanes, placement, running a cell, and adopting an
 * attempt an earlier kernel process started. */
export interface SearchExecutor<TArtifact> {
  lanes(): readonly SearchLane[]
  /** The lane a planned cell runs on. */
  place(cell: SearchCellPlan & { nodeId: string }): string
  run(work: SearchCellWork<TArtifact>): Promise<SearchCellResult>
  /** The result of `work.runId` if the executor already has it, else null.
   * Called before the first dispatch of a cell the ledger shows unsettled when
   * the kernel starts, so a restart does not run an attempt twice. */
  adopt(work: SearchCellWork<TArtifact>): Promise<SearchCellResult | null>
  /** Read durable execution evidence for this exact run without starting it. At a
   * development deadline, only positive proof of no work permits cancellation
   * after adoption found no finished receipt. Missing support means unknown. */
  workState?(
    work: SearchCellWork<TArtifact>,
  ): 'not-started' | 'started' | 'unknown' | Promise<'not-started' | 'started' | 'unknown'>
  /** Only after a development deadline: finalize existing work for this exact
   * run without dispatching new work. Return its durable terminal receipt
   * (including incurred spend), or null when terminal accounting is unavailable. */
  settleExpired?(work: SearchCellWork<TArtifact>): Promise<SearchCellResult | null>
}

/** How a search stores, compares and restores its artifacts. */
export interface SearchArtifactCodec<TArtifact> {
  /** The artifact as a content-addressed node; stores its bytes. */
  node(recorder: SearchRecorder, artifact: TArtifact): RegisterSearchNodeInput
  /** The digest `node` registers the artifact under, computed without storing
   * anything, so a caller can name an artifact before a search opens. When a
   * codec has it, the kernel refuses an intake child whose stored node carries
   * another digest. Optional. */
  digest?(artifact: TArtifact): SearchLedgerHash
  /** The parent-to-child diff, stored as a blob, or why there is none. */
  diff(
    recorder: SearchRecorder,
    parent: TArtifact,
    child: TArtifact,
  ): SearchArtifactRef | SearchUnknown
  /** The artifact a node holds, read back from its stored bytes. */
  load(recorder: SearchRecorder, node: SearchNode): TArtifact
}

export interface SearchProposalRequest<TArtifact> {
  expansion: number
  operationId: string
  /** Completed proposals before this expansion. Interrupted operations do not advance it. */
  completedExpansions?: number
  /** The methods' evidence on train. The kernel supplies it on demand. */
  methodYield?: () => Promise<ReturnType<SearchProposerView['methodYield']>>
  /** Method-local stops from recorded proposals in this search. */
  methodStops?: readonly SearchProposalDispatch[]
  operator: Exclude<SearchEdgeOperator, 'seed' | 'derive'>
  /** The parents the policy chose, primary first. */
  parents: ReadonlyArray<{ nodeId: string; artifact: TArtifact }>
  /** The node the search keeps now. */
  leader: string
  signal: AbortSignal
}

/** What the kernel hands a proposer when it takes the artifacts the caller already holds. */
export interface SearchIntakeRequest<TArtifact> {
  /** `intake-<n>`: the operation the intake is recorded on. */
  operationId: string
  /** The seeded root: the control every child is compared with. */
  root: { nodeId: string; artifact: TArtifact }
  /** The search seed. The kernel orders the returned children from it. */
  seed: number
  signal: AbortSignal
}

/** One child a proposal returned. */
export interface SearchProposedChild<TArtifact> {
  artifact: TArtifact
  label: string
  /** The proposer's reason; redacted with the share profile before it is stored. */
  rationale: string
  /** The method that produced this child. Defaults to the proposal port's identity. */
  method?: Omit<SearchProposer, 'operationId'>
  /** The corresponding method settlement in a compound proposal. */
  methodOperationId?: string
  /** Typed JSON the proposer attaches to the child, stored with the proposal
   * and never interpreted by the kernel. */
  attribution?: Readonly<Record<string, unknown>>
}

/** Identifies the portfolio configuration and the method selected by it. */
export interface SearchProposalDispatch {
  portfolio: SearchSourceRef
  method: Omit<SearchProposer, 'operationId'>
  /** The selected method has stopped. Omit a top-level stop to keep the portfolio running. */
  methodStop?: string
  /** Work settled within a compound expansion. The kernel books the parent total once. */
  settlement?: Pick<
    SearchOperationRecordedEvent,
    'operationId' | 'execution' | 'outcome' | 'accounting'
  >
}

export interface SearchProposalResult<TArtifact> {
  children: ReadonlyArray<SearchProposedChild<TArtifact>>
  /** Set when the proposer judges the search converged; expansion stops. */
  stop?: string
  /** What generated the children; default the port's `execution`. */
  execution?: SearchOperationRecordedEvent['execution']
  /** Completed by default. Partial results retain their children; failure pauses the search. */
  outcome?: SearchOperationRecordedEvent['outcome']
  /** Method selections, outer portfolio first when portfolios are nested. */
  dispatch?: readonly SearchProposalDispatch[]
  accounting: SearchAttemptAccounting
}

/** The proposer port: derives children from the parents the policy chose. */
export interface SearchProposerPort<TArtifact> {
  readonly name: string
  readonly kind: SearchProposerKind
  readonly source: SearchSourceRef
  readonly execution: SearchOperationRecordedEvent['execution']
  /** Prior hold for one proposal until 20 proposals have settled. Default 0. */
  readonly reservationUsd?: number
  /** Minimum hold when a batch declares a quote larger than historical spend. */
  readonly reservationFloorUsd?: number
  /** Children one proposal usually returns, to price an expansion's screens
   * before it runs. Default 1. */
  readonly childrenPerProposal?: number
  /** The most distinct children `intake` returns, so the kernel can refuse a
   * node budget or a claim budget that cannot hold them before anything is
   * recorded. An intake that returns more is refused. Default 0. */
  readonly intakeChildren?: number
  /** Dollars the intake is held at under the cap while it runs; the kernel
   * refuses an intake the cap cannot admit. Default 0: an intake that costs
   * nothing, such as a pool the caller already wrote. */
  readonly intakeReservationUsd?: number
  /**
   * The artifacts the caller already holds: candidates written before the
   * search, each run as a node with no parent. Called once, after the root is
   * registered and before any cell is allocated; never again on the same
   * ledger once its result is recorded. A `stop` in the result is ignored: an
   * intake does not end expansion.
   */
  intake?(request: SearchIntakeRequest<TArtifact>): Promise<SearchProposalResult<TArtifact>>
  propose(request: SearchProposalRequest<TArtifact>): Promise<SearchProposalResult<TArtifact>>
}

export interface RunSearchOptions<TArtifact> {
  /** An opened recorder; its header names this policy and allocator. */
  recorder: SearchRecorder
  /** The starting artifact: the seeded root. */
  root: TArtifact
  codec: SearchArtifactCodec<TArtifact>
  policy: SearchPolicy
  allocation: SearchAllocator
  proposer: SearchProposerPort<TArtifact>
  executor: SearchExecutor<TArtifact>
  /** Refuse a child before it runs: the reason, or null to admit it. A
   * refused child is recorded, decided `invalid`, and never becomes a parent. */
  admit?: (artifact: TArtifact) => string | null
  /** Stop expanding after this many proposals. */
  maxExpansions?: number
  /** Attempts per cell for retryable environment errors. Default 3. */
  maxAttempts?: number
  /** Aborting pauses the search: in-flight cells are aborted, what settled is
   * recorded, the ledger stays open, and the call rejects. Run the kernel on
   * the same ledger again to continue. */
  signal?: AbortSignal
  /** Record or refuse final-evidence exposure after the claim is sealed, before
   * any test allocation or resumed dispatch. Receives detached values. Must be
   * idempotent for the same durable claim when an interrupted search resumes. */
  beforeClaim?: (input: {
    searchId: string
    claim: SearchOpenedEvent['objective']['claim']
    plan: Readonly<SearchClaimPlan>
    /** Baseline first, followed by the sealed finalist roster. */
    candidateDigests: readonly SearchLedgerHash[]
    tasks: readonly SearchTask[]
  }) => Promise<void>
  /** Milliseconds since the epoch, for the deadline. Default `Date.now`. */
  now?: () => number
}

export interface SearchRunResult {
  /** The closed search. */
  state: SearchStateView
  /** The node the search keeps: the claim's selection, or without a claim the
   * policy leader; the root when nothing was selected. */
  leader: string
  reason: SearchCloseReason
  /** The claim on the sealed test split; null for a search without one. */
  claim: SearchClaim | null
  /** The claim made again from the ledger alone (`verifySearchClaim`): never
   * `mismatch`, which `runSearch` throws; `unknown` for a claim another rule
   * revision made; null without a claim. */
  claimVerification: SearchClaimVerification | null
}

/** The stored output of one proposal: enough to register its children again. */
export interface SearchProposalBlob {
  kind: 'search-proposal'
  operator: SearchProposalRequest<unknown>['operator']
  parents: string[]
  selection: { rule: string; evidence: Record<string, number> }
  dispatch?: readonly SearchProposalDispatch[]
  stop?: string
  children: Array<{
    node: RegisterSearchNodeInput
    diffs: Array<SearchArtifactRef | SearchUnknown>
    label: string
    rationale: string
    method?: SearchProposedChild<unknown>['method']
    methodOperationId?: string
    attribution: Readonly<Record<string, unknown>> | null
    invalid: string | null
  }>
}

/** The stored output of an intake: enough to register its children again. */
export interface SearchIntakeBlob {
  kind: 'search-intake'
  /** The proposer the intake came from; a resumed search refuses another. */
  proposer: Omit<SearchProposer, 'operationId'>
  /** The search seed the registration order was drawn from. */
  seed: number
  /** Children the intake returned, before repeats were dropped. */
  returned: number
  /** Digests of returned children that were not registered: the root's, and
   * each one returned again after its first, in the order returned. */
  dropped: SearchLedgerHash[]
  /** Children in registration order. */
  children: Array<{
    node: RegisterSearchNodeInput
    label: string
    rationale: string
    attribution: Readonly<Record<string, unknown>> | null
    invalid: string | null
  }>
}

/** Empty results converge unless they only retire a method within a portfolio. */
export function searchProposalStopped(proposal: {
  children: readonly unknown[]
  stop?: string
  dispatch?: readonly SearchProposalDispatch[]
}): boolean {
  return (
    proposal.stop !== undefined ||
    (proposal.children.length === 0 &&
      !proposal.dispatch?.some(({ methodStop }) => methodStop !== undefined))
  )
}

/** The intake index a kernel operation id encodes, or null. */
export function searchIntakeIndex(operationId: string): number | null {
  const match = /^intake-(\d+)$/.exec(operationId)
  return match ? Number(match[1]) : null
}

/** The expansion index a kernel operation id encodes, or null. */
export function searchExpansionIndex(operationId: string): number | null {
  const match = /^expand-(\d+)$/.exec(operationId)
  return match ? Number(match[1]) : null
}
