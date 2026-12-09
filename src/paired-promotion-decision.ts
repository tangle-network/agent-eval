/**
 * @module
 * ONE rule for "does this paired interval clear a promotion threshold".
 *
 * The rule below was derived on `HeldOutGate` (#479) after the same estimator
 * bug shipped twice. It then turned out that a SECOND gate — the composable
 * `heldOutGate`, plus everything else routed through `heldoutSignificance` —
 * still carried the original defect, because the rule had been written into one
 * gate's method body rather than into a shared function. Two copies of a
 * statistical rule is how a defect survives in one of them, so there is now
 * exactly one copy and both gates call it.
 *
 * Three things the rule does that a bare `pairedBootstrap(...).low > threshold`
 * does not:
 *
 * 1. **Two-point (pass/fail) outcomes decide on Tango's SCORE interval.** On a
 *    pass/fail eval the paired delta vector is dominated by ties, so the
 *    bootstrap of the mean is a resample of a lattice with three atoms and its
 *    percentile interval is not valid at a nonzero margin. The score interval
 *    (`pairedRiskDifferenceScore`) re-estimates the nuisance loss rate under
 *    each hypothesised margin instead of fixing it at the observed value, which
 *    is the only construction that stays a confidence interval as the margin
 *    moves off zero — the regime every noninferiority threshold lives in.
 *    Measured on the composable gate before this change, at a true risk
 *    difference sitting exactly on the production caller's -0.05 margin and a
 *    nominal 5 %: 14.60 % false promotion at n = 40 and 10.10 % at n = 76.
 * 2. **McNemar's exact test holds a VETO at every non-negative threshold.**
 *    Redundant with the interval by construction and kept anyway, so that
 *    swapping the estimator for one without that duality cannot silently
 *    reintroduce "promotes what the exact test refuses". Witness: n = 6, b = 5,
 *    c = 0 — no exact argument reaches alpha = 0.05 with 5 discordant pairs
 *    (two-sided floor 2/2^5 = 0.0625), whatever an interval says. A NEGATIVE
 *    threshold is a noninferiority question, which McNemar's test of "no
 *    difference" is not the right test for, so the veto does not apply there.
 * 3. **A ZERO-WIDTH interval is refused, wherever it sits.** At [0, 0] it
 *    cannot tell a gain from a regression and clears every negative threshold.
 *    Away from zero it fails the opposite way: n identical positive deltas give
 *    [g, g], which clears threshold 0 on no spread at all. Both are an absence
 *    of evidence. Measured on the composable gate before this change, under a
 *    bounded asymmetric null whose true mean paired delta is exactly 0: 88.50 %
 *    false promotion at n = 6 and 65.65 % at n = 20 against a nominal 5 %.
 *
 * Eligibility follows the requested target. A continuous mean needs the
 * bootstrap minimum; binary outcomes and explicit median targets use the
 * exact-test minimum. A small-sample sign diagnostic cannot certify a mean
 * effect. These floors establish estimator eligibility, not adequate power.
 */

import { minimumPairsForPairedDeltaTest, pairedDeltaTest } from './paired-delta-test'
import {
  BOOTSTRAP_GATE_MIN_N,
  meanConfidenceInterval,
  type PairedBootstrapResult,
  pairedBinaryScale,
  pairedDeltaTieFraction,
  pairedRiskDifferenceExact,
  pairedRiskDifferenceScore,
} from './statistics'

/** Which paired estimator produced the deciding interval. */
export type PairedDecisionStatistic =
  | 'paired_risk_difference'
  | 'mean_bootstrap'
  | 'median_bootstrap'

/** Which test carried the decision, given the estimator and the sample size. */
export type PairedDecisionMethod = 'score-interval' | 'bootstrap-ci' | 'exact-sign'

/** McNemar's exact paired-binary evidence, on the two-point path only. */
export interface PairedMcNemarEvidence {
  /** Discordant pairs the treatment won. */
  b: number
  /** Discordant pairs the control won. */
  c: number
  /** b + c — the only pairs carrying information. */
  nDiscordant: number
  /** Two-sided exact p-value. */
  pValue: number
}

export interface PairedPromotionDecisionOptions {
  /** Smallest candidate-minus-baseline delta that counts as improvement, in the
   *  caller's native units. May be negative (a noninferiority margin). Default 0. */
  threshold?: number
  /** Confidence level. Default 0.95. */
  confidence?: number
  /** Bootstrap resamples, on the paths where a bootstrap decides. Default 2000. */
  resamples?: number
  /** Deterministic bootstrap seed. Omitted ⇒ derived from the deltas. */
  seed?: number
  /** Caller-required paired observations. The test also imposes its own
   *  minimum: bootstrap eligibility for a continuous mean, or the exact-test
   *  minimum for binary and explicit median targets. This is not a power guarantee. */
  minPairs?: number
  /**
   * `'mean'` (default) routes by SHAPE: a two-point (pass/fail) outcome on any
   * encoding decides on the score interval, everything else on the mean
   * bootstrap. `'median'` forces the median bootstrap on every input, including
   * shapes where it is structurally blind — kept for callers who want outlier
   * robustness on genuinely continuous outcomes and accept that cost.
   */
  statistic?: 'mean' | 'median'
  /** Declared binary support {0, binaryScale}, including when all observations
   *  are zero. Must be finite and positive; every observation must use that
   *  support. Uses the risk-difference mean, so cannot accompany 'median'.
   *  Omitted: infer binary support from observed positive values. */
  binaryScale?: number
  /**
   * Declare the outcome continuous: never infer a two-point support from the
   * observed values, so the estimator is fixed before the data is seen. A
   * sealed call on a continuous measure must route to the bootstrap whatever
   * the sample happens to look like; with inference on, a sample whose values
   * all land on {0, s} is silently decided on the score interval instead.
   * Measured under discovery's E1 alternative (deltas in {+1, -0.5, 0} on a
   * zero baseline) at 20 pairs: 5.4 % of 2,000 simulated samples (seed 11)
   * re-route without this flag, 0 with it; the exact rate is 5.54 %
   * (`paired-promotion-power.test.ts`). Cannot accompany `binaryScale`.
   */
  continuous?: boolean
  /**
   * Hold a mean decision to a Student-t interval as well: the lower bound of
   * the t interval on the paired differences, at the same confidence, must
   * also clear the threshold. For a caller that divides its confidence among
   * many decisions. A percentile bootstrap of a mean is close to the sample
   * mean plus or minus z standard errors, and the gap between z and t grows
   * as the tail narrows: `BOOTSTRAP_GATE_MIN_N` records 3.80 % against a
   * nominal 2.5 % at 20 pairs, before any division of the confidence. The t
   * interval is exact for normal differences and keeps its level for
   * symmetric ones, which paired differences are under a null of
   * exchangeable arms. Applies on the mean path only: a two-point outcome
   * already has an exact veto, and it cannot accompany `'median'`. Default off.
   */
  studentTVeto?: boolean
}

export interface PairedPromotionDecision {
  /** Paired observations supplied. */
  n: number
  /** Threshold the interval was judged against, native units. */
  threshold: number
  confidence: number
  statistic: PairedDecisionStatistic
  method: PairedDecisionMethod
  /** Declared or inferred positive level ({0,1} ⇒ 1, {0,100} ⇒ 100),
   *  or null when the outcome is not two-point. Non-null is exactly the
   *  condition for the `paired_risk_difference` path, and it is the factor
   *  `delta` / `low` / `high` were rescaled by. */
  binaryScale: number | null
  /** Exact-tie fraction over the paired deltas; null when there are no pairs. */
  tieFraction: number | null
  /** Point estimate of the DECIDING statistic, in the caller's native units. */
  delta: number
  /** Lower bound of the DECIDING interval, native units. */
  low: number
  /** Upper bound of the DECIDING interval, native units. */
  high: number
  /** The bootstrap that decided, or null when the score interval did. Callers
   *  that need a bootstrap as a diagnostic on the two-point path compute their
   *  own — it is not computed here, so the binary path costs no resamples. */
  bootstrap: PairedBootstrapResult | null
  /** McNemar's exact evidence, or null off the two-point path. */
  mcnemar: PairedMcNemarEvidence | null
  /** Exact one-sided sign-test p-value on the small-sample bootstrap path;
   *  null otherwise. */
  pValue: number | null
  /** Effective observation minimum for the target, confidence, and caller floor. */
  minimumPairs: number
  /** n >= minimumPairs. */
  sufficient: boolean
  /** The deciding interval is zero-width at numeric precision or non-finite — no evidence in either
   *  direction, so it cannot clear any threshold on evidence. */
  indeterminate: boolean
  /** McNemar's exact test refuses at a non-negative threshold. */
  exactTestVetoes: boolean
  /** The deciding interval clears the threshold, ignoring the other two guards. */
  clearsThreshold: boolean
  /** `sufficient && !indeterminate && clearsThreshold && !exactTestVetoes`,
   *  and not `studentTVetoes` when that veto was asked for: the whole rule. */
  promote: boolean
  /** What `delta` measures, for a reason string. */
  label: 'success-rate' | 'mean' | 'median'
  /** Why a zero-width interval is zero-width; empty when it is not. */
  indeterminateCause: string
  /** Sentence naming the test when the exact sign test decided; else empty. */
  methodDetail: string
  /** The Student-t interval on the mean paired difference, at `confidence`.
   *  Present only under `studentTVeto`; null off the mean path and below two
   *  pairs, where there is no spread to estimate. */
  studentT?: { low: number; high: number; degreesOfFreedom: number } | null
  /** The Student-t interval does not clear the threshold. Present only under
   *  `studentTVeto`; `promote` then also needs it false. */
  studentTVetoes?: boolean
}

/** The shape facts that pick the estimator, without computing an interval. */
export interface PairedDecisionShape {
  statistic: PairedDecisionStatistic
  /** Declared or inferred positive binary level; null off the binary path. */
  binaryScale: number | null
  /** Exact-tie fraction over the paired deltas; null when there are no pairs. */
  tieFraction: number | null
}

/** Validate the declared support before grouping cells can conceal invalid values. */
export function validatePairedBinaryScores(
  before: number[],
  after: number[],
  binaryScale: number,
  statistic: 'mean' | 'median',
  cellIds?: readonly string[],
): void {
  if (!Number.isFinite(binaryScale) || binaryScale <= 0) {
    throw new Error('pairedDecisionShape: binaryScale must be finite and positive')
  }
  if (statistic === 'median') {
    throw new Error('pairedDecisionShape: binaryScale requires the mean statistic, not median')
  }
  for (const [name, arm] of [
    ['before', before],
    ['after', after],
  ] as const) {
    for (let i = 0; i < arm.length; i++) {
      const value = arm[i]!
      if (value !== 0 && value !== binaryScale) {
        throw new Error(
          `pairedDecisionShape: ${name}[${cellIds?.[i] ?? i}] must be 0 or binaryScale (${binaryScale}); got ${value}`,
        )
      }
    }
  }
}

/**
 * Which estimator {@link decidePairedPromotion} would use on this data, and the
 * shape facts behind it — for callers that must report the shape on a path
 * where no interval is computed at all (an early rejection, or zero pairs).
 * Cheap: no bootstrap, no interval.
 */
export function pairedDecisionShape(
  before: number[],
  after: number[],
  statistic: 'mean' | 'median' = 'mean',
  declaredBinaryScale?: number,
  continuous = false,
): PairedDecisionShape {
  if (continuous && declaredBinaryScale !== undefined) {
    throw new Error('pairedDecisionShape: continuous cannot accompany binaryScale')
  }
  if (declaredBinaryScale !== undefined) {
    validatePairedBinaryScores(before, after, declaredBinaryScale, statistic)
  }
  const tieFraction = before.length === 0 ? null : pairedDeltaTieFraction(before, after)
  if (statistic === 'median') {
    return { statistic: 'median_bootstrap', binaryScale: null, tieFraction }
  }
  if (continuous) {
    return { statistic: 'mean_bootstrap', binaryScale: null, tieFraction }
  }
  const binaryScale = declaredBinaryScale ?? pairedBinaryScale(before, after)
  if (binaryScale !== null) {
    return { statistic: 'paired_risk_difference', binaryScale, tieFraction }
  }
  return { statistic: 'mean_bootstrap', binaryScale: null, tieFraction }
}

/**
 * Decide whether a paired candidate-minus-baseline delta clears a promotion
 * threshold. `before` is the baseline arm, `after` the candidate arm, paired by
 * position. Throws on unequal lengths.
 */
export function decidePairedPromotion(
  before: number[],
  after: number[],
  options: PairedPromotionDecisionOptions = {},
): PairedPromotionDecision {
  if (before.length !== after.length) {
    throw new Error(
      `decidePairedPromotion: unequal sample sizes (${before.length} vs ${after.length})`,
    )
  }
  const threshold = options.threshold ?? 0
  if (!Number.isFinite(threshold)) {
    throw new Error(`decidePairedPromotion: threshold must be finite, got ${threshold}`)
  }
  const confidence = options.confidence ?? 0.95
  const exactMinimum = minimumPairsForPairedDeltaTest(confidence)
  const requestedMinimum = options.minPairs ?? exactMinimum
  if (!Number.isInteger(requestedMinimum) || requestedMinimum < 1) {
    throw new Error(
      `decidePairedPromotion: minPairs must be a positive integer, got ${requestedMinimum}`,
    )
  }
  const { binaryScale, tieFraction } = pairedDecisionShape(
    before,
    after,
    options.statistic,
    options.binaryScale,
    options.continuous ?? false,
  )
  const estimatorMinimum =
    binaryScale === null && options.statistic !== 'median' ? BOOTSTRAP_GATE_MIN_N : exactMinimum
  const minimumPairs = Math.max(requestedMinimum, exactMinimum, estimatorMinimum)
  const n = before.length
  const sufficient = n >= minimumPairs

  let core: {
    statistic: PairedDecisionStatistic
    method: PairedDecisionMethod
    delta: number
    low: number
    high: number
    bootstrap: PairedBootstrapResult | null
    mcnemar: PairedMcNemarEvidence | null
    pValue: number | null
    clearsThreshold: boolean
    label: PairedPromotionDecision['label']
    methodDetail: string
  }

  if (binaryScale !== null) {
    // Normalise the two-point encoding to {0,1} so the estimators see the
    // pass/fail structure, then rescale the answer back into the caller's
    // native units — the threshold is read in the units of the scores, so a
    // 0-100 pass/fail dimension must be gated in points, not in a rate.
    const unitControl = before.map((v) => v / binaryScale)
    const unitTreatment = after.map((v) => v / binaryScale)
    // TWO estimators with different jobs, because no single one does both.
    // `exact` is the authority on RD = 0 and supplies the veto; its
    // Clopper-Pearson interval conditions on the discordant count and is
    // therefore NOT a confidence interval at a nonzero margin. `score` is
    // Tango's, which is.
    const exact = pairedRiskDifferenceExact(unitControl, unitTreatment, confidence)
    const score = pairedRiskDifferenceScore(unitControl, unitTreatment, confidence)
    const low = score.lower * binaryScale
    core = {
      statistic: 'paired_risk_difference',
      method: 'score-interval',
      delta: score.riskDifference * binaryScale,
      low,
      high: score.upper * binaryScale,
      bootstrap: null,
      mcnemar: {
        b: exact.b,
        c: exact.c,
        nDiscordant: exact.nDiscordant,
        pValue: exact.pValue,
      },
      pValue: null,
      clearsThreshold: low > threshold,
      label: 'success-rate',
      methodDetail: '',
    }
  } else {
    const bootstrapStatistic = options.statistic === 'median' ? 'median' : 'mean'
    const test = pairedDeltaTest(before, after, {
      confidence,
      resamples: options.resamples,
      statistic: bootstrapStatistic,
      seed: options.seed,
      threshold,
      minPairs: minimumPairs,
    })
    const ci = test.bootstrap
    core = {
      statistic: bootstrapStatistic === 'mean' ? 'mean_bootstrap' : 'median_bootstrap',
      method: test.method,
      delta: bootstrapStatistic === 'mean' ? ci.mean : ci.median,
      low: ci.low,
      high: ci.high,
      bootstrap: ci,
      mcnemar: null,
      pValue: test.pValue,
      clearsThreshold: test.significant,
      label: bootstrapStatistic,
      methodDetail:
        test.method === 'exact-sign'
          ? bootstrapStatistic === 'mean'
            ? ` The mean requires ${minimumPairs} pairs for bootstrap eligibility;` +
              ` the exact sign-test p=${fmt(test.pValue ?? 1)} does not establish a mean effect.`
            : ` Below ${BOOTSTRAP_GATE_MIN_N} pairs the interval is descriptive only;` +
              ` the median decision uses the exact one-sided sign test, p=${fmt(test.pValue ?? 1)}.`
          : '',
    }
  }

  // Equivalent deltas can differ by rounding after subtraction and averaging.
  // Use the interval's own scale so tiny score units retain the same decision
  // as a rescaled copy of the evidence.
  const intervalScale = Math.max(Math.abs(core.low), Math.abs(core.high))
  const intervalTolerance = intervalScale * Number.EPSILON * 8
  const indeterminate =
    !Number.isFinite(core.low) ||
    !Number.isFinite(core.high) ||
    core.high - core.low <= intervalTolerance
  const indeterminateCause = !indeterminate
    ? ''
    : tieFraction === 1
      ? 'every paired delta is an exact tie'
      : core.mcnemar !== null && core.mcnemar.nDiscordant === 0
        ? 'every pair is concordant (0 discordant pairs)'
        : `the ${core.label} CI collapsed to a point at ${fmt(core.low)}`
  // Only at a non-negative threshold: a negative threshold asks a
  // noninferiority question, which McNemar's test of "no difference" does not
  // answer.
  const exactTestVetoes =
    core.mcnemar !== null && threshold >= 0 && !(core.mcnemar.pValue < 1 - confidence)

  let student: Pick<PairedPromotionDecision, 'studentT' | 'studentTVetoes'> = {}
  if (options.studentTVeto) {
    if (options.statistic === 'median') {
      throw new Error('decidePairedPromotion: studentTVeto requires the mean statistic, not median')
    }
    if (core.statistic === 'mean_bootstrap') {
      const interval = meanConfidenceInterval(
        after.map((value, index) => value - before[index]!),
        confidence,
      )
      const studentT =
        interval.low === null || interval.high === null
          ? null
          : { low: interval.low, high: interval.high, degreesOfFreedom: n - 1 }
      student = { studentT, studentTVetoes: studentT === null || !(studentT.low > threshold) }
    } else {
      student = { studentT: null, studentTVetoes: false }
    }
  }

  return {
    n,
    threshold,
    confidence,
    binaryScale,
    tieFraction,
    minimumPairs,
    sufficient,
    indeterminate,
    indeterminateCause,
    exactTestVetoes,
    promote:
      sufficient &&
      !indeterminate &&
      core.clearsThreshold &&
      !exactTestVetoes &&
      student.studentTVetoes !== true,
    ...core,
    ...student,
  }
}

function fmt(x: number): string {
  return x.toFixed(4)
}

/** What {@link decideStructureRemoval} says to do with one piece of harness structure. */
export type StructureRemovalVerdict = 'remove' | 'keep' | 'inconclusive'

/** One independent unit (a task, or every task from one source) measured with a piece of
 *  structure and without it. */
export interface StructureRemovalUnit {
  id: string
  /** Score with the structure and without it, in the caller's native units. */
  fullScore: number
  removedScore: number
  /** The resource per task with the structure and without it, lower is better: dollars,
   *  tokens or seconds. null when the unit has no reading; an unmeasured cost is never zero. */
  fullCost: number | null
  removedCost: number | null
}

export interface StructureRemovalEvidence {
  /** One paired reading per independent unit. */
  units: readonly StructureRemovalUnit[]
  /**
   * Observations one arm scored and the other did not, counted under the arm that produced
   * no score. A run that fails without the structure where it succeeded with it is evidence
   * against removal that no paired score can carry. Default zero on both sides.
   */
  unscored?: { full: number; removed: number }
}

export interface StructureRemovalOptions {
  /** Largest score loss, in native units, that still counts as the score holding.
   *  Finite and non-negative; 0 asks the removal to be at least as good. */
  margin: number
  /** Confidence level of every interval. Default 0.95. */
  confidence?: number
  resamples?: number
  seed?: number
  /** Caller-required independent units, on top of the estimator's own minimum. */
  minPairs?: number
  /** Declared pass/fail support of the score. Cannot accompany `continuous`. */
  binaryScale?: number
  /** Declare the score continuous, so a sample that happens to land on two values is not
   *  decided as pass/fail. Cannot accompany `binaryScale`. */
  continuous?: boolean
}

/** The resource side of a removal decision. Every delta is removed minus full. */
export interface StructureRemovalCost {
  /** Units with a reading on both sides. */
  n: number
  /** Units missing a reading on either side. */
  missing: number
  /** `measured`: every unit has both readings. `partial`: some do. `unmeasured`: none do. */
  coverage: 'measured' | 'partial' | 'unmeasured'
  /** Removed minus full over the units with both readings; null when no unit has them. */
  delta: { estimate: number; low: number; high: number } | null
  /** The paired decision that removal lowers the resource; null when no unit has both readings. */
  saving: PairedPromotionDecision | null
  /** Removal reliably lowers the resource. Never true unless coverage is `measured`. */
  cheaper: boolean
  /** Removal reliably raises the resource. Never true unless coverage is `measured`. */
  costlier: boolean
}

export interface StructureRemovalDecision {
  verdict: StructureRemovalVerdict
  reason: string
  margin: number
  /** Independent units paired on the score. */
  n: number
  /** Removed minus full judged against `-margin`; `delta`, `low` and `high` are that interval
   *  in native units and `promote` means the score holds. */
  score: PairedPromotionDecision
  /** The score interval clears `-margin`. */
  scoreHolds: boolean
  /** Full minus removed clears zero: removing the structure reliably lowers the score. */
  scoreDrops: boolean
  cost: StructureRemovalCost
  unscored: { full: number; removed: number }
}

/**
 * Decide whether a piece of harness structure (a prompt section, a tool, a sub-agent policy,
 * an effort level, a budget) can be removed: the score must hold and the cost must drop.
 *
 * Both halves run through {@link decidePairedPromotion}, so pass/fail scores use Tango's score
 * interval and a zero-width interval decides nothing.
 *
 * - `remove`: removed minus full clears `-margin` (the noninferiority half), the paired cost
 *   interval lies below zero on every unit, and the removed arm lost no observation the full
 *   arm scored.
 * - `keep`: removing it reliably lowers the score, or the score holds and removal reliably
 *   raises the cost (the structure pays for itself).
 * - `inconclusive`: anything else, with the reason. Missing cost is never read as zero: a unit
 *   without a reading on either side keeps the cost half from deciding.
 *
 * The margin is the loss the caller declared acceptable, so a removal whose score is reliably
 * lower but within the margin, and reliably cheaper, is `remove`.
 */
export function decideStructureRemoval(
  evidence: StructureRemovalEvidence,
  options: StructureRemovalOptions,
): StructureRemovalDecision {
  const { margin } = options
  if (!Number.isFinite(margin) || margin < 0) {
    throw new Error(`decideStructureRemoval: margin must be finite and non-negative, got ${margin}`)
  }
  const ids = new Set<string>()
  for (const unit of evidence.units) {
    if (typeof unit.id !== 'string' || unit.id.length === 0) {
      throw new Error('decideStructureRemoval: every unit needs a non-empty id')
    }
    if (ids.has(unit.id)) {
      throw new Error(`decideStructureRemoval: unit '${unit.id}' appears twice`)
    }
    ids.add(unit.id)
    if (!Number.isFinite(unit.fullScore) || !Number.isFinite(unit.removedScore)) {
      throw new Error(`decideStructureRemoval: unit '${unit.id}' has a non-finite score`)
    }
    for (const cost of [unit.fullCost, unit.removedCost]) {
      if (cost !== null && !(Number.isFinite(cost) && cost >= 0)) {
        throw new Error(
          `decideStructureRemoval: unit '${unit.id}' has cost ${cost}; a cost is a non-negative number or null`,
        )
      }
    }
  }
  const unscored = { full: evidence.unscored?.full ?? 0, removed: evidence.unscored?.removed ?? 0 }
  for (const [arm, count] of Object.entries(unscored)) {
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new Error(`decideStructureRemoval: unscored.${arm} must be a non-negative integer`)
    }
  }

  const shared = {
    confidence: options.confidence,
    resamples: options.resamples,
    seed: options.seed,
    minPairs: options.minPairs,
  }
  const scoreOptions = {
    ...shared,
    binaryScale: options.binaryScale,
    continuous: options.continuous,
  }
  const full = evidence.units.map((unit) => unit.fullScore)
  const removed = evidence.units.map((unit) => unit.removedScore)
  const score = decidePairedPromotion(full, removed, { ...scoreOptions, threshold: -margin })
  const scoreHolds = score.promote
  const scoreDrops = decidePairedPromotion(removed, full, { ...scoreOptions, threshold: 0 }).promote
  const cost = structureRemovalCost(evidence.units, shared)

  const scoreInterval = `${fmt(score.delta)} [${fmt(score.low)}, ${fmt(score.high)}]`
  const costInterval = cost.delta
    ? `${fmt(cost.delta.estimate)} [${fmt(cost.delta.low)}, ${fmt(cost.delta.high)}]`
    : 'unmeasured'
  const readings = `score Δ ${scoreInterval}, cost Δ ${costInterval} (removed minus full, n=${score.n})`
  const decided = (
    verdict: StructureRemovalVerdict,
    reason: string,
  ): StructureRemovalDecision => ({
    verdict,
    reason: `${reason}: ${readings}.`,
    margin,
    n: score.n,
    score,
    scoreHolds,
    scoreDrops,
    cost,
    unscored,
  })

  if (!score.sufficient) {
    return decided(
      'inconclusive',
      `${score.n} paired units are fewer than the ${score.minimumPairs} the paired test needs`,
    )
  }
  if (scoreHolds && cost.cheaper && unscored.removed === 0) {
    return decided(
      'remove',
      `The score holds within the margin ${margin} and removal reliably lowers the cost`,
    )
  }
  if (scoreDrops) {
    return decided('keep', 'Removing it reliably lowers the score')
  }
  if (scoreHolds && cost.costlier) {
    return decided(
      'keep',
      'The score holds but removal reliably raises the cost: the structure pays for itself',
    )
  }
  const open: string[] = []
  if (!scoreHolds) open.push(`the score interval does not clear -${margin}`)
  if (cost.coverage !== 'measured') {
    open.push(
      cost.coverage === 'unmeasured'
        ? 'no unit has a cost reading on both sides'
        : `${cost.missing} of ${cost.n + cost.missing} units have no cost reading on one side`,
    )
  } else if (!cost.cheaper && !cost.costlier) {
    open.push('the cost interval includes zero')
  }
  if (unscored.removed > 0) {
    open.push(
      `the removed arm left ${unscored.removed} observations unscored that the full arm scored`,
    )
  }
  return decided('inconclusive', open.length > 0 ? capitalize(open.join('; ')) : 'Undecided')
}

function structureRemovalCost(
  units: readonly StructureRemovalUnit[],
  shared: Pick<PairedPromotionDecisionOptions, 'confidence' | 'resamples' | 'seed' | 'minPairs'>,
): StructureRemovalCost {
  const measured = units.filter((unit) => unit.fullCost !== null && unit.removedCost !== null)
  const missing = units.length - measured.length
  const coverage = measured.length === 0 ? 'unmeasured' : missing === 0 ? 'measured' : 'partial'
  if (measured.length === 0) {
    return { n: 0, missing, coverage, delta: null, saving: null, cheaper: false, costlier: false }
  }
  const full = measured.map((unit) => unit.fullCost as number)
  const removed = measured.map((unit) => unit.removedCost as number)
  // Cost is continuous whatever values a sample lands on: two observed prices must not be
  // decided as a pass/fail outcome.
  const options = { ...shared, continuous: true, threshold: 0 }
  const saving = decidePairedPromotion(removed, full, options)
  const rise = decidePairedPromotion(full, removed, options)
  return {
    n: measured.length,
    missing,
    coverage,
    // `saving` is full minus removed; the reading is removed minus full.
    delta: { estimate: -saving.delta, low: -saving.high, high: -saving.low },
    saving,
    cheaper: coverage === 'measured' && saving.promote,
    costlier: coverage === 'measured' && rise.promote,
  }
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}
