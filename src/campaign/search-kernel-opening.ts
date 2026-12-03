/**
 * Opening a search for the kernel: the one path every kernel preset takes from
 * its options to an opened ledger.
 *
 * Each part of the full path is an explicit option whose default is off: a
 * selection split and a sealed test split are empty unless given, the dollar
 * cap and every other limit are unset, and the claim reserve is zero. A preset
 * states what it turns on; nothing here is decided by which preset calls.
 */
import { createHash } from 'node:crypto'
import { canonicalString } from '../ledger-core/canonical'
import type { SearchAllocator } from './allocation'
import { SEARCH_KERNEL_SOURCE } from './search-kernel-contract'
import {
  type SearchOpening,
  SearchRecorder,
  type SearchRecorderOptions,
} from './search-ledger-recording'
import type {
  SearchArtifactRef,
  SearchBudget,
  SearchExecutionIdentity,
  SearchOpenedEvent,
  SearchSourceRef,
  SearchTask,
} from './search-ledger-types'
import type { SearchPolicy } from './search-policy'

export interface OpenKernelSearchOptions {
  /** The ledger and where its blobs are stored. */
  recorder: SearchRecorderOptions
  /** What the search improves. */
  subject: string
  /** The preset that runs the search, recorded as the header's process name. */
  process: string
  /** The code that runs the search and decides its nodes. Default: the kernel. */
  executionRef?: SearchSourceRef
  artifactKind: SearchOpenedEvent['artifactKind']
  objective: SearchOpenedEvent['objective']
  splits: {
    /** Tasks the proposer reads. */
    train: SearchTask[]
    /** Tasks the policy and the allocator rank on. Default: none; they rank on train. */
    selection?: SearchTask[]
    /** Tasks sealed for the claim. Default: none; the search claims nothing. */
    test?: SearchTask[]
  }
  /** Recorded by name; `runSearch` refuses another policy or allocator. */
  policy: Pick<SearchPolicy, 'name'>
  allocation: Pick<SearchAllocator, 'name'>
  seed: number
  /** Each limit is unset by default, and the claim reserve is 0. */
  budget?: Partial<SearchBudget>
  identity: SearchExecutionIdentity
  containment?: SearchOpenedEvent['containment']
  derivedFrom?: SearchOpenedEvent['derivedFrom']
  /** Records the header binds by digest, stored with the search's blobs: for
   * example the task draw. A changed record is a changed header. */
  records?: ReadonlyArray<{ role: string; body: unknown }>
}

/**
 * Open the search, or continue the one the ledger holds when the options
 * describe the same header. `heldOutUnits` is computed: true when no test
 * unit is a train or selection unit.
 */
export async function openKernelSearch(options: OpenKernelSearchOptions): Promise<SearchRecorder> {
  const train = options.splits.train
  const selection = options.splits.selection ?? []
  const test = options.splits.test ?? []
  const seen = new Set([...train, ...selection].map((task) => task.unitId))
  const budget = options.budget ?? {}
  const opening: SearchOpening = {
    subject: options.subject,
    process: { name: options.process, executionRef: options.executionRef ?? SEARCH_KERNEL_SOURCE },
    artifactKind: options.artifactKind,
    objective: options.objective,
    splits: {
      train,
      selection,
      test,
      heldOutUnits: !test.some((task) => seen.has(task.unitId)),
    },
    policy: {
      expansion: options.policy.name,
      allocation: options.allocation.name,
      seed: options.seed,
    },
    budget: {
      maxUsd: budget.maxUsd ?? null,
      maxCells: budget.maxCells ?? null,
      maxNodes: budget.maxNodes ?? null,
      deadline: budget.deadline ?? null,
      maxConcurrency: budget.maxConcurrency ?? null,
      reservedClaimUsd: budget.reservedClaimUsd ?? 0,
    },
    containment: options.containment ?? null,
    derivedFrom: options.derivedFrom ?? null,
    identity: options.identity,
  }
  const records = options.records ?? []
  const recorder = await SearchRecorder.open(options.recorder, opening, records.map(headerRecord))
  // The header names each record by digest alone; its bytes go to the blob
  // store once the recorder exists, and again on a resume, which is a no-op.
  for (const record of records) {
    const stored = recorder.blob(record.role, record.body)
    if (stored.sha256 !== headerRecord(record).sha256) {
      throw new Error(
        `search ${recorder.searchId}: the stored ${record.role} record does not match the digest its header binds`,
      )
    }
  }
  return recorder
}

/** A header record read back from the blob store, or undefined when the header binds none. */
export function readSearchHeaderRecord(
  recorder: SearchRecorder,
  header: SearchOpenedEvent,
  role: string,
): unknown {
  const ref = header.artifacts.find((artifact) => artifact.role === role)
  return ref ? recorder.readBlob(ref) : undefined
}

/**
 * The reference a header binds a record by. Its uri names the digest and no
 * path, so a ledger moved with its blobs opens to the same header.
 */
function headerRecord(record: { role: string; body: unknown }): SearchArtifactRef {
  const bytes = Buffer.from(canonicalString(record.body), 'utf8')
  const hex = createHash('sha256').update(bytes).digest('hex')
  return {
    role: record.role,
    uri: `urn:sha256:${hex}`,
    sha256: `sha256:${hex}`,
    byteLength: bytes.byteLength,
  }
}
