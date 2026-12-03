/**
 * The pool proposer: candidates a caller wrote before the search, handed to
 * the kernel through the proposer port's `intake`.
 *
 * Each candidate becomes a node with no parent, registered before any cell
 * runs. The pool is part of the proposer's identity: its revision covers the
 * candidates' digests, so a restart with another pool is refused. Without a
 * `followOn` proposer the pool is the whole search and `propose` stops
 * expansion; with one, every later proposal is that proposer's, under its
 * identity.
 */
import { compareCodeUnits, hashCanonical } from '../ledger-core/canonical'
import type {
  SearchArtifactCodec,
  SearchProposalResult,
  SearchProposedChild,
  SearchProposerPort,
} from './search-kernel-contract'
import type { SearchAttemptAccounting, SearchProposerKind } from './search-ledger-types'

const POOL_PROPOSER_DEFINITION = {
  name: 'tangle.search-pool-proposer.2026-12',
  intake: 'returns every candidate once; the kernel orders them from the search seed',
  propose:
    'without a follow-on proposer, returns no child and stops expansion; with one, returns its proposal under its identity',
} as const

export interface SearchPoolCandidate<TArtifact> {
  artifact: TArtifact
  /** A short name, recorded on the node's edge. */
  label: string
  /** Why the candidate is in the pool; redacted with the share profile before it is stored. */
  rationale?: string
  /** Typed JSON stored with the intake and never interpreted by the kernel. */
  attribution?: Readonly<Record<string, unknown>>
}

export interface SearchPoolProposerOptions<TArtifact> {
  candidates: ReadonlyArray<SearchPoolCandidate<TArtifact>>
  /** The search's codec. Its `digest` names each candidate, so the pool's
   * identity and its duplicate check use the digest the node is stored under. */
  codec: Pick<SearchArtifactCodec<TArtifact>, 'digest'>
  /** Recorded as the proposer's name. Default `pool`. */
  name?: string
  /** Who wrote the candidates. Default `human`. */
  kind?: SearchProposerKind
  /** Derives further children once the pool is screened. Default: none. */
  followOn?: SearchProposerPort<TArtifact>
}

/** A pool costs nothing to hand over: a measured zero, not an unknown. */
const FREE: SearchAttemptAccounting = {
  tokens: { status: 'known', inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
  cost: { status: 'known', usd: 0, source: 'free' },
}

export function searchPoolProposer<TArtifact>(
  options: SearchPoolProposerOptions<TArtifact>,
): SearchProposerPort<TArtifact> {
  const { followOn, codec } = options
  if (!codec.digest) {
    throw new TypeError(
      'searchPoolProposer: the codec has no digest, so the pool cannot name its candidates',
    )
  }
  const digests = options.candidates.map((candidate) => codec.digest!(candidate.artifact))
  const seen = new Set<string>()
  for (const [index, digest] of digests.entries()) {
    if (seen.has(digest)) {
      throw new TypeError(
        `searchPoolProposer: candidate ${index} (${options.candidates[index]!.label}) repeats an earlier candidate's artifact`,
      )
    }
    seen.add(digest)
  }
  const source = {
    uri: 'npm:@tangle-network/agent-eval#searchPoolProposer',
    revision: hashCanonical({
      definition: POOL_PROPOSER_DEFINITION,
      candidates: [...digests].sort(compareCodeUnits),
      followOn: followOn ? followOn.source : null,
    }),
  }
  const method = followOn
    ? { kind: followOn.kind, name: followOn.name, source: followOn.source }
    : null
  return {
    name: options.name ?? 'pool',
    kind: options.kind ?? 'human',
    source,
    execution: { kind: 'deterministic', source },
    intakeChildren: options.candidates.length,
    intakeReservationUsd: 0,
    ...(followOn?.reservationUsd === undefined ? {} : { reservationUsd: followOn.reservationUsd }),
    ...(followOn?.reservationFloorUsd === undefined
      ? {}
      : { reservationFloorUsd: followOn.reservationFloorUsd }),
    ...(followOn?.childrenPerProposal === undefined
      ? {}
      : { childrenPerProposal: followOn.childrenPerProposal }),
    async intake() {
      return {
        children: options.candidates.map(
          (candidate): SearchProposedChild<TArtifact> => ({
            artifact: candidate.artifact,
            label: candidate.label,
            rationale: candidate.rationale ?? '',
            ...(candidate.attribution ? { attribution: candidate.attribution } : {}),
          }),
        ),
        accounting: FREE,
      }
    },
    async propose(request): Promise<SearchProposalResult<TArtifact>> {
      if (!followOn || !method) {
        return {
          children: [],
          stop: 'the pool holds every candidate of this search',
          accounting: FREE,
        }
      }
      const result = await followOn.propose(request)
      return {
        ...result,
        execution: result.execution ?? followOn.execution,
        children: result.children.map((child) => ({ ...child, method: child.method ?? method })),
      }
    },
  }
}
