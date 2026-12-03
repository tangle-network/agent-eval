/**
 * JSON artifacts as search nodes: a configuration, or a design another package
 * runs.
 *
 * Both are registered under the ledger's existing `runtime-config` kind. The
 * node's digest is the canonical JSON of the part that identifies the
 * artifact; whatever else the artifact carries is stored with the node and
 * never identifies it. `searchConfigCodec` is the one codec for both.
 *
 * A design is a program another package runs: this package stores it, gives it
 * a digest and measures it, and never reads what it means. It is stored in a
 * blob whose role is `design`. `factors` describes a design by named features
 * for later analysis; the kernel stores them and never interprets them, and
 * they stay outside the digest, so two designs with one specification are one
 * node.
 */
import { compareCodeUnits, hashCanonical } from '../ledger-core/canonical'
import type { SearchArtifactCodec } from './search-kernel-contract'
import type { SearchLedgerHash } from './search-ledger-types'

export interface SearchConfigCodecOptions<TArtifact> {
  /** The stored blob's role and the node's surface id. Default `search-config`. */
  role?: string
  /** The part of the artifact its digest and its diffs cover. Default: the
   * whole artifact. The rest is stored with the node and never identifies it. */
  identity?: (artifact: TArtifact) => unknown
}

/** A codec that can name an artifact's digest before any search opens. */
export type SearchJsonCodec<TArtifact> = SearchArtifactCodec<TArtifact> & {
  digest(artifact: TArtifact): SearchLedgerHash
}

/**
 * The codec for a plain JSON artifact: the node stores the artifact's
 * canonical JSON, its digest is the canonical JSON of its identity, and the
 * diff names each top-level key of the identity whose value changed.
 */
export function searchConfigCodec<TArtifact>(
  options: SearchConfigCodecOptions<TArtifact> = {},
): SearchJsonCodec<TArtifact> {
  const role = options.role ?? 'search-config'
  const identity = options.identity ?? ((artifact: TArtifact): unknown => artifact)
  const digest = (artifact: TArtifact): SearchLedgerHash => hashCanonical(identity(artifact))
  return {
    digest,
    node: (recorder, artifact) => {
      const stored = recorder.blob(role, artifact)
      return {
        artifactDigest: digest(artifact),
        artifact: stored,
        surfaces: [{ surfaceId: role, kind: 'runtime-config', artifact: stored }],
      }
    },
    diff: (recorder, parent, child) => {
      const before = asRecord(identity(parent))
      const after = asRecord(identity(child))
      const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort(
        compareCodeUnits,
      )
      const changes = keys
        .filter((key) => hashCanonical(before[key] ?? null) !== hashCanonical(after[key] ?? null))
        .map((key) => ({ key, from: before[key] ?? null, to: after[key] ?? null }))
      return recorder.blob('diff', { kind: 'search-config-diff', changes })
    },
    load: (recorder, node) => recorder.readBlob(node.artifact) as TArtifact,
  }
}

/** The value of one named feature of a design. */
export type SearchDesignFactor = string | number | boolean | null

export type SearchDesignFactors = Readonly<Record<string, SearchDesignFactor>>

export interface SearchDesign<
  TSpec = unknown,
  TFactors extends SearchDesignFactors = SearchDesignFactors,
> {
  /** What the executor runs, as canonical JSON. Its digest is the node's identity. */
  spec: TSpec
  /** A short name, recorded on the node's edge. */
  label: string
  /** Named features of the design. Stored with the node, outside its digest. */
  factors?: TFactors
}

/** The role of a design's stored blob. */
export const SEARCH_DESIGN_ROLE = 'design'

/**
 * The codec for designs: `searchConfigCodec` with the blob role `design` and
 * the specification as the identity, so a design's digest is its `spec`'s
 * canonical JSON and a diff names each top-level key of `spec` that changed.
 */
export function searchDesignCodec<
  TSpec,
  TFactors extends SearchDesignFactors = SearchDesignFactors,
>(): SearchJsonCodec<SearchDesign<TSpec, TFactors>> {
  const codec = searchConfigCodec<SearchDesign<TSpec, TFactors>>({
    role: SEARCH_DESIGN_ROLE,
    identity: (design) => design.spec,
  })
  return {
    ...codec,
    // A design is stored as exactly its three fields, so an extra property or
    // an unset `factors` never changes the stored bytes.
    node: (recorder, design) =>
      codec.node(recorder, {
        spec: design.spec,
        label: design.label,
        ...(design.factors === undefined ? {} : { factors: design.factors }),
      }),
    load: (recorder, node) => {
      const stored = codec.load(recorder, node) as Partial<SearchDesign<TSpec, TFactors>>
      if (
        typeof stored !== 'object' ||
        stored === null ||
        !('spec' in stored) ||
        typeof stored.label !== 'string'
      ) {
        throw new Error(`node ${node.nodeId} does not hold a design`)
      }
      return {
        spec: stored.spec as TSpec,
        label: stored.label,
        ...(stored.factors ? { factors: stored.factors } : {}),
      }
    },
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : { value }
}
