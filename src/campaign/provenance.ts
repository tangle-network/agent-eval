/**
 * Loop provenance — the durable, queryable record of WHAT a self-improvement
 * loop did and WHY, plus the OTel spans that let an OTLP collector pivot from
 * an eval-run to the underlying candidate→cell→gate→promote chain.
 *
 * Two artifacts, one source of truth:
 *
 *   1. `LoopProvenanceRecord` — a structured JSON record capturing every
 *      candidate (surfaceHash + label + rationale + structured cause), its measured composite,
 *      the gate decision + reasons + delta, the held-out lift, the explicit
 *      baseline→candidate diff, and BACKEND PROVENANCE (the
 *      `assertRealBackend` verdict + worker call count + model). This is the
 *      ingestable audit artifact: the +lift recomputes from it, the "because
 *      Z" rationale survives in it, and a stub backend is detectable from it.
 *
 *   2. `loopProvenanceSpans()` — the same chain emitted as OTLP-ingestable
 *      `TraceSpanEvent`s, pivoted on the substrate's standard
 *      `tangle.runId` / `tangle.scenarioId` / `tangle.cellId` /
 *      `tangle.generation` attributes (the same pivots `/adapters/otel`
 *      reads). The hosted `/v1/ingest/traces` endpoint receives the FULL loop,
 *      not just the `cost.*` spans `runCampaign` already emits per cell.
 *
 * The record is built from the loop result and its settled cost receipts — no
 * second usage collector can contradict what the measured cells recorded.
 */

import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { CostReceipt } from '../cost-ledger'
import { defineEvaluationClaim, type EvaluationClaim } from '../experiment/claim'
import type { HostedClient } from '../hosted/client'
import type { TraceSpanEvent } from '../hosted/types'
import { summarizeAgentReceiptIntegrity } from '../integrity/backend-integrity'
import { canonicalString, compareCodeUnits, hashCanonical } from '../ledger-core/canonical'
import { assertCampaignSplitIdentity } from './coverage'
import type { ComparisonCost } from './optimization-cost'
import type { OptimizationMethodProvenance } from './optimization-method'
import type { RunImprovementLoopResult } from './presets/run-improvement-loop'
import {
  type CampaignComparisonUnits,
  campaignMeanComposite,
  pairedCampaignComposites,
} from './score-utils'
import { type SearchHistoryReceipt, verifySearchHistoryArtifact } from './search-history-receipt'
import { searchExpansionIndex } from './search-kernel-contract'
import { screenedExpansionView } from './search-kernel-policy-view'
import { crowdedFrontierParent, type SearchPolicy } from './search-policy'
import { pairedResourceAdvance } from './search-policy-resources'
import type { SearchStateView } from './search-state'
import type { CampaignStorage } from './storage'
import {
  renderSurfaceDiff,
  surfaceContentHash,
  surfaceHash,
  surfaceHashMatches,
} from './surface-identity'
import type {
  CampaignResult,
  GateContribution,
  GateDecision,
  GateResult,
  GenerationCandidate,
  MutableSurface,
  Scenario,
} from './types'

export interface LoopProvenanceCandidate {
  /** Generation index this candidate was proposed in. */
  generation: number
  /** 16-char loop-identity fingerprint (matches `GenerationCandidate.surfaceHash`). */
  surfaceHash: string
  /** Full sha256 content hash — byte-identical-verifiable. */
  contentHash: string
  /** Exact scored rows that produced this candidate's search result. */
  campaignDigest: `sha256:${string}`
  /** Proposer label, when the proposer returned a `ProposedCandidate`. */
  label?: string
  /** Proposer rationale — the "because Z". When the proposer returned a bare
   *  surface (blind mutator) this is absent. */
  rationale?: string
  /** Proposer-supplied typed attribution, carried unchanged from
   *  `GenerationCandidate.attribution`. Opaque here; the producer's schema tag
   *  governs interpretation. */
  attribution?: Readonly<Record<string, unknown>>
  /** Whether the candidate completed every designed cell and could be selected. */
  eligibleForPromotion: boolean
  /** Designed-denominator receipt retained even for incomplete candidates. */
  coverage: NonNullable<GenerationCandidate['coverage']>
  /** Mean composite this candidate scored on the search split, or null when unscorable. */
  composite: number | null
  /** Whether this candidate was promoted out of its generation. */
  promoted: boolean
  /** Search leader change on measured resources at tied quality. Independent assessment stays in the gate. */
  resourceAdvance?: ReturnType<typeof pairedResourceAdvance> & {
    policy: string
    ledgerDigest: string
    incumbentContentHash: string
  }
}

export interface LoopProvenanceBackend {
  /** `assertRealBackend`-grade verdict over the worker call records. */
  verdict: 'real' | 'mixed' | 'stub'
  /** Number of worker LLM calls captured (the audit's "worker call count"). */
  workerCallCount: number
  /** Distinct model ids observed across worker calls. */
  models: string[]
  totalInputTokens: number
  totalOutputTokens: number
  totalCostUsd: number
}

export interface LoopProvenanceEvidence {
  search: {
    splitDigest: `sha256:${string}`
    baselineCampaignDigest: `sha256:${string}`
  }
  holdout: {
    splitDigest: `sha256:${string}`
    baselineCampaignDigest: `sha256:${string}`
    winnerCampaignDigest: `sha256:${string}`
    observations?: CampaignComparisonUnits
    neutralized?: {
      contentHash: `sha256:${string}`
      campaignDigest: `sha256:${string}`
      composite: number
      lift: number
    }
  }
  costReceiptsDigest: `sha256:${string}`
}

export interface LoopProvenanceOptimizationMethod {
  name: string
  cost: ComparisonCost
  durationMs?: number
  provenance?: OptimizationMethodProvenance
}

/**
 * The durable provenance record: the baseline and winner measurements, the
 * rationale, the explicit baseline→candidate diff, and backend provenance.
 */
export interface LoopProvenanceRecord {
  schema: 'tangle.loop-provenance'
  /** SHA-256 over the canonical record with this field omitted. */
  recordDigest: `sha256:${string}`
  runId: string
  runDir: string
  timestamp: string
  /** Baseline + winner surface content hashes — distinguishable, byte-verifiable. */
  baselineContentHash: string
  winnerContentHash: string
  /** Proposer label/rationale for the promoted change. Absent ⇒ winner == baseline. */
  winnerLabel?: string
  winnerRationale?: string
  /** The explicit baseline→winner unified diff the gate decided on. */
  diff: string
  /** Every candidate across every generation, with its rationale and structured cause. */
  candidates: LoopProvenanceCandidate[]
  /** Complete external method identity and spend, when one authored the candidate. */
  optimizationMethod?: LoopProvenanceOptimizationMethod
  /** Exact campaign, split, surface, and receipt identities behind every summary. */
  evidence: LoopProvenanceEvidence
  /** Baseline composite on the search split that generated the candidates. */
  baselineSearchComposite: number
  claim?: EvaluationClaim
  /** The gate verdict — decision + reasons + contributing gates + delta. */
  gate: {
    decision: GateDecision
    reasons: string[]
    delta?: number
    contributingGates: GateContribution[]
  }
  /** Present iff the loop ran with `holdout: 'deferred'` — the held-out
   *  comparison was intentionally not measured in this run, so the holdout
   *  composites and `heldOutLift` are ABSENT rather than recorded as a
   *  meaningless 0. */
  holdout?: 'deferred'
  /** Proposers may learn from these scored cells. They carry no comparable
   * served snapshot and cannot support release or acceptance decisions. */
  modelIdentity?: 'provisional-train'
  /** baseline-on-holdout composite mean. Absent when `holdout === 'deferred'`. */
  baselineHoldoutComposite?: number
  /** winner-on-holdout composite mean. Absent when `holdout === 'deferred'`. */
  winnerHoldoutComposite?: number
  /** winnerHoldout - baselineHoldout — RECOMPUTABLE from this record. Absent
   *  when `holdout === 'deferred'` (no held-out measurement ran). */
  heldOutLift?: number
  /** Backend provenance: stub-vs-real verdict + worker call count + models. */
  backend: LoopProvenanceBackend
  totalCostUsd: number
  totalDurationMs: number
}

export interface BuildLoopProvenanceArgs<TArtifact, TScenario extends Scenario> {
  runId: string
  runDir: string
  timestamp: string
  baselineSurface: MutableSurface
  winnerSurface: MutableSurface
  winnerLabel?: string
  winnerRationale?: string
  /** Exact baseline campaign on the search split. */
  baselineSearchCampaign: CampaignResult<TArtifact, TScenario>
  searchHistory?: SearchHistoryReceipt
  /** Per-generation candidate records straight off the loop result. */
  generations: Array<{
    generationIndex: number
    candidates: GenerationCandidate[]
    promoted: string[]
    /** Set when `promoted` was decided on a selection split; see `GenerationRecord`. */
    promotedOn?: 'selection'
    resourceAdvancePolicy?: SearchPolicy['resourceAdvancePolicy']
    /** Surfaces measured this generation, keyed by surface hash so the content
     *  hash can be computed and the loop identity rechecked from real bytes. */
    surfaces: Array<{
      surfaceHash: string
      surface: MutableSurface
      campaign: CampaignResult<TArtifact, TScenario>
    }>
  }>
  gate: GateResult
  /** Holdout policy the loop ran with. `'deferred'` ⇒ the holdout campaigns
   *  below are the shared empty campaign and the record omits the holdout
   *  composites + `heldOutLift`. Default `'measured'`. */
  holdout?: 'measured' | 'deferred'
  modelIdentity?: 'provisional-train'
  baselineOnHoldout: CampaignResult<TArtifact, TScenario>
  winnerOnHoldout: CampaignResult<TArtifact, TScenario>
  claim?: EvaluationClaim
  /** Required with a measured claim because campaign identities redact source fields. */
  independentUnitByScenarioId?: ReadonlyMap<string, string>
  neutralizedSurface?: MutableSurface
  neutralizedOnHoldout?: CampaignResult<TArtifact, TScenario>
  /** Settled run-wide receipts — agent calls are the source for backend provenance. */
  costReceipts: ReadonlyArray<CostReceipt>
  totalCostUsd: number
  totalDurationMs: number
  optimizationMethod?: LoopProvenanceOptimizationMethod
}

export interface LoopProvenanceArgsFromResult<TArtifact, TScenario extends Scenario> {
  runId: string
  runDir: string
  timestamp: string
  baselineSurface: MutableSurface
  result: RunImprovementLoopResult<TArtifact, TScenario>
  costReceipts: ReadonlyArray<CostReceipt>
  totalCostUsd: number
  totalDurationMs: number
  independentUnitByScenarioId?: ReadonlyMap<string, string>
}

/** One translation from a completed improvement loop into durable evidence. */
export function loopProvenanceArgsFromResult<TArtifact, TScenario extends Scenario>(
  input: LoopProvenanceArgsFromResult<TArtifact, TScenario>,
): BuildLoopProvenanceArgs<TArtifact, TScenario> {
  const { result } = input
  return {
    runId: input.runId,
    runDir: input.runDir,
    timestamp: input.timestamp,
    baselineSurface: input.baselineSurface,
    winnerSurface: result.winnerSurface,
    ...(result.winnerLabel ? { winnerLabel: result.winnerLabel } : {}),
    ...(result.winnerRationale ? { winnerRationale: result.winnerRationale } : {}),
    baselineSearchCampaign: result.baselineCampaign,
    ...(result.searchHistory && { searchHistory: result.searchHistory }),
    generations: result.generations.map(({ record, surfaces }) => ({
      generationIndex: record.generationIndex,
      candidates: record.candidates,
      promoted: record.promoted,
      ...(record.promotedOn ? { promotedOn: record.promotedOn } : {}),
      ...(record.resourceAdvancePolicy && { resourceAdvancePolicy: record.resourceAdvancePolicy }),
      surfaces: surfaces.map(({ surfaceHash, surface, campaign }) => ({
        surfaceHash,
        surface,
        campaign,
      })),
    })),
    gate: result.gateResult,
    ...(result.holdout === 'deferred' ? { holdout: 'deferred' as const } : {}),
    baselineOnHoldout: result.baselineOnHoldout,
    winnerOnHoldout: result.winnerOnHoldout,
    ...(result.claim ? { claim: result.claim } : {}),
    ...(input.independentUnitByScenarioId
      ? { independentUnitByScenarioId: input.independentUnitByScenarioId }
      : {}),
    ...(result.neutralizedSurface && result.neutralizedOnHoldout
      ? {
          neutralizedSurface: result.neutralizedSurface,
          neutralizedOnHoldout: result.neutralizedOnHoldout,
        }
      : {}),
    costReceipts: input.costReceipts,
    totalCostUsd: input.totalCostUsd,
    totalDurationMs: input.totalDurationMs,
  }
}

function verifiedResourceAdvance(
  state: SearchStateView,
  history: SearchHistoryReceipt,
  options: NonNullable<SearchPolicy['resourceAdvancePolicy']>,
  content: { root: string; winner: string; incumbent: string; candidate: string },
): NonNullable<LoopProvenanceCandidate['resourceAdvance']> {
  const policy = crowdedFrontierParent({ ...options, selectResourceAdvance: true })
  const before = state.nodeIdForDigest(content.incumbent)
  const after = state.nodeIdForDigest(content.candidate)
  const firstEdge = after && state.node(after)?.edgeIds[0]
  const operation = firstEdge && state.edge(firstEdge)?.proposer?.operationId
  const expansion = operation ? searchExpansionIndex(operation) : null
  if (
    !history.complete ||
    state.header?.policy.expansion !== policy.name ||
    state.header.splits.selection.tasks.length ||
    !before ||
    !after ||
    expansion === null ||
    state.rootNodeId !== state.nodeIdForDigest(content.root) ||
    history.summary.selectedNodeId !== state.nodeIdForDigest(content.winner)
  ) {
    throw new Error('Loop resource advance does not match its closed training search')
  }
  const observed = screenedExpansionView(state, expansion)
  if (
    policy.leader(screenedExpansionView(state, expansion - 1)) !== before ||
    policy.leader(observed) !== after
  ) {
    throw new Error('Loop resource advance contradicts the recorded search policy')
  }
  return {
    ...pairedResourceAdvance(observed, options.resources, before, after),
    policy: policy.name,
    ledgerDigest: history.ledger.sha256,
    incumbentContentHash: content.incumbent,
  }
}

/** Build the durable provenance record from a completed loop result. */
function buildLoopProvenanceRecord<TArtifact, TScenario extends Scenario>(
  args: EmitLoopProvenanceArgs<TArtifact, TScenario>,
): LoopProvenanceRecord {
  // This record is a chain of promotions each shown to beat the incumbent on
  // the train composite or qualify under its registered resource policy. A search that promoted on its selection split has no
  // such chain; its decisions and their evidence are in its search ledger.
  if (args.generations.some((gen) => gen.promotedOn === 'selection')) {
    throw new Error(
      'buildLoopProvenanceRecord: the search promoted on its selection split, whose scores a loop provenance record does not carry; read its promotions from the search ledger',
    )
  }
  if (!args.runId.trim() || !args.runDir.trim()) {
    throw new Error('buildLoopProvenanceRecord: runId and runDir must be non-empty')
  }
  const timestampMs = Date.parse(args.timestamp)
  if (!Number.isFinite(timestampMs) || new Date(timestampMs).toISOString() !== args.timestamp) {
    throw new Error('buildLoopProvenanceRecord: timestamp must be a canonical ISO instant')
  }
  assertGateContributions(args.gate.contributingGates, 'buildLoopProvenanceRecord')
  const agentReceipts = args.costReceipts.filter((receipt) => receipt.channel === 'agent')
  const integrity = summarizeAgentReceiptIntegrity(agentReceipts)
  const models = [...new Set(agentReceipts.map((receipt) => receipt.model))].sort()
  const baselineSearchComposite = campaignMeanComposite(args.baselineSearchCampaign)
  if (!Number.isFinite(baselineSearchComposite)) {
    throw new Error('buildLoopProvenanceRecord: baselineSearchComposite must be finite')
  }

  const candidates: LoopProvenanceCandidate[] = []
  let incumbentSurfaceHash = surfaceHash(args.baselineSurface)
  let incumbentContentHash = surfaceContentHash(args.baselineSurface)
  let verifiedHistory: SearchStateView | undefined
  let incumbentComposite = baselineSearchComposite
  let previousGeneration = -1
  for (const gen of args.generations) {
    if (
      !Number.isSafeInteger(gen.generationIndex) ||
      gen.generationIndex !== previousGeneration + 1
    ) {
      throw new Error(
        'buildLoopProvenanceRecord: generation indices must be contiguous integers starting at zero',
      )
    }
    previousGeneration = gen.generationIndex
    if (gen.candidates.length === 0) {
      throw new Error('buildLoopProvenanceRecord: a recorded generation must contain a candidate')
    }
    if (new Set(gen.promoted).size !== gen.promoted.length || gen.promoted.length > 1) {
      throw new Error(
        'buildLoopProvenanceRecord: each generation may promote at most one candidate',
      )
    }
    const promotedSet = new Set(gen.promoted)
    const surfaceByHash = new Map(gen.surfaces.map((measured) => [measured.surfaceHash, measured]))
    const candidateByHash = new Map(
      gen.candidates.map((candidate) => [candidate.surfaceHash, candidate]),
    )
    if (candidateByHash.size !== gen.candidates.length) {
      throw new Error('buildLoopProvenanceRecord: duplicate candidate surface hash')
    }
    if (surfaceByHash.size !== gen.surfaces.length) {
      throw new Error('buildLoopProvenanceRecord: duplicate candidate surface entry')
    }
    if (surfaceByHash.size !== candidateByHash.size) {
      throw new Error(
        'buildLoopProvenanceRecord: every measured candidate requires exactly one surface',
      )
    }
    for (const promotedHash of promotedSet) {
      if (!candidateByHash.has(promotedHash)) {
        throw new Error('buildLoopProvenanceRecord: promoted hash has no measured candidate')
      }
    }
    for (const c of gen.candidates) {
      const measured = surfaceByHash.get(c.surfaceHash)
      if (measured === undefined) {
        throw new Error('buildLoopProvenanceRecord: measured candidate is missing its surface')
      }
      const { surface, campaign } = measured
      const promoted = promotedSet.has(c.surfaceHash)
      let resourceAdvance: LoopProvenanceCandidate['resourceAdvance']
      if (
        promoted &&
        c.composite === incumbentComposite &&
        gen.resourceAdvancePolicy &&
        args.searchHistory
      ) {
        verifiedHistory ??= verifySearchHistoryArtifact(args.searchHistory, args.storage)
        resourceAdvance = verifiedResourceAdvance(
          verifiedHistory,
          args.searchHistory,
          gen.resourceAdvancePolicy,
          {
            root: surfaceContentHash(args.baselineSurface),
            winner: surfaceContentHash(args.winnerSurface),
            incumbent: incumbentContentHash,
            candidate: surfaceContentHash(surface),
          },
        )
      }
      validateCandidateMeasurement(c, incumbentComposite, promoted, resourceAdvance !== undefined)
      if (!surfaceHashMatches(surface, c.surfaceHash)) {
        throw new Error(
          'buildLoopProvenanceRecord: candidate surface hash does not match its surface bytes',
        )
      }
      if (campaign.splitDigest !== args.baselineSearchCampaign.splitDigest) {
        throw new Error(
          'buildLoopProvenanceRecord: candidate campaign does not match the search split',
        )
      }
      const entry: LoopProvenanceCandidate = {
        generation: gen.generationIndex,
        surfaceHash: c.surfaceHash,
        contentHash: surfaceContentHash(surface),
        campaignDigest: campaignMeasurementDigest(campaign),
        eligibleForPromotion: c.eligibleForPromotion,
        coverage: {
          expectedCells: c.coverage.expectedCells,
          scorableCells: c.coverage.scorableCells,
          unscorableCells: c.coverage.unscorableCells.map((cell) => ({ ...cell })),
        },
        composite: c.composite,
        promoted,
        ...(resourceAdvance && { resourceAdvance }),
      }
      if (c.label) entry.label = c.label
      if (c.rationale) entry.rationale = c.rationale
      if (c.attribution) entry.attribution = c.attribution
      candidates.push(entry)
    }
    const promotedHash = gen.promoted[0]
    if (promotedHash) {
      const promoted = candidateByHash.get(promotedHash)!
      incumbentSurfaceHash = promoted.surfaceHash
      incumbentContentHash = surfaceContentHash(surfaceByHash.get(promotedHash)!.surface)
      if (promoted.composite === null) {
        throw new Error('buildLoopProvenanceRecord: promoted candidate is missing a composite')
      }
      incumbentComposite = promoted.composite
    }
  }
  if (surfaceHash(args.winnerSurface) !== incumbentSurfaceHash) {
    throw new Error(
      'buildLoopProvenanceRecord: winner surface does not match the final promoted incumbent',
    )
  }

  const holdoutDeferred = args.holdout === 'deferred'
  if (args.modelIdentity && (!holdoutDeferred || args.gate.decision !== 'hold')) {
    throw new Error(
      'buildLoopProvenanceRecord: provisional model identity requires a deferred hold',
    )
  }
  const claim = args.claim ? defineEvaluationClaim(args.claim) : undefined
  if (claim && !holdoutDeferred && args.independentUnitByScenarioId === undefined) {
    throw new Error('buildLoopProvenanceRecord: a measured claim requires its independent-unit map')
  }
  if (args.baselineOnHoldout.splitDigest !== args.winnerOnHoldout.splitDigest) {
    throw new Error('buildLoopProvenanceRecord: baseline and winner use different holdout splits')
  }
  if ((args.neutralizedSurface === undefined) !== (args.neutralizedOnHoldout === undefined)) {
    throw new Error(
      'buildLoopProvenanceRecord: neutralized surface and campaign must be supplied together',
    )
  }
  if (
    args.neutralizedOnHoldout &&
    args.neutralizedOnHoldout.splitDigest !== args.baselineOnHoldout.splitDigest
  ) {
    throw new Error(
      'buildLoopProvenanceRecord: neutralized campaign uses a different holdout split',
    )
  }
  if (holdoutDeferred && args.neutralizedOnHoldout) {
    throw new Error(
      'buildLoopProvenanceRecord: a deferred holdout cannot include a neutralized measurement',
    )
  }
  const holdoutScores = holdoutDeferred
    ? undefined
    : pairedCampaignComposites(
        args.baselineOnHoldout,
        args.winnerOnHoldout,
        args.independentUnitByScenarioId,
      )
  const holdoutMeasurement =
    holdoutScores === undefined
      ? { kind: 'deferred' as const }
      : {
          kind: 'measured' as const,
          baseline: holdoutScores.beforeMean,
          winner: holdoutScores.afterMean,
          ...(args.neutralizedOnHoldout
            ? {
                neutralized: pairedCampaignComposites(
                  args.baselineOnHoldout,
                  args.neutralizedOnHoldout,
                  args.independentUnitByScenarioId,
                ).afterMean,
              }
            : {}),
        }

  const diff =
    surfaceContentHash(args.baselineSurface) === surfaceContentHash(args.winnerSurface)
      ? ''
      : renderSurfaceDiff(args.winnerSurface, args.baselineSurface)

  const recordWithoutDigest: Omit<LoopProvenanceRecord, 'recordDigest'> = {
    schema: 'tangle.loop-provenance',
    runId: args.runId,
    runDir: args.runDir,
    timestamp: args.timestamp,
    baselineContentHash: surfaceContentHash(args.baselineSurface),
    winnerContentHash: surfaceContentHash(args.winnerSurface),
    diff,
    candidates,
    evidence: {
      search: {
        splitDigest: args.baselineSearchCampaign.splitDigest,
        baselineCampaignDigest: campaignMeasurementDigest(args.baselineSearchCampaign),
      },
      holdout: {
        splitDigest: args.baselineOnHoldout.splitDigest,
        baselineCampaignDigest: campaignMeasurementDigest(args.baselineOnHoldout),
        winnerCampaignDigest: campaignMeasurementDigest(args.winnerOnHoldout),
        ...(holdoutScores ? { observations: holdoutScores.observations } : {}),
        ...(args.neutralizedSurface &&
        args.neutralizedOnHoldout &&
        holdoutMeasurement.kind === 'measured' &&
        holdoutMeasurement.neutralized !== undefined
          ? {
              neutralized: {
                contentHash: surfaceContentHash(args.neutralizedSurface),
                campaignDigest: campaignMeasurementDigest(args.neutralizedOnHoldout),
                composite: holdoutMeasurement.neutralized,
                lift: holdoutMeasurement.neutralized - holdoutMeasurement.baseline,
              },
            }
          : {}),
      },
      costReceiptsDigest: canonicalDigest(
        [...args.costReceipts].sort((left, right) => compareCodeUnits(left.callId, right.callId)),
      ),
    },
    baselineSearchComposite,
    ...(claim ? { claim } : {}),
    ...(args.modelIdentity && { modelIdentity: args.modelIdentity }),
    gate: {
      decision: args.gate.decision,
      reasons: args.gate.reasons,
      ...(args.gate.delta === undefined ? {} : { delta: args.gate.delta }),
      contributingGates: args.gate.contributingGates.map((g) => ({
        name: g.name,
        status: g.status,
        detail: durableGateDetail(g.detail),
      })),
    },
    // Deferred holdout records the MODE, never a fabricated 0-lift: the
    // held-out comparison intentionally did not run in this loop.
    ...(holdoutMeasurement.kind === 'deferred'
      ? { holdout: 'deferred' as const }
      : {
          baselineHoldoutComposite: holdoutMeasurement.baseline,
          winnerHoldoutComposite: holdoutMeasurement.winner,
          heldOutLift: holdoutMeasurement.winner - holdoutMeasurement.baseline,
        }),
    backend: {
      verdict: integrity.verdict,
      workerCallCount: integrity.totalRecords,
      models,
      totalInputTokens: integrity.totalInputTokens,
      totalOutputTokens: integrity.totalOutputTokens,
      totalCostUsd: integrity.totalCostUsd,
    },
    totalCostUsd: args.totalCostUsd,
    totalDurationMs: args.totalDurationMs,
  }
  if (args.optimizationMethod) {
    recordWithoutDigest.optimizationMethod = durableOptimizationMethod(args.optimizationMethod)
  }
  if (args.winnerLabel) recordWithoutDigest.winnerLabel = args.winnerLabel
  if (args.winnerRationale) recordWithoutDigest.winnerRationale = args.winnerRationale
  return {
    ...recordWithoutDigest,
    recordDigest: canonicalDigest(recordWithoutDigest),
  }
}

function durableOptimizationMethod(
  value: LoopProvenanceOptimizationMethod,
): LoopProvenanceOptimizationMethod {
  if (
    !value ||
    typeof value !== 'object' ||
    typeof value.name !== 'string' ||
    !value.name.trim() ||
    value.name.trim() !== value.name
  ) {
    throw new Error('buildLoopProvenanceRecord: optimization method name is invalid')
  }
  if (
    !value.cost ||
    !Number.isFinite(value.cost.totalCostUsd) ||
    value.cost.totalCostUsd < 0 ||
    typeof value.cost.accountingComplete !== 'boolean' ||
    !Array.isArray(value.cost.incompleteReasons) ||
    value.cost.incompleteReasons.some((reason) => typeof reason !== 'string' || !reason.trim()) ||
    value.cost.accountingComplete !== (value.cost.incompleteReasons.length === 0)
  ) {
    throw new Error('buildLoopProvenanceRecord: optimization method cost is invalid')
  }
  if (
    value.durationMs !== undefined &&
    (!Number.isFinite(value.durationMs) || value.durationMs < 0)
  ) {
    throw new Error('buildLoopProvenanceRecord: optimization method duration is invalid')
  }
  try {
    return JSON.parse(canonicalString(value)) as LoopProvenanceOptimizationMethod
  } catch (cause) {
    throw new Error('buildLoopProvenanceRecord: optimization method data must be canonical JSON', {
      cause,
    })
  }
}

/** Digest the exact campaign fields that can affect a measured comparison. */
export function campaignMeasurementDigest<TArtifact, TScenario extends Scenario>(
  campaign: CampaignResult<TArtifact, TScenario>,
): `sha256:${string}` {
  assertCampaignSplitIdentity(campaign.scenarios, campaign.reps, campaign.splitDigest)
  return canonicalDigest({
    schema: 'tangle.campaign-measurement',
    manifestHash: campaign.manifestHash,
    splitDigest: campaign.splitDigest,
    seed: campaign.seed,
    reps: campaign.reps,
    runDir: campaign.runDir,
    scenarios: campaign.scenarios,
    cells: [...campaign.cells]
      .sort((left, right) => compareCodeUnits(left.cellId, right.cellId))
      .map((cell) => ({
        manifestHash: cell.manifestHash ?? null,
        cellId: cell.cellId,
        scenarioId: cell.scenarioId,
        rep: cell.rep,
        generation: cell.generation ?? null,
        judgeScores: cell.judgeScores,
        costUsd: cell.costUsd,
        costProvenance: cell.costProvenance,
        costCallIds: [...(cell.costCallIds ?? [])].sort(),
        tokenUsage: cell.tokenUsage,
        resolvedModels: [...(cell.resolvedModels ?? [])].sort(),
        resolvedModel: cell.resolvedModel ?? null,
        durationMs: cell.durationMs,
        seed: cell.seed,
        cached: cell.cached,
        errorStage: cell.errorStage ?? null,
        errorJudge: cell.errorJudge ?? null,
        error: cell.error ?? null,
      })),
  })
}

/** SHA-256 over the RFC 8785 canonical JSON of `value`. Throws
 * `LedgerCanonicalizationError` for a value with no canonical form. */
export function canonicalDigest(value: unknown): `sha256:${string}` {
  return hashCanonical(value)
}

function durableGateDetail(detail: unknown): unknown {
  if (detail === undefined) return null
  try {
    return JSON.parse(canonicalString(detail)) as unknown
  } catch (cause) {
    throw new Error('buildLoopProvenanceRecord: gate detail must be canonical JSON', {
      cause,
    })
  }
}

function assertGateContributions(
  value: unknown,
  source: string,
): asserts value is GateContribution[] {
  if (!Array.isArray(value)) {
    throw new Error(`${source}: gate contributingGates must be an array`)
  }
  const statuses = new Set(['pass', 'fail', 'not_evaluated'])
  for (const [index, contribution] of value.entries()) {
    if (!contribution || typeof contribution !== 'object') {
      throw new Error(`${source}: gate contribution ${index} must be an object`)
    }
    const item = contribution as Record<string, unknown>
    if (typeof item.name !== 'string' || item.name.length === 0) {
      throw new Error(`${source}: gate contribution ${index} must have a non-empty name`)
    }
    if (!statuses.has(String(item.status))) {
      throw new Error(
        `${source}: gate contribution '${item.name}' must have status pass, fail, or not_evaluated`,
      )
    }
    if ('passed' in item) {
      throw new Error(
        `${source}: gate contribution '${item.name}' uses obsolete passed; use status instead`,
      )
    }
  }
}

/** A candidate's coverage receipt and composite agree, and a promoted
 * candidate is complete and beats the incumbent it replaced. Its lineage is
 * the search ledger's to prove, not this record's. */
function validateCandidateMeasurement(
  candidate: GenerationCandidate,
  incumbentComposite: number,
  promoted: boolean,
  resourceAdvance: boolean,
): void {
  const coverage = candidate.coverage
  if (
    !Number.isSafeInteger(coverage.expectedCells) ||
    coverage.expectedCells <= 0 ||
    !Number.isSafeInteger(coverage.scorableCells) ||
    coverage.scorableCells < 0 ||
    coverage.scorableCells > coverage.expectedCells
  ) {
    throw new Error('buildLoopProvenanceRecord: invalid candidate coverage denominator')
  }
  const unscorableIds = new Set<string>()
  for (const failure of coverage.unscorableCells) {
    if (
      typeof failure.cellId !== 'string' ||
      failure.cellId.length === 0 ||
      typeof failure.reason !== 'string' ||
      failure.reason.length === 0 ||
      unscorableIds.has(failure.cellId)
    ) {
      throw new Error('buildLoopProvenanceRecord: invalid candidate coverage failures')
    }
    unscorableIds.add(failure.cellId)
  }
  if (coverage.expectedCells - coverage.scorableCells !== coverage.unscorableCells.length) {
    throw new Error(
      'buildLoopProvenanceRecord: candidate coverage counts do not match its failures',
    )
  }
  const complete =
    coverage.scorableCells === coverage.expectedCells && coverage.unscorableCells.length === 0
  if (candidate.eligibleForPromotion !== complete) {
    throw new Error(
      'buildLoopProvenanceRecord: candidate eligibility contradicts its coverage receipt',
    )
  }
  if (complete) {
    if (candidate.composite === null || !Number.isFinite(candidate.composite)) {
      throw new Error('buildLoopProvenanceRecord: complete candidate composite must be finite')
    }
  } else if (candidate.composite !== null && !Number.isFinite(candidate.composite)) {
    throw new Error('buildLoopProvenanceRecord: candidate composite must be finite or null')
  }
  if (
    promoted &&
    (!complete ||
      (!resourceAdvance && (candidate.composite ?? Number.NEGATIVE_INFINITY) <= incumbentComposite))
  ) {
    throw new Error('buildLoopProvenanceRecord: promoted candidate must improve the incumbent')
  }
}

// ── OTel span emission ──────────────────────────────────────────────────

function hashId(parts: string[]): string {
  return createHash('sha256').update(parts.join(':')).digest('hex')
}

/**
 * Build the loop's OTLP-ingestable spans from a provenance record. One root
 * span per loop (`tangle.runId`), one span per generation, one span per
 * candidate (carrying its surfaceHash + label), and one span for the gate
 * decision (carrying reasons + delta + lift). Candidate + gate spans pivot on
 * the same `tangle.runId` / `tangle.generation` attributes `/adapters/otel`
 * reads, so the hosted collector reconstructs the full tree.
 *
 * Times are synthesized monotonically off a single base so the span tree is
 * orderable; the substrate does not retain per-candidate wall-clock starts.
 */
function loopProvenanceSpans(
  record: LoopProvenanceRecord,
  opts: { baseTimeMs?: number } = {},
): TraceSpanEvent[] {
  const traceId = hashId(['trace', record.runId]).slice(0, 32)
  const baseTimeMs = opts.baseTimeMs ?? (Date.parse(record.timestamp) || Date.now())
  const durationMs = Math.max(1, record.totalDurationMs)
  if (!Number.isSafeInteger(baseTimeMs) || baseTimeMs < 0) {
    throw new RangeError('loop provenance baseTimeMs must be a non-negative safe integer')
  }
  if (!Number.isSafeInteger(durationMs)) {
    throw new RangeError('loop provenance duration must be a safe integer number of milliseconds')
  }
  const baseTime = BigInt(baseTimeMs)
  const baseNano = (baseTime * 1_000_000n).toString()
  const endNano = ((baseTime + BigInt(durationMs)) * 1_000_000n).toString()
  const spans: TraceSpanEvent[] = []

  const rootSpanId = hashId(['root', record.runId]).slice(0, 16)
  const rootAttributes: TraceSpanEvent['attributes'] = {
    'tangle.runId': record.runId,
    'tangle.runDir': record.runDir,
    'tangle.baselineContentHash': record.baselineContentHash,
    'tangle.winnerContentHash': record.winnerContentHash,
    'tangle.baselineSearchComposite': record.baselineSearchComposite,
    'tangle.gateDecision': record.gate.decision,
    'tangle.backendVerdict': record.backend.verdict,
    'tangle.workerCallCount': record.backend.workerCallCount,
    'tangle.totalCostUsd': record.totalCostUsd,
  }
  if (record.heldOutLift !== undefined) rootAttributes['tangle.heldOutLift'] = record.heldOutLift
  if (record.holdout) rootAttributes['tangle.holdout'] = record.holdout
  spans.push({
    traceId,
    spanId: rootSpanId,
    name: 'improvement-loop',
    startTimeUnixNano: baseNano,
    endTimeUnixNano: endNano,
    attributes: rootAttributes,
    status: { code: 'OK' },
    'tangle.runId': record.runId,
  })

  // Group candidates by generation for the per-generation parent span.
  const byGen = new Map<number, LoopProvenanceCandidate[]>()
  for (const c of record.candidates) {
    const arr = byGen.get(c.generation) ?? []
    arr.push(c)
    byGen.set(c.generation, arr)
  }
  for (const [generation, cands] of [...byGen.entries()].sort((a, b) => a[0] - b[0])) {
    const genSpanId = hashId(['gen', record.runId, String(generation)]).slice(0, 16)
    const measuredComposites = cands.flatMap((candidate) =>
      candidate.composite === null ? [] : [candidate.composite],
    )
    spans.push({
      traceId,
      spanId: genSpanId,
      parentSpanId: rootSpanId,
      name: `generation-${generation}`,
      startTimeUnixNano: baseNano,
      endTimeUnixNano: endNano,
      attributes: {
        'tangle.runId': record.runId,
        'tangle.generation': generation,
        'tangle.populationSize': cands.length,
        ...(measuredComposites.length > 0
          ? { 'tangle.bestComposite': Math.max(...measuredComposites) }
          : {}),
      },
      'tangle.runId': record.runId,
      'tangle.generation': generation,
    })
    for (let i = 0; i < cands.length; i++) {
      const c = cands[i]!
      const candSpanId = hashId(['cand', record.runId, String(generation), c.surfaceHash]).slice(
        0,
        16,
      )
      const attributes: TraceSpanEvent['attributes'] = {
        'tangle.runId': record.runId,
        'tangle.generation': generation,
        'tangle.surfaceHash': c.surfaceHash,
        'tangle.contentHash': c.contentHash,
        'tangle.eligibleForPromotion': c.eligibleForPromotion,
        'tangle.expectedCells': c.coverage.expectedCells,
        'tangle.scorableCells': c.coverage.scorableCells,
        'tangle.unscorableCells': c.coverage.unscorableCells.length,
        'tangle.promoted': c.promoted,
      }
      if (c.composite !== null) attributes['tangle.composite'] = c.composite
      if (c.label) attributes['tangle.candidateLabel'] = c.label
      if (c.rationale) attributes['tangle.candidateRationale'] = c.rationale
      spans.push({
        traceId,
        spanId: candSpanId,
        parentSpanId: genSpanId,
        name: `candidate-${c.surfaceHash}`,
        startTimeUnixNano: baseNano,
        endTimeUnixNano: endNano,
        attributes,
        'tangle.runId': record.runId,
        'tangle.generation': generation,
      })
    }
  }

  // Gate span — child of root, carries the decision/reasons/delta the audit
  // needs and pivots back to the run.
  const gateSpanId = hashId(['gate', record.runId]).slice(0, 16)
  const gateAttributes: TraceSpanEvent['attributes'] = {
    'tangle.runId': record.runId,
    'tangle.gateDecision': record.gate.decision,
    'tangle.gateReasons': JSON.stringify(record.gate.reasons),
  }
  const gateDelta = record.gate.delta ?? record.heldOutLift
  if (gateDelta !== undefined) gateAttributes['tangle.gateDelta'] = gateDelta
  if (record.heldOutLift !== undefined) gateAttributes['tangle.heldOutLift'] = record.heldOutLift
  if (record.baselineHoldoutComposite !== undefined) {
    gateAttributes['tangle.baselineHoldoutComposite'] = record.baselineHoldoutComposite
  }
  if (record.winnerHoldoutComposite !== undefined) {
    gateAttributes['tangle.winnerHoldoutComposite'] = record.winnerHoldoutComposite
  }
  if (record.holdout) gateAttributes['tangle.holdout'] = record.holdout
  spans.push({
    traceId,
    spanId: gateSpanId,
    parentSpanId: rootSpanId,
    name: 'gate-decision',
    startTimeUnixNano: endNano,
    endTimeUnixNano: endNano,
    attributes: gateAttributes,
    status: { code: 'OK' },
    'tangle.runId': record.runId,
  })

  return spans
}

// ── Durable emission ─────────────────────────────────────────────────────

/** Canonical durable paths under the run dir. */
export function provenanceRecordPath(runDir: string): string {
  return join(runDir, 'loop-provenance.json')
}
/**
 * Canonical path for the durable OTLP spans JSONL file under a loop run directory.
 */
export function provenanceSpansPath(runDir: string): string {
  return join(runDir, 'loop-provenance-spans.jsonl')
}

export interface EmitLoopProvenanceResult {
  record: LoopProvenanceRecord
  spans: TraceSpanEvent[]
  /** Absolute paths the record + spans were written to, when storage persists. */
  recordPath: string
  spansPath: string
}

export interface EmitLoopProvenanceArgs<TArtifact, TScenario extends Scenario>
  extends BuildLoopProvenanceArgs<TArtifact, TScenario> {
  /** Storage the record + spans are written through. */
  storage: CampaignStorage
  /** When set, the spans are also shipped to the hosted `/v1/ingest/traces`
   *  endpoint so the collector receives the full loop, not just `cost.*`. */
  hostedClient?: HostedClient
}

/**
 * Build the provenance record + OTel spans and persist them durably under the
 * run dir (and ship spans to a hosted collector when one is wired). Returns
 * both artifacts so the caller can assert on / re-derive from them.
 *
 * Fail-loud: the durable write throws on storage failure (a swallowed write is
 * exactly the "emitted but lost" failure this closes). The hosted span ship is
 * the one best-effort leg — its failure is logged, not thrown, so an offline
 * collector never fails the loop (the durable artifact is the source of truth).
 */
export async function emitLoopProvenance<TArtifact, TScenario extends Scenario>(
  args: EmitLoopProvenanceArgs<TArtifact, TScenario>,
): Promise<EmitLoopProvenanceResult> {
  const record = buildLoopProvenanceRecord(args)
  const spans = loopProvenanceSpans(record)

  args.storage.ensureDir(args.runDir)
  const recordPath = provenanceRecordPath(args.runDir)
  const spansPath = provenanceSpansPath(args.runDir)
  args.storage.write(recordPath, JSON.stringify(record, null, 2))
  args.storage.write(spansPath, spans.map((s) => JSON.stringify(s)).join('\n'))

  if (args.hostedClient) {
    // Best-effort: an offline collector is logged, never thrown; the durable
    // artifact above is the source of truth.
    try {
      await args.hostedClient.ingestTraces(spans)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      // eslint-disable-next-line no-console -- intentional: hosted span ship is best-effort
      console.warn(`[agent-eval] provenance span ingest failed (continuing): ${msg}`)
    }
  }

  return { record, spans, recordPath, spansPath }
}
