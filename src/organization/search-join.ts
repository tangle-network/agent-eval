/**
 * search join — from a search cell to the run record of the organization
 * that ran in it, so a lens can read organization features per node.
 *
 * A cell joins to its run record by the trace id its settled attempt
 * recorded, else by the latest attempt's run id: the two ids the kernel hands
 * an executor to key that attempt's run by. No field is added to the ledger
 * and its event kinds are unchanged.
 *
 * What a design declares rides on the proposal's attribution record: JSON a
 * proposer attaches to a child, stored with the proposal and never
 * interpreted by the kernel. A proposer that wants its children's cells
 * checked puts one entry there:
 *
 *   { "organization": { "schema": "organization-design.v1", "invariants": [...] } }
 *
 * The root was not proposed, so its invariants come from the caller.
 */

import {
  type ArmFormationCell,
  type ArmFormationRate,
  DEFAULT_FORMATION_CONFIDENCE,
  type FormationState,
  formationRate,
} from '../arm-populations'
import type { SearchProposalBlob } from '../campaign/search-kernel-contract'
import type { SearchArtifactRef, SearchSplit } from '../campaign/search-ledger-types'
import type { SearchStateView } from '../campaign/search-state-view'
import { canonicalString } from '../ledger-core/canonical'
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
}

type Parsed<T> = { succeeded: true; value: T } | { succeeded: false; error: { message: string } }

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
  const { schema, invariants, ...unknown } = entry as Record<string, unknown>
  if (schema !== ORGANIZATION_ATTRIBUTION_SCHEMA) {
    return fail(`organization attribution schema must be ${ORGANIZATION_ATTRIBUTION_SCHEMA}`)
  }
  const extra = Object.keys(unknown)
  if (extra.length > 0) {
    return fail(`organization attribution has no field ${extra.join(', ')}`)
  }
  const parsed = parseOrganizationInvariants(invariants)
  if (!parsed.succeeded) return parsed
  return {
    succeeded: true,
    value: { schema: ORGANIZATION_ATTRIBUTION_SCHEMA, invariants: parsed.value },
  }
}

/**
 * Each node's organization attribution, read from the proposals that
 * registered it. `gaps` names every proposal or entry that could not be read,
 * and every node two proposals declare differently; the first declaration
 * stands. A node absent from the map declared nothing.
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
      if (!read.succeeded) {
        gaps.push(`node ${nodeId}: ${read.error.message}`)
        continue
      }
      if (read.value === null) continue
      const first = byNode.get(nodeId)
      if (first === undefined) byNode.set(nodeId, read.value)
      else if (canonicalString(first) !== canonicalString(read.value)) {
        gaps.push(
          `node ${nodeId}: proposal of ${operationId} declares a different organization; the first declaration stands`,
        )
      }
    }
  }
  return { byNode, gaps }
}

export interface NodeOrganizationCell {
  cellId: string
  split: SearchSplit
  /** The independent unit the cell belongs to. */
  unitId: string
  /** The id of the run record the cell joins to; null when the cell has not run. */
  runRecordId: string | null
  /** Which of the cell's ids the record was found under, or would be looked for under. */
  joinedBy: 'trace-id' | 'cell-run-id' | null
  /** Null when no run record was found for the cell. */
  features: OrganizationFeatures | null
  formation: OrganizationFormation | null
}

/** One population of a node's cells: every cell of the node, or those of one split. */
export interface NodeOrganizationPopulation {
  cells: number
  units: number
  /** Each feature: the cells that show it, the cells that do not, and its mean over those that do. */
  features: Record<string, { n: number; missing: number; mean: number | null }>
  /** Formation as an outcome over every assigned cell of the population. */
  formation: ArmFormationRate
}

export interface NodeOrganization extends NodeOrganizationPopulation {
  nodeId: string
  /** Whether invariants were declared for the node, by its proposal or for the root. */
  declared: boolean
  detail: NodeOrganizationCell[]
  /** The same reading over the cells of each split the node has cells in. */
  bySplit: Partial<Record<SearchSplit, NodeOrganizationPopulation>>
}

export interface OrganizationLensData {
  nodes: NodeOrganization[]
  gaps: string[]
}

export interface OrganizationLensInput {
  readArtifact: (ref: SearchArtifactRef) => unknown | undefined
  /** The run record with this id, already read; undefined when there is none. */
  recordFor: (runRecordId: string) => OrganizationRecord | undefined
  /** Invariants of the search's root design, which no proposal declares. */
  rootInvariants?: readonly OrganizationInvariant[]
  /** Level of each formation-rate interval. Default `DEFAULT_FORMATION_CONFIDENCE`. */
  formationConfidence?: number
}

function population(
  cells: readonly NodeOrganizationCell[],
  confidence: number,
): NodeOrganizationPopulation {
  const ids = [...new Set(cells.flatMap((cell) => Object.keys(cell.features?.values ?? {})))]
  return {
    cells: cells.length,
    units: new Set(cells.map((cell) => cell.unitId)).size,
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
      cells.map((cell): ArmFormationCell => {
        const state: FormationState =
          cell.formation?.formed === true
            ? 'formed'
            : cell.formation?.formed === false
              ? 'not-formed'
              : 'unknown'
        return {
          unit: cell.unitId,
          state,
          ...(cell.formation === null ? {} : { invariants: cell.formation.invariants }),
        }
      }),
      confidence,
    ),
  }
}

/**
 * Organization features per node, over all of its cells and per split. Every
 * cell counts: a cell with no run record contributes no feature value and an
 * undecided formation, and stays in both denominators. The signal is the
 * share of cells joined to a run record.
 */
export function organizationLens(
  state: SearchStateView,
  input: OrganizationLensInput,
): LensResult<OrganizationLensData, number | null> {
  const { byNode, gaps } = searchNodeOrganizationAttributions(state, input.readArtifact)
  const confidence = input.formationConfidence ?? DEFAULT_FORMATION_CONFIDENCE
  let cellCount = 0
  let joined = 0
  const nodes = state.nodes().map((node): NodeOrganization => {
    const invariants =
      byNode.get(node.nodeId)?.invariants ?? (node.ordinal === 0 ? input.rootInvariants : undefined)
    const detail = state.cells({ nodeId: node.nodeId }).map((cell): NodeOrganizationCell => {
      // The settled attempt's trace id first, then the latest attempt's run id.
      const ids: Array<['trace-id' | 'cell-run-id', string]> = []
      if (cell.traceId !== null) ids.push(['trace-id', cell.traceId])
      if (cell.lastRunId !== null) ids.push(['cell-run-id', cell.lastRunId])
      const found = ids.find(([, id]) => input.recordFor(id) !== undefined) ?? ids[0]
      const record = found === undefined ? undefined : input.recordFor(found[1])
      const features = record === undefined ? null : organizationFeatures(record)
      return {
        cellId: cell.cellId,
        split: cell.split,
        unitId: cell.unitId,
        runRecordId: found?.[1] ?? null,
        joinedBy: found?.[0] ?? null,
        features,
        formation:
          record === undefined || features === null
            ? null
            : checkOrganizationInvariants(record, features, invariants ?? []),
      }
    })
    cellCount += detail.length
    joined += detail.filter((cell) => cell.features !== null).length
    const splits = [...new Set(detail.map((cell) => cell.split))].sort()
    return {
      nodeId: node.nodeId,
      declared: invariants !== undefined,
      ...population(detail, confidence),
      detail,
      bySplit: Object.fromEntries(
        splits.map((split) => [
          split,
          population(
            detail.filter((cell) => cell.split === split),
            confidence,
          ),
        ]),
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
