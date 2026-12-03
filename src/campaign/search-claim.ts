/**
 * The claim: the one statement a search makes about its nodes, made once, on
 * its sealed test split, after the search stops expanding.
 *
 * `planSearchClaim` fixes the claim's design from the ledger before any test
 * cell runs: the finalists, the estimator the paired decision will use, which
 * contrasts decide and which are only estimated, the family of decisions the
 * family-wise confidence is divided among, and a power check of every kind of
 * contrast on selection data. The kernel stores the plan on the ledger's
 * `claim` operation, so the ledger proves the design was fixed before the
 * test data existed. `decideSearchClaim` then reads the test cells of the root
 * and the finalists, which ran together, and decides each deciding contrast
 * with `decidePairedPromotion` at the Bonferroni confidence
 * `1 - 0.05 / family`.
 *
 * The header's `objective.claimForm` names the settings: how many finalists,
 * which contrasts beyond finalist against root, what a contrast that cannot
 * reach its planned power becomes, what is read from each unit, how much
 * judge error a shipped claim tolerates, and which grading methods decide.
 *
 * Every number is a pure function of the ledger: the power simulation is
 * seeded from the search's seed and the decisions from the digest of the test
 * cells they read, so a verifier with the same ledger gets the same claim.
 */

import { canonicalString, hashCanonical } from '../ledger-core/canonical'
import { decidePairedPromotion, type PairedPromotionDecision } from '../paired-promotion-decision'
import {
  type PairedPromotionAlternative,
  type PairedPromotionPowerCall,
  pairedPromotionPower,
} from '../paired-promotion-power'
import {
  type CensoredObservation,
  censoredPairedContrast,
  costToFirstEvent,
} from '../statistics/censored-paired'
import { meanConfidenceInterval } from '../statistics/descriptive'
import { mean } from '../statistics/mean'
import { bonferroniConfidence } from '../statistics/multiplicity'
import { normalizeSignedZero as plain } from '../statistics/normalize-signed-zero'
import { estimateNode, searchPosterior, seedFromDigest } from './estimate-node'
import {
  DEFAULT_SEARCH_CLAIM_MAX_FINALISTS,
  type ResolvedSearchClaimForm,
  resolveSearchClaimForm,
  searchClaimDecidingAll,
  searchClaimDecidingUnits,
  searchClaimFamily,
  searchClaimSetSize,
  searchJudgeError,
  searchJudgeErrorBlockers,
} from './search-ledger-constraints'
import { compareStrings } from './search-ledger-ordering'
import type {
  NodeEstimate,
  SearchClaim,
  SearchClaimContrast,
  SearchClaimDeciding,
  SearchClaimEstimator,
  SearchClaimFinalist,
  SearchClaimGradingStratum,
  SearchClaimJudgeError,
  SearchClaimOutcome,
  SearchClaimPower,
  SearchClaimTest,
  SearchCloseReason,
  SearchNodeDecision,
  SearchOpenedEvent,
  SearchSourceRef,
  SearchSplit,
} from './search-ledger-types'
import type { SearchCell, SearchStateView, SearchUnitScore } from './search-state'

const FAMILY_CONFIDENCE = 0.95
const TARGET_POWER = 0.8
const POWER_SIMULATIONS = 500
const RESAMPLES = 2000
/** Resamples a bootstrap interval keeps beyond each of its ends, at least. A
 * larger family asks for a narrower tail, and a tail of a few draws is noise. */
const TAIL_RESAMPLES = 16

type CostOutcome = Extract<SearchClaimOutcome, { kind: 'cost-to-first-correct' }>
type KnownPower = Extract<SearchClaimPower, { adequate: boolean }>
/** A finalist against the root, a pair of finalists, or the top-k set. */
export type SearchClaimContrastKind = 'root' | 'pairwise' | 'set'
type TestForm = 'decision' | 'estimate'

/**
 * Every rule and parameter the claim depends on. Its digest is the claim's
 * revision; change a value here whenever the procedure changes, so the
 * revision moves with it.
 */
const CLAIM_DEFINITION = {
  name: 'tangle.search-claim.2026-12',
  settings: `the header's objective.claimForm; absent fields take maxFinalists ${DEFAULT_SEARCH_CLAIM_MAX_FINALISTS}, no pairwise or set contrast, onUnresolvable estimate (refuse when the header reserves sealed final evidence), outcome score, no judge-error bound, no grading methods`,
  finalists: {
    score:
      "up to maxFinalists non-root nodes not decided invalid that scored every selection unit and beat the root's mean on the selection units they share, ranked by selection mean in the objective's direction, then registration order",
    costToFirstCorrect:
      'up to maxFinalists non-root nodes not decided invalid whose cost to the first correct answer was read on every selection unit and that reached a correct answer first on more selection units than the root did, ranked by that net count, then registration order',
  },
  familyConfidence: FAMILY_CONFIDENCE,
  family:
    'one decision per deciding finalist against the root, two per pair of finalists when the pairs decide, one for the set when it decides; at least 1; an estimate takes no share',
  correction: 'Bonferroni: every contrast at 1 - (1 - familyConfidence) / family',
  outcome: {
    score: 'the per-unit mean score',
    repeated:
      'the per-unit mean score over the scored runs; a unit with fewer than minReps scored runs is not read',
    complete:
      'a decision needs every deciding unit read on both sides with every run of it scored; an estimate reads what was scored',
    costToFirstCorrect:
      'per unit, runs in (repeat, task) order; a run is correct at correctAt or better in the objective direction; the cost is summed through the first correct run, and a run past capPerCell is cut at the cap without a correct answer; a unit with no correct run is censored at its runs times capPerCell, a horizon every node shares, or at Infinity without a cap; the usd meter needs a known dollar cost for every run and the tokens meter counts input, cached and output tokens; a unit with an unscored run or an unknown cost is not read; censoredPairedContrast orders each pair by Gehan rule into a win, a loss or neither',
  },
  units:
    'the test units whose grading method is in the primary set, or every test unit without one',
  estimator:
    'binary with scale s when every train, selection and test unit has one task at one repeat and every pre-test score is 0 or s; continuous otherwise, for a repeated outcome and for the set; binary with scale 1 on win and loss indicators for the cost outcome',
  power: {
    method:
      'pairedPromotionPower of the contrast decision in the family of the design, simulated at the minimum effect: the claim minimumEffect, or the cost outcome minimumEffect as a net share of units',
    variance: {
      root: 'the pooled selection variance of per-unit improvement over the root across every non-root node',
      pairwise:
        'the pooled selection variance of per-unit differences across every pair of the finalists',
      set: 'the selection variance of the per-unit mean improvement of the set over the root',
    },
    continuous: 'per-unit improvement normal with that variance',
    binary:
      'discordant units at that variance over 2 s^2 per side, shifted by minimumEffect / s; concordant units pass at the root selection pass rate',
    targetPower: TARGET_POWER,
    simulations: POWER_SIMULATIONS,
    seed: 'the first 32 bits of hashCanonical([search seed, kind, family])',
  },
  design: {
    finalists:
      'the best k candidates in rank order; a registered pairwise or set contrast needs 2, so when 2 or more candidates exist the claim tests at least 2',
    refuse:
      'the largest k whose test cells the unspent claim reserve and headroom cover and at which every contrast of k finalists the header registers decides and reaches the target power in that family; with none, the claim cannot resolve and no test cell runs',
    estimate:
      'among covered designs, the most deciding registered pairwise and set contrasts, then the most deciding finalists against the root (best first), then the fewest finalists, such that every deciding contrast reaches the target power in the family of the deciding contrasts; every other contrast is an estimate; with no deciding contrast, the fewest finalists the registered contrasts need, every contrast an estimate',
    reported:
      'each kind of contrast reports its power in the family of the design when it decides, and in that family with it added when it is an estimate',
  },
  decision: {
    call: 'decidePairedPromotion(control, node) on per-unit outcomes in the objective direction, with studentTVeto on the continuous estimator',
    threshold: 0,
    minPairs: 'every deciding unit',
    resamples: `the larger of ${RESAMPLES} and ${TAIL_RESAMPLES} divided by half of one minus the contrast confidence`,
    seed: "the first 32 bits of the finalist's test cellSetDigest; for a pair, a set or a grading stratum, of the digest of its kind and the cellSetDigests it reads",
    interval:
      "Tango's score interval on the binary estimator; the Student-t interval of the mean per-unit difference on the continuous estimator",
    pairwise: 'both directions; the node whose direction promotes is the better one',
    set: 'the per-unit mean of the first topK finalists against the root, continuous',
    estimate: 'the interval alone, at the claim confidence; it promotes nothing',
  },
  judgeError:
    'per node, the plant records of its scored test cells read by judgeErrorFromRecords: distinct plants are the units, a plant errs when any grading of it erred, and an undecided plant counts as an error in the upper bound; under a registered bound the root and the selected finalist each need every bounded rate to pass, its exact upper bound at or under the limit, and both the same plant sets',
  grading:
    'per grading method, each finalist against the root on the units of that method, as an estimate',
  select:
    'the finalist a decision promoted with the largest improvement; ties to the better selection rank',
  ship: 'a promoted finalist that scored every deciding unit, with the root, on held-out units, under a pinned judge within its registered error bound',
} as const

/** The claim procedure every `SearchClaim` and claim plan names. */
export const SEARCH_CLAIM_RULE: SearchSourceRef = {
  uri: 'npm:@tangle-network/agent-eval#searchClaim',
  revision: hashCanonical(CLAIM_DEFINITION),
}

/** The rule name decisions made by the claim record. */
export const SEARCH_CLAIM_RULE_NAME = CLAIM_DEFINITION.name

/**
 * The claim reserve a search needs: the root and its finalists on every test
 * task at `reps` repeats, each held at `cellUsd`. `finalists` is the header's
 * `claimForm.maxFinalists`, 3 when it names none. Declare at least this as
 * `budget.reservedClaimUsd`; `runSearch` refuses to start a capped search
 * with less.
 */
export function searchClaimReserveUsd(input: {
  testTasks: number
  reps: number
  cellUsd: number
  finalists?: number
}): number {
  const finalists = input.finalists ?? DEFAULT_SEARCH_CLAIM_MAX_FINALISTS
  return (1 + finalists) * input.testTasks * input.reps * input.cellUsd
}

/** The confidence of every contrast of a claim whose family holds `family` decisions. */
export function searchClaimConfidence(family: number): number {
  return bonferroniConfidence(FAMILY_CONFIDENCE, family)
}

/**
 * The claim's design, fixed before any test cell runs, and stored as the
 * `claim-plan` artifact of the ledger's `claim` operation.
 */
export interface SearchClaimPlan {
  kind: 'search-claim-plan'
  rule: SearchSourceRef
  /** Why expansion stopped; the search closes with this reason. */
  stopReason: SearchCloseReason
  /** Best first. Every one is decided `finalist` and named by the claim. */
  finalists: Array<{ nodeId: string; selectionMean: number }>
  /** The power check of a finalist against the root. */
  power: SearchClaimPower
  /** `run`: the root and the finalists run every test task. Otherwise the
   * claim closes with this decision and spends nothing on test cells. */
  test: 'run' | 'hold' | 'test-cannot-resolve'
  reason: string
  /** How the paired tests read the outcome. Present when the test runs. */
  estimator?: SearchClaimEstimator
  /** Decisions the family-wise confidence is divided among. Present when the test runs. */
  family?: number
  /** `estimate`: no finalist's test against the root decides. Present when the test runs. */
  form?: TestForm
  /** Which contrasts decide. Present when the test runs. */
  deciding?: SearchClaimDeciding
  /** The power check of the pairwise and set contrasts the header registers. */
  contrastPower?: { pairwise?: SearchClaimPower; set?: SearchClaimPower }
}

export interface PlanSearchClaimInput {
  stopReason: SearchCloseReason
  /** Repeats per test task. */
  reps: number
  /** Whether the budget admits the test cells of the root and `finalists`. */
  affordable(finalists: number): boolean
}

/** Fix the claim's design from a search that stopped expanding. */
export function planSearchClaim(
  state: SearchStateView,
  input: PlanSearchClaimInput,
): SearchClaimPlan {
  const header = requireHeader(state)
  const form = resolveSearchClaimForm(header)
  const root = state.rootNodeId!
  const plan = (
    finalists: SearchClaimPlan['finalists'],
    power: SearchClaimPower,
    test: SearchClaimPlan['test'],
    reason: string,
  ): SearchClaimPlan => ({
    kind: 'search-claim-plan',
    rule: SEARCH_CLAIM_RULE,
    stopReason: input.stopReason,
    finalists,
    power,
    test,
    reason,
  })
  const selectionUnits = unitIds(header.splits.selection.tasks)
  if (header.splits.test.tasks.length === 0) {
    return plan(
      [],
      { unknown: 'the search has no test split' },
      'hold',
      'the search has no test split, so it makes no claim',
    )
  }
  if (selectionUnits.length === 0) {
    return plan(
      [],
      { unknown: 'the search has no selection split to choose finalists on' },
      'hold',
      'the search has no selection split, so no finalist can be chosen without the test data',
    )
  }
  const cost = form.outcome.kind === 'cost-to-first-correct'
  const candidates = rankFinalists(state, form, selectionUnits)
  if (candidates.length === 0) {
    return plan(
      [],
      { unknown: 'no node went to test' },
      'hold',
      cost
        ? 'no node was read on every selection unit and reached a correct answer first on more of them than the root, so the search keeps the root'
        : "no node scored every selection unit and beat the root's selection mean, so the search keeps the root",
    )
  }
  const units = searchClaimDecidingUnits(header, form).length
  const estimator = claimEstimator(state, input.reps, form.outcome)
  const minimumEffect =
    form.outcome.kind === 'cost-to-first-correct'
      ? form.outcome.minimumEffect
      : header.objective.claim.minimumEffect
  const rootVariance = cost
    ? pooledGainVariance(
        state
          .nodeIds()
          .filter((nodeId) => nodeId !== root)
          .map((nodeId) => unitGains(state, header, form.outcome, nodeId, root)),
      )
    : searchPosterior(state, { split: 'selection' }).pooledVariance
  const rootPassRate = cost ? 0 : passRate(state.unitScores(root, 'selection'), estimator)
  const membersOf = (k: number) => candidates.slice(0, k).map((entry) => entry.nodeId)

  // Variances depend on the finalists, powers on the variance and the family;
  // both are memoized so a design search never simulates one power twice.
  const variances = new Map<string, number | null>()
  const varianceOf = (kind: SearchClaimContrastKind, k: number): number | null => {
    const key = `${kind}:${kind === 'root' ? 0 : k}`
    if (!variances.has(key)) {
      const members = membersOf(k)
      variances.set(
        key,
        kind === 'root'
          ? rootVariance
          : kind === 'pairwise'
            ? pooledGainVariance(
                members.flatMap((nodeId, index) =>
                  members
                    .slice(index + 1)
                    .map((other) => unitGains(state, header, form.outcome, nodeId, other)),
                ),
              )
            : pooledGainVariance([
                setGains(
                  state,
                  header,
                  form.outcome,
                  members.slice(0, searchClaimSetSize(form, k)),
                  root,
                ),
              ]),
      )
    }
    return variances.get(key)!
  }
  const missing: Record<SearchClaimContrastKind, string> = {
    root: 'no node shares 2 selection units with the root, so the variance is unknown',
    pairwise:
      'no two finalists share 2 selection units, so the variance of their difference is unknown',
    set: 'the set and the root share fewer than 2 selection units, so the variance is unknown',
  }
  const simulated = new Map<string, number>()
  const powerOf = (kind: SearchClaimContrastKind, k: number, family: number): SearchClaimPower => {
    if (minimumEffect === undefined) return { unknown: 'the claim declares no minimumEffect' }
    const variance = varianceOf(kind, k)
    if (variance === null) return { unknown: missing[kind] }
    return claimPower(
      {
        kind,
        units,
        finalists: k,
        family,
        minimumEffect,
        pooledVariance: variance,
        estimator: kind === 'set' ? { kind: 'continuous' } : estimator,
        rootPassRate,
        seed: header.policy.seed,
      },
      simulated,
    )
  }
  const decidingKinds = (deciding: SearchClaimDeciding): SearchClaimContrastKind[] => [
    ...(deciding.finalists > 0 ? (['root'] as const) : []),
    ...(deciding.pairwise ? (['pairwise'] as const) : []),
    ...(deciding.set ? (['set'] as const) : []),
  ]
  const resolves = (k: number, deciding: SearchClaimDeciding): boolean => {
    const family = searchClaimFamily(form, k, deciding)
    return decidingKinds(deciding).every((kind) => adequate(powerOf(kind, k, family)))
  }

  const most = candidates.length
  const registered = form.pairwise || form.topK !== null
  const fewest = registered && most >= 2 ? 2 : 1
  const ks = Array.from({ length: most - fewest + 1 }, (_, index) => most - index)
  const covered = new Set(ks.filter((k) => input.affordable(k)))

  // Every registered contrast decides: the only design `refuse` accepts, and
  // the first `estimate` prefers.
  const resolvesFully = (k: number) => resolves(k, searchClaimDecidingAll(form, k))
  let chosen: { k: number; deciding: SearchClaimDeciding } | null = null
  const fullK = ks.find((k) => covered.has(k) && resolvesFully(k))
  if (fullK !== undefined) chosen = { k: fullK, deciding: searchClaimDecidingAll(form, fullK) }
  if (chosen === null && form.onUnresolvable === 'estimate') {
    chosen = estimateDesign(form, most, fewest, covered, resolves)
  }

  if (chosen === null) {
    const k = fewest
    const deciding = searchClaimDecidingAll(form, k)
    const family = searchClaimFamily(form, k, deciding)
    const rootPower = powerOf('root', k, family)
    const extras = registeredPower(form, k, deciding, family, powerOf)
    const budgetBound = form.onUnresolvable === 'estimate' || ks.some(resolvesFully)
    const shortfall = [
      describePower('one finalist against the root', rootPower),
      ...(extras.pairwise ? [describePower('the pairwise contrasts', extras.pairwise)] : []),
      ...(extras.set ? [describePower('the set', extras.set)] : []),
    ].join('; ')
    return {
      ...plan(
        candidates.slice(0, k),
        rootPower,
        'test-cannot-resolve',
        budgetBound
          ? `the unspent claim reserve and headroom do not cover the test cells of the root and ${k} finalist${k === 1 ? '' : 's'}`
          : minimumEffect === undefined
            ? 'the claim declares no minimumEffect, so no test split can be shown to resolve it'
            : `no finalist count lets every registered contrast decide at power ${TARGET_POWER}: with ${k} finalist${k === 1 ? '' : 's'} at an improvement of ${minimumEffect} on ${units} test units and confidence ${round(searchClaimConfidence(family))} each, ${shortfall}`,
      ),
      ...(extras.pairwise || extras.set ? { contrastPower: extras } : {}),
    }
  }

  const { k, deciding } = chosen
  const family = searchClaimFamily(form, k, deciding)
  const confidence = searchClaimConfidence(family)
  const rootPower = powerOf(
    'root',
    k,
    deciding.finalists > 0
      ? family
      : searchClaimFamily(form, k, { ...deciding, finalists: Math.min(1, k) }),
  )
  const extras = registeredPower(form, k, deciding, family, powerOf)
  const each = `${k} finalist${k === 1 ? '' : 's'}`
  const at = `at an improvement of ${minimumEffect} on ${units} test units`
  const lead =
    deciding.finalists === k
      ? `${each} go to test and each against the root decides: power ${round((rootPower as KnownPower).powerAtMinimumEffect)} ${at} reaches ${TARGET_POWER} at confidence ${round(confidence)} each`
      : deciding.finalists > 0
        ? `${each} go to test; the best ${deciding.finalists} against the root decide${deciding.finalists === 1 ? 's' : ''} at power ${round((rootPower as KnownPower).powerAtMinimumEffect)} ${at} and confidence ${round(confidence)} each, and the other ${k - deciding.finalists} are estimates`
        : `${each} go to test and each against the root is an estimate: ${describePower('the power', rootPower)}`
  const extraNotes = [
    ...(extras.pairwise ? [describePower('pairwise contrasts', extras.pairwise)] : []),
    ...(extras.set ? [describePower(`the set of ${searchClaimSetSize(form, k)}`, extras.set)] : []),
  ]
  const nothing = decidingKinds(deciding).length === 0
  return {
    ...plan(
      candidates.slice(0, k),
      rootPower,
      'run',
      [
        lead,
        ...extraNotes,
        ...(nothing
          ? [
              `the claim reports each effect with its interval at confidence ${round(confidence)} and decides nothing`,
            ]
          : []),
      ].join('; '),
    ),
    estimator,
    family,
    form: deciding.finalists > 0 ? 'decision' : 'estimate',
    deciding,
    ...(extras.pairwise || extras.set ? { contrastPower: extras } : {}),
  }
}

/**
 * Under `estimate`, the covered design with the most deciding registered
 * contrasts beyond finalist against root, then the most deciding finalists,
 * then the fewest finalists; with none that decides anything, the fewest
 * finalists the registered contrasts need, every contrast an estimate. Null
 * when the budget covers no design.
 */
function estimateDesign(
  form: ResolvedSearchClaimForm,
  most: number,
  fewest: number,
  covered: ReadonlySet<number>,
  resolves: (k: number, deciding: SearchClaimDeciding) => boolean,
): { k: number; deciding: SearchClaimDeciding } | null {
  const extras = [
    { pairwise: true, set: true },
    { pairwise: true, set: false },
    { pairwise: false, set: true },
    { pairwise: false, set: false },
  ].filter((subset) => (!subset.pairwise || form.pairwise) && (!subset.set || form.topK !== null))
  for (const subset of extras) {
    const needsPair = subset.pairwise || subset.set
    for (let decided = most; decided >= 0; decided--) {
      if (decided === 0 && !needsPair) continue
      for (let k = Math.max(decided, fewest, needsPair ? 2 : 1); k <= most; k++) {
        if (!covered.has(k)) continue
        const deciding = { finalists: decided, pairwise: subset.pairwise, set: subset.set }
        if (resolves(k, deciding)) return { k, deciding }
      }
    }
  }
  return covered.has(fewest)
    ? { k: fewest, deciding: { finalists: 0, pairwise: false, set: false } }
    : null
}

/** The power of each kind the header registers beyond finalist against root,
 * in the design's family when it decides and with it added when it does not. */
function registeredPower(
  form: ResolvedSearchClaimForm,
  k: number,
  deciding: SearchClaimDeciding,
  family: number,
  powerOf: (kind: SearchClaimContrastKind, k: number, family: number) => SearchClaimPower,
): { pairwise?: SearchClaimPower; set?: SearchClaimPower } {
  const notMade = (contrast: string): SearchClaimPower => ({
    unknown: `${k} finalist${k === 1 ? '' : 's'} went to test, and ${contrast} needs 2`,
  })
  return {
    ...(form.pairwise
      ? {
          pairwise:
            k < 2
              ? notMade('a pairwise contrast')
              : powerOf(
                  'pairwise',
                  k,
                  deciding.pairwise
                    ? family
                    : searchClaimFamily(form, k, { ...deciding, pairwise: true }),
                ),
        }
      : {}),
    ...(form.topK !== null
      ? {
          set:
            searchClaimSetSize(form, k) === 0
              ? notMade('a set contrast')
              : powerOf(
                  'set',
                  k,
                  deciding.set ? family : searchClaimFamily(form, k, { ...deciding, set: true }),
                ),
        }
      : {}),
  }
}

/** A decision is allowed only when its power was shown to reach the target. */
function adequate(power: SearchClaimPower): boolean {
  return 'adequate' in power && power.adequate
}

function describePower(label: string, power: SearchClaimPower): string {
  return 'adequate' in power
    ? `${label}: power ${round(power.powerAtMinimumEffect)} in a family of ${power.family}${power.adequate ? '' : `, below ${TARGET_POWER}, so an estimate`}`
    : `${label}: an estimate, because ${power.unknown}`
}

/** A node decision the claim makes, ready for `recorder.decideNode`. */
export interface SearchClaimDecision {
  nodeId: string
  decision: SearchNodeDecision
  basis: NodeEstimate | null
  rule: string
  reason: string
}

/**
 * Decide the claim from the test cells of the root and the finalists. Call it
 * once every claim cell is settled or cancelled. It returns the claim and the
 * terminal decisions of the root and every finalist.
 */
export function decideSearchClaim(
  state: SearchStateView,
  plan: SearchClaimPlan,
): { claim: SearchClaim; decisions: SearchClaimDecision[] } {
  const header = requireHeader(state)
  const root = state.rootNodeId!
  const rootScored = (['train', 'selection', 'test'] as const).some(
    (split) => state.scoredCells(root, split).length > 0,
  )
  const keepRoot = rootScored ? root : null
  const rule = SEARCH_CLAIM_RULE_NAME
  const decisions: SearchClaimDecision[] = []

  if (plan.test !== 'run') {
    for (const finalist of plan.finalists) {
      decisions.push({
        nodeId: finalist.nodeId,
        decision: { status: 'rejected' },
        basis: null,
        rule,
        reason: `no test cell ran: ${plan.reason}`,
      })
    }
    decisions.push(rootDecision(root, rootScored ? 'kept' : 'unscored', rule, plan.reason))
    return {
      claim: {
        rule: SEARCH_CLAIM_RULE,
        confidence: FAMILY_CONFIDENCE,
        power: plan.power,
        finalists: plan.finalists.map((finalist) => ({
          nodeId: finalist.nodeId,
          estimate: null,
          test: null,
          promote: false,
        })),
        selected: keepRoot,
        decision: plan.test,
        reason: plan.reason,
        ...(plan.contrastPower ? { contrastPower: plan.contrastPower } : {}),
      },
      decisions,
    }
  }

  const design = claimDesign(header, {
    finalists: plan.finalists.length,
    family: plan.family,
    estimator: plan.estimator,
    power: plan.power,
    deciding: plan.deciding,
  })
  const { form, k, family, confidence, units, deciding } = design
  const rootArm = readArm(state, design, root)
  const arms = new Map(plan.finalists.map(({ nodeId }) => [nodeId, readArm(state, design, nodeId)]))
  const tested = plan.finalists.map(({ nodeId }, rank) => {
    const estimate = estimateNode(state, nodeId, { against: root, split: 'test' })
    const result = contrast({
      control: rootArm,
      node: arms.get(nodeId)!,
      units,
      design,
      estimator: design.estimator,
      form: rank < deciding.finalists ? 'decision' : 'estimate',
      seed: seedFromDigest(estimate.cellSetDigest),
    })
    return { nodeId, estimate, ...result }
  })
  const digestOf = new Map(tested.map((entry) => [entry.nodeId, entry.estimate.cellSetDigest]))

  const contrasts: SearchClaimContrast[] = []
  if (form.pairwise) {
    for (const [index, { nodeId }] of plan.finalists.entries()) {
      for (const { nodeId: against } of plan.finalists.slice(index + 1)) {
        const seed = seedFromDigest(
          hashCanonical(['pairwise', digestOf.get(nodeId)!, digestOf.get(against)!]),
        )
        const pair = {
          units,
          design,
          estimator: design.estimator,
          form: (deciding.pairwise ? 'decision' : 'estimate') as TestForm,
          seed,
        }
        const forward = contrast({ ...pair, control: arms.get(against)!, node: arms.get(nodeId)! })
        const backward = contrast({ ...pair, control: arms.get(nodeId)!, node: arms.get(against)! })
        contrasts.push({
          kind: 'pairwise',
          nodeId,
          against,
          test: forward.test,
          better: forward.promote ? nodeId : backward.promote ? against : null,
        })
      }
    }
  }
  const setSize = searchClaimSetSize(form, k)
  if (setSize > 0) {
    const nodes = plan.finalists.slice(0, setSize).map((finalist) => finalist.nodeId)
    const result = contrast({
      control: rootArm,
      node: meanArm(nodes.map((nodeId) => arms.get(nodeId)!)),
      units,
      design,
      estimator: { kind: 'continuous' },
      form: deciding.set ? 'decision' : 'estimate',
      seed: seedFromDigest(hashCanonical(['set', ...nodes.map((nodeId) => digestOf.get(nodeId)!)])),
    })
    contrasts.push({
      kind: 'set',
      nodes,
      against: root,
      test: result.test,
      promote: result.promote,
    })
  }

  const judgeError = judgeErrors(state, form, [
    root,
    ...plan.finalists.map((entry) => entry.nodeId),
  ])
  const promoted = tested
    .map((entry, rank) => ({ ...entry, rank }))
    .filter((entry) => entry.promote)
    .sort((a, b) => b.improvement! - a.improvement! || a.rank - b.rank)
  const winner = promoted[0] ?? null
  const blockers: string[] = []
  if (!header.splits.heldOutUnits) blockers.push('the test units also appear in train or selection')
  if ('unknown' in header.objective.judge) blockers.push('the judge is not pinned')
  if (winner !== null) {
    blockers.push(...searchJudgeErrorBlockers(form, judgeError, root, winner.nodeId))
  }
  const ship = winner !== null && blockers.length === 0
  const selected = ship ? winner.nodeId : keepRoot
  const note =
    family === k && deciding.finalists === k
      ? `${k} finalist${k === 1 ? '' : 's'}, family-wise ${FAMILY_CONFIDENCE}`
      : `${k} finalist${k === 1 ? '' : 's'}, ${family} decision${family === 1 ? '' : 's'}, family-wise ${FAMILY_CONFIDENCE}`
  const subject =
    units.length === unitIds(header.splits.test.tasks).length ? 'test' : 'primary test'
  const closest = [...tested]
    .filter((entry) => entry.test !== null)
    .sort((a, b) => (b.test!.delta - a.test!.delta) * improvementSign(design))[0]
  const measured = closest
    ? `finalist ${closest.nodeId} measured ${round(closest.test!.delta)} [${round(closest.test!.interval[0])}, ${round(closest.test!.interval[1])}] against the root at confidence ${round(confidence)} (${note})`
    : `no finalist and the root were read on a common ${subject} unit (${note})`
  const extrasDecide = deciding.pairwise || deciding.set
  const reason = ship
    ? `finalist ${winner.nodeId} beat the root on the ${units.length} ${subject} units at confidence ${round(confidence)} (${note})`
    : winner !== null
      ? `finalist ${winner.nodeId} beat the root, but the claim cannot ship: ${blockers.join('; ')}`
      : deciding.finalists === 0
        ? extrasDecide
          ? `no finalist against the root decides, so the claim keeps the root and reports those as estimates: ${measured}`
          : `the claim reports estimates and decides nothing: ${measured}`
        : `no deciding finalist beat the root on the ${subject} split at confidence ${round(confidence)} (${note})`

  for (const entry of tested) {
    decisions.push({
      nodeId: entry.nodeId,
      decision: { status: ship && entry.nodeId === winner!.nodeId ? 'selected' : 'rejected' },
      basis: entry.estimate,
      rule,
      reason:
        ship && entry.nodeId === winner!.nodeId
          ? reason
          : entry.promote
            ? ship
              ? `promoted, but finalist ${winner!.nodeId} improved more on the test split`
              : reason
            : entry.why,
    })
  }
  decisions.push(
    rootDecision(root, ship ? 'replaced' : rootScored ? 'kept' : 'unscored', rule, reason),
  )
  const finalists: SearchClaimFinalist[] = tested.map((entry) => ({
    nodeId: entry.nodeId,
    estimate: entry.estimate,
    test: entry.test,
    promote: entry.promote,
  }))
  const grading = gradingStrata(header, design, rootArm, arms, digestOf)
  const censoring = censoringSummary(units, [[root, rootArm], ...arms])
  return {
    claim: {
      rule: SEARCH_CLAIM_RULE,
      confidence: FAMILY_CONFIDENCE,
      power: plan.power,
      finalists,
      selected,
      decision: ship ? 'ship' : 'hold',
      reason,
      form: deciding.finalists > 0 ? 'decision' : 'estimate',
      deciding,
      family,
      estimator: design.estimator,
      outcome: form.outcome,
      ...(contrasts.length > 0 ? { contrasts } : {}),
      ...(plan.contrastPower ? { contrastPower: plan.contrastPower } : {}),
      ...(judgeError.length > 0 ? { judgeError } : {}),
      ...(grading.length > 0 ? { grading } : {}),
      ...(censoring.length > 0 ? { censoring } : {}),
    },
    decisions,
  }
}

/** Whether a closed search's claim is the one its own ledger supports. */
export type SearchClaimVerification =
  | { status: 'verified' }
  /** The claim differs from the one the claim rule makes from the ledger. */
  | { status: 'mismatch'; differences: string[] }
  /** The claim names a rule revision this code does not implement, so this
   * code can neither confirm nor refute it. */
  | { status: 'unknown'; reason: string }

/**
 * Make a closed search's claim again from its ledger alone and compare it with
 * the recorded one, byte for byte: the power checks, the finalists, which
 * contrasts decide, each finalist's test estimate and interval, every
 * contrast, the judge error, the results by grading method, the selection,
 * the decision and the reason. A producer's claim is not evidence until this
 * holds; a store keeps what this function derives, not what the producer
 * wrote.
 *
 * It needs no blob, so it works on a store that keeps digests only. The
 * finalists are the nodes the ledger decided `finalist`, in decision order.
 * The one input the ledger cannot replay is whether the budget covered k
 * finalists' test cells; the claim cells that ran answer it (none ran: the
 * budget covered none). Test repeats come from the claim cells too; without
 * test cells, the recorded estimator stands for them (binary needs one repeat,
 * so any other count reproduces continuous).
 *
 * Returns null for a search that made no claim.
 */
export function verifySearchClaim(state: SearchStateView): SearchClaimVerification | null {
  const closed = state.closed
  if (!closed) {
    throw new Error(`search ${state.searchId} is open; its claim is made when it closes`)
  }
  const recorded = closed.claim
  if (recorded === null) return null
  if (recorded.rule.revision !== SEARCH_CLAIM_RULE.revision) {
    return {
      status: 'unknown',
      reason: `the claim names rule revision ${recorded.rule.revision}; this code implements ${SEARCH_CLAIM_RULE.revision}`,
    }
  }
  const claimCells = state.cells().filter((cell) => cell.stage === 'claim')
  const decided = state
    .nodes()
    .flatMap((node) => {
      const first = node.decisions.find((record) => record.decision.status === 'finalist')
      return first ? [{ nodeId: node.nodeId, sequence: first.sequence }] : []
    })
    .sort((a, b) => a.sequence - b.sequence)
    .map((entry) => entry.nodeId)
  const reps =
    claimCells.length > 0
      ? 1 + Math.max(...claimCells.map((cell) => cell.rep))
      : 'adequate' in recorded.power && recorded.power.estimator.kind === 'binary'
        ? 1
        : 2
  const plan = planSearchClaim(state, {
    stopReason: closed.reason,
    reps,
    affordable: (finalists) => claimCells.length > 0 && finalists <= decided.length,
  })
  const differences: string[] = []
  const planned = plan.finalists.map((finalist) => finalist.nodeId)
  if (canonicalString(planned) !== canonicalString(decided)) {
    differences.push(
      `finalists: the rule picks [${planned.join(', ')}], the ledger decided [${decided.join(', ')}]`,
    )
  }
  if ((plan.test === 'run') !== claimCells.length > 0) {
    differences.push(
      `test: the plan ${plan.test === 'run' ? 'runs' : 'skips'} the test cells, and ${claimCells.length} ran`,
    )
  }
  const expected = decideSearchClaim(state, plan).claim
  for (const key of [
    'decision',
    'selected',
    'confidence',
    'power',
    'reason',
    'form',
    'deciding',
    'family',
    'estimator',
    'outcome',
    'contrasts',
    'contrastPower',
    'judgeError',
    'grading',
    'censoring',
  ] as const) {
    const want = canonicalString(expected[key] ?? null)
    const have = canonicalString(recorded[key] ?? null)
    if (want !== have) {
      differences.push(`${key}: the ledger supports ${want}, the claim records ${have}`)
    }
  }
  const count = Math.max(expected.finalists.length, recorded.finalists.length)
  for (let index = 0; index < count; index++) {
    const want = expected.finalists[index]
    const have = recorded.finalists[index]
    if (canonicalString(want ?? null) === canonicalString(have ?? null)) continue
    const fields = (['nodeId', 'promote', 'test', 'estimate'] as const).filter(
      (field) => canonicalString(want?.[field] ?? null) !== canonicalString(have?.[field] ?? null),
    )
    differences.push(
      `finalist ${index + 1} (${have?.nodeId ?? want?.nodeId}): ${fields.join(', ')} differ from what the ledger supports`,
    )
  }
  return differences.length === 0 ? { status: 'verified' } : { status: 'mismatch', differences }
}

/**
 * The paired decision a closed search's claim made for one finalist it
 * tested: `decidePairedPromotion` on per-unit test outcomes with the root as
 * control, in the objective's direction (its `delta` is the improvement), at
 * the claim's Bonferroni confidence, with the claim's estimator, resamples
 * and seed. A consumer cites it with the claim as the evidence that promoted
 * the finalist, instead of deciding a second time from the same cells. On
 * the continuous estimator the claim records the decision's `studentT`
 * interval, which the decision had to clear beside its paired bootstrap.
 *
 * It is made again from the ledger alone and must reproduce the claim's
 * recorded test for the finalist byte for byte; it throws when it does not,
 * when the search is open, and when the claim names a rule revision this code
 * does not implement. Returns null when the claim tested no such finalist,
 * and when its test of the finalist is an estimate, which decides nothing.
 */
export function searchClaimDecision(
  state: SearchStateView,
  nodeId: string,
): PairedPromotionDecision | null {
  const closed = state.closed
  if (!closed) {
    throw new Error(`search ${state.searchId} is open; its claim is made when it closes`)
  }
  const claim = closed.claim
  if (claim === null) return null
  if (claim.rule.revision !== SEARCH_CLAIM_RULE.revision) {
    throw new Error(
      `the claim of search ${state.searchId} names rule revision ${claim.rule.revision}; this code implements ${SEARCH_CLAIM_RULE.revision}`,
    )
  }
  const finalist = claim.finalists.find((entry) => entry.nodeId === nodeId)
  if (finalist === undefined || finalist.test === null || finalist.test.form === 'estimate') {
    return null
  }
  const header = requireHeader(state)
  const root = state.rootNodeId!
  const design = claimDesign(header, {
    finalists: claim.finalists.length,
    family: claim.family,
    estimator: claim.estimator,
    power: claim.power,
    deciding: claim.deciding,
  })
  const estimate = estimateNode(state, nodeId, { against: root, split: 'test' })
  const tested = contrast({
    control: readArm(state, design, root),
    node: readArm(state, design, nodeId),
    units: design.units,
    design,
    estimator: design.estimator,
    form: 'decision',
    seed: seedFromDigest(estimate.cellSetDigest),
  })
  if (tested.decision === null || canonicalString(tested.test) !== canonicalString(finalist.test)) {
    throw new Error(
      `search ${state.searchId}: the ledger does not reproduce the claim's test of ${nodeId}; verify the claim with verifySearchClaim`,
    )
  }
  return tested.decision
}

/** What every paired test of one claim shares. */
interface ClaimDesign {
  form: ResolvedSearchClaimForm
  /** Finalists that went to test. */
  k: number
  deciding: SearchClaimDeciding
  family: number
  /** The confidence of every contrast. */
  confidence: number
  estimator: SearchClaimEstimator
  /** The units the claim decides on. */
  units: string[]
  maximize: boolean
}

function claimDesign(
  header: SearchOpenedEvent,
  recorded: {
    finalists: number
    family: number | undefined
    estimator: SearchClaimEstimator | undefined
    power: SearchClaimPower
    deciding: SearchClaimDeciding | undefined
  },
): ClaimDesign {
  const form = resolveSearchClaimForm(header)
  const estimator =
    recorded.estimator ?? ('adequate' in recorded.power ? recorded.power.estimator : undefined)
  if (estimator === undefined) {
    throw new Error('a claim that runs its test cells fixes its estimator first')
  }
  const deciding = recorded.deciding ?? searchClaimDecidingAll(form, recorded.finalists)
  const family = recorded.family ?? searchClaimFamily(form, recorded.finalists, deciding)
  return {
    form,
    k: recorded.finalists,
    deciding,
    family,
    confidence: searchClaimConfidence(family),
    estimator,
    units: searchClaimDecidingUnits(header, form),
    maximize: header.objective.direction === 'maximize',
  }
}

/** +1 when a larger recorded delta is an improvement, else -1. */
function improvementSign(design: ClaimDesign): number {
  return design.maximize || design.form.outcome.kind === 'cost-to-first-correct' ? 1 : -1
}

/** Bootstrap resamples the claim's continuous decision runs at `confidence`. */
export function searchClaimResamples(confidence: number): number {
  return resamplesAt(confidence)
}

/** Bootstrap resamples for an interval at `confidence`. */
function resamplesAt(confidence: number): number {
  return Math.max(RESAMPLES, Math.ceil(TAIL_RESAMPLES / ((1 - confidence) / 2)))
}

/**
 * The binary alternative of the claim's power check: per unit, the rate at
 * which a finalist passes where the root fails (`win`) and fails where the
 * root passes (`loss`). `discordance` is either rate with no effect.
 */
export function searchClaimBinaryAlternative(input: {
  minimumEffect: number
  pooledVariance: number
  scale: number
}): { discordance: number; win: number; loss: number } {
  const s = input.scale
  const shift = Math.min(1, input.minimumEffect / s)
  const discordance = Math.min(0.5, input.pooledVariance / (2 * s * s))
  const loss = Math.max(0, discordance - shift / 2)
  const win = Math.min(1 - loss, loss + shift)
  return { discordance, win, loss }
}

function rootDecision(
  root: string,
  fate: 'kept' | 'replaced' | 'unscored',
  rule: string,
  reason: string,
): SearchClaimDecision {
  return {
    nodeId: root,
    decision: { status: fate === 'kept' ? 'selected' : 'rejected' },
    basis: null,
    rule,
    reason:
      fate === 'kept'
        ? `the search keeps the root: ${reason}`
        : fate === 'replaced'
          ? `a finalist replaces the root: ${reason}`
          : 'the root has no scored cell, so the search keeps nothing',
  }
}

/**
 * Nodes eligible to go to test, best first, at most `maxFinalists`. Under the
 * cost outcome a node is read the way the claim reads it: by which of it and
 * the root reached a correct answer first on each selection unit, so a node
 * as accurate as the root but cheaper is a candidate.
 */
function rankFinalists(
  state: SearchStateView,
  form: ResolvedSearchClaimForm,
  selectionUnits: readonly string[],
): Array<{ nodeId: string; selectionMean: number }> {
  const header = requireHeader(state)
  const maximize = header.objective.direction === 'maximize'
  const sign = maximize ? 1 : -1
  const root = state.rootNodeId!
  const rootMeans = new Map(
    state.unitScores(root, 'selection').map((unit) => [unit.unitId, unit.mean]),
  )
  const cost = form.outcome.kind === 'cost-to-first-correct'
  const rootCost = cost ? readOutcome(state, form.outcome, maximize, root, 'selection') : null
  const ranked: Array<{ nodeId: string; selectionMean: number; gain: number; ordinal: number }> = []
  for (const node of state.nodes()) {
    if (node.nodeId === root || node.status === 'invalid') continue
    const units = state.unitScores(node.nodeId, 'selection')
    if (units.length !== selectionUnits.length) continue
    let gain = 0
    let shared = 0
    if (rootCost !== null) {
      const arm = readOutcome(state, form.outcome, maximize, node.nodeId, 'selection')
      if (arm.values.size !== selectionUnits.length) continue
      const { before, after } = pairArms(rootCost, arm, selectionUnits, maximize)
      shared = before.length
      gain =
        after.reduce((sum, value) => sum + value, 0) - before.reduce((sum, value) => sum + value, 0)
    } else {
      for (const unit of units) {
        const rootMean = rootMeans.get(unit.unitId)
        if (rootMean === undefined) continue
        gain += sign * (unit.mean - rootMean)
        shared += 1
      }
    }
    if (shared === 0 || gain <= 0) continue
    ranked.push({
      nodeId: node.nodeId,
      selectionMean: mean(units.map((unit) => unit.mean)),
      gain,
      ordinal: node.ordinal,
    })
  }
  ranked.sort((a, b) =>
    cost
      ? b.gain - a.gain || a.ordinal - b.ordinal
      : sign * (b.selectionMean - a.selectionMean) || a.ordinal - b.ordinal,
  )
  return ranked
    .slice(0, form.maxFinalists)
    .map(({ nodeId, selectionMean }) => ({ nodeId, selectionMean }))
}

/**
 * The paired decision's estimator, fixed from pre-test data. A per-unit mean
 * is binary only when each unit holds one task at one repeat and every score
 * seen before the test is 0 or one positive value. A repeated outcome is a
 * mean of runs, which is continuous. The cost outcome compares win and loss
 * indicators, which are binary by construction.
 */
function claimEstimator(
  state: SearchStateView,
  reps: number,
  outcome: SearchClaimOutcome,
): SearchClaimEstimator {
  if (outcome.kind === 'cost-to-first-correct') return { kind: 'binary', scale: 1 }
  if (outcome.kind === 'repeated') return { kind: 'continuous' }
  const header = requireHeader(state)
  const oneTaskPerUnit = (['train', 'selection', 'test'] as const).every((split) => {
    const tasks = header.splits[split].tasks
    return unitIds(tasks).length === tasks.length
  })
  if (!oneTaskPerUnit || reps !== 1) return { kind: 'continuous' }
  let scale: number | null = null
  for (const nodeId of state.nodeIds()) {
    for (const split of ['train', 'selection'] as const) {
      for (const cell of state.scoredCells(nodeId, split)) {
        if (cell.score === 0) continue
        if (cell.score < 0 || (scale !== null && cell.score !== scale))
          return { kind: 'continuous' }
        scale = cell.score
      }
    }
  }
  return scale === null ? { kind: 'continuous' } : { kind: 'binary', scale }
}

function passRate(units: readonly SearchUnitScore[], estimator: SearchClaimEstimator): number {
  if (estimator.kind !== 'binary' || units.length === 0) return 0
  return units.filter((unit) => unit.mean === estimator.scale).length / units.length
}

/** What one node recorded on each unit of a split, in the claim's outcome. */
type Arm =
  /** A unit with fewer scored runs than a repeated outcome registers is
   * absent; `incomplete` names the units with a run that was not scored. */
  | { kind: 'score'; values: Map<string, number>; incomplete: Set<string> }
  /** A unit with an unscored run or an unknown cost is absent. */
  | { kind: 'cost'; values: Map<string, CensoredObservation> }

function readArm(state: SearchStateView, design: ClaimDesign, nodeId: string): Arm {
  return readOutcome(state, design.form.outcome, design.maximize, nodeId, 'test')
}

function readOutcome(
  state: SearchStateView,
  outcome: SearchClaimOutcome,
  maximize: boolean,
  nodeId: string,
  split: SearchSplit,
): Arm {
  const byUnit = new Map<string, SearchCell[]>()
  for (const cell of state.cells({ nodeId })) {
    if (cell.split !== split) continue
    const cells = byUnit.get(cell.unitId)
    if (cells) cells.push(cell)
    else byUnit.set(cell.unitId, [cell])
  }
  if (outcome.kind !== 'cost-to-first-correct') {
    const minRuns = outcome.kind === 'repeated' ? outcome.minReps : 1
    const values = new Map<string, number>()
    for (const unit of state.unitScores(nodeId, split)) {
      if (unit.count >= minRuns) values.set(unit.unitId, unit.mean)
    }
    const incomplete = new Set<string>()
    for (const [unitId, cells] of byUnit) {
      if (cells.some((cell) => cell.score === null)) incomplete.add(unitId)
    }
    return { kind: 'score', values, incomplete }
  }
  const values = new Map<string, CensoredObservation>()
  for (const [unitId, cells] of byUnit) {
    const runs: Array<{ cost: number; event: boolean }> = []
    for (const cell of cells.sort((a, b) => a.rep - b.rep || compareStrings(a.taskId, b.taskId))) {
      const cost = runCost(cell, outcome)
      if (cell.score === null || cost === null) break
      runs.push({
        cost,
        event: maximize ? cell.score >= outcome.correctAt : cell.score <= outcome.correctAt,
      })
    }
    if (runs.length === cells.length) {
      values.set(unitId, costToFirstEvent(runs, outcome.capPerCell ?? null))
    }
  }
  return { kind: 'cost', values }
}

/**
 * What a run spent on the registered meter; null when the ledger does not
 * know. Tokens count the cached prompt as well: the ledger keeps cached
 * tokens apart from input tokens, and two arms that differ in cache use
 * would otherwise be compared on a meter that omits one arm's prompt.
 */
function runCost(cell: SearchCell, outcome: CostOutcome): number | null {
  if (outcome.meter === 'usd') {
    return cell.costKnown && cell.subscriptionAttempts === 0 ? cell.spentUsd : null
  }
  return cell.tokensKnown
    ? cell.tokens.inputTokens + cell.tokens.cachedTokens + cell.tokens.outputTokens
    : null
}

/** The per-unit mean of several score arms, on the units every one holds. */
function meanArm(arms: readonly Arm[]): Arm {
  const scores = arms.flatMap((arm) => (arm.kind === 'score' ? [arm] : []))
  const first = scores[0]
  if (first === undefined || scores.length !== arms.length) {
    throw new Error('a set contrast averages score outcomes')
  }
  const values = new Map<string, number>()
  for (const unitId of first.values.keys()) {
    const members = scores.flatMap((arm) => {
      const value = arm.values.get(unitId)
      return value === undefined ? [] : [value]
    })
    if (members.length === scores.length) values.set(unitId, mean(members))
  }
  const incomplete = new Set(scores.flatMap((arm) => [...arm.incomplete]))
  return { kind: 'score', values, incomplete }
}

/**
 * The paired samples of a contrast on `units`: `after - before` is the
 * node's improvement over the control. Scores pair in the objective's
 * direction. Costs pair through `censoredPairedContrast`, as indicators of
 * which side reached a correct answer first, so the difference is +1, -1 or 0.
 */
function pairArms(
  control: Arm,
  node: Arm,
  units: readonly string[],
  maximize: boolean,
): { before: number[]; after: number[] } {
  if (control.kind === 'cost' && node.kind === 'cost') {
    const controls: CensoredObservation[] = []
    const nodes: CensoredObservation[] = []
    for (const unitId of units) {
      const controlCost = control.values.get(unitId)
      const nodeCost = node.values.get(unitId)
      if (controlCost === undefined || nodeCost === undefined) continue
      controls.push(controlCost)
      nodes.push(nodeCost)
    }
    if (controls.length === 0) return { before: [], after: [] }
    const ordered = censoredPairedContrast(controls, nodes)
    return { before: ordered.control, after: ordered.treatment }
  }
  const before: number[] = []
  const after: number[] = []
  if (control.kind === 'score' && node.kind === 'score') {
    for (const unitId of units) {
      const controlMean = control.values.get(unitId)
      const nodeMean = node.values.get(unitId)
      if (controlMean === undefined || nodeMean === undefined) continue
      before.push(maximize ? controlMean : nodeMean)
      after.push(maximize ? nodeMean : controlMean)
    }
  }
  return { before, after }
}

/** Per-unit improvement of `nodeId` over `against` on the selection units both hold. */
function unitGains(
  state: SearchStateView,
  header: SearchOpenedEvent,
  outcome: SearchClaimOutcome,
  nodeId: string,
  against: string,
): number[] {
  const maximize = header.objective.direction === 'maximize'
  // A registered run count belongs to the test; the selection split is read as it ran.
  const read = outcome.kind === 'repeated' ? ({ kind: 'score' } as const) : outcome
  const node = readOutcome(state, read, maximize, nodeId, 'selection')
  const control = readOutcome(state, read, maximize, against, 'selection')
  const { before, after } = pairArms(control, node, [...node.values.keys()], maximize)
  return after.map((value, index) => value - before[index]!)
}

/** Per-unit improvement of the mean of `members` over the root on selection. */
function setGains(
  state: SearchStateView,
  header: SearchOpenedEvent,
  outcome: SearchClaimOutcome,
  members: readonly string[],
  root: string,
): number[] {
  if (outcome.kind === 'cost-to-first-correct') return []
  const each = members.map(
    (nodeId) =>
      new Map(
        state.unitScores(nodeId, 'selection').map((unit) => [unit.unitId, unit.mean] as const),
      ),
  )
  const sign = header.objective.direction === 'maximize' ? 1 : -1
  const gains: number[] = []
  for (const unit of state.unitScores(root, 'selection')) {
    const values = each.flatMap((means) => {
      const value = means.get(unit.unitId)
      return value === undefined ? [] : [value]
    })
    if (values.length === each.length) gains.push(sign * (mean(values) - unit.mean))
  }
  return gains
}

/** Between-unit variance pooled over samples of 2 or more units; null without one. */
function pooledGainVariance(samples: ReadonlyArray<readonly number[]>): number | null {
  let squares = 0
  let degreesOfFreedom = 0
  for (const gains of samples) {
    if (gains.length < 2) continue
    const center = mean(gains)
    for (const gain of gains) squares += (gain - center) ** 2
    degreesOfFreedom += gains.length - 1
  }
  return degreesOfFreedom > 0 ? squares / degreesOfFreedom : null
}

/** What one power check of the claim's design simulates. */
export interface SearchClaimPowerInput {
  /** Independent test units the contrast decides on. */
  units: number
  /** Finalists that go to test. */
  finalists: number
  minimumEffect: number
  pooledVariance: number
  estimator: SearchClaimEstimator
  /** The root's selection pass rate, for concordant units under the binary estimator. */
  rootPassRate: number
  /** The search's seed. */
  seed: number
  /** Decisions the family-wise confidence is divided among. Default `finalists`. */
  family?: number
  /** Default `root`. */
  kind?: SearchClaimContrastKind
}

/**
 * The power of one contrast of the claim: `pairedPromotionPower` of the same
 * decision the claim makes, at a true improvement of `minimumEffect`, at the
 * Bonferroni confidence of `family` decisions. The search plan and the claim
 * read power through this one function.
 */
export function searchClaimPower(input: SearchClaimPowerInput): KnownPower {
  return claimPower(input, new Map())
}

function claimPower(input: SearchClaimPowerInput, cache: Map<string, number>): KnownPower {
  const { units, finalists, minimumEffect, pooledVariance: variance, estimator } = input
  const family = input.family ?? finalists
  const kind = input.kind ?? 'root'
  const confidence = searchClaimConfidence(family)
  const key = canonicalString([
    kind,
    family,
    units,
    minimumEffect,
    variance,
    estimator,
    input.rootPassRate,
    input.seed,
  ])
  let power = cache.get(key)
  if (power === undefined) {
    let alternative: PairedPromotionAlternative
    let call: PairedPromotionPowerCall
    if (estimator.kind === 'binary') {
      const s = estimator.scale
      const { win, loss } = searchClaimBinaryAlternative({
        minimumEffect,
        pooledVariance: variance,
        scale: s,
      })
      const concordant = Math.max(0, 1 - win - loss)
      alternative = {
        cells: [
          {
            probability: win,
            pass: { control: false, treatment: true },
            delta: { kind: 'point', value: s },
          },
          {
            probability: loss,
            pass: { control: true, treatment: false },
            delta: { kind: 'point', value: -s },
          },
          {
            probability: concordant * input.rootPassRate,
            pass: { control: true, treatment: true },
            delta: { kind: 'point', value: 0 },
          },
          {
            probability: concordant * (1 - input.rootPassRate),
            pass: { control: false, treatment: false },
            delta: { kind: 'point', value: 0 },
          },
        ],
      }
      call = { outcome: 'pass', options: { binaryScale: s, confidence, threshold: 0 } }
    } else {
      alternative = {
        cells: [
          {
            probability: 1,
            delta: { kind: 'normal', mean: minimumEffect, sd: Math.sqrt(variance) },
          },
        ],
      }
      call = {
        outcome: 'delta',
        options: {
          continuous: true,
          confidence,
          threshold: 0,
          resamples: resamplesAt(confidence),
          studentTVeto: true,
        },
      }
    }
    power = pairedPromotionPower({
      n: units,
      alternative,
      calls: [call],
      simulations: POWER_SIMULATIONS,
      seed: seedFromDigest(hashCanonical([input.seed, kind, family])),
    }).power
    cache.set(key, power)
  }
  return {
    adequate: power >= TARGET_POWER,
    minimumEffect,
    powerAtMinimumEffect: power,
    targetPower: TARGET_POWER,
    units,
    finalists,
    family,
    pooledVariance: variance,
    estimator,
  }
}

/** The claim's paired test of one arm over another, as every contrast runs it. */
export interface SearchClaimPairedTest {
  /** The paired decision; null for a continuous test that does not decide. */
  decision: PairedPromotionDecision | null
  /** Mean of `after - before`: the decision's point estimate on the binary
   * estimator, the Student-t mean on the continuous one. */
  delta: number
  low: number
  high: number
  /** Which interval `low` and `high` are, as `SearchClaimTest.method` records it. */
  method: SearchClaimTest['method']
}

/**
 * The claim's paired test of `after` over `before`: per-unit values already
 * read in the objective's direction, so `after - before` is the improvement.
 * On the binary estimator it is `decidePairedPromotion` at the two-point
 * scale, with its score interval. On the continuous one it is the Student-t
 * interval of the mean difference, and, when `decide`, `decidePairedPromotion`
 * with the paired bootstrap at the claim's resamples for `confidence` and the
 * Student-t veto. Null when a continuous interval has fewer than 2 pairs.
 *
 * Every contrast of the claim runs it, and so does any reader that must decide
 * exactly as the claim does, such as the noise floor's comparison of copies.
 */
export function searchClaimPairedTest(input: {
  before: readonly number[]
  after: readonly number[]
  confidence: number
  estimator: SearchClaimEstimator
  /** Pairs the decision needs; the claim needs every unit it decides on. */
  minPairs: number
  seed: number
  /** Default true. False runs a continuous test as an estimate, with no decision. */
  decide?: boolean
  /** Bootstrap resamples of a continuous decision. Default: the claim's at `confidence`. */
  resamples?: number
}): SearchClaimPairedTest | null {
  const before = [...input.before]
  const after = [...input.after]
  const { confidence, estimator } = input
  if (estimator.kind === 'binary') {
    const decision = decidePairedPromotion(before, after, {
      confidence,
      threshold: 0,
      minPairs: input.minPairs,
      binaryScale: estimator.scale,
    })
    return {
      decision,
      delta: decision.delta,
      low: decision.low,
      high: decision.high,
      method: 'score-interval',
    }
  }
  const t = meanConfidenceInterval(
    after.map((value, index) => value - before[index]!),
    confidence,
  )
  if (t.mean === null || t.low === null || t.high === null) return null
  const decision =
    input.decide === false
      ? null
      : decidePairedPromotion(before, after, {
          confidence,
          threshold: 0,
          minPairs: input.minPairs,
          resamples: input.resamples ?? resamplesAt(confidence),
          seed: input.seed,
          continuous: true,
          studentTVeto: true,
        })
  return { decision, delta: t.mean, low: t.low, high: t.high, method: 'student-t' }
}

interface ContrastResult {
  test: SearchClaimTest | null
  decision: PairedPromotionDecision | null
  promote: boolean
  improvement: number | null
  why: string
}

/**
 * One node against a control on `units`, in the objective's direction. A
 * decision needs every unit read on both sides with every run scored; an
 * estimate reports whatever pairs exist and promotes nothing. The recorded
 * interval is Tango's on the binary estimator and the Student-t interval of
 * the mean difference on the continuous one; a continuous decision also
 * needs the paired bootstrap to clear 0.
 */
function contrast(input: {
  control: Arm
  node: Arm
  units: readonly string[]
  design: ClaimDesign
  estimator: SearchClaimEstimator
  form: TestForm
  seed: number
}): ContrastResult {
  const { design, estimator, units } = input
  const none = (why: string): ContrastResult => ({
    test: null,
    decision: null,
    promote: false,
    improvement: null,
    why,
  })
  const { before, after } = pairArms(input.control, input.node, units, design.maximize)
  const pairs = before.length
  if (pairs === 0) return none('no test unit was read on both sides of its contrast')
  if (
    estimator.kind === 'binary' &&
    [...before, ...after].some((value) => value !== 0 && value !== estimator.scale)
  ) {
    return none(
      `a test score left the two-point scale {0, ${estimator.scale}} the claim fixed before the test`,
    )
  }
  const deciding = input.form === 'decision'
  const paired = searchClaimPairedTest({
    before,
    after,
    confidence: design.confidence,
    estimator,
    minPairs: units.length,
    seed: input.seed,
    decide: deciding,
  })
  if (paired === null) {
    return none(`its paired interval needs 2 test units read on both sides, and ${pairs} were`)
  }
  const { decision, delta, low, high, method } = paired
  if (![delta, low, high].every(Number.isFinite)) {
    return none(`its paired test has no finite interval on ${pairs} test units`)
  }
  // A score reads node minus control in the metric's units. A cost reads the
  // node's net share of units, which has no direction to restore.
  const native = design.maximize || input.node.kind === 'cost'
  const test: SearchClaimTest = {
    pairs,
    confidence: design.confidence,
    method,
    delta: plain(native ? delta : -delta),
    interval: native ? [plain(low), plain(high)] : [plain(-high), plain(-low)],
    form: input.form,
  }
  const unscored = [input.control, input.node].some(
    (arm) => arm.kind === 'score' && units.some((unitId) => arm.incomplete.has(unitId)),
  )
  const complete = pairs === units.length && !unscored
  const promote = deciding && decision?.promote === true && complete
  const dropped =
    input.node.kind === 'cost' || input.control.kind === 'cost'
      ? 'a run without a score or a known cost leaves a unit unread'
      : unscored
        ? 'a decision needs every run of a deciding unit scored'
        : design.form.outcome.kind === 'repeated'
          ? `a unit needs ${design.form.outcome.minReps} scored runs`
          : 'a claim needs every one'
  const why = !deciding
    ? `an estimate, not a decision: it measured ${round(test.delta)} [${round(test.interval[0])}, ${round(test.interval[1])}] on ${pairs} of ${units.length} test units at confidence ${round(design.confidence)}, and the plan did not show this contrast reaching its power`
    : !complete
      ? `both sides were read on ${pairs} of ${units.length} test units, and ${dropped}`
      : decision!.promote
        ? 'promoted'
        : !decision!.sufficient
          ? `${pairs} test units are below the ${decision!.minimumPairs} its paired test needs`
          : decision!.indeterminate
            ? `its test interval has no width: ${decision!.indeterminateCause}`
            : decision!.exactTestVetoes
              ? "McNemar's exact test vetoes the improvement"
              : decision!.studentTVetoes
                ? `its Student-t interval [${round(test.interval[0])}, ${round(test.interval[1])}] at confidence ${round(design.confidence)} does not exclude 0`
                : `its improvement interval [${round(decision!.low)}, ${round(decision!.high)}] at confidence ${round(design.confidence)} does not exclude 0`
  return { test, decision, promote, improvement: test.delta * improvementSign(design), why }
}

/** Each node's judge error on the plant records its scored test cells hold. */
function judgeErrors(
  state: SearchStateView,
  form: ResolvedSearchClaimForm,
  nodeIds: readonly string[],
): SearchClaimJudgeError[] {
  const read = nodeIds.map((nodeId) => ({
    nodeId,
    records: state
      .cells({ nodeId })
      .flatMap((cell) =>
        cell.split === 'test' && cell.judgePlants !== null ? [cell.judgePlants] : [],
      ),
  }))
  // With no bound and no plant anywhere there is nothing to report. Under a
  // bound, a node with no plant is reported as unmeasured.
  if (form.judgeError === null && read.every((entry) => entry.records.length === 0)) return []
  return read.map(({ nodeId, records }) => searchJudgeError(form, nodeId, records))
}

/** Each finalist against the root on the units of each grading method. */
function gradingStrata(
  header: SearchOpenedEvent,
  design: ClaimDesign,
  rootArm: Arm,
  arms: ReadonlyMap<string, Arm>,
  digestOf: ReadonlyMap<string, string>,
): SearchClaimGradingStratum[] {
  const grading = design.form.grading
  if (grading === null) return []
  const byMethod = new Map<string, string[]>()
  for (const unitId of unitIds(header.splits.test.tasks).sort(compareStrings)) {
    const method = grading.byUnit[unitId]!
    const units = byMethod.get(method)
    if (units) units.push(unitId)
    else byMethod.set(method, [unitId])
  }
  return [...byMethod.keys()].sort(compareStrings).map((method) => {
    const units = byMethod.get(method)!
    return {
      method,
      units: units.length,
      primary: grading.primary === null || grading.primary.includes(method),
      finalists: [...arms].map(([nodeId, arm]) => ({
        nodeId,
        test: contrast({
          control: rootArm,
          node: arm,
          units,
          design,
          estimator: design.estimator,
          form: 'estimate',
          seed: seedFromDigest(hashCanonical(['grading', method, digestOf.get(nodeId)!])),
        }).test,
      })),
    }
  })
}

/** Under the cost outcome, the deciding units each node left censored. */
function censoringSummary(
  units: readonly string[],
  arms: ReadonlyArray<[string, Arm]>,
): Array<{ nodeId: string; units: number; censored: number }> {
  return arms.flatMap(([nodeId, arm]) => {
    if (arm.kind !== 'cost') return []
    const read = units.flatMap((unitId) => {
      const value = arm.values.get(unitId)
      return value === undefined ? [] : [value]
    })
    return [
      { nodeId, units: read.length, censored: read.filter((value) => !value.observed).length },
    ]
  })
}

function requireHeader(state: SearchStateView) {
  const header = state.header
  if (!header) throw new Error(`search ${state.searchId} has not been opened`)
  if (state.rootNodeId === null) throw new Error(`search ${state.searchId} has no root node`)
  return header
}

function unitIds(tasks: ReadonlyArray<{ unitId: string }>): string[] {
  return [...new Set(tasks.map((task) => task.unitId))]
}

function round(value: number): number {
  return Math.round(value * 1e4) / 1e4
}
