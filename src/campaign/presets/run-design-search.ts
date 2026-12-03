/**
 * `runDesignSearch` runs a pool of designs through the kernel's full path.
 *
 * A design is a program another package runs; this preset never reads it. The
 * caller hands over a control, the designs written before the search, a pinned
 * dataset, a seed, lanes and a callback that runs one design on one task. The
 * preset turns every part of the path on:
 *
 * - the task draw (test, selection and train units) is made from the dataset
 *   and the seed, from the units no other search holds as sealed evidence in
 *   the operator's shared final-evidence ledger, and written to the ledger
 *   header before any cell;
 * - every pool design is registered through the proposer port's intake, in a
 *   seeded order, before any cell is allocated;
 * - `asha` screens the designs on the selection split and measures further the
 *   ones that rank; train units are run only for a follow-on proposer to read;
 * - the sealed test split is run once, on the control and at most three
 *   finalists, and the search closes with the claim made from it: a pool
 *   larger than three is claimed only on its top three by screen rank;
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
 * The ledger is the only checkpoint: calling again with the same options on
 * the same ledger continues an interrupted search.
 */
import type { EvaluationClaim } from '../../experiment/claim'
import { type AshaOptions, asha } from '../allocation'
import {
  captureClaimEvidencePolicy,
  type FinalEvidencePolicy,
  finalUnitsHeldElsewhere,
} from '../final-evidence'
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
import { openKernelSearch, readSearchHeaderRecord } from '../search-kernel-opening'
import {
  type SearchLaneBlockReport,
  searchLaneBlockReport,
  searchLaneBlocks,
} from '../search-lane-blocks'
import type { SearchLedger } from '../search-ledger'
import { readSearchBlob } from '../search-ledger-recording'
import type {
  SearchExecutionIdentity,
  SearchNodeStatus,
  SearchSourceRef,
  SearchTask,
} from '../search-ledger-types'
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
    /** Held under the cap for the claim's cells. Default: the control and three
     * finalists on every test task at the dearest lane's cell price. */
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
   * never enter a rank, so without one nothing reads them. */
  allocation?: AshaOptions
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
}

/** Run a pool of designs to a sealed claim, or continue the search its ledger holds. */
export async function runDesignSearch<
  TSpec,
  TFactors extends SearchDesignFactors = SearchDesignFactors,
>(
  options: RunDesignSearchOptions<TSpec, TFactors>,
): Promise<RunDesignSearchResult<TSpec, TFactors>> {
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
  const proposer = searchPoolProposer<SearchDesign<TSpec, TFactors>>({
    candidates: pool.map((design) => ({ artifact: design, label: design.label })),
    codec,
    followOn: options.proposer,
  })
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
  // The recorder reserves the drawn test units in the shared ledger before it
  // writes the opening, and refuses the search when they are not free.
  const development = [...splits.train, ...splits.selection]
  const sealed = finalEvidence && {
    policy: finalEvidence,
    finalScenarios: splits.test.map((task) => taskScenario(claim, task)),
    developmentScenarios: development.map((task) => taskScenario(claim, task)),
  }
  const recorder = await openKernelSearch<SearchDesign<TSpec, TFactors>>({
    recorder: {
      ledger: options.ledger,
      storage: options.storage,
      now: options.now,
      finalEvidence: sealed,
    },
    subject: options.subject,
    process: 'runDesignSearch',
    artifactKind: 'runtime-config',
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
        }),
      maxCells: budget.maxCells ?? null,
      maxNodes: budget.maxNodes ?? (options.proposer ? null : 1 + pool.length),
      deadline: budget.deadline ?? null,
      maxConcurrency: budget.maxConcurrency ?? null,
    },
    identity: { ...options.identity, benchmark: options.tasks.dataset },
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
    seed,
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
  return {
    ...result,
    taskDraw: draw,
    designs: result.state.nodes().map((node) => ({
      nodeId: node.nodeId,
      design: codec.load(recorder, node),
      status: node.status,
    })),
    laneBlocks: searchLaneBlockReport(result.state),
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
