/**
 * A design as a search artifact.
 *
 * A design is a program another package runs: this package stores it, gives it
 * a digest and measures it, and never reads what it means. It is registered
 * under the ledger's existing `runtime-config` kind, in a blob whose role is
 * `design`. `factors` describes a design by named features for later analysis;
 * the kernel stores them and never interprets them, and they stay outside the
 * digest, so two designs with one specification are one node.
 */
import { compareCodeUnits, hashCanonical } from '../ledger-core/canonical'
import type { SearchArtifactCodec } from './search-kernel-contract'
import type { SearchLedgerHash } from './search-ledger-types'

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

interface StoredSearchDesign {
  kind: 'search-design'
  spec: unknown
  label: string
  factors: SearchDesignFactors | null
}

/** The digest a design is registered under: its specification's canonical JSON. */
export function searchDesignDigest(design: Pick<SearchDesign, 'spec'>): SearchLedgerHash {
  return hashCanonical(design.spec)
}

/**
 * The codec for designs: a node is the design's stored blob under the
 * `runtime-config` kind, and a diff names each top-level key of the
 * specification whose value changed.
 */
export function searchDesignCodec<
  TSpec,
  TFactors extends SearchDesignFactors = SearchDesignFactors,
>(): SearchArtifactCodec<SearchDesign<TSpec, TFactors>> {
  return {
    node: (recorder, design) => {
      const stored: StoredSearchDesign = {
        kind: 'search-design',
        spec: design.spec,
        label: design.label,
        factors: design.factors ?? null,
      }
      const artifact = recorder.blob(SEARCH_DESIGN_ROLE, stored)
      return {
        artifactDigest: searchDesignDigest(design),
        artifact,
        surfaces: [{ surfaceId: SEARCH_DESIGN_ROLE, kind: 'runtime-config', artifact }],
      }
    },
    diff: (recorder, parent, child) => {
      const before = topLevel(parent.spec)
      const after = topLevel(child.spec)
      const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort(
        compareCodeUnits,
      )
      return recorder.blob('diff', {
        kind: 'search-design-diff',
        from: searchDesignDigest(parent),
        to: searchDesignDigest(child),
        changed: keys.filter(
          (key) => hashCanonical(before[key] ?? null) !== hashCanonical(after[key] ?? null),
        ),
      })
    },
    load: (recorder, node) => {
      const stored = recorder.readBlob(node.artifact) as Partial<StoredSearchDesign>
      if (stored.kind !== 'search-design' || typeof stored.label !== 'string') {
        throw new Error(`node ${node.nodeId} does not hold a design`)
      }
      return {
        spec: stored.spec as TSpec,
        label: stored.label,
        ...(stored.factors ? { factors: stored.factors as TFactors } : {}),
      }
    },
  }
}

function topLevel(spec: unknown): Record<string, unknown> {
  return typeof spec === 'object' && spec !== null && !Array.isArray(spec)
    ? (spec as Record<string, unknown>)
    : { value: spec }
}
