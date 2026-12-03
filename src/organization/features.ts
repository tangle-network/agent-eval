/**
 * organization features — numbers that describe the organization a run
 * record shows, with no list of shapes behind them.
 *
 * Each feature is one number or `unavailable` with the reason the record
 * cannot show it. A count the record can show and found none of is `0`; a
 * share whose denominator is zero is unavailable, because nothing was there
 * to take a share of. A feature is a measure: before anything is decided on
 * one it has to pass `organizationFeatureValidityPlan` like any other.
 */

import { liveCountSeries, liveSteps } from '../supervisor-run/analyze-orchestration'
import { isUnavailable, type Measured, unavailable } from '../supervisor-run/types'
import type { OrganizationMember, OrganizationRecord, OrganizationTokens } from './record'

/** Travels with every reading; a changed definition changes it. */
export const ORGANIZATION_FEATURE_SET_VERSION = '1'

export interface OrganizationFeatureDefinition {
  id: string
  description: string
}

/** The fixed features. A record also yields one `tokens.share.<role>` per role it names. */
export const ORGANIZATION_FEATURES = [
  { id: 'members', description: 'Members in the record.' },
  { id: 'roots', description: 'Members with no parent.' },
  { id: 'unplaced-members', description: 'Members the record does not place under a parent.' },
  { id: 'depth', description: 'Longest chain of parents under a root.' },
  { id: 'fan-out.root', description: 'Children of the root.' },
  { id: 'fan-out.max', description: 'Most children under one member.' },
  { id: 'fan-out.mean', description: 'Children per member that has any.' },
  { id: 'delegating-share', description: 'Members with children ÷ members.' },
  { id: 'teams', description: 'Children of the root that have children of their own.' },
  { id: 'fan-out.peak-live', description: 'Most non-root members live at one instant.' },
  { id: 'fan-out.mean-live', description: 'Non-root members live, averaged over the run.' },
  {
    id: 'fan-out.peak-at-share',
    description: 'When the peak was first reached, as a share of the run: 0 at its start.',
  },
  {
    id: 'fan-out.waves',
    description: 'Runs of starts with no end between them: how many times the organization grew.',
  },
  {
    id: 'fan-out.late-start-share',
    description: 'Non-root members started after the first member ended ÷ non-root members.',
  },
  { id: 'tokens.reporting-share', description: 'Members that report their own tokens ÷ members.' },
  { id: 'tokens.total', description: 'Input plus output tokens of the whole organization.' },
  { id: 'tokens.output-share', description: 'Output tokens ÷ total tokens.' },
  { id: 'tokens.root-share', description: "The root's own tokens ÷ total tokens." },
  { id: 'tokens.leaf-share', description: 'Tokens of members with no children ÷ total tokens.' },
  { id: 'messages.total', description: 'Messages that reached a member.' },
  { id: 'messages.per-member', description: 'Messages ÷ members.' },
  { id: 'messages.down-share', description: 'Messages from an ancestor to its descendant.' },
  { id: 'messages.up-share', description: 'Messages from a descendant to its ancestor.' },
  { id: 'messages.lateral-share', description: 'Messages between members with the same parent.' },
  { id: 'messages.cross-team-share', description: 'Messages between two teams.' },
  { id: 'reads.total', description: "Deliveries of one member's state to another." },
  { id: 'reads.cross-team', description: 'Reads whose owner and reader are in two teams.' },
  { id: 'reads.cross-team-share', description: 'Cross-team reads ÷ reads.' },
  { id: 'judge.count', description: 'Members the record marks as judges.' },
  {
    id: 'judge.shared-context-share',
    description: 'Judges that share a conversation with a member that is not a judge ÷ judges.',
  },
] as const satisfies readonly OrganizationFeatureDefinition[]

export type OrganizationFeatureId = (typeof ORGANIZATION_FEATURES)[number]['id']

/** Feature id of one role's share of the tokens. */
export function roleTokenShareFeatureId(role: string): string {
  return `tokens.share.${role}`
}

export interface OrganizationFeatures {
  runRecordId: string
  source: OrganizationRecord['source']
  version: typeof ORGANIZATION_FEATURE_SET_VERSION
  /** Every fixed feature, and one `tokens.share.<role>` per role the record names. */
  values: Record<string, Measured<number>>
  /** Each role's own tokens and member count. */
  tokensByRole: Measured<Record<string, OrganizationTokens & { members: number }>>
  /** Non-root members live after each start or end: the fan-out over time. */
  fanOutOverTime: Measured<readonly { at: number; live: number }[]>
}

/** The tree a record's parents describe, for features and invariants alike. */
export interface OrganizationTree {
  byId: ReadonlyMap<string, OrganizationMember>
  parentOf: ReadonlyMap<string, string>
  childrenOf: ReadonlyMap<string, readonly string[]>
  roots: readonly string[]
  unplaced: readonly string[]
  /** Hops to a root; undefined for a member under an unplaced one. */
  depthOf(id: string): number | undefined
  /**
   * The team the member is in: the child of a root it is, or is under, when
   * that child has children of its own. Null for a root, for a member that
   * works alone under a root, and for an unplaced chain.
   */
  teamOf(id: string): string | null
  isAncestor(ancestor: string, id: string): boolean
}

export function organizationTree(record: OrganizationRecord): OrganizationTree {
  const byId = new Map(record.members.map((member) => [member.id, member]))
  const parentOf = new Map<string, string>()
  const children = new Map<string, string[]>()
  const roots: string[] = []
  const unplaced: string[] = []
  for (const member of record.members) {
    if (member.parent === null) roots.push(member.id)
    else if (isUnavailable(member.parent) || !byId.has(member.parent)) unplaced.push(member.id)
    else {
      parentOf.set(member.id, member.parent)
      children.set(member.parent, [...(children.get(member.parent) ?? []), member.id])
    }
  }
  const rootSet = new Set(roots)
  const chain = (id: string): string[] | undefined => {
    const path = [id]
    const seen = new Set(path)
    for (let at = parentOf.get(id); at !== undefined; at = parentOf.get(at)) {
      if (seen.has(at)) return undefined
      seen.add(at)
      path.push(at)
    }
    return rootSet.has(path[path.length - 1]!) ? path : undefined
  }
  return {
    byId,
    parentOf,
    childrenOf: children,
    roots,
    unplaced,
    depthOf: (id) => {
      const path = chain(id)
      return path === undefined ? undefined : path.length - 1
    },
    teamOf: (id) => {
      const path = chain(id)
      const lead = path === undefined || path.length < 2 ? undefined : path[path.length - 2]
      return lead !== undefined && children.has(lead) ? lead : null
    },
    isAncestor: (ancestor, id) => {
      const path = chain(id)
      return path !== undefined && path.indexOf(ancestor) > 0
    },
  }
}

const share = (part: number, whole: number, of: string): Measured<number> =>
  whole === 0 ? unavailable(`no ${of} to take a share of`) : part / whole

function structure(tree: OrganizationTree, n: number): Record<string, Measured<number>> {
  const unplacedReason = `${tree.unplaced.length} of ${n} members are not placed under a parent`
  const depths = [...tree.byId.keys()].map((id) => tree.depthOf(id))
  const counts = [...tree.childrenOf.values()].map((ids) => ids.length)
  const oneRoot = tree.roots.length === 1 ? tree.roots[0]! : null
  const rootChildren = oneRoot === null ? [] : (tree.childrenOf.get(oneRoot) ?? [])
  const needsOneRoot = unavailable(`the record has ${tree.roots.length} roots`)
  return {
    members: n,
    roots: tree.roots.length,
    'unplaced-members': tree.unplaced.length,
    depth: depths.some((d) => d === undefined)
      ? unavailable(unplacedReason)
      : Math.max(0, ...(depths as number[])),
    'fan-out.root': oneRoot === null ? needsOneRoot : rootChildren.length,
    'fan-out.max': Math.max(0, ...counts),
    'fan-out.mean':
      counts.length === 0 ? 0 : counts.reduce((sum, count) => sum + count, 0) / counts.length,
    'delegating-share': counts.length / n,
    teams:
      oneRoot === null
        ? needsOneRoot
        : rootChildren.filter((id) => (tree.childrenOf.get(id)?.length ?? 0) > 0).length,
  }
}

function overTime(
  record: OrganizationRecord,
  tree: OrganizationTree,
): { values: Record<string, Measured<number>>; series: OrganizationFeatures['fanOutOverTime'] } {
  const ids = [
    'fan-out.peak-live',
    'fan-out.mean-live',
    'fan-out.peak-at-share',
    'fan-out.waves',
    'fan-out.late-start-share',
  ]
  const all = (value: Measured<number>) => Object.fromEntries(ids.map((id) => [id, value]))
  const rootSet = new Set(tree.roots)
  const others = record.members.filter((member) => !rootSet.has(member.id))
  if (others.length === 0) {
    const none = unavailable('the record has no member under a root')
    return {
      values: {
        ...all(none),
        'fan-out.peak-live': 0,
        'fan-out.mean-live': 0,
        'fan-out.waves': 0,
      },
      series: [],
    }
  }
  const undated = others.filter((member) => member.startedAt === null).length
  if (undated > 0) {
    const reason = unavailable(`${undated} of ${others.length} members carry no start instant`)
    return { values: all(reason), series: reason }
  }
  const instants = record.members.flatMap((member) =>
    [member.startedAt, member.endedAt].filter((at): at is number => at !== null),
  )
  const from = Math.min(...instants)
  const to = Math.max(...instants)
  const steps = liveSteps(
    others.map((member) => member.startedAt),
    others.map((member) => member.endedAt),
  )
  const series = liveCountSeries(steps)
  let peak = 0
  let peakAt = from
  let area = 0
  for (const [index, point] of series.entries()) {
    if (point.live > peak) {
      peak = point.live
      peakAt = point.at
    }
    area += point.live * ((series[index + 1]?.at ?? to) - point.at)
  }
  let waves = 0
  let endedSinceWave = true
  for (const step of steps) {
    if (step.delta === -1) endedSinceWave = true
    else if (endedSinceWave) {
      waves += 1
      endedSinceWave = false
    }
  }
  const firstEnd = Math.min(...others.flatMap((m) => (m.endedAt === null ? [] : [m.endedAt])))
  const span = to - from
  const noSpan = unavailable('every instant in the record is the same')
  return {
    values: {
      'fan-out.peak-live': peak,
      'fan-out.mean-live': span === 0 ? noSpan : area / span,
      'fan-out.peak-at-share': span === 0 ? noSpan : (peakAt - from) / span,
      'fan-out.waves': waves,
      'fan-out.late-start-share':
        others.filter((member) => member.startedAt! > firstEnd).length / others.length,
    },
    series,
  }
}

function tokens(
  record: OrganizationRecord,
  tree: OrganizationTree,
): {
  values: Record<string, Measured<number>>
  byRole: OrganizationFeatures['tokensByRole']
} {
  const n = record.members.length
  const own = new Map<string, OrganizationTokens>()
  for (const member of record.members) {
    if (!isUnavailable(member.tokens)) own.set(member.id, member.tokens)
  }
  const sum = (rows: readonly OrganizationTokens[]): OrganizationTokens => ({
    input: rows.reduce((total, row) => total + row.input, 0),
    output: rows.reduce((total, row) => total + row.output, 0),
  })
  const missing = unavailable(`${n - own.size} of ${n} members report no tokens of their own`)
  const oneRoot = tree.roots.length === 1 ? tree.roots[0]! : null
  // Every member's own tokens, or the root's own plus each of its children's subtree total.
  let total: Measured<OrganizationTokens> = missing
  if (own.size === n) total = sum([...own.values()])
  else if (oneRoot !== null && own.has(oneRoot) && tree.unplaced.length === 0) {
    const subtrees = (tree.childrenOf.get(oneRoot) ?? []).map(
      (id) => tree.byId.get(id)!.subtreeTokens,
    )
    if (subtrees.every((row): row is OrganizationTokens => !isUnavailable(row))) {
      total = sum([own.get(oneRoot)!, ...subtrees])
    }
  }
  const whole = isUnavailable(total) ? null : total.input + total.output
  const of = (part: Measured<number>): Measured<number> =>
    isUnavailable(total) ? total : isUnavailable(part) ? part : share(part, whole!, 'tokens')
  const leaves = record.members.filter((member) => !tree.childrenOf.has(member.id))
  const leafTokens = leaves.flatMap((member) => (own.has(member.id) ? [own.get(member.id)!] : []))
  const roles = [...new Set(record.members.flatMap((m) => (m.role === null ? [] : [m.role])))]
  const allOwn = own.size === n
  const byRole: Record<string, OrganizationTokens & { members: number }> = {}
  for (const role of allOwn ? roles : []) {
    const members = record.members.filter((member) => member.role === role)
    byRole[role] = { ...sum(members.map((m) => own.get(m.id)!)), members: members.length }
  }
  return {
    values: {
      'tokens.reporting-share': own.size / n,
      'tokens.total': isUnavailable(total) ? total : total.input + total.output,
      'tokens.output-share': of(isUnavailable(total) ? total : total.output),
      'tokens.root-share': of(
        oneRoot === null
          ? unavailable(`the record has ${tree.roots.length} roots`)
          : own.has(oneRoot)
            ? own.get(oneRoot)!.input + own.get(oneRoot)!.output
            : unavailable('the root reports no tokens of its own'),
      ),
      'tokens.leaf-share': of(
        leafTokens.length === leaves.length
          ? sum(leafTokens).input + sum(leafTokens).output
          : unavailable(
              `${leaves.length - leafTokens.length} of ${leaves.length} members with no children report no tokens`,
            ),
      ),
      ...Object.fromEntries(
        roles.map((role) => [
          roleTokenShareFeatureId(role),
          allOwn ? of(byRole[role]!.input + byRole[role]!.output) : missing,
        ]),
      ),
    },
    byRole: allOwn ? byRole : missing,
  }
}

function exchanges(record: OrganizationRecord, tree: OrganizationTree) {
  const values: Record<string, Measured<number>> = {}
  const shares = ['down', 'up', 'lateral', 'cross-team'].map((name) => `messages.${name}-share`)
  if (isUnavailable(record.messages)) {
    for (const id of ['messages.total', 'messages.per-member', ...shares]) {
      values[id] = record.messages
    }
  } else {
    const rows = record.messages
    values['messages.total'] = rows.length
    values['messages.per-member'] = rows.length / record.members.length
    const unjoined = rows.filter((row) => isUnavailable(row.from)).length
    const counts = { down: 0, up: 0, lateral: 0, 'cross-team': 0 }
    for (const row of rows) {
      if (isUnavailable(row.from)) continue
      if (tree.isAncestor(row.from, row.to)) counts.down += 1
      else if (tree.isAncestor(row.to, row.from)) counts.up += 1
      const parent = tree.parentOf.get(row.to)
      if (parent !== undefined && row.from !== row.to && parent === tree.parentOf.get(row.from)) {
        counts.lateral += 1
      }
      const [a, b] = [tree.teamOf(row.from), tree.teamOf(row.to)]
      if (a !== null && b !== null && a !== b) counts['cross-team'] += 1
    }
    for (const [name, count] of Object.entries(counts)) {
      values[`messages.${name}-share`] =
        unjoined > 0
          ? unavailable(`${unjoined} of ${rows.length} senders are not joined to a member`)
          : share(count, rows.length, 'messages')
    }
  }
  if (isUnavailable(record.reads)) {
    for (const id of ['reads.total', 'reads.cross-team', 'reads.cross-team-share']) {
      values[id] = record.reads
    }
  } else {
    const rows = record.reads
    values['reads.total'] = rows.length
    const unjoined = rows.filter((r) => isUnavailable(r.owner) || isUnavailable(r.reader)).length
    const crossing = rows.filter((row) => {
      if (isUnavailable(row.owner) || isUnavailable(row.reader)) return false
      const [a, b] = [tree.teamOf(row.owner), tree.teamOf(row.reader)]
      return a !== null && b !== null && a !== b
    }).length
    const blocked = unavailable(`${unjoined} of ${rows.length} reads are not joined to two members`)
    values['reads.cross-team'] = unjoined > 0 ? blocked : crossing
    values['reads.cross-team-share'] =
      unjoined > 0 ? blocked : share(crossing, rows.length, 'reads')
  }
  return values
}

/**
 * Whether two selections of members share a conversation: `true` when a pair
 * does, `false` when every context is known and none is shared, unavailable
 * when a missing context could hide one.
 */
export function sharedContextPairs(
  a: readonly OrganizationMember[],
  b: readonly OrganizationMember[],
): Measured<number> {
  let pairs = 0
  let hidden = 0
  for (const left of a) {
    for (const right of b) {
      if (left.id === right.id) continue
      if (isUnavailable(left.contexts) || isUnavailable(right.contexts)) hidden += 1
      else if (left.contexts.some((id) => (right.contexts as readonly string[]).includes(id))) {
        pairs += 1
      }
    }
  }
  return hidden > 0 && pairs === 0
    ? unavailable(`${hidden} pairs include a member whose conversations are not recorded`)
    : pairs
}

function judges(record: OrganizationRecord): Record<string, Measured<number>> {
  if (isUnavailable(record.judges)) {
    return { 'judge.count': record.judges, 'judge.shared-context-share': record.judges }
  }
  const ids = new Set(record.judges)
  const judging = record.members.filter((member) => ids.has(member.id))
  const judged = record.members.filter((member) => !ids.has(member.id))
  if (judging.length === 0) {
    return {
      'judge.count': 0,
      'judge.shared-context-share': unavailable('the record marks no judge'),
    }
  }
  let sharing = 0
  for (const judge of judging) {
    const pairs = sharedContextPairs([judge], judged)
    if (isUnavailable(pairs)) {
      return { 'judge.count': judging.length, 'judge.shared-context-share': pairs }
    }
    if (pairs > 0) sharing += 1
  }
  return { 'judge.count': judging.length, 'judge.shared-context-share': sharing / judging.length }
}

/** Every feature of one record. */
export function organizationFeatures(record: OrganizationRecord): OrganizationFeatures {
  const tree = organizationTree(record)
  const time = overTime(record, tree)
  const spend = tokens(record, tree)
  return {
    runRecordId: record.runRecordId,
    source: record.source,
    version: ORGANIZATION_FEATURE_SET_VERSION,
    values: {
      ...structure(tree, record.members.length),
      ...time.values,
      ...spend.values,
      ...exchanges(record, tree),
      ...judges(record),
    },
    tokensByRole: spend.byRole,
    fanOutOverTime: time.series,
  }
}

/** The features a record shows, as plain numbers; an unavailable feature has no key. */
export function observedFeatureValues(features: OrganizationFeatures): Record<string, number> {
  return Object.fromEntries(
    Object.entries(features.values).filter(
      (entry): entry is [string, number] => typeof entry[1] === 'number',
    ),
  )
}
