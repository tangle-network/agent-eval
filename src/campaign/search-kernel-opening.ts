/**
 * Opening a search for the kernel: the one path every kernel preset in this
 * package takes from its options to an opened ledger.
 *
 * Each part of the full path is an explicit option whose default is off: a
 * selection split and a sealed test split are empty unless given, the dollar
 * cap and every other limit are unset, and the claim reserve is zero. A preset
 * states what it turns on; nothing here is decided by which preset calls.
 *
 * A new search is checked before anything is written or reserved: the kernel's
 * start runs first on a copy held in memory, so a search the kernel would
 * refuse before its first cell is refused before its header is written and
 * before its sealed units are reserved in the shared final-evidence ledger.
 */
import { createHash } from 'node:crypto'
import { canonicalString } from '../ledger-core/canonical'
import type { SearchAllocator } from './allocation'
import {
  SEARCH_KERNEL_SOURCE,
  type SearchArtifactCodec,
  type SearchLane,
  type SearchProposerPort,
} from './search-kernel-contract'
import { SearchKernel } from './search-kernel-runner'
import { openSearchLedger } from './search-ledger'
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
import { inMemoryCampaignStorage } from './storage'

/** What the search will run with, read by the check a new search passes before it opens. */
export interface SearchKernelPreflight<TArtifact> {
  /** The root `runSearch` will be given. */
  root: TArtifact
  codec: SearchArtifactCodec<TArtifact>
  /** The executor's lanes: their prices size the claim's reserve and the first round. */
  lanes: readonly SearchLane[]
  /** How the proposer is sized and priced. Neither `intake` nor `propose` is called. */
  proposer: Pick<
    SearchProposerPort<TArtifact>,
    | 'childrenPerProposal'
    | 'intake'
    | 'intakeChildren'
    | 'intakeReservationUsd'
    | 'reservationUsd'
    | 'reservationFloorUsd'
  >
}

export interface OpenKernelSearchOptions<TArtifact> {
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
  policy: SearchPolicy
  allocation: SearchAllocator
  seed: number
  /** Each limit is unset by default, and the claim reserve is 0. */
  budget?: Partial<SearchBudget>
  identity: SearchExecutionIdentity
  containment?: SearchOpenedEvent['containment']
  derivedFrom?: SearchOpenedEvent['derivedFrom']
  /** Records the header binds by digest, stored with the search's blobs: for
   * example the task draw. A changed record is a changed header. */
  records?: ReadonlyArray<{ role: string; body: unknown }>
  /** What the search will run with. A new search is refused before its
   * header is written when the kernel would refuse it before its first cell. */
  preflight: SearchKernelPreflight<TArtifact>
}

/**
 * The header `openKernelSearch` opens, before anything is checked, reserved or
 * written: what a search derived from this one, such as its A/A
 * (`noiseFloorOpening`), starts from. `heldOutUnits` is computed: true when no
 * test unit is a train or selection unit.
 */
export function kernelSearchOpening(
  options: Omit<OpenKernelSearchOptions<unknown>, 'recorder' | 'records' | 'preflight'>,
): SearchOpening {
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
  return opening
}

/**
 * Open the search, or continue the one the ledger holds when the options
 * describe the same header (`kernelSearchOpening`).
 */
export async function openKernelSearch<TArtifact>(
  options: OpenKernelSearchOptions<TArtifact>,
): Promise<SearchRecorder> {
  const opening = kernelSearchOpening(options)
  const records = options.records ?? []
  const refs = records.map(headerRecord)
  const { ledger } = options.recorder
  if (!(await ledger.state()).header) {
    await preflightKernelSearch(ledger.searchId, opening, refs, options)
  }
  const recorder = await SearchRecorder.open(options.recorder, opening, refs)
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

/**
 * Run the kernel's start on a copy of the opening held in memory. The copy
 * binds no final evidence, so it carries no registered unit count; the real
 * opening checks that against the shared ledger when it reserves.
 */
async function preflightKernelSearch<TArtifact>(
  searchId: string,
  opening: SearchOpening,
  refs: SearchArtifactRef[],
  options: Pick<OpenKernelSearchOptions<TArtifact>, 'policy' | 'allocation' | 'preflight'>,
): Promise<void> {
  const storage = inMemoryCampaignStorage()
  const ledger = openSearchLedger({ path: 'preflight/ledger.jsonl', searchId, store: storage })
  const { requiredFinalUnits: _requiredFinalUnits, ...claim } = opening.objective.claim
  const recorder = await SearchRecorder.open(
    { ledger, storage, blobDir: 'preflight/blobs' },
    { ...opening, objective: { ...opening.objective, claim } },
    refs,
  )
  const { root, codec, lanes, proposer } = options.preflight
  const runsNothing = async (): Promise<never> => {
    throw new Error('a search preflight runs nothing')
  }
  await new SearchKernel<TArtifact>({
    recorder,
    root,
    codec,
    policy: options.policy,
    allocation: options.allocation,
    proposer: {
      ...proposer,
      name: 'preflight',
      kind: 'optimizer',
      source: SEARCH_KERNEL_SOURCE,
      execution: { kind: 'deterministic', source: SEARCH_KERNEL_SOURCE },
      propose: runsNothing,
    },
    executor: {
      lanes: () => lanes,
      place: () => {
        throw new Error('a search preflight places no cell')
      },
      run: runsNothing,
      adopt: async () => null,
    },
  }).preflight()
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
