/**
 * `runNoiseFloor`: an A/A search. One design runs as the root and as several
 * copies through the kernel, on the caller's own executor, lanes and judge, so
 * the only thing that differs between two copies is the path's noise. The
 * closed ledger is read into a `NoiseFloorRecord` (`../noise-floor`); the
 * header carries every setting the record was read at, so `noiseFloor(state)`
 * over the same ledger, and `agent-eval search show --noise-floor`, reproduce
 * it.
 *
 * Run it on the executor, lanes and judge of the search whose claim it backs,
 * before that search: a difference the claim reports is believable only above
 * this floor. `noiseFloorOpening` derives the A/A header from that search's
 * header and carries over what the claim decides with: its test unit count
 * (the comparison size), its finalist count (the decision's confidence) and
 * whether its estimator can be the two-point one. An A/A never spends test
 * units: its header carries no test split and no count of final units to
 * reserve, so the units a claim is sealed on stay unseen and unreserved.
 *
 * The executor must run every copy: one that returns a cached result for a
 * repeated design measures no noise, and the record says so
 * (`identicalCopies`).
 */

import { hashCanonical } from '../../ledger-core/canonical'
import { uniform } from '../allocation'
import {
  NOISE_FLOOR_REPLICATION_SOURCE,
  type NoiseFloorOptions,
  type NoiseFloorRecord,
  noiseFloor,
  noiseFloorExpansion,
  noiseFloorSettings,
} from '../noise-floor'
import { runSearch } from '../search-kernel'
import type {
  SearchArtifactCodec,
  SearchExecutor,
  SearchProposerPort,
  SearchRunResult,
} from '../search-kernel-contract'
import type {
  RegisterSearchNodeInput,
  SearchOpening,
  SearchRecorder,
} from '../search-ledger-recording'
import type { SearchTask } from '../search-ledger-types'
import type { SearchPolicy } from '../search-policy'

const REPLICATE_BLOB = 'noise-floor-replicate'

/** The claim's family error rate, split over its finalists (`search-claim.ts`). */
const CLAIM_FAMILY_ERROR = 0.05

export interface NoiseFloorOpeningOptions {
  /** Copies of the design beside the root. Default 2, the fewest that give a
   * comparison: the root runs before every copy, so it is compared with none.
   * Every 2 copies give one comparison per block of the claim's test units. */
  replicates?: number
  /** Repeats of each task, as the backed search runs them. Default 1. */
  reps?: number
  /** Finalists the backed claim decides among: it decides each at
   * 1 - 0.05 / finalists, and so does the floor. Default 1. */
  finalists?: number
  /** Units in one comparison. Default: the backed search's test units, the
   * count its claim decides on; unset when it declares none. */
  comparisonUnits?: number
  /** Run the train split too when the backed search declares a selection
   * split. Default false: the record reads selection, and train cells would
   * only feed the divergence rule, whose false alarms the record then counts. */
  keepTrain?: boolean
}

export interface RunNoiseFloorOptions<TDesign>
  extends Omit<NoiseFloorOptions, 'comparisonUnits' | 'confidence'> {
  /** A recorder opened on an A/A header (`noiseFloorOpening`). */
  recorder: SearchRecorder
  /** The design measured against itself. */
  design: TDesign
  /** The codec of the search whose noise this measures. */
  codec: SearchArtifactCodec<TDesign>
  /** The executor of the search whose noise this measures: same lanes, same judge. */
  executor: SearchExecutor<TDesign>
  /** Attempts per cell for retryable environment errors, as `runSearch`. */
  maxAttempts?: number
  /** Aborting pauses the A/A; run it again on the same ledger to continue. */
  signal?: AbortSignal
  /** Milliseconds since the epoch, for the deadline. Default `Date.now`. */
  now?: () => number
}

export interface NoiseFloorRun {
  /** The closed A/A search. Its leader is the root. */
  search: SearchRunResult
  record: NoiseFloorRecord
}

/**
 * The header of the A/A that backs a search: the search's own subject,
 * objective, judge, identity, train and selection tasks, seed and budget, with
 * the A/A's policy (whose name carries the backed claim's unit count,
 * confidence and estimator), room for exactly its nodes and cells, no test
 * split, no count of final units for the claim to reserve, and no claim
 * reserve.
 */
export function noiseFloorOpening(
  opening: SearchOpening,
  options: NoiseFloorOpeningOptions = {},
): SearchOpening {
  const replicates = positiveInteger('replicates', options.replicates ?? 2)
  if (replicates < 2) {
    throw new TypeError(
      `noiseFloorOpening: replicates must be at least 2, got ${replicates}; the root runs before every copy, so it is compared with none`,
    )
  }
  const reps = positiveInteger('reps', options.reps ?? 1)
  const finalists = positiveInteger('finalists', options.finalists ?? 1)
  const testUnits = new Set(opening.splits.test.map((task) => task.unitId)).size
  const comparisonUnits =
    options.comparisonUnits === undefined
      ? testUnits > 0
        ? testUnits
        : undefined
      : positiveInteger('comparisonUnits', options.comparisonUnits)
  // The claim decides on the two-point estimator only when every unit holds
  // one task in every split and each runs once; otherwise it cannot.
  const oneTaskPerUnit = (['train', 'selection', 'test'] as const).every((split) =>
    distinctUnits(opening.splits[split]),
  )
  const selection = opening.splits.selection.length > 0
  const train = selection && !options.keepTrain ? [] : opening.splits.train
  // An A/A makes no claim, so it reserves none of the final units the backed
  // search's claim counts on.
  const { requiredFinalUnits: _finalUnits, ...claim } = opening.objective.claim
  return {
    ...opening,
    objective: { ...opening.objective, claim },
    splits: { ...opening.splits, train, test: [] },
    policy: {
      expansion: noiseFloorExpansion({
        ...(comparisonUnits === undefined ? {} : { comparisonUnits }),
        confidence: 1 - CLAIM_FAMILY_ERROR / finalists,
        ...(oneTaskPerUnit && reps === 1 ? {} : { estimator: 'continuous' as const }),
      }),
      allocation: uniform({ reps }).name,
      seed: opening.policy.seed,
    },
    budget: {
      ...opening.budget,
      maxCells: (1 + replicates) * (train.length + opening.splits.selection.length) * reps,
      maxNodes: 1 + replicates,
      reservedClaimUsd: 0,
    },
  }
}

/**
 * Run one design against itself and read the noise floor of the path. The
 * header sets the run: its node limit the copies, its allocation the repeats,
 * its policy name the claim settings the record is read at.
 */
export async function runNoiseFloor<TDesign>(
  options: RunNoiseFloorOptions<TDesign>,
): Promise<NoiseFloorRun> {
  const { recorder } = options
  const header = (await recorder.state()).header
  if (!header) throw new Error(`runNoiseFloor: search ${recorder.searchId} has not been opened`)
  const fail = (why: string) =>
    new TypeError(
      `runNoiseFloor: search ${recorder.searchId} ${why}; open it with noiseFloorOpening`,
    )
  if (noiseFloorSettings(header.policy.expansion) === null) {
    throw fail(`has expansion policy ${header.policy.expansion}, not an A/A`)
  }
  if (header.splits.test.tasks.length > 0) {
    throw fail(
      "declares test tasks; an A/A measures noise on train and selection units and leaves a claim's test units unseen",
    )
  }
  const maxNodes = header.budget.maxNodes
  if (maxNodes === null || maxNodes < 3) {
    throw fail(`allows ${maxNodes ?? 'any number of'} nodes, not the root and at least 2 copies`)
  }
  const reps = /^uniform(?:\(reps=(\d+)\))?$/.exec(header.policy.allocation)
  if (!reps) throw fail(`allocates by ${header.policy.allocation}, not uniform`)
  const search = await runSearch<Replicate<TDesign>>({
    recorder,
    root: { design: options.design, replicate: 0 },
    codec: replicateCodec(options.codec),
    policy: replicatePolicy(header.policy.expansion),
    allocation: uniform({ reps: reps[1] === undefined ? 1 : Number(reps[1]) }),
    proposer: replicateProposer(maxNodes - 1),
    executor: replicateExecutor(options.executor),
    ...(options.maxAttempts === undefined ? {} : { maxAttempts: options.maxAttempts }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.now === undefined ? {} : { now: options.now }),
  })
  const {
    recorder: _recorder,
    design: _design,
    codec: _codec,
    executor: _executor,
    maxAttempts: _maxAttempts,
    signal: _signal,
    now: _now,
    ...read
  } = options
  return { search, record: noiseFloor(search.state, read) }
}

function distinctUnits(tasks: readonly SearchTask[]): boolean {
  return new Set(tasks.map((task) => task.unitId)).size === tasks.length
}

/** The design as one node of the A/A: replicate 0 is the root. */
interface Replicate<TDesign> {
  design: TDesign
  replicate: number
}

interface ReplicateBlob {
  kind: typeof REPLICATE_BLOB
  replicate: number
  design: RegisterSearchNodeInput
}

/** Expands the root once, after it is measured, and keeps it: no copy of a
 * design replaces it. Named after the header's expansion policy. */
function replicatePolicy(name: string): SearchPolicy {
  return {
    name,
    expand(view) {
      if (view.expansions > 0 || !view.screened.includes(view.rootNodeId)) return null
      return {
        parents: [view.rootNodeId],
        operator: 'improve',
        selection: { rule: name, evidence: {} },
      }
    },
    leader: (view) => view.rootNodeId,
  }
}

function replicateProposer<TDesign>(replicates: number): SearchProposerPort<Replicate<TDesign>> {
  return {
    name: 'noise-floor-replicates',
    kind: 'optimizer',
    source: NOISE_FLOOR_REPLICATION_SOURCE,
    execution: { kind: 'deterministic', source: NOISE_FLOOR_REPLICATION_SOURCE },
    childrenPerProposal: replicates,
    async propose(request) {
      const { design } = request.parents[0]!.artifact
      return {
        children: Array.from({ length: replicates }, (_, index) => ({
          artifact: { design, replicate: index + 1 },
          label: `replicate ${index + 1}`,
          rationale: 'the root design unchanged, registered as its own node',
        })),
        stop: 'every replicate is registered',
        accounting: {
          tokens: { status: 'known', inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
          cost: { status: 'known', usd: 0, source: 'free' },
        },
      }
    },
  }
}

/**
 * The design's own codec, with each replicate under its own digest. The root
 * is stored exactly as the design's codec stores it; a replicate's blob holds
 * its index and the design's stored form, and declares the design's surfaces.
 */
function replicateCodec<TDesign>(
  codec: SearchArtifactCodec<TDesign>,
): SearchArtifactCodec<Replicate<TDesign>> {
  return {
    node(recorder, artifact) {
      const design = codec.node(recorder, artifact.design)
      if (artifact.replicate === 0) return design
      const blob: ReplicateBlob = { kind: REPLICATE_BLOB, replicate: artifact.replicate, design }
      return {
        artifactDigest: hashCanonical({
          kind: REPLICATE_BLOB,
          design: design.artifactDigest,
          replicate: artifact.replicate,
        }),
        artifact: recorder.blob(REPLICATE_BLOB, blob),
        surfaces: design.surfaces,
      }
    },
    diff: () => ({ unknown: 'a replicate is its parent design unchanged' }),
    load(recorder, node) {
      const stored = recorder.readBlob(node.artifact)
      if (!isReplicateBlob(stored)) return { design: codec.load(recorder, node), replicate: 0 }
      return {
        design: codec.load(recorder, { ...node, ...stored.design }),
        replicate: stored.replicate,
      }
    },
  }
}

function isReplicateBlob(value: unknown): value is ReplicateBlob {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { kind?: unknown }).kind === REPLICATE_BLOB
  )
}

/** The design's own executor: every node runs the design, on the lane the
 * executor places it. */
function replicateExecutor<TDesign>(
  executor: SearchExecutor<TDesign>,
): SearchExecutor<Replicate<TDesign>> {
  return {
    lanes: () => executor.lanes(),
    place: (cell) => executor.place(cell),
    run: (work) => executor.run({ ...work, artifact: work.artifact.design }),
    adopt: (work) => executor.adopt({ ...work, artifact: work.artifact.design }),
  }
}

function positiveInteger(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`runNoiseFloor: ${name} must be a positive integer, got ${String(value)}`)
  }
  return value
}
