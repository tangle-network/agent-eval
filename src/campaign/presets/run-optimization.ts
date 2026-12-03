/**
 * `runOptimization` improves a mutable surface with a caller-owned proposer,
 * as a search on the one kernel (`runSearch`).
 *
 * The baseline is the seeded root. The scenarios are the train split: the
 * proposer reads their scores, and the policy ranks on them because the loop
 * has no private selection split. A "generation" is one proposal of
 * `populationSize` candidates from the node the policy chose (by default the
 * incumbent, once every earlier candidate is measured). Every candidate is a
 * node measured on every scenario at every repeat, one cell at a time on the
 * run's lanes. The kept surface is the policy's leader: a budget decision on
 * the train split that claims nothing; `runImprovementLoop` compares it with
 * the baseline on separate cases.
 *
 * That opening is the default of explicit options (`search`): another
 * allocator, a selection split the policy ranks on instead, and a sealed test
 * split with its claim reserve are each off until the caller turns them on,
 * through the same opening every kernel preset uses (`openKernelSearch`).
 *
 * The search ledger is always written, beside the run (`<runDir>/search/`) or
 * where `searchLedger` puts it, and it is the run's only checkpoint: running
 * again on the same run directory and options continues an interrupted run
 * instead of starting over, and reruns nothing that settled.
 */

import { createHash } from 'node:crypto'
import { assertProposalFindings } from '../../analyst/proposal-findings'
import type { ProposalFinding } from '../../analyst/types'
import type { CostLedgerHandle, CostLedgerSummary } from '../../cost-ledger'
import { hashCanonical } from '../../ledger-core/canonical'
import { type SearchAllocator, uniform } from '../allocation'
import { computeManifestHash } from '../campaign-manifest'
import { withUncapturedAgentSpend } from '../cell-aggregates'
import {
  assertCampaignSplitIdentity,
  campaignCoverage,
  campaignSplitDigest,
  formatCoverageFailures,
} from '../coverage'
import { captureClaimEvidencePolicy, type FinalEvidencePolicy } from '../final-evidence'
import type { RunCampaignOptions } from '../run-campaign'
import { resolveRunDir } from '../run-dir'
import { campaignMeanCompositeOrNull, type DescribeArtifact } from '../score-utils'
import { searchProposalExecution, searchReceiptAccounting } from '../search-campaign-cell'
import type { SearchClaimVerification } from '../search-claim'
import type { SearchHistoryReceipt } from '../search-history-receipt'
import {
  runSearch,
  SEARCH_KERNEL_SOURCE,
  type SearchExecutor,
  type SearchLane,
  type SearchProposerPort,
  type SearchRunResult,
} from '../search-kernel'
import { openKernelSearch } from '../search-kernel-opening'
import { openSearchLedger } from '../search-ledger'
import {
  developmentClaim,
  type SearchLedgerBinding,
  type SearchRecorder,
  type SearchRunIdentity,
} from '../search-ledger-recording'
import type {
  SearchAttemptAccounting,
  SearchClaim,
  SearchExecutionIdentity,
  SearchOperationRecordedEvent,
  SearchTask,
} from '../search-ledger-types'
import {
  type SearchPlan,
  type SearchPlanReport,
  type SearchPlanReportUnavailable,
  type SearchPlanRequest,
  storedSearchPlan,
  storedSearchPlanReport,
} from '../search-plan'
import { incumbent, type SearchPolicy } from '../search-policy'
import { renderSearchSummary, searchProposerView } from '../search-summary'
import { type CampaignStorage, createRunCostLedger, fsCampaignStorage } from '../storage'
import { surfaceDispatchRef, surfaceHash, surfaceHashMatches } from '../surface-identity'
import {
  type CampaignCellResult,
  type CampaignResult,
  type GenerationRecord,
  isProposedCandidate,
  type MutableSurface,
  type ParetoParent,
  type ProposeContext,
  type Scenario,
  type SurfaceProposer,
} from '../types'
import { SurfaceNodes, surfaceCodec } from './optimization-surface-nodes'

type SearchLedgerState = Awaited<ReturnType<SearchRecorder['state']>>
type SearchNodeId = NonNullable<SearchLedgerState['rootNodeId']>

/** What the proposer port and cell executor share for one optimization run. */
interface OptimizationRun<TScenario extends Scenario, TArtifact> {
  opts: RunOptimizationOptions<TScenario, TArtifact>
  runDir: string
  costLedger: CostLedgerHandle
  reps: number
  requireJudgeScore: boolean
  premeasured: ReturnType<typeof validatedPremeasuredBaseline> | undefined
  identity: SearchRunIdentity
  policy: SearchPolicy
  recorder: SearchRecorder
  nodes: SurfaceNodes<TScenario, TArtifact>
  /** Findings the next proposal reads; each generation analysis replaces them. */
  findings: ReadonlyArray<ProposalFinding>
}

/** Improve a surface as a search on the kernel; see the module comment. */
export async function runOptimization<TScenario extends Scenario, TArtifact>(
  opts: RunOptimizationOptions<TScenario, TArtifact>,
): Promise<RunOptimizationResult<TArtifact, TScenario>> {
  const candidateConcurrency = assertOptimizationOptions(opts)
  const initialFindings = immutableProposalSnapshot(
    assertProposalFindings(opts.findings ?? [], 'runOptimization initial proposal findings'),
    'initial findings',
  )
  const baselineSurface = immutableProposalSnapshot(opts.baselineSurface, 'baseline surface')
  const runDir = resolveRunDir(opts.runDir, opts.repo)
  const storage = opts.storage ?? fsCampaignStorage()
  const costLedger =
    opts.costLedger ?? createRunCostLedger({ storage, runDir, costCeilingUsd: opts.costCeiling })
  const reps = opts.reps ?? 1
  const seed = opts.seed ?? 42
  const requireJudgeScore = (opts.judges?.length ?? 0) > 0
  const premeasured = opts.premeasuredBaseline
    ? validatedPremeasuredBaseline({
        input: opts.premeasuredBaseline,
        baselineSurface,
        scenarios: opts.scenarios,
        reps,
        seed,
        judges: opts.judges ?? [],
        dispatchRef: surfaceDispatchRef(baselineSurface, opts.dispatchRef),
        requireJudgeScore,
      })
    : undefined

  const splitDigest = campaignSplitDigest(opts.scenarios, reps)
  const binding = opts.searchLedger ?? (await defaultBinding(opts, runDir, storage))
  const { identity } = binding
  const selectionScenarios = opts.search?.selectionScenarios ?? []
  const testScenarios = opts.search?.testScenarios ?? []
  const heldOut = selectionScenarios.length + testScenarios.length > 0
  const execution: SearchExecutionIdentity = {
    model: identity.model,
    agent: identity.agent,
    // The digest covers the scenarios alone until another split is declared,
    // so a search without one keeps the identity it always had.
    benchmark: {
      uri: 'campaign://scenarios',
      revision: heldOut
        ? hashCanonical({
            train: splitDigest,
            selection: campaignSplitDigest(selectionScenarios, reps),
            test: campaignSplitDigest(testScenarios, reps),
          })
        : splitDigest,
    },
  }
  const policy = opts.policy ?? incumbent()
  const allocation = opts.search?.allocation ?? uniform({ reps })
  const finalEvidence = captureClaimEvidencePolicy(identity.claim, opts.search?.finalEvidence)
  const recorder = await openKernelSearch({
    recorder: {
      ledger: binding.ledger,
      storage,
      plan: optimizationPlan(opts, binding.plan, allocation),
      // The recorder reserves the test scenarios in the shared ledger before
      // it writes the opening.
      finalEvidence: finalEvidence && {
        policy: finalEvidence,
        finalScenarios: testScenarios,
        developmentScenarios: [...opts.scenarios, ...selectionScenarios],
      },
    },
    subject: identity.subject ?? opts.proposer.kind,
    process: 'runOptimization',
    executionRef: identity.search,
    artifactKind:
      typeof baselineSurface === 'object' && baselineSurface.kind === 'code' ? 'code' : 'prompt',
    objective: {
      metric: 'composite',
      direction: 'maximize',
      judge: identity.judge ?? {
        unknown: 'runOptimization receives its judges as functions without a pinned source',
      },
      claim: identity.claim ?? developmentClaim(splitDigest),
    },
    splits: {
      train: opts.scenarios.map(scenarioTask),
      selection: selectionScenarios.map(scenarioTask),
      test: testScenarios.map(scenarioTask),
    },
    policy,
    allocation,
    seed,
    budget: {
      maxUsd: opts.costCeiling ?? null,
      maxNodes: 1 + opts.populationSize * opts.maxGenerations,
      reservedClaimUsd: opts.search?.reservedClaimUsd ?? 0,
    },
    identity: execution,
    preflight: {
      root: baselineSurface,
      codec: surfaceCodec,
      lanes: optimizationLanes(opts, candidateConcurrency),
      proposer: { childrenPerProposal: opts.populationSize },
    },
  })

  const nodes = new SurfaceNodes<TScenario, TArtifact>(
    opts,
    recorder,
    runDir,
    costLedger,
    execution,
    premeasured,
  )
  const run: OptimizationRun<TScenario, TArtifact> = {
    opts,
    runDir,
    costLedger,
    reps,
    requireJudgeScore,
    premeasured,
    identity,
    policy,
    recorder,
    nodes,
    findings: initialFindings,
  }
  const result = await runSearch({
    recorder,
    root: baselineSurface,
    codec: surfaceCodec,
    policy,
    allocation,
    proposer: optimizationProposerPort(run),
    executor: optimizationExecutor(run, candidateConcurrency),
    maxExpansions: opts.maxGenerations,
    signal: opts.signal,
  })
  return optimizationResult(run, baselineSurface, result)
}

/** Reject malformed run settings before any state is touched; returns the candidate concurrency. */
function assertOptimizationOptions<TScenario extends Scenario, TArtifact>(
  opts: RunOptimizationOptions<TScenario, TArtifact>,
): number {
  const candidateConcurrency = opts.candidateConcurrency ?? 1
  if (typeof opts.runDir !== 'string' || opts.runDir.trim().length === 0) {
    throw new Error('runOptimization: runDir is required and must be a non-empty string')
  }
  const { historyProducerId } = opts
  if (
    historyProducerId !== undefined &&
    (!historyProducerId || historyProducerId.trim() !== historyProducerId)
  ) {
    throw new Error('runOptimization: historyProducerId must be a trimmed non-empty string')
  }
  if (!Number.isInteger(candidateConcurrency) || candidateConcurrency < 1) {
    throw new Error('runOptimization: candidateConcurrency must be a positive integer')
  }
  for (const [name, value] of [
    ['populationSize', opts.populationSize],
    ['maxGenerations', opts.maxGenerations],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`runOptimization: ${name} must be a non-negative integer`)
    }
  }
  const { search } = opts
  if (search?.allocation && search.allocation.reps !== (opts.reps ?? 1)) {
    throw new Error(
      `runOptimization: search.allocation repeats each task ${search.allocation.reps} times, but the run's reps is ${opts.reps ?? 1}`,
    )
  }
  const heldOut = [...(search?.selectionScenarios ?? []), ...(search?.testScenarios ?? [])]
  if (heldOut.length > 0) {
    const ids = new Set<string>()
    for (const scenario of [...opts.scenarios, ...heldOut]) {
      if (ids.has(scenario.id)) {
        throw new Error(
          `runOptimization: scenario ${scenario.id} appears twice across the train, selection and test scenarios`,
        )
      }
      ids.add(scenario.id)
    }
  }
  return candidateConcurrency
}

/** A scenario as a search task: one unit per scenario, pinned by its content digest. */
function scenarioTask(scenario: Scenario): SearchTask {
  return {
    taskId: scenario.id,
    unitId: scenario.id,
    source: { uri: `scenario://${scenario.id}`, revision: hashCanonical(scenario) },
  }
}

/** The one lane every cell of the loop runs on. */
const CELL_LANE = 'campaign'

/**
 * Search plan: the plan this loop states as its search opens. The loop knows
 * the most designs it will propose, its allocator, its one lane and that the
 * composite is a continuous score; a rate, a price, a balance or a setting
 * comes from the binding and replaces what is here. A loop given no plan
 * input records its plan without warning: every flag is stored in the header
 * and `agent-eval search show` prints it.
 */
function optimizationPlan<TScenario extends Scenario, TArtifact>(
  opts: RunOptimizationOptions<TScenario, TArtifact>,
  stated: SearchLedgerBinding['plan'],
  allocation: SearchAllocator,
): SearchPlanRequest | undefined {
  if (stated === false) return undefined
  return {
    designs: opts.populationSize * opts.maxGenerations,
    allocation,
    tiers: [
      {
        id: CELL_LANE,
        rate: {
          lane: CELL_LANE,
          cellsPerDay: null,
          tokensPerCell: null,
          listUsdPerCell: null,
          seatPercentPerCell: null,
          boxMinutesPerCell: null,
          source: { kind: 'supplied' },
        },
      },
    ],
    outcome: { kind: 'continuous' },
    ...(stated ?? { onWarning: () => {} }),
  }
}

/** One lane that measures each candidate cell through the surface nodes. */
function optimizationExecutor<TScenario extends Scenario, TArtifact>(
  run: OptimizationRun<TScenario, TArtifact>,
  candidateConcurrency: number,
): SearchExecutor<MutableSurface> {
  const { opts, nodes } = run
  const scenarioById = new Map(nodes.scenarios().map((scenario) => [scenario.id, scenario]))
  return {
    lanes: () => optimizationLanes(opts, candidateConcurrency),
    place: () => CELL_LANE,
    run: (work) => nodes.runCell(work, scenarioById),
    adopt: (work) => nodes.adoptCell(work),
  }
}

/** The one lane every cell runs on: the campaign runner, priced by estimate from what settles. */
function optimizationLanes<TScenario extends Scenario, TArtifact>(
  opts: RunOptimizationOptions<TScenario, TArtifact>,
  candidateConcurrency: number,
): SearchLane[] {
  return [
    {
      name: CELL_LANE,
      capacity: candidateConcurrency * (opts.maxConcurrency ?? 2),
      costCap: 'estimate',
      cellUsd: 0,
    },
  ]
}

/** The proposer port: each proposal analyses the last generation, then asks the caller's proposer. */
function optimizationProposerPort<TScenario extends Scenario, TArtifact>(
  run: OptimizationRun<TScenario, TArtifact>,
): SearchProposerPort<MutableSurface> {
  const { opts, identity, recorder, nodes, policy } = run
  const proposer = opts.proposer
  const proposerSource = identity.proposer.source
  return {
    name: proposer.kind,
    kind: 'optimizer',
    source: proposerSource,
    execution: identity.proposer,
    childrenPerProposal: opts.populationSize,
    async propose(request) {
      const accounting = proposalAccounting(run)
      // Every read of the ledger below happens synchronously on one state
      // view: an await lets the kernel append, which retires the view.
      const earlier = await recorder.state()
      const root = earlier.rootNodeId!
      const rootCampaign = nodes.campaign(earlier, root)
      // While train is the ranked split the baseline is every scenario, as it
      // always was; with a selection split it is the train scenarios the
      // allocator gave the root as feedback.
      assertBaselineComplete(run, rootCampaign, nodes.designedScenarios(earlier, root))
      // A generation is a proposal that registered a candidate; a proposal
      // lost to a crash or made only of re-proposals is not one.
      const generation = nodes.generations(earlier).length
      if (opts.analyzeGeneration) {
        await analyzePreviousGeneration(run, earlier, generation, root, rootCampaign.runDir)
      }
      const state = await recorder.state()
      const proposalHistory = immutableProposalSnapshot(nodes.history(state, policy), 'history')
      const context = proposeContext(run, request, state, generation, root, proposalHistory)
      if (proposer.decide?.({ history: proposalHistory }).stop) {
        return { children: [], stop: 'the proposer decided to stop', ...accounting() }
      }
      const proposed = await proposer.propose(context)
      if (!Array.isArray(proposed)) {
        throw new TypeError('runOptimization: proposer must return an array')
      }
      const snapshot = immutableProposalSnapshot(proposed, 'candidate outputs')
      return {
        children: snapshot.slice(0, opts.populationSize).map((candidate) =>
          isProposedCandidate(candidate)
            ? {
                artifact: candidate.surface,
                label: candidate.label,
                rationale: candidate.rationale,
                ...(candidate.attribution ? { attribution: candidate.attribution } : {}),
              }
            : { artifact: candidate, label: '', rationale: '' },
        ),
        ...accounting(),
      }
    },
  }
}

/** Snapshot the proposal-phase receipts now; the returned reader totals only receipts added since. */
function proposalAccounting<TScenario extends Scenario, TArtifact>(
  run: OptimizationRun<TScenario, TArtifact>,
): () => {
  accounting: SearchAttemptAccounting
  execution: SearchOperationRecordedEvent['execution']
} {
  const { opts, identity, costLedger } = run
  const phases = ['search.proposal', 'analysis.baseline', 'analysis.generation']
  const before = new Set(
    phases.flatMap((phase) => costLedger.list({ phase })).map((receipt) => receipt.callId),
  )
  return () => {
    const fresh = phases
      .flatMap((phase) => costLedger.list({ phase }))
      .filter((receipt) => !before.has(receipt.callId))
    return {
      accounting: searchReceiptAccounting(fresh),
      execution: opts.searchLedger
        ? identity.proposer
        : searchProposalExecution(fresh, identity.model.provider, identity.proposer.source),
    }
  }
}

/**
 * Refuse to optimize against a baseline whose designed cells are not all
 * scorable. `planned` is the design: the train scenarios the root is measured
 * on, which may be none when the search ranks on a selection split.
 */
function assertBaselineComplete<TScenario extends Scenario, TArtifact>(
  run: OptimizationRun<TScenario, TArtifact>,
  rootCampaign: CampaignResult<TArtifact, TScenario>,
  planned: TScenario[],
): void {
  const { reps, requireJudgeScore, premeasured } = run
  if (planned.length === 0) return
  const rootCoverage = campaignCoverage(rootCampaign.cells, planned, reps, requireJudgeScore)
  if (!rootCoverage.complete) {
    const label = premeasured ? 'premeasured baseline' : 'baseline'
    throw new Error(
      `runOptimization: ${label} is incomplete (${rootCoverage.scorableCellIds.length}/${rootCoverage.expectedCellIds.length} designed cells scorable) — ${formatCoverageFailures(rootCoverage)}. Refusing to optimize against an incomplete incumbent.`,
    )
  }
}

/** Run the caller's analysis over the previous generation (or the baseline) and keep its findings. */
async function analyzePreviousGeneration<TScenario extends Scenario, TArtifact>(
  run: OptimizationRun<TScenario, TArtifact>,
  earlier: SearchLedgerState,
  generation: number,
  root: SearchNodeId,
  rootRunDir: string,
): Promise<void> {
  const { opts, nodes, policy, costLedger, runDir } = run
  const previous = generation - 1
  const nodeIds =
    previous < 0 ? [root] : nodes.expansionNodes(earlier, nodes.generations(earlier)[previous]!)
  const candidates = nodeIds.map((nodeId) => {
    const campaign = nodes.campaign(earlier, nodeId)
    return {
      surfaceHash: surfaceHash(nodes.surface(earlier, nodeId)),
      campaign,
      composite: campaignMeanCompositeOrNull(campaign),
    }
  })
  const history = nodes.history(earlier, policy)
  if (candidates.some(({ campaign }) => campaign.cells.length > 0)) {
    const fresh = await opts.analyzeGeneration!({
      generation: previous,
      runDir: previous < 0 ? rootRunDir : `${runDir}/candidates`,
      candidates,
      history,
      costLedger,
      costPhase: previous < 0 ? 'analysis.baseline' : 'analysis.generation',
    })
    if (!Array.isArray(fresh)) {
      throw new TypeError('runOptimization: analyzeGeneration must return an array')
    }
    run.findings = immutableProposalSnapshot(
      assertProposalFindings(fresh, 'runOptimization analysis findings'),
      'analysis findings',
    )
  }
}

/** The frozen view of the search the caller's proposer reads. */
function proposeContext<TScenario extends Scenario, TArtifact>(
  run: OptimizationRun<TScenario, TArtifact>,
  request: Parameters<SearchProposerPort<MutableSurface>['propose']>[0],
  state: SearchLedgerState,
  generation: number,
  root: SearchNodeId,
  proposalHistory: ReadonlyArray<GenerationRecord>,
): ProposeContext<ProposalFinding> {
  const { opts, nodes, costLedger } = run
  const parent = request.parents[0]!
  return Object.freeze({
    currentSurface: immutableProposalSnapshot(parent.artifact, 'current surface'),
    operator: request.operator,
    parents: immutableProposalSnapshot(
      request.parents.map(({ nodeId, artifact }) => ({
        nodeId,
        artifact: immutableProposalSnapshot(artifact, 'parent surface'),
      })),
      'parents',
    ),
    train: searchProposerView(state),
    summary: renderSearchSummary(state, { split: 'train' }),
    history: proposalHistory,
    findings: immutableProposalSnapshot(
      assertProposalFindings(run.findings, 'runOptimization proposal findings'),
      'findings',
    ),
    populationSize: opts.populationSize,
    generation,
    signal: request.signal,
    baselineOutcome: immutableProposalSnapshot(nodes.outcome(state, root), 'baseline'),
    incumbentOutcome: immutableProposalSnapshot(
      nodes.outcome(state, request.leader),
      'incumbent outcome',
    ),
    parentOutcome: immutableProposalSnapshot(nodes.outcome(state, parent.nodeId), 'parent outcome'),
    maxImprovementShots: opts.maxImprovementShots,
    paretoParents: immutableProposalSnapshot(nodes.frontier(state), 'Pareto parents'),
    costLedger,
    costPhase: 'search.proposal',
  })
}

/** Read the finished search into the leader, its provenance and every generation's measured surfaces. */
function optimizationResult<TScenario extends Scenario, TArtifact>(
  run: OptimizationRun<TScenario, TArtifact>,
  baselineSurface: MutableSurface,
  result: SearchRunResult,
): RunOptimizationResult<TArtifact, TScenario> {
  const { opts, nodes, policy, recorder, costLedger, runDir } = run
  const state = result.state
  const winnerSurface = nodes.surface(state, result.leader)
  const firstEdge = state.edge(state.node(result.leader)!.edgeIds[0]!)!
  const winnerRationale =
    firstEdge.operator === 'seed' || !('sha256' in firstEdge.rationale)
      ? undefined
      : (recorder.readBlob(firstEdge.rationale) as { text: string }).text
  const expansions = nodes.generations(state)
  const generations: RunOptimizationResult<TArtifact, TScenario>['generations'] = nodes
    .history(state, policy)
    .map((record) => ({
      record,
      surfaces: nodes.expansionNodes(state, expansions[record.generationIndex]!).map((nodeId) => {
        const surface = nodes.surface(state, nodeId)
        return {
          surfaceHash: surfaceHash(surface),
          surface,
          campaign: nodes.campaign(state, nodeId),
        }
      }),
    }))
  const baselineCampaign = nodes.campaign(state, state.rootNodeId!)
  const heldOutCells = nodes.heldOutCells(state)
  const readBlob = (ref: Parameters<SearchRecorder['readBlob']>[0]): unknown => {
    try {
      return recorder.readBlob(ref)
    } catch {
      return undefined
    }
  }
  const plan = storedSearchPlan(state, readBlob)
  return {
    generations,
    baselineSurface,
    winnerSurface,
    winnerSurfaceHash: surfaceHash(winnerSurface),
    ...(firstEdge.operator !== 'seed' && firstEdge.label ? { winnerLabel: firstEdge.label } : {}),
    ...(winnerRationale ? { winnerRationale } : {}),
    baselineCampaign,
    cost: withUncapturedAgentSpend(
      costLedger.summary(),
      searchCampaigns({ baselineCampaign, generations, heldOutCells }),
    ),
    searchHistory: recorder.receipt({
      producerId: opts.historyProducerId ?? opts.proposer.kind,
      runId: runDir,
    }),
    paretoFrontier: nodes.frontier(state),
    ...(heldOutCells.length > 0 ? { heldOutCells } : {}),
    ...(result.claim ? { searchClaim: result.claim } : {}),
    ...(result.claimVerification ? { searchClaimVerification: result.claimVerification } : {}),
    ...(plan ? { searchPlan: { plan, report: storedSearchPlanReport(state, readBlob) } } : {}),
  }
}

/** Each distinct campaign a search measured, labeled by its surface, and the
 * selection and test cells, which belong to no proposer-facing campaign but
 * whose agent spend still counts. */
export function searchCampaigns<TArtifact, TScenario extends Scenario>(
  search: Pick<
    RunOptimizationResult<TArtifact, TScenario>,
    'baselineCampaign' | 'generations' | 'heldOutCells'
  >,
) {
  const labeled = new Map<CampaignResult<TArtifact, TScenario>, string>([
    [search.baselineCampaign, 'search.baseline'],
  ])
  for (const generation of search.generations) {
    for (const { surfaceHash: hash, campaign } of generation.surfaces) {
      if (!labeled.has(campaign)) labeled.set(campaign, `search.${hash.slice(0, 12)}`)
    }
  }
  const campaigns = [...labeled].map(([campaign, label]) => ({ label, cells: campaign.cells }))
  const heldOut = search.heldOutCells ?? []
  return heldOut.length === 0
    ? campaigns
    : [...campaigns, { label: 'search.held-out', cells: heldOut }]
}

/** The default ledger and identities when the caller binds none. Revisions are
 * content digests of what the caller declared, and each uri names what its
 * digest covers: the dispatch ref, the proposer kind, the kernel. */
async function defaultBinding<TScenario extends Scenario, TArtifact>(
  opts: RunOptimizationOptions<TScenario, TArtifact>,
  runDir: string,
  storage: CampaignStorage,
): Promise<SearchLedgerBinding> {
  const base = `optimization-${createHash('sha256').update(runDir).digest('hex').slice(0, 16)}`
  const dispatchRef = opts.dispatchRef ?? 'anonymous'
  const identity: SearchRunIdentity = {
    agent: { uri: `dispatch-ref:${dispatchRef}`, revision: hashCanonical({ dispatchRef }) },
    proposer: {
      kind: 'deterministic',
      source: {
        uri: `proposer:${opts.proposer.kind}`,
        revision: hashCanonical({ proposer: opts.proposer.kind }),
      },
    },
    search: SEARCH_KERNEL_SOURCE,
    model: {
      provider: 'unspecified',
      alias: 'unspecified',
      unknown: 'runOptimization was not told which model the agent runs',
    },
  }
  // A composed method can bind its directory to one search. Standalone calls
  // can keep opening new searches after the earlier ones close.
  for (let slot = 1; ; slot++) {
    const dir = slot === 1 ? `${runDir}/search` : `${runDir}/search-${slot}`
    const path = `${dir}/ledger.jsonl`
    const searchId = slot === 1 ? base : `${base}-${slot}`
    // The ledger lives where the run's storage lives: a filesystem run gets
    // the durable file journal; any other storage holds the ledger's text.
    const ledger =
      storage.kind === 'filesystem'
        ? openSearchLedger({ path, searchId })
        : openSearchLedger({ path, searchId, store: storage })
    if (opts.resumeCompletedSearch || !(await ledger.state()).closed) return { ledger, identity }
  }
}

/** Optimization inputs, immutable proposal snapshots, and imported baseline validation. */

export interface PremeasuredOptimizationBaseline<TArtifact, TScenario extends Scenario> {
  /** Hash of the exact surface that produced `campaign`. */
  surfaceHash: string
  /** Complete prior measurement reused by identity, including artifactsByPath. */
  campaign: CampaignResult<TArtifact, TScenario>
}

export interface RunOptimizationOptions<TScenario extends Scenario, TArtifact>
  extends Omit<RunCampaignOptions<TScenario, TArtifact>, 'dispatch'> {
  /** Initial mutable surface (typically system prompt or addendum). */
  baselineSurface: MutableSurface
  /**
   * Complete prior measurement of `baselineSurface`. When present,
   * `runOptimization` validates its surface, scenario split, seed, reps, and
   * normal campaign coverage, then records its cells as the root's instead of
   * dispatching them. Prior spend stays in the imported campaign aggregates and
   * is not added again to this run's CostLedger.
   */
  premeasuredBaseline?: PremeasuredOptimizationBaseline<TArtifact, TScenario>
  /** Dispatcher that takes a surface and a scenario to an artifact. */
  dispatchWithSurface: (
    surface: MutableSurface,
    scenario: TScenario,
    ctx: Parameters<RunCampaignOptions<TScenario, TArtifact>['dispatch']>[1],
  ) => Promise<TArtifact>
  /** The candidate-generation strategy. */
  proposer: SurfaceProposer<ProposalFinding>
  /** Owner of the search receipt when an optimization method wraps the proposer. */
  historyProducerId?: string
  /** Candidates asked of each proposal. */
  populationSize: number
  /** Proposals the search may make. */
  maxGenerations: number
  /** Scales the run's cell lanes: at most `candidateConcurrency *
   * maxConcurrency` cells run at once. Default 1. */
  candidateConcurrency?: number
  /** Reopen the same default ledger after it closes. Use one run directory per
   * method stage so a resumed composition does not regenerate its winner. */
  resumeCompletedSearch?: boolean
  /** DEPTH knob forwarded to the proposer's `propose()`: max iterations the
   *  agentic generator may take per candidate. */
  maxImprovementShots?: number
  /** Search or observed-production findings forwarded to candidate generation. */
  findings?: ReadonlyArray<ProposalFinding>
  /** Findings producer. Before each proposal it runs on the previous
   *  generation's measured candidates (the baseline, as `generation: -1`,
   *  before the first), and what it returns REPLACES `ctx.findings` for that
   *  proposal. The substrate does not import an analyst: the consumer plugs its
   *  trace-analyst registry here, reading the per-candidate `runDir` traces.
   *  When absent, findings stay the static `opts.findings`. Its spend is
   *  booked to the proposal's operation. */
  analyzeGeneration?: (input: {
    generation: number
    runDir: string
    candidates: Array<{
      surfaceHash: string
      campaign: CampaignResult<TArtifact, TScenario>
      composite: number | null
    }>
    history: GenerationRecord[]
    /** Shared run spend account and receipt attribution phase. */
    costLedger?: CostLedgerHandle
    costPhase?: string
  }) => Promise<ReadonlyArray<ProposalFinding>>
  /** Which node each proposal extends, and which node the run keeps. Default
   *  `incumbent()`: the hill climb. `crowdedFrontierParent({ seed })` draws
   *  the parent from the Pareto frontier instead; `aide()` drafts, debugs and
   *  improves with Thompson-sampled parents, and `beam({ width })` expands the
   *  top nodes in turn. Every policy ranks on the scenarios, and the run keeps
   *  the `uniform` allocator, because the proposer reads every candidate's
   *  score on every scenario. */
  policy?: SearchPolicy
  /** Where the search ledger goes and the identities it records. Default: a
   *  ledger at `<runDir>/search/ledger.jsonl`, held in `storage` unless that is
   *  the filesystem, whose identities are the dispatch ref's and proposer's
   *  digests. */
  searchLedger?: SearchLedgerBinding
  /** Describes the artifact from each scenario's worst cell for the proposer
   *  (`scenarios[].emitted`). Return undefined to omit this evidence. Without
   *  a descriptor, the proposer sees an excerpt of a nonblank string artifact. */
  describeArtifact?: DescribeArtifact<TArtifact, TScenario>
  /** How the search is opened. Each default is the value this preset always
   *  used, so a caller that sets nothing gets the same search. */
  search?: RunOptimizationSearchOptions<TScenario>
}

/** The parts of the kernel's path `runOptimization` leaves off unless asked. */
export interface RunOptimizationSearchOptions<TScenario extends Scenario> {
  /** Where the search spends rollouts; its `reps` must equal the run's.
   *  Default `uniform({ reps })`: every candidate on every scenario. Under an
   *  allocator that measures a candidate on part of the scenarios, the
   *  proposer's history reports the part that was measured. */
  allocation?: SearchAllocator
  /** Scenarios the policy and the allocator rank on. The proposer never reads
   *  them. Default: none, and the search ranks on `scenarios`. */
  selectionScenarios?: TScenario[]
  /** Scenarios sealed for the claim: run once, on the baseline and at most
   *  three finalists, when the search stops expanding. A test split needs
   *  `selectionScenarios`, and a `searchLedger` whose identity pins the judge
   *  and whose claim declares a `minimumEffect`. A pool of more than three
   *  candidates is claimed on its top three by selection rank. Default: none,
   *  and the search claims nothing. `runImprovementLoop` refuses it, with
   *  `reservedClaimUsd` and `finalEvidence`: its holdout comparison is its
   *  claim, and its selection scenarios must be disjoint from that holdout. */
  testScenarios?: TScenario[]
  /** Dollars of `costCeiling` held for the claim's cells. Default 0. */
  reservedClaimUsd?: number
  /** The operator's shared record of the units searches have claimed on. The
   *  test scenarios are reserved in it when the search opens. A new search
   *  with test scenarios and a comparison or certification claim is refused
   *  without it. Each scenario is its own unit here, so the claim's
   *  `independentUnit` is `id`. Default: none. */
  finalEvidence?: FinalEvidencePolicy
}

export interface RunOptimizationResult<TArtifact, TScenario extends Scenario> {
  /** One entry per proposal, with the candidates it registered. */
  generations: Array<{
    record: GenerationRecord
    surfaces: Array<{
      surfaceHash: string
      surface: MutableSurface
      campaign: CampaignResult<TArtifact, TScenario>
    }>
  }>
  /** Frozen snapshot of the exact starting surface measured by `baselineCampaign`. */
  baselineSurface: MutableSurface
  winnerSurface: MutableSurface
  winnerSurfaceHash: string
  /** Proposer label for the kept surface; absent when the winner is the baseline. */
  winnerLabel?: string
  /** Proposer rationale for the kept surface, as stored: redacted with the
   *  share profile. Absent when the winner is the baseline. */
  winnerRationale?: string
  baselineCampaign: CampaignResult<TArtifact, TScenario>
  /** Run-wide spend, including agents, proposers, analysts, and judges. */
  cost: CostLedgerSummary
  /** Bounded proof envelope over the search ledger. */
  searchHistory: SearchHistoryReceipt
  /** The non-dominated set of measured surfaces by per-scenario composite. */
  paretoFrontier: ParetoParent[]
  /** The settled selection and test cells: measured, and read by no
   *  proposer-facing campaign. Absent when the search declared neither split. */
  heldOutCells?: CampaignCellResult<TArtifact>[]
  /** The claim on the sealed test scenarios; absent when the search declared none. */
  searchClaim?: SearchClaim
  /** The claim made again from the ledger alone; absent without a claim. */
  searchClaimVerification?: SearchClaimVerification
  /** What the search stated before its first cell, and that plan against the
   *  ledger it closed with (or why there is no comparison; null while the
   *  search is open). Absent when the search opened without a plan. */
  searchPlan?: {
    plan: SearchPlan
    report: SearchPlanReport | SearchPlanReportUnavailable | null
  }
}

function immutableProposalSnapshot<T>(value: T, label: string): T {
  try {
    return deepFreeze(structuredClone(value))
  } catch (cause) {
    throw new TypeError(`runOptimization: proposal ${label} must contain snapshot-safe data`, {
      cause,
    })
  }
}

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value !== 'object' || value === null || seen.has(value)) return value
  seen.add(value)
  for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(value))) {
    if ('value' in descriptor) deepFreeze(descriptor.value, seen)
  }
  return Object.freeze(value)
}

function validatedPremeasuredBaseline<TScenario extends Scenario, TArtifact>(args: {
  input: PremeasuredOptimizationBaseline<TArtifact, TScenario>
  baselineSurface: MutableSurface
  scenarios: TScenario[]
  reps: number
  seed: number
  judges: NonNullable<RunCampaignOptions<TScenario, TArtifact>['judges']>
  dispatchRef: string
  requireJudgeScore: boolean
}): CampaignResult<TArtifact, TScenario> {
  const { input } = args
  if (!surfaceHashMatches(args.baselineSurface, input.surfaceHash)) {
    throw new Error(
      'runOptimization: premeasured baseline surface hash does not match baselineSurface',
    )
  }
  const campaign = input.campaign
  if (campaign.reps !== args.reps) {
    throw new Error(
      `runOptimization: premeasured baseline reps ${campaign.reps} do not match requested reps ${args.reps}`,
    )
  }
  if (campaign.seed !== args.seed) {
    throw new Error(
      `runOptimization: premeasured baseline seed ${campaign.seed} does not match requested seed ${args.seed}`,
    )
  }
  try {
    assertCampaignSplitIdentity(campaign.scenarios, campaign.reps, campaign.splitDigest)
  } catch (error) {
    throw new Error(
      `runOptimization: premeasured baseline has an invalid retained split identity — ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (campaign.splitDigest !== campaignSplitDigest(args.scenarios, args.reps)) {
    throw new Error(
      'runOptimization: premeasured baseline split does not match the requested scenarios',
    )
  }
  const expectedManifest = computeManifestHash({
    scenarios: args.scenarios,
    judges: args.judges,
    dispatchRef: args.dispatchRef,
    seed: args.seed,
    reps: args.reps,
  })
  if (campaign.manifestHash !== expectedManifest) {
    throw new Error(
      'runOptimization: premeasured baseline evaluator identity does not match the requested dispatch and judges',
    )
  }
  const coverage = campaignCoverage(
    campaign.cells,
    args.scenarios,
    args.reps,
    args.requireJudgeScore,
  )
  if (!coverage.complete) {
    throw new Error(
      `runOptimization: premeasured baseline is incomplete (${coverage.scorableCellIds.length}/${coverage.expectedCellIds.length} designed cells scorable) — ${formatCoverageFailures(coverage)}. Refusing to optimize against an incomplete incumbent.`,
    )
  }
  return campaign
}
