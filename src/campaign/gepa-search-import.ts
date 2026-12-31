/**
 * Import an external optimizer's own record into a search ledger.
 *
 * GEPA, SkillOpt, and PRISM search inside their own processes. The evaluation
 * callback's observation log holds every candidate they evaluated, and
 * GEPA's candidate population also names each candidate's parents by index.
 * The importer turns both into ledger events: one node per distinct candidate,
 * one `correlated` edge per population entry (joined by content digest from
 * GEPA's own parent record), and one cell per campaign cell an evaluation
 * measured (one per evaluation for a log that names no cells). Nothing is inferred
 * from timing or order: a candidate with no parent record (a SkillOpt or PRISM
 * candidate, and a candidate GEPA kept out of its population) has an `unknown`
 * edge and no parents.
 */

import { errorMessage } from '../errors'
import { hashCanonical } from '../ledger-core/canonical'
import type { ExternalTextCandidate } from './external-optimizer-contracts'
import type { ExternalOptimizerObservationArtifact } from './external-optimizer-observations'
import type {
  GepaCandidatePopulationArtifact,
  GepaCandidatePopulationCandidate,
} from './gepa-candidate-population'
import { campaignCellSearchResult } from './search-campaign-cell'
import type { SearchHistoryReceipt } from './search-history-receipt'
import { openSearchLedger } from './search-ledger'
import {
  developmentClaim,
  type RegisterSearchNodeInput,
  SearchRecorder,
  type SearchRunIdentity,
  surfaceDiff,
  surfaceNode,
} from './search-ledger-recording'
import type {
  SearchArtifactRef,
  SearchAttemptAccounting,
  SearchExecutionIdentity,
  SearchProposer,
  SearchSplit,
  SearchTask,
  SearchTaskOutcome,
  SearchUnknown,
} from './search-ledger-types'
import type { CampaignStorage } from './storage'
import { surfaceContentHash } from './surface-identity'
import type { MutableSurface, Scenario } from './types'

/** The external optimizers whose searches this module records. */
export type ExternalSearchOptimizer = 'GEPA' | 'SkillOpt' | 'PRISM'

function noRationale(optimizer: ExternalSearchOptimizer): SearchUnknown {
  return {
    unknown: `${optimizer} records no rationale per candidate; its reflection attaches to the proposer operation`,
  }
}

const NO_GEPA_RATIONALE = noRationale('GEPA')

export interface GepaPopulationImport {
  /** Population index to node id. */
  nodeIds: ReadonlyMap<number, string>
  /** Distinct nodes the population maps to. */
  nodes: number
  edges: number
  /** Population entries whose content equals an earlier entry's: one node, a second edge. */
  collapsedDuplicates: number
  /** Proposals whose content equals their own parent, which no edge can express. */
  unchangedProposals: number
}

/**
 * Register GEPA's population as nodes and its parent indices as `correlated`
 * edges. A parentless entry (GEPA's seed) gets a seed edge unless its node is
 * already in the tree, for example the root the caller seeded.
 */
export async function importGepaPopulation(input: {
  recorder: SearchRecorder
  population: GepaCandidatePopulationArtifact
  proposer: SearchProposer
  /** How a candidate becomes a node. Default: its text or component surface. */
  node?: (candidate: GepaCandidatePopulationCandidate) => RegisterSearchNodeInput
  /** How a parent-to-child diff is stored. Default: the surface diff. */
  diff?: (
    parent: GepaCandidatePopulationCandidate,
    child: GepaCandidatePopulationCandidate,
  ) => SearchArtifactRef | SearchUnknown
}): Promise<GepaPopulationImport> {
  const { recorder, population } = input
  const node =
    input.node ?? ((candidate) => surfaceNode(recorder, externalSurface(candidate.candidate)))
  const diff =
    input.diff ??
    ((parent, child) =>
      surfaceDiff(recorder, externalSurface(parent.candidate), externalSurface(child.candidate)))
  const nodeIds = new Map<number, string>()
  const byIndex = new Map(population.candidates.map((candidate) => [candidate.index, candidate]))
  const seenNodes = new Set<string>()
  let edges = 0
  let collapsedDuplicates = 0
  let unchangedProposals = 0
  for (const candidate of population.candidates) {
    const { nodeId } = await recorder.registerNode(node(candidate))
    if (seenNodes.has(nodeId)) collapsedDuplicates += 1
    seenNodes.add(nodeId)
    nodeIds.set(candidate.index, nodeId)

    const parentIndices = [
      ...new Set(candidate.parentIndices.filter((index): index is number => index !== null)),
    ]
    const parents: Array<{ nodeId: string; candidate: GepaCandidatePopulationCandidate }> = []
    for (const index of parentIndices) {
      const parentNodeId = nodeIds.get(index)
      const parent = byIndex.get(index)
      if (parentNodeId === undefined || parent === undefined) {
        throw new Error(
          `GEPA candidate ${candidate.index} names parent ${index}, which precedes no population entry`,
        )
      }
      if (parentNodeId === nodeId) continue
      if (!parents.some((known) => known.nodeId === parentNodeId)) {
        parents.push({ nodeId: parentNodeId, candidate: parent })
      }
    }
    if (parentIndices.length > 0 && parents.length === 0) {
      unchangedProposals += 1
      continue
    }
    if (parents.length === 0) {
      const state = await recorder.state()
      if ((state.node(nodeId)?.edgeIds.length ?? 0) > 0) continue
      await recorder.recordEdge({
        childNodeId: nodeId,
        parents: [],
        operator: 'seed',
        attribution: 'correlated',
        proposer: null,
        proposalKey: `gepa:${population.runId}:${candidate.index}`,
        rationale: NO_GEPA_RATIONALE,
        diffs: [],
        label: `GEPA seed candidate ${candidate.index}`,
      })
      edges += 1
      continue
    }
    await recorder.recordEdge({
      childNodeId: nodeId,
      parents: parents.map((parent) => parent.nodeId),
      operator: parents.length > 1 ? 'merge' : 'improve',
      attribution: 'correlated',
      proposer: input.proposer,
      proposalKey: `gepa:${population.runId}:${candidate.index}`,
      rationale: NO_GEPA_RATIONALE,
      diffs: parents.map((parent) => diff(parent.candidate, candidate)),
      label: `GEPA candidate ${candidate.index}`,
    })
    edges += 1
  }
  return { nodeIds, nodes: seenNodes.size, edges, collapsedDuplicates, unchangedProposals }
}

export interface GepaEvaluationImport {
  /** Ledger cells recorded: one per distinct measured campaign cell, plus one
   *  per evaluation logged without its cells. */
  cells: number
  /** Distinct campaign cells the evaluations' measurements named. */
  measuredCells: number
  /** Evaluations answered from cells an earlier request measured; each adds no cell. */
  reusedRequests: number
  /** Nodes of candidates GEPA evaluated but kept out of its population. */
  unrecordedParentNodeIds: string[]
}

/**
 * Record the callback's evaluations as `external` cells. An evaluation that
 * carries its measurement records each campaign cell it names once, through
 * `campaignCellSearchResult`, so the ledger holds the cell's own outcome,
 * dimensions, tokens, cost, model, duration, attempt and trace; a request
 * answered from an earlier request's cells adds none. A refusal that measured
 * cells before it was refused records them the same way, with their real
 * accounting and an `evaluation-refused` outcome; for an evaluation whose
 * campaign threw, that is every cell it settled, and each cell the throw
 * interrupted with unknown accounting. An evaluation logged
 * without cells (a log written before the callback recorded them, or a
 * refusal that measured nothing) records one cell whose accounting is
 * unknown. A candidate that is not yet a node (GEPA evaluated it on a
 * minibatch and discarded it, or SkillOpt, which reports no parents, proposed
 * it) is registered with an `unknown` edge.
 */
export async function importExternalEvaluations(input: {
  recorder: SearchRecorder
  observations: Pick<ExternalOptimizerObservationArtifact, 'observations'>
  proposer: SearchProposer
  identity: SearchExecutionIdentity
  /** The split each evaluated example belongs to. */
  splitOf: (exampleId: string) => SearchSplit
  /** The optimizer that proposed the candidates. Default GEPA. */
  optimizer?: ExternalSearchOptimizer
}): Promise<GepaEvaluationImport> {
  const { recorder } = input
  const optimizer = input.optimizer ?? 'GEPA'
  const lane = `${optimizer.toLowerCase()}-evaluation-callback`
  const reps = new Map<string, number>()
  const recordedCells = new Set<string>()
  const unrecorded: string[] = []
  let cells = 0
  let reusedRequests = 0
  for (const observation of input.observations.observations) {
    // A failed evaluation is logged as a refusal, but it ran and consumed an
    // evaluation, so it is an unscored cell. Other refusals never ran.
    const ran =
      observation.kind === 'evaluation' ||
      (observation.kind === 'refusal' && observation.reason === 'evaluation-failed')
    if (!ran || observation.candidate === undefined || observation.exampleId === undefined) continue
    const candidateHash = observation.candidateHash!
    const exampleId = observation.exampleId
    const surface = externalSurface(observation.candidate)
    const registered = await recorder.registerNode(surfaceNode(recorder, surface))
    const state = await recorder.state()
    if ((state.node(registered.nodeId)?.edgeIds.length ?? 0) === 0) {
      await recorder.recordEdge({
        childNodeId: registered.nodeId,
        parents: [],
        operator: 'improve',
        attribution: 'unknown',
        proposer: input.proposer,
        proposalKey: `${optimizer.toLowerCase()}-evaluated:${candidateHash}`,
        rationale: noRationale(optimizer),
        diffs: [],
        label:
          optimizer === 'GEPA'
            ? 'GEPA proposal outside its population'
            : `${optimizer} proposal without a parent record`,
      })
      unrecorded.push(registered.nodeId)
    }
    const split = input.splitOf(exampleId)
    // A refusal that ran carries the cells it measured before it was refused.
    const { measurement } = observation
    const refused = observation.kind === 'refusal'
    const allocate = async (): Promise<string> => {
      const repKey = `${registered.nodeId}\u0000${exampleId}`
      const rep = reps.get(repKey) ?? 0
      reps.set(repKey, rep + 1)
      return recorder.allocateCell({
        nodeId: registered.nodeId,
        taskId: exampleId,
        split,
        rep,
        stage: 'external',
        ...(measurement === undefined ? {} : { lane }),
      })
    }
    if (measurement !== undefined) {
      if (measurement.source === 'reused') reusedRequests += 1
      for (const cell of measurement.cells) {
        // A campaign cell id is unique within its campaign only; the
        // candidate, the case and the attempt name the measurement.
        const key = hashCanonical({
          candidateHash,
          exampleId,
          cellId: cell.cellId,
          attempt: cell.attempt,
        })
        if (recordedCells.has(key)) continue
        recordedCells.add(key)
        const result = campaignCellSearchResult(cell, { execution: input.identity, lane })
        await recorder.settleCell({
          cellId: await allocate(),
          attempt: 1,
          ...result,
          ...(refused ? { outcome: refusedAfterMeasurement(result.outcome) } : {}),
        })
        cells += 1
      }
      continue
    }
    await recorder.settleCell({
      cellId: await allocate(),
      attempt: 1,
      outcome:
        observation.kind === 'evaluation'
          ? evaluationOutcome(observation.response)
          : {
              status: 'errored',
              metrics: {},
              error: {
                code: 'evaluation-failed',
                message: 'the evaluation callback failed before a score',
                retryable: false,
              },
            },
      accounting: {
        tokens: { status: 'unknown', reason: 'the evaluation callback meters tokens per run' },
        cost: {
          status: 'unknown',
          knownLowerBoundUsd: 0,
          reason: 'the evaluation callback meters cost per run, not per evaluation',
        },
      },
      identity: input.identity,
    })
    cells += 1
  }
  return {
    cells,
    measuredCells: recordedCells.size,
    reusedRequests,
    unrecordedParentNodeIds: unrecorded,
  }
}

/**
 * A cell the callback measured and then refused to return to the optimizer,
 * for example because its evidence did not fit the bound. Its accounting and
 * metrics are the measurement's, since the spend was real; it is unscored,
 * because the optimizer received no score, and the error names what the
 * measurement found.
 */
function refusedAfterMeasurement(measured: SearchTaskOutcome): SearchTaskOutcome {
  const found =
    measured.status === 'errored'
      ? `an unscored cell (${measured.error.code}: ${measured.error.message})`
      : `a ${measured.status} cell scoring ${measured.score}`
  return {
    status: 'errored',
    metrics: measured.metrics,
    error: {
      code: 'evaluation-refused',
      message: `the evaluation callback refused the evaluation after measuring ${found}; the optimizer received no score`,
      retryable: false,
    },
  }
}

/** GEPA's callback response. A `failed` evaluation carries a penalty score for
 * the optimizer that is not a measurement, so the cell is unscored. */
function evaluationOutcome(response: unknown): SearchTaskOutcome {
  const record = (response ?? {}) as {
    score?: unknown
    info?: { status?: unknown; notes?: unknown }
  }
  if (
    record.info?.status === 'scored' &&
    typeof record.score === 'number' &&
    Number.isFinite(record.score)
  ) {
    return { status: 'passed', score: record.score, metrics: { score: record.score } }
  }
  return {
    status: 'errored',
    metrics: {},
    error: {
      code: 'evaluation-failed',
      message:
        typeof record.info?.notes === 'string' && record.info.notes.trim().length > 0
          ? record.info.notes.trim()
          : 'the evaluation produced no score',
      retryable: false,
    },
  }
}

/** An optimizer candidate as the mutable surface it represents. */
export function externalSurface(candidate: ExternalTextCandidate): MutableSurface {
  return typeof candidate === 'string' ? candidate : { kind: 'components', components: candidate }
}

/** What opens the ledger of an external search. */
interface ExternalSearchOpeningInput {
  name: string
  path: string
  searchId: string
  identity: SearchRunIdentity
  storage: CampaignStorage
  seed: number
  baselineSurface: MutableSurface
  trainScenarios: readonly Scenario[]
  selectionScenarios: readonly Scenario[]
  evaluationLimit: number
  /** Campaign cells one evaluation runs: the evaluation campaign's `reps`. Default 1. */
  repsPerEvaluation?: number
}

/** What `recordGepaSearch` and `recordSkillOptSearch` share. */
interface ExternalSearchRecordInput extends ExternalSearchOpeningInput {
  /** For a resumed run, those of every attempt, oldest first: the ledger holds the whole run. */
  observations: Pick<ExternalOptimizerObservationArtifact, 'observations'>
  generationAccounting: SearchAttemptAccounting
}

/**
 * Write GEPA's finished search into its ledger: the baseline as the seeded
 * root, the population as nodes with `correlated` edges, every callback
 * evaluation as an `external` cell, GEPA's proposer spend as one operation,
 * the version the run returned as the selected node, and the close. That is
 * GEPA's choice, unless `selected` names another one. GEPA's own selection is a
 * budget decision, so the ledger carries no claim; the final comparison runs
 * outside this search.
 *
 * A composed recipe's population merges every stage's. A recipe whose engines
 * keep none reports none: pass `population: null` and GEPA's
 * returned best as `selected`, and every evaluated candidate enters with an
 * `unknown` edge, as SkillOpt's do.
 */
export async function recordGepaSearch(
  input: ExternalSearchRecordInput &
    (
      | { population: GepaCandidatePopulationArtifact; selected?: MutableSurface }
      | { population: null; selected: MutableSurface }
    ),
): Promise<SearchHistoryReceipt> {
  if (input.population === null) return recordExternalSearch({ ...input, optimizer: 'GEPA' })
  const { population, selected } = input
  const best = population.candidates.find((candidate) => candidate.index === population.bestIndex)
  if (!best) {
    throw new Error(`GEPA candidate population has no bestIndex entry ${population.bestIndex}`)
  }
  return recordExternalSearch({
    ...input,
    population,
    optimizer: 'GEPA',
    selected: selected ?? externalSurface(best.candidate),
    optimizerChoice: externalSurface(best.candidate),
  })
}

/**
 * Write SkillOpt's finished search into its ledger: the baseline as the seeded
 * root, every candidate SkillOpt evaluated as a node with an `unknown` edge
 * (SkillOpt reports no parents), every callback evaluation as an `external`
 * cell, SkillOpt's optimizer spend as one operation, SkillOpt's choice as the
 * selected node, and the close. Like GEPA's, the ledger carries no claim.
 */
export async function recordSkillOptSearch(
  input: ExternalSearchRecordInput & { selected: MutableSurface },
): Promise<SearchHistoryReceipt> {
  return recordExternalSearch({ ...input, optimizer: 'SkillOpt', population: null })
}

async function openExternalSearch(
  input: ExternalSearchOpeningInput & { optimizer: ExternalSearchOptimizer },
) {
  const { identity } = input
  const policyName = input.optimizer.toLowerCase()
  const repsPerEvaluation = input.repsPerEvaluation ?? 1
  if (!Number.isSafeInteger(repsPerEvaluation) || repsPerEvaluation <= 0) {
    throw new Error(`${input.name}: repsPerEvaluation must be a positive safe integer`)
  }
  const tasks = (scenarios: readonly Scenario[]): SearchTask[] =>
    scenarios.map((scenario) => ({
      taskId: scenario.id,
      unitId: scenario.id,
      source: { uri: `scenario://${scenario.id}`, revision: hashCanonical(scenario) },
    }))
  const train = tasks(input.trainScenarios)
  const selection = tasks(input.selectionScenarios)
  const taskSet = hashCanonical({ train, selection })
  const recorder = await SearchRecorder.open(
    {
      ledger: openSearchLedger({ path: input.path, searchId: input.searchId }),
      storage: input.storage,
    },
    {
      subject: identity.subject ?? input.name,
      process: { name: input.name, executionRef: identity.search },
      artifactKind: 'prompt',
      objective: {
        metric: 'score',
        direction: 'maximize',
        judge: identity.judge ?? {
          unknown:
            'the evaluation callback judges through caller functions without a pinned source',
        },
        claim: identity.claim ?? developmentClaim(taskSet),
      },
      splits: { train, selection, test: [], heldOutUnits: true },
      policy: { expansion: policyName, allocation: policyName, seed: input.seed },
      budget: {
        maxUsd: null,
        // Each accepted evaluation measures at most one cell per rep; a reused
        // request measures none.
        maxCells: input.evaluationLimit * repsPerEvaluation,
        maxNodes: null,
        deadline: null,
        maxConcurrency: null,
        reservedClaimUsd: 0,
      },
      containment: null,
      derivedFrom: null,
      identity: {
        model: identity.model,
        agent: identity.agent,
        benchmark: { uri: `optimizer://${input.name}`, revision: taskSet },
      },
    },
  )
  return { recorder, train, taskSet }
}

/**
 * Refuse a GEPA run whose ledger already belongs to another search, or was opened with other
 * settings. Call it before the run spends anything. It writes nothing.
 */
export async function assertGepaSearchLedger(input: ExternalSearchOpeningInput): Promise<void> {
  const { name, path, searchId } = input
  try {
    const { header } = await openSearchLedger({ path, searchId }).state()
    if (header) await openExternalSearch({ ...input, optimizer: 'GEPA' })
  } catch (cause) {
    throw new Error(
      `${name}: nothing was run, because the search ledger cannot record this run: ${errorMessage(cause)}. Give it another searchLedger.path or runDir`,
      { cause },
    )
  }
}

export async function recordExternalSearch(
  input: ExternalSearchRecordInput & {
    optimizer: ExternalSearchOptimizer
    population: GepaCandidatePopulationArtifact | null
    /** The surface the run returned. */
    selected: MutableSurface
    /** The surface the optimizer chose, when the run may have returned another one. */
    optimizerChoice?: MutableSurface
  },
): Promise<SearchHistoryReceipt> {
  const { identity, population, optimizer } = input
  const policyName = optimizer.toLowerCase()
  const { recorder, train, taskSet } = await openExternalSearch(input)
  const root = await recorder.registerNode(surfaceNode(recorder, input.baselineSurface))
  await recorder.recordEdge({
    childNodeId: root.nodeId,
    parents: [],
    operator: 'seed',
    attribution: 'explicit',
    proposer: null,
    proposalKey: 'baseline',
    rationale: { unknown: 'the baseline is the caller-supplied starting surface' },
    diffs: [],
    label: 'baseline',
  })
  const operationId = `${policyName}-proposals`
  await recorder.startOperation({ operationId, operationKind: 'candidate-generation' })
  const proposer = {
    kind: 'optimizer' as const,
    name: input.name,
    operationId,
    source: identity.proposer.source,
  }
  const imported = population && (await importGepaPopulation({ recorder, population, proposer }))
  const kept = imported && new Set([root.nodeId, ...imported.nodeIds.values()])
  const trainIds = new Set(train.map((task) => task.taskId))
  await importExternalEvaluations({
    recorder,
    observations: input.observations,
    proposer,
    identity: {
      model: identity.model,
      agent: identity.agent,
      benchmark: { uri: `optimizer://${input.name}`, revision: taskSet },
    },
    splitOf: (exampleId) => (trainIds.has(exampleId) ? 'train' : 'selection'),
    optimizer,
  })
  // The optimizer's choice is a node unless no evaluation ever reached it.
  const chosen = await recorder.registerNode(surfaceNode(recorder, input.selected))
  if (((await recorder.state()).node(chosen.nodeId)?.edgeIds.length ?? 0) === 0) {
    await recorder.recordEdge({
      childNodeId: chosen.nodeId,
      parents: [],
      operator: 'improve',
      attribution: 'unknown',
      proposer,
      proposalKey: `${policyName}-selected`,
      rationale: noRationale(optimizer),
      diffs: [],
      label: `${optimizer} choice without an evaluation`,
    })
  }
  await recorder.recordOperation({
    operationId,
    operationKind: 'candidate-generation',
    execution: identity.proposer,
    outcome: { status: 'completed' },
    accounting: input.generationAccounting,
  })
  // Read everything the decisions need before the first decision moves the ledger.
  const state = await recorder.state()
  const nodes = state.nodes()
  const best = chosen.nodeId
  const replaced =
    input.optimizerChoice !== undefined &&
    surfaceContentHash(input.optimizerChoice) !== surfaceContentHash(input.selected)
  const bestScored = state.cells({ nodeId: best }).some((cell) => cell.score !== null)
  // GEPA chooses by its aggregate selection score; SkillOpt by its own validation.
  const rule = replaced
    ? `${policyName}-choice-replaced`
    : population
      ? 'gepa-best-aggregate'
      : `${policyName}-choice`
  const basis = population ? 'its aggregate selection score' : 'its own validation'
  for (const node of nodes) {
    if (node.nodeId === best && bestScored) {
      await recorder.decideNode({
        nodeId: node.nodeId,
        decision: { status: 'selected' },
        rule,
        reason: replaced
          ? `The run returned this candidate: ${optimizer}'s own choice scored lower wherever both ran`
          : `${optimizer} chose this candidate by ${basis}`,
      })
    } else if (kept && !kept.has(node.nodeId)) {
      await recorder.decideNode({
        nodeId: node.nodeId,
        decision: { status: 'pruned' },
        rule: 'gepa-population',
        reason: 'GEPA evaluated the candidate and kept it out of its population',
      })
    } else {
      await recorder.decideNode({
        nodeId: node.nodeId,
        decision: node.nodeId === best ? { status: 'invalid' } : { status: 'rejected' },
        rule,
        reason:
          node.nodeId === best
            ? `${optimizer} chose this candidate, but no evaluation of it was scored`
            : replaced
              ? 'The run returned another candidate'
              : `${optimizer} chose another candidate`,
      })
    }
  }
  await recorder.close({ reason: 'budget', claim: null })
  return recorder.receipt({ producerId: input.name, runId: input.searchId })
}
