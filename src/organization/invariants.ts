/**
 * organization invariants — what a design says must be true of the
 * organization it builds, checked against each cell's run record.
 *
 * An invariant is data: two terms and a comparison. A term is a number, a
 * feature, a count of members a selector picks (optionally of their distinct
 * outputs, labels, roles, parents or teams), whether two selections share a
 * conversation (1 or 0), or the share of the organization's tokens a selection
 * spent. "One team per distinct candidate answer" is a count of teams equal to
 * a count of distinct outputs; "nothing delivered across teams" is the feature
 * `deliveries.cross-team` equal to zero; "the judge did not read the judged
 * members' context" is `sharesContext` equal to zero.
 *
 * A cell reads `formed`, `not-formed` or `unknown` for each invariant.
 * `unknown` means the record cannot show a term, and says which. It is never
 * folded into either answer: an arm's formation rate counts it as undecided
 * (`src/arm-populations.ts`).
 *
 * An invariant is a check that the assigned design was built, not a measure
 * of how good the run was, so it needs no admission by a validity study. A
 * feature used to rank, select or predict does (`./validity`).
 *
 * Declarations are parsed strictly: a field, feature id or operator the
 * parser does not know fails the whole list, so a misspelt invariant never
 * reads as one the record cannot decide.
 */

import type { ArmFormationVerdict, FormationState } from '../arm-populations'
import { isUnavailable, type Measured, unavailable } from '../supervisor-run/types'
import { lacksTeammate } from './coverage'
import {
  isOrganizationFeatureId,
  type OrganizationFeatures,
  type OrganizationTree,
  organizationTree,
  sharesContext,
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

const INVARIANT_DISTINCT = ['output', 'label', 'role', 'parent', 'team'] as const
export type InvariantDistinct = (typeof INVARIANT_DISTINCT)[number]

export type InvariantTerm =
  | { value: number }
  /** A fixed feature id, or `tokens.share.<role>`. */
  | { feature: string }
  | { count: MemberSelector; distinct?: InvariantDistinct }
  /** 1 when a member `a` selects shares a conversation with one `b` selects, else 0. */
  | { sharesContext: { a: MemberSelector; b: MemberSelector } }
  /** The selected members' own tokens ÷ the organization's total tokens. */
  | { tokenShare: MemberSelector }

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

/** A selector as data. A field it does not know throws, so a misspelt one never selects everybody. */
export function parseMemberSelector(value: unknown, at: string): MemberSelector {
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

/** Refuses any field outside `allowed`, so a misspelt field is an error, not a term that is ignored. */
function onlyFields(value: Record<string, unknown>, allowed: readonly string[], at: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new TypeError(`${at}.${key} is not a field of ${at}`)
  }
}

function parseTerm(value: unknown, at: string): InvariantTerm {
  if (!isObject(value)) throw new TypeError(`${at} must be an object`)
  if (Object.hasOwn(value, 'value')) {
    onlyFields(value, ['value'], at)
    if (typeof value.value !== 'number' || !Number.isFinite(value.value))
      throw new TypeError(`${at}.value must be a finite number`)
    return { value: value.value }
  }
  if (Object.hasOwn(value, 'feature')) {
    onlyFields(value, ['feature'], at)
    if (typeof value.feature !== 'string' || !isOrganizationFeatureId(value.feature))
      throw new TypeError(`${at}.feature ${JSON.stringify(value.feature)} is not a feature id`)
    return { feature: value.feature }
  }
  if (Object.hasOwn(value, 'count')) {
    onlyFields(value, ['count', 'distinct'], at)
    const distinct = value.distinct
    if (distinct !== undefined && !(INVARIANT_DISTINCT as readonly unknown[]).includes(distinct)) {
      throw new TypeError(`${at}.distinct must be one of ${INVARIANT_DISTINCT.join(', ')}`)
    }
    return {
      count: parseMemberSelector(value.count, `${at}.count`),
      ...(distinct === undefined ? {} : { distinct: distinct as InvariantDistinct }),
    }
  }
  if (Object.hasOwn(value, 'sharesContext')) {
    onlyFields(value, ['sharesContext'], at)
    const pair = value.sharesContext
    if (!isObject(pair)) throw new TypeError(`${at}.sharesContext must be an object`)
    onlyFields(pair, ['a', 'b'], `${at}.sharesContext`)
    return {
      sharesContext: {
        a: parseMemberSelector(pair.a, `${at}.sharesContext.a`),
        b: parseMemberSelector(pair.b, `${at}.sharesContext.b`),
      },
    }
  }
  if (Object.hasOwn(value, 'tokenShare')) {
    onlyFields(value, ['tokenShare'], at)
    return { tokenShare: parseMemberSelector(value.tokenShare, `${at}.tokenShare`) }
  }
  throw new TypeError(`${at} must be a value, feature, count, sharesContext or tokenShare term`)
}

/** Invariants as a design declares them in JSON. A malformed list fails whole. */
export function parseOrganizationInvariants(value: unknown): Parsed<OrganizationInvariant[]> {
  try {
    if (!Array.isArray(value)) throw new TypeError('invariants must be an array')
    const invariants = value.map((raw, index): OrganizationInvariant => {
      const at = `invariants[${index}]`
      if (!isObject(raw)) throw new TypeError(`${at} must be an object`)
      onlyFields(raw, ['id', 'description', 'left', 'op', 'right'], at)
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

/** The members a selector picks, or why the record cannot tell. */
export function selectMembers(
  record: OrganizationRecord,
  tree: OrganizationTree,
  selector: MemberSelector,
): Measured<OrganizationMember[]> {
  // An unplaced member is somebody's child at some depth the record does not name.
  if (
    (selector.depth !== undefined || selector.delegating !== undefined) &&
    tree.unplaced.length > 0
  ) {
    return unavailable(
      `${tree.unplaced.length} members are not placed under a parent, so depth and delegation cannot select`,
    )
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
    // A role's share is a feature only of a record that names the role.
    return Object.hasOwn(features.values, term.feature)
      ? features.values[term.feature]!
      : unavailable(`the record shows no feature ${term.feature}`)
  }
  if ('sharesContext' in term) {
    const a = selectMembers(record, tree, term.sharesContext.a)
    if (isUnavailable(a)) return a
    const b = selectMembers(record, tree, term.sharesContext.b)
    if (isUnavailable(b)) return b
    const shared = sharesContext(a, b)
    return isUnavailable(shared) ? shared : shared ? 1 : 0
  }
  if ('tokenShare' in term) {
    const members = selectMembers(record, tree, term.tokenShare)
    if (isUnavailable(members)) return members
    const total = features.values['tokens.total']
    if (total === undefined || isUnavailable(total)) {
      return total ?? unavailable('the record shows no token total')
    }
    if (total === 0) return unavailable('no tokens to take a share of')
    let spent = 0
    for (const member of members) {
      if (isUnavailable(member.tokens)) {
        return unavailable(`selected member ${member.id} reports no tokens of its own`)
      }
      spent += member.tokens.input + member.tokens.output
    }
    return spent / total
  }
  const members = selectMembers(record, tree, term.count)
  if (isUnavailable(members)) return members
  const distinct = term.distinct
  if (distinct === undefined) return members.length
  // A key, `null` when the member has none (it adds no distinct value), or the reason it is not known.
  const keyOf = (member: OrganizationMember): Measured<string | null> => {
    if (distinct === 'output') return member.output
    if (distinct === 'label') return member.label ?? unavailable('the source names no label')
    if (distinct === 'role') return member.role ?? unavailable('the source names no role')
    if (distinct === 'team') {
      const team = tree.teamOf(member.id)
      return team === undefined ? unavailable('the record does not place the member') : team
    }
    if (tree.roots.includes(member.id)) return null
    return tree.parentOf.get(member.id) ?? unavailable('the record does not place the member')
  }
  const keys = members.map(keyOf)
  const missing = keys.filter((key) => isUnavailable(key)).length
  return missing > 0
    ? unavailable(`${missing} of ${members.length} selected members show no ${distinct}`)
    : new Set(keys.filter((key) => key !== null)).size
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
  const missing = lacksTeammate(new Map(record.members.map(({ id, parent }) => [id, parent])))
  const read = (term: InvariantTerm): Measured<number> => {
    const value = termValue(term, record, tree, features)
    if (missing === null || 'value' in term || isUnavailable(value)) return value
    // A missing parent can change team totals. It cannot undo a witnessed
    // shared conversation or change how many members this record cannot place.
    if ('sharesContext' in term && value === 1) return value
    if ('feature' in term && term.feature === 'unplaced-members') return value
    return unavailable(missing)
  }
  const readings = invariants.map((invariant): InvariantReading => {
    const left = read(invariant.left)
    const right = read(invariant.right)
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
