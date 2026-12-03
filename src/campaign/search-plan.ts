/**
 * The plan of a search: what it will cost and what it can resolve, stated
 * before its first cell, and compared with the ledger when it closes.
 *
 * `planSearch` is arithmetic over stated inputs: the number of designs, the
 * tiers and their per-cell caps, each lane's measured rate, the reduction
 * factor, the units and tasks each rung adds, the test units, the repetitions,
 * the claim's minimum effect, a noise record, the infrastructure dollars
 * against a balance, and the unused task units. It returns the cells of every
 * rung, the days, seat percent, list dollars and infrastructure dollars they
 * take, how many designs the stated limits admit with cells of their own, the
 * effect the claim resolves at the claim's target power, and the probability
 * that the truly best design survives the screen. A figure a lane has not
 * measured is `null` with a count of the cells it leaves out: unknown, never
 * zero.
 *
 * Every cell count is given three ways. The expected count is a seeded
 * simulation of the allocator's own rule, which has no barrier: a design
 * advances the moment it ranks in the top 1/eta of the designs that have
 * finished its rung so far. The barrier count ranks a rung once every design
 * of it has finished, which is the count a hand sizing uses. The upper count
 * holds no design back, which is the most the rule can allocate. Stated limits
 * are held against the expected count and the infrastructure balance against
 * the upper count, because nothing else stops that spend.
 *
 * The power is the claim's own (`searchClaimPower`, which simulates the paired
 * decision through `pairedPromotionPower`), so a plan and the claim it plans
 * for cannot disagree about what a test split resolves. The plan also states
 * what the claim does with a test that cannot reach its target power: the
 * search kernel runs no test cell and closes `test-cannot-resolve`.
 *
 * `SearchRecorder.open` stores the plan as the `search-plan` artifact of the
 * `search-opened` header and refuses a plan whose verdict is `refused` before
 * anything is appended or reserved. `SearchRecorder.close` stores
 * `searchPlanReport`, the plan against the realized ledger, as the
 * `search-plan-report` artifact of `search-closed`.
 */

import { LimitExceededError, ValidationError } from '../errors'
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
import type { SearchAllocationSchedule, SearchAllocator } from './allocation'
import { searchPosterior } from './estimate-node'
import { type NoiseFloorRecord, noiseFloorDifference } from './noise-floor'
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
  SearchOpenedEvent,
  SearchSourceRef,
} from './search-ledger-types'
import {
  DEFAULT_SEARCH_CLAIM_MAX_FINALISTS,
  resolveSearchClaimForm,
} from './search-ledger-constraints'
import type { SearchStateView } from './search-state'

/** Role of the plan artifact on a `search-opened` header. */
export const SEARCH_PLAN_ROLE = 'search-plan'
/** Role of the planned-against-realized artifact on `search-closed`. */
export const SEARCH_PLAN_REPORT_ROLE = 'search-plan-report'

const MS_PER_DAY = 86_400_000
const BISECTION_STEPS = 7
const LIMIT_TOLERANCE = 1e-9
const UNITS_LADDER_FACTOR = 1.1
const UNITS_LADDER_STEPS = 16
const RANGE_COVERAGE = 0.95

/**
 * Every rule a plan's numbers depend on. Its digest is the plan's revision;
 * change a value here whenever the arithmetic changes, so the revision moves
 * with it.
 */
const PLAN_DEFINITION = {
  name: 'tangle.search-plan.2026-12b',
  designs: {
    expected:
      'the mean, over the seeded screens, of the designs measured at each rung when designs finish one at a time in a random order: a design advances from rung k the moment it ranks in the top floor(n / eta) of the n nodes that have finished rung k, the root included, and a design that was once in the top stays advanced',
    range: `the central ${RANGE_COVERAGE} of those simulated counts`,
    barrier:
      'd_0 designs enter rung 0 and d_{k+1} = min(d_k, floor((d_k + 1) / eta)) enter rung k + 1: every design of a rung finished before the rank and the root took no slot',
    upper: 'every design enters every rung: the allocator can advance each one',
  },
  cells: {
    root: 'the root on every rung task of a tier, plus the feedback tasks on the first tier',
    rung: 'the designs of rung k on the tasks rung k adds',
    randomPromotion:
      'r = min(r_k, floor(d_k - d_{k+1})) stated designs outside the top, plus the random-promotion share of the d_k - d_{k+1} - r others, on the tasks rung k + 1 adds; never pooled into the survivors; none at the upper count, where every design enters every rung',
    feedback: 'every design on the feedback tasks',
    claim:
      'the root and the finalists the claim tests on every test task. The claim may test k finalists, the largest count whose power reaches the target; when no count does, none under the rule `no-test` and 1, as an estimate, under `estimate`; on a screen where c designs on the top rung beat the root it tests min(c, k) and the root, and no cell when c is 0, so the expected count is the mean over the seeded screens and the barrier and upper counts are k and the root. With the rule `test-every`, or with no screen, every planned finalist and the root',
    repetitions: 'every count is multiplied by the repetitions',
  },
  price:
    'cells times the lane measured rate times the attempts per cell; a tier cap prices a figure the lane has not measured; infrastructure is the tier price, else the stated dollars per cell, else box minutes per cell times dollars per box minute; with none the figure is unknown and its cells are counted, never priced at zero',
  days: 'cells over cells per day, summed over every row: a rung follows the rung below it and the claim follows the screen',
  bounds:
    'a stated limit is held against the expected totals and flagged again when only the upper totals exceed it; the infrastructure balance is held against the upper totals; a cell limit caps the upper totals at that many cells of the dearest tier',
  ownCells:
    'the largest number of designs, at most the proposed number, whose expected totals stay within every stated limit and whose upper infrastructure dollars stay within the balance, each rung keeping the simulated share of designs',
  variance:
    'a noise record measured at fewer repetitions than planned is not reduced, and one measured at more is scaled up by the ratio; without a record a binary outcome assumes independent arms at the root pass rate; a noise floor gives the within-run paired variance, and a minimum effect under its difference at the test units is flagged under-noise-floor',
  claim: {
    estimator:
      'binary when the outcome is pass or fail, every unit holds one task and the repetitions are 1; otherwise continuous',
    power: 'searchClaimPower at the claim minimumEffect, for each finalist count down to 1',
    resolvableEffect: `the smallest effect of a ${BISECTION_STEPS}-step bisection whose simulated power reaches the claim target, from 0 to the scale (binary) or to max(8 sd / sqrt(units), 6 sd) (continuous)`,
    unitsByNormalApproximation:
      'mcnemarRequiredN (binary) or requiredPairedSampleSize (continuous) at the finalist count alpha: a lower bound',
    unitsForMinimumEffect: `the first count of the ladder n, ${UNITS_LADDER_FACTOR} n, ... (${UNITS_LADDER_STEPS} steps from the normal approximation, none above settings.sizingMaxUnits) at which searchClaimPower reaches the target`,
  },
  screen: {
    arrangement:
      'the best design leads every other design and the root by the minimum effect; the others equal the root; it arrives at a random place in the order',
    continuous:
      'each arm adds a normal draw per rung with variance units times half the paired variance',
    binary:
      'a share of units is open, where each arm passes independently at the root pass rate and the best at a rate lifted to give the effect; every arm agrees on the rest',
    rank: 'cumulative score, ties to the earlier node and the root first; a finalist reaches the top rung, beats the root there and has fewer than the finalist count of designs above it; the claim runs its test when some design on the top rung beats the root',
    counts:
      'without a stated lead or variance the counts come from equal arms with a continuous score',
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
  /** Minutes a cell holds its box, priced at `infrastructure.usdPerBoxMinute`. */
  boxMinutesPerCell: number | null
  source:
    | { kind: 'supplied' }
    | { kind: 'ledger'; searchId: string; headHash: SearchLedgerHash | null; cells: number }
}

/**
 * A cell size: the lane that runs it and the per-cell caps it enforces. A
 * rung on a tier other than the claim's is planning only: the allocator
 * places every cell through the executor and records its lane, and no
 * allocator yet assigns a rung to a cell size.
 */
export interface SearchPlanTier {
  id: string
  /** Caps the tier enforces on one cell. A cap prices a figure the lane has not measured. */
  cellCap?: { tokens?: number; listUsd?: number }
  rate: SearchPlanRate
  /** Lanes beside the rate's lane that run this tier's cells at the same
   * size, such as the lanes a search's task units are blocked on. Its cells
   * on any of them are as planned. Default none. */
  lanes?: readonly string[]
  /** Overrides the plan's infrastructure price for cells of this tier. */
  infrastructureUsdPerCell?: number
  validity?: SearchTierValidityRecord
}

/** One rung of the screen. */
export interface SearchPlanRung {
  tier: string
  /** Units a design runs at this rung that it has not run on an earlier one. */
  units: number
  /** Tasks those units hold. Default: one task a unit. */
  tasks?: number
}

/** `binary` is pass or fail per unit, scored 0 or `scale` (default 1). */
export type SearchPlanOutcome =
  | { kind: 'binary'; scale?: number; rootPassRate: number }
  | { kind: 'continuous' }

/** The variance of one design's per-unit improvement over the root. */
export interface SearchPlanNoise {
  /** `noise-floor`: one design run against itself. `pilot`: an earlier
   * search's pooled variance on its ranked split. `assumed`: stated without a record. */
  source: 'noise-floor' | 'pilot' | 'assumed'
  pairedVariance: number
  /** Units the variance was measured on, when known. */
  units?: number | null
  /** Repetitions per unit it was measured at. Default: the planned repetitions. */
  repetitions?: number
  ledger?: { searchId: string; headHash: SearchLedgerHash | null }
  /** From a noise floor: the smallest mean difference over `units` test units
   * that is more than the path's noise (`noiseFloorDifference`), which a
   * run-level offset keeps from falling as units grow. A claim whose minimum
   * effect is under it is flagged `under-noise-floor`. */
  floor?: { difference: number; units: number }
}

/** Stated limits. An absent limit is unlimited. */
export interface SearchPlanLimits {
  days?: number
  listUsd?: number
  seatPercent?: number
  /** The most cells the search may allocate. A search's header enforces its
   * own (`budget.maxCells`), so this limit also caps the upper totals. */
  cells?: number
  /** The most nodes the search may register, the root included. */
  nodes?: number
}

export interface SearchPlanSettings {
  /** Refuse a plan whose upper infrastructure dollars exceed the stated
   * balance, or cannot be shown to fit it because a cell has no
   * infrastructure price. Default true. */
  refuseOverBalance: boolean
  /** Refuse a plan whose claim cannot reach its target power at any
   * finalist count, or cannot be shown to. Default false: the plan is
   * admitted with a flag saying what the claim will do. */
  refuseUnresolvable: boolean
  /** Refuse a plan that selects on a tier, other than the claim's, without a
   * validity record that covers it. Default false. */
  refuseUnvalidatedSelection: boolean
  /** Refuse a plan whose expected totals exceed a stated limit, or cannot be
   * shown to fit it because a cell has no rate. Default false. */
  refuseUnaffordable: boolean
  /** Refuse a plan that needs more task units than are unused. Default false. */
  refusePoolShortfall: boolean
  /** Refuse a plan whose per-cell check runs on a shared host. Default true. */
  refuseSharedCheckHost: boolean
  /** Fewest randomly promoted designs a tier's rank agreement must rest on. Default 30. */
  tierMinPromoted: number
  /** Simulated screens behind the rung counts and the survival probability. Default 2000. */
  screenSimulations: number
  /** The largest test-unit count the plan simulates when it sizes the claim
   * (`unitsForMinimumEffect`). A continuous claim simulates its bootstrap at
   * every count, which takes minutes at tens of thousands of units; a larger
   * count is left to the normal approximation. Default null: no bound. */
  sizingMaxUnits: number | null
}

export const SEARCH_PLAN_DEFAULTS: SearchPlanSettings = {
  refuseOverBalance: true,
  refuseUnresolvable: false,
  refuseUnvalidatedSelection: false,
  refuseUnaffordable: false,
  refusePoolShortfall: false,
  refuseSharedCheckHost: true,
  tierMinPromoted: 30,
  screenSimulations: 2000,
  sizingMaxUnits: null,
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
  /** Tasks those units hold. Default: one task a unit. */
  trainTasks?: number
  /** Designs outside the top promoted at random from rung k to rung k + 1,
   * so the next tier's agreement with this one can be measured. Planning
   * only: the kernel's allocators promote at random only by a share
   * (`randomPromotionShare`), so a search that runs on the kernel allocates
   * none of these cells. Default none. */
  randomPromotions?: readonly number[]
  /** Share of a rung's designs outside the top measured one rung further, as
   * `asha({ randomPromotion })` draws them. Default 0. */
  randomPromotionShare?: number
  claim: {
    tier: string
    /** Independent test units; 0 when the search has no test split. */
    testUnits: number
    /** Tasks those units hold. Default: one task a unit. */
    testTasks?: number
    /** The most finalists the claim may test: it tests the largest count, at
     * most this, whose power reaches the target. Default
     * `DEFAULT_SEARCH_CLAIM_MAX_FINALISTS`, the claim form's own default. The
     * plan describes the claim; it does not set it: at a search's opening it
     * is the header's `claimForm.maxFinalists`. */
    finalists?: number
    /** The improvement the claim must resolve, in the metric's units. */
    minimumEffect?: number
    /** What the claim does when no finalist count reaches the target power,
     * as the header's `claimForm.onUnresolvable` sets it. `no-test` (the
     * form's `refuse`, the default here) runs no test cell and closes
     * `test-cannot-resolve`. `estimate` tests one finalist against the root
     * and reports the effect with an interval, deciding nothing. Under both a
     * count that reaches the target is tested and decides. `test-every` is a
     * comparison run outside the search kernel: every planned finalist is
     * tested whatever its power, and the comparison is an estimate unless all
     * of them reach the target. */
    underpowered?: 'no-test' | 'estimate' | 'test-every'
    /** Why the claim will not run at all, when the search's shape rules it out. */
    notRun?: string
  }
  /** Repeats of every cell. Default 1. */
  repetitions?: number
  /** Attempts a cell is priced at. The kernel retries an environment error, so
   * a cell can cost several; a rate read from an earlier ledger already
   * averages that search's retries. Default 1. */
  attemptsPerCell?: number
  outcome: SearchPlanOutcome
  noise?: SearchPlanNoise
  /** Dollars a cell costs outside the model, such as its sandbox, and the
   * balance they draw on, read when the search opens. `usdPerBoxMinute`
   * prices a lane's measured box minutes, and is what a closed ledger's
   * recorded box minutes are valued at. */
  infrastructure?: { usdPerCell?: number; usdPerBoxMinute?: number; balanceUsd?: number }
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
    lanes: string[]
    infrastructureUsdPerCell: number | null
    validity: SearchTierValidityRecord | null
  }>
  rungs: Array<{ tier: string; units: number; tasks: number }>
  eta: number
  trainUnits: number
  trainTasks: number
  randomPromotions: number[]
  randomPromotionShare: number
  claim: {
    tier: string
    testUnits: number
    testTasks: number
    finalists: number
    minimumEffect: number | null
    underpowered: 'no-test' | 'estimate' | 'test-every'
    notRun: string | null
  }
  repetitions: number
  attemptsPerCell: number
  outcome: { kind: 'binary'; scale: number; rootPassRate: number } | { kind: 'continuous' }
  noise: {
    source: SearchPlanNoise['source']
    pairedVariance: number
    units: number | null
    repetitions: number
    ledger: { searchId: string; headHash: SearchLedgerHash | null } | null
    floor: { difference: number; units: number } | null
  } | null
  infrastructure: {
    usdPerCell: number | null
    usdPerBoxMinute: number | null
    balanceUsd: number | null
  }
  check: { hostMinutesPerCell: number; sharedHost: boolean } | null
  unusedTaskUnits: number | null
  limits: {
    days: number | null
    listUsd: number | null
    seatPercent: number | null
    cells: number | null
    nodes: number | null
  }
  settings: SearchPlanSettings
  seed: number
}

export type SearchPlanStage = 'root' | 'rung' | 'random-promotion' | 'feedback' | 'claim'

/** The cells of one stage on one tier, priced at the expected count. */
export interface SearchPlanRow {
  id: string
  stage: SearchPlanStage
  /** The rung the cells belong to; null off the screen. */
  rung: number | null
  tier: string
  lane: string
  /** Nodes that run the cells, as expected: designs, and the root where it runs. */
  designs: number
  units: number
  tasks: number
  /** `designs × tasks × repetitions`, as expected. */
  cells: number
  /** The central 95 percent of the simulated designs; equal where the count is exact. */
  range: { low: number; high: number }
  /** The row with every design of a rung finished before its rank. */
  barrier: { designs: number; cells: number }
  /** The row with no design held back: the most the allocator can allocate. */
  upper: { designs: number; cells: number }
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

/** Totals of one count of the cells. Each figure sums the rows that know it; null when none does. */
export interface SearchPlanFigures {
  cells: number
  tokens: number | null
  listUsd: number | null
  seatPercent: number | null
  infrastructureUsd: number | null
  /** Every row's days added up: a rung follows the rung below it. */
  days: number | null
  checkHostMinutes: number | null
}

/** The expected totals, with the same totals at the barrier and the upper count. */
export interface SearchPlanTotals extends SearchPlanFigures {
  /** Expected cells each figure leaves out because their rate is unmeasured. */
  unknownCells: {
    tokens: number
    listUsd: number
    seatPercent: number
    infrastructureUsd: number
    days: number
  }
  barrier: SearchPlanFigures
  /** Capped at `limits.cells` cells of the dearest tier when that limit is stated. */
  upper: SearchPlanFigures
}

type KnownClaimPower = Extract<SearchClaimPower, { adequate: boolean }>

/** What the test split resolves when the family-wise confidence is divided among `finalists`. */
export interface SearchPlanResolutionAt {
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
  /** Test units at which the claim's simulated power reaches the target at
   * the minimum effect; null when the ladder from the approximation finds
   * none, or a count on it is above `settings.sizingMaxUnits`. */
  unitsForMinimumEffect: number | null
  /** The same by a normal approximation, which undersizes the claim's
   * decision: a lower bound. Null when no count resolves it. */
  unitsByNormalApproximation: number | null
}

/** What the plan's test split can resolve, and what the claim does with it. */
export type SearchPlanResolution =
  /** The search makes no claim. */
  | { status: 'none'; reason: string }
  /** The claim's power cannot be computed. */
  | { status: 'unknown'; reason: string }
  | {
      status: 'planned'
      /** `run`: a finalist count reaches the target power and the claim
       * tests it. `test-cannot-resolve`: none does and, by the kernel's rule,
       * no test cell runs. `estimate`: none does and the comparison runs
       * anyway, as an estimate with an interval. */
      test: 'run' | 'test-cannot-resolve' | 'estimate'
      testUnits: number
      /** The most finalists the claim may test. */
      finalists: number
      /** The largest finalist count, at most `finalists`, whose power reaches
       * the target; null when none does. */
      adequateFinalists: number | null
      /** The most finalists the claim tests: the claim row's upper count is
       * these and the root. Under the kernel's rule it tests fewer when fewer
       * designs on the top rung beat the root, and none when none does. */
      tested: number
      minimumEffect: number
      targetPower: number
      estimator: SearchClaimEstimator
      /** Per-unit variance of an improvement over the root at the planned repetitions. */
      variance: { value: number; source: SearchPlanNoise['source'] }
      /** The claim's power check at `finalists`. */
      power: KnownClaimPower
      /** At `finalists`. */
      resolvableEffect: number | null
      /** `finalists` first, then every smaller count. */
      byFinalists: SearchPlanResolutionAt[]
    }

/** A simulated probability with its Monte Carlo error and Wilson 95% interval. */
export interface SearchPlanProportion {
  probability: number
  standardError: number
  low: number
  high: number
}

export type SearchPlanScreen =
  /** The plan has no rung, so nothing is screened. */
  | { status: 'none'; reason: string }
  | { status: 'unknown'; reason: string }
  | {
      status: 'simulated'
      /** The lead of the best design over every other design and the root. */
      effect: number
      variance: number
      model: 'binary' | 'continuous'
      simulations: number
      seed: number
      /** The best design is measured on every unit. */
      reachesTopRung: SearchPlanProportion
      /** It also beats the root there and ranks within the most finalists the
       * claim may test; null without a test split. */
      ranksInFinalists: SearchPlanProportion | null
      /** It goes to test: it ranks within the count the claim tests, which is
       * none when the claim runs no test; null without a test split. */
      goesToTest: SearchPlanProportion | null
      /** The claim runs its test: it tests a finalist and, under the kernel's
       * rule, some design on the top rung beats the root; null without a
       * test split. */
      testRuns: SearchPlanProportion | null
      /** Probability the best design is measured at each rung; the first is 1. */
      byRung: number[]
    }

export type SearchPlanFlagCode =
  | 'unaffordable'
  | 'limit-unchecked'
  | 'over-balance'
  | 'balance-unchecked'
  | 'balance-unknown'
  | 'cannot-resolve'
  | 'selection-on-unvalidated-tier'
  | 'pool-shortfall'
  | 'check-on-shared-host'
  | 'unmetered'
  | 'planning-only'
  | 'noise-not-measured'
  | 'under-noise-floor'
  | 'contrasts-unplanned'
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
  /** Expected designs through the rungs, rounded (`rung-k` drops those that
   * do not enter rung k + 1), to the finalists; random promotions are partitions. */
  funnel: ExperimentFunnel
  rows: SearchPlanRow[]
  pricing: SearchPlanTierPrice[]
  totals: SearchPlanTotals
  designs: {
    proposed: number
    /** Designs the stated limits and balance admit with rung 0 cells of their own. */
    withOwnCells: number
    /** Designs measured on every rung unit, as expected. */
    reachTopRung: number
    /** The most finalists the claim may test among them. */
    finalists: number
  }
  /** Fresh task units the search needs against the unused units stated. */
  pool: { needed: number; unused: number | null }
  claim: SearchPlanResolution
  screen: SearchPlanScreen
  flags: SearchPlanFlag[]
  verdict: { status: 'admitted' | 'refused'; refusals: string[] }
}

const LIMIT_FLAGS: ReadonlySet<SearchPlanFlagCode> = new Set([
  'unaffordable',
  'limit-unchecked',
  'over-balance',
  'balance-unchecked',
  'pool-shortfall',
  'check-on-shared-host',
])

/**
 * A plan a limit refuses: the infrastructure balance, a stated limit, the task
 * pool or a shared check host. `SearchRecorder.open` throws it before
 * appending or reserving anything.
 */
export class SearchPlanRefusedError extends LimitExceededError {
  readonly plan: SearchPlan

  constructor(plan: SearchPlan) {
    super(`the search plan is refused: ${plan.verdict.refusals.join('; ')}`)
    this.plan = plan
  }
}

/**
 * A plan whose design a setting refuses and no limit does: a claim that cannot
 * resolve its minimum effect, or selection on a tier nothing validates.
 */
export class SearchPlanUnsoundError extends ValidationError {
  readonly plan: SearchPlan

  constructor(plan: SearchPlan) {
    super(`the search plan is refused: ${plan.verdict.refusals.join('; ')}`)
    this.plan = plan
  }
}

/** The error a refused plan is thrown as; null for an admitted plan. */
export function searchPlanRefusal(
  plan: SearchPlan,
): SearchPlanRefusedError | SearchPlanUnsoundError | null {
  if (plan.verdict.status !== 'refused') return null
  return plan.flags.some((flag) => flag.refuses && LIMIT_FLAGS.has(flag.code))
    ? new SearchPlanRefusedError(plan)
    : new SearchPlanUnsoundError(plan)
}

// ── The plan ─────────────────────────────────────────────────────────

/** Plan a search from stated inputs. Pure and seeded: the same input gives the same plan. */
export function planSearch(input: SearchPlanInput): SearchPlan {
  const resolved = resolveInput(input)
  const { designs, rungs } = resolved
  const pricing = resolved.tiers.map((tier) => tierPrice(resolved, tier.id))
  const variance = plannedVariance(resolved)
  const estimator = planEstimator(resolved)
  const effect = resolved.claim.minimumEffect
  const claimed = resolved.claim.testUnits > 0 && resolved.claim.notRun === null

  // One simulation gives the rung counts and the best design's fate.
  const lead: ScreenLead | null =
    effect !== null && variance !== null
      ? {
          effect,
          variance: variance.value,
          binary:
            estimator.kind === 'binary' && resolved.outcome.kind === 'binary'
              ? { scale: estimator.scale, rootPassRate: resolved.outcome.rootPassRate }
              : null,
        }
      : null
  const simulated =
    rungs.length > 1 || (rungs.length === 1 && lead !== null && claimed)
      ? simulateScreen({
          designs,
          units: rungs.map((rung) => rung.units),
          eta: resolved.eta,
          lead,
          finalists: resolved.claim.finalists,
          simulations: resolved.settings.screenSimulations,
          seed: resolved.seed,
        })
      : null
  const expected = rungs.map((_, rung) =>
    rung === 0 || !simulated ? designs : simulated.measured[rung]!.mean,
  )
  const range = rungs.map((_, rung) =>
    rung === 0 || !simulated
      ? { low: designs, high: designs }
      : { low: simulated.measured[rung]!.low, high: simulated.measured[rung]!.high },
  )
  const barrier = barrierCounts(resolved, designs)
  const reachTopRung = rungs.length === 0 ? designs : expected[expected.length - 1]!
  const finalists = claimed ? Math.min(resolved.claim.finalists, Math.ceil(reachTopRung)) : 0
  const claim = planClaim(resolved, finalists, variance, estimator)
  const tested = claim.status === 'planned' ? claim.tested : 0
  const claimNodes = plannedClaimNodes(resolved, tested, simulated)

  const counted = (perRung: number[], promote: boolean, claimed: number): RowCounts => ({
    designs,
    perRung,
    random: promote ? randomPromotions(resolved, perRung) : perRung.slice(0, -1).map(() => 0),
    claim: claimed,
  })
  const expectedCounts = counted(expected, true, claimNodes.expected)
  const expectedRows = planRows(resolved, pricing, expectedCounts)
  const barrierRows = planRows(resolved, pricing, counted(barrier, true, claimNodes.upper))
  const upperRows = planRows(
    resolved,
    pricing,
    counted(
      rungs.map(() => designs),
      false,
      claimNodes.upper,
    ),
  )
  const bound = (others: readonly PricedRow[], id: string) => {
    const found = others.find((row) => row.id === id)
    return { designs: found?.designs ?? 0, cells: found?.cells ?? 0 }
  }
  const rows: SearchPlanRow[] = expectedRows.map((row) => ({
    ...row,
    range:
      row.stage === 'rung'
        ? range[row.rung!]!
        : row.stage === 'claim'
          ? { low: claimNodes.low, high: claimNodes.high }
          : { low: row.designs, high: row.designs },
    barrier: bound(barrierRows, row.id),
    upper: bound(upperRows, row.id),
  }))
  const expectedTotals = planTotals(expectedRows)
  const totals: SearchPlanTotals = {
    ...expectedTotals.figures,
    unknownCells: expectedTotals.unknownCells,
    barrier: planTotals(barrierRows).figures,
    upper: upperTotals(resolved, pricing, upperRows),
  }

  const screen = planScreen(resolved, { lead, simulated, variance, finalists, tested })
  const shares = expected.map((count) => (designs === 0 ? 0 : count / designs))
  const withOwnCells = admittedDesigns(resolved, pricing, shares, { tested, ...claimNodes })
  // A funnel counts whole designs: the expected counts rounded, never below
  // the finalists and never rising from one rung to the next.
  const whole = expected.map((count) => Math.round(count))
  if (whole.length > 0) whole[whole.length - 1] = Math.max(whole[whole.length - 1]!, finalists)
  for (let rung = whole.length - 2; rung >= 0; rung--) {
    whole[rung] = Math.max(whole[rung]!, whole[rung + 1]!)
  }
  const stages = whole.slice(0, -1).map((entering, rung) => ({
    id: `rung-${rung}`,
    excluded: entering - whole[rung + 1]!,
  }))
  if (claimed) {
    const top = whole.length === 0 ? designs : whole[whole.length - 1]!
    stages.push({ id: 'finalists', excluded: top - finalists })
  }
  const funnel = buildFunnel({
    population: 'designs',
    input: designs,
    stages,
    partitions: expectedCounts.random.flatMap((count, rung) => {
      // Whole designs: an expected share-drawn count is rounded.
      const held = Math.min(Math.round(count), stages[rung]!.excluded)
      return held > 0
        ? [{ id: `random-promotion-${rung + 1}`, from: `rung-${rung}`, count: held }]
        : []
    }),
  })
  const selectionUnits = rungs.reduce((sum, rung) => sum + rung.units, 0)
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
    designs: { proposed: designs, withOwnCells, reachTopRung, finalists },
    pool,
    claim,
    screen,
    flags,
    verdict: { status: refusals.length === 0 ? 'admitted' : 'refused', refusals },
  }
}

/** Designs measured at each rung when every design of a rung finishes before its rank. */
function barrierCounts(input: SearchPlanResolvedInput, designs: number): number[] {
  const perRung: number[] = []
  for (let rung = 0; rung < input.rungs.length; rung++) {
    const entering = rung === 0 ? designs : perRung[rung - 1]!
    perRung.push(rung === 0 ? designs : Math.min(entering, Math.floor((entering + 1) / input.eta)))
  }
  return perRung
}

/**
 * Designs promoted at random from rung k to rung k + 1, given the designs of
 * each rung: the stated count, at most the designs outside the top, plus the
 * random-promotion share of the rest, its expected draw.
 */
function randomPromotions(input: SearchPlanResolvedInput, perRung: readonly number[]): number[] {
  return perRung.slice(0, -1).map((entering, rung) => {
    const outside = Math.max(0, entering - perRung[rung + 1]!)
    const stated = Math.max(0, Math.min(input.randomPromotions[rung] ?? 0, Math.floor(outside)))
    return stated + input.randomPromotionShare * (outside - stated)
  })
}

/**
 * Nodes that run the claim's test cells. The kernel's claim tests the root
 * and min(c, tested) finalists when c designs on the top rung beat the root,
 * and runs no test cell when none does, whether its tests decide or estimate.
 * A comparison run outside the kernel (`test-every`), or a plan with no
 * screen, tests every planned finalist. `upper` is the root and every planned
 * finalist.
 */
function plannedClaimNodes(
  input: SearchPlanResolvedInput,
  tested: number,
  simulated: ScreenSimulation | null,
): { expected: number; low: number; high: number; upper: number } {
  if (tested === 0) return { expected: 0, low: 0, high: 0, upper: 0 }
  const upper = 1 + tested
  if (input.claim.underpowered === 'test-every' || !simulated) {
    return { expected: upper, low: upper, high: upper, upper }
  }
  const screens = simulated.beatRoot.reduce((sum, count) => sum + count, 0)
  const nodes = (count: number) => (count === 0 ? 0 : 1 + Math.min(count, tested))
  let expected = 0
  for (const [candidates, count] of simulated.beatRoot.entries()) {
    expected += (nodes(candidates) * count) / screens
  }
  // The screens sorted by candidates are sorted by nodes too; read the same
  // central range the rung counts give.
  const at = (index: number) => {
    let seen = 0
    for (const [candidates, count] of simulated.beatRoot.entries()) {
      seen += count
      if (index < seen) return nodes(candidates)
    }
    return upper
  }
  const tail = (1 - RANGE_COVERAGE) / 2
  return {
    expected,
    low: at(Math.floor(tail * (screens - 1))),
    high: at(Math.ceil((1 - tail) * (screens - 1))),
    upper,
  }
}

function tierPrice(input: SearchPlanResolvedInput, tierId: string): SearchPlanTierPrice {
  const tier = input.tiers.find((entry) => entry.id === tierId)!
  const priced = (measured: number | null, cap: number | null) =>
    measured !== null
      ? { perCell: measured, basis: 'measured' as const }
      : cap !== null
        ? { perCell: cap, basis: 'cap' as const }
        : { perCell: null, basis: 'unknown' as const }
  const { usdPerCell, usdPerBoxMinute } = input.infrastructure
  const byBoxMinute =
    usdPerBoxMinute !== null && tier.rate.boxMinutesPerCell !== null
      ? usdPerBoxMinute * tier.rate.boxMinutesPerCell
      : null
  return {
    tier: tier.id,
    lane: tier.rate.lane,
    tokens: priced(tier.rate.tokensPerCell, tier.cellCap.tokens),
    listUsd: priced(tier.rate.listUsdPerCell, tier.cellCap.listUsd),
    seatPercentPerCell: tier.rate.seatPercentPerCell,
    infrastructureUsdPerCell: tier.infrastructureUsdPerCell ?? usdPerCell ?? byBoxMinute,
    cellsPerDay: tier.rate.cellsPerDay,
  }
}

/** The nodes of each stage under one way of counting the screen. */
interface RowCounts {
  designs: number
  /** Designs measured at each rung. */
  perRung: number[]
  /** Designs promoted at random from rung k to rung k + 1. */
  random: number[]
  /** Nodes that run the claim's test cells: the root and the finalists tested. */
  claim: number
}

type PricedRow = Omit<SearchPlanRow, 'range' | 'barrier' | 'upper'>

function planRows(
  input: SearchPlanResolvedInput,
  pricing: readonly SearchPlanTierPrice[],
  counts: RowCounts,
): PricedRow[] {
  const reps = input.repetitions
  const attempts = input.attemptsPerCell
  const times = (perCell: number | null, cells: number) =>
    perCell === null ? null : perCell * cells * attempts
  const row = (
    id: string,
    stage: SearchPlanStage,
    rung: number | null,
    tierId: string,
    designs: number,
    size: { units: number; tasks: number },
  ): PricedRow => {
    const price = pricing.find((entry) => entry.tier === tierId)!
    const cells = designs * size.tasks * reps
    return {
      id,
      stage,
      rung,
      tier: tierId,
      lane: price.lane,
      designs,
      units: size.units,
      tasks: size.tasks,
      cells,
      tokens: times(price.tokens.perCell, cells),
      listUsd: times(price.listUsd.perCell, cells),
      seatPercent: times(price.seatPercentPerCell, cells),
      infrastructureUsd: times(price.infrastructureUsdPerCell, cells),
      days: price.cellsPerDay === null ? null : (cells * attempts) / price.cellsPerDay,
      checkHostMinutes:
        input.check === null ? null : input.check.hostMinutesPerCell * cells * attempts,
    }
  }
  const rows: PricedRow[] = []
  const first = input.rungs[0]?.tier ?? input.claim.tier
  const feedback = { units: input.trainUnits, tasks: input.trainTasks }
  const rungTiers = [...new Set(input.rungs.map((rung) => rung.tier))]
  if (rungTiers.length === 0 && input.trainTasks > 0) rungTiers.push(first)
  for (const tierId of rungTiers) {
    const size = { units: 0, tasks: 0 }
    for (const rung of input.rungs) {
      if (rung.tier !== tierId) continue
      size.units += rung.units
      size.tasks += rung.tasks
    }
    if (tierId === first) {
      size.units += feedback.units
      size.tasks += feedback.tasks
    }
    rows.push(
      row(rungTiers.length === 1 ? 'root' : `root:${tierId}`, 'root', null, tierId, 1, size),
    )
  }
  input.rungs.forEach((rung, index) => {
    rows.push(row(`rung-${index}`, 'rung', index, rung.tier, counts.perRung[index]!, rung))
  })
  counts.random.forEach((count, index) => {
    if (count === 0) return
    const next = input.rungs[index + 1]!
    rows.push(
      row(`random-promotion-${index + 1}`, 'random-promotion', index + 1, next.tier, count, next),
    )
  })
  if (input.trainTasks > 0) {
    rows.push(row('feedback', 'feedback', null, first, counts.designs, feedback))
  }
  if (counts.claim > 0) {
    rows.push(
      row('claim', 'claim', null, input.claim.tier, counts.claim, {
        units: input.claim.testUnits,
        tasks: input.claim.testTasks,
      }),
    )
  }
  return rows
}

function planTotals(rows: readonly PricedRow[]): {
  figures: SearchPlanFigures
  unknownCells: SearchPlanTotals['unknownCells']
} {
  const total = (read: (row: PricedRow) => number | null) => {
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
  const days = total((row) => row.days)
  const check = total((row) => row.checkHostMinutes)
  return {
    figures: {
      cells: rows.reduce((sum, row) => sum + row.cells, 0),
      tokens: tokens.sum,
      listUsd: listUsd.sum,
      seatPercent: seatPercent.sum,
      infrastructureUsd: infrastructureUsd.sum,
      days: days.sum,
      checkHostMinutes: check.sum,
    },
    unknownCells: {
      tokens: tokens.unknown,
      listUsd: listUsd.unknown,
      seatPercent: seatPercent.unknown,
      infrastructureUsd: infrastructureUsd.unknown,
      days: days.unknown,
    },
  }
}

/**
 * The upper totals: no design held back. A stated cell limit is enforced by
 * the search, so it caps them at that many cells of the dearest tier in use.
 */
function upperTotals(
  input: SearchPlanResolvedInput,
  pricing: readonly SearchPlanTierPrice[],
  rows: readonly PricedRow[],
): SearchPlanFigures {
  const figures = planTotals(rows).figures
  const cap = input.limits.cells
  if (cap === null || figures.cells <= cap) return figures
  const used = pricing.filter((price) => rows.some((row) => row.tier === price.tier))
  const attempts = input.attemptsPerCell
  const capped = (value: number | null, perCell: (price: SearchPlanTierPrice) => number | null) => {
    if (value === null) return null
    let dearest = 0
    for (const price of used) {
      const each = perCell(price)
      if (each === null) return value
      dearest = Math.max(dearest, each)
    }
    return Math.min(value, dearest * cap * attempts)
  }
  return {
    cells: cap,
    tokens: capped(figures.tokens, (price) => price.tokens.perCell),
    listUsd: capped(figures.listUsd, (price) => price.listUsd.perCell),
    seatPercent: capped(figures.seatPercent, (price) => price.seatPercentPerCell),
    infrastructureUsd: capped(figures.infrastructureUsd, (price) => price.infrastructureUsdPerCell),
    days: capped(figures.days, (price) =>
      price.cellsPerDay === null ? null : 1 / price.cellsPerDay,
    ),
    checkHostMinutes: capped(figures.checkHostMinutes, () =>
      input.check === null ? null : input.check.hostMinutesPerCell,
    ),
  }
}

interface ExceededLimit {
  figure: 'days' | 'listUsd' | 'seatPercent' | 'cells'
  label: string
  limit: number
  expected: number | null
  upper: number | null
  /** The expected total exceeds the limit; otherwise only the upper total does. */
  expectedOver: boolean
}

/** Stated limits and the balance a plan's totals exceed. */
function exceeded(
  input: SearchPlanResolvedInput,
  expected: SearchPlanFigures,
  upper: SearchPlanFigures,
): { limits: ExceededLimit[]; balance: boolean } {
  const over = (value: number | null, limit: number | null): limit is number =>
    value !== null && limit !== null && value > limit * (1 + LIMIT_TOLERANCE)
  const limits: ExceededLimit[] = []
  const labels = {
    days: 'days',
    listUsd: 'list dollars',
    seatPercent: 'percent of a seat window',
    cells: 'cells',
  } as const
  for (const figure of ['days', 'listUsd', 'seatPercent', 'cells'] as const) {
    const limit = input.limits[figure]
    const expectedOver = over(expected[figure], limit)
    if (limit === null || !(expectedOver || over(upper[figure], limit))) continue
    limits.push({
      figure,
      label: labels[figure],
      limit,
      expected: expected[figure],
      upper: upper[figure],
      expectedOver,
    })
  }
  return { limits, balance: over(upper.infrastructureUsd, input.infrastructure.balanceUsd) }
}

/**
 * The largest number of designs whose expected totals stay within every limit
 * and whose upper infrastructure dollars stay within the balance.
 */
function admittedDesigns(
  input: SearchPlanResolvedInput,
  pricing: readonly SearchPlanTierPrice[],
  shares: readonly number[],
  claim: { tested: number; expected: number },
): number {
  const fits = (designs: number) => {
    if (input.limits.nodes !== null && designs + 1 > input.limits.nodes) return false
    // Fewer designs can send no more finalists to test than there are designs.
    const most = claim.tested === 0 || designs === 0 ? 0 : 1 + Math.min(claim.tested, designs)
    const counts = (perRung: number[], promote: boolean, claimed: number): RowCounts => ({
      designs,
      perRung,
      random: promote ? randomPromotions(input, perRung) : perRung.slice(0, -1).map(() => 0),
      claim: claimed,
    })
    const expected = planTotals(
      planRows(
        input,
        pricing,
        counts(
          shares.map((share) => share * designs),
          true,
          Math.min(claim.expected, most),
        ),
      ),
    ).figures
    const upper = upperTotals(
      input,
      pricing,
      planRows(
        input,
        pricing,
        counts(
          shares.map(() => designs),
          false,
          most,
        ),
      ),
    )
    const over = exceeded(input, expected, upper)
    return !over.balance && !over.limits.some((limit) => limit.expectedOver)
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

type PlannedVariance = { value: number; source: SearchPlanNoise['source'] }

function plannedVariance(input: SearchPlanResolvedInput): PlannedVariance | null {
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

/** The claim's estimator: binary only on one task a unit at one repetition, as the claim fixes it. */
function planEstimator(input: SearchPlanResolvedInput): SearchClaimEstimator {
  const oneTaskPerUnit =
    input.rungs.every((rung) => rung.tasks === rung.units) &&
    input.trainTasks === input.trainUnits &&
    input.claim.testTasks === input.claim.testUnits
  return input.outcome.kind === 'binary' && input.repetitions === 1 && oneTaskPerUnit
    ? { kind: 'binary', scale: input.outcome.scale }
    : { kind: 'continuous' }
}

function planClaim(
  input: SearchPlanResolvedInput,
  finalists: number,
  variance: PlannedVariance | null,
  estimator: SearchClaimEstimator,
): SearchPlanResolution {
  const { testUnits, minimumEffect } = input.claim
  if (testUnits === 0) {
    return { status: 'none', reason: 'the search has no test split, so it makes no claim' }
  }
  if (input.claim.notRun !== null) return { status: 'none', reason: input.claim.notRun }
  if (finalists === 0) {
    return { status: 'none', reason: 'no design reaches the top rung, so none goes to test' }
  }
  if (minimumEffect === null) {
    return {
      status: 'unknown',
      reason: 'the claim declares no minimumEffect, so no test split can be shown to resolve it',
    }
  }
  if (variance === null) {
    return {
      status: 'unknown',
      reason:
        'no noise record gives the variance of a per-unit improvement, and a continuous outcome has none to assume',
    }
  }
  const pooledVariance = variance.value
  const powerAt = (units: number, k: number, effect: number) =>
    searchClaimPower({
      units,
      finalists: k,
      minimumEffect: effect,
      pooledVariance,
      estimator,
      rootPassRate: input.outcome.kind === 'binary' ? input.outcome.rootPassRate : 0,
      seed: input.seed,
    })
  const sd = Math.sqrt(pooledVariance)
  const ceiling =
    estimator.kind === 'binary'
      ? estimator.scale
      : Math.max((8 * sd) / Math.sqrt(testUnits), 6 * sd, minimumEffect)
  const byFinalists: SearchPlanResolutionAt[] = []
  let planned: KnownClaimPower | null = null
  for (let k = finalists; k >= 1; k--) {
    const power = powerAt(testUnits, k, minimumEffect)
    planned ??= power
    const target = power.targetPower
    let resolvableEffect: number | null = null
    if (powerAt(testUnits, k, ceiling).powerAtMinimumEffect >= target) {
      let low = 0
      let high = ceiling
      for (let step = 0; step < BISECTION_STEPS; step++) {
        const middle = (low + high) / 2
        if (powerAt(testUnits, k, middle).powerAtMinimumEffect >= target) high = middle
        else low = middle
      }
      resolvableEffect = high
    }
    const confidence = searchClaimConfidence(k)
    const approximate = unitsByNormalApproximation({
      estimator,
      minimumEffect,
      variance: pooledVariance,
      alpha: 1 - confidence,
      power: target,
    })
    let unitsForMinimumEffect: number | null = null
    if (approximate !== null) {
      const most = input.settings.sizingMaxUnits
      let units = Math.max(1, approximate)
      for (let step = 0; step < UNITS_LADDER_STEPS; step++) {
        if (most !== null && units > most) break
        if (powerAt(units, k, minimumEffect).powerAtMinimumEffect >= target) {
          unitsForMinimumEffect = units
          break
        }
        units = Math.ceil(units * UNITS_LADDER_FACTOR)
      }
    }
    byFinalists.push({
      finalists: k,
      confidence,
      powerAtMinimumEffect: power.powerAtMinimumEffect,
      adequate: power.adequate,
      unanimousUnits: minimumPairsForPairedDeltaTest(confidence),
      resolvableEffect,
      unitsForMinimumEffect,
      unitsByNormalApproximation: approximate,
    })
  }
  const adequate = byFinalists.find((entry) => entry.adequate) ?? null
  const every = input.claim.underpowered === 'test-every'
  const estimate = input.claim.underpowered === 'estimate'
  return {
    status: 'planned',
    test:
      adequate && (!every || adequate.finalists === finalists)
        ? 'run'
        : every || estimate
          ? 'estimate'
          : 'test-cannot-resolve',
    testUnits,
    finalists,
    adequateFinalists: adequate?.finalists ?? null,
    // The kernel's claim tests the largest count that reaches power; with
    // none, an estimate tests the fewest, one finalist.
    tested: every ? finalists : (adequate?.finalists ?? (estimate ? 1 : 0)),
    minimumEffect,
    targetPower: planned!.targetPower,
    estimator,
    variance,
    power: planned!,
    resolvableEffect: byFinalists[0]!.resolvableEffect,
    byFinalists,
  }
}

function unitsByNormalApproximation(input: {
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

interface ScreenLead {
  effect: number
  variance: number
  binary: { scale: number; rootPassRate: number } | null
}

interface ScreenSimulation {
  /** Designs measured at each rung: the mean and the central range over the screens. */
  measured: Array<{ mean: number; low: number; high: number }>
  /** Screens in which the best design was measured at each rung. */
  bestAtRung: number[]
  /** `aboveBest[a]`: screens in which the best design reached the top rung,
   * beat the root there and had exactly `a` designs above it. */
  aboveBest: number[]
  /** `beatRoot[c]`: screens in which exactly `c` designs on the top rung beat
   * the root there, the last entry counting that many or more: the
   * candidates the claim chooses its finalists from. */
  beatRoot: number[]
}

function planScreen(
  input: SearchPlanResolvedInput,
  plan: {
    lead: ScreenLead | null
    simulated: ScreenSimulation | null
    variance: PlannedVariance | null
    finalists: number
    tested: number
  },
): SearchPlanScreen {
  if (input.rungs.length === 0) {
    return { status: 'none', reason: 'the plan has no rung: every design goes straight to test' }
  }
  if (input.claim.minimumEffect === null) {
    return {
      status: 'unknown',
      reason:
        'the claim declares no minimumEffect, so the best design has no stated lead to simulate',
    }
  }
  if (plan.variance === null || plan.lead === null) {
    return {
      status: 'unknown',
      reason: 'no noise record gives the variance a screen is simulated from',
    }
  }
  const simulations = input.settings.screenSimulations
  const proportion = (hits: number): SearchPlanProportion => {
    const interval = wilson(hits, simulations)
    const probability = hits / simulations
    return {
      probability,
      standardError: Math.sqrt((probability * (1 - probability)) / simulations),
      low: interval.lower,
      high: interval.upper,
    }
  }
  const { simulated } = plan
  // One rung with no claim: every design is measured on every unit.
  const top = simulated ? simulated.bestAtRung[simulated.bestAtRung.length - 1]! : simulations
  const within = (count: number) =>
    simulated ? simulated.aboveBest.slice(0, count).reduce((sum, hits) => sum + hits, 0) : 0
  const claimed = input.claim.testUnits > 0 && input.claim.notRun === null
  const runs =
    plan.tested === 0
      ? 0
      : simulated && input.claim.underpowered !== 'test-every'
        ? simulations - simulated.beatRoot[0]!
        : simulations
  return {
    status: 'simulated',
    effect: plan.lead.effect,
    variance: plan.variance.value,
    model: plan.lead.binary ? 'binary' : 'continuous',
    simulations,
    seed: input.seed,
    reachesTopRung: proportion(top),
    ranksInFinalists: claimed ? proportion(within(plan.finalists)) : null,
    goesToTest: claimed ? proportion(within(plan.tested)) : null,
    testRuns: claimed ? proportion(runs) : null,
    byRung: simulated
      ? simulated.bestAtRung.map((count) => count / simulations)
      : input.rungs.map(() => 1),
  }
}

/**
 * Simulated screens under the allocator's own rule, designs finishing one at
 * a time. Each screen records how many designs each rung measured, whether
 * the truly best design was measured at each rung, and how many designs
 * ranked above it on the top rung. Only the arms' own noise enters: every
 * node of a rung runs the same units, so a unit's difficulty moves every arm
 * alike and cancels in the rank. Without a lead the arms are equal, which
 * gives the counts alone.
 */
function simulateScreen(input: {
  designs: number
  units: readonly number[]
  eta: number
  lead: ScreenLead | null
  /** The most finalists the claim tests. */
  finalists: number
  simulations: number
  seed: number
}): ScreenSimulation {
  const { designs, units, eta, simulations, finalists } = input
  const rungs = units.length
  const last = rungs - 1
  const rng = makeRng(input.seed)
  const binary = input.lead?.binary ?? null
  const effect = input.lead?.effect ?? 0
  const armSd = input.lead ? Math.sqrt(input.lead.variance / 2) : 1
  let open = 1
  let bestRate = 0
  if (binary) {
    const { discordance } = searchClaimBinaryAlternative({
      minimumEffect: effect,
      pooledVariance: input.lead!.variance,
      scale: binary.scale,
    })
    const lift = Math.min(1, effect / binary.scale)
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
  /** Per rung: the open units of this screen and the cumulative Binomial(open, rate) table. */
  const openUnits = new Int32Array(rungs)
  const tables: number[][] = units.map(() => [])
  const binomialTable = (table: number[], count: number, rate: number) => {
    table.length = 0
    if (rate <= 0 || rate >= 1) {
      for (let passes = 0; passes <= count; passes++) {
        table.push(rate <= 0 || passes === count ? 1 : 0)
      }
      return
    }
    let mass = (1 - rate) ** count
    let sum = 0
    for (let passes = 0; passes <= count; passes++) {
      sum += mass
      table.push(sum)
      mass = (mass * (count - passes) * rate) / ((passes + 1) * (1 - rate))
    }
  }
  const binomialDraw = (rung: number) => {
    const table = tables[rung]!
    const count = openUnits[rung]!
    const u = rng()
    for (let passes = 0; passes < count; passes++) if (u < table[passes]!) return passes
    return count
  }
  /** What a node adds to its score at `rung`; `best` marks the truly best design. */
  const increment = (rung: number, best: boolean): number => {
    if (binary) return best ? bernoulliSum(openUnits[rung]!, bestRate) : binomialDraw(rung)
    const noise = normal(armSd * Math.sqrt(units[rung]!))
    return best ? units[rung]! * effect + noise : noise
  }

  // Node 0 is the root and node i the i-th design to finish. `score[k][i]` is
  // node i's cumulative score through rung k; `at[i]` is its deepest rung.
  const size = designs + 1
  const score = units.map(() => new Float64Array(size))
  const at = new Int32Array(size)
  // Per rung below the top: the nodes now in the top floor(n / eta), worst
  // first, and the rest, best first.
  const top = units.map(() => new Int32Array(size))
  const rest = units.map(() => new Int32Array(size))
  const topSize = new Int32Array(rungs)
  const restSize = new Int32Array(rungs)
  const finished = new Int32Array(rungs)
  let ranked = score[0]!
  /** Rank order: the higher score, then the earlier node. */
  const better = (left: number, right: number) =>
    ranked[left]! > ranked[right]! || (ranked[left]! === ranked[right]! && left < right)
  const worse = (left: number, right: number) => better(right, left)
  const push = (
    heap: Int32Array,
    count: number,
    node: number,
    first: (left: number, right: number) => boolean,
  ) => {
    let index = count
    heap[index] = node
    while (index > 0) {
      const parent = (index - 1) >> 1
      if (!first(heap[index]!, heap[parent]!)) break
      const moved = heap[index]!
      heap[index] = heap[parent]!
      heap[parent] = moved
      index = parent
    }
  }
  const pop = (
    heap: Int32Array,
    count: number,
    first: (left: number, right: number) => boolean,
  ) => {
    const head = heap[0]!
    const remaining = count - 1
    heap[0] = heap[remaining]!
    let index = 0
    for (;;) {
      const left = 2 * index + 1
      const right = left + 1
      let next = index
      if (left < remaining && first(heap[left]!, heap[next]!)) next = left
      if (right < remaining && first(heap[right]!, heap[next]!)) next = right
      if (next === index) break
      const moved = heap[index]!
      heap[index] = heap[next]!
      heap[next] = moved
      index = next
    }
    return head
  }
  /**
   * Node `node` finished rung `rung`. It joins the rung's rank; a node that
   * enters the top for the first time advances and finishes the next rung at
   * once, which can advance another node there.
   */
  const finish = (node: number, rung: number, best: number, measured: Int32Array) => {
    let current = node
    let k = rung
    for (;;) {
      if (current !== 0) measured[k]! += 1
      if (k === last) return
      ranked = score[k]!
      push(rest[k]!, restSize[k]!, current, better)
      restSize[k]! += 1
      finished[k]! += 1
      const slots = Math.floor(finished[k]! / eta)
      let entered = -1
      if (topSize[k]! < slots) {
        entered = pop(rest[k]!, restSize[k]!, better)
        restSize[k]! -= 1
        push(top[k]!, topSize[k]!, entered, worse)
        topSize[k]! += 1
      } else if (topSize[k]! > 0 && better(rest[k]![0]!, top[k]![0]!)) {
        entered = pop(rest[k]!, restSize[k]!, better)
        const left = pop(top[k]!, topSize[k]!, worse)
        push(top[k]!, topSize[k]! - 1, entered, worse)
        push(rest[k]!, restSize[k]! - 1, left, better)
      }
      // The root takes its slot and no cells; a node already advanced stays so.
      if (entered <= 0 || at[entered] !== k) return
      at[entered] = k + 1
      score[k + 1]![entered] = score[k]![entered]! + increment(k + 1, entered === best)
      current = entered
      k += 1
    }
  }

  const counts = units.map(() => new Int32Array(simulations))
  const bestAtRung = units.map(() => 0)
  const aboveBest = Array.from({ length: finalists }, () => 0)
  const beatRoot = Array.from({ length: finalists + 1 }, () => 0)
  const measured = new Int32Array(rungs)
  for (let simulation = 0; simulation < simulations; simulation++) {
    const best = designs === 0 ? -1 : 1 + Math.floor(rng() * designs)
    measured.fill(0)
    topSize.fill(0)
    restSize.fill(0)
    finished.fill(0)
    at.fill(0)
    if (binary) {
      for (let rung = 0; rung < rungs; rung++) {
        openUnits[rung] = bernoulliSum(units[rung]!, open)
        binomialTable(tables[rung]!, openUnits[rung]!, binary.rootPassRate)
      }
    }
    // The root runs every unit before any design, so it is in every rank.
    let rootScore = 0
    for (let rung = 0; rung < rungs; rung++) {
      rootScore += increment(rung, false)
      score[rung]![0] = rootScore
      if (rung === last) break
      ranked = score[rung]!
      push(rest[rung]!, 0, 0, better)
      restSize[rung] = 1
      finished[rung] = 1
    }
    for (let node = 1; node <= designs; node++) {
      score[0]![node] = increment(0, node === best)
      finish(node, 0, best, measured)
    }
    for (let rung = 0; rung < rungs; rung++) counts[rung]![simulation] = measured[rung]!
    const final = score[last]!
    // The claim's candidates: designs measured on every rung unit that beat the root.
    let beating = 0
    for (let node = 1; node <= designs && beating < finalists; node++) {
      if (at[node] === last && final[node]! > final[0]!) beating += 1
    }
    beatRoot[beating]! += 1
    if (best < 0) continue
    for (let rung = 0; rung <= at[best]!; rung++) bestAtRung[rung]! += 1
    if (at[best] !== last || !(final[best]! > final[0]!)) continue
    let above = 0
    for (let node = 1; node <= designs && above < aboveBest.length; node++) {
      if (node === best || at[node] !== last) continue
      if (final[node]! > final[best]! || (final[node]! === final[best]! && node < best)) above += 1
    }
    if (above < aboveBest.length) aboveBest[above]! += 1
  }
  const tail = (1 - RANGE_COVERAGE) / 2
  return {
    measured: counts.map((perScreen) => {
      const sorted = Array.from(perScreen).sort((left, right) => left - right)
      let sum = 0
      for (const count of sorted) sum += count
      return {
        mean: sum / simulations,
        low: sorted[Math.floor(tail * (simulations - 1))]!,
        high: sorted[Math.ceil((1 - tail) * (simulations - 1))]!,
      }
    }),
    bestAtRung,
    aboveBest,
    beatRoot,
  }
}

// ── Flags ────────────────────────────────────────────────────────────

/** Why a tier's validity record does not cover selection on it; null when it does. */
function tierValidityGap(
  input: SearchPlanResolvedInput,
  tierId: string,
  nextTier: string,
): string | null {
  const record = input.tiers.find((tier) => tier.id === tierId)!.validity
  if (!record) return 'has no validity record'
  if (record.tier !== tierId) return `carries the record of tier ${record.tier}`
  if (!record.valid) return `has a record that is not valid (${record.reasons.join('; ')})`
  const agreement = record.rankAgreement
  if (!agreement) return `has no rank agreement with tier ${nextTier}`
  if (agreement.nextTier !== nextTier) {
    return `has a rank agreement with tier ${agreement.nextTier}, not with tier ${nextTier}`
  }
  if (agreement.promoted < input.settings.tierMinPromoted) {
    return `has a rank agreement on ${agreement.promoted} promoted designs, below ${input.settings.tierMinPromoted}`
  }
  return null
}

function planFlags(
  input: SearchPlanResolvedInput,
  plan: {
    totals: SearchPlanTotals
    claim: SearchPlanResolution
    withOwnCells: number
    pool: SearchPlan['pool']
  },
): SearchPlanFlag[] {
  const { settings } = input
  const { totals, claim } = plan
  const flags: SearchPlanFlag[] = []
  const over = exceeded(input, totals, totals.upper)
  const beyond = over.limits.filter((limit) => limit.expectedOver)
  const figure = (value: number | null) => (value === null ? 'unknown' : `${round(value)}`)
  if (beyond.length > 0) {
    flags.push({
      code: 'unaffordable',
      message: `${input.designs} designs take ${beyond
        .map(
          (limit) =>
            `${figure(limit.expected)} ${limit.label} (at most ${figure(limit.upper)}) against a limit of ${limit.limit}`,
        )
        .join(' and ')}; the limits admit ${plan.withOwnCells} designs with cells of their own`,
      refuses: settings.refuseUnaffordable,
    })
  }
  const possible = over.limits.filter((limit) => !limit.expectedOver)
  if (possible.length > 0) {
    flags.push({
      code: 'unaffordable',
      message: `the expected totals fit, but with no design held back the search takes ${possible
        .map((limit) => `${figure(limit.upper)} ${limit.label} against a limit of ${limit.limit}`)
        .join(' and ')}`,
      refuses: false,
    })
  }
  if (input.limits.nodes !== null && input.designs + 1 > input.limits.nodes) {
    flags.push({
      code: 'unaffordable',
      message: `${input.designs} designs and the root are ${input.designs + 1} nodes against a limit of ${input.limits.nodes}`,
      refuses: settings.refuseUnaffordable,
    })
  }
  const unchecked = (
    [
      ['days', 'days', totals.unknownCells.days],
      ['listUsd', 'list dollars', totals.unknownCells.listUsd],
      ['seatPercent', 'percent of a seat window', totals.unknownCells.seatPercent],
    ] as const
  ).filter(([limit, , cells]) => input.limits[limit] !== null && cells > 0)
  if (unchecked.length > 0) {
    flags.push({
      code: 'limit-unchecked',
      message: `the plan cannot be shown to fit ${unchecked
        .map(
          ([limit, label, cells]) =>
            `the limit of ${input.limits[limit]} ${label}: ${round(cells)} cells have no rate for it`,
        )
        .join(' or ')}`,
      refuses: settings.refuseUnaffordable,
    })
  }
  const balance = input.infrastructure.balanceUsd
  if (over.balance) {
    flags.push({
      code: 'over-balance',
      message: `with no design held back the plan spends ${figure(totals.upper.infrastructureUsd)} infrastructure dollars (${figure(totals.infrastructureUsd)} expected) against a balance of ${balance}${input.limits.cells === null ? '; a cell limit on the search bounds that spend' : ''}`,
      refuses: settings.refuseOverBalance,
    })
  }
  if (balance !== null && totals.unknownCells.infrastructureUsd > 0) {
    flags.push({
      code: 'balance-unchecked',
      message: `the plan cannot be shown to fit the balance of ${balance}: ${round(totals.unknownCells.infrastructureUsd)} cells have no infrastructure price`,
      refuses: settings.refuseOverBalance,
    })
  }
  if (totals.infrastructureUsd !== null && balance === null) {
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
    const plural = (count: number) => `${count} finalist${count === 1 ? '' : 's'}`
    const reach = `${claim.testUnits} test units with ${plural(claim.finalists)} reach power ${power} at an improvement of ${claim.minimumEffect}, below ${claim.targetPower}`
    flags.push({
      code: 'cannot-resolve',
      message:
        claim.adequateFinalists !== null
          ? `${reach}; ${plural(claim.adequateFinalists)} reach${claim.adequateFinalists === 1 ? 'es' : ''} it${input.claim.underpowered === 'test-every' ? `, and the comparison of all ${claim.finalists} is an estimate with an interval, not a decision` : `, so the claim tests ${plural(claim.adequateFinalists)}`}`
          : input.claim.underpowered === 'test-every'
            ? `${reach}, and resolve ${resolvable}; the comparison is an estimate with an interval, not a decision`
            : claim.test === 'estimate'
              ? `${reach}, and resolve ${resolvable}; the claim tests 1 finalist and reports its effect as an estimate with an interval, not a decision`
            : `${reach}, and resolve ${resolvable}; the claim will run no test cell and the search will close test-cannot-resolve, keeping the root`,
      refuses: claim.adequateFinalists === null && settings.refuseUnresolvable,
    })
  }
  const floor = input.noise?.floor ?? null
  if (
    floor !== null &&
    input.claim.testUnits > 0 &&
    input.claim.minimumEffect !== null &&
    input.claim.minimumEffect < floor.difference
  ) {
    flags.push({
      code: 'under-noise-floor',
      message: `the claim's minimum effect ${input.claim.minimumEffect} is under the noise floor ${round(floor.difference)} measured over ${floor.units} units: one design run against itself differs by that much, so a smaller difference is not shown to be more than the path's noise`,
      refuses: settings.refuseUnresolvable,
    })
  }
  if (claim.status === 'unknown') {
    flags.push({
      code: 'cannot-resolve',
      message: `the claim cannot be shown to resolve anything: ${claim.reason}`,
      refuses: settings.refuseUnresolvable,
    })
  }
  if (claim.status === 'none' && input.claim.notRun !== null) {
    flags.push({
      code: 'cannot-resolve',
      message: `the search has ${input.claim.testUnits} test units and makes no claim on them: ${input.claim.notRun}`,
      refuses: settings.refuseUnresolvable,
    })
  }
  // The claim's tier is the reference; a rung on another tier selects on a proxy for it.
  const gaps: string[] = []
  const seen = new Set<string>()
  input.rungs.forEach((rung, index) => {
    if (rung.tier === input.claim.tier || seen.has(rung.tier)) return
    seen.add(rung.tier)
    const next =
      input.rungs.slice(index + 1).find((later) => later.tier !== rung.tier)?.tier ??
      input.claim.tier
    const gap = tierValidityGap(input, rung.tier, next)
    if (gap !== null) gaps.push(`tier ${rung.tier} ${gap}`)
  })
  if (gaps.length > 0) {
    flags.push({
      code: 'selection-on-unvalidated-tier',
      message: `designs are selected on a tier nothing validates: ${gaps.join('; ')}. A tier needs the measured spread between two known-different designs at equal cost and its rank agreement with the tier above`,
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
      message: `the check takes ${figure(totals.checkHostMinutes)} host minutes (at most ${figure(totals.upper.checkHostMinutes)}) on a host other work shares`,
      refuses: settings.refuseSharedCheckHost,
    })
  }
  const unmetered = (Object.entries(totals.unknownCells) as Array<[string, number]>)
    .filter(([, cells]) => cells > 0)
    .map(([name, cells]) => `${name} for ${round(cells)} cells`)
  if (unmetered.length > 0) {
    flags.push({
      code: 'unmetered',
      message: `no rate or cap prices ${unmetered.join(', ')}: those figures are unknown, not zero`,
      refuses: false,
    })
  }
  const planningOnly: string[] = []
  const promotions = input.randomPromotions.reduce((sum, count) => sum + count, 0)
  if (promotions > 0) planningOnly.push(`${promotions} random promotions`)
  const tiers = new Set(input.rungs.map((rung) => rung.tier))
  if (tiers.size > 1) planningOnly.push(`rungs on ${tiers.size} tiers`)
  if (planningOnly.length > 0) {
    flags.push({
      code: 'planning-only',
      message: `the plan budgets ${planningOnly.join(' and ')}, which no allocator runs yet: the kernel places every rung through its executor and promotes at random only by a share`,
      refuses: false,
    })
  }
  return flags
}

// ── Where a search opens ─────────────────────────────────────────────

/**
 * A plan as a search asks for it when it opens. The rungs, the reduction
 * factor, the feedback and the repetitions come from the search's allocator;
 * the test units, the minimum effect, the seed and the budget come from its
 * header; a rate, the noise and a tier's validity may be given as records or
 * read here from an earlier ledger and from raw measurements.
 */
export interface SearchPlanRequest {
  /** Designs the search proposes, the root not counted. */
  designs: number
  /** The allocator the search runs, or its schedule. */
  allocation: SearchAllocator | SearchAllocationSchedule
  tiers: ReadonlyArray<
    Omit<SearchPlanTier, 'rate' | 'validity'> & {
      rate:
        | SearchPlanRate
        | { fromLedger: SearchStateView; lane: string; seatPercentPerCell?: number }
      validity?: SearchTierValidityRecord | SearchTierValidityInput
    }
  >
  /** The tier of each rung, first to last. Default: the first tier for every
   * rung. Planning only: see `SearchPlanTier`. */
  rungTiers?: readonly string[]
  /** Default: the first tier and the header's `claimForm.maxFinalists`. */
  claim?: { tier?: string; finalists?: number }
  outcome: SearchPlanOutcome
  /** The paired variance the claim and the screen are sized with: stated, an
   * earlier search's pilot variance, or a noise floor (`runNoiseFloor`) of
   * the same design on the same path, which also flags a minimum effect
   * under the floor at the search's test units. */
  noise?:
    | SearchPlanNoise
    | { fromLedger: SearchStateView }
    | { fromNoiseFloor: NoiseFloorRecord }
  randomPromotions?: readonly number[]
  attemptsPerCell?: number
  infrastructure?: SearchPlanInput['infrastructure']
  check?: SearchPlanInput['check']
  unusedTaskUnits?: number
  /** The header's budget states the cells, the nodes, the list dollars and
   * the deadline; a seat limit has no place there and is stated here. */
  limits?: { seatPercent?: number }
  settings?: Partial<SearchPlanSettings>
  /** Called once per flag of an admitted or refused plan. Default: `console.warn`. */
  onWarning?: (flag: SearchPlanFlag) => void
}

/**
 * Plan the search a header describes, warn of every flag, and throw
 * `SearchPlanRefusedError` or `SearchPlanUnsoundError` when a setting refuses
 * the plan. `now` is the opening time the header's deadline is measured from.
 */
export async function openSearchPlan(
  request: SearchPlanRequest,
  header: SearchOpenedEvent,
  options: {
    now: number
    /** The search reserves sealed final evidence, which sets the claim form's
     * default `onUnresolvable` before the header records the reservation. */
    sealed?: boolean
  },
): Promise<SearchPlan> {
  if (request.tiers.length === 0) throw new ValidationError('openSearchPlan: at least one tier')
  const { allocation } = request
  let schedule: SearchAllocationSchedule | undefined
  if (isAllocator(allocation)) {
    if (allocation.name !== header.policy.allocation) {
      throw new ValidationError(
        `openSearchPlan: the plan is for allocator ${allocation.name} and the search's header names ${header.policy.allocation}`,
      )
    }
    schedule = allocation.schedule?.(header)
  } else {
    schedule = allocation
  }
  if (!schedule) {
    throw new ValidationError(
      `openSearchPlan: allocator ${header.policy.allocation} states no schedule; pass its schedule as the plan's allocation`,
    )
  }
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
  const added = schedule.rungs.filter((rung) => rung.units > 0)
  if (added.length > 1 && schedule.eta === null) {
    throw new ValidationError('openSearchPlan: a schedule with several rungs needs its eta')
  }
  const rungs = added.map((rung, index) => ({
    tier: request.rungTiers?.[index] ?? tiers[0]!.id,
    units: rung.units,
    tasks: rung.tasks,
  }))
  const unitCount = (tasks: ReadonlyArray<{ unitId: string }>) =>
    new Set(tasks.map((task) => task.unitId)).size
  const test = header.splits.test.tasks
  const minimumEffect = header.objective.claim.minimumEffect
  const extra: SearchPlanFlag[] = []
  let noise: SearchPlanNoise | undefined
  if (request.noise !== undefined) {
    if ('fromLedger' in request.noise) {
      const earlier = request.noise.fromLedger
      const pilot = searchPilotNoise(earlier)
      if (pilot) noise = pilot
      else {
        extra.push({
          code: 'noise-not-measured',
          message: `search ${earlier.searchId} gives no pilot variance: no node shares 2 units of its ranked split with the root, so the plan falls back to what it assumes`,
          refuses: false,
        })
      }
    } else if ('fromNoiseFloor' in request.noise) {
      const record = request.noise.fromNoiseFloor
      const measured = searchNoiseFloorNoise(record, unitCount(test))
      if (measured) noise = measured
      else {
        extra.push({
          code: 'noise-not-measured',
          message: `noise-floor search ${record.source.searchId} measured no per-unit variance (${record.identicalCopies ? 'every copy scored exactly alike, so its executor returned one result for every copy' : `${record.copies} copies on ${record.units} units`}), so the plan falls back to what it assumes`,
          refuses: false,
        })
      }
    } else {
      noise = request.noise
    }
  }
  const form = resolveSearchClaimForm({
    objective: header.objective,
    ...(options.sealed || header.finalEvidence !== undefined ? { finalEvidence: true } : {}),
  })
  if (test.length > 0 && (form.pairwise || form.topK !== null)) {
    extra.push({
      code: 'contrasts-unplanned',
      message:
        'the claim registers pairwise or set contrasts; the plan sizes each finalist against the root, and the claim decides at its own power check which of the others decide',
      refuses: false,
    })
  }
  const { budget } = header
  const limits: SearchPlanLimits = {
    ...(request.limits?.seatPercent === undefined
      ? {}
      : { seatPercent: request.limits.seatPercent }),
    ...(budget.maxCells === null ? {} : { cells: budget.maxCells }),
    ...(budget.maxNodes === null ? {} : { nodes: budget.maxNodes }),
    ...(budget.maxUsd === null ? {} : { listUsd: budget.maxUsd }),
    ...(budget.deadline === null
      ? {}
      : { days: Math.max(0, (Date.parse(budget.deadline) - options.now) / MS_PER_DAY) }),
  }
  const planned = planSearch({
    designs: request.designs,
    tiers,
    rungs,
    ...(schedule.eta === null ? {} : { eta: schedule.eta }),
    trainUnits: schedule.feedback.units,
    trainTasks: schedule.feedback.tasks,
    repetitions: schedule.reps,
    claim: {
      tier: request.claim?.tier ?? tiers[0]!.id,
      testUnits: unitCount(test),
      testTasks: test.length,
      finalists: request.claim?.finalists ?? form.maxFinalists,
      ...(minimumEffect === undefined ? {} : { minimumEffect }),
      // The claim form's rule for a test that cannot resolve.
      underpowered: form.onUnresolvable === 'estimate' ? 'estimate' : 'no-test',
      ...(test.length > 0 && header.splits.selection.tasks.length === 0
        ? {
            notRun:
              'the search has no selection split to choose its finalists on, so the kernel refuses to start it',
          }
        : {}),
    },
    outcome: request.outcome,
    ...(noise === undefined ? {} : { noise }),
    ...(request.randomPromotions === undefined
      ? {}
      : { randomPromotions: request.randomPromotions }),
    ...(schedule.randomPromotion ? { randomPromotionShare: schedule.randomPromotion } : {}),
    ...(request.attemptsPerCell === undefined ? {} : { attemptsPerCell: request.attemptsPerCell }),
    ...(request.infrastructure === undefined ? {} : { infrastructure: request.infrastructure }),
    ...(request.check === undefined ? {} : { check: request.check }),
    ...(request.unusedTaskUnits === undefined ? {} : { unusedTaskUnits: request.unusedTaskUnits }),
    limits,
    ...(request.settings === undefined ? {} : { settings: request.settings }),
    seed: header.policy.seed,
  })
  const plan: SearchPlan =
    extra.length === 0 ? planned : { ...planned, flags: [...planned.flags, ...extra] }
  const warn = request.onWarning ?? defaultWarning
  for (const flag of plan.flags) warn(flag)
  const refusal = searchPlanRefusal(plan)
  if (refusal) throw refusal
  return plan
}

function isAllocator(value: SearchAllocator | SearchAllocationSchedule): value is SearchAllocator {
  return 'plan' in value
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

/** The split a search ranks its nodes on: selection, or train when it declares none. */
function rankedSplit(state: SearchStateView): 'selection' | 'train' {
  return state.header && state.header.splits.selection.tasks.length > 0 ? 'selection' : 'train'
}

/**
 * A lane's rate as an earlier search measured it: its settled cells over the
 * search's days, the mean tokens of the cells that reported them, the mean
 * dollars of the cells with a known dollar cost, and the mean box minutes
 * when every settled cell of the search ran on this lane (a ledger totals box
 * minutes per search, not per lane). A ledger records no seat window, so the
 * seat percent is the one supplied, else unknown.
 */
export function searchLaneRate(
  state: SearchStateView,
  lane: string,
  options: { seatPercentPerCell?: number } = {},
): SearchPlanRate {
  const settled = state.cells().filter((cell) => cell.final)
  const cells = settled.filter((cell) => cell.lane === lane)
  const metered = cells.filter((cell) => cell.tokensKnown)
  const priced = cells.filter((cell) => cell.costKnown && cell.subscriptionAttempts === 0)
  const start = state.header?.occurredAt
  const end = state.closed?.occurredAt ?? state.lastOccurredAt
  const days = start && end ? (Date.parse(end) - Date.parse(start)) / MS_PER_DAY : 0
  const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)
  const boxMinutes = state.audit.spend.boxMinutes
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
    boxMinutesPerCell:
      cells.length > 0 && cells.length === settled.length && boxMinutes > 0
        ? boxMinutes / cells.length
        : null,
    source: {
      kind: 'ledger',
      searchId: state.searchId,
      headHash: state.head?.entryHash ?? null,
      cells: cells.length,
    },
  }
}

/**
 * A noise floor (`runNoiseFloor`) as the plan's noise: the per-unit variance
 * of a difference between two runs of one design, on the units every copy
 * scored, and, at `testUnits` test units, the smallest difference more than
 * the path's noise (`noiseFloorDifference`: its upper figure, else its
 * estimate, else the within-run figure). Null when the floor measured no
 * variance: fewer than 2 copies or 2 units, or copies scored exactly alike.
 */
export function searchNoiseFloorNoise(
  record: NoiseFloorRecord,
  testUnits: number,
): SearchPlanNoise | null {
  const variance = record.pairedDifference.variance
  if (variance === null || record.identicalCopies) return null
  const difference =
    testUnits > 0 ? noiseFloorDifference(record, testUnits) : null
  const floor = difference?.upper ?? difference?.estimate ?? difference?.withinRun ?? null
  return {
    source: 'noise-floor',
    pairedVariance: variance,
    units: record.units,
    ledger: { searchId: record.source.searchId, headHash: record.source.headHash },
    ...(floor === null ? {} : { floor: { difference: floor, units: testUnits } }),
  }
}

/**
 * The pilot variance of an earlier search: the pooled between-unit variance of
 * its nodes' improvements over the root on the split it ranked on, at the
 * repetitions it ran. Null when no node shares 2 of those units with the root.
 */
export function searchPilotNoise(state: SearchStateView): SearchPlanNoise | null {
  if (!state.header || state.rootNodeId === null) return null
  const split = rankedSplit(state)
  const posterior = searchPosterior(state, { split })
  if (posterior.pooledVariance === null) return null
  const ranked = state.cells().filter((cell) => cell.split === split)
  return {
    source: 'pilot',
    pairedVariance: posterior.pooledVariance,
    units: new Set(ranked.map((cell) => cell.unitId)).size,
    repetitions: ranked.reduce((most, cell) => Math.max(most, cell.rep + 1), 1),
    ledger: { searchId: state.searchId, headHash: state.head?.entryHash ?? null },
  }
}

// ── Planned against realized ─────────────────────────────────────────

export interface SearchPlanReportRow {
  /** `root`, `rung-k`, `feedback`, `claim`, or `external`. */
  id: string
  /** Random promotions into a rung are planned with that rung. `low` and
   * `high` bound the expected designs; `upperCells` is the most the allocator
   * can allocate. A row the plan does not have is all zeros with no lane. */
  planned: {
    designs: number
    cells: number
    low: number
    high: number
    upperCells: number
    lane: string | null
  }
  realized: { designs: number; cells: number; settled: number; cancelled: number; lanes: string[] }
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
    cells: { planned: number; upper: number; realized: number }
    days: { planned: number | null; realized: number | null }
    tokens: SearchPlanReportFigure
    listUsd: SearchPlanReportFigure
    /** A ledger records no seat window, so the realized figure is unknown
     * until a seat meter writes one. */
    seatPercent: SearchPlanReportFigure
    /** The ledger's recorded box minutes at the plan's dollars per box
     * minute; unknown when the plan states no such price or no box minute
     * was recorded. */
    infrastructureUsd: SearchPlanReportFigure & { boxMinutes: number }
  }
  designs: { planned: number; realized: number }
  claim: {
    planned: {
      test: 'run' | 'test-cannot-resolve' | 'estimate'
      /** The most finalists the planned claim tests. */
      tested: number
      powerAtMinimumEffect: number
      variance: number
      resolvableEffect: number | null
    } | null
    realized: {
      decision: SearchClaim['decision']
      /** Finalists whose test cells ran. */
      tested: number
      powerAtMinimumEffect: number | null
      variance: number | null
      selected: string | null
    } | null
  }
  /** Every place the realized search departs from its plan, in words. */
  deviations: string[]
}

/** Why a closed search carries no comparison with its plan. */
export interface SearchPlanReportUnavailable {
  kind: 'search-plan-report-unavailable'
  rule: SearchSourceRef
  searchId: string
  reason: string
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
  // A search with no selection split ranks on its train cells, so they are
  // rung cells; with one, a design's train cells are the proposer's feedback.
  const ranksOnTrain = rankedSplit(state) === 'train'
  const rungOf = (cell: (typeof cells)[number], least: number): number => {
    let rung = least
    for (const record of nodes.get(cell.nodeId)?.decisions ?? []) {
      if (record.decision.status === 'advanced' && record.sequence <= cell.allocatedSequence) {
        rung = Math.max(rung, record.decision.rung)
      }
    }
    return rung
  }
  const rowOf = (cell: (typeof cells)[number]): string => {
    if (cell.stage === 'root') return 'root'
    if (cell.stage === 'claim') return 'claim'
    if (cell.stage === 'external') return 'external'
    if (cell.stage === 'screen') return 'rung-0'
    if (cell.stage === 'train') return ranksOnTrain ? `rung-${rungOf(cell, 0)}` : 'feedback'
    return `rung-${rungOf(cell, 1)}`
  }
  const realized = new Map<
    string,
    { nodes: Set<string>; cells: number; settled: number; cancelled: number; lanes: Set<string> }
  >()
  for (const cell of cells) {
    const id = rowOf(cell)
    let entry = realized.get(id)
    if (!entry) {
      entry = { nodes: new Set(), cells: 0, settled: 0, cancelled: 0, lanes: new Set() }
      realized.set(id, entry)
    }
    entry.nodes.add(cell.nodeId)
    entry.cells += 1
    if (cell.final) entry.settled += 1
    if (cell.cancelled !== null) entry.cancelled += 1
    if (cell.lane !== null) entry.lanes.add(cell.lane)
  }
  const planned = new Map<string, SearchPlanReportRow['planned']>()
  // Every lane a row's tiers run on; a tier names its rate's lane and the
  // lanes beside it.
  const tierLanes = new Map(
    plan.input.tiers.map((tier) => [tier.id, [tier.rate.lane, ...(tier.lanes ?? [])]]),
  )
  const plannedLanes = new Map<string, Set<string>>()
  for (const row of plan.rows) {
    const id =
      row.stage === 'root' ? 'root' : row.stage === 'random-promotion' ? `rung-${row.rung}` : row.id
    const lanes = plannedLanes.get(id) ?? new Set<string>()
    for (const lane of tierLanes.get(row.tier) ?? [row.lane]) lanes.add(lane)
    plannedLanes.set(id, lanes)
    const entry = planned.get(id) ?? {
      designs: 0,
      cells: 0,
      low: 0,
      high: 0,
      upperCells: 0,
      lane: row.lane,
    }
    // The root is one node however many tiers its cells span.
    const one = row.stage === 'root'
    entry.designs = one ? 1 : entry.designs + row.designs
    entry.low = one ? 1 : entry.low + row.range.low
    entry.high = one ? 1 : entry.high + row.range.high
    entry.cells += row.cells
    entry.upperCells += row.upper.cells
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
      planned: planned.get(id) ?? {
        designs: 0,
        cells: 0,
        low: 0,
        high: 0,
        upperCells: 0,
        lane: null,
      },
      realized: {
        designs: actual?.nodes.size ?? 0,
        cells: actual?.cells ?? 0,
        settled: actual?.settled ?? 0,
        cancelled: actual?.cancelled ?? 0,
        lanes: [...(actual?.lanes ?? [])].sort(),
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
  const boxMinutes = state.audit.spend.boxMinutes
  const usdPerBoxMinute = plan.input.infrastructure.usdPerBoxMinute
  const report: SearchPlanReport = {
    kind: 'search-plan-report',
    rule: SEARCH_PLAN_RULE,
    searchId: state.searchId,
    plan: hashCanonical(plan),
    closing: closing ? { reason: closing.reason, decision: claim?.decision ?? null } : null,
    rows,
    totals: {
      cells: {
        planned: plan.totals.cells,
        upper: plan.totals.upper.cells,
        realized: cells.length,
      },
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
        realized: usdPerBoxMinute !== null && boxMinutes > 0 ? usdPerBoxMinute * boxMinutes : null,
        unknownCells: usdPerBoxMinute !== null && boxMinutes > 0 ? 0 : settled.length,
        boxMinutes,
      },
    },
    designs: {
      planned: plan.designs.proposed,
      realized: [...nodes.keys()].filter((nodeId) => nodeId !== root).length,
    },
    claim: {
      planned: claimPlanned
        ? {
            test: claimPlanned.test,
            tested: claimPlanned.tested,
            powerAtMinimumEffect: claimPlanned.power.powerAtMinimumEffect,
            variance: claimPlanned.variance.value,
            resolvableEffect: claimPlanned.resolvableEffect,
          }
        : null,
      realized: claim
        ? {
            decision: claim.decision,
            tested: claim.finalists.filter((finalist) => finalist.test !== null).length,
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
    const { planned: was, realized: is } = row
    if (was.low === was.high) {
      // A count the plan fixes: a whole cell more or fewer is a departure.
      if (Math.abs(is.cells - was.cells) >= 0.5) {
        report.deviations.push(
          `${row.id}: ${is.cells} cells on ${is.designs} nodes against ${round(was.cells)} cells on ${round(was.designs)} planned`,
        )
      }
    } else if (is.designs < was.low || is.designs > was.high) {
      report.deviations.push(
        `${row.id}: ${is.designs} designs measured against ${round(was.designs)} expected (${was.low} to ${was.high})`,
      )
    }
    if (is.cells > was.upperCells && was.low !== was.high) {
      report.deviations.push(
        `${row.id}: ${is.cells} cells against an upper count of ${round(was.upperCells)}`,
      )
    }
    const lanes = plannedLanes.get(row.id)
    const elsewhere =
      was.lane === null || lanes === undefined ? [] : is.lanes.filter((lane) => !lanes.has(lane))
    if (elsewhere.length > 0) {
      report.deviations.push(
        `${row.id}: cells ran on lane ${elsewhere.join(', ')} against the planned ${lanes!.size === 1 ? `lane ${was.lane}` : `lanes ${[...lanes!].sort().join(', ')}`}`,
      )
    }
  }
  const { planned: was, realized: is } = report.claim
  if (was && is) {
    // Fewer is within the plan when fewer designs beat the root: the claim
    // row's range holds that count.
    if (is.tested > was.tested) {
      report.deviations.push(
        `claim: ${is.tested} finalists tested against at most ${was.tested} planned`,
      )
    }
    if (is.variance !== null && is.variance !== was.variance) {
      report.deviations.push(
        `claim: the variance on the ranked split was ${round(is.variance)} against ${round(was.variance)} planned`,
      )
    }
    if (was.test === 'run' && is.decision === 'test-cannot-resolve') {
      report.deviations.push('claim: planned to run its test and closed unable to resolve')
    }
    if (was.test === 'test-cannot-resolve' && is.tested > 0) {
      report.deviations.push('claim: planned as unable to resolve and its test ran')
    }
  } else if (was && closing && !is) {
    report.deviations.push('claim: planned and the search closed without one')
  }
  return report
}

/** Reads a blob a ledger names; undefined when it is not available. */
export type SearchPlanBlobReader = (ref: SearchArtifactRef) => unknown

function isPlan(value: unknown): value is SearchPlan {
  const plan = value as Partial<SearchPlan> | null | undefined
  return (
    typeof plan === 'object' &&
    plan !== null &&
    plan.kind === 'search-plan' &&
    typeof plan.rule?.revision === 'string' &&
    Array.isArray(plan.rows) &&
    Array.isArray(plan.flags)
  )
}

/**
 * The plan a search opened with, read from its header's artifact; null when
 * it opened without one or the blob is not a plan this code can read.
 */
export function storedSearchPlan(
  state: SearchStateView,
  read: SearchPlanBlobReader,
): SearchPlan | null {
  const ref = state.header?.artifacts.find((artifact) => artifact.role === SEARCH_PLAN_ROLE)
  if (!ref) return null
  const plan = read(ref)
  return isPlan(plan) ? plan : null
}

/**
 * The planned-against-realized report a search closed with, or the reason it
 * has none; null for an open search or one that opened without a plan.
 */
export function storedSearchPlanReport(
  state: SearchStateView,
  read: SearchPlanBlobReader,
): SearchPlanReport | SearchPlanReportUnavailable | null {
  const ref = state.closed?.artifacts.find((artifact) => artifact.role === SEARCH_PLAN_REPORT_ROLE)
  if (!ref) return null
  const report = read(ref) as SearchPlanReport | SearchPlanReportUnavailable | undefined
  return report?.kind === 'search-plan-report' || report?.kind === 'search-plan-report-unavailable'
    ? report
    : null
}

/**
 * The report a closing search stores: the plan against the ledger, or why
 * there is no comparison. It never throws, so a fault here cannot keep a
 * search from closing.
 */
export function closingSearchPlanReport(
  state: SearchStateView,
  read: SearchPlanBlobReader,
  closing: { reason: SearchCloseReason; claim: SearchClaim | null; occurredAt: string },
): SearchPlanReport | SearchPlanReportUnavailable | null {
  const ref = state.header?.artifacts.find((artifact) => artifact.role === SEARCH_PLAN_ROLE)
  if (!ref) return null
  const unavailable = (reason: string): SearchPlanReportUnavailable => ({
    kind: 'search-plan-report-unavailable',
    rule: SEARCH_PLAN_RULE,
    searchId: state.searchId,
    reason,
  })
  try {
    const plan = read(ref)
    if (!isPlan(plan)) return unavailable('the stored plan is missing or is not a search plan')
    if (plan.rule.revision !== SEARCH_PLAN_RULE.revision) {
      return unavailable(
        `the plan was made under rule ${plan.rule.revision} and this code compares under ${SEARCH_PLAN_RULE.revision}`,
      )
    }
    return searchPlanReport(plan, state, { closing })
  } catch (error) {
    return unavailable(error instanceof Error ? error.message : String(error))
  }
}

/** A plan as text: its counts, its totals, its claim, its screen and every flag. */
export function renderSearchPlan(plan: SearchPlan): string {
  const number = (value: number | null) => (value === null ? 'unknown' : `${round(value)}`)
  const { totals } = plan
  const lines = [
    `Search plan (${plan.verdict.status}):`,
    `  designs: ${plan.designs.proposed} proposed · ${plan.designs.withOwnCells} within the limits · ${number(plan.designs.reachTopRung)} reach the top rung · ${plan.designs.finalists} finalists at most`,
    `  cells: ${number(totals.cells)} expected · ${number(totals.barrier.cells)} at the barrier count · ${number(totals.upper.cells)} at most`,
  ]
  for (const row of plan.rows) {
    lines.push(
      `    ${row.id}: ${number(row.designs)} nodes × ${row.tasks} tasks × ${plan.input.repetitions} = ${number(row.cells)} cells on ${row.lane} (at most ${number(row.upper.cells)})`,
    )
  }
  const both = (label: string, expected: number | null, upper: number | null) =>
    `${label} ${number(expected)} (at most ${number(upper)})`
  lines.push(
    `  totals: ${[
      both('tokens', totals.tokens, totals.upper.tokens),
      both('list dollars', totals.listUsd, totals.upper.listUsd),
      both('seat percent', totals.seatPercent, totals.upper.seatPercent),
      both('infrastructure dollars', totals.infrastructureUsd, totals.upper.infrastructureUsd),
      both('days', totals.days, totals.upper.days),
    ].join(' · ')}`,
  )
  const { claim, screen } = plan
  lines.push(
    claim.status === 'planned'
      ? `  claim: ${claim.test} · ${claim.tested} of ${claim.finalists} finalists tested on ${claim.testUnits} units · power ${number(claim.power.powerAtMinimumEffect)} at an improvement of ${claim.minimumEffect} (target ${claim.targetPower}) · resolves ${number(claim.resolvableEffect)}`
      : `  claim: ${claim.status} (${claim.reason})`,
  )
  lines.push(
    screen.status === 'simulated'
      ? `  screen: the best design reaches the top rung with probability ${number(screen.reachesTopRung.probability)}${screen.goesToTest ? ` and goes to test with ${number(screen.goesToTest.probability)}` : ''} at a lead of ${screen.effect}${screen.testRuns ? `; the claim runs its test with probability ${number(screen.testRuns.probability)}` : ''}`
      : `  screen: ${screen.status} (${screen.reason})`,
  )
  if (plan.flags.length > 0) lines.push('  flags:')
  for (const flag of plan.flags) {
    lines.push(`    ${flag.refuses ? '[refuses] ' : ''}${flag.code}: ${flag.message}`)
  }
  return lines.join('\n')
}

/** A planned-against-realized report as text. */
export function renderSearchPlanReport(
  report: SearchPlanReport | SearchPlanReportUnavailable,
): string {
  if (report.kind === 'search-plan-report-unavailable') {
    return `Planned against realized: unavailable (${report.reason})`
  }
  const number = (value: number | null) => (value === null ? 'unknown' : `${round(value)}`)
  const lines = [
    `Planned against realized${report.closing ? ` (closed: ${report.closing.reason})` : ' (open)'}:`,
    `  cells: ${report.totals.cells.realized} realized against ${number(report.totals.cells.planned)} expected (at most ${number(report.totals.cells.upper)}) · designs: ${report.designs.realized} against ${report.designs.planned}`,
  ]
  for (const row of report.rows) {
    lines.push(
      `    ${row.id}: ${row.realized.cells} cells on ${row.realized.designs} nodes against ${number(row.planned.cells)} on ${number(row.planned.designs)}`,
    )
  }
  const figure = (
    label: string,
    value: SearchPlanReportFigure | SearchPlanReport['totals']['days'],
  ) => `${label} ${number(value.realized)} against ${number(value.planned)}`
  lines.push(
    `  totals: ${[
      figure('days', report.totals.days),
      figure('tokens', report.totals.tokens),
      figure('list dollars', report.totals.listUsd),
      figure('seat percent', report.totals.seatPercent),
      figure('infrastructure dollars', report.totals.infrastructureUsd),
    ].join(' · ')}`,
  )
  const { planned, realized } = report.claim
  if (planned || realized) {
    lines.push(
      `  claim: ${realized ? `${realized.decision}, ${realized.tested} tested` : 'none'} against ${planned ? `${planned.test}, ${planned.tested} tested` : 'none planned'}`,
    )
  }
  lines.push(
    report.deviations.length === 0 ? '  deviations: none' : '  deviations:',
    ...report.deviations.map((line) => `    ${line}`),
  )
  return lines.join('\n')
}

// ── Tier validity ────────────────────────────────────────────────────

export interface SearchTierValidityRules {
  /** Fewest randomly promoted designs the rank agreement is tested on. Default 30. */
  minPromoted?: number
  /** Largest ratio between the two designs' dollars per cell for their spread
   * to count as measured at equal cost. Default: any known ratio. */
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

/**
 * The measurements a tier's validity is decided from. Nothing produces them
 * from a ledger yet: the designs promoted at random need a random-promotion
 * step no allocator has, so they are gathered by hand, by running the same
 * designs on both tiers.
 */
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
    /** Whether the spread was measured at equal cost: the ratio is known and
     * within `maxCostRatio` when that rule is set. */
    equalCost: boolean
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
  /** Every measurement the record holds supports selection on the tier. A
   * record without a rank agreement says nothing about the tier above; a plan
   * asks for one on every tier but the claim's. */
  valid: boolean
  /** Why the record is not valid; empty when it is. */
  reasons: string[]
}

const TIER_SCORE = 'tier-score'
const NEXT_TIER_SCORE = 'next-tier-score'

/**
 * Measure a tier's validity: the spread between two known-different designs
 * by the paired decision, at equal cost, and the rank agreement with the tier
 * above by a sealed measure validity study. The calibration designs sit
 * before the study's cut and fix the direction; the randomly promoted designs
 * sit after it and are the test, one independent unit each.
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
    costRatio !== null && (rules.maxCostRatio === undefined || costRatio <= rules.maxCostRatio)
  const reasons: string[] = []
  if (!decision.promote) {
    reasons.push(
      `the tier does not separate ${better.design} from ${worse.design}: its interval [${round(decision.low)}, ${round(decision.high)}] on ${decision.n} units does not clear 0`,
    )
  }
  if (!equalCost) {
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
  integer(owner, 'designs', input.designs, 0)
  if (input.tiers.length === 0) throw new ValidationError(`${owner}: at least one tier`)
  if (new Set(input.tiers.map((tier) => tier.id)).size !== input.tiers.length) {
    throw new ValidationError(`${owner}: tier ids must be unique`)
  }
  const tierIds = new Set(input.tiers.map((tier) => tier.id))
  const rungs = input.rungs.map((rung, index) => {
    integer(owner, `rungs[${index}].units`, rung.units, 1)
    const tasks = rung.tasks ?? rung.units
    integer(owner, `rungs[${index}].tasks`, tasks, rung.units)
    if (!tierIds.has(rung.tier)) {
      throw new ValidationError(`${owner}: rung ${index} names unknown tier ${rung.tier}`)
    }
    return { tier: rung.tier, units: rung.units, tasks }
  })
  if (!tierIds.has(input.claim.tier)) {
    throw new ValidationError(`${owner}: the claim names unknown tier ${input.claim.tier}`)
  }
  const eta = input.eta ?? 3
  integer(owner, 'eta', eta, 2)
  const trainUnits = input.trainUnits ?? 0
  integer(owner, 'trainUnits', trainUnits, 0)
  const trainTasks = input.trainTasks ?? trainUnits
  integer(owner, 'trainTasks', trainTasks, trainUnits)
  const randomPromotions = [...(input.randomPromotions ?? [])]
  const transitions = Math.max(0, rungs.length - 1)
  if (randomPromotions.length > transitions) {
    throw new ValidationError(
      `${owner}: ${randomPromotions.length} random promotions for ${transitions} rung transitions`,
    )
  }
  randomPromotions.forEach((count, index) => {
    integer(owner, `randomPromotions[${index}]`, count, 0)
  })
  const randomPromotionShare = input.randomPromotionShare ?? 0
  if (
    !Number.isFinite(randomPromotionShare) ||
    randomPromotionShare < 0 ||
    randomPromotionShare >= 1
  ) {
    throw new ValidationError(
      `${owner}: randomPromotionShare must be at least 0 and below 1, got ${randomPromotionShare}`,
    )
  }
  const { testUnits } = input.claim
  integer(owner, 'claim.testUnits', testUnits, 0)
  const testTasks = input.claim.testTasks ?? testUnits
  integer(owner, 'claim.testTasks', testTasks, testUnits)
  const finalists = input.claim.finalists ?? DEFAULT_SEARCH_CLAIM_MAX_FINALISTS
  integer(owner, 'claim.finalists', finalists, 1)
  const underpowered = input.claim.underpowered ?? 'no-test'
  if (underpowered !== 'no-test' && underpowered !== 'estimate' && underpowered !== 'test-every') {
    throw new ValidationError(
      `${owner}: claim.underpowered must be no-test, estimate or test-every`,
    )
  }
  const notRun = input.claim.notRun ?? null
  if (rungs.length === 0 && testUnits > 0 && notRun === null && input.designs > finalists) {
    throw new ValidationError(
      `${owner}: with no rung every design goes to test, and the claim tests ${finalists}; ${input.designs} designs need a rung to choose among them`,
    )
  }
  const minimumEffect = input.claim.minimumEffect ?? null
  if (minimumEffect !== null) positive(owner, 'claim.minimumEffect', minimumEffect)
  const repetitions = input.repetitions ?? 1
  integer(owner, 'repetitions', repetitions, 1)
  const attemptsPerCell = input.attemptsPerCell ?? 1
  if (!Number.isFinite(attemptsPerCell) || attemptsPerCell < 1) {
    throw new ValidationError(
      `${owner}: attemptsPerCell must be at least 1, got ${attemptsPerCell}`,
    )
  }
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
      floor: null,
    }
    if (input.noise.floor) {
      nonNegative(owner, 'noise.floor.difference', input.noise.floor.difference)
      integer(owner, 'noise.floor.units', input.noise.floor.units, 1)
      noise.floor = { ...input.noise.floor }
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
      boxMinutesPerCell: optional(
        `tier ${tier.id} rate.boxMinutesPerCell`,
        tier.rate.boxMinutesPerCell,
      ),
      source: tier.rate.source,
    },
    lanes: [...new Set(tier.lanes ?? [])].filter((lane) => lane !== tier.rate.lane).sort(),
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
  integer(owner, 'settings.tierMinPromoted', settings.tierMinPromoted, 0)
  if (settings.sizingMaxUnits !== null) {
    integer(owner, 'settings.sizingMaxUnits', settings.sizingMaxUnits, 1)
  }
  for (const key of [
    'refuseOverBalance',
    'refuseUnresolvable',
    'refuseUnvalidatedSelection',
    'refuseUnaffordable',
    'refusePoolShortfall',
    'refuseSharedCheckHost',
  ] as const) {
    if (typeof settings[key] !== 'boolean') {
      throw new ValidationError(`${owner}: settings.${key} must be true or false`)
    }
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
    rungs,
    eta,
    trainUnits,
    trainTasks,
    randomPromotions,
    randomPromotionShare,
    claim: {
      tier: input.claim.tier,
      testUnits,
      testTasks,
      finalists,
      minimumEffect,
      underpowered,
      notRun,
    },
    repetitions,
    attemptsPerCell,
    outcome,
    noise,
    infrastructure: {
      usdPerCell: optional('infrastructure.usdPerCell', input.infrastructure?.usdPerCell),
      usdPerBoxMinute: optional(
        'infrastructure.usdPerBoxMinute',
        input.infrastructure?.usdPerBoxMinute,
      ),
      balanceUsd: optional('infrastructure.balanceUsd', input.infrastructure?.balanceUsd),
    },
    check: input.check
      ? { hostMinutesPerCell: input.check.hostMinutesPerCell, sharedHost: input.check.sharedHost }
      : null,
    unusedTaskUnits: input.unusedTaskUnits ?? null,
    limits: {
      days: optional('limits.days', input.limits?.days),
      listUsd: optional('limits.listUsd', input.limits?.listUsd),
      seatPercent: optional('limits.seatPercent', input.limits?.seatPercent),
      cells: optional('limits.cells', input.limits?.cells),
      nodes: optional('limits.nodes', input.limits?.nodes),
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
