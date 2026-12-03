import type { LedgerProjector } from '../ledger-core'
import { canonicalString } from '../ledger-core/canonical'
import type { JudgePlantRecord } from '../meta-eval/plants'
import { searchCellRunId } from '../run-record'
import { bonferroniConfidence } from '../statistics/multiplicity'
import {
  assertSearchClaimForm,
  assertStageSplit,
  assertUnique,
  integrity,
  MAX_LABEL_CHARS,
  type ResolvedSearchClaimForm,
  resolveSearchClaimForm,
  searchClaimDecidingAll,
  searchClaimDecidingUnits,
  searchClaimFamily,
  searchClaimSetSize,
  searchJudgeError,
  searchJudgeErrorBlockers,
  USD_TOLERANCE,
} from './search-ledger-constraints'
import { artifactKey } from './search-ledger-ordering'
import type {
  SearchAudit,
  SearchCellAllocatedEvent,
  SearchCellCancelledEvent,
  SearchCellSettledEvent,
  SearchClaim,
  SearchClaimTest,
  SearchClosedEvent,
  SearchCostAccounting,
  SearchEdgeRecordedEvent,
  SearchLedgerEntry,
  SearchLedgerEvent,
  SearchLedgerHash,
  SearchNodeDecidedEvent,
  SearchNodeRegisteredEvent,
  SearchOpenedEvent,
  SearchOperationRecordedEvent,
  SearchOperationStartedEvent,
  SearchSplit,
  SearchTokenAccounting,
} from './search-ledger-types'
import { searchCellId, searchNodeId, searchTaskSetDigest } from './search-state-identity'
import { SearchLedgerIndexes } from './search-state-indexes'
import { reservationParts, SearchSpendBook } from './search-state-spend'
import type { NodeRecord } from './search-state-types'
import { SearchStateView } from './search-state-view'

const SPLITS: readonly SearchSplit[] = ['train', 'selection', 'test']

/**
 * The pure, incremental projection of one search ledger. `apply` refuses any
 * entry that breaks an invariant; the journal then discards this instance and
 * replays into a new one, so a refused entry leaves no partial state behind.
 */
export class SearchState implements LedgerProjector<SearchLedgerEntry, SearchStateView> {
  readonly searchId: string
  private version = 0
  private header: SearchOpenedEvent | null = null
  private claimForm: ResolvedSearchClaimForm = resolveSearchClaimForm({ objective: {} })
  private closed: SearchClosedEvent | null = null
  private head: { sequence: number; entryHash: SearchLedgerHash } | null = null
  private lastOccurredAt = Number.NEGATIVE_INFINITY
  private lastOccurredAtText: string | null = null
  private selectedNodeId: string | null = null
  /** Nodes ever decided `finalist`. */
  private readonly finalists = new Set<string>()
  /** Claim cells allocated. Once one exists, the finalists are fixed. */
  private claimCells = 0
  private readonly audit: SearchAudit
  private readonly spend: SearchSpendBook
  /** @internal The live indexes a `SearchStateView` reads. */
  readonly index = new SearchLedgerIndexes()

  constructor(searchId: string) {
    this.searchId = searchId
    this.audit = {
      searchId,
      eventCount: 0,
      headHash: null,
      status: 'open',
      closeReason: null,
      nodes: 0,
      nodesWithoutEdge: 0,
      undecidedNodes: 0,
      selectedNodeId: null,
      edges: { explicit: 0, correlated: 0, unknown: 0, reproposals: 0 },
      cells: { allocated: 0, settled: 0, cancelled: 0, open: 0 },
      attempts: 0,
      outcomes: { passed: 0, failed: 0, errored: 0 },
      operations: { started: 0, recorded: 0, open: 0 },
      spend: {
        knownUsd: 0,
        floorUsd: 0,
        unknownCostCells: 0,
        unknownCostOperations: 0,
        committedUsd: 0,
        openReservationUsd: 0,
        overspendUsd: 0,
        unreservedCells: 0,
        boxMinutes: 0,
      },
      tokens: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, unknownTokenAttempts: 0 },
    }
    this.spend = new SearchSpendBook(this.audit)
  }

  apply(entry: SearchLedgerEntry, index: number): void {
    const event = entry.event
    if (this.closed) {
      throw integrity(`event ${event.eventId} follows search-closed ${this.closed.eventId}`)
    }
    const occurredAt = Date.parse(event.occurredAt)
    if (occurredAt < this.lastOccurredAt) {
      throw integrity(`event ${event.eventId} occurred before the preceding event`)
    }
    assertUnique(event.artifacts.map(artifactKey), 'artifact receipt', event.eventId)
    if (event.kind === 'search-opened') {
      if (index !== 0 || this.header) {
        throw integrity('search-opened must be the first and only opening event')
      }
      if (event.objective.claim.requiredFinalUnits !== undefined && !event.finalEvidence)
        throw integrity(
          'a sealed claim with requiredFinalUnits needs its final evidence reservation',
        )
      this.open(event)
    } else {
      if (!this.header) {
        throw integrity(`event ${event.eventId} appears before search-opened`)
      }
      this.applyEvent(event, index)
    }
    this.lastOccurredAt = occurredAt
    this.lastOccurredAtText = event.occurredAt
    this.head = { sequence: index, entryHash: entry.entryHash }
    this.audit.eventCount = index + 1
    this.audit.headHash = entry.entryHash
    this.version += 1
  }

  snapshot(): SearchStateView {
    return new SearchStateView(this, this.version)
  }

  /** @internal Views check this before every read of the live indexes. */
  isAt(version: number): boolean {
    return this.version === version
  }

  private applyEvent(event: Exclude<SearchLedgerEvent, SearchOpenedEvent>, index: number): void {
    switch (event.kind) {
      case 'operation-started':
        this.startOperation(event)
        return
      case 'operation-recorded':
        this.recordOperation(event)
        return
      case 'node-registered':
        this.registerNode(event, index)
        return
      case 'edge-recorded':
        this.recordEdge(event, index)
        return
      case 'cell-allocated':
        this.allocateCell(event, index)
        return
      case 'cell-settled':
        this.settleCell(event, index)
        return
      case 'cell-cancelled':
        this.cancelCell(event, index)
        return
      case 'node-decided':
        this.decideNode(event, index)
        return
      case 'search-closed':
        this.close(event)
        return
    }
  }

  /** Check an opening before an external, durable reservation can consume its units. */
  static validateOpening(searchId: string, event: SearchOpenedEvent): void {
    assertUnique(event.artifacts.map(artifactKey), 'artifact receipt', event.eventId)
    new SearchState(searchId).open(event)
  }

  private open(event: SearchOpenedEvent): void {
    if (event.containment?.searchId === this.searchId) {
      throw integrity('a search cannot contain itself')
    }
    if (event.derivedFrom?.searchId === this.searchId) {
      throw integrity('a search cannot derive from itself')
    }
    const units: Record<SearchSplit, Set<string>> = {
      train: new Set(),
      selection: new Set(),
      test: new Set(),
    }
    for (const split of SPLITS) {
      const { tasks, taskSetDigest } = event.splits[split]
      if (searchTaskSetDigest(tasks) !== taskSetDigest) {
        throw integrity(`the ${split} split's taskSetDigest does not match its tasks`)
      }
      for (const task of tasks) {
        const owner = this.index.tasks.get(task.taskId)
        if (owner) {
          throw integrity(`task ${task.taskId} is in both the ${owner.split} and ${split} splits`)
        }
        this.index.tasks.set(task.taskId, { split, unitId: task.unitId })
        units[split].add(task.unitId)
      }
    }
    if (event.splits.heldOutUnits) {
      const seen = [...units.test].filter(
        (unit) => units.train.has(unit) || units.selection.has(unit),
      )
      if (seen.length > 0) {
        throw integrity(
          `test units ${seen.join(', ')} also appear in train or selection, but the splits declare heldOutUnits`,
        )
      }
    }
    const { budget } = event
    if (budget.maxUsd !== null && budget.reservedClaimUsd > budget.maxUsd + USD_TOLERANCE) {
      throw integrity(
        `the claim reserve $${budget.reservedClaimUsd} exceeds the search cap $${budget.maxUsd}`,
      )
    }
    assertSearchClaimForm(event)
    this.claimForm = resolveSearchClaimForm(event)
    this.header = event
  }

  private startOperation(event: SearchOperationStartedEvent): void {
    if (this.index.operations.has(event.operationId)) {
      throw integrity(`operation ${event.operationId} was started twice`)
    }
    this.assertSearching(`operation ${event.operationId}`)
    this.spend.admit(
      this.header!.budget,
      event.reservation,
      false,
      `operation ${event.operationId}`,
    )
    this.index.operations.set(event.operationId, {
      operationId: event.operationId,
      operationKind: event.operationKind,
      reservation: event.reservation,
      recorded: false,
      outcome: null,
      execution: null,
      artifacts: event.artifacts,
      spentUsd: 0,
      costKnown: false,
    })
    this.audit.operations.started += 1
    this.audit.operations.open += 1
    this.audit.spend.openReservationUsd += event.reservation?.usd ?? 0
  }

  private recordOperation(event: SearchOperationRecordedEvent): void {
    const operation = this.index.operations.get(event.operationId)
    if (!operation) {
      throw integrity(`operation ${event.operationId} was recorded before it started`)
    }
    if (operation.recorded) {
      throw integrity(`operation ${event.operationId} was recorded twice`)
    }
    if (operation.operationKind !== event.operationKind) {
      throw integrity(
        `operation ${event.operationId} started as ${operation.operationKind} but recorded as ${event.operationKind}`,
      )
    }
    const cost = this.spend.book(event.accounting, event.execution.kind !== 'deterministic')
    if (cost.unknown) this.audit.spend.unknownCostOperations += 1
    const reserved = operation.reservation?.usd ?? 0
    this.audit.spend.openReservationUsd -= reserved
    if (operation.reservation) {
      this.audit.spend.overspendUsd += Math.max(0, cost.usd - reserved)
    }
    operation.recorded = true
    operation.outcome = event.outcome.status
    operation.execution = event.execution
    operation.artifacts = [...operation.artifacts, ...event.artifacts]
    operation.spentUsd = cost.usd
    operation.costKnown = !cost.unknown
    this.audit.operations.recorded += 1
    this.audit.operations.open -= 1
  }

  private registerNode(event: SearchNodeRegisteredEvent, index: number): void {
    const expected = searchNodeId(this.searchId, event.artifactDigest)
    if (event.nodeId !== expected) {
      throw integrity(
        `node ${event.nodeId} does not match its artifact digest (expected ${expected})`,
      )
    }
    if (this.index.nodes.has(event.nodeId)) {
      throw integrity(
        `node ${event.nodeId} was registered twice; a re-proposal is a second edge into it`,
      )
    }
    this.assertSearching(`node ${event.nodeId}`)
    assertUnique(
      event.surfaces.map((surface) => surface.surfaceId),
      'surfaceId',
      event.eventId,
    )
    const maxNodes = this.header!.budget.maxNodes
    if (maxNodes !== null && this.index.nodes.size + 1 > maxNodes) {
      throw integrity(`node ${event.nodeId} exceeds the search's maxNodes ${maxNodes}`)
    }
    this.index.nodes.set(event.nodeId, {
      event,
      ordinal: this.index.nodeOrder.length,
      registeredSequence: index,
      updatedSequence: index,
      edgeIds: [],
      parents: [],
      parentKeys: new Set(),
      primaryParentId: null,
      depth: null,
      children: [],
      decisions: [],
      finalist: false,
      cellIds: [],
      scoredCells: 0,
      spend: { knownUsd: 0, floorUsd: 0, unknownCostCells: 0, boxMinutes: 0 },
    })
    this.index.nodeOrder.push(event.nodeId)
    this.index.nodeByDigest.set(event.artifactDigest, event.nodeId)
    this.audit.nodes += 1
    this.audit.nodesWithoutEdge += 1
    this.audit.undecidedNodes += 1
  }

  private recordEdge(event: SearchEdgeRecordedEvent, index: number): void {
    if (this.index.edges.has(event.edgeId)) {
      throw integrity(`edge ${event.edgeId} was recorded twice`)
    }
    const child = this.index.nodes.get(event.childNodeId)
    if (!child) {
      throw integrity(`edge ${event.edgeId} names unregistered child ${event.childNodeId}`)
    }
    this.assertSearching(`edge ${event.edgeId}`)
    if (event.label.length > MAX_LABEL_CHARS) {
      throw integrity(`edge ${event.edgeId} label exceeds ${MAX_LABEL_CHARS} characters`)
    }
    if (event.diffs.length !== event.parents.length) {
      throw integrity(`edge ${event.edgeId} needs one diff per parent`)
    }
    assertUnique(
      event.parents.map((parent) => canonicalString(parent)),
      'parent',
      event.eventId,
    )
    const { operator, attribution, parents } = event
    if ((operator === 'seed') !== (event.proposer === null)) {
      throw integrity(`edge ${event.edgeId}: exactly the seed edge has no proposer`)
    }
    if (operator === 'seed' && (parents.length > 0 || attribution === 'unknown')) {
      throw integrity(`seed edge ${event.edgeId} must have no parents and a known attribution`)
    }
    if (attribution === 'unknown' && parents.length > 0) {
      throw integrity(`edge ${event.edgeId} has unknown attribution but names parents`)
    }
    if (operator !== 'seed' && attribution !== 'unknown' && parents.length === 0) {
      throw integrity(`${operator} edge ${event.edgeId} names no parent`)
    }
    if (operator === 'merge' && attribution !== 'unknown' && parents.length < 2) {
      throw integrity(`merge edge ${event.edgeId} needs at least two parents`)
    }
    const operationId = event.proposer?.operationId ?? null
    if (operationId !== null && !this.index.operations.has(operationId)) {
      throw integrity(`edge ${event.edgeId} names operation ${operationId}, which never started`)
    }
    // A node's first edge fixes its lineage, so its parents were registered
    // before it and the lineage is acyclic. A later edge is a re-proposal:
    // the proposer produced the node's artifact again. Proposers return their
    // parent unchanged and revert edits, so a re-proposal may come from any
    // node the search holds, the node itself included; a parent registered at
    // or after the node is counted but never becomes lineage.
    const reproposal = child.edgeIds.length > 0
    const inSearch: NodeRecord[] = []
    const later = new Set<string>()
    for (const parent of parents) {
      if (parent.searchId !== this.searchId) {
        const from = this.header!.derivedFrom
        if (
          operator !== 'derive' ||
          parents.length !== 1 ||
          !from ||
          from.searchId !== parent.searchId ||
          from.nodeId !== parent.nodeId
        ) {
          throw integrity(
            `edge ${event.edgeId} names a parent in search ${parent.searchId}; only a derive edge matching derivedFrom may`,
          )
        }
        continue
      }
      if (operator === 'derive') {
        throw integrity(`derive edge ${event.edgeId} must name the parent in derivedFrom`)
      }
      const record = this.index.nodes.get(parent.nodeId)
      if (!record) {
        throw integrity(`edge ${event.edgeId} names unregistered parent ${parent.nodeId}`)
      }
      if (record.ordinal >= child.ordinal && !reproposal) {
        throw integrity(
          `edge ${event.edgeId}: parent ${parent.nodeId} registered after child ${child.event.nodeId}`,
        )
      }
      if (record.edgeIds.length === 0) {
        throw integrity(`edge ${event.edgeId}: parent ${parent.nodeId} has no edge of its own yet`)
      }
      if (record.decisions.at(-1)?.decision.status === 'invalid') {
        throw integrity(
          `edge ${event.edgeId}: parent ${parent.nodeId} was decided invalid, and an invalid node never becomes a parent`,
        )
      }
      if (record.ordinal >= child.ordinal) later.add(parent.nodeId)
      else inSearch.push(record)
    }

    if (!reproposal) {
      const primary = inSearch[0]
      child.primaryParentId = primary?.event.nodeId ?? null
      child.depth =
        operator === 'seed' || operator === 'derive'
          ? 0
          : primary && primary.depth !== null
            ? primary.depth + 1
            : null
      this.audit.nodesWithoutEdge -= 1
    } else {
      this.audit.edges.reproposals += 1
    }
    child.edgeIds.push(event.edgeId)
    for (const parent of parents) {
      const key = canonicalString(parent)
      if (later.has(parent.nodeId) || child.parentKeys.has(key)) continue
      child.parentKeys.add(key)
      child.parents.push(parent)
    }
    for (const parent of inSearch) {
      if (!parent.children.includes(child.event.nodeId)) parent.children.push(child.event.nodeId)
    }
    child.updatedSequence = index
    this.index.edges.set(event.edgeId, event)
    this.index.edgeOrder.push(event.edgeId)
    this.audit.edges[attribution] += 1
  }

  private allocateCell(event: SearchCellAllocatedEvent, index: number): void {
    const expected = searchCellId(this.searchId, event.nodeId, event.taskId, event.split, event.rep)
    if (event.cellId !== expected) {
      throw integrity(`cell ${event.cellId} does not match its coordinates (expected ${expected})`)
    }
    if (this.index.cells.has(event.cellId)) {
      throw integrity(`cell ${event.cellId} was allocated twice`)
    }
    const node = this.index.nodes.get(event.nodeId)
    if (!node) throw integrity(`cell ${event.cellId} names unregistered node ${event.nodeId}`)
    if (node.edgeIds.length === 0) {
      throw integrity(`cell ${event.cellId}: node ${event.nodeId} has no edge yet`)
    }
    const task = this.index.tasks.get(event.taskId)
    if (!task || task.split !== event.split) {
      throw integrity(
        `cell ${event.cellId}: task ${event.taskId} is not in the ${event.split} split`,
      )
    }
    if (task.unitId !== event.unitId) {
      throw integrity(`cell ${event.cellId}: task ${event.taskId} samples unit ${task.unitId}`)
    }
    assertStageSplit(event.cellId, event.stage, event.split, node.ordinal === 0)
    if (event.split === 'test' && node.ordinal !== 0 && !node.finalist) {
      throw integrity(
        `cell ${event.cellId}: the test split is sealed; only the root and finalists run on it`,
      )
    }
    if (event.stage !== 'claim') this.assertSearching(`cell ${event.cellId}`)
    const maxCells = this.header!.budget.maxCells
    if (maxCells !== null && this.audit.cells.allocated + 1 > maxCells) {
      throw integrity(`cell ${event.cellId} exceeds the search's maxCells ${maxCells}`)
    }
    this.spend.admit(
      this.header!.budget,
      event.reservation,
      event.stage === 'claim',
      `cell ${event.cellId}`,
    )
    this.index.cells.set(event.cellId, {
      cellId: event.cellId,
      nodeId: event.nodeId,
      taskId: event.taskId,
      unitId: event.unitId,
      split: event.split,
      rep: event.rep,
      stage: event.stage,
      lane: event.lane,
      reservation: event.reservation,
      attempts: 0,
      lastRunId: null,
      outcome: null,
      outcomeReason: null,
      score: null,
      final: false,
      cancelled: null,
      spentUsd: 0,
      costKnown: true,
      billedUsd: null,
      subscriptionAttempts: 0,
      tokens: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
      tokensKnown: true,
      tokensUnknown: null,
      wallMs: 0,
      wallKnown: true,
      traceId: null,
      judgePlants: null,
      allocatedSequence: index,
      updatedSequence: index,
    })
    node.cellIds.push(event.cellId)
    node.updatedSequence = index
    this.audit.cells.allocated += 1
    this.audit.cells.open += 1
    this.audit.spend.openReservationUsd += event.reservation?.usd ?? 0
    if (event.stage === 'claim') {
      this.spend.drawClaim(event.reservation)
      this.claimCells += 1
    }
  }

  private settleCell(event: SearchCellSettledEvent, index: number): void {
    const cell = this.index.cells.get(event.cellId)
    if (!cell) throw integrity(`attempt ${event.eventId} names unallocated cell ${event.cellId}`)
    if (cell.cancelled) throw integrity(`cell ${event.cellId} was settled after it was cancelled`)
    if (cell.final) {
      throw integrity(
        `cell ${event.cellId} was attempted again after a final ${cell.outcome} outcome; only a retryable error admits another attempt`,
      )
    }
    if (event.attempt !== cell.attempts + 1) {
      throw integrity(
        `cell ${event.cellId} attempt ${event.attempt} is not contiguous (expected ${cell.attempts + 1})`,
      )
    }
    const runId = searchCellRunId({ cellId: event.cellId, attempt: event.attempt })
    if (event.runId !== runId) {
      throw integrity(`cell ${event.cellId} attempt ${event.attempt} must have runId ${runId}`)
    }
    const node = this.index.nodes.get(cell.nodeId)!
    const declared = new Set(node.event.surfaces.map((surface) => surface.surfaceId))
    assertUnique(
      event.surfaceEvidence.map((evidence) => evidence.surfaceId),
      'surface evidence',
      event.eventId,
    )
    for (const evidence of event.surfaceEvidence) {
      if (!declared.has(evidence.surfaceId)) {
        throw integrity(
          `attempt ${event.eventId} reports surface ${evidence.surfaceId}, which node ${cell.nodeId} does not declare`,
        )
      }
    }
    if (event.artifacts.filter((artifact) => artifact.role === 'run-record').length > 1) {
      throw integrity(`attempt ${event.eventId} binds more than one RunRecord`)
    }

    const before = reservationParts(cell)
    const cost = this.spend.book(event.accounting)
    const priorBilledUsd = cell.attempts === 0 ? 0 : cell.billedUsd
    cell.billedUsd =
      priorBilledUsd !== null && cost.billedUsd !== null ? priorBilledUsd + cost.billedUsd : null
    if (cell.attempts === 0) {
      this.audit.cells.settled += 1
      this.audit.cells.open -= 1
      if (cell.reservation === null) this.audit.spend.unreservedCells += 1
    }
    if (cost.unknown && cell.costKnown) {
      cell.costKnown = false
      this.audit.spend.unknownCostCells += 1
      node.spend.unknownCostCells += 1
    }
    if (cost.subscription) cell.subscriptionAttempts += 1
    const tokens = event.accounting.tokens
    if (tokens.status === 'known') {
      cell.tokens.inputTokens += tokens.inputTokens
      cell.tokens.outputTokens += tokens.outputTokens
      cell.tokens.cachedTokens += tokens.cachedTokens
    } else {
      cell.tokensKnown = false
      cell.tokensUnknown = { cause: tokens.cause ?? null, reason: tokens.reason }
      // A partial count is part of the floor the cell's sum already is once one attempt did not report.
      if (tokens.lowerBound !== undefined) {
        cell.tokens.inputTokens += tokens.lowerBound.inputTokens
        cell.tokens.outputTokens += tokens.lowerBound.outputTokens
        cell.tokens.cachedTokens += tokens.lowerBound.cachedTokens
      }
    }
    if (event.wallMs === null) cell.wallKnown = false
    else cell.wallMs += event.wallMs
    cell.attempts = event.attempt
    cell.lastRunId = runId
    cell.outcome = event.outcome.status
    cell.outcomeReason =
      event.outcome.status === 'failed'
        ? { code: event.outcome.failure.code, message: event.outcome.failure.message }
        : event.outcome.status === 'errored'
          ? { code: event.outcome.error.code, message: event.outcome.error.message }
          : null
    const charge = event.accounting.cost
    if (charge.listPrice || cell.chargedUsd !== undefined) {
      const charged = charge.status === 'known' ? charge.usd : charge.knownLowerBoundUsd
      cell.chargedUsd = (cell.chargedUsd ?? cell.spentUsd) + charged
    }
    if (charge.listPrice) cell.listPriceUsd = (cell.listPriceUsd ?? 0) + charge.listPrice.usd
    cell.spentUsd += cost.usd
    cell.updatedSequence = index
    if ('traceId' in event.traceRef) cell.traceId = event.traceRef.traceId
    if (event.outcome.status === 'errored') {
      cell.final = !event.outcome.error.retryable
    } else {
      cell.final = true
      cell.score = event.outcome.score
      cell.judgePlants = event.outcome.judgePlants ?? null
      node.scoredCells += 1
    }
    this.spend.shiftHolds(cell, before)

    if (cost.unknown) node.spend.floorUsd += cost.usd
    else node.spend.knownUsd += cost.usd
    const boxMinutes = event.boxMinutes ?? 0
    node.spend.boxMinutes += boxMinutes
    this.audit.spend.boxMinutes += boxMinutes
    node.updatedSequence = index
    this.audit.attempts += 1
    this.audit.outcomes[event.outcome.status] += 1
  }

  private cancelCell(event: SearchCellCancelledEvent, index: number): void {
    const cell = this.index.cells.get(event.cellId)
    if (!cell)
      throw integrity(`cancellation ${event.eventId} names unallocated cell ${event.cellId}`)
    if (cell.cancelled) throw integrity(`cell ${event.cellId} was cancelled twice`)
    if (cell.final) throw integrity(`cell ${event.cellId} was cancelled after a final outcome`)
    const before = reservationParts(cell)
    cell.cancelled = event.reason
    cell.updatedSequence = index
    this.spend.shiftHolds(cell, before)
    if (cell.attempts === 0) {
      this.audit.cells.cancelled += 1
      this.audit.cells.open -= 1
    }
    this.index.nodes.get(cell.nodeId)!.updatedSequence = index
  }

  private decideNode(event: SearchNodeDecidedEvent, index: number): void {
    const node = this.index.nodes.get(event.nodeId)
    if (!node) throw integrity(`decision ${event.eventId} names unregistered node ${event.nodeId}`)
    if (node.edgeIds.length === 0) {
      throw integrity(`decision ${event.eventId}: node ${event.nodeId} has no edge yet`)
    }
    const status = event.decision.status
    if (status === 'finalist' && !this.finalists.has(event.nodeId)) {
      if (node.ordinal === 0) {
        throw integrity(`the root ${event.nodeId} is the claim's control and cannot be a finalist`)
      }
      if (this.claimCells > 0) {
        throw integrity(
          `node ${event.nodeId} was decided finalist after a claim cell ran; the finalists are fixed before the test`,
        )
      }
      if (this.finalists.size >= this.claimForm.maxFinalists) {
        throw integrity(
          `node ${event.nodeId} would be finalist ${this.finalists.size + 1}; at most ${this.claimForm.maxFinalists} are allowed`,
        )
      }
      this.finalists.add(event.nodeId)
    }
    if (status === 'selected') {
      if (this.selectedNodeId !== null && this.selectedNodeId !== event.nodeId) {
        throw integrity(
          `node ${event.nodeId} was selected while ${this.selectedNodeId} is still selected`,
        )
      }
      if (node.scoredCells === 0) {
        throw integrity(`node ${event.nodeId} cannot be selected without a scored cell`)
      }
    }
    const previous = node.decisions.at(-1)?.decision.status ?? null
    const wasUndecided = previous === null || previous === 'advanced'
    const isUndecided = status === 'advanced'
    this.audit.undecidedNodes += (isUndecided ? 1 : 0) - (wasUndecided ? 1 : 0)
    if (previous === 'selected' && status !== 'selected') this.selectedNodeId = null
    if (status === 'selected') this.selectedNodeId = event.nodeId
    if (status === 'finalist') node.finalist = true
    node.decisions.push({
      sequence: index,
      decision: event.decision,
      basis: event.basis,
      rule: event.rule,
      reason: event.reason,
    })
    node.updatedSequence = index
    this.audit.selectedNodeId = this.selectedNodeId
  }

  private close(event: SearchClosedEvent): void {
    const reasons = this.incompleteReasons()
    if (reasons.length > 0) {
      throw integrity(`search-closed while incomplete: ${reasons.join('; ')}`)
    }
    if (event.claim) this.checkClaim(event.claim)
    this.closed = event
    this.audit.status = 'closed'
    this.audit.closeReason = event.reason
    // Nothing runs after the close, so every hold is released.
    this.audit.spend.openReservationUsd = 0
  }

  private checkClaim(claim: SearchClaim): void {
    const named = claim.finalists.map((finalist) => finalist.nodeId)
    assertUnique(named, 'claim finalist', 'search-closed')
    for (const nodeId of named) {
      if (!this.finalists.has(nodeId)) {
        throw integrity(`claim finalist ${nodeId} was never decided finalist`)
      }
    }
    // Every finalist stays in the family the confidence is divided among, so
    // a finalist that lost cannot be dropped to relax the correction.
    for (const nodeId of this.finalists) {
      if (!named.includes(nodeId)) {
        throw integrity(`finalist ${nodeId} is missing from the claim`)
      }
    }
    const root = this.index.nodeOrder[0] ?? null
    // The family comes from the header, the finalists and the contrasts the
    // claim declares deciding, never from the contrasts it chose to record.
    const k = named.length
    const deciding = claim.deciding ?? searchClaimDecidingAll(this.claimForm, k)
    if (
      deciding.finalists > k ||
      (deciding.pairwise && !(this.claimForm.pairwise && k >= 2)) ||
      (deciding.set && searchClaimSetSize(this.claimForm, k) === 0)
    ) {
      throw integrity(
        `the claim decides ${deciding.finalists} finalists${deciding.pairwise ? ', the pairs' : ''}${deciding.set ? ', the set' : ''}; ${k} finalists under this header cannot make those contrasts`,
      )
    }
    const family = searchClaimFamily(this.claimForm, k, deciding)
    if (claim.family !== undefined && claim.family !== family) {
      throw integrity(
        `the claim divides its confidence among ${claim.family} decisions; ${k} finalists deciding as the claim declares make ${family}`,
      )
    }
    const perTest = bonferroniConfidence(claim.confidence, family)
    const atFamilyConfidence = (subject: string, test: SearchClaimTest | null): void => {
      if (test && Math.abs(test.confidence - perTest) > 1e-12) {
        throw integrity(
          `${subject} is tested at confidence ${test.confidence}; ${family} decisions at family-wise ${claim.confidence} need ${perTest}`,
        )
      }
    }
    const decides = (test: SearchClaimTest | null): boolean =>
      test !== null && test.form !== 'estimate'
    // A test's form follows the declared deciding set, so an estimate cannot
    // be relabelled a decision after the test data are in.
    const formOf = (subject: string, test: SearchClaimTest | null, decided: boolean): void => {
      if (claim.deciding && test !== null && decides(test) !== decided) {
        throw integrity(
          `${subject} is ${decides(test) ? 'a decision' : 'an estimate'}, but the claim declares it ${decided ? 'deciding' : 'an estimate'}`,
        )
      }
    }
    for (const [rank, finalist] of claim.finalists.entries()) {
      const { estimate, test } = finalist
      formOf(`the test of claim finalist ${finalist.nodeId}`, test, rank < deciding.finalists)
      if (estimate && (estimate.against !== root || estimate.split !== 'test')) {
        throw integrity(
          `claim finalist ${finalist.nodeId} is estimated against something other than the root on test`,
        )
      }
      atFamilyConfidence(`claim finalist ${finalist.nodeId}`, test)
      if (finalist.promote && test === null) {
        throw integrity(`claim finalist ${finalist.nodeId} is promoted without a test`)
      }
      if (finalist.promote && !decides(test)) {
        throw integrity(`claim finalist ${finalist.nodeId} is promoted from an estimate`)
      }
    }
    this.checkContrasts(claim, named, root, atFamilyConfidence, decides, deciding, formOf)
    if (claim.selected !== this.selectedNodeId) {
      throw integrity(
        `the claim selects ${claim.selected ?? 'nothing'} but the selected node is ${this.selectedNodeId ?? 'none'}`,
      )
    }
    if (claim.decision === 'ship') {
      const shipped = claim.finalists.find((finalist) => finalist.nodeId === claim.selected)
      if (claim.selected === null || claim.selected === root || !shipped?.promote) {
        throw integrity('a ship claim must select a finalist that the paired test promoted')
      }
      if (claim.form === 'estimate') {
        throw integrity('a claim that reports estimates decides nothing and cannot ship')
      }
      if (!this.header!.splits.heldOutUnits) {
        throw integrity('a ship claim needs test units held out from train and selection')
      }
      if ('unknown' in this.header!.objective.judge) {
        throw integrity(
          "a ship claim needs a pinned judge; with an unknown judge a resumed search could mix two judges' verdicts",
        )
      }
      // The units the claim decides on, by the rule the claim uses: under a
      // primary grading set, the other units are reported and need no score.
      const decidingUnits = searchClaimDecidingUnits(this.header!, this.claimForm)
      for (const nodeId of [root!, claim.selected]) {
        const scored = new Set(this.index.scoredCells(nodeId, 'test').map((cell) => cell.unitId))
        const missing = decidingUnits.filter((unit) => !scored.has(unit))
        if (missing.length > 0) {
          throw integrity(
            `a ship claim needs every deciding test unit scored by the root and the finalist; ${nodeId} has none on ${missing.join(', ')}`,
          )
        }
      }
      this.checkJudgeError(claim, root!, claim.selected)
    } else if (claim.selected !== null && claim.selected !== root) {
      throw integrity(`a ${claim.decision} claim keeps the root; it cannot select another node`)
    }
    if (claim.decision === 'test-cannot-resolve') {
      for (const cell of this.index.cells.values()) {
        if (cell.split === 'test' && cell.attempts > 0) {
          throw integrity('a test-cannot-resolve claim spends nothing on test cells')
        }
      }
    }
  }

  /** The pairwise and set contrasts name finalists, sit at the family's
   * confidence, decide only from a decision-form test, and are all present
   * once a test ran, so a contrast that lost cannot be left out. */
  private checkContrasts(
    claim: SearchClaim,
    named: readonly string[],
    root: string | null,
    atFamilyConfidence: (subject: string, test: SearchClaimTest | null) => void,
    decides: (test: SearchClaimTest | null) => boolean,
    deciding: { pairwise: boolean; set: boolean },
    formOf: (subject: string, test: SearchClaimTest | null, decided: boolean) => void,
  ): void {
    const contrasts = claim.contrasts ?? []
    let pairs = 0
    let sets = 0
    for (const contrast of contrasts) {
      const subject =
        contrast.kind === 'pairwise'
          ? `the contrast of ${contrast.nodeId} against ${contrast.against}`
          : `the set contrast of ${contrast.nodes.join(', ')}`
      atFamilyConfidence(subject, contrast.test)
      formOf(
        subject,
        contrast.test,
        contrast.kind === 'pairwise' ? deciding.pairwise : deciding.set,
      )
      if (contrast.kind === 'pairwise') {
        pairs += 1
        if (!this.claimForm.pairwise) {
          throw integrity(`${subject} is recorded, but the header registers no pairwise contrast`)
        }
        if (
          contrast.nodeId === contrast.against ||
          !named.includes(contrast.nodeId) ||
          !named.includes(contrast.against)
        ) {
          throw integrity(`${subject} must compare two different finalists`)
        }
        if (
          contrast.better !== null &&
          (!decides(contrast.test) ||
            (contrast.better !== contrast.nodeId && contrast.better !== contrast.against))
        ) {
          throw integrity(`${subject} favours a node without a deciding test of the two`)
        }
      } else {
        sets += 1
        const size = searchClaimSetSize(this.claimForm, named.length)
        if (
          contrast.against !== root ||
          canonicalString(contrast.nodes) !== canonicalString(named.slice(0, size))
        ) {
          throw integrity(
            `${subject} must compare the first ${size} finalists against the root, as the header registers`,
          )
        }
        if (contrast.promote && !decides(contrast.test)) {
          throw integrity(`${subject} is promoted without a deciding test`)
        }
      }
    }
    if (!claim.finalists.some((finalist) => finalist.test !== null)) return
    const k = named.length
    const expectedPairs = this.claimForm.pairwise ? (k * (k - 1)) / 2 : 0
    const expectedSets = searchClaimSetSize(this.claimForm, k) > 0 ? 1 : 0
    if (pairs !== expectedPairs || sets !== expectedSets) {
      throw integrity(
        `the claim records ${pairs} pairwise and ${sets} set contrasts; ${k} finalists under this header make ${expectedPairs} and ${expectedSets}`,
      )
    }
  }

  /** Under a registered bound, a shipped claim records the judge error the
   * ledger's cells hold for the root and the finalist, and that error does
   * not block the ship by the rule the claim itself applies. */
  private checkJudgeError(claim: SearchClaim, root: string, finalist: string): void {
    if (this.claimForm.judgeError === null) return
    const measured = [root, finalist].map((nodeId) =>
      searchJudgeError(this.claimForm, nodeId, this.testPlantRecords(nodeId)),
    )
    for (const entry of measured) {
      const recorded = claim.judgeError?.find((candidate) => candidate.nodeId === entry.nodeId)
      if (canonicalString(recorded ?? null) !== canonicalString(entry)) {
        throw integrity(
          `a ship claim under a judge-error bound records the judge error the ledger holds for ${entry.nodeId}; it does not`,
        )
      }
    }
    const blockers = searchJudgeErrorBlockers(this.claimForm, measured, root, finalist)
    if (blockers.length > 0) {
      throw integrity(
        `a ship claim needs its judge within the registered bound: ${blockers.join('; ')}`,
      )
    }
  }

  /** The plant records of a node's scored test cells, in cell order. */
  private testPlantRecords(nodeId: string): JudgePlantRecord[] {
    const node = this.index.nodes.get(nodeId)
    if (!node) return []
    return node.cellIds.flatMap((cellId) => {
      const cell = this.index.cells.get(cellId)!
      return cell.split === 'test' && cell.judgePlants !== null ? [cell.judgePlants] : []
    })
  }

  /** Once the first finalist is decided, the search only runs its claim:
   * nothing new is proposed, registered or allocated outside the test. */
  private assertSearching(subject: string): void {
    if (this.finalists.size > 0 || this.claimCells > 0) {
      throw integrity(
        `${subject} follows the start of the claim; the search stopped when its finalists were decided`,
      )
    }
  }

  /** @internal */
  incompleteReasons(): string[] {
    const reasons: string[] = []
    if (!this.header) reasons.push('search-opened is missing')
    if (this.audit.cells.open > 0)
      reasons.push(count(this.audit.cells.open, 'cell', 'has no outcome'))
    if (this.audit.operations.open > 0) {
      reasons.push(count(this.audit.operations.open, 'operation', 'is unrecorded'))
    }
    if (this.audit.nodesWithoutEdge > 0) {
      reasons.push(count(this.audit.nodesWithoutEdge, 'node', 'has no edge'))
    }
    if (this.audit.undecidedNodes > 0) {
      reasons.push(count(this.audit.undecidedNodes, 'node', 'has no terminal decision'))
    }
    return reasons
  }

  /** @internal What a `SearchStateView` copies at construction: the header,
   * close, head and last timestamp, a snapshot of the audit, and the budget room. */
  readPosition(): {
    header: SearchOpenedEvent | null
    closed: SearchClosedEvent | null
    head: { sequence: number; entryHash: SearchLedgerHash } | null
    lastOccurredAt: string | null
    audit: SearchAudit
    cost: SearchCostAccounting
    tokens: SearchTokenAccounting
    budget: { headroomUsd: number | null; claimReserveUsd: number }
  } {
    const audit = this.audit
    return {
      header: this.header,
      closed: this.closed,
      head: this.head,
      lastOccurredAt: this.lastOccurredAtText,
      audit: {
        ...audit,
        edges: { ...audit.edges },
        cells: { ...audit.cells },
        outcomes: { ...audit.outcomes },
        operations: { ...audit.operations },
        spend: { ...audit.spend },
        tokens: { ...audit.tokens },
      },
      cost: this.spend.costs.total(),
      tokens: this.spend.tokenAccounting(),
      budget: this.spend.room(this.header?.budget),
    }
  }
}

function count(value: number, noun: string, predicate: string): string {
  const verb = predicate.replace(/^(has|is) /, (word) =>
    value === 1 ? word : word === 'has ' ? 'have ' : 'are ',
  )
  return `${value} ${value === 1 ? noun : `${noun}s`} ${verb}`
}
