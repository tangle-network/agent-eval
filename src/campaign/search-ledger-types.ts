import type { AgentProfileDiff } from '@tangle-network/agent-interface'
import type { EvaluationClaim } from '../experiment/claim'
import type { LedgerHash } from '../ledger-core'
import type { JudgePlantRate, JudgePlantRecord } from '../meta-eval/plants'

/**
 * Schema tag every search-ledger entry carries. A ledger written under another
 * tag, such as the retired `tangle.search-ledger.v1` candidate-slot format, is
 * refused with its tag named; it is never translated.
 */
export const SEARCH_LEDGER_SCHEMA = 'tangle.search-ledger.2026-09' as const

export type SearchLedgerHash = LedgerHash

export type SearchSurfaceKind =
  | 'prompt'
  | 'tool-contract'
  | 'runtime-config'
  | 'memory'
  | 'knowledge'
  | 'agent-profile'
  | 'code'
  | 'deployment'

/** What a search's nodes are: a mutable agent surface, or an output artifact. */
export type SearchArtifactKind = SearchSurfaceKind | 'output'

/** Content-addressed artifact or receipt. Mutable paths are locators only; the
 * digest and byte length bind the exact bytes. */
export interface SearchArtifactRef {
  role: string
  uri: string
  sha256: SearchLedgerHash
  byteLength: number
}

/** Repository, dataset, or package source pinned to an immutable commit or
 * content digest. Branches, tags, and bare package versions are rejected. */
export interface SearchSourceRef {
  uri: string
  revision: string
}

/** A fact the producer does not have, with the reason. Unknown is never 0. */
export interface SearchUnknown {
  unknown: string
}

/** The model an attempt ran: an immutable snapshot, or a moving alias whose
 * served snapshot the producer could not observe. */
export type SearchModelIdentity =
  | { provider: string; snapshot: string }
  | { provider: string; alias: string; unknown: string }

export interface SearchCandidateSurface {
  surfaceId: string
  kind: SearchSurfaceKind
  artifact: SearchArtifactRef
}

export type SearchOperationKind =
  | 'candidate-generation'
  | 'analysis'
  | 'selection'
  | 'judge'
  | 'other'

/** train is the proposer's feedback, selection is private to the policy and
 * allocator, and test is sealed for the claim. */
export type SearchSplit = 'train' | 'selection' | 'test'

export interface SearchTask {
  taskId: string
  /** The claim's independent unit this task samples. Repeats and sibling
   * tasks of one unit average inside it before any statistic. */
  unitId: string
  source: SearchSourceRef
}

export interface SearchSplitTasks {
  /** `hashCanonical` of `tasks` in taskId order. */
  taskSetDigest: SearchLedgerHash
  tasks: SearchTask[]
}

export interface SearchSplits {
  train: SearchSplitTasks
  selection: SearchSplitTasks
  test: SearchSplitTasks
  /**
   * True when no test unit is a train or selection unit. A search that ran
   * with shared units records false, and then its claim cannot ship: a test
   * run of a seen unit measures a fresh run of a seen task, not an
   * improvement on unseen ones.
   */
  heldOutUnits: boolean
}

export interface SearchBudget {
  /** Hard dollar cap on committed spend plus open reservations; null = none declared. */
  maxUsd: number | null
  maxCells: number | null
  maxNodes: number | null
  /** ISO time after which the policy stops expanding. */
  deadline: string | null
  maxConcurrency: number | null
  /** Held back at start for the root's and finalists' test cells. */
  reservedClaimUsd: number
}

/** Where a cell ran relative to the search's decisions. */
export type SearchCellStage = 'root' | 'train' | 'screen' | 'rung' | 'claim' | 'external'

export type SearchEdgeOperator = 'seed' | 'draft' | 'improve' | 'debug' | 'merge' | 'derive'

/**
 * How an edge's parents are known. `explicit`: the proposer that created the
 * child emitted the edge. `correlated`: an importer joined an optimizer's own
 * parent record by content digest. `unknown`: no parent record exists, and the
 * edge has no parents. Nothing is inferred from timing or order.
 */
export type SearchEdgeAttribution = 'explicit' | 'correlated' | 'unknown'

export type SearchProposerKind = NonNullable<AgentProfileDiff['source']>['kind']

export interface SearchProposer {
  kind: SearchProposerKind
  name: string
  /** The candidate-generation operation that produced the child, when one was recorded. */
  operationId: string | null
  source: SearchSourceRef
}

export interface SearchNodeRef {
  searchId: string
  nodeId: string
}

/** Dollars held for a cell or operation before it runs. `hard`: the lane
 * enforces the maximum. `estimate`: the lane cannot, and overshoot is recorded. */
export interface SearchReservation {
  kind: 'hard' | 'estimate'
  usd: number
}

/** The tokens an attempt reported, in the ledger's three counters. */
export interface SearchTokenCounts {
  inputTokens: number
  outputTokens: number
  cachedTokens: number
}

/**
 * Why an attempt's tokens are unknown. Each is a different fact, and none is zero.
 * - `not-recorded`: the attempt ran and the record that should hold its count holds none.
 * - `partial`: part of the attempt reported; `lowerBound` is the part that did, and the rest did not.
 * - `not-measurable`: the harness or route the attempt ran on reports no token counts at all.
 */
export type SearchTokenUnknownCause = 'not-recorded' | 'partial' | 'not-measurable'

export type SearchTokenAccounting =
  | ({ status: 'known' } & SearchTokenCounts)
  | {
      status: 'unknown'
      reason: string
      /** Absent on ledgers written before the cause was recorded; read it as unclassified. */
      cause?: SearchTokenUnknownCause
      /** The counts the attempt did report: required for `partial`, absent otherwise. */
      lowerBound?: SearchTokenCounts
    }

export type SearchCostAccounting = {
  /** API-equivalent value of subscription work at the cited price schedules.
   * Kept separate from the per-call dollar charge. Absent on unmetered seats. */
  listPrice?: { usd: number; basis: SearchSourceRef[] }
} & (
  | {
      status: 'known'
      usd: number
      /**
       * A subscription has zero incremental charge in `usd`. When usage was metered,
       * `listPrice` records the seat work's value at the identified tariff.
       */
      source: 'provider' | 'pricing-table' | 'free' | 'subscription' | 'combined'
    }
  | {
      status: 'unknown'
      /** Proven part of the spend; the total may be higher. */
      knownLowerBoundUsd: number
      reason: string
    }
)

export interface SearchAttemptAccounting {
  tokens: SearchTokenAccounting
  cost: SearchCostAccounting
}

export interface SearchFailureReason {
  code: string
  message: string
}

/**
 * `failed` is the agent's defect and carries a score; `errored` is the
 * environment's fault, carries none, and may be retried.
 *
 * `judgePlants` is what the cell's judge did with the calibration plants it
 * graded beside the real output (`gradeWithPlants`, `plantedJudge`). Absent:
 * the judge was not measured in this cell, which is not a judge without error.
 */
export type SearchTaskOutcome =
  | {
      status: 'passed'
      score: number
      metrics: Record<string, number>
      judgePlants?: JudgePlantRecord
    }
  | {
      status: 'failed'
      score: number
      metrics: Record<string, number>
      failure: SearchFailureReason
      judgePlants?: JudgePlantRecord
    }
  | {
      status: 'errored'
      metrics: Record<string, number>
      error: SearchFailureReason & { retryable: boolean }
    }

export type SearchSurfaceEffect =
  | {
      status: 'measured'
      metric: string
      baselineValue: number
      candidateValue: number
      delta: number
    }
  | {
      status: 'not-measured'
      reason: string
    }

/** Per-attempt proof that a declared node surface did or did not fire. A
 * surface without evidence is unobserved, not fired. */
export interface SearchSurfaceEvidence {
  surfaceId: string
  fired: boolean
  firingCount: number
  effect: SearchSurfaceEffect
  evidence: SearchArtifactRef[]
}

export type SearchTraceRef =
  | {
      traceId: string
      execRunId: string | null
      spansWritten: number | null
      spansDropped: number | null
    }
  | SearchUnknown

export interface SearchExecutionIdentity {
  model: SearchModelIdentity
  /** Exact served snapshots when an attempt used multiple models. */
  servedModels?: string[]
  agent: SearchSourceRef
  benchmark: SearchSourceRef
}

export type SearchEstimateMethod = 'none' | 'insufficient' | 'descriptive' | 'bootstrap'

/**
 * A paired contrast of one node against another on shared units. `none` below
 * 2 pairs, `insufficient` below 6, `descriptive` below 20, `bootstrap` from 20.
 * `estimateNode` computes it; the ledger records the estimate a decision used.
 */
export interface NodeEstimate {
  against: string
  split: SearchSplit
  /** Units the node scored on the split. */
  units: number
  /** Units both nodes scored: the paired sample. */
  pairs: number
  /** Mean per-unit difference, node minus `against`, in the metric's units.
   * Null for `none`. */
  delta: number | null
  /** Bootstrap interval on `delta`: spread for `descriptive`, decision grade
   * for `bootstrap`. Null for `none`, `insufficient` and an indeterminate sample. */
  interval: [number, number] | null
  method: SearchEstimateMethod
  /** Exact one-sided sign-test p toward improvement; `descriptive` only. */
  exactSignP: number | null
  /** Every paired delta is equal, so an interval would have zero width and
   * carries no evidence either way. */
  indeterminate: boolean
  /** Digest of the cells read, which also seeds the bootstrap. */
  cellSetDigest: SearchLedgerHash
  estimator: SearchSourceRef
}

export type SearchNodeDecision =
  | { status: 'advanced'; rung: number }
  | { status: 'pruned' }
  | { status: 'invalid' }
  | { status: 'finalist' }
  | { status: 'selected' }
  | { status: 'rejected' }

export type SearchNodeStatus = SearchNodeDecision['status']

export type SearchCloseReason =
  | 'budget'
  | 'deadline'
  | 'max-nodes'
  | 'patience'
  | 'converged'
  | 'aborted'

export type SearchCancelReason = 'pruned' | 'budget' | 'deadline' | 'aborted'

/** How the claim's paired decision reads per-unit test means, fixed before any
 * test cell runs. `binary`: every unit mean is 0 or `scale` (a pass rate).
 * `continuous`: any other score. */
export type SearchClaimEstimator = { kind: 'continuous' } | { kind: 'binary'; scale: number }

/**
 * What the claim reads from each test unit, fixed in the header before any
 * cell runs.
 *
 * - `score`: the unit's mean score.
 * - `repeated`: the unit's mean score over its runs, when it has at least
 *   `minReps` and every one is scored. Runs average inside the unit and the
 *   paired test reads whole units, so repeats of one unit never count as
 *   independent units.
 * - `cost-to-first-correct`: what the node spent on the unit's runs, in run
 *   order, up to its first correct answer. A run is correct when its score is
 *   at `correctAt` or better in the objective's direction, and a run past
 *   `capPerCell` is cut at the cap without an answer. A unit with no correct
 *   run is censored at the horizon every node shares, its runs times
 *   `capPerCell`, or after every correct answer when no cap is named: never
 *   at what the node spent failing. Nodes are compared by which reached a
 *   correct answer more cheaply on each unit, finalists are chosen on the
 *   same reading of the selection split, and `minimumEffect` is the net
 *   share of units the test must resolve.
 */
export type SearchClaimOutcome =
  | { kind: 'score' }
  | { kind: 'repeated'; minReps: number }
  | {
      kind: 'cost-to-first-correct'
      correctAt: number
      /** `usd`: every attempt's cost is a known dollar figure. `tokens`:
       * input, cached and output tokens, known for every attempt. */
      meter: 'usd' | 'tokens'
      /** Absent: a run is never cut. */
      capPerCell?: number
      minimumEffect: number
    }

/**
 * The claim's named settings. A header without them tests up to 3 finalists
 * against the root on unit mean scores, with no bound on judge error. One
 * thing differs from the claim made before these settings existed: see
 * `onUnresolvable`.
 */
export interface SearchClaimForm {
  /** Finalists the claim may test. Default 3. */
  maxFinalists?: number
  /** Contrasts beyond each finalist against the root. Default: none. */
  contrasts?: {
    /** Every pair of finalists against each other, in both directions. */
    pairwise?: boolean
    /** The best `topK` finalists as one set, their per-unit mean against the
     * root. Tested when at least 2 finalists go to test. */
    topK?: number
  }
  /**
   * What the claim does with a contrast that cannot reach its planned power.
   * `estimate`: the test cells run and the claim reports the paired effect
   * with its interval, labelled an estimate, and decides nothing from it.
   * `refuse`: the claim closes `test-cannot-resolve` and spends nothing on
   * test cells, which is what every claim did before this setting.
   *
   * Default `estimate`, except in a search that reserved sealed final
   * evidence (`finalEvidence` in the header), where it is `refuse`: an
   * estimate exposes the reserved units, and they are spent for good only
   * when the header asks for it by name.
   */
  onUnresolvable?: 'estimate' | 'refuse'
  /** Default `score`. */
  outcome?: SearchClaimOutcome
  /**
   * The judge error a shipped claim tolerates, measured per node on calibration
   * items graded beside the real outputs of its test cells, by the rule that
   * admits an evaluator (`EvaluatorAdmissionPolicy`, whose field names these
   * are). A claim ships only when, for the root and for the finalist, the
   * exact upper bound of every bounded rate over distinct calibration plants is at or
   * under its limit, with calibration plants the judge gave no verdict counted as
   * errors, and both graded the same calibration plant sets. Default: no bound.
   */
  judgeError?: {
    /** Joint confidence of the two error-rate intervals. Default 0.95. */
    confidence?: number
    /** Largest share of known-wrong calibration plants the judge may accept. */
    maxFalseAcceptanceRate?: number
    /** Largest share of known-equivalent calibration plants the judge may reject. */
    maxFalseRejectionRate?: number
  }
  /**
   * How each test unit's answer is graded, so results read by grading
   * method. `byUnit` names a method for every test unit. With `primary`, the
   * claim decides on the units whose method it lists and reports the others
   * as estimates. Default: every test unit decides.
   */
  grading?: {
    byUnit: Record<string, string>
    primary?: string[]
  }
}

/**
 * Whether the test split can resolve the claim's minimum effect, checked on
 * selection data before any test cell runs. The power is the claim decision's
 * own promotion rate, simulated at a true improvement of `minimumEffect` with
 * the search's pooled between-unit variance.
 */
export type SearchClaimPower =
  | {
      adequate: boolean
      /** The improvement the test must resolve, in the metric's units. */
      minimumEffect: number
      powerAtMinimumEffect: number
      targetPower: number
      /** Independent test units. */
      units: number
      /** Finalists that go to test. */
      finalists: number
      /** Decisions the family-wise confidence is divided among in the design
       * this power was simulated for. Absent on a claim made before contrasts
       * existed, where it equals `finalists`. */
      family?: number
      /** Between-unit variance of selection improvements over the root, pooled
       * across every node with 2 or more shared units. */
      pooledVariance: number
      estimator: SearchClaimEstimator
    }
  | SearchUnknown

/** A paired test of the claim at its Bonferroni confidence. */
export interface SearchClaimTest {
  /** Test units both sides of the contrast scored. */
  pairs: number
  /** `1 - (1 - claim.confidence) / family`. */
  confidence: number
  /**
   * `score-interval`: Tango's interval on a pass rate or a net share.
   * `student-t`: the Student-t interval on the mean per-unit difference; a
   * decision on it also needs the paired bootstrap of `decidePairedPromotion`
   * to promote. `bootstrap-ci` and `exact-sign` appear on claims made before
   * the Student-t interval was recorded.
   */
  method: 'score-interval' | 'student-t' | 'bootstrap-ci' | 'exact-sign'
  /** Node minus control in the metric's units, like `NodeEstimate.delta`; a
   * `minimize` improvement is negative. Under the cost outcome it is the net
   * share of units the node reached a correct answer more cheaply on. */
  delta: number
  interval: [number, number]
  /**
   * `estimate`: the contrast could not be shown to reach its planned power,
   * so the effect and its interval are reported and nothing is decided from
   * them. Absent on a claim made before forms existed, which is a decision.
   */
  form?: 'decision' | 'estimate'
}

/** A contrast the claim makes beyond one finalist against the root. */
export type SearchClaimContrast =
  | {
      kind: 'pairwise'
      nodeId: string
      against: string
      /** `nodeId` minus `against`. Null when no test unit was scored by both. */
      test: SearchClaimTest | null
      /** The node the two-sided decision favours; null when it favours neither
       * or the contrast is an estimate. */
      better: string | null
    }
  | {
      kind: 'set'
      /** The finalists averaged per unit, best selection mean first. */
      nodes: string[]
      against: string
      test: SearchClaimTest | null
      promote: boolean
    }

/** One kind of calibration plant error of one node's judge, over distinct calibration plants. */
export type SearchClaimPlantRate = JudgePlantRate

/** A node's judge error on the calibration plants graded in its test cells. */
export interface SearchClaimJudgeError {
  nodeId: string
  /** Scored test cells of the node that recorded a calibration plant record. */
  cells: number
  /** The distinct calibration plant sets those cells graded. A bound compares the root
   * with a finalist only when both lists are the same. */
  plantSets: SearchLedgerHash[]
  /** The confidence of each rate's interval. */
  intervalConfidence: number
  /** Known-wrong calibration plants the judge accepted. */
  falseAcceptance: SearchClaimPlantRate
  /** Known-equivalent calibration plants the judge rejected. */
  falseRejection: SearchClaimPlantRate
}

/**
 * Which of a claim's contrasts decide. The plan fixes it from selection data
 * before any test cell runs; every other contrast is an estimate, and only
 * the deciding ones share the family-wise confidence.
 */
export interface SearchClaimDeciding {
  /** How many finalists, best first, are decided against the root. */
  finalists: number
  /** Every pair of finalists is decided, in both directions. */
  pairwise: boolean
  /** The set is decided. */
  set: boolean
}

/** The claim's results on the test units of one grading method. */
export interface SearchClaimGradingStratum {
  method: string
  units: number
  /** Whether the method is in the primary set the claim decides on. */
  primary: boolean
  /** Each finalist against the root on these units alone, as an estimate. */
  finalists: Array<{ nodeId: string; test: SearchClaimTest | null }>
}

export interface SearchClaimFinalist {
  nodeId: string
  /** The node's test estimate against the root, as every view computes it.
   * Null when no test cell ran. */
  estimate: NodeEstimate | null
  /** The deciding test. Null when no test cell ran. */
  test: SearchClaimTest | null
  promote: boolean
}

/**
 * The claim made once, on the sealed test split. `selected` names the node the
 * search keeps: the shipped finalist on `ship`, the root otherwise (null when
 * the root has no scored cell).
 */
export interface SearchClaim {
  /** The claim procedure; its revision digests every rule and parameter. */
  rule: SearchSourceRef
  /** Family-wise confidence across the finalists. */
  confidence: number
  power: SearchClaimPower
  finalists: SearchClaimFinalist[]
  selected: string | null
  decision: 'ship' | 'hold' | 'test-cannot-resolve'
  /** Why the claim reached its decision. */
  reason: string
  /**
   * `estimate`: no finalist's test against the root reached its planned
   * power, so the claim holds the root and reports effects with intervals.
   * Absent on a claim made before forms existed, and on one that ran no
   * test cell.
   */
  form?: 'decision' | 'estimate'
  /** Which contrasts decide. Absent on a claim made before forms existed,
   * where every finalist is decided, and on one that ran no test cell. */
  deciding?: SearchClaimDeciding
  /** Decisions the family-wise confidence is divided among: one per deciding
   * finalist against the root, two per pair of finalists when the pairs
   * decide, one for the set when it decides; 1 when nothing decides. */
  family?: number
  /** How the paired tests read the outcome. */
  estimator?: SearchClaimEstimator
  outcome?: SearchClaimOutcome
  /** The pairwise and set contrasts the header asked for. */
  contrasts?: SearchClaimContrast[]
  /** The power check of each kind of contrast the header registers: in the
   * claim's family when the kind decides, and in that family with it added
   * when it is an estimate. `unknown` also names a registered contrast that
   * was not made, with the reason. */
  contrastPower?: { pairwise?: SearchClaimPower; set?: SearchClaimPower }
  /** The root's and each finalist's judge error, when any recorded calibration plants. */
  judgeError?: SearchClaimJudgeError[]
  /** Results by grading method, when the header names the methods. */
  grading?: SearchClaimGradingStratum[]
  /** Under the cost outcome: how many test units each node left censored. */
  censoring?: Array<{ nodeId: string; units: number; censored: number }>
}

interface SearchLedgerEventBase {
  eventId: string
  occurredAt: string
  artifacts: SearchArtifactRef[]
}

/** First event, once: what is searched, against what, on which tasks, under which budget. */
export interface SearchOpenedEvent extends SearchLedgerEventBase {
  kind: 'search-opened'
  /** The shared reservation that must be present on resume of a protected search. */
  finalEvidence?: { requestId: string; reservationHash: SearchLedgerHash }
  /** What the search improves, for example `vb/coder`. */
  subject: string
  process: { name: string; executionRef: SearchSourceRef }
  artifactKind: SearchArtifactKind
  objective: {
    metric: string
    direction: 'maximize' | 'minimize'
    judge: SearchSourceRef | SearchUnknown
    claim: EvaluationClaim
    /** The claim's named settings; absent means every default. */
    claimForm?: SearchClaimForm
  }
  splits: SearchSplits
  policy: { expansion: string; allocation: string; seed: number }
  budget: SearchBudget
  /** The cell attempt of another search whose execution runs this one. */
  containment: { searchId: string; cellId: string; attempt: number } | null
  /** The node of another search this one starts from. */
  derivedFrom: { searchId: string; nodeId: string; headHash: SearchLedgerHash } | null
  identity: SearchExecutionIdentity
}

export interface SearchOperationStartedEvent extends SearchLedgerEventBase {
  kind: 'operation-started'
  operationId: string
  operationKind: SearchOperationKind
  reservation: SearchReservation | null
}

export interface SearchOperationRecordedEvent extends SearchLedgerEventBase {
  kind: 'operation-recorded'
  operationId: string
  operationKind: SearchOperationKind
  execution:
    | {
        kind: 'model'
        model: SearchModelIdentity
        source: SearchSourceRef
      }
    | {
        kind: 'deterministic' | 'compound'
        source: SearchSourceRef
      }
  outcome:
    | { status: 'completed' }
    | { status: 'partial'; failure: SearchFailureReason }
    | { status: 'failed'; failure: SearchFailureReason }
  accounting: SearchAttemptAccounting
}

/** A content-addressed artifact enters the search. `nodeId` is
 * `searchNodeId(searchId, artifactDigest)`, so a re-proposal of identical
 * content is a second edge into this node, never a second node. */
export interface SearchNodeRegisteredEvent extends SearchLedgerEventBase {
  kind: 'node-registered'
  nodeId: string
  artifactDigest: SearchLedgerHash
  artifact: SearchArtifactRef
  surfaces: SearchCandidateSurface[]
}

/** The proposal that derived a node from its parents. */
export interface SearchEdgeRecordedEvent extends SearchLedgerEventBase {
  kind: 'edge-recorded'
  edgeId: string
  childNodeId: string
  /** Primary parent first. Empty for `seed` and for `unknown` attribution; a
   * parent in another search appears only on a `derive` edge. On a node's
   * first edge every parent was registered before the child. A later edge is a
   * re-proposal and may name the child itself or a node registered after it
   * (a proposal that changed nothing, or a revert); such a parent is not
   * lineage, so follow an edge for ancestry only through earlier parents. */
  parents: SearchNodeRef[]
  operator: SearchEdgeOperator
  attribution: SearchEdgeAttribution
  /** Null only on a `seed` edge: the search's starting artifact was not proposed. */
  proposer: SearchProposer | null
  /** The child share of a compound method's cost, or null when its cost is unknown. */
  methodCostUsd?: number | null
  /** Why the policy chose these parents. */
  selection: { rule: string; evidence: Record<string, number> } | null
  /** The proposer's redacted rationale. */
  rationale: SearchArtifactRef | SearchUnknown
  /** One diff per parent, parent to child. */
  diffs: Array<SearchArtifactRef | SearchUnknown>
  /** At most 200 characters, redacted. */
  label: string
}

/** One node on one task in one split at one repeat is planned. `cellId` is
 * `searchCellId(searchId, nodeId, taskId, split, rep)`. */
export interface SearchCellAllocatedEvent extends SearchLedgerEventBase {
  kind: 'cell-allocated'
  cellId: string
  nodeId: string
  taskId: string
  unitId: string
  split: SearchSplit
  rep: number
  stage: SearchCellStage
  lane: string | null
  /** Null when no reservation was made: an external optimizer dispatched the cell. */
  reservation: SearchReservation | null
}

/** One attempt at a cell finished. Its RunRecord, when the producer minted one,
 * is an artifact with role `run-record`. */
export interface SearchCellSettledEvent extends SearchLedgerEventBase {
  kind: 'cell-settled'
  cellId: string
  /** Counted from 1 without gaps. */
  attempt: number
  /** `searchCellRunId({ cellId, attempt })`. */
  runId: string
  outcome: SearchTaskOutcome
  accounting: SearchAttemptAccounting
  boxMinutes: number | null
  wallMs: number | null
  queueMs: number | null
  placement: { lane: string; boxId: string | null } | null
  identity: SearchExecutionIdentity
  surfaceEvidence: SearchSurfaceEvidence[]
  traceRef: SearchTraceRef
}

export interface SearchCellCancelledEvent extends SearchLedgerEventBase {
  kind: 'cell-cancelled'
  cellId: string
  reason: SearchCancelReason
}

/** A policy, allocator or claim decision about a node. May repeat; the latest wins. */
export interface SearchNodeDecidedEvent extends SearchLedgerEventBase {
  kind: 'node-decided'
  nodeId: string
  decision: SearchNodeDecision
  basis: NodeEstimate | null
  rule: string
  reason: string
}

/** Last event, once. More work on a closed search is a derived search. */
export interface SearchClosedEvent extends SearchLedgerEventBase {
  kind: 'search-closed'
  reason: SearchCloseReason
  claim: SearchClaim | null
}

export type SearchLedgerEvent =
  | SearchOpenedEvent
  | SearchOperationStartedEvent
  | SearchOperationRecordedEvent
  | SearchNodeRegisteredEvent
  | SearchEdgeRecordedEvent
  | SearchCellAllocatedEvent
  | SearchCellSettledEvent
  | SearchCellCancelledEvent
  | SearchNodeDecidedEvent
  | SearchClosedEvent

export interface SearchLedgerEntry {
  schema: typeof SEARCH_LEDGER_SCHEMA
  searchId: string
  sequence: number
  previousHash: SearchLedgerHash | null
  event: SearchLedgerEvent
  entryHash: SearchLedgerHash
}

/** Counts and sums over the whole search. Every field is a number or a short
 * scalar, so reading the audit costs the same at any search size. */
export interface SearchAudit {
  searchId: string
  eventCount: number
  headHash: SearchLedgerHash | null
  status: 'open' | 'closed'
  closeReason: SearchCloseReason | null
  nodes: number
  /** Nodes with no edge yet: not placed in the tree. */
  nodesWithoutEdge: number
  /** Nodes whose latest decision is missing or `advanced`. */
  undecidedNodes: number
  selectedNodeId: string | null
  edges: { explicit: number; correlated: number; unknown: number; reproposals: number }
  cells: { allocated: number; settled: number; cancelled: number; open: number }
  attempts: number
  outcomes: { passed: number; failed: number; errored: number }
  operations: { started: number; recorded: number; open: number }
  spend: {
    /** Sum of known cell and operation costs. */
    knownUsd: number
    /** Sum of the proven lower bounds of unknown costs. */
    floorUsd: number
    unknownCostCells: number
    unknownCostOperations: number
    /** knownUsd + floorUsd. */
    committedUsd: number
    /** Reservations of unsettled cells and unrecorded operations, net of their spend so far. */
    openReservationUsd: number
    /** Spend above reservations. */
    overspendUsd: number
    /** Settled cells that ran without a reservation. */
    unreservedCells: number
    boxMinutes: number
  }
  tokens: {
    inputTokens: number
    outputTokens: number
    cachedTokens: number
    unknownTokenAttempts: number
  }
}
