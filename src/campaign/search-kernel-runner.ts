/** Event loop and mutable scheduling state for one ledger-backed search. */
import { redactText } from '../trace/redact'
import type { SearchAllocationView, SearchRungDecision } from './allocation'
import { SearchArtifactCache } from './search-kernel-artifacts'
import { SearchKernelClaim } from './search-kernel-claim'
import { closedSearchResult, isTerminal, unclaimedSearchDecisions } from './search-kernel-close'
import { SearchCompletionQueue } from './search-kernel-completions'
import type {
  RunSearchOptions,
  SearchCellResult,
  SearchCellWork,
  SearchProposalBlob,
  SearchProposalRequest,
  SearchProposalResult,
  SearchRunResult,
} from './search-kernel-contract'
import {
  DEFAULT_MAX_ATTEMPTS,
  SearchLanePausedError,
  STAGE_PRIORITY,
  searchExpansionIndex,
  searchProposalStopped,
  USD_TOLERANCE,
} from './search-kernel-contract'
import { SearchKernelIntake } from './search-kernel-intake'
import { type SearchLaneState, SearchLanes } from './search-kernel-lanes'
import { searchDivergence, searchPolicyView } from './search-kernel-policy-view'
import { SearchNodeProgress } from './search-kernel-progress'
import { SearchProposalSlot } from './search-kernel-proposals'
import {
  FileSearchLedger,
  SearchProposalDispatchSchema,
  SearchProposalMethodSchema,
} from './search-ledger'
import type { SearchRecorder } from './search-ledger-recording'
import type { SearchAttemptAccounting, SearchCloseReason } from './search-ledger-types'
import type { SearchPolicyView } from './search-policy'
import { type SearchCell, type SearchStateView, searchCellId } from './search-state'
import { searchProposerView } from './search-summary'
import { acquireSingleRunLock } from './single-run-lock'

type Completion =
  | {
      kind: 'cell'
      cellId: string
      attempt: number
      result?: SearchCellResult | null
      error?: unknown
    }
  | {
      kind: 'proposal'
      expansion: number
      operationId: string
      request: SearchProposalRequest<unknown>
      selection: { rule: string; evidence: Record<string, number> }
      result?: SearchProposalResult<unknown>
      error?: unknown
    }

export class SearchKernel<TArtifact> {
  private readonly options: RunSearchOptions<TArtifact>
  private readonly recorder: SearchRecorder
  private readonly maxAttempts: number
  private state!: SearchStateView
  private readonly lanes: SearchLanes
  private readonly inFlight = new Map<string, AbortController>()
  private readonly proposals = new SearchProposalSlot()
  private readonly completions = new SearchCompletionQueue<Completion>()
  private readonly progress = new SearchNodeProgress(() => this.state)
  private readonly expansionOf = new Map<string, number>()
  private readonly artifacts: SearchArtifactCache<TArtifact>
  /** Cells the ledger showed unsettled at start: an earlier process may hold their attempt. */
  private readonly adoptable = new Set<string>()
  private stopReason: SearchCloseReason | null = null
  private failure: { error: unknown } | null = null
  /** The claim's design once expansion stopped; the search then only claims. */
  private readonly claim: SearchKernelClaim
  /** The artifacts the caller already holds, registered before any cell. */
  private readonly intake: SearchKernelIntake<TArtifact>

  constructor(options: RunSearchOptions<TArtifact>) {
    this.options = options
    this.recorder = options.recorder
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
    if (!Number.isSafeInteger(this.maxAttempts) || this.maxAttempts < 1) {
      throw new TypeError('runSearch: maxAttempts must be a positive integer')
    }
    const { maxExpansions } = options
    if (
      maxExpansions !== undefined &&
      (!Number.isSafeInteger(maxExpansions) || maxExpansions < 0)
    ) {
      throw new TypeError('runSearch: maxExpansions must be a non-negative integer')
    }
    this.lanes = new SearchLanes(options.executor.lanes(), {
      state: () => this.state,
      now: options.now ?? Date.now,
      operationPriorUsd: () => options.proposer.reservationUsd ?? 0,
      operationFloorUsd: () => options.proposer.reservationFloorUsd ?? 0,
    })
    this.artifacts = new SearchArtifactCache((nodeId) =>
      options.codec.load(options.recorder, this.state.node(nodeId)!),
    )

    const kernel = this
    this.claim = new SearchKernelClaim({
      get state() {
        return kernel.state
      },
      get stopReason() {
        return kernel.stopReason
      },
      set stopReason(reason) {
        kernel.stopReason = reason
      },
      recorder: this.recorder,
      options,
      lanes: this.lanes.byName,
      refresh: () => this.refresh(),
      cellReservation: (lane) => this.lanes.cellReservation(this.lanes.byName.get(lane.name)!),
      maxCellReservation: () => this.lanes.maxCellReservation(),
      operationReservation: () => this.lanes.operationReservation(),
      enqueue: (cell) => this.lanes.enqueue(cell),
    })
    this.intake = new SearchKernelIntake<TArtifact>({
      get state() {
        return kernel.state
      },
      recorder: this.recorder,
      options,
      refresh: () => this.refresh(),
      hold: (digest, artifact) => this.artifacts.propose(digest, artifact),
      registered: (nodeId, digest) => this.artifacts.register(nodeId, digest),
      interruptedAccounting,
    })
  }

  async run(): Promise<SearchRunResult> {
    // One writer per search on a host: a second kernel on the same ledger
    // file is refused while the first lives; a killed holder's lock is
    // reclaimed. Across hosts the ledger's own chain refuses a fork.
    const { ledger } = this.recorder
    const lock =
      ledger instanceof FileSearchLedger
        ? acquireSingleRunLock({ lockPath: `${ledger.path}.run.lock` })
        : null
    try {
      return await this.runLocked()
    } finally {
      lock?.release()
    }
  }

  /**
   * The refusals the kernel makes before its first cell, made on a search
   * that exists nowhere else: an opened ledger with nothing in it but its
   * header (a copy held in memory). It registers the root, then refuses what
   * `run` would refuse before allocating a cell: a policy or allocator other
   * than the header names, a claim the header cannot make or the cap cannot
   * reserve, and an intake the node budget or the cap cannot hold. Nothing is
   * run and no proposer is called.
   */
  async preflight(): Promise<void> {
    await this.refresh()
    this.assertOpenedAs()
    await this.seedRoot()
    this.claim.assertReady()
    this.intake.assertAdmitted()
  }

  private async runLocked(): Promise<SearchRunResult> {
    await this.refresh()
    this.assertOpenedAs()
    if (this.state.closed) return closedSearchResult(this.state)
    await this.restore()
    const { signal } = this.options
    const onAbort = (): void => {
      for (const controller of this.inFlight.values()) controller.abort(signal?.reason)
      this.proposals.abort(signal?.reason)
      this.completions.wakeUp()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      if (this.claim.plan) await this.claim.apply(this.claim.plan)
      await this.loop()
      if (!this.failure && !this.claim.plan && this.state.header!.splits.test.tasks.length > 0) {
        await this.claim.begin()
        await this.loop()
      }
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
    if (this.failure) throw this.failure.error
    await this.close()
    return closedSearchResult(this.state)
  }

  // ── Start and resume ────────────────────────────────────────────────

  /** Refuse a ledger opened under another policy or allocator. */
  private assertOpenedAs(): void {
    const header = this.state.header
    if (!header) throw new Error(`runSearch: search ${this.recorder.searchId} has not been opened`)
    if (
      header.policy.expansion !== this.options.policy.name ||
      header.policy.allocation !== this.options.allocation.name
    ) {
      throw new Error(
        `runSearch: search ${this.recorder.searchId} was opened with policy ${header.policy.expansion} and allocation ${header.policy.allocation}, not ${this.options.policy.name} and ${this.options.allocation.name}`,
      )
    }
  }

  /** Register the root on a new ledger, or refuse a resumed one that started elsewhere. */
  private async seedRoot(): Promise<void> {
    const rootInput = this.options.codec.node(this.recorder, this.options.root)
    const rootId = this.state.rootNodeId
    if (rootId === null) {
      const { nodeId } = await this.recorder.registerNode(rootInput)
      await this.recorder.recordEdge({
        childNodeId: nodeId,
        parents: [],
        operator: 'seed',
        attribution: 'explicit',
        proposer: null,
        proposalKey: 'root',
        rationale: { unknown: 'the root is the caller-supplied starting artifact' },
        diffs: [],
        label: 'root',
      })
      await this.refresh()
    } else if (this.state.node(rootId)!.artifactDigest !== rootInput.artifactDigest) {
      throw new Error(
        `runSearch: search ${this.recorder.searchId} started from another root artifact; a changed start is a derived search`,
      )
    }
    const root = this.state.rootNodeId!
    this.artifacts.seed(root, this.options.root)
    this.expansionOf.set(root, -1)
  }

  private async restore(): Promise<void> {
    await this.seedRoot()
    if (this.state.audit.cells.allocated === 0) this.claim.assertReady()
    await this.claim.restore()
    // The intake's children are registered here, before the loops below admit
    // nodes and allocate their cells: no cell exists while a child is missing.
    if (!this.claim.plan) await this.intake.run()

    // Operations an earlier process started and never recorded: their spend
    // is unknown, so each is recorded failed with a floor of zero.
    const recorded: number[] = []
    for (let expansion = 0; ; expansion++) {
      const operationId = `expand-${expansion}`
      const operation = this.state.operation(operationId)
      if (!operation) break
      this.proposals.started = expansion + 1
      if (operation.recorded) {
        this.lanes.recordOperationCost(operation.spentUsd)
        recorded.push(expansion)
        if (operation.outcome !== 'failed') this.proposals.completed.push(expansion)
        continue
      }
      await this.recorder.recordOperation({
        operationId,
        operationKind: 'candidate-generation',
        execution: this.options.proposer.execution,
        outcome: {
          status: 'failed',
          failure: {
            code: 'interrupted',
            message: 'the search stopped while this proposal ran; its output was lost',
          },
        },
        accounting: interruptedAccounting(),
      })
      await this.refresh()
    }

    for (const node of this.state.nodes()) {
      if (node.edgeIds.length === 0) continue
      const edge = this.state.edge(node.edgeIds[0]!)!
      const expansion = edge.proposer?.operationId
        ? searchExpansionIndex(edge.proposer.operationId)
        : null
      this.expansionOf.set(node.nodeId, expansion ?? -1)
      if (node.status !== 'invalid') this.progress.admitted.add(node.nodeId)
    }
    for (const cell of this.state.cells()) {
      const lane = cell.lane === null ? undefined : this.lanes.byName.get(cell.lane)
      if (cell.final && lane) lane.settledCosts.push(cell.spentUsd)
      if (this.cellDone(cell)) continue
      if (!lane) {
        throw new Error(
          `runSearch: cell ${cell.cellId} was placed on lane ${String(cell.lane)}, which the executor does not declare`,
        )
      }
      this.adoptable.add(cell.cellId)
      this.lanes.enqueue(cell)
      if (cell.stage !== 'claim') this.progress.add(cell.nodeId, 1)
    }
    // Once the claim began the search only claims: nothing is proposed or
    // allocated outside the test.
    if (this.claim.plan) return
    // A proposal recorded before its children all were: finish it from its output.
    for (const expansion of recorded) await this.finishProposal(expansion)
    for (const node of this.state.nodes()) {
      if (this.progress.admitted.has(node.nodeId) && !isTerminal(node))
        await this.allocateFor(node.nodeId)
    }
    for (const nodeId of this.state.nodeIds()) {
      if (!this.progress.admitted.has(nodeId)) continue
      // An advanced node finished its screen before its rung cells were
      // allocated, so it stays a parent while they run, as it was before the
      // restart.
      if (this.state.node(nodeId)!.status === 'advanced') this.progress.markScreened(nodeId)
      else if (this.progress.count(nodeId) === 0) await this.screenDone(nodeId)
    }
    // A node may have finished a rung before the interrupted process recorded
    // what its rank earned.
    await this.advance()
  }

  // ── The loop ────────────────────────────────────────────────────────

  private async loop(): Promise<void> {
    for (;;) {
      if (this.failure || this.options.signal?.aborted) {
        await this.drain(this.failure?.error ?? this.options.signal?.reason)
        this.failure ??= { error: this.options.signal?.reason ?? new Error('aborted') }
        return
      }
      const pastDeadline = this.lanes.pastDeadline()
      if (pastDeadline) {
        // Past the deadline nothing new starts, so what waits is cancelled.
        this.stopReason ??= 'deadline'
        if (this.lanes.queuedCount() > 0) await this.cancelQueued('deadline')
      }
      this.dispatch()
      const blocked =
        this.stopReason === null && this.proposals.running === null ? await this.tryExpand() : null
      const busy = this.inFlight.size > 0 || this.proposals.running !== null
      if (!busy && this.lanes.queuedCount() === 0) {
        this.stopReason ??= blocked ?? 'converged'
        return
      }
      const wakeMs = this.lanes.nextWakeMs(pastDeadline)
      if (!busy && wakeMs === undefined) continue
      if (this.options.signal?.aborted) continue
      await this.handle(await this.completions.next(wakeMs))
    }
  }

  private async handle(completion: Completion | null): Promise<void> {
    if (completion === null) return
    if (completion.kind === 'cell') await this.settle(completion)
    else await this.recordProposal(completion)
  }

  /** Abort everything in flight and record what still completes. */
  private async drain(reason: unknown): Promise<void> {
    for (const controller of this.inFlight.values()) controller.abort(reason)
    this.proposals.abort(reason)
    while (this.inFlight.size > 0 || this.proposals.running !== null) {
      await this.handle(await this.completions.next())
    }
  }

  // ── Cells ───────────────────────────────────────────────────────────

  /** Fill free lane slots with queued cells. A queued cell was admitted when
   * it was allocated, so starting it needs no further decision. */
  private dispatch(): void {
    if (this.failure || this.options.signal?.aborted) return
    // Past the deadline the search stops, but its claim still runs: the
    // claim's budget was reserved at the start.
    const pastDeadline = this.lanes.pastDeadline()
    const cap = this.state.header!.budget.maxConcurrency
    for (const lane of this.lanes.byName.values()) {
      const paused = this.lanes.isPaused(lane)
      if (paused && !pastDeadline) continue
      while (lane.inFlight < lane.capacity && (cap === null || this.inFlight.size < cap)) {
        // Development work after the deadline only reads existing receipts;
        // reconciliation needs no provider slot, even while its lane is paused.
        const queue = lane.queues.find(
          (waiting, priority) =>
            waiting.length > 0 && (!paused || priority !== STAGE_PRIORITY.claim),
        )
        const cellId = queue?.shift()
        if (cellId === undefined) break
        this.start(cellId, lane)
      }
    }
  }

  private start(cellId: string, lane: SearchLaneState): void {
    const cell = this.state.cell(cellId)!
    const attempt = cell.attempts + 1
    const controller = new AbortController()
    const work: SearchCellWork<TArtifact> = {
      searchId: this.recorder.searchId,
      cellId,
      nodeId: cell.nodeId,
      taskId: cell.taskId,
      unitId: cell.unitId,
      split: cell.split,
      rep: cell.rep,
      stage: cell.stage,
      lane: lane.name,
      attempt,
      runId: `${cellId}:${attempt}`,
      artifact: this.artifacts.get(cell.nodeId),
      signal: controller.signal,
    }
    const adopt = this.adoptable.delete(cellId)
    this.inFlight.set(cellId, controller)
    lane.inFlight += 1
    const { executor } = this.options
    const now = this.options.now ?? Date.now
    let startedAt = now()
    let dispatched = false
    const execute = async (): Promise<SearchCellResult | null> => {
      if (adopt) {
        const existing = await executor.adopt(work)
        if (existing !== null) return existing
        controller.signal.throwIfAborted()
      }
      if (cell.stage !== 'claim' && this.lanes.pastDeadline()) {
        if (!adopt || (await executor.workState?.(work)) === 'not-started') return null
        controller.signal.throwIfAborted()
        const receipt = await executor.settleExpired?.(work)
        if (receipt) {
          if (receipt.outcome.status === 'errored' && receipt.outcome.error.retryable) {
            throw new Error(`search run ${work.runId} returned a retryable deadline settlement`)
          }
          return receipt
        }
        throw new Error(
          `search run ${work.runId} has no terminal receipt or proof of no work at its deadline; resume to reconcile it`,
        )
      }
      dispatched = true
      startedAt = now()
      return executor.run(work)
    }
    void execute().then(
      (result) => this.completions.push({ kind: 'cell', cellId, attempt, result }),
      (cause: unknown) => {
        // Offer the same run once after a refusal. On that retry the provider
        // must name a reset that was still in the future when the work started.
        let error = cause
        if (cause instanceof SearchLanePausedError) {
          if (!dispatched && cell.stage !== 'claim' && this.lanes.pastDeadline()) {
            error = new Error(`search run ${work.runId} could not reconcile at its deadline`, {
              cause,
            })
          } else if (adopt && cause.resumeAt <= startedAt) {
            error = new Error(
              'search lane refused the same run again with an expired quota reset',
              {
                cause,
              },
            )
          }
        }
        this.completions.push({ kind: 'cell', cellId, attempt, error })
      },
    )
  }

  private async settle(completion: Extract<Completion, { kind: 'cell' }>): Promise<void> {
    const { cellId, attempt } = completion
    this.inFlight.delete(cellId)
    const before = this.state.cell(cellId)!
    const lane = this.lanes.byName.get(before.lane!)!
    lane.inFlight -= 1
    if (completion.result === null) {
      // Deadline reconciliation found no work to account for. Cancel it
      // through the ordinary queue path, including its reservation.
      this.lanes.enqueue(before)
      return
    }
    // A valid reset can pass while this completion waits behind other cells.
    if (completion.error instanceof SearchLanePausedError) {
      lane.resumeAt = Math.max(lane.resumeAt, completion.error.resumeAt)
      this.adoptable.add(cellId)
      this.lanes.enqueue(before)
      return
    }
    if (!completion.result) {
      this.failure ??= { error: completion.error }
      return
    }
    // The freed slot takes the next queued cell before this result is
    // written, so no slot idles while the ledger syncs.
    this.dispatch()
    if (
      (this.failure || this.options.signal?.aborted) &&
      completion.result.outcome.status === 'errored'
    ) {
      // An attempt that ends in an error while the search stops may have
      // failed because it was interrupted. It stays unsettled, so a resumed
      // search adopts or reruns it instead of recording the interruption.
      return
    }
    await this.recorder.settleCell({ ...completion.result, cellId, attempt })
    await this.refresh()
    const cell = this.state.cell(cellId)!
    if (cell.final) lane.settledCosts.push(cell.spentUsd)
    if (!this.cellDone(cell)) {
      if (this.failure || this.options.signal?.aborted) return
      this.lanes.enqueue(cell)
      return
    }
    if (cell.stage === 'claim') return
    const left = this.progress.release(cell.nodeId)
    if (left === 0) await this.onNodeIdle(cell.nodeId)
  }

  /** Every cell allocated to the node is done: its screen, or a rung. */
  private async onNodeIdle(nodeId: string): Promise<void> {
    if (!(await this.screenDone(nodeId))) return
    await this.advance()
  }

  /** Record the rank decisions the allocator now supports and allocate the
   * rungs they open. Past the deadline, once the claim began, or once the
   * search fails or is aborted, no rung opens; a search that stopped
   * expanding still measures the nodes that earned it. */
  private async advance(): Promise<void> {
    if (
      this.claim.plan ||
      this.failure ||
      this.options.signal?.aborted ||
      this.lanes.pastDeadline()
    ) {
      return
    }
    for (const decision of this.options.allocation.advance(this.allocationView())) {
      await this.allocateFor(decision.nodeId, decision)
    }
  }

  /**
   * A node's allocated cells all finished. A node that diverges (its train
   * mean rose over its parent's while its selection interval against the
   * parent lies wholly on the worse side) is decided `invalid` and never
   * becomes a parent; any other node is screened. Returns whether it was.
   */
  private async screenDone(nodeId: string): Promise<boolean> {
    // The check reads the screen alone: a node the allocator advanced passed
    // it when its screen finished, and a restart must not re-judge it on the
    // rung cells it earned since.
    if (
      !this.claim.plan &&
      !this.progress.screenedSet.has(nodeId) &&
      this.state.node(nodeId)!.status !== 'advanced'
    ) {
      const divergence = searchDivergence(this.state, nodeId)
      if (divergence) {
        await this.recorder.decideNode({
          nodeId,
          decision: { status: 'invalid' },
          basis: divergence.basis,
          rule: 'divergence',
          reason: divergence.reason,
        })
        await this.refresh()
        this.progress.admitted.delete(nodeId)
        return false
      }
    }
    this.progress.markScreened(nodeId)
    return true
  }

  /**
   * Allocate the cells the allocator plans for a node through its rung and the
   * ledger lacks. With a rank decision, the rung is the decision's, and the
   * decision is recorded first, only once the cap admits the rung's cells.
   * Returns false when the cap or `maxCells` refused them.
   */
  private async allocateFor(nodeId: string, decision?: SearchRungDecision): Promise<boolean> {
    const rung =
      decision?.decision.status === 'advanced'
        ? decision.decision.rung
        : (this.state.node(nodeId)!.rung ?? 0)
    const plans = this.options.allocation
      .plan(this.state, nodeId, rung)
      .filter(
        (plan) =>
          !this.state.cell(
            searchCellId(this.recorder.searchId, nodeId, plan.taskId, plan.split, plan.rep),
          ),
      )
    if (plans.length === 0) {
      if (decision) await this.decide(decision)
      return true
    }
    const placed = plans.map((plan) => {
      const laneName = this.options.executor.place({ ...plan, nodeId })
      const lane = this.lanes.byName.get(laneName)
      if (!lane)
        throw new Error(`runSearch: the executor placed a cell on unknown lane ${laneName}`)
      return { plan, lane, reservation: this.lanes.cellReservation(lane) }
    })
    const hold = placed.reduce((sum, { reservation }) => sum + reservation.usd, 0)
    const { headroomUsd } = this.state.budget
    if (headroomUsd !== null && hold > headroomUsd + USD_TOLERANCE) return false
    const { maxCells } = this.state.header!.budget
    if (maxCells !== null && this.state.audit.cells.allocated + placed.length > maxCells) {
      return false
    }
    if (decision) await this.decide(decision)
    for (const { plan, lane, reservation } of placed) {
      await this.recorder.allocateCell({
        nodeId,
        taskId: plan.taskId,
        split: plan.split,
        rep: plan.rep,
        stage: plan.stage,
        lane: lane.name,
        reservation,
      })
    }
    await this.refresh()
    for (const { plan } of placed) {
      const cellId = searchCellId(this.recorder.searchId, nodeId, plan.taskId, plan.split, plan.rep)
      this.lanes.enqueue(this.state.cell(cellId)!)
    }
    this.progress.add(nodeId, placed.length)
    this.dispatch()
    return true
  }

  private async decide(decision: SearchRungDecision): Promise<void> {
    await this.recorder.decideNode(decision)
    await this.refresh()
  }

  private async cancelQueued(reason: 'deadline' | 'budget'): Promise<void> {
    for (const lane of this.lanes.byName.values()) {
      for (const [priority, queue] of lane.queues.entries()) {
        if (priority === STAGE_PRIORITY.claim) continue
        for (const cellId of queue.splice(0)) {
          if (this.adoptable.has(cellId)) {
            // A paused or interrupted attempt may have metered work even with
            // zero settled attempts. Reconcile its exact run before releasing its hold.
            queue.push(cellId)
            continue
          }
          const cell = this.state.cell(cellId)!
          // A cell with a settled attempt already counts as settled; only a
          // never-run cell is cancelled.
          if (cell.attempts === 0) {
            await this.recorder.cancelCell({ cellId, reason })
            await this.refresh()
          }
          if (this.progress.release(cell.nodeId) === 0) this.progress.markScreened(cell.nodeId)
        }
      }
    }
  }

  /** No further attempt will run: a final outcome, a cancellation, or a
   * retryable error that used up its attempts. */
  private cellDone(cell: SearchCell): boolean {
    return (
      cell.final ||
      cell.cancelled !== null ||
      (cell.outcome === 'errored' && cell.attempts >= this.maxAttempts)
    )
  }

  // ── Expansion ───────────────────────────────────────────────────────

  /** Start a proposal when the rules admit one; otherwise say why not. */
  private async tryExpand(): Promise<SearchCloseReason | null> {
    const { maxNodes, maxCells } = this.state.header!.budget
    if (maxNodes !== null && this.state.audit.nodes >= maxNodes) return 'max-nodes'
    const { maxExpansions } = this.options
    if (maxExpansions !== undefined && this.proposals.completed.length >= maxExpansions)
      return 'max-nodes'
    if (this.lanes.queuedCount() > 0) return 'converged'
    if (this.inFlight.size >= 2 * this.lanes.capacity()) return 'converged'
    const view = this.policyView()
    const { policy } = this.options
    const leader = policy.leader(view)
    if (
      policy.patience !== undefined &&
      this.proposals.completedAfter(this.expansionOf.get(leader) ?? -1) >= policy.patience
    ) {
      return 'patience'
    }
    const screen = this.options.allocation.screenSize(this.state)
    const operation = this.lanes.operationReservation()
    const children = this.options.proposer.childrenPerProposal ?? 1
    const need = operation.usd + children * screen * this.lanes.maxCellReservation()
    const { headroomUsd } = this.state.budget
    if (headroomUsd !== null && (need > headroomUsd + USD_TOLERANCE || this.lanes.overCap())) {
      return 'budget'
    }
    if (maxCells !== null && this.state.audit.cells.allocated + children * screen > maxCells) {
      return 'budget'
    }
    const expansion = policy.expand(view)
    if (expansion === null) return 'converged'
    const screened = new Set(view.screened)
    if (expansion.parents.length === 0) {
      throw new Error(`runSearch: policy ${policy.name} proposed an expansion without a parent`)
    }
    for (const parent of expansion.parents) {
      if (!screened.has(parent)) {
        throw new Error(
          `runSearch: policy ${policy.name} named parent ${parent}, which has not finished its screen; a node becomes a parent only after its screen completes`,
        )
      }
    }

    const index = this.proposals.started++
    const operationId = `expand-${index}`
    await this.recorder.startOperation({
      operationId,
      operationKind: 'candidate-generation',
      reservation: operation,
    })
    await this.refresh()
    const controller = new AbortController()
    const request: SearchProposalRequest<TArtifact> = {
      expansion: index,
      operationId,
      completedExpansions: this.proposals.completed.length,
      methodYield: async () => searchProposerView(await this.recorder.state()).methodYield(),
      ...(this.proposals.methodStops.length > 0
        ? { methodStops: structuredClone(this.proposals.methodStops) }
        : {}),
      operator: expansion.operator,
      parents: expansion.parents.map((nodeId) => ({
        nodeId,
        artifact: this.artifacts.get(nodeId),
      })),
      leader,
      signal: controller.signal,
    }
    const running = this.options.proposer.propose(request).then(
      (result) =>
        this.completions.push({
          kind: 'proposal',
          expansion: index,
          operationId,
          request,
          selection: expansion.selection,
          result,
        }),
      (error: unknown) =>
        this.completions.push({
          kind: 'proposal',
          expansion: index,
          operationId,
          request,
          selection: expansion.selection,
          error,
        }),
    )
    this.proposals.begin(running, controller)
    return null
  }

  private async recordProposal(
    completion: Extract<Completion, { kind: 'proposal' }>,
  ): Promise<void> {
    this.proposals.end()
    const { operationId, expansion } = completion
    const { proposer, codec, admit } = this.options
    const result = completion.result as SearchProposalResult<TArtifact> | undefined
    if (!result) {
      await this.recorder.recordOperation({
        operationId,
        operationKind: 'candidate-generation',
        execution: proposer.execution,
        outcome: {
          status: 'failed',
          failure: { code: 'proposer-error', message: errorMessage(completion.error) },
        },
        accounting: interruptedAccounting(),
      })
      await this.refresh()
      this.failure ??= { error: completion.error }
      return
    }
    const { maxNodes } = this.state.header!.budget
    const room = maxNodes === null ? Number.POSITIVE_INFINITY : maxNodes - this.state.audit.nodes
    const outcome = result.outcome ?? ({ status: 'completed' } as const)
    const parents = completion.request.parents as ReadonlyArray<{
      nodeId: string
      artifact: TArtifact
    }>
    const blob: SearchProposalBlob = {
      kind: 'search-proposal',
      operator: completion.request.operator,
      parents: parents.map((parent) => parent.nodeId),
      selection: completion.selection,
      ...(result.dispatch
        ? {
            dispatch: SearchProposalDispatchSchema.array()
              .parse(result.dispatch)
              .map((entry) =>
                entry.methodStop === undefined
                  ? entry
                  : { ...entry, methodStop: redactText(entry.methodStop, { profile: 'share' }) },
              ),
          }
        : {}),
      ...(result.stop === undefined ? {} : { stop: redactText(result.stop, { profile: 'share' }) }),
      children: (outcome.status === 'failed'
        ? []
        : result.children.slice(0, Math.max(0, room))
      ).map((child) => ({
        node: codec.node(this.recorder, child.artifact),
        diffs: parents.map((parent) => codec.diff(this.recorder, parent.artifact, child.artifact)),
        label: redactText(child.label, { profile: 'share' }),
        rationale: redactText(child.rationale, { profile: 'share' }),
        method: SearchProposalMethodSchema.parse(
          child.method ?? { kind: proposer.kind, name: proposer.name, source: proposer.source },
        ),
        ...(child.methodOperationId === undefined
          ? {}
          : { methodOperationId: child.methodOperationId }),
        attribution: child.attribution ?? null,
        invalid: admit?.(child.artifact) ?? null,
      })),
    }
    await this.recorder.recordOperation({
      operationId,
      operationKind: 'candidate-generation',
      execution: result.execution ?? proposer.execution,
      outcome,
      accounting: result.accounting,
      artifacts: [this.recorder.blob('proposal', blob)],
    })
    await this.refresh()
    this.lanes.recordOperationCost(this.state.operation(operationId)!.spentUsd)
    if (outcome.status === 'failed') {
      this.failure ??= { error: new Error(outcome.failure.message) }
      return
    }
    this.proposals.completed.push(expansion)
    for (const [index, child] of blob.children.entries()) {
      this.artifacts.propose(child.node.artifactDigest, result.children[index]!.artifact)
    }
    await this.finishProposal(expansion)
  }

  /** Register every child a recorded proposal produced, each once. */
  private async finishProposal(expansion: number): Promise<void> {
    const operationId = `expand-${expansion}`
    const operation = this.state.operation(operationId)
    const ref = operation?.artifacts.find((artifact) => artifact.role === 'proposal')
    if (!operation?.recorded || operation.outcome === 'failed' || !ref) return
    const blob = this.recorder.readBlob(ref) as SearchProposalBlob
    if (searchProposalStopped(blob)) this.stopReason ??= 'converged'
    if (blob.dispatch) {
      this.proposals.methodStops.push(
        ...blob.dispatch.filter(({ methodStop }) => methodStop !== undefined),
      )
    }
    const { proposer } = this.options
    const defaultMethod = { kind: proposer.kind, name: proposer.name, source: proposer.source }
    const methodCosts = new Map(
      blob.dispatch?.flatMap(({ settlement }) =>
        settlement ? [[settlement.operationId, settlement.accounting.cost] as const] : [],
      ),
    )
    const methodChildren = new Map<string, number>()
    for (const { methodOperationId } of blob.children) {
      if (methodOperationId !== undefined)
        methodChildren.set(methodOperationId, (methodChildren.get(methodOperationId) ?? 0) + 1)
    }
    for (const [index, child] of blob.children.entries()) {
      const methodOperationId = child.methodOperationId
      const methodCost =
        methodOperationId === undefined ? undefined : methodCosts.get(methodOperationId)
      const { nodeId } = await this.recorder.registerNode(child.node)
      this.artifacts.register(nodeId, child.node.artifactDigest)
      const edgeId = await this.recorder.recordEdge({
        childNodeId: nodeId,
        parents: blob.parents,
        operator: blob.operator,
        attribution: 'explicit',
        proposer: { ...(child.method ?? defaultMethod), operationId },
        ...(methodOperationId === undefined
          ? {}
          : {
              methodCostUsd:
                methodCost?.status === 'known' && methodCost.source !== 'subscription'
                  ? methodCost.usd / methodChildren.get(methodOperationId)!
                  : null,
            }),
        proposalKey: `${operationId}:${index}`,
        selection: blob.selection,
        rationale: child.rationale,
        diffs: child.diffs,
        label: child.label,
      })
      await this.refresh()
      const node = this.state.node(nodeId)!
      if (node.edgeIds[0] !== edgeId) continue // a re-proposal: a second edge, not re-measured
      this.expansionOf.set(nodeId, expansion)
      if (child.invalid !== null) {
        await this.recorder.decideNode({
          nodeId,
          decision: { status: 'invalid' },
          rule: 'admission',
          reason: child.invalid,
        })
        await this.refresh()
        continue
      }
      // On resume, a child the divergence rule already decided invalid stays
      // out: it is never screened, so it is never a parent.
      if (this.progress.admitted.has(nodeId) || node.status === 'invalid') continue
      this.progress.admitted.add(nodeId)
      await this.allocateFor(nodeId)
      if (this.progress.count(nodeId) === 0) this.progress.markScreened(nodeId)
    }
  }

  // ── Close ───────────────────────────────────────────────────────────

  private async close(): Promise<void> {
    await this.refresh()
    // Nodes left waiting on a rung are pruned with their rank; the policy's
    // leader is kept for the decisions below.
    const keep = this.options.policy.leader(this.policyView())
    for (const decision of this.options.allocation.prune(this.allocationView(), keep)) {
      await this.decide(decision)
    }
    if (this.claim.plan) {
      await this.claim.close(this.claim.plan)
      return
    }
    const view = this.policyView()
    const leader = this.options.policy.leader(view)
    const decisions = unclaimedSearchDecisions(this.state, view, leader, {
      rule: this.options.policy.name,
      stopReason: this.stopReason,
      screened: this.progress.screenedSet,
    })
    for (const decision of decisions) await this.recorder.decideNode(decision)
    await this.recorder.close({ reason: this.stopReason ?? 'converged', claim: null })
    await this.refresh()
  }

  // ── Reads ───────────────────────────────────────────────────────────

  private policyView(): SearchPolicyView {
    return searchPolicyView(this.state, {
      screened: this.progress.screened,
      screening: this.progress.screening(),
      expansions: this.proposals.completed.length,
      maxAttempts: this.maxAttempts,
    })
  }

  private allocationView(): SearchAllocationView {
    return {
      state: this.state,
      idle: (nodeId) => this.progress.idle(nodeId),
    }
  }

  private async refresh(): Promise<void> {
    this.state = await this.recorder.state()
  }
}

/** Spend of work whose result was lost: unknown, with no proven floor. */
function interruptedAccounting(): SearchAttemptAccounting {
  return {
    tokens: { status: 'unknown', reason: 'the result of this work was lost' },
    cost: {
      status: 'unknown',
      knownLowerBoundUsd: 0,
      reason: 'the result of this work was lost, so its spend is unknown',
    },
  }
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return redactText(message, { profile: 'share' }).trim() || 'the proposer failed without a message'
}
