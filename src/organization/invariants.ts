/**
 * organization invariants — what a design says must be true of the
 * organization it builds, checked against each cell's run record.
 *
 * An invariant is data: two terms and a comparison. A term is a number, a
 * feature, a count of members a selector picks (optionally of their distinct
 * outputs, labels, roles, parents or teams), or the number of member pairs
 * across two selections that share a conversation. "One team per distinct
 * candidate answer" is a count of teams equal to a count of distinct outputs;
 * "no reads across teams" is the feature `reads.cross-team` equal to zero.
 *
 * A cell reads `formed`, `not-formed` or `unknown` for each invariant.
 * `unknown` means the record cannot show a term, and says which. It is never
 * folded into either answer: an arm's formation rate counts it as undecided
 * (`src/arm-populations.ts`).
 */

import type { ArmFormationVerdict, FormationState } from '../arm-populations'
import { isUnavailable, type Measured, unavailable } from '../supervisor-run/types'
import {
  type OrganizationFeatures,
  type OrganizationTree,
  organizationTree,
  sharedContextPairs,
} from './features'
import type { OrganizationMember, OrganizationRecord } from './record'

/** Every stated field must hold for a member to be selected; an empty selector selects all. */
export interface MemberSelector {
  role?: string
  label?: string
  labelPrefix?: string
  /** Hops to the root. */
  depth?: number
  /** Whether the member has children. */
  delegating?: boolean
}

export type InvariantDistinct = 'output' | 'label' | 'role' | 'parent' | 'team'

export type InvariantTerm =
  | { value: number }
  | { feature: string }
  | { count: MemberSelector; distinct?: InvariantDistinct }
  | { sharedContexts: { a: MemberSelector; b: MemberSelector } }

export const INVARIANT_OPERATORS = ['eq', 'ne', 'lt', 'lte', 'gt', 'gte'] as const
export type InvariantOperator = (typeof INVARIANT_OPERATORS)[number]

export interface OrganizationInvariant {
  id: string
  description?: string
  left: InvariantTerm
  op: InvariantOperator
  right: InvariantTerm
}

export interface InvariantReading {
  id: string
  state: FormationState
  /** Each term's value; null when the record cannot show it. */
  left: number | null
  right: number | null
  reason: string
}

/** One cell's formation: the verdict an arm population row carries, with each invariant's reading. */
export interface OrganizationFormation extends ArmFormationVerdict {
  invariants: Record<string, FormationState>
  readings: InvariantReading[]
}

type Parsed<T> = { succeeded: true; value: T } | { succeeded: false; error: { message: string } }

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function parseSelector(value: unknown, at: string): MemberSelector {
  if (!isObject(value)) throw new TypeError(`${at} must be an object`)
  const selector: MemberSelector = {}
  for (const [key, field] of Object.entries(value)) {
    if (key === 'role' || key === 'label' || key === 'labelPrefix') {
      if (typeof field !== 'string' || !field) throw new TypeError(`${at}.${key} must be a string`)
      selector[key] = field
    } else if (key === 'depth') {
      if (!Number.isSafeInteger(field) || (field as number) < 0)
        throw new TypeError(`${at}.depth must be a whole number`)
      selector.depth = field as number
    } else if (key === 'delegating') {
      if (typeof field !== 'boolean') throw new TypeError(`${at}.delegating must be a boolean`)
      selector.delegating = field
    } else throw new TypeError(`${at}.${key} is not a selector field`)
  }
  return selector
}

function parseTerm(value: unknown, at: string): InvariantTerm {
  if (!isObject(value)) throw new TypeError(`${at} must be an object`)
  if ('value' in value) {
    if (typeof value.value !== 'number' || !Number.isFinite(value.value))
      throw new TypeError(`${at}.value must be a finite number`)
    return { value: value.value }
  }
  if ('feature' in value) {
    if (typeof value.feature !== 'string' || !value.feature)
      throw new TypeError(`${at}.feature must be a feature id`)
    return { feature: value.feature }
  }
  if ('count' in value) {
    const distinct = value.distinct
    if (
      distinct !== undefined &&
      !['output', 'label', 'role', 'parent', 'team'].includes(distinct as string)
    ) {
      throw new TypeError(`${at}.distinct must be output, label, role, parent or team`)
    }
    return {
      count: parseSelector(value.count, `${at}.count`),
      ...(distinct === undefined ? {} : { distinct: distinct as InvariantDistinct }),
    }
  }
  if ('sharedContexts' in value) {
    const pair = value.sharedContexts
    if (!isObject(pair)) throw new TypeError(`${at}.sharedContexts must be an object`)
    return {
      sharedContexts: {
        a: parseSelector(pair.a, `${at}.sharedContexts.a`),
        b: parseSelector(pair.b, `${at}.sharedContexts.b`),
      },
    }
  }
  throw new TypeError(`${at} must be a value, feature, count or sharedContexts term`)
}

/** Invariants as a design declares them in JSON. A malformed list fails whole. */
export function parseOrganizationInvariants(value: unknown): Parsed<OrganizationInvariant[]> {
  try {
    if (!Array.isArray(value)) throw new TypeError('invariants must be an array')
    const invariants = value.map((raw, index): OrganizationInvariant => {
      const at = `invariants[${index}]`
      if (!isObject(raw)) throw new TypeError(`${at} must be an object`)
      if (typeof raw.id !== 'string' || !raw.id.trim()) throw new TypeError(`${at}.id is required`)
      if (!(INVARIANT_OPERATORS as readonly unknown[]).includes(raw.op))
        throw new TypeError(`${at}.op must be one of ${INVARIANT_OPERATORS.join(', ')}`)
      if (raw.description !== undefined && typeof raw.description !== 'string')
        throw new TypeError(`${at}.description must be a string`)
      return {
        id: raw.id,
        ...(raw.description === undefined ? {} : { description: raw.description }),
        left: parseTerm(raw.left, `${at}.left`),
        op: raw.op as InvariantOperator,
        right: parseTerm(raw.right, `${at}.right`),
      }
    })
    if (new Set(invariants.map((invariant) => invariant.id)).size !== invariants.length)
      throw new TypeError('invariant ids must be distinct')
    return { succeeded: true, value: invariants }
  } catch (error) {
    return {
      succeeded: false,
      error: { message: error instanceof Error ? error.message : String(error) },
    }
  }
}

function select(
  record: OrganizationRecord,
  tree: OrganizationTree,
  selector: MemberSelector,
): Measured<OrganizationMember[]> {
  if (selector.depth !== undefined && tree.unplaced.length > 0) {
    return unavailable(`${tree.unplaced.length} members are not placed, so depth cannot select`)
  }
  return record.members.filter(
    (member) =>
      (selector.role === undefined || member.role === selector.role) &&
      (selector.label === undefined || member.label === selector.label) &&
      (selector.labelPrefix === undefined ||
        (member.label?.startsWith(selector.labelPrefix) ?? false)) &&
      (selector.depth === undefined || tree.depthOf(member.id) === selector.depth) &&
      (selector.delegating === undefined || tree.childrenOf.has(member.id) === selector.delegating),
  )
}

function termValue(
  term: InvariantTerm,
  record: OrganizationRecord,
  tree: OrganizationTree,
  features: OrganizationFeatures,
): Measured<number> {
  if ('value' in term) return term.value
  if ('feature' in term) {
    return features.values[term.feature] ?? unavailable(`no feature named ${term.feature}`)
  }
  if ('sharedContexts' in term) {
    const a = select(record, tree, term.sharedContexts.a)
    if (isUnavailable(a)) return a
    const b = select(record, tree, term.sharedContexts.b)
    return isUnavailable(b) ? b : sharedContextPairs(a, b)
  }
  const members = select(record, tree, term.count)
  if (isUnavailable(members)) return members
  if (term.distinct === undefined) return members.length
  const keyOf = (member: OrganizationMember): string | null => {
    if (term.distinct === 'output') return member.output
    if (term.distinct === 'label') return member.label
    if (term.distinct === 'role') return member.role
    if (term.distinct === 'team') return tree.teamOf(member.id)
    return tree.parentOf.get(member.id) ?? null
  }
  const keys = members.map(keyOf)
  const missing = keys.filter((key) => key === null).length
  return missing > 0
    ? unavailable(`${missing} of ${members.length} selected members carry no ${term.distinct}`)
    : new Set(keys).size
}

const HOLDS: Record<InvariantOperator, (left: number, right: number) => boolean> = {
  eq: (left, right) => left === right,
  ne: (left, right) => left !== right,
  lt: (left, right) => left < right,
  lte: (left, right) => left <= right,
  gt: (left, right) => left > right,
  gte: (left, right) => left >= right,
}

/**
 * One cell's formation against the invariants its design declares. The cell
 * formed when every invariant holds, did not when any fails, and is unknown
 * otherwise. A design that declares none has nothing to form: unknown.
 */
export function checkOrganizationInvariants(
  record: OrganizationRecord,
  features: OrganizationFeatures,
  invariants: readonly OrganizationInvariant[],
): OrganizationFormation {
  const tree = organizationTree(record)
  const readings = invariants.map((invariant): InvariantReading => {
    const left = termValue(invariant.left, record, tree, features)
    const right = termValue(invariant.right, record, tree, features)
    if (isUnavailable(left) || isUnavailable(right)) {
      return {
        id: invariant.id,
        state: 'unknown',
        left: isUnavailable(left) ? null : left,
        right: isUnavailable(right) ? null : right,
        reason: [left, right]
          .flatMap((value) => (isUnavailable(value) ? [value.unavailable] : []))
          .join('; '),
      }
    }
    const holds = HOLDS[invariant.op](left, right)
    return {
      id: invariant.id,
      state: holds ? 'formed' : 'not-formed',
      left,
      right,
      reason: `${left} ${invariant.op} ${right} is ${holds}`,
    }
  })
  const failed = readings.filter((reading) => reading.state === 'not-formed')
  const undecided = readings.filter((reading) => reading.state === 'unknown')
  const formed =
    failed.length > 0 ? false : readings.length > 0 && undecided.length === 0 ? true : null
  const reason =
    readings.length === 0
      ? 'the design declares no invariants'
      : [...failed, ...(failed.length > 0 ? [] : undecided)]
          .map((reading) => `${reading.id}: ${reading.reason}`)
          .join('; ')
  return {
    formed,
    ...(reason ? { reason } : {}),
    invariants: Object.fromEntries(readings.map((reading) => [reading.id, reading.state])),
    readings,
  }
}
