/**
 * organization features — numbers that describe the organization a run
 * record shows, with no list of shapes behind them.
 *
 * Each feature is one number or `unavailable` with the reason the record
 * cannot show it. A count the record can show and found none of is `0`; a
 * share whose denominator is zero is unavailable, because nothing was there
 * to take a share of. A feature describes a run. Before one is used to rank,
 * select or predict, it has to be admitted by the validity study its plan
 * seals (`./validity`).
 *
 * The tree reductions are the ones `team-shape` classifies with, and the
 * live-count reductions the ones the supervisor-run report measures
 * concurrency with: one definition of a parent, a wave and a peak.
 */

import { acyclicParents, ancestorChain, childrenByParent, treeFanOut } from '../analyst/team-shape'
import {
  integrateLive,
  liveCountSeries,
  liveSteps,
  liveWaves,
} from '../supervisor-run/analyze-orchestration'
import { isUnavailable, type Measured, unavailable } from '../supervisor-run/types'
import type {
  OrganizationMember,
  OrganizationRecord,
  OrganizationTokens,
  OrganizationTransfer,
} from './record'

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
  { id: 'delegating-member-share', description: 'Members with children ÷ members.' },
  { id: 'teams', description: 'Children of the root that have children of their own.' },
  { id: 'fan-out.peak-live', description: 'Most non-root members live at one instant.' },
  {
    id: 'fan-out.mean-live',
    description: "Non-root members live, averaged over the record's window.",
  },
  {
    id: 'fan-out.peak-at-share',
    description: 'When the peak was first reached, as a share of the window: 0 at its start.',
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
  {
    id: 'deliveries.total',
    description: "Payloads the run's graph bound from one member's output to another's input.",
  },
  { id: 'deliveries.cross-team', description: 'Deliveries whose two ends are in two teams.' },
  { id: 'deliveries.cross-team-share', description: 'Cross-team deliveries ÷ deliveries.' },
  { id: 'reads.total', description: 'Reads by one member of state another stored.' },
  { id: 'reads.cross-team', description: 'Reads whose owner and reader are in two teams.' },
  { id: 'reads.cross-team-share', description: 'Cross-team reads ÷ reads.' },
  { id: 'judge.count', description: 'Members the record marks as judges.' },
  {
    id: 'judge.shared-context-share',
    description: 'Judges that share a conversation with a member that is not a judge ÷ judges.',
  },
] as const satisfies readonly OrganizationFeatureDefinition[]

export type OrganizationFeatureId = (typeof ORGANIZATION_FEATURES)[number]['id']

const ROLE_SHARE_PREFIX = 'tokens.share.'

/** Feature id of one role's share of the tokens. */
export function roleTokenShareFeatureId(role: string): string {
  return `${ROLE_SHARE_PREFIX}${role}`
}

/** Whether an id names a feature: a fixed one, or a role's share of the tokens. */
export function isOrganizationFeatureId(id: string): boolean {
  return (
    ORGANIZATION_FEATURES.some((feature) => feature.id === id) ||
    (id.startsWith(ROLE_SHARE_PREFIX) && id.length > ROLE_SHARE_PREFIX.length)
  )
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
  /** Members with no usable parent: none stated, one outside the record, or one on a loop. */
  unplaced: readonly string[]
  /** Hops to a root; undefined for a member that is unplaced or under one. */
  depthOf(id: string): number | undefined
  /**
   * The team the member is in: the child of a root it is, or is under, when
   * that child has children of its own. Null for a root and for a member that
   * works alone under a root. Undefined when the record does not place the
   * member under a root, so its team is not known.
   */
  teamOf(id: string): string | null | undefined
  isAncestor(ancestor: string, id: string): boolean
}

export function organizationTree(record: OrganizationRecord): OrganizationTree {
  const byId = new Map(record.members.map((member) => [member.id, member]))
  const stated = new Map<string, string>()
  const roots: string[] = []
  for (const member of record.members) {
    const parent = member.parent
    if (parent === null) roots.push(member.id)
    else if (!isUnavailable(parent) && parent !== member.id && byId.has(parent)) {
      stated.set(member.id, parent)
    }
  }
  const { parentOf } = acyclicParents(stated)
  const childrenOf = childrenByParent(parentOf)
  const rootSet = new Set(roots)
  const unplaced = record.members
    .filter((member) => !rootSet.has(member.id) && !parentOf.has(member.id))
    .map((member) => member.id)
  // The member and its ancestors up to a root; undefined when the chain ends anywhere else.
  const chain = (id: string): string[] | undefined => {
    if (!byId.has(id)) return undefined
    const path = ancestorChain(parentOf, id)
    return rootSet.has(path[path.length - 1]!) ? path : undefined
  }
  return {
    byId,
    parentOf,
    childrenOf,
    roots,
    unplaced,
    depthOf: (id) => {
      const path = chain(id)
      return path === undefined ? undefined : path.length - 1
    },
    teamOf: (id) => {
      const path = chain(id)
      if (path === undefined) return undefined
      const lead = path.length < 2 ? undefined : path[path.length - 2]
      return lead !== undefined && childrenOf.has(lead) ? lead : null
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
  // An unplaced member is somebody's child the record does not name, so no count of children holds.
  const blocked =
    tree.unplaced.length === 0
      ? null
      : unavailable(`${tree.unplaced.length} of ${n} members are not placed under a parent`)
  const oneRoot = tree.roots.length === 1 ? tree.roots[0]! : null
  const needsOneRoot = unavailable(`the record has ${tree.roots.length} roots`)
  // `max` is over every member, whichever root is named.
  const fanOut = treeFanOut(tree.childrenOf, oneRoot ?? '')
  const delegating = tree.childrenOf.size
  const depths = [...tree.byId.keys()].map((id) => tree.depthOf(id) ?? 0)
  return {
    members: n,
    roots: tree.roots.length,
    'unplaced-members': tree.unplaced.length,
    depth: blocked ?? Math.max(0, ...depths),
    'fan-out.root': blocked ?? (oneRoot === null ? needsOneRoot : fanOut.rootChildren.length),
    'fan-out.max': blocked ?? fanOut.max,
    'fan-out.mean':
      blocked ??
      (delegating === 0 ? unavailable('no member has children') : tree.parentOf.size / delegating),
    'delegating-member-share': blocked ?? share(delegating, n, 'members'),
    teams: blocked ?? (oneRoot === null ? needsOneRoot : fanOut.leads.length),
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
      values: { ...all(none), 'fan-out.peak-live': 0, 'fan-out.mean-live': 0, 'fan-out.waves': 0 },
      series: [],
    }
  }
  // A member with no end would count as live to the end of the window, whatever it did.
  for (const [field, noun] of [
    ['startedAt', 'start'],
    ['endedAt', 'end'],
  ] as const) {
    const missing = others.filter((member) => member[field] === null).length
    if (missing > 0) {
      const reason = unavailable(
        `${missing} of ${others.length} members under a root carry no ${noun} instant`,
      )
      return { values: all(reason), series: reason }
    }
  }
  const starts = others.map((member) => member.startedAt!)
  const ends = others.map((member) => member.endedAt!)
  const steps = liveSteps(starts, ends)
  const { waves } = liveWaves(steps)
  const firstEnd = Math.min(...ends)
  const values: Record<string, Measured<number>> = {
    'fan-out.waves': waves,
    'fan-out.late-start-share': starts.filter((at) => at > firstEnd).length / others.length,
  }
  // Shares of a window that may have begun earlier would look exact and be wrong.
  const window =
    record.startUnknown === undefined ? record.window : unavailable(record.startUnknown)
  if (isUnavailable(window)) {
    values['fan-out.peak-live'] = integrateLive(steps, null, null).peak
    values['fan-out.mean-live'] = window
    values['fan-out.peak-at-share'] = window
  } else {
    // The window never ends inside a member's life.
    const from = Math.min(window.from, ...starts)
    const to = Math.max(window.to, ...ends)
    const { peak, peakAt, liveMs } = integrateLive(steps, from, to)
    const noSpan = unavailable('every instant in the record is the same')
    values['fan-out.peak-live'] = peak
    values['fan-out.mean-live'] = to === from ? noSpan : liveMs / (to - from)
    values['fan-out.peak-at-share'] =
      to === from || peakAt === null ? noSpan : (peakAt - from) / (to - from)
  }
  return { values, series: liveCountSeries(steps) }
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
  if (record.caveats.tokens !== null) total = unavailable(record.caveats.tokens)
  else if (own.size === n) total = sum([...own.values()])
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
      'tokens.reporting-share': share(own.size, n, 'members'),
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
        tree.unplaced.length > 0
          ? unavailable(`${tree.unplaced.length} of ${n} members are not placed under a parent`)
          : leafTokens.length === leaves.length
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

/**
 * How many of the edges join two teams. An edge with an end outside every
 * team joins none, whatever its other end is; the count is unavailable only
 * when an edge with an end the record does not place could be one.
 */
function crossTeam(
  tree: OrganizationTree,
  edges: readonly (readonly [Measured<string>, Measured<string>])[],
  noun: string,
): Measured<number> {
  let crossing = 0
  let undecided = 0
  for (const ends of edges) {
    const [a, b] = ends.map((end) => (isUnavailable(end) ? undefined : tree.teamOf(end)))
    if (a === null || b === null) continue
    if (a === undefined || b === undefined) undecided += 1
    else if (a !== b) crossing += 1
  }
  return undecided > 0
    ? unavailable(
        `${undecided} of ${edges.length} ${noun} have an end the record does not place in or out of a team`,
      )
    : crossing
}

function transferFeatures(
  tree: OrganizationTree,
  name: 'deliveries' | 'reads',
  rows: Measured<readonly OrganizationTransfer[]>,
): Record<string, Measured<number>> {
  if (isUnavailable(rows)) {
    return {
      [`${name}.total`]: rows,
      [`${name}.cross-team`]: rows,
      [`${name}.cross-team-share`]: rows,
    }
  }
  const crossing = crossTeam(
    tree,
    rows.map((row) => [row.owner, row.reader] as const),
    name,
  )
  return {
    [`${name}.total`]: rows.length,
    [`${name}.cross-team`]: crossing,
    [`${name}.cross-team-share`]: isUnavailable(crossing)
      ? crossing
      : share(crossing, rows.length, name),
  }
}

function messageFeatures(
  record: OrganizationRecord,
  tree: OrganizationTree,
): Record<string, Measured<number>> {
  const shares = ['down', 'up', 'lateral', 'cross-team'].map((name) => `messages.${name}-share`)
  if (isUnavailable(record.messages)) {
    const reason = record.messages
    return Object.fromEntries(
      ['messages.total', 'messages.per-member', ...shares].map((id) => [id, reason]),
    )
  }
  const rows = record.messages
  const unjoined = rows.filter((row) => isUnavailable(row.from)).length
  const counts = { down: 0, up: 0, lateral: 0 }
  for (const row of rows) {
    if (isUnavailable(row.from)) continue
    if (tree.isAncestor(row.from, row.to)) counts.down += 1
    else if (tree.isAncestor(row.to, row.from)) counts.up += 1
    const parent = tree.parentOf.get(row.to)
    if (parent !== undefined && row.from !== row.to && parent === tree.parentOf.get(row.from)) {
      counts.lateral += 1
    }
  }
  const crossing = crossTeam(
    tree,
    rows.map((row) => [row.from, row.to] as const),
    'messages',
  )
  const directed = (count: number): Measured<number> =>
    unjoined > 0
      ? unavailable(`${unjoined} of ${rows.length} senders are not joined to a member`)
      : share(count, rows.length, 'messages')
  return {
    'messages.total': rows.length,
    'messages.per-member': share(rows.length, record.members.length, 'members'),
    'messages.down-share': directed(counts.down),
    'messages.up-share': directed(counts.up),
    'messages.lateral-share': directed(counts.lateral),
    'messages.cross-team-share': isUnavailable(crossing)
      ? crossing
      : share(crossing, rows.length, 'messages'),
  }
}

/**
 * Whether a member of one selection shares a conversation with a member of
 * the other: true when a pair does, false when every conversation is recorded
 * and none is shared, unavailable when an unrecorded one could hide a pair.
 */
export function sharesContext(
  a: readonly OrganizationMember[],
  b: readonly OrganizationMember[],
): Measured<boolean> {
  let hidden = 0
  for (const left of a) {
    for (const right of b) {
      if (left.id === right.id) continue
      if (isUnavailable(left.contexts) || isUnavailable(right.contexts)) hidden += 1
      else if (left.contexts.some((id) => (right.contexts as readonly string[]).includes(id))) {
        return true
      }
    }
  }
  return hidden > 0
    ? unavailable(`${hidden} pairs include a member whose conversations are not recorded`)
    : false
}

function judgeFeatures(record: OrganizationRecord): Record<string, Measured<number>> {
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
    const shared = sharesContext([judge], judged)
    if (isUnavailable(shared)) {
      return { 'judge.count': judging.length, 'judge.shared-context-share': shared }
    }
    if (shared) sharing += 1
  }
  return { 'judge.count': judging.length, 'judge.shared-context-share': sharing / judging.length }
}

/** Features that hold however the record's activity splits into members. */
const SPLIT_FREE = new Set(['tokens.total', 'tokens.output-share'])

/** Every feature of one record. */
export function organizationFeatures(record: OrganizationRecord): OrganizationFeatures {
  const tree = organizationTree(record)
  const time = overTime(record, tree)
  const spend = tokens(record, tree)
  const values: Record<string, Measured<number>> = {
    ...structure(tree, record.members.length),
    ...time.values,
    ...spend.values,
    ...messageFeatures(record, tree),
    ...transferFeatures(tree, 'deliveries', record.deliveries),
    ...transferFeatures(tree, 'reads', record.reads),
    ...judgeFeatures(record),
  }
  const unsplit = record.caveats.members === null ? null : unavailable(record.caveats.members)
  if (unsplit !== null) {
    for (const id of Object.keys(values)) if (!SPLIT_FREE.has(id)) values[id] = unsplit
  }
  return {
    runRecordId: record.runRecordId,
    source: record.source,
    version: ORGANIZATION_FEATURE_SET_VERSION,
    values,
    tokensByRole: unsplit ?? spend.byRole,
    fanOutOverTime: unsplit ?? time.series,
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
