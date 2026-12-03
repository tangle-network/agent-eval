/**
 * The claim: the one statement a search makes about its nodes, made once, on
 * its sealed test split, after the search stops expanding.
 *
 * `planSearchClaim` fixes the claim's design from the ledger before any test
 * cell runs: the finalists ranked by selection mean, the estimator the paired
 * decision will use, the family of decisions the family-wise confidence is
 * divided among, and a power check of every kind of contrast on selection
 * data. The kernel stores the plan on the ledger's `claim` operation, so the
 * ledger proves the design was fixed before the test data existed.
 * `decideSearchClaim` then reads the test cells of the root and the
 * finalists, which ran together, and decides each contrast with
 * `decidePairedPromotion` at the Bonferroni confidence `1 - 0.05 / family`.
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
import { type JudgePlantCounts, sumJudgePlantCounts } from '../meta-eval/plants'
import { decidePairedPromotion, type PairedPromotionDecision } from '../paired-promotion-decision'
import {
  type PairedPromotionAlternative,
  type PairedPromotionPowerCall,
  pairedPromotionPower,
} from '../paired-promotion-power'
import {
  type CensoredObservation,
  censoredPairOrder,
  costToFirstEvent,
} from '../statistics/censored-paired'
import { mean } from '../statistics/mean'
import { bonferroniConfidence } from '../statistics/multiplicity'
import { normalizeSignedZero as plain } from '../statistics/normalize-signed-zero'
import { wilson } from '../statistics/paired-binary'
import { estimateNode, searchPosterior, seedFromDigest } from './estimate-node'
import {
  DEFAULT_SEARCH_CLAIM_MAX_FINALISTS,
  type ResolvedSearchClaimForm,
  resolveSearchClaimForm,
  searchClaimFamily,
  searchClaimSetSize,
} from './search-ledger-constraints'
import { compareStrings } from './search-ledger-ordering'
import type {
  NodeEstimate,
  SearchClaim,
  SearchClaimContrast,
  SearchClaimEstimator,
  SearchClaimFinalist,
  SearchClaimGradingStratum,
  SearchClaimJudgeError,
  SearchClaimOutcome,
  SearchClaimPlantRate,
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
type ContrastKind = 'root' | 'pairwise' | 'set'
type TestForm = 'decision' | 'estimate'

/**
 * Every rule and parameter the claim depends on. Its digest is the claim's
 * revision; change a value here whenever the procedure changes, so the
 * revision moves with it.
 */
const CLAIM_DEFINITION = {
  name: 'tangle.search-claim.2026-09',
  settings: `the header's objective.claimForm; absent fields take maxFinalists ${DEFAULT_SEARCH_CLAIM_MAX_FINALISTS}, no pairwise or set contrast, onUnresolvable estimate, outcome score, no judge-error bound, no grading methods`,
  finalists:
    "up to maxFinalists non-root nodes not decided invalid that scored every selection unit and beat the root's mean on the selection units they share, ranked by selection mean in the objective's direction, then registration order",
  familyConfidence: FAMILY_CONFIDENCE,
  family:
    'one decision per finalist against the root, two per pair of finalists when pairwise contrasts are registered, one for the set when a top-k set is registered and 2 or more finalists go to test',
  correction: 'Bonferroni: every contrast at 1 - (1 - familyConfidence) / family',
  outcome: {
    score: 'the per-unit mean score',
    repeated:
      'the per-unit mean score over at least minReps scored runs; a unit with fewer is not read',
    costToFirstCorrect:
      'per unit, runs in (repeat, task) order; a run is correct at correctAt or better in the objective direction; the cost is summed through the first correct run, a run past capPerCell is cut at the cap without a correct answer, and a unit with no correct run is censored at what it spent; a unit with an unscored run or an unknown cost is not read; a pair is ordered by Gehan rule and enters the paired decision as a win, a loss or neither',
  },
  units:
    'the test units whose grading method is in the primary set, or every test unit without one',
  estimator:
    'binary with scale s when every train, selection and test unit has one task at one repeat and every pre-test score is 0 or s; continuous otherwise, for a repeated outcome and for the set; binary with scale 1 on win and loss indicators for the cost outcome',
  power: {
    method:
      'pairedPromotionPower of the contrast decision, simulated at the minimum effect: the claim minimumEffect, or the cost outcome minimumEffect as a net share of units',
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
    seed: 'the first 32 bits of hashCanonical([search seed, k]) for the root contrast and of hashCanonical([search seed, k, kind]) for the others',
  },
  finalistCount: {
    refuse:
      'the largest k whose test cells the unspent claim reserve and headroom cover and at which every registered contrast reaches the target power; with none, the claim cannot resolve and no test cell runs',
    estimate:
      'the same k when one exists; else the largest covered k at which the root contrast reaches the target; else the largest covered k; a contrast below the target, or with no power figure, is an estimate',
  },
  decision: {
    call: 'decidePairedPromotion(control, node) on per-unit outcomes in the objective direction',
    threshold: 0,
    minPairs: 'every deciding unit',
    resamples: `the larger of ${RESAMPLES} and ${TAIL_RESAMPLES} divided by half of one minus the contrast confidence`,
    seed: "the first 32 bits of the finalist's test cellSetDigest; for a pair, a set or a grading stratum, of the digest of its kind and the cellSetDigests it reads",
    pairwise: 'both directions; the node whose direction promotes is the better one',
    set: 'the per-unit mean of the first topK finalists against the root, continuous',
    estimate: 'the same call, reported as delta and interval; it promotes nothing',
  },
  judgeError:
    'per node, plant counts summed over the scored test cells that recorded them; rates with Wilson intervals at the family confidence; under a registered bound the root and the selected finalist each need minPlants decided plants of a bounded kind and a rate at or under the bound',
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
  /** `estimate`: the finalists' tests against the root report effects and
   * decide nothing. Present when the test runs. */
  form?: TestForm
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
  const form = resolveSearchClaimForm(header.objective.claimForm)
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
  const candidates = rankFinalists(state, selectionUnits, form.maxFinalists)
  if (candidates.length === 0) {
    return plan(
      [],
      { unknown: 'no node went to test' },
      'hold',
      "no node scored every selection unit and beat the root's selection mean, so the search keeps the root",
    )
  }
  const units = decidingUnits(header, form).length
  const estimator = claimEstimator(state, input.reps, form.outcome)
  const minimumEffect =
    form.outcome.kind === 'cost-to-first-correct'
      ? form.outcome.minimumEffect
      : header.objective.claim.minimumEffect
  const rootVariance =
    form.outcome.kind === 'cost-to-first-correct'
      ? pooledGainVariance(
          state
            .nodeIds()
            .filter((nodeId) => nodeId !== root)
            .map((nodeId) => unitGains(state, header, form.outcome, nodeId, root)),
        )
      : searchPosterior(state, { split: 'selection' }).pooledVariance
  const rootPassRate =
    form.outcome.kind === 'cost-to-first-correct'
      ? 0
      : passRate(state.unitScores(root, 'selection'), estimator)

  /** One finalist count: its family and the power of each contrast it makes. */
  const design = (k: number) => {
    const family = searchClaimFamily(form, k)
    const members = candidates.slice(0, k).map((entry) => entry.nodeId)
    const powerOf = (
      kind: ContrastKind,
      variance: number | null,
      missing: string,
      contrastEstimator: SearchClaimEstimator,
    ): SearchClaimPower => {
      if (minimumEffect === undefined) return { unknown: 'the claim declares no minimumEffect' }
      if (variance === null) return { unknown: missing }
      return contrastPower({
        kind,
        units,
        finalists: k,
        family,
        minimumEffect,
        variance,
        estimator: contrastEstimator,
        rootPassRate,
        seed: header.policy.seed,
      })
    }
    const setSize = searchClaimSetSize(form, k)
    return {
      k,
      family,
      root: powerOf(
        'root',
        rootVariance,
        'no node shares 2 selection units with the root, so the variance is unknown',
        estimator,
      ),
      ...(form.pairwise && k >= 2
        ? {
            pairwise: powerOf(
              'pairwise',
              pooledGainVariance(
                members.flatMap((nodeId, index) =>
                  members
                    .slice(index + 1)
                    .map((other) => unitGains(state, header, form.outcome, nodeId, other)),
                ),
              ),
              'no two finalists share 2 selection units, so the variance of their difference is unknown',
              estimator,
            ),
          }
        : {}),
      ...(setSize > 0
        ? {
            set: powerOf(
              'set',
              pooledGainVariance([
                setGains(state, header, form.outcome, members.slice(0, setSize), root),
              ]),
              'the set and the root share fewer than 2 selection units, so the variance is unknown',
              { kind: 'continuous' },
            ),
          }
        : {}),
    }
  }
  const options = Array.from({ length: candidates.length }, (_, index) =>
    design(candidates.length - index),
  )
  const adequate = (power: SearchClaimPower | undefined): boolean =>
    power === undefined || ('adequate' in power && power.adequate)
  const resolves = (option: (typeof options)[number]): boolean =>
    adequate(option.root) && adequate(option.pairwise) && adequate(option.set)
  const covered = options.filter((option) => input.affordable(option.k))
  const single = options.at(-1)!
  const chosen =
    covered.find(resolves) ??
    (form.onUnresolvable === 'estimate'
      ? (covered.find((option) => adequate(option.root)) ?? covered[0])
      : undefined)

  if (chosen === undefined) {
    const budgetBound = form.onUnresolvable === 'estimate' || options.some(resolves)
    return plan(
      candidates.slice(0, 1),
      single.root,
      'test-cannot-resolve',
      budgetBound
        ? 'the unspent claim reserve and headroom do not cover the test cells of the root and one finalist'
        : !('adequate' in single.root)
          ? minimumEffect === undefined
            ? 'the claim declares no minimumEffect, so no test split can be shown to resolve it'
            : 'the selection split gives no variance for the power check, so the test cannot be shown to resolve the minimum effect'
          : `even one finalist reaches power ${round(single.root.powerAtMinimumEffect)} at an improvement of ${minimumEffect} on ${units} test units, below ${TARGET_POWER}`,
    )
  }

  const { k, family } = chosen
  const confidence = bonferroniConfidence(FAMILY_CONFIDENCE, family)
  const rootForm: TestForm =
    'adequate' in chosen.root && chosen.root.adequate ? 'decision' : 'estimate'
  const each = `${k} finalist${k === 1 ? '' : 's'}`
  const describe = (label: string, power: SearchClaimPower): string =>
    'adequate' in power
      ? `${label}: power ${round(power.powerAtMinimumEffect)}${power.adequate ? '' : `, below ${TARGET_POWER}, so an estimate`}`
      : `${label}: an estimate, because ${power.unknown}`
  const extras = [
    ...(chosen.pairwise ? [describe('pairwise contrasts', chosen.pairwise)] : []),
    ...(chosen.set ? [describe(`the set of ${searchClaimSetSize(form, k)}`, chosen.set)] : []),
  ]
  const lead =
    'adequate' in chosen.root
      ? chosen.root.adequate
        ? `${each} go to test: power ${round(chosen.root.powerAtMinimumEffect)} at an improvement of ${minimumEffect} on ${units} test units reaches ${TARGET_POWER} at confidence ${round(confidence)} each`
        : `${each} go to test as estimates: power ${round(chosen.root.powerAtMinimumEffect)} at an improvement of ${minimumEffect} on ${units} test units is below ${TARGET_POWER}, so the claim reports each effect with its interval at confidence ${round(confidence)} and decides nothing`
      : `${each} go to test as estimates: ${chosen.root.unknown}, so the claim reports each effect with its interval at confidence ${round(confidence)} and decides nothing`
  return {
    ...plan(candidates.slice(0, k), chosen.root, 'run', [lead, ...extras].join('; ')),
    estimator,
    family,
    form: rootForm,
    ...(chosen.pairwise || chosen.set
      ? {
          contrastPower: {
            ...(chosen.pairwise ? { pairwise: chosen.pairwise } : {}),
            ...(chosen.set ? { set: chosen.set } : {}),
          },
        }
      : {}),
  }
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
      },
      decisions,
    }
  }

  const design = claimDesign(header, {
    finalists: plan.finalists.length,
    family: plan.family,
    estimator: plan.estimator,
    power: plan.power,
    form: plan.form,
  })
  const { form, k, family, confidence, units } = design
  const rootArm = readArm(state, design, root)
  const arms = new Map(plan.finalists.map(({ nodeId }) => [nodeId, readArm(state, design, nodeId)]))
  const tested = plan.finalists.map(({ nodeId }) => {
    const estimate = estimateNode(state, nodeId, { against: root, split: 'test' })
    const result = contrast({
      control: rootArm,
      node: arms.get(nodeId)!,
      units,
      design,
      estimator: design.estimator,
      form: design.rootForm,
      seed: seedFromDigest(estimate.cellSetDigest),
    })
    return { nodeId, estimate, ...result }
  })
  const digestOf = new Map(tested.map((entry) => [entry.nodeId, entry.estimate.cellSetDigest]))

  const contrasts: SearchClaimContrast[] = []
  if (form.pairwise) {
    const pairForm = powerForm(plan.contrastPower?.pairwise)
    for (const [index, { nodeId }] of plan.finalists.entries()) {
      for (const { nodeId: against } of plan.finalists.slice(index + 1)) {
        const seed = seedFromDigest(
          hashCanonical(['pairwise', digestOf.get(nodeId)!, digestOf.get(against)!]),
        )
        const pair = {
          units,
          design,
          estimator: design.estimator,
          form: pairForm,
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
      form: powerForm(plan.contrastPower?.set),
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
    blockers.push(...judgeErrorBlockers(form, judgeError, [root, winner.nodeId]))
  }
  const ship = winner !== null && blockers.length === 0
  const selected = ship ? winner.nodeId : keepRoot
  const note =
    family === k
      ? `${k} finalist${k === 1 ? '' : 's'}, family-wise ${FAMILY_CONFIDENCE}`
      : `${k} finalist${k === 1 ? '' : 's'}, ${family} decisions, family-wise ${FAMILY_CONFIDENCE}`
  const subject =
    units.length === unitIds(header.splits.test.tasks).length ? 'test' : 'primary test'
  const closest = [...tested]
    .filter((entry) => entry.test !== null)
    .sort((a, b) => b.improvement! - a.improvement!)[0]
  const reason = ship
    ? `finalist ${winner.nodeId} beat the root on the ${units.length} ${subject} units at confidence ${round(confidence)} (${note})`
    : winner !== null
      ? `finalist ${winner.nodeId} beat the root, but the claim cannot ship: ${blockers.join('; ')}`
      : design.rootForm === 'estimate'
        ? closest
          ? `the claim reports estimates and decides nothing: finalist ${closest.nodeId} measured ${round(closest.test!.delta)} [${round(closest.test!.interval[0])}, ${round(closest.test!.interval[1])}] against the root at confidence ${round(confidence)} (${note})`
          : `the claim reports estimates and decides nothing: no finalist and the root were read on a common ${subject} unit (${note})`
        : `no finalist beat the root on the test split at confidence ${round(confidence)} (${note})`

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
      form: design.rootForm,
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
 * the recorded one, byte for byte: the power checks, the finalists, each
 * finalist's test estimate and deciding interval, every contrast, the judge
 * error, the results by grading method, the selection, the decision and the
 * reason. A producer's claim is not evidence until this holds; a store keeps
 * what this function derives, not what the producer wrote.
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
 * the finalist, instead of deciding a second time from the same cells.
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
    form: claim.form,
  })
  const estimate = estimateNode(state, nodeId, { against: root, split: 'test' })
  const tested = contrast({
    control: readArm(state, design, root),
    node: readArm(state, design, nodeId),
    units: design.units,
    design,
    estimator: design.estimator,
    form: design.rootForm,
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
  family: number
  /** The confidence of every contrast. */
  confidence: number
  estimator: SearchClaimEstimator
  /** Whether a finalist's test against the root decides. */
  rootForm: TestForm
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
    form: TestForm | undefined
  },
): ClaimDesign {
  const form = resolveSearchClaimForm(header.objective.claimForm)
  const estimator =
    recorded.estimator ?? ('adequate' in recorded.power ? recorded.power.estimator : undefined)
  if (estimator === undefined) {
    throw new Error('a claim that runs its test cells fixes its estimator first')
  }
  const family = recorded.family ?? searchClaimFamily(form, recorded.finalists)
  return {
    form,
    k: recorded.finalists,
    family,
    confidence: bonferroniConfidence(FAMILY_CONFIDENCE, family),
    estimator,
    rootForm: recorded.form ?? powerForm(recorded.power),
    units: decidingUnits(header, form),
    maximize: header.objective.direction === 'maximize',
  }
}

/** A contrast decides only when its power was shown to reach the target. */
function powerForm(power: SearchClaimPower | undefined): TestForm {
  return power !== undefined && 'adequate' in power && power.adequate ? 'decision' : 'estimate'
}

/** Bootstrap resamples for an interval at `confidence`. */
function resamplesAt(confidence: number): number {
  return Math.max(RESAMPLES, Math.ceil(TAIL_RESAMPLES / ((1 - confidence) / 2)))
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

/** Nodes eligible to go to test, best first, at most `limit`. */
function rankFinalists(
  state: SearchStateView,
  selectionUnits: readonly string[],
  limit: number,
): Array<{ nodeId: string; selectionMean: number }> {
  const header = requireHeader(state)
  const sign = header.objective.direction === 'maximize' ? 1 : -1
  const root = state.rootNodeId!
  const rootMeans = new Map(
    state.unitScores(root, 'selection').map((unit) => [unit.unitId, unit.mean]),
  )
  const ranked: Array<{ nodeId: string; selectionMean: number; ordinal: number }> = []
  for (const node of state.nodes()) {
    if (node.nodeId === root || node.status === 'invalid') continue
    const units = state.unitScores(node.nodeId, 'selection')
    if (units.length !== selectionUnits.length) continue
    let gain = 0
    let shared = 0
    for (const unit of units) {
      const rootMean = rootMeans.get(unit.unitId)
      if (rootMean === undefined) continue
      gain += sign * (unit.mean - rootMean)
      shared += 1
    }
    if (shared === 0 || gain <= 0) continue
    ranked.push({
      nodeId: node.nodeId,
      selectionMean: mean(units.map((unit) => unit.mean)),
      ordinal: node.ordinal,
    })
  }
  ranked.sort((a, b) => sign * (b.selectionMean - a.selectionMean) || a.ordinal - b.ordinal)
  return ranked.slice(0, limit).map(({ nodeId, selectionMean }) => ({ nodeId, selectionMean }))
}

/** The test units the claim decides on: those of a primary grading method,
 * or every one when the header names no primary set. In unitId order. */
function decidingUnits(header: SearchOpenedEvent, form: ResolvedSearchClaimForm): string[] {
  const all = unitIds(header.splits.test.tasks).sort(compareStrings)
  const primary = form.grading?.primary
  if (!form.grading || !primary) return all
  return all.filter((unit) => primary.includes(form.grading!.byUnit[unit]!))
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
  /** A unit with fewer scored runs than a repeated outcome registers is absent. */
  | { kind: 'score'; values: Map<string, number> }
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
  if (outcome.kind !== 'cost-to-first-correct') {
    const minRuns = outcome.kind === 'repeated' ? outcome.minReps : 1
    const values = new Map<string, number>()
    for (const unit of state.unitScores(nodeId, split)) {
      if (unit.count >= minRuns) values.set(unit.unitId, unit.mean)
    }
    return { kind: 'score', values }
  }
  const byUnit = new Map<string, SearchCell[]>()
  for (const cell of state.cells({ nodeId })) {
    if (cell.split !== split) continue
    const cells = byUnit.get(cell.unitId)
    if (cells) cells.push(cell)
    else byUnit.set(cell.unitId, [cell])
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

/** What a run spent on the registered meter; null when the ledger does not know. */
function runCost(cell: SearchCell, outcome: CostOutcome): number | null {
  if (outcome.meter === 'usd') {
    return cell.costKnown && cell.subscriptionAttempts === 0 ? cell.spentUsd : null
  }
  return cell.tokensKnown ? cell.tokens.inputTokens + cell.tokens.outputTokens : null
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
  return { kind: 'score', values }
}

/**
 * The paired samples of a contrast on `units`: `after - before` is the
 * node's improvement over the control. Scores pair in the objective's
 * direction. Costs pair as indicators of which side reached a correct answer
 * more cheaply, so the difference is +1, -1 or 0.
 */
function pairArms(
  control: Arm,
  node: Arm,
  units: readonly string[],
  maximize: boolean,
): { before: number[]; after: number[] } {
  const before: number[] = []
  const after: number[] = []
  for (const unitId of units) {
    if (control.kind === 'cost' && node.kind === 'cost') {
      const controlCost = control.values.get(unitId)
      const nodeCost = node.values.get(unitId)
      if (controlCost === undefined || nodeCost === undefined) continue
      const order = censoredPairOrder(controlCost, nodeCost)
      before.push(order === 'control-first' ? 1 : 0)
      after.push(order === 'treatment-first' ? 1 : 0)
    } else if (control.kind === 'score' && node.kind === 'score') {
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
  const each = members.map(
    (nodeId) =>
      new Map(
        state.unitScores(nodeId, 'selection').map((unit) => [unit.unitId, unit.mean] as const),
      ),
  )
  if (outcome.kind === 'cost-to-first-correct') return []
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

function contrastPower(input: {
  kind: ContrastKind
  units: number
  finalists: number
  family: number
  minimumEffect: number
  variance: number
  estimator: SearchClaimEstimator
  rootPassRate: number
  seed: number
}): KnownPower {
  const { units, finalists, family, minimumEffect, variance, estimator } = input
  const confidence = bonferroniConfidence(FAMILY_CONFIDENCE, family)
  let alternative: PairedPromotionAlternative
  let call: PairedPromotionPowerCall
  if (estimator.kind === 'binary') {
    const s = estimator.scale
    const shift = Math.min(1, minimumEffect / s)
    const discordance = Math.min(0.5, variance / (2 * s * s))
    const loss = Math.max(0, discordance - shift / 2)
    const win = Math.min(1 - loss, loss + shift)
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
      options: { continuous: true, confidence, threshold: 0, resamples: resamplesAt(confidence) },
    }
  }
  const simulated = pairedPromotionPower({
    n: units,
    alternative,
    calls: [call],
    simulations: POWER_SIMULATIONS,
    seed: seedFromDigest(
      hashCanonical(
        input.kind === 'root' ? [input.seed, finalists] : [input.seed, finalists, input.kind],
      ),
    ),
  })
  return {
    adequate: simulated.power >= TARGET_POWER,
    minimumEffect,
    powerAtMinimumEffect: simulated.power,
    targetPower: TARGET_POWER,
    units,
    finalists,
    family,
    pooledVariance: variance,
    estimator,
  }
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
 * decision needs every unit read on both sides; an estimate reports whatever
 * pairs exist and promotes nothing.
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
  const { before, after } = pairArms(input.control, input.node, units, design.maximize)
  const pairs = before.length
  if (pairs === 0) {
    return {
      test: null,
      decision: null,
      promote: false,
      improvement: null,
      why: 'no test unit was read on both sides of its contrast',
    }
  }
  if (
    estimator.kind === 'binary' &&
    [...before, ...after].some((value) => value !== 0 && value !== estimator.scale)
  ) {
    return {
      test: null,
      decision: null,
      promote: false,
      improvement: null,
      why: `a test score left the two-point scale {0, ${estimator.scale}} the claim fixed before the test`,
    }
  }
  const decision: PairedPromotionDecision = decidePairedPromotion(before, after, {
    confidence: design.confidence,
    threshold: 0,
    minPairs: units.length,
    resamples: resamplesAt(design.confidence),
    seed: input.seed,
    ...(estimator.kind === 'binary' ? { binaryScale: estimator.scale } : { continuous: true }),
  })
  if (![decision.delta, decision.low, decision.high].every(Number.isFinite)) {
    return {
      test: null,
      decision: null,
      promote: false,
      improvement: null,
      why: `its paired test has no finite interval on ${pairs} test units`,
    }
  }
  // A score reads node minus control in the metric's units. A cost reads the
  // node's net share of units, which has no direction to restore.
  const native = design.maximize || input.node.kind === 'cost'
  const test: SearchClaimTest = {
    pairs,
    confidence: design.confidence,
    method: decision.method,
    delta: plain(native ? decision.delta : -decision.delta),
    interval: native
      ? [plain(decision.low), plain(decision.high)]
      : [plain(-decision.high), plain(-decision.low)],
    form: input.form,
  }
  const complete = pairs === units.length
  const promote = input.form === 'decision' && decision.promote && complete
  const dropped =
    input.node.kind === 'cost' || input.control.kind === 'cost'
      ? 'a run without a score or a known cost leaves a unit unread'
      : design.form.outcome.kind === 'repeated'
        ? `a unit needs ${design.form.outcome.minReps} scored runs`
        : 'a claim needs every one'
  const why =
    input.form === 'estimate'
      ? `an estimate, not a decision: it measured ${round(test.delta)} [${round(test.interval[0])}, ${round(test.interval[1])}] on ${pairs} of ${units.length} test units at confidence ${round(design.confidence)}, and the test was not shown to reach its planned power`
      : !complete
        ? `both sides were read on ${pairs} of ${units.length} test units, and ${dropped}`
        : decision.promote
          ? 'promoted'
          : !decision.sufficient
            ? `${pairs} test units are below the ${decision.minimumPairs} its paired test needs`
            : decision.indeterminate
              ? `its test interval has no width: ${decision.indeterminateCause}`
              : decision.exactTestVetoes
                ? "McNemar's exact test vetoes the improvement"
                : `its improvement interval [${round(decision.low)}, ${round(decision.high)}] at confidence ${round(design.confidence)} does not exclude 0`
  return { test, decision, promote, improvement: decision.delta, why }
}

/** Each node's judge error on the plants its scored test cells recorded. */
function judgeErrors(
  state: SearchStateView,
  form: ResolvedSearchClaimForm,
  nodeIds: readonly string[],
): SearchClaimJudgeError[] {
  const read = nodeIds.map((nodeId) => {
    const recorded = state
      .cells({ nodeId })
      .filter((cell) => cell.split === 'test' && cell.judgePlants !== null)
      .map((cell) => cell.judgePlants)
    return { nodeId, cells: recorded.length, counts: sumJudgePlantCounts(recorded) }
  })
  // With no bound and no plant anywhere there is nothing to report. Under a
  // bound, a node with no plant is reported as unmeasured.
  if (form.judgeError === null && read.every((entry) => entry.counts === null)) return []
  return read.map(({ nodeId, cells, counts }) => ({
    nodeId,
    cells,
    falseAccept: plantRate(counts, 'wrong', 'falseAccepts'),
    falseReject: plantRate(counts, 'equivalent', 'falseRejects'),
    undecided: counts?.undecided ?? 0,
  }))
}

function plantRate(
  counts: JudgePlantCounts | null,
  decided: 'wrong' | 'equivalent',
  erred: 'falseAccepts' | 'falseRejects',
): SearchClaimPlantRate {
  const plants = counts?.[decided] ?? 0
  const errors = counts?.[erred] ?? 0
  if (plants === 0) return { plants, errors, rate: null, interval: null }
  const interval = wilson(errors, plants, FAMILY_CONFIDENCE)
  return {
    plants,
    errors,
    rate: errors / plants,
    interval: [plain(interval.lower), plain(interval.upper)],
  }
}

/** Why the registered judge-error bound stops a ship, for the nodes it reads. */
function judgeErrorBlockers(
  form: ResolvedSearchClaimForm,
  judgeError: readonly SearchClaimJudgeError[],
  nodeIds: readonly string[],
): string[] {
  const bound = form.judgeError
  if (bound === null) return []
  const blockers: string[] = []
  for (const nodeId of nodeIds) {
    const entry = judgeError.find((candidate) => candidate.nodeId === nodeId)
    const kinds = [
      {
        verb: 'accepted',
        plant: 'known-wrong',
        max: bound.maxFalseAcceptRate,
        rate: entry?.falseAccept,
      },
      {
        verb: 'rejected',
        plant: 'known-equivalent',
        max: bound.maxFalseRejectRate,
        rate: entry?.falseReject,
      },
    ]
    for (const { verb, plant, max, rate } of kinds) {
      if (max === null) continue
      const plants = rate?.plants ?? 0
      const errors = rate?.errors ?? 0
      if (plants < bound.minPlants) {
        blockers.push(
          `the judge of ${nodeId} decided ${plants} ${plant} plants on the test split, below the ${bound.minPlants} its error rate needs`,
        )
      } else if (errors / plants > max + 1e-12) {
        blockers.push(
          `the judge of ${nodeId} ${verb} ${errors} of ${plants} ${plant} plants (${round(errors / plants)}), above the registered ${max}`,
        )
      }
    }
  }
  return blockers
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
