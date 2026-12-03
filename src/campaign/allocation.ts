/**
 * Allocation: where a search spends rollouts.
 *
 * An allocator says which cells a node needs given the evidence so far; the
 * kernel allocates the ones the ledger does not hold yet, so a resumed search
 * plans exactly what the interrupted one planned. It also decides which nodes
 * earn more measurement (`advanced`) and, at close, which were left waiting
 * (`pruned`). Those are rank decisions: they spend budget and claim nothing.
 * Expansion (which parent, which operator) belongs to the `SearchPolicy`; the
 * claim belongs to the claim step.
 *
 * A rank is a screen. It ranks raw means on a few units with no interval, so
 * it drops some nodes that are better than the ones it keeps, and the rate is
 * not controlled. Validity lives in the claim, which reads units the screen
 * never saw. `asha` can advance a random share of the nodes its rank leaves
 * (`SEARCH_RANDOM_PROMOTION_RULE`) to measure them one rung further; the ones
 * the rank never advances are a random sample of what the screen dropped,
 * which the `screenFalseDrop` lens reads.
 */

import { compareCodeUnits, hashCanonical } from '../ledger-core/canonical'
import { minimumPairsForPairedDeltaTest } from '../paired-delta-test'
import { mulberry32 } from '../statistics/random'
import { estimateNode, seedFromDigest } from './estimate-node'
import type {
  NodeEstimate,
  SearchCellStage,
  SearchOpenedEvent,
  SearchSplit,
  SearchTask,
} from './search-ledger-types'
import type { SearchStateView } from './search-state'

/** One cell an allocator wants for a node. */
export interface SearchCellPlan {
  taskId: string
  split: SearchSplit
  rep: number
  stage: SearchCellStage
}

/** What an allocator reads when it decides. */
export interface SearchAllocationView {
  readonly state: SearchStateView
  /** True when no cell allocated to the node can still run: each one ended
   * scored, failed, cancelled or out of attempts. */
  idle(nodeId: string): boolean
}

/** A rank decision an allocator asks the kernel to record. */
export interface SearchRungDecision {
  nodeId: string
  decision: { status: 'advanced'; rung: number } | { status: 'pruned' }
  /** The node against the root on the ranked split, as it stood at the decision. */
  basis: NodeEstimate | null
  rule: string
  reason: string
}

/**
 * What an allocator's rule allocates on a search's splits, before any evidence
 * exists: the figures a plan counts cells from, so the plan and the allocator
 * cannot state two schedules.
 */
export interface SearchAllocationSchedule {
  /** The split nodes are ranked on. */
  split: 'selection' | 'train'
  /** Repeats of each task. */
  reps: number
  /** A node advances when it ranks in the top 1/eta of the nodes that finished
   * its rung; null when the allocator has one rung and holds no node back. */
  eta: number | null
  /** What each rung adds to the rung below it, first to last: units of the
   * ranked split and the tasks they hold, one repeat. */
  rungs: Array<{ units: number; tasks: number }>
  /** Train feedback every non-root node also runs; the root runs it too. */
  feedback: { units: number; tasks: number }
  /** Share of a rung's finishers outside the top measured one rung further
   * (`asha`'s `randomPromotion`). Default 0. */
  randomPromotion?: number
}

/**
 * The rule an `advanced` decision records when `asha`'s random-promotion share
 * moved a node the rank had not advanced. Every other `advanced` decision is a
 * rank promotion under the allocator's own name.
 */
export const SEARCH_RANDOM_PROMOTION_RULE = 'random-promotion'

export interface SearchAllocator {
  /** Recorded as the search's `policy.allocation`. */
  readonly name: string
  /** Repeats of each task. The claim runs its test cells at the same repeats. */
  readonly reps: number
  /** The schedule this allocator's rule gives on `header`'s splits. A rung
   * whose units a chooser picks later is counted from the seeded order. */
  schedule?(header: SearchOpenedEvent): SearchAllocationSchedule
  /** Every cell the node needs through `rung`. The kernel allocates the ones
   * missing; a node that was never advanced is at rung 0. */
  plan(state: SearchStateView, nodeId: string, rung: number): SearchCellPlan[]
  /** Cells a newly admitted node's screen allocates, so the kernel can price an
   * expansion against the budget before the proposer runs. */
  screenSize(state: SearchStateView): number
  /** Nodes the evidence now moves to a further rung, deepest rung first. The
   * kernel records each one the budget admits and allocates its rung. */
  advance(view: SearchAllocationView): SearchRungDecision[]
  /** At close: nodes left waiting below the top rung, decided `pruned` with
   * their rank. `keep`, the node the search keeps, is never pruned. */
  prune(view: SearchAllocationView, keep: string): SearchRungDecision[]
}

/**
 * Every node gets every train and selection task at every repeat: the root as
 * `root` cells, every other node as `train` cells (the proposer's feedback) and
 * `screen` cells (the policy's private evidence). This is the fixed plan the
 * generation loop ran and GEPA runs. It has one rung, so it never advances or
 * prunes a node.
 */
export function uniform(options: { reps?: number } = {}): SearchAllocator {
  const reps = positiveInteger('uniform', 'reps', options.reps ?? 1)
  const cells = (state: SearchStateView, root: boolean): SearchCellPlan[] => {
    const header = state.header
    if (!header) return []
    const plan: SearchCellPlan[] = []
    for (const split of ['train', 'selection'] as const) {
      for (const task of header.splits[split].tasks) {
        for (let rep = 0; rep < reps; rep++) {
          plan.push({
            taskId: task.taskId,
            split,
            rep,
            stage: root ? 'root' : split === 'train' ? 'train' : 'screen',
          })
        }
      }
    }
    return plan
  }
  return {
    name: reps === 1 ? 'uniform' : `uniform(reps=${reps})`,
    reps,
    schedule(header) {
      const size = (split: 'train' | 'selection') => ({
        units: unitsOf(header.splits[split].tasks).size,
        tasks: header.splits[split].tasks.length,
      })
      // Non-root cells on a selection split are the screen and train cells the
      // feedback; with no selection split the train cells are what is ranked.
      const ranked = header.splits.selection.tasks.length > 0 ? 'selection' : 'train'
      return {
        split: ranked,
        reps,
        eta: null,
        rungs: [size(ranked)],
        feedback: ranked === 'selection' ? size('train') : { units: 0, tasks: 0 },
      }
    },
    plan: (state, nodeId) => cells(state, nodeId === state.rootNodeId),
    screenSize: (state) => cells(state, false).length,
    advance: () => [],
    prune: () => [],
  }
}

export interface AshaOptions {
  /** Units of the first rung. Default 6, `minimumPairsForPairedDeltaTest(0.95)`:
   * the fewest shared units a paired contrast needs, so every screened edge
   * gets one. */
  units?: number
  /** Reduction factor: a node advances when it ranks in the top 1/eta of the
   * nodes that finished its rung. Default 3. */
  eta?: number
  /** Train units every non-root node also runs, as the proposer's feedback.
   * They never enter a rank. Default 2. */
  trainUnits?: number
  /** Repeats per task. Default 1. */
  reps?: number
  /** How a rung beyond the first chooses the units it adds. Default: the
   * next units of the seeded permutation. */
  extend?: SearchUnitExtension
  /**
   * Share of a rung's finishers drawn for measurement one rung further, from 0
   * to 1. Default 0: none. A node's draw is fixed by the search seed, the node
   * and the rung, before its rank is read, so the drawn nodes are a random
   * sample of the finishers and a replayed search draws the same ones. A drawn
   * node the rank advances is a rank promotion. A drawn node outside the top
   * advances under `SEARCH_RANDOM_PROMOTION_RULE` and is measured on the next
   * rung without being ranked there; the drawn nodes the rank never advances
   * are a random sample of the nodes the screen dropped, measured on units the
   * screen never read (`screenFalseDrop`). Measurement only: the rank advances
   * the same nodes at every rung as without the share, apart from the order
   * in which their cells finish.
   */
  randomPromotion?: number
}

/**
 * How `asha` chooses the units a rung adds beyond the rung below it, for
 * example the units that best separate the current leaders
 * (`nextUnitExtension` in `search/lenses`). A rung's units are chosen once,
 * when the first `advanced` decision opens the rung, and read back from that
 * point of the ledger afterwards, so every node at the rung runs the same
 * units and a replayed or resumed search derives the same plan.
 */
export interface SearchUnitExtension {
  /** Recorded inside the allocator's name, so the ledger names it. */
  readonly name: string
  /**
   * Up to `count` units of `remaining`, best first. The chooser must read
   * only evidence the ledger held at `asOfSequence` (the decision that opened
   * the rung). Units it does not name are filled from the seeded order.
   */
  choose(input: {
    state: SearchStateView
    asOfSequence: number
    split: 'selection' | 'train'
    rung: number
    /** Units of the rungs below, in rung order. */
    measured: readonly string[]
    remaining: readonly string[]
    count: number
  }): readonly string[]
}

/**
 * Asynchronous successive halving (Li et al., 2020) over one seeded
 * permutation of the ranked split's units, fixed by the search's seed. It is a
 * screen: it decides which nodes get more measurement and is no evidence that
 * a node it kept is better than one it dropped.
 *
 * Rung k is the first `units × 2^k` units of the permutation; the top rung is
 * every unit. The root runs every unit before anything else, so every rung
 * pairs against it. A new node screens on rung 0 plus `trainUnits` train
 * units. Every node at a rung runs the same units as its parent, the root and
 * its siblings, so every contrast pairs.
 *
 * A node that finished rung k advances once it ranks in the top
 * floor(n / eta) of the n nodes that finished rung k, the root included, by
 * mean over the rung's units; a node with an unscored unit ranks last and
 * never advances. There is no barrier: a node outside the top waits, because
 * the set grows as more nodes finish. At close a waiting node is pruned with
 * its rank. The ranked split is selection, or train when a search declares no
 * selection split, as the policy's.
 *
 * With `randomPromotion`, a node drawn on rung k that finished outside the
 * top advances to rung k + 1 under `SEARCH_RANDOM_PROMOTION_RULE`, to be
 * measured there. It keeps its place in rung k's ranks, and rung k + 1 ranks
 * only the nodes that reached it by rank, so neither its quota nor its ranks
 * change. When a later finisher moves it into rung k's top, the rank advances
 * it too, recorded as a second `advanced` decision to rung k + 1 under the
 * allocator's name, and it joins rung k + 1's ranks. A drawn node the rank
 * never advanced is pruned at close. Only nodes that reached a rung by rank
 * are drawn on it.
 */
export function asha(options: AshaOptions = {}): SearchAllocator {
  const firstRung = minimumPairsForPairedDeltaTest()
  const units = positiveInteger('asha', 'units', options.units ?? firstRung)
  const eta = positiveInteger('asha', 'eta', options.eta ?? 3)
  if (eta < 2) throw new TypeError(`asha: eta must be at least 2, got ${eta}`)
  const trainUnits = nonNegativeInteger('asha', 'trainUnits', options.trainUnits ?? 2)
  const reps = positiveInteger('asha', 'reps', options.reps ?? 1)
  const extend = options.extend ?? null
  const randomPromotion = share('asha', 'randomPromotion', options.randomPromotion ?? 0)
  const name = ashaName({ units, eta, trainUnits, reps, extend, randomPromotion }, firstRung)
  const drawn = (state: SearchStateView, nodeId: string, rung: number): boolean =>
    randomPromotion > 0 && promotionDraw(state.header!, nodeId, rung) < randomPromotion
  const layouts = new WeakMap<SearchOpenedEvent, AshaLayout>()
  const extensions = new WeakMap<
    SearchOpenedEvent,
    Map<number, { sequence: number; units: string[] }>
  >()
  const seededLayout = (state: SearchStateView): AshaLayout | null => {
    const header = state.header
    if (!header) return null
    let layout = layouts.get(header)
    if (!layout) {
      layout = ashaLayout(header, { units, trainUnits })
      layouts.set(header, layout)
    }
    return layout
  }
  /**
   * With `extend`, each opened rung's added units come from the chooser at
   * the sequence of the first decision that opened it; units of rungs not yet
   * opened follow in the seeded order, which only the root, measured on every
   * unit, ever reads.
   */
  const layoutOf = (state: SearchStateView): AshaLayout | null => {
    const seeded = seededLayout(state)
    if (!seeded || extend === null || seeded.top === 0) return seeded
    const opened = new Map<number, number>()
    for (const node of state.nodes()) {
      for (const record of node.decisions) {
        if (record.decision.status !== 'advanced') continue
        const known = opened.get(record.decision.rung)
        if (known === undefined || record.sequence < known) {
          opened.set(record.decision.rung, record.sequence)
        }
      }
    }
    if (opened.size === 0) return seeded
    const header = state.header!
    let cache = extensions.get(header)
    if (!cache) {
      cache = new Map()
      extensions.set(header, cache)
    }
    const order = seeded.order.slice(0, seeded.sizes[0])
    const chosen = new Set(order)
    for (let rung = 1; rung <= seeded.top; rung++) {
      const sequence = opened.get(rung)
      if (sequence === undefined) break
      let entry = cache.get(rung)
      if (!entry || entry.sequence !== sequence) {
        const remaining = seeded.order.filter((unitId) => !chosen.has(unitId))
        const count = seeded.sizes[rung]! - seeded.sizes[rung - 1]!
        const allowed = new Set(remaining)
        const picked: string[] = []
        for (const unitId of extend.choose({
          state,
          asOfSequence: sequence,
          split: seeded.split,
          rung,
          measured: [...order],
          remaining,
          count,
        })) {
          if (picked.length === count) break
          if (allowed.delete(unitId)) picked.push(unitId)
        }
        for (const unitId of remaining) {
          if (picked.length === count) break
          if (allowed.delete(unitId)) picked.push(unitId)
        }
        entry = { sequence, units: picked }
        cache.set(rung, entry)
      }
      for (const unitId of entry.units) {
        order.push(unitId)
        chosen.add(unitId)
      }
    }
    for (const unitId of seeded.order) if (!chosen.has(unitId)) order.push(unitId)
    return {
      ...seeded,
      order,
      position: new Map(order.map((unitId, index) => [unitId, index])),
      cellsThrough: seeded.sizes.map((size) =>
        order.slice(0, size).reduce((sum, unitId) => sum + seeded.tasks.get(unitId)!.length, 0),
      ),
    }
  }

  const cellsThrough = (layout: AshaLayout, rung: number, root: boolean): SearchCellPlan[] => {
    const plan: SearchCellPlan[] = []
    const through = root ? layout.top : Math.min(rung, layout.top)
    layout.order.slice(0, layout.sizes[through]).forEach((unitId, position) => {
      const stage: SearchCellStage = root
        ? 'root'
        : layout.split === 'train'
          ? 'train'
          : position < layout.sizes[0]!
            ? 'screen'
            : 'rung'
      for (const task of layout.tasks.get(unitId)!) {
        for (let rep = 0; rep < reps; rep++) {
          plan.push({ taskId: task.taskId, split: layout.split, rep, stage })
        }
      }
    })
    for (const task of layout.feedback) {
      for (let rep = 0; rep < reps; rep++) {
        plan.push({ taskId: task.taskId, split: 'train', rep, stage: root ? 'root' : 'train' })
      }
    }
    return plan
  }

  /**
   * Per node: the deepest rung it finished and its unit means on the ranked
   * split. A later decision (finalist, selected, pruned) does not unfinish a
   * rung, so every node but an invalid one keeps its place in the ranks; only
   * an undecided or advanced node is `open` to a new decision.
   */
  const standings = (view: SearchAllocationView, layout: AshaLayout): Standing[] => {
    const { state } = view
    const rootId = state.rootNodeId
    const standing: Standing[] = []
    for (const node of state.nodes()) {
      if (node.status === 'invalid') continue
      const root = node.nodeId === rootId
      let advancedTo = 0
      let rankedTo = 0
      for (const { decision, rule } of node.decisions) {
        if (decision.status !== 'advanced') continue
        advancedTo = Math.max(advancedTo, decision.rung)
        if (rule !== SEARCH_RANDOM_PROMOTION_RULE) rankedTo = Math.max(rankedTo, decision.rung)
      }
      const rung = root ? layout.top : Math.min(advancedTo, layout.top)
      // A rung is finished when every one of its cells exists, none can still
      // run, and none was cancelled: a cell the deadline or the cap stopped
      // is not a result, so the node is not ranked on that rung. Cells are
      // counted by coordinates, which the ids digest.
      const allocated = new Set<string>()
      let cancelled = false
      for (const cell of state.cells({ nodeId: node.nodeId })) {
        if (cell.split !== layout.split) continue
        const position = layout.position.get(cell.unitId)
        if (position !== undefined && position < layout.sizes[rung]!) {
          allocated.add(`${cell.taskId}\u0000${cell.rep}`)
          if (cell.cancelled !== null) cancelled = true
        }
      }
      const covered = !cancelled && allocated.size === layout.cellsThrough[rung]! * reps
      const finished = view.idle(node.nodeId) && covered ? rung : root ? -1 : rung - 1
      if (finished < 0) continue
      const means = new Map<string, number>()
      for (const unit of state.unitScores(node.nodeId, layout.split)) {
        means.set(unit.unitId, unit.mean)
      }
      const open = node.status === null || node.status === 'advanced'
      standing.push({
        nodeId: node.nodeId,
        ordinal: node.ordinal,
        root,
        open,
        rung,
        rankRung: root ? layout.top : Math.min(rankedTo, layout.top),
        finished,
        means,
      })
    }
    return standing
  }

  /** The nodes that reached rung k by rank and finished it, best first; an
   * unscored unit ranks last. A node the random-promotion share moved to rung
   * k is not ranked there until the rank advances it too. */
  const ranking = (
    state: SearchStateView,
    layout: AshaLayout,
    standing: readonly Standing[],
    k: number,
  ): Ranked[] => {
    const rungUnits = [...layout.order.slice(0, layout.sizes[k])].sort(compareCodeUnits)
    const sign = state.header!.objective.direction === 'maximize' ? 1 : -1
    const ranked: Ranked[] = []
    for (const entry of standing) {
      if (entry.finished < k || entry.rankRung < k) continue
      let sum = 0
      let complete = true
      for (const unitId of rungUnits) {
        const mean = entry.means.get(unitId)
        if (mean === undefined) {
          complete = false
          break
        }
        sum += mean
      }
      ranked.push({ ...entry, mean: complete ? sum / rungUnits.length : null, sign })
    }
    return ranked.sort(compareRanked)
  }

  const reason = (ranked: readonly Ranked[], index: number, k: number, layout: AshaLayout) => {
    const entry = ranked[index]!
    const top = Math.floor(ranked.length / eta)
    const mean = entry.mean === null ? 'an unscored unit' : `mean ${round(entry.mean)}`
    return `rank ${index + 1} of ${ranked.length} on rung ${k} (${layout.sizes[k]} units, ${mean}); the top ${top} advance (eta ${eta})`
  }

  return {
    name,
    reps,
    schedule(header) {
      const layout = ashaLayout(header, { units, trainUnits })
      return {
        split: layout.split,
        reps,
        eta,
        rungs: layout.sizes.map((size, rung) => ({
          units: size - (rung === 0 ? 0 : layout.sizes[rung - 1]!),
          tasks: layout.cellsThrough[rung]! - (rung === 0 ? 0 : layout.cellsThrough[rung - 1]!),
        })),
        feedback: {
          units: new Set(layout.feedback.map((task) => task.unitId)).size,
          tasks: layout.feedback.length,
        },
        randomPromotion,
      }
    },
    plan(state, nodeId, rung) {
      const layout = layoutOf(state)
      return layout ? cellsThrough(layout, rung, nodeId === state.rootNodeId) : []
    },
    screenSize(state) {
      const layout = layoutOf(state)
      return layout ? cellsThrough(layout, 0, false).length : 0
    },
    advance(view) {
      const { state } = view
      const layout = layoutOf(state)
      const rootId = state.rootNodeId
      if (!layout || layout.top === 0 || rootId === null) return []
      const standing = standings(view, layout)
      const decisions: SearchRungDecision[] = []
      for (let k = layout.top - 1; k >= 0; k--) {
        const ranked = ranking(state, layout, standing, k)
        const top = Math.floor(ranked.length / eta)
        ranked.forEach((entry, index) => {
          if (!entry.open || entry.root || entry.mean === null) return
          const ranks = reason(ranked, index, k, layout)
          const basis = () =>
            estimateNode(state, entry.nodeId, { against: rootId, split: layout.split })
          if (entry.rung === k + 1 && entry.rankRung === k) {
            // Drawn earlier from outside the top; the rank now advances it too.
            if (index < top) {
              decisions.push({
                nodeId: entry.nodeId,
                decision: { status: 'advanced', rung: k + 1 },
                basis: basis(),
                rule: name,
                reason: `${ranks}; the random-promotion share had already moved it to rung ${k + 1}`,
              })
            }
            return
          }
          if (entry.finished !== k || entry.rung !== k) return
          if (index < top) {
            decisions.push({
              nodeId: entry.nodeId,
              decision: { status: 'advanced', rung: k + 1 },
              basis: basis(),
              rule: name,
              reason: ranks,
            })
          } else if (drawn(state, entry.nodeId, k)) {
            decisions.push({
              nodeId: entry.nodeId,
              decision: { status: 'advanced', rung: k + 1 },
              basis: basis(),
              rule: SEARCH_RANDOM_PROMOTION_RULE,
              reason: `${ranks}; outside the top, drawn by the random-promotion share ${randomPromotion} to be measured on rung ${k + 1} without a rank there`,
            })
          }
        })
      }
      return decisions
    },
    prune(view, keep) {
      const { state } = view
      const layout = layoutOf(state)
      const rootId = state.rootNodeId
      if (!layout || layout.top === 0 || rootId === null) return []
      const standing = standings(view, layout)
      const decisions: SearchRungDecision[] = []
      for (let k = layout.top - 1; k >= 0; k--) {
        const ranked = ranking(state, layout, standing, k)
        const top = Math.floor(ranked.length / eta)
        ranked.forEach((entry, index) => {
          if (!entry.open || entry.root || entry.nodeId === keep) return
          if (entry.rung === k + 1 && entry.rankRung === k) {
            decisions.push({
              nodeId: entry.nodeId,
              decision: { status: 'pruned' },
              basis: estimateNode(state, entry.nodeId, { against: rootId, split: layout.split }),
              rule: name,
              reason: `${reason(ranked, index, k, layout)}; the random-promotion share measured it on rung ${k + 1}, and the rank never advanced it from rung ${k}`,
            })
            return
          }
          if (entry.finished !== k || entry.rung !== k || entry.means.size === 0) return
          const earned = index < top || drawn(state, entry.nodeId, k)
          const why =
            earned && entry.mean !== null
              ? `it earned rung ${k + 1}, but the cap, the cell limit or the deadline did not admit its cells`
              : 'it waited outside the top when the search closed'
          decisions.push({
            nodeId: entry.nodeId,
            decision: { status: 'pruned' },
            basis: estimateNode(state, entry.nodeId, { against: rootId, split: layout.split }),
            rule: name,
            reason: `${reason(ranked, index, k, layout)}; ${why}`,
          })
        })
      }
      return decisions
    },
  }
}

/** `asha` for the defaults; otherwise every setting, so the ledger names them. */
function ashaName(
  settings: {
    units: number
    eta: number
    trainUnits: number
    reps: number
    extend: SearchUnitExtension | null
    randomPromotion: number
  },
  firstRung: number,
): string {
  const { units, eta, trainUnits, reps, extend, randomPromotion } = settings
  if (
    units === firstRung &&
    eta === 3 &&
    trainUnits === 2 &&
    reps === 1 &&
    extend === null &&
    randomPromotion === 0
  ) {
    return 'asha'
  }
  const optional = `${extend ? `,extend=${extend.name}` : ''}${randomPromotion > 0 ? `,random=${randomPromotion}` : ''}`
  return `asha(units=${units},eta=${eta},train=${trainUnits},reps=${reps}${optional})`
}

const PROMOTION_DRAWS = new WeakMap<SearchOpenedEvent, Map<string, number>>()

/**
 * Whether the random-promotion share of the search's `asha` allocator draws
 * `nodeId` on `rung`, whether or not the budget then admitted its promotion.
 * The share is read from the allocator name the header records; false for a
 * search that ran without one.
 */
export function searchRandomPromotionDrawn(
  state: SearchStateView,
  nodeId: string,
  rung: number,
): boolean {
  const header = state.header
  if (!header) return false
  const match = /^asha\(.*,random=([^,)]+)\)$/.exec(header.policy.allocation)
  const randomShare = match ? Number(match[1]) : 0
  return randomShare > 0 && promotionDraw(header, nodeId, rung) < randomShare
}

/**
 * A node's draw for one rung, uniform on [0, 1). It is a function of the
 * search seed, the node and the rung alone, so a decision that reads it stays
 * a function of the ledger.
 */
function promotionDraw(header: SearchOpenedEvent, nodeId: string, rung: number): number {
  let draws = PROMOTION_DRAWS.get(header)
  if (!draws) {
    draws = new Map()
    PROMOTION_DRAWS.set(header, draws)
  }
  const key = `${rung}\u0000${nodeId}`
  let draw = draws.get(key)
  if (draw === undefined) {
    const digest = hashCanonical({
      draw: 'random-promotion',
      seed: header.policy.seed,
      nodeId,
      rung,
    })
    draw = mulberry32(seedFromDigest(digest))()
    draws.set(key, draw)
  }
  return draw
}

interface AshaLayout {
  /** The ranked split. */
  split: 'selection' | 'train'
  /** The ranked split's units in the seeded permutation. */
  order: string[]
  position: Map<string, number>
  /** Tasks of each ranked unit. */
  tasks: Map<string, SearchTask[]>
  /** Units in each rung: min(units × 2^k, all), up to the top rung, which is all. */
  sizes: number[]
  /** Tasks in each rung, one repeat. */
  cellsThrough: number[]
  top: number
  /** Train tasks every non-root node runs as the proposer's feedback; empty
   * when train is the ranked split. */
  feedback: SearchTask[]
}

interface Standing {
  nodeId: string
  ordinal: number
  root: boolean
  /** Undecided or advanced: a rank decision may still name it. */
  open: boolean
  /** The rung the node is measured through (the top for the root). */
  rung: number
  /** The deepest rung it reached by rank (the top for the root): below `rung`
   * only for a node the random-promotion share moved. */
  rankRung: number
  /** The deepest rung it finished. */
  finished: number
  means: Map<string, number>
}

interface Ranked extends Standing {
  /** Mean over the rung's units, or null when one is unscored. */
  mean: number | null
  sign: number
}

function compareRanked(left: Ranked, right: Ranked): number {
  if (left.mean === null || right.mean === null) {
    if (left.mean !== right.mean) return left.mean === null ? 1 : -1
  } else if (left.mean !== right.mean) {
    return left.sign * (right.mean - left.mean)
  }
  return left.ordinal - right.ordinal
}

function ashaLayout(
  header: SearchOpenedEvent,
  options: { units: number; trainUnits: number },
): AshaLayout {
  const split = header.splits.selection.tasks.length > 0 ? 'selection' : 'train'
  const tasks = unitsOf(header.splits[split].tasks)
  const order = permute([...tasks.keys()], header.policy.seed, split)
  const sizes: number[] = []
  for (let size = options.units; ; size *= 2) {
    sizes.push(Math.min(size, order.length))
    if (size >= order.length) break
  }
  const cellsThrough = sizes.map((size) =>
    order.slice(0, size).reduce((sum, unitId) => sum + tasks.get(unitId)!.length, 0),
  )
  let feedback: SearchTask[] = []
  if (split === 'selection') {
    const train = unitsOf(header.splits.train.tasks)
    feedback = permute([...train.keys()], header.policy.seed, 'train')
      .slice(0, options.trainUnits)
      .flatMap((unitId) => train.get(unitId)!)
  }
  return {
    split,
    order,
    position: new Map(order.map((unitId, index) => [unitId, index])),
    tasks,
    sizes,
    cellsThrough,
    top: sizes.length - 1,
    feedback,
  }
}

/** Tasks grouped by unit, units and tasks in code-unit order. */
function unitsOf(tasks: readonly SearchTask[]): Map<string, SearchTask[]> {
  const byUnit = new Map<string, SearchTask[]>()
  for (const task of [...tasks].sort((left, right) =>
    compareCodeUnits(left.taskId, right.taskId),
  )) {
    const unit = byUnit.get(task.unitId)
    if (unit) unit.push(task)
    else byUnit.set(task.unitId, [task])
  }
  return new Map([...byUnit.entries()].sort(([left], [right]) => compareCodeUnits(left, right)))
}

/** Fisher-Yates over units in code-unit order, from the search seed and the split. */
function permute(unitIds: string[], seed: number, split: SearchSplit): string[] {
  const rng = mulberry32((seed ^ (split === 'train' ? 0x7a3c5e11 : 0x2b9d4f63)) | 0)
  const order = [...unitIds]
  for (let index = order.length - 1; index > 0; index--) {
    const other = Math.floor(rng() * (index + 1))
    ;[order[index], order[other]] = [order[other]!, order[index]!]
  }
  return order
}

function positiveInteger(owner: string, name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${owner}: ${name} must be a positive integer, got ${String(value)}`)
  }
  return value
}

function nonNegativeInteger(owner: string, name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${owner}: ${name} must be a non-negative integer, got ${String(value)}`)
  }
  return value
}

function share(owner: string, name: string, value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new TypeError(`${owner}: ${name} must be a number from 0 to 1, got ${String(value)}`)
  }
  return value
}

function round(value: number): number {
  return Math.round(value * 1e4) / 1e4
}
