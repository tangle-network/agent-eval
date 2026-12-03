/**
 * The plan of a search: what it will cost and what it can resolve, stated
 * before its first cell, and compared with the ledger when it closes.
 *
 * `planSearch` is arithmetic over stated inputs: the number of designs, the
 * tiers and their per-cell caps, each lane's measured rate, the reduction
 * factor, the units each rung adds, the test units, the repetitions, the
 * claim's minimum effect, a noise record, the infrastructure dollars per cell
 * against a balance, and the unused task units. It returns the cells of every
 * rung, the days, seat percent, list dollars and infrastructure dollars they
 * take, how many designs the stated limits admit with cells of their own, the
 * effect the claim resolves at the claim's target power, and the probability
 * that the truly best design survives the screen. A figure a lane has not
 * measured is `null` with a count of the cells it leaves out: unknown, never
 * zero.
 *
 * The power is the claim's own (`searchClaimPower`, which simulates the paired
 * decision through `pairedPromotionPower`), so a plan and the claim it plans
 * for cannot disagree about what a test split resolves. The screen probability
 * is a seeded simulation of the allocator's rank rule under the least
 * favourable arrangement: the best design leads every other design and the
 * root by exactly the minimum effect.
 *
 * `SearchRecorder.open` stores the plan as the `search-plan` artifact of the
 * `search-opened` header and refuses a plan whose verdict is `refused` before
 * anything is appended. `SearchRecorder.close` stores `searchPlanReport`, the
 * plan against the realized ledger, as the `search-plan-report` artifact of
 * `search-closed`.
 */

import { AgentEvalError, ValidationError } from '../errors'
import { buildFunnel, type ExperimentFunnel } from '../experiment/funnel'
import { sealMeasureValidityPlan } from '../experiment/measure-validity-plan'
import { hashCanonical } from '../ledger-core/canonical'
import type { MeasuredChange } from '../meta-eval/measure-records'
import { type MeasureOutcomeValidity, measureValidityStudy } from '../meta-eval/measure-validity'
import { InMemoryOutcomeStore } from '../meta-eval/outcome-store'
import { minimumPairsForPairedDeltaTest } from '../paired-delta-test'
import { decidePairedPromotion } from '../paired-promotion-decision'
import { drawValue } from '../paired-promotion-power'
import { makeRng } from '../statistics/internal'
import { wilson } from '../statistics/paired-binary'
import { mcnemarRequiredN, requiredPairedSampleSize } from '../statistics/power-and-mde'
import { searchPosterior } from './estimate-node'
import {
  searchClaimBinaryAlternative,
  searchClaimConfidence,
  searchClaimPower,
} from './search-claim'
import type {
  SearchArtifactRef,
  SearchClaim,
  SearchClaimEstimator,
  SearchClaimPower,
  SearchCloseReason,
  SearchLedgerHash,
  SearchSourceRef,
} from './search-ledger-types'
import { SEARCH_CLAIM_MAX_FINALISTS, type SearchStateView } from './search-state'

/** Role of the plan artifact on a `search-opened` header. */
export const SEARCH_PLAN_ROLE = 'search-plan'
/** Role of the planned-against-realized artifact on `search-closed`. */
export const SEARCH_PLAN_REPORT_ROLE = 'search-plan-report'

const MS_PER_DAY = 86_400_000
const BISECTION_STEPS = 7
const LIMIT_TOLERANCE = 1e-9

/**
 * Every rule a plan's numbers depend on. Its digest is the plan's revision;
 * change a value here whenever the arithmetic changes, so the revision moves
 * with it.
 */
const PLAN_DEFINITION = {
  name: 'tangle.search-plan.2026-12',
  designs:
    'd_0 designs enter rung 0 and d_{k+1} = min(d_k, floor((d_k + 1) / eta)) enter rung k + 1: the allocator ranks the root with the designs that finished a rung and the root takes no cells of its own there, counted once every design of the rung has finished',
  cells: {
    root: 'the root on every rung unit of a tier, plus the train units on the first tier',
    rung: 'd_k designs on the units rung k adds',
    randomPromotion:
      'min(r_k, d_k - d_{k+1}) designs outside the top on the units rung k + 1 adds; never pooled into the survivors',
    feedback: 'every design on the train units',
    claim: 'the root and the finalists on every test unit',
    repetitions: 'every count is multiplied by the repetitions',
  },
  price:
    'cells times the lane measured rate; a tier cap prices a figure the lane has not measured; with neither the figure is unknown and its cells are counted, never priced at zero',
  days: 'cells over cells per day, summed per lane; lanes run side by side, so the plan takes the slowest lane',
  ownCells:
    'the largest number of designs, at most the proposed number, whose plan stays within every stated limit and the infrastructure balance',
  variance:
    'a noise record measured at fewer repetitions than planned is not reduced, and one measured at more is scaled up by the ratio; without a record a binary outcome assumes independent arms at the root pass rate',
  claim: {
    power: 'searchClaimPower at the claim minimumEffect, for each finalist count down to 1',
    resolvableEffect: `the smallest effect of a ${BISECTION_STEPS}-step bisection whose simulated power reaches the claim target, from 0 to the scale (binary) or to max(8 sd / sqrt(units), 6 sd) (continuous)`,
    unitsForMinimumEffect:
      'mcnemarRequiredN (binary) or requiredPairedSampleSize (continuous) at the finalist count alpha: a normal-approximation lower bound',
  },
  screen: {
    arrangement:
      'the best design leads every other design and the root by the minimum effect; the others equal the root',
    continuous:
      'each arm adds a normal draw per rung with variance units times half the paired variance',
    binary:
      'a share of units is open, where each arm passes independently at the root pass rate and the best at a rate lifted to give the effect; every arm agrees on the rest',
    rank: 'cumulative score with ties to the earlier design and the root first; the top floor((alive + 1) / eta) advance; a finalist beats the root and ranks within the finalists on the top rung',
    seed: 'makeRng(seed)',
  },
} as const

/** The planning procedure every `SearchPlan` and its report name. */
export const SEARCH_PLAN_RULE: SearchSourceRef = {
  uri: 'npm:@tangle-network/agent-eval#planSearch',
  revision: hashCanonical(PLAN_DEFINITION),
}

// ── Inputs ───────────────────────────────────────────────────────────

/** A lane's measured rate per cell. A null field is unmeasured, never zero. */
export interface SearchPlanRate {
  lane: string
  cellsPerDay: number | null
  /** Input, output and cached tokens together. */
  tokensPerCell: number | null
  listUsdPerCell: number | null
  /** Percent of one seat window a cell takes. */
  seatPercentPerCell: number | null
  source:
    | { kind: 'supplied' }
    | { kind: 'ledger'; searchId: string; headHash: SearchLedgerHash | null; cells: number }
}

/** A cell size: the lane that runs it and the per-cell caps it enforces. */
export interface SearchPlanTier {
  id: string
  /** Caps the tier enforces on one cell. A cap prices a figure the lane has not measured. */
  cellCap?: { tokens?: number; listUsd?: number }
  rate: SearchPlanRate
  /** Overrides `infrastructure.usdPerCell` for cells of this tier. */
  infrastructureUsdPerCell?: number
  validity?: SearchTierValidityRecord
}

/** One rung of the screen. */
export interface SearchPlanRung {
  tier: string
  /** Units a design runs at this rung that it has not run on an earlier one. */
  units: number
}

/** `binary` is pass or fail per unit, scored 0 or `scale` (default 1). */
export type SearchPlanOutcome =
  | { kind: 'binary'; scale?: number; rootPassRate: number }
  | { kind: 'continuous' }

/** The variance of one design's per-unit improvement over the root. */
export interface SearchPlanNoise {
  /** `noise-floor`: one design run against itself. `pilot`: an earlier
   * search's pooled selection variance. `assumed`: stated without a record. */
  source: 'noise-floor' | 'pilot' | 'assumed'
  pairedVariance: number
  /** Units the variance was measured on, when known. */
  units?: number | null
  /** Repetitions per unit it was measured at. Default: the planned repetitions. */
  repetitions?: number
  ledger?: { searchId: string; headHash: SearchLedgerHash | null }
}

/** Stated limits. An absent limit is unlimited. */
export interface SearchPlanLimits {
  days?: number
  listUsd?: number
  seatPercent?: number
}

export interface SearchPlanSettings {
  /** Refuse a plan whose infrastructure dollars exceed the stated balance. Default true. */
  refuseOverBalance: boolean
  /** A claim that cannot reach its target power at any finalist count is
   * planned as an estimate with an interval (`estimate`, the default) or
   * refused (`refuse`). */
  onUnresolvable: 'estimate' | 'refuse'
  /** Refuse a plan that selects on a tier without a valid validity record. Default false. */
  refuseUnvalidatedSelection: boolean
  /** Refuse a plan that exceeds a stated limit. Default false. */
  refuseUnaffordable: boolean
  /** Refuse a plan that needs more task units than are unused. Default false. */
  refusePoolShortfall: boolean
  /** Refuse a plan whose per-cell check runs on a shared host. Default true. */
  refuseSharedCheckHost: boolean
  /** Simulated screens behind the survival probability. Default 2000. */
  screenSimulations: number
}

export const SEARCH_PLAN_DEFAULTS: SearchPlanSettings = {
  refuseOverBalance: true,
  onUnresolvable: 'estimate',
  refuseUnvalidatedSelection: false,
  refuseUnaffordable: false,
  refusePoolShortfall: false,
  refuseSharedCheckHost: true,
  screenSimulations: 2000,
}

export interface SearchPlanInput {
  /** Designs the search proposes, the root not counted. */
  designs: number
  tiers: readonly SearchPlanTier[]
  /** The screen's rungs, first to last. One rung is a screen with no halving;
   * none sends every design straight to test, so at most 3 designs. */
  rungs: readonly SearchPlanRung[]
  /** Reduction factor between rungs. Default 3. */
  eta?: number
  /** Train units every design runs as the proposer's feedback. Default 0. */
  trainUnits?: number
  /** Designs outside the top promoted at random from rung k to rung k + 1,
   * so the next tier's agreement with this one can be measured. Default none. */
  randomPromotions?: readonly number[]
  claim: {
    tier: string
    /** Independent test units; 0 when the search has no test split. */
    testUnits: number
    /** Default 3, the most a claim tests. */
    finalists?: number
    /** The improvement the claim must resolve, in the metric's units. */
    minimumEffect?: number
  }
  /** Repeats of every cell. Default 1. */
  repetitions?: number
  outcome: SearchPlanOutcome
  noise?: SearchPlanNoise
  /** Dollars a cell costs outside the model, such as its sandbox, and the
   * balance they draw on, read when the search opens. */
  infrastructure?: { usdPerCell?: number; balanceUsd?: number }
  /** The check that grades a cell: its host minutes and whether that host is shared. */
  check?: { hostMinutesPerCell: number; sharedHost: boolean }
  /** Task units no earlier search has used. */
  unusedTaskUnits?: number
  limits?: SearchPlanLimits
  settings?: Partial<SearchPlanSettings>
  seed: number
}

// ── Outputs ──────────────────────────────────────────────────────────

/** The input with every default resolved, as stored in the plan. */
export interface SearchPlanResolvedInput {
  designs: number
  tiers: Array<{
    id: string
    cellCap: { tokens: number | null; listUsd: number | null }
    rate: SearchPlanRate
    infrastructureUsdPerCell: number | null
    validity: SearchTierValidityRecord | null
  }>
  rungs: SearchPlanRung[]
  eta: number
  trainUnits: number
  randomPromotions: number[]
  claim: { tier: string; testUnits: number; finalists: number; minimumEffect: number | null }
  repetitions: number
  outcome: { kind: 'binary'; scale: number; rootPassRate: number } | { kind: 'continuous' }
  noise: {
    source: SearchPlanNoise['source']
    pairedVariance: number
    units: number | null
    repetitions: number
    ledger: { searchId: string; headHash: SearchLedgerHash | null } | null
  } | null
  infrastructure: { usdPerCell: number | null; balanceUsd: number | null }
  check: { hostMinutesPerCell: number; sharedHost: boolean } | null
  unusedTaskUnits: number | null
  limits: { days: number | null; listUsd: number | null; seatPercent: number | null }
  settings: SearchPlanSettings
  seed: number
}

export type SearchPlanStage = 'root' | 'rung' | 'random-promotion' | 'feedback' | 'claim'

/** The cells of one stage on one tier, priced. */
export interface SearchPlanRow {
  id: string
  stage: SearchPlanStage
  /** The rung the cells belong to; null off the screen. */
  rung: number | null
  tier: string
  lane: string
  /** Nodes that run the cells: designs, and the root where it runs. */
  designs: number
  units: number
  /** `designs × units × repetitions`. */
  cells: number
  tokens: number | null
  listUsd: number | null
  seatPercent: number | null
  infrastructureUsd: number | null
  days: number | null
  checkHostMinutes: number | null
}

/** What one cell of a tier is priced at, and where each price came from. */
export interface SearchPlanTierPrice {
  tier: string
  lane: string
  tokens: { perCell: number | null; basis: 'measured' | 'cap' | 'unknown' }
  listUsd: { perCell: number | null; basis: 'measured' | 'cap' | 'unknown' }
  seatPercentPerCell: number | null
  infrastructureUsdPerCell: number | null
  cellsPerDay: number | null
}

export interface SearchPlanTotals {
  cells: number
  /** Each figure sums the rows that know it; null when no row does. */
  tokens: number | null
  listUsd: number | null
  seatPercent: number | null
  infrastructureUsd: number | null
  /** The slowest lane's days. */
  days: number | null
  checkHostMinutes: number | null
  /** Cells each figure above leaves out because their rate is unmeasured. */
  unknownCells: {
    tokens: number
    listUsd: number
    seatPercent: number
    infrastructureUsd: number
    days: number
  }
}

type KnownClaimPower = Extract<SearchClaimPower, { adequate: boolean }>

/** What the test split resolves when the family-wise confidence is divided among `finalists`. */
export interface SearchPlanClaimPower {
  finalists: number
  /** `1 - 0.05 / finalists`. */
  confidence: number
  powerAtMinimumEffect: number
  adequate: boolean
  /** Units that must all favour a finalist for the exact test to clear this confidence. */
  unanimousUnits: number
  /** The smallest effect whose simulated power reaches the target; null when
   * no effect on the scale does. */
  resolvableEffect: number | null
  /** Test units the minimum effect needs at the target power, by a normal
   * approximation: a lower bound. Null when no count resolves it. */
  unitsForMinimumEffect: number | null
}

export type SearchPlanClaim =
  /** The search makes no claim. */
  | { status: 'none'; reason: string }
  /** The claim's power cannot be computed. */
  | { status: 'unknown'; reason: string }
  | {
      status: 'planned'
      /** `decision`: some finalist count reaches the target power. `estimate`:
       * none does, so the test yields an estimate with an interval. */
      mode: 'decision' | 'estimate'
      testUnits: number
      finalists: number
      /** The largest finalist count, at most the planned one, whose power
       * reaches the target; null when none does. */
      adequateFinalists: number | null
      minimumEffect: number
      targetPower: number
      estimator: SearchClaimEstimator
      /** Per-unit variance of an improvement over the root at the planned repetitions. */
      variance: { value: number; source: SearchPlanNoise['source'] }
      /** The claim's power check at the planned finalist count. */
      power: KnownClaimPower
      /** At the planned finalist count. */
      resolvableEffect: number | null
      /** The planned count first, then every smaller one. */
      byFinalists: SearchPlanClaimPower[]
    }

export type SearchPlanScreen =
  /** The plan has no rung, so nothing is screened. */
  | { status: 'none'; reason: string }
  | { status: 'unknown'; reason: string }
  | {
      status: 'simulated'
      /** `finalist`: the best design goes to test. `top-rung`: it is measured
       * on every unit, for a search with no test split. */
      criterion: 'finalist' | 'top-rung'
      /** The lead of the best design over every other design and the root. */
      effect: number
      variance: number
      model: 'binary' | 'continuous'
      simulations: number
      seed: number
      /** Probability that the best design meets the criterion. */
      probability: number
      standardError: number
      /** Wilson 95% interval on `probability`. */
      low: number
      high: number
      reachesTopRung: number
      /** Probability the best design is measured at each rung; the first is 1. */
      byRung: number[]
    }

export type SearchPlanFlagCode =
  | 'unaffordable'
  | 'over-balance'
  | 'balance-unknown'
  | 'cannot-resolve'
  | 'selection-on-unvalidated-tier'
  | 'pool-shortfall'
  | 'check-on-shared-host'
  | 'unmetered'
  | 'plan-not-recorded'

export interface SearchPlanFlag {
  code: SearchPlanFlagCode
  message: string
  /** Whether a setting turns this flag into a refusal of the plan. */
  refuses: boolean
}

export interface SearchPlan {
  kind: 'search-plan'
  rule: SearchSourceRef
  input: SearchPlanResolvedInput
  /** Designs through the rungs (`rung-k` drops those that do not enter rung
   * k + 1) to the `finalists`; random promotions are partitions. */
  funnel: ExperimentFunnel
  rows: SearchPlanRow[]
  pricing: SearchPlanTierPrice[]
  totals: SearchPlanTotals
  designs: {
    proposed: number
    /** Designs the stated limits and balance admit with rung 0 cells of their own. */
    withOwnCells: number
    /** Designs measured on every rung unit. */
    reachTopRung: number
    finalists: number
  }
  /** Fresh task units the search needs against the unused units stated. */
  pool: { needed: number; unused: number | null }
  claim: SearchPlanClaim
  screen: SearchPlanScreen
  flags: SearchPlanFlag[]
  verdict: { status: 'admitted' | 'refused'; refusals: string[] }
}

/** A plan whose verdict is `refused`; `SearchRecorder.open` throws it before appending. */
export class SearchPlanRefusedError extends AgentEvalError {
  readonly plan: SearchPlan

  constructor(plan: SearchPlan) {
    super('limit_exceeded', `the search plan is refused: ${plan.verdict.refusals.join('; ')}`)
    this.plan = plan
  }
}

// ── The plan ─────────────────────────────────────────────────────────

/** Plan a search from stated inputs. Pure and seeded: the same input gives the same plan. */
export function planSearch(input: SearchPlanInput): SearchPlan {
  const resolved = resolveInput(input)
  const counts = designCounts(resolved, resolved.designs)
  const pricing = resolved.tiers.map((tier) => tierPrice(resolved, tier.id))
  const rows = planRows(resolved, counts, pricing)
  const totals = planTotals(rows)
  const claim = planClaim(resolved, counts.finalists)
  const screen = planScreen(resolved, counts.finalists)
  const withOwnCells = admittedDesigns(resolved, pricing)
  const top = counts.perRung[counts.perRung.length - 1]!
  const stages = counts.perRung.slice(0, -1).map((entering, rung) => ({
    id: `rung-${rung}`,
    excluded: entering - counts.perRung[rung + 1]!,
  }))
  if (resolved.claim.testUnits > 0) {
    stages.push({ id: 'finalists', excluded: top - counts.finalists })
  }
  const funnel = buildFunnel({
    population: 'designs',
    input: resolved.designs,
    stages,
    partitions: counts.random.flatMap((count, rung) =>
      count > 0 ? [{ id: `random-promotion-${rung + 1}`, from: `rung-${rung}`, count }] : [],
    ),
  })
  const selectionUnits = resolved.rungs.reduce((sum, rung) => sum + rung.units, 0)
  const pool = {
    needed: selectionUnits + resolved.trainUnits + resolved.claim.testUnits,
    unused: resolved.unusedTaskUnits,
  }
  const flags = planFlags(resolved, { totals, claim, withOwnCells, pool })
  const refusals = flags.filter((flag) => flag.refuses).map((flag) => flag.message)
  return {
    kind: 'search-plan',
    rule: SEARCH_PLAN_RULE,
    input: resolved,
    funnel,
    rows,
    pricing,
    totals,
    designs: {
      proposed: resolved.designs,
      withOwnCells,
      reachTopRung: top,
      finalists: counts.finalists,
    },
    pool,
    claim,
    screen,
    flags,
    verdict: { status: refusals.length === 0 ? 'admitted' : 'refused', refusals },
  }
}

/**
 * The units each rung of `asha` adds on `selectionUnits` units from a first
 * rung of `units`: the first rung, then each doubling's addition, the last
 * rung taking what remains. 48 units from a first rung of 6 add 6, 6, 12, 24.
 */
export function searchPlanRungsForAsha(input: {
  tier: string
  units: number
  selectionUnits: number
}): SearchPlanRung[] {
  integer('searchPlanRungsForAsha', 'units', input.units, 1)
  integer('searchPlanRungsForAsha', 'selectionUnits', input.selectionUnits, 1)
  const rungs: SearchPlanRung[] = []
  let measured = 0
  for (let size = input.units; ; size *= 2) {
    const through = Math.min(size, input.selectionUnits)
    rungs.push({ tier: input.tier, units: through - measured })
    measured = through
    if (size >= input.selectionUnits) break
  }
  return rungs
}

interface DesignCounts {
  /** Designs measured at each rung. */
  perRung: number[]
  /** Designs promoted at random from rung k to rung k + 1. */
  random: number[]
  finalists: number
}

function designCounts(input: SearchPlanResolvedInput, designs: number): DesignCounts {
  const perRung = [designs]
  for (let rung = 1; rung < input.rungs.length; rung++) {
    const entering = perRung[rung - 1]!
    perRung.push(Math.min(entering, Math.floor((entering + 1) / input.eta)))
  }
  const random = perRung
    .slice(0, -1)
    .map((entering, rung) =>
      Math.min(input.randomPromotions[rung] ?? 0, entering - perRung[rung + 1]!),
    )
  const top = perRung[perRung.length - 1]!
  const finalists = input.claim.testUnits > 0 ? Math.min(input.claim.finalists, top) : 0
  return { perRung, random, finalists }
}

function tierPrice(input: SearchPlanResolvedInput, tierId: string): SearchPlanTierPrice {
  const tier = input.tiers.find((entry) => entry.id === tierId)!
  const priced = (measured: number | null, cap: number | null) =>
    measured !== null
      ? { perCell: measured, basis: 'measured' as const }
      : cap !== null
        ? { perCell: cap, basis: 'cap' as const }
        : { perCell: null, basis: 'unknown' as const }
  return {
    tier: tier.id,
    lane: tier.rate.lane,
    tokens: priced(tier.rate.tokensPerCell, tier.cellCap.tokens),
    listUsd: priced(tier.rate.listUsdPerCell, tier.cellCap.listUsd),
    seatPercentPerCell: tier.rate.seatPercentPerCell,
    infrastructureUsdPerCell: tier.infrastructureUsdPerCell ?? input.infrastructure.usdPerCell,
    cellsPerDay: tier.rate.cellsPerDay,
  }
}

function planRows(
  input: SearchPlanResolvedInput,
  counts: DesignCounts,
  pricing: readonly SearchPlanTierPrice[],
): SearchPlanRow[] {
  const reps = input.repetitions
  const times = (perCell: number | null, cells: number) =>
    perCell === null ? null : perCell * cells
  const row = (
    id: string,
    stage: SearchPlanStage,
    rung: number | null,
    tierId: string,
    designs: number,
    units: number,
  ): SearchPlanRow => {
    const price = pricing.find((entry) => entry.tier === tierId)!
    const cells = designs * units * reps
    return {
      id,
      stage,
      rung,
      tier: tierId,
      lane: price.lane,
      designs,
      units,
      cells,
      tokens: times(price.tokens.perCell, cells),
      listUsd: times(price.listUsd.perCell, cells),
      seatPercent: times(price.seatPercentPerCell, cells),
      infrastructureUsd: times(price.infrastructureUsdPerCell, cells),
      days: price.cellsPerDay === null ? null : cells / price.cellsPerDay,
      checkHostMinutes: input.check === null ? null : input.check.hostMinutesPerCell * cells,
    }
  }
  const rows: SearchPlanRow[] = []
  const first = input.rungs[0]?.tier ?? input.claim.tier
  const rungTiers = [...new Set(input.rungs.map((rung) => rung.tier))]
  if (rungTiers.length === 0 && input.trainUnits > 0) rungTiers.push(first)
  for (const tierId of rungTiers) {
    const units =
      input.rungs.reduce((sum, rung) => sum + (rung.tier === tierId ? rung.units : 0), 0) +
      (tierId === first ? input.trainUnits : 0)
    rows.push(
      row(rungTiers.length === 1 ? 'root' : `root:${tierId}`, 'root', null, tierId, 1, units),
    )
  }
  input.rungs.forEach((rung, index) => {
    rows.push(row(`rung-${index}`, 'rung', index, rung.tier, counts.perRung[index]!, rung.units))
  })
  counts.random.forEach((count, index) => {
    if (count === 0) return
    const next = input.rungs[index + 1]!
    rows.push(
      row(
        `random-promotion-${index + 1}`,
        'random-promotion',
        index + 1,
        next.tier,
        count,
        next.units,
      ),
    )
  })
  if (input.trainUnits > 0) {
    rows.push(row('feedback', 'feedback', null, first, counts.perRung[0]!, input.trainUnits))
  }
  if (counts.finalists > 0) {
    rows.push(
      row('claim', 'claim', null, input.claim.tier, 1 + counts.finalists, input.claim.testUnits),
    )
  }
  return rows
}

function planTotals(rows: readonly SearchPlanRow[]): SearchPlanTotals {
  const total = (read: (row: SearchPlanRow) => number | null) => {
    let sum: number | null = null
    let unknown = 0
    for (const row of rows) {
      const value = read(row)
      if (value === null) unknown += row.cells
      else sum = (sum ?? 0) + value
    }
    return { sum, unknown }
  }
  const tokens = total((row) => row.tokens)
  const listUsd = total((row) => row.listUsd)
  const seatPercent = total((row) => row.seatPercent)
  const infrastructureUsd = total((row) => row.infrastructureUsd)
  const check = total((row) => row.checkHostMinutes)
  const laneDays = new Map<string, number>()
  let unknownDays = 0
  for (const row of rows) {
    if (row.days === null) unknownDays += row.cells
    else laneDays.set(row.lane, (laneDays.get(row.lane) ?? 0) + row.days)
  }
  return {
    cells: rows.reduce((sum, row) => sum + row.cells, 0),
    tokens: tokens.sum,
    listUsd: listUsd.sum,
    seatPercent: seatPercent.sum,
    infrastructureUsd: infrastructureUsd.sum,
    days: laneDays.size === 0 ? null : Math.max(...laneDays.values()),
    checkHostMinutes: check.sum,
    unknownCells: {
      tokens: tokens.unknown,
      listUsd: listUsd.unknown,
      seatPercent: seatPercent.unknown,
      infrastructureUsd: infrastructureUsd.unknown,
      days: unknownDays,
    },
  }
}

/** Stated limits and the balance a plan's totals exceed. */
function exceeded(input: SearchPlanResolvedInput, totals: SearchPlanTotals) {
  const over = (value: number | null, limit: number | null) =>
    value !== null && limit !== null && value > limit * (1 + LIMIT_TOLERANCE)
  const limits: string[] = []
  if (over(totals.days, input.limits.days)) {
    limits.push(`${round(totals.days!)} days against a limit of ${input.limits.days}`)
  }
  if (over(totals.listUsd, input.limits.listUsd)) {
    limits.push(`${round(totals.listUsd!)} list dollars against a limit of ${input.limits.listUsd}`)
  }
  if (over(totals.seatPercent, input.limits.seatPercent)) {
    limits.push(
      `${round(totals.seatPercent!)} percent of a seat window against a limit of ${input.limits.seatPercent}`,
    )
  }
  return {
    limits,
    balance: over(totals.infrastructureUsd, input.infrastructure.balanceUsd),
  }
}

/** The largest number of designs whose plan stays within the limits and the balance. */
function admittedDesigns(
  input: SearchPlanResolvedInput,
  pricing: readonly SearchPlanTierPrice[],
): number {
  const fits = (designs: number) => {
    const totals = planTotals(planRows(input, designCounts(input, designs), pricing))
    const over = exceeded(input, totals)
    return over.limits.length === 0 && !over.balance
  }
  if (fits(input.designs)) return input.designs
  if (!fits(0)) return 0
  let low = 0
  let high = input.designs
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2)
    if (fits(middle)) low = middle
    else high = middle
  }
  return low
}

// ── The claim ────────────────────────────────────────────────────────

function plannedVariance(
  input: SearchPlanResolvedInput,
): { value: number; source: SearchPlanNoise['source'] } | null {
  const reps = input.repetitions
  if (input.noise) {
    // Repetitions average run noise, not the spread of the improvement across
    // units, so more repetitions than the record measured reduce nothing here.
    return {
      value: input.noise.pairedVariance * Math.max(1, input.noise.repetitions / reps),
      source: input.noise.source,
    }
  }
  if (input.outcome.kind === 'binary') {
    const { rootPassRate, scale } = input.outcome
    return {
      value: (2 * rootPassRate * (1 - rootPassRate) * scale * scale) / reps,
      source: 'assumed',
    }
  }
  return null
}

function planEstimator(input: SearchPlanResolvedInput): SearchClaimEstimator {
  return input.outcome.kind === 'binary' && input.repetitions === 1
    ? { kind: 'binary', scale: input.outcome.scale }
    : { kind: 'continuous' }
}

function planClaim(input: SearchPlanResolvedInput, finalists: number): SearchPlanClaim {
  const { testUnits, minimumEffect } = input.claim
  if (testUnits === 0) {
    return { status: 'none', reason: 'the search has no test split, so it makes no claim' }
  }
  if (finalists === 0) {
    return { status: 'none', reason: 'no design reaches the top rung, so none goes to test' }
  }
  if (minimumEffect === null) {
    return {
      status: 'unknown',
      reason: 'the claim declares no minimumEffect, so no test split can be shown to resolve it',
    }
  }
  const variance = plannedVariance(input)
  if (variance === null) {
    return {
      status: 'unknown',
      reason:
        'no noise record gives the variance of a per-unit improvement, and a continuous outcome has none to assume',
    }
  }
  const estimator = planEstimator(input)
  const powerAt = (k: number, effect: number) =>
    searchClaimPower({
      units: testUnits,
      finalists: k,
      minimumEffect: effect,
      pooledVariance: variance.value,
      estimator,
      rootPassRate: input.outcome.kind === 'binary' ? input.outcome.rootPassRate : 0,
      seed: input.seed,
    })
  const sd = Math.sqrt(variance.value)
  const ceiling =
    estimator.kind === 'binary'
      ? estimator.scale
      : Math.max((8 * sd) / Math.sqrt(testUnits), 6 * sd, minimumEffect)
  const byFinalists: SearchPlanClaimPower[] = []
  let planned: KnownClaimPower | null = null
  for (let k = finalists; k >= 1; k--) {
    const power = powerAt(k, minimumEffect)
    planned ??= power
    let resolvableEffect: number | null = null
    if (powerAt(k, ceiling).powerAtMinimumEffect >= power.targetPower) {
      let low = 0
      let high = ceiling
      for (let step = 0; step < BISECTION_STEPS; step++) {
        const middle = (low + high) / 2
        if (powerAt(k, middle).powerAtMinimumEffect >= power.targetPower) high = middle
        else low = middle
      }
      resolvableEffect = high
    }
    const confidence = searchClaimConfidence(k)
    byFinalists.push({
      finalists: k,
      confidence,
      powerAtMinimumEffect: power.powerAtMinimumEffect,
      adequate: power.adequate,
      unanimousUnits: minimumPairsForPairedDeltaTest(confidence),
      resolvableEffect,
      unitsForMinimumEffect: requiredUnits({
        estimator,
        minimumEffect,
        variance: variance.value,
        alpha: 1 - confidence,
        power: power.targetPower,
      }),
    })
  }
  const adequate = byFinalists.find((entry) => entry.adequate) ?? null
  return {
    status: 'planned',
    mode: adequate ? 'decision' : 'estimate',
    testUnits,
    finalists,
    adequateFinalists: adequate?.finalists ?? null,
    minimumEffect,
    targetPower: planned!.targetPower,
    estimator,
    variance,
    power: planned!,
    resolvableEffect: byFinalists[0]!.resolvableEffect,
    byFinalists,
  }
}

function requiredUnits(input: {
  estimator: SearchClaimEstimator
  minimumEffect: number
  variance: number
  alpha: number
  power: number
}): number | null {
  const { alpha, power } = input
  let units: number
  if (input.estimator.kind === 'binary') {
    const { win, loss } = searchClaimBinaryAlternative({
      minimumEffect: input.minimumEffect,
      pooledVariance: input.variance,
      scale: input.estimator.scale,
    })
    units = mcnemarRequiredN({ p10: win, p01: loss, alpha, power })
  } else if (input.variance === 0) {
    return null
  } else {
    units = requiredPairedSampleSize({
      effect: input.minimumEffect / Math.sqrt(input.variance),
      alpha,
      power,
    })
  }
  return Number.isFinite(units) ? units : null
}

// ── The screen ───────────────────────────────────────────────────────

function planScreen(input: SearchPlanResolvedInput, finalists: number): SearchPlanScreen {
  if (input.rungs.length === 0) {
    return { status: 'none', reason: 'the plan has no rung: every design goes straight to test' }
  }
  const effect = input.claim.minimumEffect
  if (effect === null) {
    return {
      status: 'unknown',
      reason:
        'the claim declares no minimumEffect, so the best design has no stated lead to simulate',
    }
  }
  const variance = plannedVariance(input)
  if (variance === null) {
    return {
      status: 'unknown',
      reason: 'no noise record gives the variance a screen is simulated from',
    }
  }
  const estimator = planEstimator(input)
  const simulations = input.settings.screenSimulations
  const result = simulateScreen({
    designs: input.designs,
    units: input.rungs.map((rung) => rung.units),
    eta: input.eta,
    finalists,
    effect,
    variance: variance.value,
    binary:
      estimator.kind === 'binary' && input.outcome.kind === 'binary'
        ? { scale: estimator.scale, rootPassRate: input.outcome.rootPassRate }
        : null,
    simulations,
    seed: input.seed,
  })
  const criterion = finalists > 0 ? 'finalist' : 'top-rung'
  const hits = criterion === 'finalist' ? result.finalist : result.byRung[result.byRung.length - 1]!
  const interval = wilson(hits, simulations)
  const probability = hits / simulations
  return {
    status: 'simulated',
    criterion,
    effect,
    variance: variance.value,
    model: estimator.kind,
    simulations,
    seed: input.seed,
    probability,
    standardError: Math.sqrt((probability * (1 - probability)) / simulations),
    low: interval.lower,
    high: interval.upper,
    reachesTopRung: result.byRung[result.byRung.length - 1]! / simulations,
    byRung: result.byRung.map((count) => count / simulations),
  }
}

/**
 * Simulated screens in which one design truly leads. Each returns whether that
 * design was still measured at each rung and whether it became a finalist.
 * Only the arms' own noise enters: every node of a rung runs the same units,
 * so a unit's difficulty moves every arm alike and cancels in the rank.
 */
function simulateScreen(input: {
  designs: number
  units: readonly number[]
  eta: number
  finalists: number
  effect: number
  variance: number
  binary: { scale: number; rootPassRate: number } | null
  simulations: number
  seed: number
}): { byRung: number[]; finalist: number } {
  const { designs, units, eta, binary } = input
  const rng = makeRng(input.seed)
  const others = designs - 1
  const keys = new Float64Array(Math.max(others, 1))
  const scores = new Float64Array(Math.max(others, 1))
  const ordinals = new Float64Array(Math.max(others, 1))
  const byRung = units.map(() => 0)
  let finalist = 0
  // A key orders by score, then by the earlier ordinal; the root is ordinal 0.
  const span = designs + 2
  const keyOf = (score: number, ordinal: number) =>
    binary ? score * span + (span - 1 - ordinal) : score
  const armSd = Math.sqrt(input.variance / 2)
  let open = 1
  let bestRate = 0
  if (binary) {
    const { discordance } = searchClaimBinaryAlternative({
      minimumEffect: input.effect,
      pooledVariance: input.variance,
      scale: binary.scale,
    })
    const lift = Math.min(1, input.effect / binary.scale)
    const base = binary.rootPassRate * (1 - binary.rootPassRate)
    open = base > 0 ? Math.min(1, discordance / base) : 1
    // The open share is at least what the best design needs to show its lead.
    if (binary.rootPassRate < 1)
      open = Math.max(open, Math.min(1, lift / (1 - binary.rootPassRate)))
    bestRate = open > 0 ? Math.min(1, binary.rootPassRate + lift / open) : binary.rootPassRate
  }
  const normal = (sd: number) => drawValue({ kind: 'normal', mean: 0, sd }, rng)
  const bernoulliSum = (count: number, rate: number) => {
    let sum = 0
    for (let index = 0; index < count; index++) if (rng() < rate) sum += 1
    return sum
  }
  const cumulative: number[] = []
  /** One Binomial(count, rate) draw by inverse CDF over a table built once per rung. */
  const binomialTable = (count: number, rate: number) => {
    cumulative.length = 0
    if (rate <= 0 || rate >= 1) {
      for (let passes = 0; passes <= count; passes++) {
        cumulative.push(rate <= 0 || passes === count ? 1 : 0)
      }
      return
    }
    let mass = (1 - rate) ** count
    let sum = 0
    for (let passes = 0; passes <= count; passes++) {
      sum += mass
      cumulative.push(sum)
      mass = (mass * (count - passes) * rate) / ((passes + 1) * (1 - rate))
    }
  }
  const binomialDraw = (count: number) => {
    const u = rng()
    for (let passes = 0; passes < count; passes++) if (u < cumulative[passes]!) return passes
    return count
  }
  /** Entries of the ascending `keys[0..length)` above `key`. */
  const above = (length: number, key: number) => {
    let low = 0
    let high = length
    while (low < high) {
      const middle = (low + high) >>> 1
      if (keys[middle]! > key) high = middle
      else low = middle + 1
    }
    return length - low
  }

  for (let simulation = 0; simulation < input.simulations; simulation++) {
    const bestOrdinal = 1 + Math.floor(rng() * designs)
    let alive = others
    for (let index = 0; index < others; index++) {
      scores[index] = 0
      ordinals[index] = index + 1 < bestOrdinal ? index + 1 : index + 2
    }
    let bestScore = 0
    let rootScore = 0
    let bestAlive = true
    for (let rung = 0; rung < units.length && bestAlive; rung++) {
      byRung[rung]! += 1
      const added = units[rung]!
      if (binary) {
        const openUnits = bernoulliSum(added, open)
        binomialTable(openUnits, binary.rootPassRate)
        for (let index = 0; index < alive; index++) scores[index]! += binomialDraw(openUnits)
        rootScore += binomialDraw(openUnits)
        bestScore += bernoulliSum(openUnits, bestRate)
      } else {
        const sd = armSd * Math.sqrt(added)
        for (let index = 0; index < alive; index++) scores[index]! += normal(sd)
        rootScore += normal(sd)
        bestScore += added * input.effect + normal(sd)
      }
      for (let index = 0; index < alive; index++) {
        keys[index] = keyOf(scores[index]!, ordinals[index]!)
      }
      const ranked = keys.subarray(0, alive).sort()
      const bestKey = keyOf(bestScore, bestOrdinal)
      const rootKey = keyOf(rootScore, 0)
      const aboveBest = above(alive, bestKey)
      if (rung === units.length - 1) {
        if (bestKey > rootKey && aboveBest < input.finalists) finalist += 1
        break
      }
      const top = Math.floor((alive + 2) / eta)
      const rootIn = above(alive, rootKey) + (bestKey > rootKey ? 1 : 0) < top
      bestAlive = aboveBest + (rootKey > bestKey ? 1 : 0) < top
      const advancing = Math.min(alive, Math.max(0, top - (rootIn ? 1 : 0) - (bestAlive ? 1 : 0)))
      for (let index = 0; index < advancing; index++) {
        const key = ranked[alive - 1 - index]!
        if (binary) {
          const score = Math.floor(key / span)
          scores[index] = score
          ordinals[index] = span - 1 - (key - score * span)
        } else {
          scores[index] = key
        }
      }
      alive = advancing
    }
  }
  return { byRung, finalist }
}

// ── Flags ────────────────────────────────────────────────────────────

function planFlags(
  input: SearchPlanResolvedInput,
  plan: {
    totals: SearchPlanTotals
    claim: SearchPlanClaim
    withOwnCells: number
    pool: SearchPlan['pool']
  },
): SearchPlanFlag[] {
  const { settings } = input
  const { totals, claim } = plan
  const flags: SearchPlanFlag[] = []
  const over = exceeded(input, totals)
  if (over.limits.length > 0) {
    flags.push({
      code: 'unaffordable',
      message: `${input.designs} designs take ${over.limits.join(' and ')}; the limits admit ${plan.withOwnCells} designs with cells of their own`,
      refuses: settings.refuseUnaffordable,
    })
  }
  if (over.balance) {
    flags.push({
      code: 'over-balance',
      message: `the plan spends ${round(totals.infrastructureUsd!)} infrastructure dollars against a balance of ${input.infrastructure.balanceUsd}`,
      refuses: settings.refuseOverBalance,
    })
  }
  if (totals.infrastructureUsd !== null && input.infrastructure.balanceUsd === null) {
    flags.push({
      code: 'balance-unknown',
      message: `the plan spends ${round(totals.infrastructureUsd)} infrastructure dollars and no balance was stated to hold it against`,
      refuses: false,
    })
  }
  if (claim.status === 'planned' && claim.adequateFinalists !== claim.finalists) {
    const power = round(claim.power.powerAtMinimumEffect)
    const resolvable =
      claim.resolvableEffect === null
        ? 'no effect on its scale'
        : `an effect of ${round(claim.resolvableEffect)}`
    flags.push({
      code: 'cannot-resolve',
      message:
        claim.adequateFinalists === null
          ? `${claim.testUnits} test units with ${claim.finalists} finalist${claim.finalists === 1 ? '' : 's'} reach power ${power} at an improvement of ${claim.minimumEffect}, below ${claim.targetPower}, and resolve ${resolvable}; the test yields an estimate with an interval, not a decision`
          : `${claim.testUnits} test units with ${claim.finalists} finalists reach power ${power} at an improvement of ${claim.minimumEffect}, below ${claim.targetPower}; ${claim.adequateFinalists} finalist${claim.adequateFinalists === 1 ? '' : 's'} reach it`,
      refuses: claim.adequateFinalists === null && settings.onUnresolvable === 'refuse',
    })
  }
  if (claim.status === 'unknown') {
    flags.push({
      code: 'cannot-resolve',
      message: `the claim cannot be shown to resolve anything: ${claim.reason}`,
      refuses: settings.onUnresolvable === 'refuse',
    })
  }
  const unvalidated = [...new Set(input.rungs.map((rung) => rung.tier))].filter(
    (tierId) => input.tiers.find((tier) => tier.id === tierId)!.validity?.valid !== true,
  )
  if (unvalidated.length > 0) {
    flags.push({
      code: 'selection-on-unvalidated-tier',
      message: `designs are selected on ${unvalidated.map((tierId) => `tier ${tierId}`).join(' and ')} with no valid validity record: nothing shows the tier tells known-different designs apart or agrees with the tier above`,
      refuses: settings.refuseUnvalidatedSelection,
    })
  }
  if (plan.pool.unused !== null && plan.pool.needed > plan.pool.unused) {
    flags.push({
      code: 'pool-shortfall',
      message: `the search needs ${plan.pool.needed} fresh task units and ${plan.pool.unused} are unused`,
      refuses: settings.refusePoolShortfall,
    })
  }
  if (input.check?.sharedHost) {
    flags.push({
      code: 'check-on-shared-host',
      message: `the check takes ${round(totals.checkHostMinutes ?? 0)} host minutes on a host other work shares`,
      refuses: settings.refuseSharedCheckHost,
    })
  }
  const unmetered = (Object.entries(totals.unknownCells) as Array<[string, number]>)
    .filter(([, cells]) => cells > 0)
    .map(([figure, cells]) => `${figure} for ${cells} cells`)
  if (unmetered.length > 0) {
    flags.push({
      code: 'unmetered',
      message: `no rate or cap prices ${unmetered.join(', ')}: those figures are unknown, not zero`,
      refuses: false,
    })
  }
  return flags
}

// ── Where a search opens ─────────────────────────────────────────────

/** The parts of a search's opening a plan reads. */
export interface SearchPlanOpening {
  objective: { claim: { minimumEffect?: number } }
  splits: {
    train: ReadonlyArray<{ unitId: string }>
    selection: ReadonlyArray<{ unitId: string }>
    test: ReadonlyArray<{ unitId: string }>
  }
  policy: { seed: number }
}

/**
 * A plan as a search asks for it when it opens. The test units, the minimum
 * effect and the seed come from the opening; a rate, the noise and a tier's
 * validity may be given as records or read here from an earlier ledger and
 * from raw measurements.
 */
export interface SearchPlanRequest
  extends Omit<SearchPlanInput, 'tiers' | 'rungs' | 'claim' | 'noise' | 'seed'> {
  tiers: ReadonlyArray<
    Omit<SearchPlanTier, 'rate' | 'validity'> & {
      rate:
        | SearchPlanRate
        | { fromLedger: SearchStateView; lane: string; seatPercentPerCell?: number }
      validity?: SearchTierValidityRecord | SearchTierValidityInput
    }
  >
  /** Default: one rung of every ranked unit on the first tier; none when the search ranks on no unit. */
  rungs?: readonly SearchPlanRung[]
  /** Default: the first tier and 3 finalists. */
  claim?: { tier?: string; finalists?: number }
  noise?: SearchPlanNoise | { fromLedger: SearchStateView }
  /** Called once per flag of an admitted or refused plan. Default: `console.warn`. */
  onWarning?: (flag: SearchPlanFlag) => void
}

/**
 * Plan the search an opening describes, warn of every flag, and throw
 * `SearchPlanRefusedError` when a setting refuses the plan.
 */
export async function openSearchPlan(
  request: SearchPlanRequest,
  opening: SearchPlanOpening,
): Promise<SearchPlan> {
  const units = (tasks: ReadonlyArray<{ unitId: string }>) =>
    new Set(tasks.map((task) => task.unitId)).size
  const selection = units(opening.splits.selection)
  const ranked = selection > 0 ? selection : units(opening.splits.train)
  if (request.tiers.length === 0) throw new ValidationError('openSearchPlan: at least one tier')
  const tiers: SearchPlanTier[] = []
  for (const tier of request.tiers) {
    const { rate, validity, ...stated } = tier
    tiers.push({
      ...stated,
      rate:
        'fromLedger' in rate
          ? searchLaneRate(rate.fromLedger, rate.lane, {
              seatPercentPerCell: rate.seatPercentPerCell,
            })
          : rate,
      ...(validity === undefined
        ? {}
        : {
            validity: 'kind' in validity ? validity : await measureSearchTierValidity(validity),
          }),
    })
  }
  const rungs = request.rungs ?? (ranked > 0 ? [{ tier: tiers[0]!.id, units: ranked }] : [])
  const planned = rungs.reduce((sum, rung) => sum + rung.units, 0)
  if (planned !== ranked) {
    throw new ValidationError(
      `openSearchPlan: the plan's rungs cover ${planned} units and the search ranks on ${ranked}`,
    )
  }
  const noise =
    request.noise === undefined
      ? undefined
      : 'fromLedger' in request.noise
        ? (searchPilotNoise(request.noise.fromLedger) ?? undefined)
        : request.noise
  const { onWarning, claim, tiers: _tiers, rungs: _rungs, noise: _noise, ...rest } = request
  const minimumEffect = opening.objective.claim.minimumEffect
  const plan = planSearch({
    ...rest,
    tiers,
    rungs,
    claim: {
      tier: claim?.tier ?? tiers[0]!.id,
      testUnits: units(opening.splits.test),
      ...(claim?.finalists === undefined ? {} : { finalists: claim.finalists }),
      ...(minimumEffect === undefined ? {} : { minimumEffect }),
    },
    ...(noise === undefined ? {} : { noise }),
    seed: opening.policy.seed,
  })
  const warn = onWarning ?? defaultWarning
  for (const flag of plan.flags) warn(flag)
  if (plan.verdict.status === 'refused') throw new SearchPlanRefusedError(plan)
  return plan
}

/** Warn that a plan asked for on a resumed search is not stored: the header is fixed. */
export function warnSearchPlanNotRecorded(request: SearchPlanRequest, searchId: string): void {
  const warn = request.onWarning ?? defaultWarning
  warn({
    code: 'plan-not-recorded',
    message: `search ${searchId} was opened without a plan and its header is fixed, so the plan asked for now is not stored`,
    refuses: false,
  })
}

function defaultWarning(flag: SearchPlanFlag): void {
  console.warn(`[search-plan] ${flag.code}: ${flag.message}`)
}

/**
 * A lane's rate as an earlier search measured it: its settled cells over the
 * search's days, the mean tokens of the cells that reported them, and the mean
 * dollars of the cells with a known dollar cost. A ledger records no seat
 * window, so the seat percent is the one supplied, else unknown.
 */
export function searchLaneRate(
  state: SearchStateView,
  lane: string,
  options: { seatPercentPerCell?: number } = {},
): SearchPlanRate {
  const cells = state.cells().filter((cell) => cell.lane === lane && cell.final)
  const metered = cells.filter((cell) => cell.tokensKnown)
  const priced = cells.filter((cell) => cell.costKnown && cell.subscriptionAttempts === 0)
  const start = state.header?.occurredAt
  const end = state.closed?.occurredAt ?? state.lastOccurredAt
  const days = start && end ? (Date.parse(end) - Date.parse(start)) / MS_PER_DAY : 0
  const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)
  return {
    lane,
    cellsPerDay: cells.length > 0 && days > 0 ? cells.length / days : null,
    tokensPerCell:
      metered.length === 0
        ? null
        : sum(
            metered.map(
              ({ tokens }) => tokens.inputTokens + tokens.outputTokens + tokens.cachedTokens,
            ),
          ) / metered.length,
    listUsdPerCell:
      priced.length === 0 ? null : sum(priced.map((cell) => cell.spentUsd)) / priced.length,
    seatPercentPerCell: options.seatPercentPerCell ?? null,
    source: {
      kind: 'ledger',
      searchId: state.searchId,
      headHash: state.head?.entryHash ?? null,
      cells: cells.length,
    },
  }
}

/**
 * The pilot variance of an earlier search: the pooled between-unit variance of
 * its nodes' selection improvements over the root, at the repetitions it ran.
 * Null when no node shares 2 selection units with the root.
 */
export function searchPilotNoise(state: SearchStateView): SearchPlanNoise | null {
  const posterior = searchPosterior(state, { split: 'selection' })
  if (posterior.pooledVariance === null) return null
  const selection = state.cells().filter((cell) => cell.split === 'selection')
  return {
    source: 'pilot',
    pairedVariance: posterior.pooledVariance,
    units: new Set(selection.map((cell) => cell.unitId)).size,
    repetitions: selection.reduce((most, cell) => Math.max(most, cell.rep + 1), 1),
    ledger: { searchId: state.searchId, headHash: state.head?.entryHash ?? null },
  }
}

// ── Planned against realized ─────────────────────────────────────────

export interface SearchPlanReportRow {
  /** `root`, `rung-k`, `feedback`, `claim`, or `external`. */
  id: string
  /** Random promotions into a rung are planned with that rung. */
  planned: { designs: number; cells: number }
  realized: { designs: number; cells: number; settled: number; cancelled: number }
}

/** A figure as planned and as the ledger recorded it; null is unknown. */
export interface SearchPlanReportFigure {
  planned: number | null
  realized: number | null
  /** Settled cells the realized figure leaves out because they did not report it. */
  unknownCells: number
}

export interface SearchPlanReport {
  kind: 'search-plan-report'
  rule: SearchSourceRef
  searchId: string
  /** Digest of the plan compared. */
  plan: SearchLedgerHash
  /** Null while the search is open. */
  closing: { reason: SearchCloseReason; decision: SearchClaim['decision'] | null } | null
  rows: SearchPlanReportRow[]
  totals: {
    cells: { planned: number; realized: number }
    days: { planned: number | null; realized: number | null }
    tokens: SearchPlanReportFigure
    listUsd: SearchPlanReportFigure
    /** A ledger records no seat window, so the realized figure is unknown. */
    seatPercent: SearchPlanReportFigure
    /** A ledger records box minutes, not dollars, so the realized figure is unknown. */
    infrastructureUsd: SearchPlanReportFigure & { boxMinutes: number }
  }
  designs: { planned: number; realized: number }
  claim: {
    planned: {
      mode: 'decision' | 'estimate'
      finalists: number
      powerAtMinimumEffect: number
      variance: number
      resolvableEffect: number | null
    } | null
    realized: {
      decision: SearchClaim['decision']
      finalists: number
      powerAtMinimumEffect: number | null
      variance: number | null
      selected: string | null
    } | null
  }
  /** Every place the realized search departs from its plan, in words. */
  deviations: string[]
}

/**
 * Compare a plan with the ledger it planned. `closing` names the close a
 * recorder is about to append, so the report can be stored on that event;
 * without it the report reads the ledger's own close, or an open search.
 */
export function searchPlanReport(
  plan: SearchPlan,
  state: SearchStateView,
  options: {
    closing?: { reason: SearchCloseReason; claim: SearchClaim | null; occurredAt: string }
  } = {},
): SearchPlanReport {
  const closing =
    options.closing ??
    (state.closed
      ? {
          reason: state.closed.reason,
          claim: state.closed.claim,
          occurredAt: state.closed.occurredAt,
        }
      : null)
  const root = state.rootNodeId
  const nodes = new Map(state.nodes().map((node) => [node.nodeId, node]))
  const cells = state.cells()
  const rowOf = (cell: (typeof cells)[number]): string => {
    if (cell.stage === 'root') return 'root'
    if (cell.stage === 'claim') return 'claim'
    if (cell.stage === 'train') return 'feedback'
    if (cell.stage === 'external') return 'external'
    if (cell.stage === 'screen') return 'rung-0'
    let rung = 1
    for (const record of nodes.get(cell.nodeId)?.decisions ?? []) {
      if (record.decision.status === 'advanced' && record.sequence <= cell.allocatedSequence) {
        rung = Math.max(rung, record.decision.rung)
      }
    }
    return `rung-${rung}`
  }
  const realized = new Map<
    string,
    { nodes: Set<string>; cells: number; settled: number; cancelled: number }
  >()
  for (const cell of cells) {
    const id = rowOf(cell)
    let entry = realized.get(id)
    if (!entry) {
      entry = { nodes: new Set(), cells: 0, settled: 0, cancelled: 0 }
      realized.set(id, entry)
    }
    entry.nodes.add(cell.nodeId)
    entry.cells += 1
    if (cell.final) entry.settled += 1
    if (cell.cancelled !== null) entry.cancelled += 1
  }
  const planned = new Map<string, { designs: number; cells: number }>()
  for (const row of plan.rows) {
    const id =
      row.stage === 'root' ? 'root' : row.stage === 'random-promotion' ? `rung-${row.rung}` : row.id
    const entry = planned.get(id) ?? { designs: 0, cells: 0 }
    // The root is one node however many tiers its cells span.
    entry.designs = row.stage === 'root' ? 1 : entry.designs + row.designs
    entry.cells += row.cells
    planned.set(id, entry)
  }
  const rungIds = [...new Set([...planned.keys(), ...realized.keys()])]
    .filter((id) => id.startsWith('rung-'))
    .sort((left, right) => Number(left.slice(5)) - Number(right.slice(5)))
  const ids = ['root', ...rungIds, 'feedback', 'claim', 'external'].filter(
    (id) => planned.has(id) || realized.has(id),
  )
  const rows: SearchPlanReportRow[] = ids.map((id) => {
    const actual = realized.get(id)
    return {
      id,
      planned: planned.get(id) ?? { designs: 0, cells: 0 },
      realized: {
        designs: actual?.nodes.size ?? 0,
        cells: actual?.cells ?? 0,
        settled: actual?.settled ?? 0,
        cancelled: actual?.cancelled ?? 0,
      },
    }
  })

  const settled = cells.filter((cell) => cell.final)
  const metered = settled.filter((cell) => cell.tokensKnown)
  const priced = settled.filter((cell) => cell.costKnown && cell.subscriptionAttempts === 0)
  const start = state.header?.occurredAt
  const end = closing?.occurredAt ?? state.lastOccurredAt
  const claimPlanned = plan.claim.status === 'planned' ? plan.claim : null
  const claim = closing?.claim ?? null
  const report: SearchPlanReport = {
    kind: 'search-plan-report',
    rule: SEARCH_PLAN_RULE,
    searchId: state.searchId,
    plan: hashCanonical(plan),
    closing: closing ? { reason: closing.reason, decision: claim?.decision ?? null } : null,
    rows,
    totals: {
      cells: { planned: plan.totals.cells, realized: cells.length },
      days: {
        planned: plan.totals.days,
        realized: start && end ? (Date.parse(end) - Date.parse(start)) / MS_PER_DAY : null,
      },
      tokens: {
        planned: plan.totals.tokens,
        realized:
          metered.length === 0
            ? null
            : metered.reduce(
                (sum, { tokens }) =>
                  sum + tokens.inputTokens + tokens.outputTokens + tokens.cachedTokens,
                0,
              ),
        unknownCells: settled.length - metered.length,
      },
      listUsd: {
        planned: plan.totals.listUsd,
        realized: priced.length === 0 ? null : priced.reduce((sum, cell) => sum + cell.spentUsd, 0),
        unknownCells: settled.length - priced.length,
      },
      seatPercent: {
        planned: plan.totals.seatPercent,
        realized: null,
        unknownCells: settled.length,
      },
      infrastructureUsd: {
        planned: plan.totals.infrastructureUsd,
        realized: null,
        unknownCells: settled.length,
        boxMinutes: state.audit.spend.boxMinutes,
      },
    },
    designs: {
      planned: plan.designs.proposed,
      realized: [...nodes.keys()].filter((nodeId) => nodeId !== root).length,
    },
    claim: {
      planned: claimPlanned
        ? {
            mode: claimPlanned.mode,
            finalists: claimPlanned.finalists,
            powerAtMinimumEffect: claimPlanned.power.powerAtMinimumEffect,
            variance: claimPlanned.variance.value,
            resolvableEffect: claimPlanned.resolvableEffect,
          }
        : null,
      realized: claim
        ? {
            decision: claim.decision,
            finalists: claim.finalists.length,
            powerAtMinimumEffect:
              'adequate' in claim.power ? claim.power.powerAtMinimumEffect : null,
            variance: 'adequate' in claim.power ? claim.power.pooledVariance : null,
            selected: claim.selected,
          }
        : null,
    },
    deviations: [],
  }
  for (const row of rows) {
    if (row.realized.cells !== row.planned.cells) {
      report.deviations.push(
        `${row.id}: ${row.realized.cells} cells on ${row.realized.designs} nodes against ${row.planned.cells} cells on ${row.planned.designs} planned`,
      )
    }
  }
  const { planned: was, realized: is } = report.claim
  if (was && is) {
    if (is.finalists !== was.finalists) {
      report.deviations.push(
        `claim: ${is.finalists} finalists tested against ${was.finalists} planned`,
      )
    }
    if (is.variance !== null && is.variance !== was.variance) {
      report.deviations.push(
        `claim: the selection variance was ${round(is.variance)} against ${round(was.variance)} planned`,
      )
    }
    if (was.mode === 'decision' && is.decision === 'test-cannot-resolve') {
      report.deviations.push('claim: planned as a decision and closed unable to resolve')
    }
  } else if (was && closing && !is) {
    report.deviations.push('claim: planned and the search closed without one')
  }
  return report
}

/** What reads a stored plan: a recorder, or anything with its state and blobs. */
export interface SearchPlanStore {
  state(): Promise<SearchStateView>
  readBlob(ref: SearchArtifactRef): unknown
}

/** The plan a search opened with, read from its header's artifact; null when it opened without one. */
export async function storedSearchPlan(store: SearchPlanStore): Promise<SearchPlan | null> {
  const state = await store.state()
  const ref = state.header?.artifacts.find((artifact) => artifact.role === SEARCH_PLAN_ROLE)
  return ref ? (store.readBlob(ref) as SearchPlan) : null
}

/** The planned-against-realized report a search closed with; null when it has none. */
export async function storedSearchPlanReport(
  store: SearchPlanStore,
): Promise<SearchPlanReport | null> {
  const state = await store.state()
  const ref = state.closed?.artifacts.find((artifact) => artifact.role === SEARCH_PLAN_REPORT_ROLE)
  return ref ? (store.readBlob(ref) as SearchPlanReport) : null
}

// ── Tier validity ────────────────────────────────────────────────────

export interface SearchTierValidityRules {
  /** Fewest randomly promoted designs the rank agreement is tested on. Default 30. */
  minPromoted?: number
  /** Largest ratio between the two designs' dollars per cell for their spread
   * to count as measured at equal cost. Default: not checked. */
  maxCostRatio?: number
  /** Confidence of the spread's interval and the agreement's. Default 0.95. */
  confidence?: number
  /** False-discovery level of the agreement test. Default 0.05. */
  level?: number
  /** Whole-design resamples of the agreement's interval. Default 1000. */
  resamples?: number
  seed?: number
}

/** A design measured on a tier and on the tier above it. */
export interface SearchTierDesignScores {
  design: string
  /** Mean score on this tier. */
  score: number
  /** Mean score on the next tier. */
  nextScore: number
}

export interface SearchTierValidityInput {
  tier: string
  direction: 'maximize' | 'minimize'
  /** Two designs known to differ, scored on the same units of this tier, in the same order. */
  spread: {
    better: { design: string; scores: readonly number[]; usdPerCell?: number }
    worse: { design: string; scores: readonly number[]; usdPerCell?: number }
  }
  /** Agreement with the tier above. Omit on the top tier. */
  next?: {
    tier: string
    /** Designs that fix which end of this tier's score predicts the next tier's; at least 3. */
    calibration: readonly SearchTierDesignScores[]
    /** Designs promoted at random, so their next-tier scores are not selected on this tier's. */
    promoted: readonly SearchTierDesignScores[]
  }
  rules?: SearchTierValidityRules
}

/** Whether a tier's scores can carry a selection. */
export interface SearchTierValidityRecord {
  kind: 'search-tier-validity'
  tier: string
  direction: 'maximize' | 'minimize'
  /** The measured difference between two known-different designs. */
  spread: {
    better: string
    worse: string
    units: number
    /** Improvement of the better design in the objective's direction. */
    delta: number
    low: number
    high: number
    confidence: number
    method: string
    /** The paired decision promotes the better design over the worse. */
    shown: boolean
    /** The dearer design's dollars per cell over the cheaper's; null when either is unknown. */
    costRatio: number | null
    /** Whether `costRatio` is within `maxCostRatio`; null when that rule is off. */
    equalCost: boolean | null
  }
  /** Rank agreement with the tier above; null on the top tier. */
  rankAgreement: {
    nextTier: string
    calibration: number
    promoted: number
    minPromoted: number
    statistic: MeasureOutcomeValidity['statistic']
    estimate: number | null
    low: number | null
    high: number | null
    pValue: number | null
    qValue: number | null
    label: MeasureOutcomeValidity['label']
    reason: MeasureOutcomeValidity['reason']
    /** Which end of this tier's score predicts the better next-tier score. */
    predicts: 'higher' | 'lower' | null
    /** Digest of the sealed validity plan the agreement ran under. */
    planDigest: string
  } | null
  valid: boolean
  /** Why the record is not valid; empty when it is. */
  reasons: string[]
}

const TIER_SCORE = 'tier-score'
const NEXT_TIER_SCORE = 'next-tier-score'

/**
 * Measure a tier's validity: the spread between two known-different designs
 * by the paired decision, and the rank agreement with the tier above by a
 * sealed measure validity study. The calibration designs sit before the
 * study's cut and fix the direction; the randomly promoted designs sit after
 * it and are the test, one independent unit each.
 */
export async function measureSearchTierValidity(
  input: SearchTierValidityInput,
): Promise<SearchTierValidityRecord> {
  const rules = input.rules ?? {}
  const confidence = rules.confidence ?? 0.95
  const minPromoted = rules.minPromoted ?? 30
  const maximize = input.direction === 'maximize'
  const { better, worse } = input.spread
  if (better.scores.length !== worse.scores.length || better.scores.length === 0) {
    throw new ValidationError(
      `measureSearchTierValidity: the two designs of the spread need scores on the same units, got ${better.scores.length} and ${worse.scores.length}`,
    )
  }
  // `after - before` is the better design's improvement in either direction.
  const decision = decidePairedPromotion(
    [...(maximize ? worse.scores : better.scores)],
    [...(maximize ? better.scores : worse.scores)],
    { confidence, threshold: 0, ...(rules.seed === undefined ? {} : { seed: rules.seed }) },
  )
  const costs = [better.usdPerCell, worse.usdPerCell]
  const costRatio = costs.every((cost): cost is number => cost !== undefined && cost > 0)
    ? Math.max(...costs) / Math.min(...costs)
    : null
  const equalCost =
    rules.maxCostRatio === undefined ? null : costRatio !== null && costRatio <= rules.maxCostRatio
  const reasons: string[] = []
  if (!decision.promote) {
    reasons.push(
      `the tier does not separate ${better.design} from ${worse.design}: its interval [${round(decision.low)}, ${round(decision.high)}] on ${decision.n} units does not clear 0`,
    )
  }
  if (equalCost === false) {
    reasons.push(
      costRatio === null
        ? 'the two designs of the spread have no dollars per cell, so equal cost is not shown'
        : `the two designs of the spread cost ${round(costRatio)} times apart per cell, above ${rules.maxCostRatio}`,
    )
  }
  let rankAgreement: SearchTierValidityRecord['rankAgreement'] = null
  if (input.next) {
    const { calibration, promoted } = input.next
    const names = [...calibration, ...promoted].map((entry) => entry.design)
    if (new Set(names).size !== names.length) {
      throw new ValidationError(
        'measureSearchTierValidity: a design appears twice among the calibration and promoted designs',
      )
    }
    const sealed = sealMeasureValidityPlan({
      id: `search-tier-validity:${input.tier}:${input.next.tier}`,
      cut: 1,
      level: rules.level ?? 0.05,
      outcomes: [
        {
          id: NEXT_TIER_SCORE,
          direction: maximize ? 'higher-is-better' : 'lower-is-better',
          kind: 'continuous',
        },
      ],
      measures: [{ id: TIER_SCORE }],
      minJoined: Math.max(3, minPromoted),
      minUnits: Math.max(2, minPromoted),
      minMinority: 1,
      confidence,
      ...(rules.resamples === undefined ? {} : { resamples: rules.resamples }),
      ...(rules.seed === undefined ? {} : { seed: rules.seed }),
    })
    const outcomes = new InMemoryOutcomeStore()
    const changes: MeasuredChange[] = []
    // The study's cut is positional: calibration designs before it, promoted after.
    for (const [at, group] of [calibration, promoted].entries()) {
      for (const entry of group) {
        changes.push({
          id: entry.design,
          at,
          unit: entry.design,
          measures: { [TIER_SCORE]: entry.score },
        })
        await outcomes.append({
          runId: entry.design,
          capturedAt: at,
          metrics: { [NEXT_TIER_SCORE]: entry.nextScore },
        })
      }
    }
    const study = await measureValidityStudy({ plan: sealed, changes, outcomes })
    const pair = study.pairs[0]!
    const association = pair.postCut.association
    rankAgreement = {
      nextTier: input.next.tier,
      calibration: calibration.length,
      promoted: promoted.length,
      minPromoted,
      statistic: pair.statistic,
      estimate: association?.estimate ?? null,
      low: association?.low ?? null,
      high: association?.high ?? null,
      pValue: association?.pValue ?? null,
      qValue: pair.postCut.qValue,
      label: pair.label,
      reason: pair.reason,
      predicts: pair.direction,
      planDigest: study.planDigest,
    }
    const expected = maximize ? 'higher' : 'lower'
    if (pair.label !== 'predicts') {
      reasons.push(
        `the tier's rank does not predict tier ${input.next.tier} on ${promoted.length} promoted designs: ${pair.label}${pair.reason ? ` (${pair.reason})` : ''}`,
      )
    } else if (pair.direction !== expected) {
      reasons.push(
        `the ${pair.direction} end of the tier's score predicts the better score on tier ${input.next.tier}: the tiers rank designs in opposite orders`,
      )
    }
  }
  return {
    kind: 'search-tier-validity',
    tier: input.tier,
    direction: input.direction,
    spread: {
      better: better.design,
      worse: worse.design,
      units: decision.n,
      delta: decision.delta,
      low: decision.low,
      high: decision.high,
      confidence,
      method: decision.method,
      shown: decision.promote,
      costRatio,
      equalCost,
    },
    rankAgreement,
    valid: reasons.length === 0,
    reasons,
  }
}

// ── Input resolution ─────────────────────────────────────────────────

function resolveInput(input: SearchPlanInput): SearchPlanResolvedInput {
  const owner = 'planSearch'
  integer(owner, 'designs', input.designs, 1)
  if (input.tiers.length === 0) throw new ValidationError(`${owner}: at least one tier`)
  if (new Set(input.tiers.map((tier) => tier.id)).size !== input.tiers.length) {
    throw new ValidationError(`${owner}: tier ids must be unique`)
  }
  const tierIds = new Set(input.tiers.map((tier) => tier.id))
  input.rungs.forEach((rung, index) => {
    integer(owner, `rungs[${index}].units`, rung.units, 1)
    if (!tierIds.has(rung.tier)) {
      throw new ValidationError(`${owner}: rung ${index} names unknown tier ${rung.tier}`)
    }
  })
  if (!tierIds.has(input.claim.tier)) {
    throw new ValidationError(`${owner}: the claim names unknown tier ${input.claim.tier}`)
  }
  const eta = input.eta ?? 3
  integer(owner, 'eta', eta, 2)
  const trainUnits = input.trainUnits ?? 0
  integer(owner, 'trainUnits', trainUnits, 0)
  const randomPromotions = [...(input.randomPromotions ?? [])]
  const transitions = Math.max(0, input.rungs.length - 1)
  if (randomPromotions.length > transitions) {
    throw new ValidationError(
      `${owner}: ${randomPromotions.length} random promotions for ${transitions} rung transitions`,
    )
  }
  randomPromotions.forEach((count, index) => {
    integer(owner, `randomPromotions[${index}]`, count, 0)
  })
  integer(owner, 'claim.testUnits', input.claim.testUnits, 0)
  const finalists = input.claim.finalists ?? SEARCH_CLAIM_MAX_FINALISTS
  integer(owner, 'claim.finalists', finalists, 1)
  if (finalists > SEARCH_CLAIM_MAX_FINALISTS) {
    throw new ValidationError(
      `${owner}: a claim tests at most ${SEARCH_CLAIM_MAX_FINALISTS} finalists, got ${finalists}`,
    )
  }
  if (input.rungs.length === 0 && input.designs > finalists) {
    throw new ValidationError(
      `${owner}: with no rung every design goes to test, and the claim tests ${finalists}; ${input.designs} designs need a rung to choose among them`,
    )
  }
  const minimumEffect = input.claim.minimumEffect ?? null
  if (minimumEffect !== null) positive(owner, 'claim.minimumEffect', minimumEffect)
  const repetitions = input.repetitions ?? 1
  integer(owner, 'repetitions', repetitions, 1)
  let outcome: SearchPlanResolvedInput['outcome']
  if (input.outcome.kind === 'binary') {
    const scale = input.outcome.scale ?? 1
    positive(owner, 'outcome.scale', scale)
    const { rootPassRate } = input.outcome
    if (!Number.isFinite(rootPassRate) || rootPassRate < 0 || rootPassRate > 1) {
      throw new ValidationError(`${owner}: outcome.rootPassRate must be in [0, 1]`)
    }
    outcome = { kind: 'binary', scale, rootPassRate }
  } else {
    outcome = { kind: 'continuous' }
  }
  let noise: SearchPlanResolvedInput['noise'] = null
  if (input.noise) {
    nonNegative(owner, 'noise.pairedVariance', input.noise.pairedVariance)
    const measuredAt = input.noise.repetitions ?? repetitions
    integer(owner, 'noise.repetitions', measuredAt, 1)
    noise = {
      source: input.noise.source,
      pairedVariance: input.noise.pairedVariance,
      units: input.noise.units ?? null,
      repetitions: measuredAt,
      ledger: input.noise.ledger ?? null,
    }
  }
  const optional = (name: string, value: number | null | undefined, strict = false) => {
    if (value === undefined || value === null) return null
    if (strict) positive(owner, name, value)
    else nonNegative(owner, name, value)
    return value
  }
  const tiers = input.tiers.map((tier) => ({
    id: tier.id,
    cellCap: {
      tokens: optional(`tier ${tier.id} cellCap.tokens`, tier.cellCap?.tokens),
      listUsd: optional(`tier ${tier.id} cellCap.listUsd`, tier.cellCap?.listUsd),
    },
    rate: {
      lane: tier.rate.lane,
      cellsPerDay: optional(`tier ${tier.id} rate.cellsPerDay`, tier.rate.cellsPerDay, true),
      tokensPerCell: optional(`tier ${tier.id} rate.tokensPerCell`, tier.rate.tokensPerCell),
      listUsdPerCell: optional(`tier ${tier.id} rate.listUsdPerCell`, tier.rate.listUsdPerCell),
      seatPercentPerCell: optional(
        `tier ${tier.id} rate.seatPercentPerCell`,
        tier.rate.seatPercentPerCell,
      ),
      source: tier.rate.source,
    },
    infrastructureUsdPerCell: optional(
      `tier ${tier.id} infrastructureUsdPerCell`,
      tier.infrastructureUsdPerCell,
    ),
    validity: tier.validity ?? null,
  }))
  const settings: SearchPlanSettings = { ...SEARCH_PLAN_DEFAULTS }
  for (const [key, value] of Object.entries(input.settings ?? {})) {
    if (value !== undefined) (settings as unknown as Record<string, unknown>)[key] = value
  }
  integer(owner, 'settings.screenSimulations', settings.screenSimulations, 1)
  if (settings.onUnresolvable !== 'estimate' && settings.onUnresolvable !== 'refuse') {
    throw new ValidationError(`${owner}: settings.onUnresolvable must be estimate or refuse`)
  }
  if (!Number.isSafeInteger(input.seed)) {
    throw new ValidationError(`${owner}: seed must be a safe integer`)
  }
  if (input.check) nonNegative(owner, 'check.hostMinutesPerCell', input.check.hostMinutesPerCell)
  if (input.unusedTaskUnits !== undefined) {
    integer(owner, 'unusedTaskUnits', input.unusedTaskUnits, 0)
  }
  return {
    designs: input.designs,
    tiers,
    rungs: input.rungs.map((rung) => ({ tier: rung.tier, units: rung.units })),
    eta,
    trainUnits,
    randomPromotions,
    claim: {
      tier: input.claim.tier,
      testUnits: input.claim.testUnits,
      finalists,
      minimumEffect,
    },
    repetitions,
    outcome,
    noise,
    infrastructure: {
      usdPerCell: optional('infrastructure.usdPerCell', input.infrastructure?.usdPerCell),
      balanceUsd: optional('infrastructure.balanceUsd', input.infrastructure?.balanceUsd),
    },
    check: input.check
      ? { hostMinutesPerCell: input.check.hostMinutesPerCell, sharedHost: input.check.sharedHost }
      : null,
    unusedTaskUnits: input.unusedTaskUnits ?? null,
    limits: {
      days: optional('limits.days', input.limits?.days, true),
      listUsd: optional('limits.listUsd', input.limits?.listUsd, true),
      seatPercent: optional('limits.seatPercent', input.limits?.seatPercent, true),
    },
    settings,
    seed: input.seed,
  }
}

function integer(owner: string, name: string, value: number, least: number): void {
  if (!Number.isSafeInteger(value) || value < least) {
    throw new ValidationError(
      `${owner}: ${name} must be an integer of at least ${least}, got ${value}`,
    )
  }
}

function positive(owner: string, name: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new ValidationError(`${owner}: ${name} must be finite and positive, got ${value}`)
  }
}

function nonNegative(owner: string, name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new ValidationError(`${owner}: ${name} must be finite and not negative, got ${value}`)
  }
}

function round(value: number): number {
  return Math.round(value * 1e4) / 1e4
}
