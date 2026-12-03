/**
 * search join — from a search cell to the run record of the organization
 * that ran in it, so a lens can read organization features per node.
 *
 * The join rides on the proposal's attribution record: JSON a proposer
 * attaches to a child, stored with the proposal and never interpreted by the
 * kernel. A design that wants its cells described puts one entry there, under
 * `ORGANIZATION_ATTRIBUTION_KEY`, declaring its invariants. A cell joins to
 * the run record keyed by its attempt's run id, which is the id the kernel
 * hands an executor to key that attempt's run by; an attribution may name
 * another record id for a cell whose record is keyed differently. The ledger's
 * event kinds are unchanged.
 */

import { type ArmFormationRate, type FormationState, formationRate } from '../arm-populations'
import type { SearchProposalBlob } from '../campaign/search-kernel-contract'
import type { SearchArtifactRef } from '../campaign/search-ledger-types'
import type { SearchStateView } from '../campaign/search-state-view'
import type { LensResult } from '../search/lenses/shared'
import { type OrganizationFeatures, observedFeatureValues, organizationFeatures } from './features'
import {
  checkOrganizationInvariants,
  type OrganizationFormation,
  type OrganizationInvariant,
  parseOrganizationInvariants,
} from './invariants'
import type { OrganizationRecord } from './record'

export const ORGANIZATION_ATTRIBUTION_KEY = 'organization'
export const ORGANIZATION_ATTRIBUTION_SCHEMA = 'organization-design.v1'

/** What a design declares about its organization, as it travels in a proposal's attribution. */
export interface OrganizationDesignAttribution {
  schema: typeof ORGANIZATION_ATTRIBUTION_SCHEMA
  invariants: OrganizationInvariant[]
  /** Run record id by cell run id, for a cell whose record is not keyed by its run id. */
  runRecordIds: Record<string, string>
}

type Parsed<T> = { succeeded: true; value: T } | { succeeded: false; error: { message: string } }

/** The attribution a proposer attaches to a child (`SearchProposedChild.attribution`). */
export function organizationAttribution(design: {
  invariants?: readonly OrganizationInvariant[]
  runRecordIds?: Readonly<Record<string, string>>
}): Record<string, unknown> {
  return {
    [ORGANIZATION_ATTRIBUTION_KEY]: {
      schema: ORGANIZATION_ATTRIBUTION_SCHEMA,
      invariants: [...(design.invariants ?? [])],
      runRecordIds: { ...design.runRecordIds },
    },
  }
}

/** The organization entry of an attribution record; null when the record carries none. */
export function readOrganizationAttribution(
  attribution: unknown,
): Parsed<OrganizationDesignAttribution | null> {
  const fail = (message: string) => ({ succeeded: false as const, error: { message } })
  if (typeof attribution !== 'object' || attribution === null) {
    return { succeeded: true, value: null }
  }
  const entry = (attribution as Record<string, unknown>)[ORGANIZATION_ATTRIBUTION_KEY]
  if (entry === undefined) return { succeeded: true, value: null }
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    return fail('organization attribution must be an object')
  }
  const { schema, invariants, runRecordIds } = entry as Record<string, unknown>
  if (schema !== ORGANIZATION_ATTRIBUTION_SCHEMA) {
    return fail(`organization attribution schema must be ${ORGANIZATION_ATTRIBUTION_SCHEMA}`)
  }
  const parsed = parseOrganizationInvariants(invariants ?? [])
  if (!parsed.succeeded) return parsed
  const ids = runRecordIds ?? {}
  if (
    typeof ids !== 'object' ||
    ids === null ||
    Array.isArray(ids) ||
    Object.values(ids).some((id) => typeof id !== 'string' || !id)
  ) {
    return fail('organization attribution runRecordIds must map run ids to record ids')
  }
  return {
    succeeded: true,
    value: {
      schema: ORGANIZATION_ATTRIBUTION_SCHEMA,
      invariants: parsed.value,
      runRecordIds: ids as Record<string, string>,
    },
  }
}

/**
 * Each node's organization attribution, read from the proposal that
 * registered it. `gaps` names every proposal or entry that could not be read;
 * a node absent from the map declared nothing.
 */
export function searchNodeOrganizationAttributions(
  state: SearchStateView,
  readArtifact: (ref: SearchArtifactRef) => unknown | undefined,
): { byNode: Map<string, OrganizationDesignAttribution>; gaps: string[] } {
  const byNode = new Map<string, OrganizationDesignAttribution>()
  const gaps: string[] = []
  const operations = new Set<string>()
  for (const edge of state.edges()) {
    const operationId = edge.proposer?.operationId ?? null
    if (operationId === null || operations.has(operationId)) continue
    operations.add(operationId)
    const ref = state
      .operation(operationId)
      ?.artifacts.find((artifact) => artifact.role === 'proposal')
    if (ref === undefined) continue
    const blob = readArtifact(ref) as Partial<SearchProposalBlob> | undefined
    if (blob?.kind !== 'search-proposal' || !Array.isArray(blob.children)) {
      gaps.push(`proposal of ${operationId} could not be read`)
      continue
    }
    for (const child of blob.children) {
      const nodeId = state.nodeIdForDigest(child.node.artifactDigest)
      if (nodeId === undefined) continue
      const read = readOrganizationAttribution(child.attribution)
      if (!read.succeeded) gaps.push(`node ${nodeId}: ${read.error.message}`)
      else if (read.value !== null) byNode.set(nodeId, read.value)
    }
  }
  return { byNode, gaps }
}

export interface NodeOrganizationCell {
  cellId: string
  /** The latest attempt's run id; null when the cell has not run. */
  cellRunId: string | null
  runRecordId: string | null
  joinedBy: 'attribution' | 'cell-run-id' | null
  /** Null when no run record was found for the cell. */
  features: OrganizationFeatures | null
  formation: OrganizationFormation | null
}

export interface NodeOrganization {
  nodeId: string
  /** Whether the node's proposal carried an organization attribution. */
  declared: boolean
  cells: NodeOrganizationCell[]
  /** Each feature over the node's cells: the cells that show it, the cells that do not, and its mean over those that do. */
  features: Record<string, { n: number; missing: number; mean: number | null }>
  /** The node's formation as an outcome over every assigned cell. */
  formation: ArmFormationRate
}

export interface OrganizationLensData {
  nodes: NodeOrganization[]
  gaps: string[]
}

/**
 * Organization features per node. Every cell of a node counts: a cell with no
 * run record contributes no feature value and an undecided formation, and
 * stays in both denominators. The signal is the share of cells joined to a
 * run record.
 */
export function organizationLens(
  state: SearchStateView,
  input: {
    readArtifact: (ref: SearchArtifactRef) => unknown | undefined
    /** The run record with this id, already read; undefined when there is none. */
    recordFor: (runRecordId: string) => OrganizationRecord | undefined
  },
): LensResult<OrganizationLensData, number | null> {
  const { byNode, gaps } = searchNodeOrganizationAttributions(state, input.readArtifact)
  let cellCount = 0
  let joined = 0
  const nodes = state.nodes().map((node): NodeOrganization => {
    const declared = byNode.get(node.nodeId)
    const cells = state.cells({ nodeId: node.nodeId }).map((cell): NodeOrganizationCell => {
      const cellRunId = cell.lastRunId
      const stated = cellRunId === null ? undefined : declared?.runRecordIds[cellRunId]
      const runRecordId = stated ?? cellRunId
      const record = runRecordId === null ? undefined : input.recordFor(runRecordId)
      const features = record === undefined ? null : organizationFeatures(record)
      return {
        cellId: cell.cellId,
        cellRunId,
        runRecordId,
        joinedBy:
          runRecordId === null ? null : stated === undefined ? 'cell-run-id' : 'attribution',
        features,
        formation:
          record === undefined || features === null
            ? null
            : checkOrganizationInvariants(record, features, declared?.invariants ?? []),
      }
    })
    cellCount += cells.length
    joined += cells.filter((cell) => cell.features !== null).length
    const ids = [...new Set(cells.flatMap((cell) => Object.keys(cell.features?.values ?? {})))]
    const states = cells.map(
      (cell): FormationState =>
        cell.formation?.formed === true
          ? 'formed'
          : cell.formation?.formed === false
            ? 'not-formed'
            : 'unknown',
    )
    return {
      nodeId: node.nodeId,
      declared: declared !== undefined,
      cells,
      features: Object.fromEntries(
        ids.sort().map((id) => {
          const values = cells.flatMap((cell) => {
            const value =
              cell.features === null ? undefined : observedFeatureValues(cell.features)[id]
            return value === undefined ? [] : [value]
          })
          return [
            id,
            {
              n: values.length,
              missing: cells.length - values.length,
              mean: values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length,
            },
          ]
        }),
      ),
      formation: formationRate(
        {
          formed: states.filter((s) => s === 'formed').length,
          notFormed: states.filter((s) => s === 'not-formed').length,
          unknown: states.filter((s) => s === 'unknown').length,
        },
        cells.map((cell) => cell.formation?.invariants),
      ),
    }
  })
  return {
    data: { nodes, gaps },
    signal: {
      name: 'organization-record-coverage',
      value: cellCount === 0 ? null : joined / cellCount,
    },
  }
}
