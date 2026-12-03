/**
 * `runDesignSearch` runs a pool of designs through the kernel's full path.
 *
 * A design is a program another package runs; this preset never reads it. The
 * caller hands over a control, the designs written before the search, a pinned
 * dataset, a seed, lanes and a callback that runs one design on one task. The
 * preset turns every part of the path on:
 *
 * - before any cell, the search states its plan (`../search-plan`): cells per
 *   rung, dollars, days, the effect its claim can resolve and the chance the
 *   best design survives the screen, sized with a noise floor of the control
 *   when one is given (`runDesignNoiseFloor`), and stores it in the header; a
 *   plan a setting refuses opens nothing;
 * - the task draw (test, selection and train units) is made from the dataset
 *   and the seed, from the units no other search holds as sealed evidence in
 *   the operator's shared final-evidence ledger, and written to the ledger
 *   header before any cell;
 * - every pool design is registered through the proposer port's intake, in a
 *   seeded order, before any cell is allocated;
 * - `asha` screens the designs on the selection split and measures further the
 *   ones that rank, and its random-promotion share measures some it dropped,
 *   so the screen's false-drop rate can be read afterwards; train units are
 *   run only for a follow-on proposer to read;
 * - the sealed test split is run once, on the control and at most the claim
 *   form's finalists (3 by default), and the search closes with the claim
 *   made from it, in the form the header registers: contrasts, an estimate
 *   when a contrast cannot reach power, the outcome, and the judge's error on
 *   planted items; a pool larger than the finalist limit is claimed only on
 *   its best by screen rank;
 * - a dollar cap bounds the search, with the claim's cells reserved under it
 *   from the start;
 * - the drawn test units are reserved in the operator's shared final-evidence
 *   ledger when the search opens, so no other search claims on them;
 * - every cell of one task unit runs on one lane, so no comparison between
 *   arms on a unit mixes two lanes.
 *
 * Everything the kernel would refuse before its first cell is refused before
 * the ledger is written or a sealed unit reserved (`openKernelSearch`).
 *
 * At close the result reports the plan against what the ledger realized,
 * each node's estimate partially pooled toward its peers beside its raw mean,
 * the screen's false-drop rate, and, with run records, each node's
 * organization: its score as assigned and as formed and its formation rate.
 *
 * The ledger is the only checkpoint: calling again with the same options on
 * the same ledger continues an interrupted search.
 */
import type { EvaluationClaim } from '../../experiment/claim'
import type { OrganizationInvariant } from '../../organization/invariants'
import type { OrganizationRecord } from '../../organization/record'
import {
  ORGANIZATION_ATTRIBUTION_KEY,
  ORGANIZATION_ATTRIBUTION_SCHEMA,
  type OrganizationLensData,
  organizationLens,
} from '../../organization/search-join'
import {
  type ReportedEstimatesData,
  reportedEstimates,
} from '../../search/lenses/reported-estimates'
import { type ScreenFalseDropData, screenFalseDrop } from '../../search/lenses/screen-false-drop'
import { type AshaOptions, asha, type SearchAllocator } from '../allocation'
import {
  captureClaimEvidencePolicy,
  type FinalEvidencePolicy,
  finalUnitsHeldElsewhere,
} from '../final-evidence'
import type { NoiseFloorRecord } from '../noise-floor'
import { searchClaimReserveUsd } from '../search-claim'
import { type SearchDesign, type SearchDesignFactors, searchDesignCodec } from '../search-design'
import {
  type RunSearchOptions,
  runSearch,
  type SearchCellResult,
  type SearchCellWork,
  type SearchLane,
  type SearchProposerPort,
  type SearchRunResult,
} from '../search-kernel'
import {
  kernelSearchOpening,
  openKernelSearch,
  readSearchHeaderRecord,
} from '../search-kernel-opening'
import {
  type SearchLaneBlockReport,
  searchLaneBlockReport,
  searchLaneBlocks,
} from '../search-lane-blocks'
import type { SearchLedger } from '../search-ledger'
import { resolveSearchClaimForm } from '../search-ledger-constraints'
import { readSearchBlob, SearchRecorder, searchOpeningHeader } from '../search-ledger-recording'
import type {
  SearchArtifactRef,
  SearchClaimForm,
  SearchExecutionIdentity,
  SearchNodeStatus,
  SearchSourceRef,
  SearchTask,
} from '../search-ledger-types'
import {
  openSearchPlan,
  type SearchPlan,
  type SearchPlanReport,
  type SearchPlanReportUnavailable,
  type SearchPlanRequest,
  storedSearchPlan,
  storedSearchPlanReport,
} from '../search-plan'
import { incumbent, type SearchPolicy } from '../search-policy'
import { searchPoolProposer } from '../search-pool-proposer'
import {
  drawSearchTasks,
  SEARCH_TASK_DRAW_ROLE,
  type SearchTaskDraw,
  type SearchTaskDrawOptions,
  verifySearchTaskDraw,
} from '../search-task-draw'
import type { CampaignStorage } from '../storage'
import type { Scenario } from '../types'
import { type NoiseFloorRun, noiseFloorOpening, runNoiseFloor } from './run-noise-floor'

export interface RunDesignSearchOptions<
  TSpec,
  TFactors extends SearchDesignFactors = SearchDesignFactors,
> {
  /** The search's ledger; its blobs are stored beside it. */
  ledger: SearchLedger
  storage?: CampaignStorage
  /** What the designs are designs of, for example `team/structure`. */
  subject: string
  /** The design every other design is compared with: the search's root. */
  control: SearchDesign<TSpec, TFactors>
  /** Designs written before the search. Each is registered before any cell runs. */
  pool: ReadonlyArray<SearchDesign<TSpec, TFactors>>
  /** The pinned dataset and how many of its units each split draws. Units the
   * shared final-evidence ledger holds for another search are added to
   * `exclude` when the search opens. */
  tasks: Omit<SearchTaskDrawOptions, 'seed'>
  /** Seeds the task draw, the registration order, the lane blocks and the allocator. */
  seed: number
  objective: {
    metric: string
    direction: 'maximize' | 'minimize'
    /** The pinned judge. A claim with an unpinned judge cannot ship. */
    judge: SearchSourceRef
    /** What the claim may be used for; it must declare a `minimumEffect`. */
    claim: EvaluationClaim
    /** The claim's form: its finalist limit, contrasts beyond each finalist
     * against the control, what an underpowered contrast becomes, the outcome
     * read per unit, a bound on the judge's error on planted items, and
     * grading methods. Default: every field at its default
     * (`resolveSearchClaimForm`). */
    claimForm?: SearchClaimForm
  }
  /** The operator's shared record of the units searches have claimed on. The
   * drawn test units are reserved in it when the search opens, and a draw
   * whose test units an earlier search reserved is refused. A new search with
   * a comparison or certification claim on a file ledger is refused without
   * it, and continuing a search needs the policy it was opened with. Each
   * task is one scenario of the policy: its id is the task id, and its unit
   * is written where the claim's `independentUnit` reads it, so that path may
   * not start with `id` or `kind`. */
  finalEvidence?: FinalEvidencePolicy
  /** The agent and model the designs run on. */
  identity: Omit<SearchExecutionIdentity, 'benchmark'>
  lanes: readonly SearchLane[]
  /** Run one design on one task. An environment fault is an `errored`
   * outcome; a rejection stops the search. */
  run: (work: SearchCellWork<SearchDesign<TSpec, TFactors>>) => Promise<SearchCellResult>
  /** The result of `work.runId` when the executor still holds it. Default:
   * nothing is held, so an attempt a stopped search left unsettled runs again. */
  adopt?: (work: SearchCellWork<SearchDesign<TSpec, TFactors>>) => Promise<SearchCellResult | null>
  budget: {
    /** The dollar cap of the whole search, claim included. */
    maxUsd: number
    /** Held under the cap for the claim's cells. Default: the control and the
     * claim form's finalists on every test task at the dearest lane's cell price. */
    reservedClaimUsd?: number
    /** Default: unset. */
    maxCells?: number
    /** Default: the control and the pool, or unset with a follow-on proposer. */
    maxNodes?: number
    /** ISO time after which nothing new starts but the claim. Default: unset. */
    deadline?: string
    /** Default: unset; the lanes' capacities bound it. */
    maxConcurrency?: number
  }
  /** The screen's shape. Default: `asha()`, with `trainUnits` 0 when no
   * follow-on proposer is given: train cells are a proposer's feedback and
   * never enter a rank, so without one nothing reads them. Its
   * `randomPromotion` share (default 0) measures dropped designs one rung
   * further, which the result's `screen` reads. */
  allocation?: AshaOptions
  /**
   * The plan the search states before its first cell (`SearchPlanRequest`).
   * The preset fills in the designs, the allocator, one tier on the lanes
   * priced at the dearest lane's cell, a continuous outcome, the unused task
   * units of the dataset and the noise floor; fields given here replace
   * those. A plan given no input records its flags without warning. `false`
   * opens without a plan. A refused plan throws before the ledger is written
   * or a sealed unit reserved.
   */
  plan?: Partial<SearchPlanRequest> | false
  /** A noise floor of the control on these lanes, executor and judge
   * (`runDesignNoiseFloor`). The plan sizes the claim with its paired
   * variance and flags a minimum effect under it. Default: none. */
  noiseFloor?: NoiseFloorRecord
  /**
   * How each design's organization is read from the run records of its cells.
   * Default: not read, and the result's `organization` is null.
   */
  organization?: {
    /** The invariants a design declares: what its run must show for the
     * organization it means to build to count as formed. A pool design's
     * are stored with the intake that registers it; the control's are read
     * from here. Default: none declared. */
    invariants?: (
      design: SearchDesign<TSpec, TFactors>,
    ) => readonly OrganizationInvariant[] | undefined
    /** The run record a cell's run produced, by the trace id its settled
     * attempt recorded or its run id; undefined when there is none. */
    record: (runRecordId: string) => OrganizationRecord | undefined
    /** Level of each formation-rate interval. Default `DEFAULT_FORMATION_CONFIDENCE`. */
    formationConfidence?: number
  }
  /** Which node a follow-on proposal extends. Default: `incumbent()`. */
  policy?: SearchPolicy
  /** Derives further designs once the pool is screened. Default: none; the
   * pool is the whole search. */
  proposer?: SearchProposerPort<SearchDesign<TSpec, TFactors>>
  /** Proposals the follow-on proposer may make. Default: unset. */
  maxExpansions?: number
  admit?: RunSearchOptions<SearchDesign<TSpec, TFactors>>['admit']
  beforeClaim?: RunSearchOptions<SearchDesign<TSpec, TFactors>>['beforeClaim']
  /** Attempts per cell for retryable environment errors. Default 3. */
  maxAttempts?: number
  signal?: AbortSignal
  /** Milliseconds since the epoch. Default `Date.now`. */
  now?: () => number
}

export interface RunDesignSearchResult<
  TSpec,
  TFactors extends SearchDesignFactors = SearchDesignFactors,
> extends SearchRunResult {
  /** The draw the header binds. */
  taskDraw: SearchTaskDraw
  /** Every design in the ledger, the control first, in registration order. */
  designs: Array<{
    nodeId: string
    design: SearchDesign<TSpec, TFactors>
    status: SearchNodeStatus | null
  }>
  /** The lanes each task unit's cells ran on; `split` is empty when every block held. */
  laneBlocks: SearchLaneBlockReport
  /** The plan stated before the first cell, and that plan against the closed
   * ledger (or why there is no comparison; null while the search is open).
   * Null when the search opened without a plan. */
  plan: {
    plan: SearchPlan
    report: SearchPlanReport | SearchPlanReportUnavailable | null
  } | null
  /** Each node's raw estimate against the control beside the one to report:
   * its test gain when it ran test cells, else its mean partially pooled
   * toward its peers (`reportedEstimates`). */
  estimates: ReportedEstimatesData
  /** How often the screen dropped a design it should have kept, from the
   * designs the random-promotion share measured; a null rate without a share. */
  screen: ScreenFalseDropData
  /** Each node's organization: its score as assigned (primary) and as formed
   * (secondary), its formation rate and its features (`organizationLens`).
   * Null without `organization`. */
  organization: OrganizationLensData | null
}

/** Run a pool of designs to a sealed claim, or continue the search its ledger holds. */
export async function runDesignSearch<
  TSpec,
  TFactors extends SearchDesignFactors = SearchDesignFactors,
>(
  options: RunDesignSearchOptions<TSpec, TFactors>,
): Promise<RunDesignSearchResult<TSpec, TFactors>> {
  const setup = await designSearchSetup(options)
  const { control, pool, lanes } = options
  const { codec, splits, draw, allocation, policy } = setup
  const invariantsOf = options.organization?.invariants
  const attribution = (design: SearchDesign<TSpec, TFactors>) => {
    const invariants = invariantsOf?.(design)
    return invariants === undefined
      ? undefined
      : {
          [ORGANIZATION_ATTRIBUTION_KEY]: {
            schema: ORGANIZATION_ATTRIBUTION_SCHEMA,
            invariants: [...invariants],
          },
        }
  }
  const proposer = searchPoolProposer<SearchDesign<TSpec, TFactors>>({
    candidates: pool.map((design) => {
      const declared = attribution(design)
      return {
        artifact: design,
        label: design.label,
        ...(declared ? { attribution: declared } : {}),
      }
    }),
    codec,
    followOn: options.proposer,
  })
  const plan = designSearchPlan(options, setup)
  const recorder = await openKernelSearch<SearchDesign<TSpec, TFactors>>({
    ...setup.opening,
    recorder: {
      ledger: options.ledger,
      storage: options.storage,
      now: options.now,
      finalEvidence: setup.sealed,
      ...(plan ? { plan } : {}),
    },
    records: [{ role: SEARCH_TASK_DRAW_ROLE, body: draw }],
    preflight: { root: control, codec, lanes, proposer },
  })
  // The draw the ledger holds is made again from its stored record before any
  // cell runs on it, on a first open and on every resume.
  const opened = await recorder.state()
  const stored = readSearchHeaderRecord(recorder, opened.header!, SEARCH_TASK_DRAW_ROLE)
  const drawn = verifySearchTaskDraw(opened.header!, stored as SearchTaskDraw)
  if (drawn.status !== 'verified') {
    throw new Error(
      `runDesignSearch: the task draw of search ${recorder.searchId} does not verify: ${drawn.reason}`,
    )
  }
  const blocks = searchLaneBlocks({
    lanes,
    tasks: [...splits.train, ...splits.selection, ...splits.test],
    seed: options.seed,
    state: opened,
  })
  const result = await runSearch<SearchDesign<TSpec, TFactors>>({
    recorder,
    root: control,
    codec,
    policy,
    allocation,
    proposer,
    executor: {
      lanes: () => lanes,
      place: (cell) => blocks.place(cell.taskId),
      run: options.run,
      adopt: options.adopt ?? (async () => null),
    },
    admit: options.admit,
    beforeClaim: options.beforeClaim,
    // Without a follow-on proposer the pool is the whole search.
    maxExpansions: options.proposer ? options.maxExpansions : 0,
    maxAttempts: options.maxAttempts,
    signal: options.signal,
    now: options.now,
  })
  const { state } = result
  // A blob the ledger binds, or undefined when its store no longer holds it.
  const read = (ref: SearchArtifactRef): unknown => {
    try {
      return recorder.readBlob(ref)
    } catch {
      return undefined
    }
  }
  const storedPlan = storedSearchPlan(state, read)
  const organization = options.organization
  return {
    ...result,
    taskDraw: draw,
    designs: state.nodes().map((node) => ({
      nodeId: node.nodeId,
      design: codec.load(recorder, node),
      status: node.status,
    })),
    laneBlocks: searchLaneBlockReport(state),
    plan: storedPlan ? { plan: storedPlan, report: storedSearchPlanReport(state, read) } : null,
    estimates: reportedEstimates(state).data,
    screen: screenFalseDrop(state).data,
    organization: organization
      ? organizationLens(state, {
          readArtifact: read,
          recordFor: organization.record,
          ...(invariantsOf?.(control) === undefined
            ? {}
            : { rootInvariants: invariantsOf(control)! }),
          ...(organization.formationConfidence === undefined
            ? {}
            : { formationConfidence: organization.formationConfidence }),
        }).data
      : null,
  }
}

/**
 * Read the current evidence exclusions and price the same draw and schedule as a new
 * search. Neither ledger is written, no sealed unit is reserved, and no executor runs.
 * A refusal carries its plan just as it does when the search opens.
 */
export async function planDesignSearch<TSpec, TFactors extends SearchDesignFactors>(
  options: RunDesignSearchOptions<TSpec, TFactors>,
): Promise<SearchPlan> {
  const setup = await designSearchSetup(options)
  const request = designSearchPlan(options, setup)
  if (!request) throw new TypeError('planDesignSearch requires an enabled search plan')
  return openSearchPlan(request, searchOpeningHeader(kernelSearchOpening(setup.opening)), {
    now: (options.now ?? Date.now)(),
    sealed: setup.sealed !== undefined,
  })
}

export interface RunDesignNoiseFloorOptions {
  /** The A/A's own ledger: never the design search's. */
  ledger: SearchLedger
  /** Where its blobs are stored. Default: the design search's storage. */
  storage?: CampaignStorage
  /** Copies of the control beside it. Default 2 (`noiseFloorOpening`). */
  replicates?: number
  /** Run the train split too. Default false. */
  keepTrain?: boolean
}

/**
 * The noise floor of a design search's path: its control run against copies
 * of itself (`runNoiseFloor`) on the search's lanes, executor and judge, on
 * the train and selection units the search will draw, at the claim's test
 * unit count, finalist limit and repeats. It reserves no sealed unit and
 * spends no test unit. Run it before the search, on its own ledger, and hand
 * the record to `runDesignSearch` as `noiseFloor`: the plan then sizes the
 * claim with the path's own paired variance and flags a minimum effect under
 * the floor. Calling again on the same ledger continues it.
 */
export async function runDesignNoiseFloor<
  TSpec,
  TFactors extends SearchDesignFactors = SearchDesignFactors,
>(
  search: RunDesignSearchOptions<TSpec, TFactors>,
  options: RunDesignNoiseFloorOptions,
): Promise<NoiseFloorRun> {
  const setup = await designSearchSetup(search)
  const { allocation, codec, form, splits } = setup
  const opening = noiseFloorOpening(
    kernelSearchOpening({ ...setup.opening, process: 'runDesignNoiseFloor' }),
    {
      ...(options.replicates === undefined ? {} : { replicates: options.replicates }),
      ...(options.keepTrain === undefined ? {} : { keepTrain: options.keepTrain }),
      reps: allocation.reps,
      finalists: form.maxFinalists,
    },
  )
  const recorder = await SearchRecorder.open(
    {
      ledger: options.ledger,
      storage: options.storage ?? search.storage,
      ...(search.now === undefined ? {} : { now: search.now }),
    },
    opening,
  )
  const blocks = searchLaneBlocks({
    lanes: search.lanes,
    tasks: [...splits.train, ...splits.selection],
    seed: search.seed,
    state: await recorder.state(),
  })
  return runNoiseFloor({
    recorder,
    design: search.control,
    codec,
    executor: {
      lanes: () => search.lanes,
      place: (cell) => blocks.place(cell.taskId),
      run: search.run,
      adopt: search.adopt ?? (async () => null),
    },
    ...(search.maxAttempts === undefined ? {} : { maxAttempts: search.maxAttempts }),
    ...(search.signal === undefined ? {} : { signal: search.signal }),
    ...(search.now === undefined ? {} : { now: search.now }),
  })
}

/**
 * What a design search and its A/A share: the codec, the task draw, the
 * allocator, the policy, the claim form and the kernel opening, all made
 * before anything is written.
 */
async function designSearchSetup<TSpec, TFactors extends SearchDesignFactors>(
  options: RunDesignSearchOptions<TSpec, TFactors>,
) {
  const { control, pool, seed, lanes, budget } = options
  if (pool.length === 0) throw new TypeError('runDesignSearch: the pool holds no design')
  if (!Number.isFinite(budget.maxUsd) || budget.maxUsd <= 0) {
    throw new TypeError('runDesignSearch: budget.maxUsd must be a positive dollar cap')
  }
  const { claim } = options.objective
  const unitKey = claim.independentUnit.split('.')[0]
  if (unitKey === 'id' || unitKey === 'kind') {
    throw new TypeError(
      `runDesignSearch: the claim's independentUnit ${claim.independentUnit} would read the task scenario's own ${unitKey}; name the unit under another key, such as unitId`,
    )
  }
  const codec = searchDesignCodec<TSpec, TFactors>()
  const controlDigest = codec.digest(control)
  const repeat = pool.find((design) => codec.digest(design) === controlDigest)
  if (repeat) {
    throw new TypeError(`runDesignSearch: pool design ${repeat.label} is the control`)
  }
  const finalEvidence = captureClaimEvidencePolicy(claim, options.finalEvidence)
  const exclude = await excludedUnits(options, finalEvidence)
  const { draw, splits } = drawSearchTasks({ ...options.tasks, seed, exclude })
  if (splits.selection.length === 0 || splits.test.length === 0) {
    throw new TypeError(
      'runDesignSearch: the draw needs selection units to screen on and test units to claim on',
    )
  }
  const allocation = asha({
    ...options.allocation,
    trainUnits: options.allocation?.trainUnits ?? (options.proposer ? undefined : 0),
  })
  const policy = options.policy ?? incumbent()
  // The claim form as the header will read it, a reservation of final
  // evidence included.
  const form = resolveSearchClaimForm({
    objective: options.objective,
    ...(finalEvidence ? { finalEvidence: true } : {}),
  })
  // The recorder reserves the drawn test units in the shared ledger before it
  // writes the opening, and refuses the search when they are not free.
  const development = [...splits.train, ...splits.selection]
  const sealed = finalEvidence && {
    policy: finalEvidence,
    finalScenarios: splits.test.map((task) => taskScenario(claim, task)),
    developmentScenarios: development.map((task) => taskScenario(claim, task)),
  }
  const opening = {
    subject: options.subject,
    process: 'runDesignSearch',
    artifactKind: 'runtime-config' as const,
    objective: options.objective,
    splits,
    policy,
    allocation,
    seed,
    budget: {
      maxUsd: budget.maxUsd,
      reservedClaimUsd:
        budget.reservedClaimUsd ??
        searchClaimReserveUsd({
          testTasks: splits.test.length,
          reps: allocation.reps,
          cellUsd: Math.max(0, ...lanes.map((lane) => lane.cellUsd)),
          finalists: form.maxFinalists,
        }),
      maxCells: budget.maxCells ?? null,
      maxNodes: budget.maxNodes ?? (options.proposer ? null : 1 + pool.length),
      deadline: budget.deadline ?? null,
      maxConcurrency: budget.maxConcurrency ?? null,
    },
    identity: { ...options.identity, benchmark: options.tasks.dataset },
  }
  return { codec, draw, splits, allocation, policy, form, sealed, opening, exclude }
}

/**
 * The plan the search states as it opens: the designs (the pool, and what a
 * follow-on proposer may add), the allocator, one tier on every lane priced at
 * the dearest lane's cell, a continuous outcome, the dataset's units no other
 * search holds, and the noise floor when one is given. Fields the caller
 * states replace these.
 */
function designSearchPlan<TSpec, TFactors extends SearchDesignFactors>(
  options: RunDesignSearchOptions<TSpec, TFactors>,
  setup: { allocation: SearchAllocator; exclude: readonly string[] },
): SearchPlanRequest | undefined {
  const stated = options.plan
  if (stated === false) return undefined
  const lanes = [...options.lanes].sort((left, right) => right.cellUsd - left.cellUsd)
  const dearest = lanes[0]
  // What a follow-on proposer may add: its expansions' children, else what the
  // node limit leaves; unbounded, the plan counts the pool alone.
  const maxNodes = options.budget.maxNodes
  const followOn = !options.proposer
    ? 0
    : options.maxExpansions !== undefined
      ? options.maxExpansions * (options.proposer.childrenPerProposal ?? 1)
      : maxNodes !== undefined
        ? Math.max(0, maxNodes - 1 - options.pool.length)
        : 0
  const excluded = new Set(setup.exclude)
  const units = new Set(
    options.tasks.tasks.map((task) => task.unitId).filter((unit) => !excluded.has(unit)),
  )
  return {
    designs: options.pool.length + followOn,
    allocation: setup.allocation,
    tiers: [
      {
        id: 'cell',
        rate: {
          lane: dearest?.name ?? 'cell',
          cellsPerDay: null,
          tokensPerCell: null,
          listUsdPerCell: dearest?.cellUsd ?? null,
          seatPercentPerCell: null,
          boxMinutesPerCell: null,
          source: { kind: 'supplied' },
        },
        lanes: lanes.slice(1).map((lane) => lane.name),
      },
    ],
    outcome: { kind: 'continuous' },
    unusedTaskUnits: units.size,
    ...(options.noiseFloor ? { noise: { fromNoiseFloor: options.noiseFloor } } : {}),
    ...(stated ?? { onWarning: () => {} }),
  }
}

/**
 * The units the draw may not take. A search the ledger already holds takes
 * the ones its stored draw excluded, so a resume draws the same splits however
 * the shared record has grown since. A new search takes the caller's
 * exclusions and every unit the shared final-evidence ledger holds for another
 * search.
 */
async function excludedUnits<TSpec, TFactors extends SearchDesignFactors>(
  options: RunDesignSearchOptions<TSpec, TFactors>,
  finalEvidence: FinalEvidencePolicy | undefined,
): Promise<string[]> {
  const own = options.tasks.exclude ?? []
  const prior = (await options.ledger.state()).header
  if (prior) {
    const ref = prior.artifacts.find((artifact) => artifact.role === SEARCH_TASK_DRAW_ROLE)
    // A header without a draw is another search; opening it is refused.
    if (!ref) return [...own]
    const stored = readSearchBlob({ ledger: options.ledger, storage: options.storage }, ref)
    return [...((stored as Partial<SearchTaskDraw>).excluded ?? own)]
  }
  if (!finalEvidence) return [...own]
  const { claim } = options.objective
  const scenarios = options.tasks.tasks.map((task) => taskScenario(claim, task))
  const held = await finalUnitsHeldElsewhere(finalEvidence, claim, scenarios)
  return [...new Set([...own, ...held])]
}

/**
 * A drawn task as the final-evidence ledger reads it: the task id, and the
 * task's unit at the path the claim's `independentUnit` names.
 */
function taskScenario(claim: EvaluationClaim, task: SearchTask): Scenario {
  const path = claim.independentUnit.split('.')
  const unit = path.reduceRight<unknown>((value, key) => ({ [key]: value }), task.unitId)
  return { ...(unit as object), id: task.taskId, kind: 'search-task' }
}
