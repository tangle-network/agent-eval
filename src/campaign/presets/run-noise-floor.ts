/**
 * `runNoiseFloor`: an A/A search. One design runs as the root and as
 * `replicates` further nodes through the kernel, on the caller's own executor,
 * lanes and judge, so the only thing that differs between two nodes is the
 * path's noise. The closed ledger is read into a `NoiseFloorRecord`
 * (`../noise-floor`), which a later `noiseFloor(state)` over the same ledger
 * reproduces.
 *
 * Run it on the executor, lanes and judge of the search whose claim it backs,
 * before that search: a difference the claim reports is believable only above
 * this floor. `noiseFloorOpening` derives the A/A header from that search's
 * header. An A/A never spends test units: its header carries no test split
 * and no count of final units to reserve, so the units a claim is sealed on
 * stay unseen and unreserved.
 */

import { hashCanonical } from '../../ledger-core/canonical'
import { uniform } from '../allocation'
import {
  NOISE_FLOOR_EXPANSION,
  type NoiseFloorOptions,
  type NoiseFloorRecord,
  noiseFloor,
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
import type { SearchSourceRef } from '../search-ledger-types'
import type { SearchPolicy } from '../search-policy'

const REPLICATE_BLOB = 'noise-floor-replicate'

/** Every choice the A/A procedure depends on; its digest is the proposer's revision. */
const REPLICATION_DEFINITION = {
  name: 'tangle.noise-floor-replication.2026-12',
  nodes:
    'the root holds the design; one expansion registers every replicate as a child of the root',
  replicate:
    'the design unchanged, under the digest of {kind, design digest, replicate index}, so each copy is its own node',
  allocation: 'uniform: every node runs every train and selection task at every repeat',
  leader: 'the root: no copy of a design replaces it',
} as const

const REPLICATION_SOURCE: SearchSourceRef = {
  uri: 'npm:@tangle-network/agent-eval#runNoiseFloor',
  revision: hashCanonical(REPLICATION_DEFINITION),
}

export interface RunNoiseFloorOptions<TDesign> extends NoiseFloorOptions {
  /** A recorder opened on an A/A header (`noiseFloorOpening`). */
  recorder: SearchRecorder
  /** The design measured against itself. */
  design: TDesign
  /** The codec of the search whose noise this measures. */
  codec: SearchArtifactCodec<TDesign>
  /** The executor of the search whose noise this measures: same lanes, same judge. */
  executor: SearchExecutor<TDesign>
  /** Copies of the design beside the root. Default 1: one pair. Every 2 arms
   * give one independent comparison per block of `comparisonUnits`. */
  replicates?: number
  /** Repeats of each task, as the measured search runs them. Default 1. */
  reps?: number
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
 * the A/A's policy, room for its nodes, no test split, no count of final
 * units for the claim to reserve, and no claim reserve.
 */
export function noiseFloorOpening(
  opening: SearchOpening,
  options: { replicates?: number; reps?: number } = {},
): SearchOpening {
  const replicates = positiveInteger('replicates', options.replicates ?? 1)
  // An A/A makes no claim, so it reserves none of the final units the backed
  // search's claim counts on.
  const { requiredFinalUnits: _finalUnits, ...claim } = opening.objective.claim
  return {
    ...opening,
    objective: { ...opening.objective, claim },
    splits: { ...opening.splits, test: [] },
    policy: {
      expansion: NOISE_FLOOR_EXPANSION,
      allocation: uniform({ reps: options.reps ?? 1 }).name,
      seed: opening.policy.seed,
    },
    budget: {
      ...opening.budget,
      maxCells: null,
      maxNodes: 1 + replicates,
      reservedClaimUsd: 0,
    },
  }
}

/** Run one design against itself and read the noise floor of the path. */
export async function runNoiseFloor<TDesign>(
  options: RunNoiseFloorOptions<TDesign>,
): Promise<NoiseFloorRun> {
  const replicates = positiveInteger('replicates', options.replicates ?? 1)
  const { recorder } = options
  const header = (await recorder.state()).header
  if (!header) throw new Error(`runNoiseFloor: search ${recorder.searchId} has not been opened`)
  if (header.splits.test.tasks.length > 0) {
    throw new TypeError(
      `runNoiseFloor: search ${recorder.searchId} declares test tasks; an A/A measures noise on train and selection units and leaves a claim's test units unseen`,
    )
  }
  const search = await runSearch<Replicate<TDesign>>({
    recorder,
    root: { design: options.design, replicate: 0 },
    codec: replicateCodec(options.codec),
    policy: REPLICATE_POLICY,
    allocation: uniform({ reps: options.reps ?? 1 }),
    proposer: replicateProposer(replicates),
    executor: replicateExecutor(options.executor),
    ...(options.maxAttempts === undefined ? {} : { maxAttempts: options.maxAttempts }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.now === undefined ? {} : { now: options.now }),
  })
  const { comparisonUnits, confidence, resamples } = options
  const record = noiseFloor(search.state, {
    ...(comparisonUnits === undefined ? {} : { comparisonUnits }),
    ...(confidence === undefined ? {} : { confidence }),
    ...(resamples === undefined ? {} : { resamples }),
  })
  return { search, record }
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

/** Expands the root once and keeps it: no copy of a design replaces it. */
const REPLICATE_POLICY: SearchPolicy = {
  name: NOISE_FLOOR_EXPANSION,
  expand(view) {
    if (view.expansions > 0 || !view.screened.includes(view.rootNodeId)) return null
    return {
      parents: [view.rootNodeId],
      operator: 'improve',
      selection: { rule: NOISE_FLOOR_EXPANSION, evidence: {} },
    }
  },
  leader: (view) => view.rootNodeId,
}

function replicateProposer<TDesign>(replicates: number): SearchProposerPort<Replicate<TDesign>> {
  return {
    name: NOISE_FLOOR_EXPANSION,
    kind: 'optimizer',
    source: REPLICATION_SOURCE,
    execution: { kind: 'deterministic', source: REPLICATION_SOURCE },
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
