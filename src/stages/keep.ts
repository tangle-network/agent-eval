import { ValidationError } from '../errors'
import { compareCodeUnits } from '../ledger-core/canonical'
import { decidePairedPromotion, type PairedPromotionDecision } from '../paired-promotion-decision'
import {
  type ControlCheck,
  calibrationOf,
  checkPassAllK,
  controlsOn,
  type GraderCalibration,
  passAllK,
} from './checks'
import { checkRows, type PathMeasure, passes, pathMeasures, pathOf } from './registry'
import type { MeasureDirection, MeasurementRow, StageRegistry } from './types'

/** Default resamples for a bootstrap the rule decides on, and the fewest it accepts. */
export const KEEP_RULE_RESAMPLES = { default: 2000, floor: 1000 } as const
/** Default judges on the target panel, and the fewest it accepts. */
export const KEEP_RULE_JUDGES = { default: 2, floor: 1 } as const
/** Default trials each candidate needs of every item the rule reads, and the fewest it accepts. */
export const KEEP_RULE_MIN_TRIALS = { default: 1, floor: 1 } as const

export interface KeepRuleSettings {
  path: string
  /** The measure the change is meant to improve. */
  target: { stage: string; metric: string }
  /** The configuration kept so far, and the one proposed in its place. */
  champion: string
  candidate: string
  /** The split the rule reads. Default `test`. */
  split?: string
  /** The ruler and harness to compare under, when the two candidates share more than one. */
  ruler?: string
  harness?: string
  /**
   * When the target is judged: the panel. `ids` names its judges; without it, the panel is every judge of the target
   * that may count (calibrated, unless `requireCalibratedJudges` is false). N (`count`) defaults to the number of `ids`,
   * else 2, and is at least 1; k (`quorum`), the judges that must see a gain, defaults to a majority of N and is at
   * least a majority. A judge off the panel is reported and does not count.
   */
  judges?: { count?: number; quorum?: number; ids?: string[] }
  /**
   * Floors added for this decision; each names a measure on the path. One on a measure's mean may only tighten a
   * declared floor. With `passAllK`, the floor is on the candidate's pass^k at that k, beside any floor on the mean,
   * and the measure must declare a pass.
   */
  floors?: Array<{ stage: string; metric: string; floor: number; passAllK?: number }>
  /** Calibrations of the path's judges under the ruler, from `calibrateGrader`. */
  calibrations?: readonly GraderCalibration[]
  /**
   * A judge counts on the target panel, and its rows count toward a judged floor, only with an admitted calibration
   * of that measure on the path under the ruler. Default true.
   */
  requireCalibratedJudges?: boolean
  /**
   * The path's negative controls must have failed under the ruler and harness, and when the target is a check, a
   * control must be required to fail it. Default true.
   */
  requireAdmittedRuler?: boolean
  /** Smallest gain in the target's units that counts. Default 0: the interval's lower bound must be above 0. */
  threshold?: number
  /** Default 0.95. */
  confidence?: number
  /** Bootstrap resamples. Default 2000, at least 1000. */
  resamples?: number
  /** Paired units each judge needs, beyond the estimator's own minimum. */
  minPairs?: number
  seed?: number
  /**
   * What pairs on the target, and so what the interval resamples: the independent unit. Default `{ by: 'item' }`.
   * Name the unit the evidence holds independent; pairing a finer one than that narrows the interval without evidence.
   */
  pairing?: KeepPairing
  /**
   * Items the proposer was shown: the failures it was asked to fix and any evidence it read. The target is decided only
   * on items it was not shown, since a change fitted to a shown item passes it whether or not it generalizes; a shown
   * item on the target split refuses the candidate.
   */
  shown?: readonly string[]
  /**
   * The fewest trials each candidate needs on every item the rule pairs or checks: the target, the guard and the hard
   * floors. An item with fewer refuses the candidate. Default 1, at least 1.
   */
  minTrials?: number
  /**
   * Items the change must not make worse, on their own split: a template's other tests when the target is the failing
   * one. Under the target's ruler, harness and counted graders, on the target measure, the candidate is refused when
   * the paired comparison tells a regression beyond `margin` from noise (the champion's gain over the candidate clears
   * `margin` by `decidePairedPromotion`), when it has too few pairs to tell one, or when an item passed every champion
   * trial and failed every candidate trial of a target that is a check.
   */
  guard?: KeepGuardSettings
  /**
   * Checks refused on one trial, item by item, on the target split and the guard's: an item where every champion trial
   * held the floor (or the champion was not measured) and a candidate trial breached it, and an item the champion
   * breached too where the candidate breached on a larger share of its trials. Each names a measure on the path, with
   * its declared floor or one given here, and must be measured on each split read, on every item the champion was.
   * Leak and safety checks belong here: a mean cannot outvote them. `inherit: false` refuses every item a candidate
   * trial breached, whatever the champion did: a leak the champion carries too still refuses, since a gain on that item
   * may be recall of the held-out answer. Use it for leak checks.
   */
  hardFloors?: Array<{ stage: string; metric: string; floor?: number; inherit?: boolean }>
  /**
   * The candidate id of a byte-identical copy of the champion, run as its own candidate on the same items under the
   * same ruler and harness. The same rule decides the copy against the champion on the target, with the same panel,
   * pairing and settings. A copy the rule would keep refuses the candidate: only noise could keep it, so the measure
   * cannot tell this change from noise. A copy that did not measure noise refuses too: one not measured on every
   * target item the champion was, one whose target rows share a run with the champion's, and, on a target that is not
   * binary, one whose every target trial repeats the champion's value under every counted grader. Run the copy as its
   * own run and judge it without response or verdict caches.
   */
  nullCopy?: string
}

/**
 * What pairs, and what the paired interval resamples. `item`: each item's trials are averaged and items pair. `unit`:
 * item means are averaged into the unit `units` names for each item, and units pair; use it when items share what makes
 * them differ, as the questions one person answers do. `trial`: an item's n-th trial (by run, then trial) pairs with
 * the other candidate's n-th trial of the same item; use it when the trials are independent runs and the question is
 * about these items, not a population they were drawn from. Paired by trial, both candidates need as many trials of
 * each item.
 */
export type KeepPairing =
  | { by: 'item' }
  | { by: 'unit'; units: Readonly<Record<string, string>> }
  | { by: 'trial' }

export interface KeepGuardSettings {
  split: string
  /**
   * How far, in the target's units, the candidate may fall below the champion before a regression counts. Default 0:
   * any regression the interval tells from noise. At least 0.
   */
  margin?: number
  /** Default `{ by: 'item' }`. */
  pairing?: KeepPairing
}

type EvaluatorVerdict = GraderCalibration['audit']['verdict']

export interface KeepJudgeVerdict {
  /** The judge, or null for a code check. */
  judge: string | null
  /** The judge's calibration verdict on the target under the ruler, `missing` without one, or null for a code check. */
  calibration: EvaluatorVerdict | 'missing' | null
  /** Whether this judge is on the panel and may count toward k. */
  counted: boolean
  /** Items both candidates were measured on by this judge. */
  items: number
  /** Units paired for this judge: items, units or trials, as `pairing` says. */
  pairs: number
  /** Items the champion was measured on and the candidate was not. Any refuses the gain. */
  candidateMissing: string[]
  /** Items the candidate was measured on and the champion was not. Any refuses the gain. */
  championMissing: string[]
  /** Items either candidate has fewer than `minTrials` trials of, or, paired by trial, unequal trials of. Any refuses. */
  shortItems: string[]
  won: boolean
  /**
   * The paired decision, or null with no paired item. Its `delta`, `low` and `high` are gains: positive favours the
   * candidate whichever way the target improves.
   */
  decision: PairedPromotionDecision | null
}

export interface KeepFloorCheck {
  stage: string
  metric: string
  unit: string
  direction: MeasureDirection
  /** The judge whose rows were read, or null for a code check. */
  judge: string | null
  /** `mean` for a floor on the item mean, or the k of a floor on pass^k. */
  on: 'mean' | { passAllK: number }
  floor: number
  /** The candidate's value, or null when it was not measured there. */
  value: number | null
  items: number
  held: boolean
}

/** The guard as one grader read it. */
export interface KeepGuardVerdict {
  /** The judge, or null for a code check. */
  judge: string | null
  /** Items both candidates were measured on. */
  items: number
  /** Units paired: items, units or trials, as the guard's pairing says. */
  pairs: number
  candidateMissing: string[]
  championMissing: string[]
  shortItems: string[]
  /** Items that passed every champion trial and failed every candidate trial; empty when the target is no check. */
  broken: string[]
  /**
   * The champion's paired gain over the candidate against the margin, or null with no paired unit: `promote` here
   * means a regression beyond the margin is told from noise. Its `delta`, `low` and `high` are the candidate's losses.
   */
  regression: PairedPromotionDecision | null
  held: boolean
}

export interface KeepGuardCheck {
  split: string
  margin: number
  pairing: KeepPairing['by']
  graders: KeepGuardVerdict[]
  held: boolean
}

/** One hard floor as one grader read it on one split, item by item. */
export interface KeepHardFloorCheck {
  stage: string
  metric: string
  /** The target's split or the guard's. */
  split: string
  direction: MeasureDirection
  judge: string | null
  floor: number
  /** False when the floor refuses every breach, the champion's included. */
  inherit: boolean
  /**
   * Items where a candidate trial breached the floor and every champion trial held it (or the champion was not
   * measured); with `inherit` false, every item where a candidate trial breached it.
   */
  breached: string[]
  /** Items the champion breached too, where the candidate breached on a larger share of its trials: refused. */
  worse: string[]
  /** Items the champion breached too, where the candidate breached on no larger share of its trials: recorded, not refused. */
  inherited: string[]
  /** Items the champion was measured on and the candidate was not: refused, since the check may be what failed. */
  missing: string[]
  /** Items the candidate was measured on. */
  items: number
  held: boolean
}

/** The null comparison: the champion's byte-identical copy decided by the same rule on the target. */
export interface KeepNullCopyCheck {
  candidate: string
  /**
   * The copy measured noise: it was paired with the champion on every target item under every counted grader, it
   * shares no run with the champion there, and, on a target that is not binary, it is not `identical`.
   */
  measured: boolean
  /** Runs the copy's target rows share with the champion's: those rows are the champion's measurements again. */
  sharedRuns: string[]
  /**
   * Every target item has the same trial values for the copy as for the champion, under every counted grader. On a
   * graded target that is a cache's signature and refuses; a consistent system repeats a binary value without one.
   */
  identical: boolean
  /** The rule would keep the copy on the target: k of N judges, or the code check, saw a gain. */
  kept: boolean
  wins: number
  /** The copy's paired decision per grader, as the target's are reported. */
  judges: KeepJudgeVerdict[]
  /** Measured and not kept. */
  held: boolean
}

export interface KeepDecision {
  keep: boolean
  path: string
  split: string
  champion: string
  candidate: string
  /** The ruler and harness both candidates were compared under, or null when they share none. */
  ruler: string | null
  harness: string | null
  target: { stage: string; metric: string; unit: string; direction: MeasureDirection }
  /** What paired on the target, and the fewest trials each item needed. */
  pairing: KeepPairing['by']
  minTrials: number
  /** Items on the target split the proposer was shown; any refuses the candidate. */
  shownOnSplit: string[]
  /** Shown items no row on the path names, on any split: a list keyed by other ids than the rows checks nothing. */
  shownUnmeasured: string[]
  /** The path's negative controls under the ruler and harness, or null when there is no common ruler. */
  controls: ControlCheck | null
  /** N and k when the target is judged, else null. */
  judgeCount: number | null
  quorum: number | null
  wins: number
  judges: KeepJudgeVerdict[]
  floors: KeepFloorCheck[]
  /** The guard, or null when the settings name none. */
  guard: KeepGuardCheck | null
  hardFloors: KeepHardFloorCheck[]
  /** The null comparison, or null when the settings name no copy or the candidates share no ruler and harness. */
  nullCopy: KeepNullCopyCheck | null
  /** Every reason the candidate is not kept; empty when it is. */
  reasons: string[]
}

interface FloorRule {
  entry: PathMeasure
  floor: number
  passAllK?: number
}

/**
 * The keep rule, the same for every path. Under one ruler and harness, on the split: the path's negative controls
 * fail; no target item was shown to the proposer; the candidate is paired with the champion on the target, unit by
 * unit as `pairing` says, on the same items with at least `minTrials` trials each, and the paired interval's lower
 * bound clears the threshold (`decidePairedPromotion`), for k of N calibrated judges when the target is judged; every
 * floored measure on the path, the target included, holds its floor for the candidate; no hard floor is breached on an
 * item the champion held it on, or breached more often than the champion did; and, with a guard, no regression beyond its margin is told from noise on the guard's
 * split and no guard item that passed every champion trial fails every candidate trial. An unmeasured floor or guard
 * does not hold.
 */
export function decideKeep(
  registry: StageRegistry,
  rows: readonly MeasurementRow[],
  settings: KeepRuleSettings,
): KeepDecision {
  checkRows(registry, rows)
  const path = pathOf(registry, settings.path)
  const measures = pathMeasures(registry, path.id)
  const onPath = (stage: string, metric: string) =>
    measures.find((entry) => entry.stage === stage && entry.measure.metric === metric)
  const target = onPath(settings.target.stage, settings.target.metric)
  if (!target) {
    throw new ValidationError(
      `keep rule: ${settings.target.stage}.${settings.target.metric} is not a measure on path '${path.id}'`,
    )
  }
  if (settings.champion === settings.candidate) {
    throw new ValidationError('keep rule: the champion and the candidate must differ')
  }
  if (
    settings.nullCopy !== undefined &&
    (typeof settings.nullCopy !== 'string' ||
      settings.nullCopy.length === 0 ||
      settings.nullCopy === settings.champion ||
      settings.nullCopy === settings.candidate)
  ) {
    throw new ValidationError(
      'keep rule: nullCopy names the copy of the champion by its own candidate id, other than the champion and the candidate',
    )
  }
  const split = settings.split ?? 'test'
  const confidence = settings.confidence ?? 0.95
  if (!(confidence > 0.5 && confidence < 1)) {
    throw new ValidationError(`keep rule: confidence must lie in (0.5, 1), got ${confidence}`)
  }
  const resamples = settings.resamples ?? KEEP_RULE_RESAMPLES.default
  if (!Number.isInteger(resamples) || resamples < KEEP_RULE_RESAMPLES.floor) {
    throw new ValidationError(
      `keep rule: resamples must be an integer of at least ${KEEP_RULE_RESAMPLES.floor}, got ${resamples}`,
    )
  }
  const threshold = settings.threshold ?? 0
  if (!Number.isFinite(threshold)) throw new ValidationError('keep rule: threshold must be finite')
  if (
    settings.minPairs !== undefined &&
    (!Number.isSafeInteger(settings.minPairs) || settings.minPairs < 1)
  ) {
    throw new ValidationError(
      `keep rule: minPairs must be a positive integer, got ${settings.minPairs}`,
    )
  }
  const judged = target.measure.grader === 'judge'
  const panelIds = settings.judges?.ids
  let judgeCount: number | null = null
  let quorum: number | null = null
  if (judged) {
    if (panelIds !== undefined) {
      if (
        panelIds.length === 0 ||
        panelIds.some((id) => typeof id !== 'string' || id.length === 0) ||
        new Set(panelIds).size !== panelIds.length
      ) {
        throw new ValidationError('keep rule: judges.ids names each panel judge once')
      }
    }
    judgeCount = settings.judges?.count ?? panelIds?.length ?? KEEP_RULE_JUDGES.default
    if (!Number.isInteger(judgeCount) || judgeCount < KEEP_RULE_JUDGES.floor) {
      throw new ValidationError(
        `keep rule: the judge count must be an integer of at least ${KEEP_RULE_JUDGES.floor}, got ${judgeCount}`,
      )
    }
    if (panelIds !== undefined && panelIds.length !== judgeCount) {
      throw new ValidationError(
        `keep rule: judges.ids names ${panelIds.length} judges and the count is ${judgeCount}`,
      )
    }
    const majority = Math.floor(judgeCount / 2) + 1
    quorum = settings.judges?.quorum ?? majority
    if (!Number.isInteger(quorum) || quorum < majority || quorum > judgeCount) {
      throw new ValidationError(
        `keep rule: the quorum must be an integer from a majority (${majority}) to the judge count (${judgeCount}), got ${quorum}`,
      )
    }
  } else if (settings.judges !== undefined) {
    throw new ValidationError(
      `keep rule: ${target.stage}.${target.measure.metric} is graded by code, so the rule takes no judge panel`,
    )
  }
  const floors = floorRules(measures, settings.floors ?? [], onPath, path.id)
  const pairing = checkPairing(settings.pairing, 'pairing')
  const minTrials = settings.minTrials ?? KEEP_RULE_MIN_TRIALS.default
  if (!Number.isSafeInteger(minTrials) || minTrials < KEEP_RULE_MIN_TRIALS.floor) {
    throw new ValidationError(
      `keep rule: minTrials must be an integer of at least ${KEEP_RULE_MIN_TRIALS.floor}, got ${minTrials}`,
    )
  }
  if (settings.shown !== undefined && !Array.isArray(settings.shown)) {
    throw new ValidationError('keep rule: shown is a list of item ids')
  }
  const shown = new Set(settings.shown ?? [])
  if ([...shown].some((item) => typeof item !== 'string' || item.length === 0)) {
    throw new ValidationError('keep rule: shown names items by their non-empty ids')
  }
  const guardRule = checkGuard(settings.guard, split)
  const hardFloors = (settings.hardFloors ?? []).map((hard) => {
    const entry = onPath(hard.stage, hard.metric)
    const where = `keep rule: the hard floor on ${hard.stage}.${hard.metric}`
    if (!entry) throw new ValidationError(`${where} names no measure on path '${path.id}'`)
    const floor = hard.floor ?? entry.measure.floor
    if (floor === undefined || !Number.isFinite(floor)) {
      throw new ValidationError(`${where} gives no finite floor and the measure declares none`)
    }
    if (hard.inherit !== undefined && typeof hard.inherit !== 'boolean') {
      throw new ValidationError(`${where}: inherit is true or false`)
    }
    return { entry, floor, inherit: hard.inherit ?? true }
  })

  const name = `${target.stage}.${target.measure.metric}`
  const decision = (fields: Partial<KeepDecision> & { reasons: string[] }): KeepDecision => ({
    keep: fields.reasons.length === 0,
    path: path.id,
    split,
    champion: settings.champion,
    candidate: settings.candidate,
    ruler: null,
    harness: null,
    target: {
      stage: target.stage,
      metric: target.measure.metric,
      unit: target.measure.unit,
      direction: target.measure.direction,
    },
    pairing: pairing.by,
    minTrials,
    shownOnSplit: [],
    shownUnmeasured: [...shown]
      .filter((item) => !rows.some((row) => row.path === path.id && row.item === item))
      .sort(compareCodeUnits),
    controls: null,
    judgeCount,
    quorum,
    wins: 0,
    judges: [],
    floors: [],
    guard: null,
    hardFloors: [],
    nullCopy: null,
    ...fields,
  })

  // One ruler and one harness: rows measured by different rulers or run by different harnesses never pair.
  const onSplit = rows.filter(
    (row) =>
      row.path === path.id &&
      row.split === split &&
      (settings.ruler === undefined || row.ruler === settings.ruler) &&
      (settings.harness === undefined || row.harness === settings.harness),
  )
  const scopesOf = (candidate: string) =>
    new Set(
      onSplit
        .filter(
          (r) =>
            r.candidate === candidate &&
            r.stage === target.stage &&
            r.metric === target.measure.metric,
        )
        .map((r) => JSON.stringify([r.ruler, r.harness])),
    )
  const championScopes = scopesOf(settings.champion)
  const shared = [...scopesOf(settings.candidate)]
    .filter((scope) => championScopes.has(scope))
    .sort(compareCodeUnits)
  if (shared.length !== 1) {
    const reason =
      shared.length === 0
        ? `${name}: the champion and the candidate share no ruler and harness on the ${split} split, so they do not compare`
        : `${name}: the candidates share ${shared.length} rulers and harnesses on the ${split} split; name one`
    return decision({ reasons: [reason] })
  }
  const [ruler, harness] = JSON.parse(shared[0]!) as [string, string]
  const scoped = onSplit.filter((row) => row.ruler === ruler && row.harness === harness)
  const reasons: string[] = []
  const requireCalibrated = settings.requireCalibratedJudges ?? true
  const verdictOf = (stage: string, metric: string, judge: string | null) =>
    judge === null
      ? null
      : (calibrationOf(settings.calibrations, { path: path.id, stage, metric, judge, ruler })?.audit
          .verdict ?? 'missing')
  const mayCount = (stage: string, metric: string, judge: string | null) =>
    judge === null || !requireCalibrated || verdictOf(stage, metric, judge) === 'admit'

  // The controls are read beside the two candidates only, under the graders this decision may count: a third
  // candidate's items, or a judge that cannot count, neither proves nor refuses the ruler for this pair.
  const controlIds = new Set((path.controls ?? []).map((control) => control.candidate))
  const controls = controlsOn(
    registry,
    scoped.filter(
      (row) =>
        (row.candidate === settings.champion ||
          row.candidate === settings.candidate ||
          controlIds.has(row.candidate)) &&
        mayCount(row.stage, row.metric, row.judge),
    ),
    path.id,
  )
  if (settings.requireAdmittedRuler ?? true) {
    if (controls.status !== 'admitted') {
      reasons.push(...controls.reasons.map((reason) => `ruler ${controls.status}: ${reason}`))
    }
    const tested = (path.controls ?? []).some((control) =>
      control.mustFail.some(
        (check) => check.stage === target.stage && check.metric === target.measure.metric,
      ),
    )
    if (target.measure.pass !== undefined && !tested) {
      reasons.push(`ruler: no negative control must fail ${name}, so the controls do not test it`)
    }
  }

  // The target: one paired comparison per judge (or one, for a code check), unit by unit over the same items.
  const targetRows = scoped.filter(
    (row) =>
      row.stage === target.stage &&
      row.metric === target.measure.metric &&
      (row.candidate === settings.champion || row.candidate === settings.candidate),
  )
  // A change fitted to an item the proposer saw passes it whether or not it generalizes, so a shown item decides nothing.
  const shownOnSplit = [...new Set(targetRows.map((row) => row.item))]
    .filter((item) => shown.has(item))
    .sort(compareCodeUnits)
  if (shownOnSplit.length > 0) {
    reasons.push(
      `${name}: the ${split} split holds ${shownOnSplit.length} items the proposer was shown (${listed(shownOnSplit)}); the target is decided on held-out items only`,
    )
  }
  const higher = target.measure.direction === 'higher'
  const seen = [...new Set(targetRows.map((row) => row.judge))].sort(compareJudges)
  const verdicts: KeepJudgeVerdict[] = [
    ...seen,
    ...(panelIds ?? []).filter((id) => !seen.includes(id)),
  ].map((judge) => {
    const pairedRows = pairRows(
      targetRows.filter((r) => r.judge === judge && r.candidate === settings.champion),
      targetRows.filter((r) => r.judge === judge && r.candidate === settings.candidate),
      pairing,
      minTrials,
    )
    const { before, after } = pairedRows
    let paired: PairedPromotionDecision | null = null
    if (before.length > 0) {
      // A binary target paired on single trials is paired binary data; otherwise its means are continuous.
      paired = decidePairedPromotion(higher ? before : after, higher ? after : before, {
        threshold,
        confidence,
        resamples,
        ...(target.measure.binary && pairedRows.singleTrials
          ? { binaryScale: 1 }
          : { continuous: true }),
        ...(settings.minPairs === undefined ? {} : { minPairs: settings.minPairs }),
        ...(settings.seed === undefined ? {} : { seed: settings.seed }),
      })
    }
    return {
      judge,
      calibration: verdictOf(target.stage, target.measure.metric, judge),
      counted: false,
      items: pairedRows.items,
      pairs: before.length,
      candidateMissing: pairedRows.candidateMissing,
      championMissing: pairedRows.championMissing,
      shortItems: pairedRows.shortItems,
      won:
        paired !== null &&
        paired.promote &&
        pairedRows.candidateMissing.length === 0 &&
        pairedRows.championMissing.length === 0 &&
        pairedRows.shortItems.length === 0,
      decision: paired,
    }
  })

  const label = (judge: string | null) => `${name}${judge === null ? '' : ` (${judge})`}`
  const coverageReasons = (verdict: KeepJudgeVerdict, outcome: boolean): string[] => {
    const where = label(verdict.judge)
    const out = pairingCoverageReasons(where, verdict, minTrials, pairing)
    const d = verdict.decision
    if (d === null) {
      if (out.length === 0) out.push(`${where}: no item was measured on both candidates`)
    } else if (!d.sufficient) {
      out.push(`${where}: ${verdict.pairs} paired ${unitWord(pairing)}, ${d.minimumPairs} needed`)
    } else if (outcome && !d.promote) {
      // A refused interval that clears was refused by McNemar's exact test alone (promote needs both).
      const exact = `McNemar's exact test does not reject (p = ${round(d.mcnemar?.pValue ?? Number.NaN)})`
      const against = d.clearsThreshold
        ? `which clears ${threshold}, but ${exact}`
        : `which does not clear ${threshold}${d.exactTestVetoes ? `; ${exact}` : ''}`
      out.push(
        d.indeterminate
          ? `${where}: the paired interval is indeterminate (${d.indeterminateCause})`
          : `${where}: the paired gain is ${round(d.delta)}, interval [${round(d.low)}, ${round(d.high)}], ${against}`,
      )
    }
    return out
  }

  let counted: KeepJudgeVerdict[]
  if (!judged) {
    counted = verdicts
    for (const verdict of counted) verdict.counted = true
    if (counted.length === 0) reasons.push(`${name}: no item was measured on both candidates`)
    for (const verdict of counted) reasons.push(...coverageReasons(verdict, true))
  } else {
    const may = (verdict: KeepJudgeVerdict) =>
      mayCount(target.stage, target.measure.metric, verdict.judge)
    const calibrationReason = (verdict: KeepJudgeVerdict) =>
      verdict.calibration === 'missing'
        ? `${name}: judge '${verdict.judge}' has no calibration under ruler '${ruler}'`
        : `${name}: judge '${verdict.judge}' calibration is ${verdict.calibration} under ruler '${ruler}'`
    if (panelIds !== undefined) {
      counted = []
      for (const id of panelIds) {
        const verdict = verdicts.find((v) => v.judge === id)!
        if (!may(verdict)) reasons.push(calibrationReason(verdict))
        else {
          verdict.counted = true
          counted.push(verdict)
        }
      }
    } else {
      counted = verdicts.filter(may)
      for (const verdict of counted) verdict.counted = true
      if (counted.length !== judgeCount) {
        const left = verdicts.filter((v) => !v.counted).map(calibrationReason)
        reasons.push(
          `${name} has ${counted.length} ${requireCalibrated ? 'calibrated ' : ''}judges on the ${split} split; the rule is set to ${judgeCount}` +
            (counted.length > judgeCount! ? '; name the panel with judges.ids' : '') +
            (left.length > 0 ? ` (${left.join('; ')})` : ''),
        )
      }
    }
    for (const verdict of counted) reasons.push(...coverageReasons(verdict, false))
  }
  const wins = counted.filter((verdict) => verdict.won).length
  if (judged && counted.length === judgeCount && wins < quorum!) {
    reasons.push(`${wins} of ${judgeCount} judges saw a gain on ${name}; ${quorum} must`)
  }

  // Every floored measure on the path, the target included, for the candidate.
  const floorChecks: KeepFloorCheck[] = []
  for (const rule of floors) {
    const { stage, measure } = rule.entry
    const isTarget = stage === target.stage && measure.metric === target.measure.metric
    const own = (candidate: string, judge: string | null) =>
      scoped.filter(
        (row) =>
          row.candidate === candidate &&
          row.stage === stage &&
          row.metric === measure.metric &&
          row.judge === judge,
      )
    const what = `${stage}.${measure.metric}${rule.passAllK === undefined ? '' : ` pass^${rule.passAllK}`}`
    const higher = rule.passAllK !== undefined || measure.direction === 'higher'
    const graders: Array<string | null> =
      measure.grader === 'code'
        ? [null]
        : isTarget
          ? counted.map((verdict) => verdict.judge)
          : [
              ...new Set(
                scoped
                  .filter(
                    (row) =>
                      (row.candidate === settings.candidate ||
                        row.candidate === settings.champion) &&
                      row.stage === stage &&
                      row.metric === measure.metric,
                  )
                  .map((row) => row.judge),
              ),
            ]
              .filter((judge) => mayCount(stage, measure.metric, judge))
              .sort(compareJudges)
    if (graders.length === 0) {
      const measured = scoped.some(
        (row) =>
          row.candidate === settings.candidate &&
          row.stage === stage &&
          row.metric === measure.metric,
      )
      reasons.push(
        measured
          ? `${what}: no calibrated judge measured it under ruler '${ruler}'`
          : `${what} has a floor of ${rule.floor} and was not measured`,
      )
      floorChecks.push({
        stage,
        metric: measure.metric,
        unit: rule.passAllK === undefined ? measure.unit : 'ratio',
        direction: higher ? 'higher' : 'lower',
        judge: null,
        on: rule.passAllK === undefined ? 'mean' : { passAllK: rule.passAllK },
        floor: rule.floor,
        value: null,
        items: 0,
        held: false,
      })
      continue
    }
    for (const judge of graders) {
      const where = `${what}${judge === null ? '' : ` (${judge})`}`
      const mine = own(settings.candidate, judge)
      const championItems = new Set(own(settings.champion, judge).map((row) => row.item))
      const mineItems = new Set(mine.map((row) => row.item))
      const missing = [...championItems].filter((item) => !mineItems.has(item)).length
      let value: number | null
      let items: number
      let complete = true
      if (rule.passAllK === undefined) {
        const means = [...itemStats(mine).values()].map((stat) => stat.mean)
        value = means.length === 0 ? null : mean(means)
        items = means.length
      } else {
        const reliability = passAllK(mine, measure, rule.passAllK)
        value = reliability.value
        items = reliability.complete
        complete = reliability.incomplete.length === 0
        if (!complete && mine.length > 0) {
          reasons.push(
            `${where}: ${reliability.incomplete.length} items have fewer than ${rule.passAllK} trials`,
          )
        }
      }
      if (missing > 0 && mine.length > 0) {
        reasons.push(
          `${where}: the candidate was not measured on ${missing} of the ${championItems.size} items the champion was`,
        )
      }
      const meets = value !== null && (higher ? value >= rule.floor : value <= rule.floor)
      if (mine.length === 0)
        reasons.push(`${where} has a floor of ${rule.floor} and was not measured`)
      else if (value !== null && !meets) {
        const unit = rule.passAllK === undefined ? ` ${measure.unit}` : ''
        reasons.push(
          `${where} is ${round(value)}${unit}, ${higher ? 'below' : 'above'} its floor of ${rule.floor}`,
        )
      }
      floorChecks.push({
        stage,
        metric: measure.metric,
        unit: rule.passAllK === undefined ? measure.unit : 'ratio',
        direction: higher ? 'higher' : 'lower',
        judge,
        on: rule.passAllK === undefined ? 'mean' : { passAllK: rule.passAllK },
        floor: rule.floor,
        value,
        items,
        held: meets && complete && missing === 0,
      })
    }
  }

  // Hard floors, item by item on every split the rule reads: one breached trial refuses where the champion held it,
  // and breaching more often than the champion did refuses where it did not.
  const hardFloorChecks: KeepHardFloorCheck[] = []
  const readSplits = guardRule === null ? [split] : [split, guardRule.split]
  for (const { entry, floor, inherit } of hardFloors) {
    const { stage, measure } = entry
    const holds = (value: number) =>
      measure.direction === 'higher' ? value >= floor : value <= floor
    for (const where of readSplits) {
      const what = `hard floor ${stage}.${measure.metric} on ${where}`
      const mine = rows.filter(
        (row) =>
          row.path === path.id &&
          row.split === where &&
          row.ruler === ruler &&
          row.harness === harness &&
          row.stage === stage &&
          row.metric === measure.metric &&
          (row.candidate === settings.candidate || row.candidate === settings.champion),
      )
      const graders: Array<string | null> =
        measure.grader === 'code'
          ? [null]
          : [...new Set(mine.map((row) => row.judge))]
              .filter((judge) => mayCount(stage, measure.metric, judge))
              .sort(compareJudges)
      if (graders.length === 0) {
        reasons.push(`${what} (${floor}) was not measured`)
        hardFloorChecks.push({
          stage,
          metric: measure.metric,
          split: where,
          direction: measure.direction,
          judge: null,
          floor,
          inherit,
          breached: [],
          worse: [],
          inherited: [],
          missing: [],
          items: 0,
          held: false,
        })
        continue
      }
      for (const judge of graders) {
        const named = `${what}${judge === null ? '' : ` (${judge})`}`
        const own = (candidate: string) =>
          trialsByItem(mine.filter((row) => row.candidate === candidate && row.judge === judge))
        const champion = own(settings.champion)
        const candidate = own(settings.candidate)
        const breached: string[] = []
        const worse: string[] = []
        const inherited: string[] = []
        const short: string[] = []
        // An item the champion was measured on and the candidate was not: its check may be what failed.
        const missing = [...champion.keys()]
          .filter((item) => !candidate.has(item))
          .sort(compareCodeUnits)
        const breachRate = (values: readonly number[]) =>
          values.filter((value) => !holds(value)).length / values.length
        for (const [item, values] of candidate) {
          if (values.length < minTrials) short.push(item)
          if (values.every(holds)) continue
          const before = champion.get(item)
          // Where the champion breached too, an inheriting floor refuses the candidate only for breaching more often.
          if (!inherit || before === undefined || before.every(holds)) breached.push(item)
          else if (breachRate(values) > breachRate(before)) worse.push(item)
          else inherited.push(item)
        }
        breached.sort(compareCodeUnits)
        worse.sort(compareCodeUnits)
        inherited.sort(compareCodeUnits)
        short.sort(compareCodeUnits)
        if (candidate.size === 0) reasons.push(`${named} (${floor}) was not measured`)
        else if (missing.length > 0) {
          reasons.push(
            `${named}: the candidate was not measured on ${missing.length} of the ${champion.size} items the champion was (${listed(missing)})`,
          )
        }
        if (short.length > 0) {
          reasons.push(
            `${named}: ${short.length} of the ${candidate.size} items have fewer than ${minTrials} trials of the candidate (${listed(short)})`,
          )
        }
        if (breached.length > 0) {
          reasons.push(
            inherit
              ? `${named}: the candidate breached ${floor} on ${breached.length} items where every champion trial held it (${listed(breached)})`
              : `${named}: the candidate breached ${floor} on ${breached.length} items, and this floor refuses every breach, the champion's included (${listed(breached)})`,
          )
        }
        if (worse.length > 0) {
          reasons.push(
            `${named}: the candidate breached ${floor} on more of its trials than the champion did on ${worse.length} items (${listed(worse)})`,
          )
        }
        hardFloorChecks.push({
          stage,
          metric: measure.metric,
          split: where,
          direction: measure.direction,
          judge,
          floor,
          inherit,
          breached,
          worse,
          inherited,
          missing,
          items: candidate.size,
          held:
            candidate.size > 0 &&
            missing.length === 0 &&
            short.length === 0 &&
            breached.length === 0 &&
            worse.length === 0,
        })
      }
    }
  }

  // The guard: other items, on their own split under the same ruler, harness and counted graders, on the target.
  let guard: KeepGuardCheck | null = null
  if (guardRule !== null) {
    const guardRows = rows.filter(
      (row) =>
        row.path === path.id &&
        row.split === guardRule.split &&
        row.ruler === ruler &&
        row.harness === harness &&
        row.stage === target.stage &&
        row.metric === target.measure.metric &&
        (row.candidate === settings.champion || row.candidate === settings.candidate),
    )
    const graders = judged ? counted.map((verdict) => verdict.judge) : [null]
    const isCheck = target.measure.pass !== undefined
    const guardVerdicts = graders.map((judge): KeepGuardVerdict => {
      const where = `guard ${guardRule.split}: ${label(judge)}`
      const championRows = guardRows.filter(
        (r) => r.judge === judge && r.candidate === settings.champion,
      )
      const candidateRows = guardRows.filter(
        (r) => r.judge === judge && r.candidate === settings.candidate,
      )
      const pairedRows = pairRows(championRows, candidateRows, guardRule.pairing, minTrials)
      // An item passed on every champion trial and failed on every candidate trial is broken, whatever the interval says.
      const broken: string[] = []
      if (isCheck) {
        const championTrials = trialsByItem(championRows)
        for (const [item, values] of trialsByItem(candidateRows)) {
          const before = championTrials.get(item)
          if (!before || pairedRows.shortItems.includes(item)) continue
          if (
            before.every((v) => passes(target.measure, v)) &&
            values.every((v) => !passes(target.measure, v))
          ) {
            broken.push(item)
          }
        }
        broken.sort(compareCodeUnits)
      }
      // The champion as the treatment: `promote` says it beats the candidate by more than the margin, beyond noise.
      let regression: PairedPromotionDecision | null = null
      const { before, after } = pairedRows
      if (before.length > 0) {
        regression = decidePairedPromotion(higher ? after : before, higher ? before : after, {
          threshold: guardRule.margin,
          confidence,
          resamples,
          ...(target.measure.binary && pairedRows.singleTrials
            ? { binaryScale: 1 }
            : { continuous: true }),
          ...(settings.minPairs === undefined ? {} : { minPairs: settings.minPairs }),
          ...(settings.seed === undefined ? {} : { seed: settings.seed }),
        })
      }
      const verdict = {
        judge,
        items: pairedRows.items,
        pairs: before.length,
        candidateMissing: pairedRows.candidateMissing,
        championMissing: pairedRows.championMissing,
        shortItems: pairedRows.shortItems,
        broken,
        regression,
        held: false,
      }
      const out = pairingCoverageReasons(where, verdict, minTrials, guardRule.pairing)
      if (regression === null) {
        if (out.length === 0) out.push(`${where}: no item was measured on both candidates`)
      } else if (!regression.sufficient) {
        out.push(
          `${where}: ${before.length} paired ${unitWord(guardRule.pairing)}, ${regression.minimumPairs} needed to tell a regression from noise`,
        )
      } else if (regression.promote) {
        out.push(
          `${where}: the candidate falls ${round(regression.delta)} below the champion, interval [${round(regression.low)}, ${round(regression.high)}], a regression beyond the margin of ${guardRule.margin}`,
        )
      }
      if (broken.length > 0) {
        out.push(
          `${where}: ${broken.length} items passed every champion trial and failed every candidate trial (${listed(broken)})`,
        )
      }
      reasons.push(...out)
      return { ...verdict, held: out.length === 0 }
    })
    if (guardVerdicts.length === 0) {
      reasons.push(`guard ${guardRule.split}: no counted grader of ${name} to read it with`)
    }
    guard = {
      split: guardRule.split,
      margin: guardRule.margin,
      pairing: guardRule.pairing.by,
      graders: guardVerdicts,
      held: guardVerdicts.length > 0 && guardVerdicts.every((verdict) => verdict.held),
    }
  }

  // The null comparison: the champion's copy, decided against the champion by the same rule on the target alone. It is
  // the champion's configuration, so only noise could keep it.
  let nullCopy: KeepNullCopyCheck | null = null
  if (settings.nullCopy !== undefined) {
    const {
      guard: _guard,
      hardFloors: _hardFloors,
      floors: _floors,
      shown: _shown,
      nullCopy: copy,
      ...onTarget
    } = settings
    const copied = decideKeep(registry, rows, {
      ...onTarget,
      candidate: copy,
      ruler,
      harness,
    })
    const countedCopy = copied.judges.filter((verdict) => verdict.counted)
    const paired =
      countedCopy.length === (judgeCount ?? 1) &&
      countedCopy.every(
        (verdict) =>
          verdict.decision !== null &&
          verdict.candidateMissing.length === 0 &&
          verdict.championMissing.length === 0 &&
          verdict.shortItems.length === 0,
      )
    // A copy that repeats the champion's measurements, by sharing its runs or by reproducing every graded trial value,
    // as a response or verdict cache would, measured no noise: its holding says nothing. A consistent system repeats a
    // binary value on every item without any cache, so there the repeat is reported and only shared runs refuse.
    const targetRowsOf = (candidate: string, judge: string | null) =>
      scoped.filter(
        (row) =>
          row.stage === target.stage &&
          row.metric === target.measure.metric &&
          row.candidate === candidate &&
          row.judge === judge,
      )
    const championRuns = new Set(
      scoped
        .filter(
          (row) =>
            row.stage === target.stage &&
            row.metric === target.measure.metric &&
            row.candidate === settings.champion,
        )
        .map((row) => row.run),
    )
    const sharedRuns = [
      ...new Set(
        scoped
          .filter(
            (row) =>
              row.stage === target.stage &&
              row.metric === target.measure.metric &&
              row.candidate === copy &&
              championRuns.has(row.run),
          )
          .map((row) => row.run),
      ),
    ].sort(compareCodeUnits)
    const identical =
      countedCopy.length > 0 &&
      countedCopy.every((verdict) => {
        const before = trialsByItem(targetRowsOf(settings.champion, verdict.judge))
        const after = trialsByItem(targetRowsOf(copy, verdict.judge))
        const same = (a: readonly number[], b: readonly number[]) => {
          const x = [...a].sort((p, q) => p - q)
          const y = [...b].sort((p, q) => p - q)
          return x.length === y.length && x.every((value, i) => value === y[i])
        }
        return (
          after.size > 0 &&
          [...after].every(([item, values]) => before.has(item) && same(before.get(item)!, values))
        )
      })
    const cachedLike = identical && !target.measure.binary
    const measured = paired && sharedRuns.length === 0 && !cachedLike
    const kept = measured && copied.wins >= (quorum ?? 1)
    if (sharedRuns.length > 0) {
      reasons.push(
        `null copy '${copy}': its ${name} rows share ${sharedRuns.length} runs with the champion's (${listed(sharedRuns)}), so they repeat the champion's measurements; run the copy as its own run`,
      )
    } else if (paired && cachedLike) {
      reasons.push(
        `null copy '${copy}': every ${name} trial repeats the champion's value under every counted grader, so it measured no noise; re-run the copy and judge it without response or verdict caches`,
      )
    } else if (!paired) {
      const why = copied.reasons.filter((reason) => reason.startsWith(name))
      reasons.push(
        `null copy '${copy}': not paired with the champion on every ${name} item under every counted grader` +
          (why.length > 0 ? ` (${why.join('; ')})` : ''),
      )
    } else if (kept) {
      reasons.push(
        `null copy '${copy}': the rule keeps the champion's own copy on ${name}` +
          (judged ? ` (${copied.wins} of ${judgeCount} judges saw a gain)` : '') +
          ', so it cannot tell this change from noise',
      )
    }
    nullCopy = {
      candidate: copy,
      measured,
      sharedRuns,
      identical,
      kept,
      wins: copied.wins,
      judges: copied.judges,
      held: measured && !kept,
    }
  }

  return decision({
    ruler,
    harness,
    shownOnSplit,
    controls,
    wins,
    judges: verdicts,
    floors: floorChecks,
    guard,
    hardFloors: hardFloorChecks,
    nullCopy,
    reasons,
  })
}

interface PairedRows {
  /** Items both candidates were measured on. */
  items: number
  /** The paired values, champion then candidate, one per unit; items short of trials are left out. */
  before: number[]
  after: number[]
  candidateMissing: string[]
  championMissing: string[]
  shortItems: string[]
  /** Every paired value is one trial's value, never a mean. */
  singleTrials: boolean
}

/** The two candidates' rows paired as `pairing` says, with what each lacks. */
function pairRows(
  championRows: readonly MeasurementRow[],
  candidateRows: readonly MeasurementRow[],
  pairing: KeepPairing,
  minTrials: number,
): PairedRows {
  const champion = trialsByItem(championRows)
  const candidate = trialsByItem(candidateRows)
  const candidateMissing = [...champion.keys()]
    .filter((item) => !candidate.has(item))
    .sort(compareCodeUnits)
  const championMissing = [...candidate.keys()]
    .filter((item) => !champion.has(item))
    .sort(compareCodeUnits)
  const both = [...champion.keys()].filter((item) => candidate.has(item)).sort(compareCodeUnits)
  const shortItems = both.filter((item) => {
    const a = champion.get(item)!.length
    const b = candidate.get(item)!.length
    return a < minTrials || b < minTrials || (pairing.by === 'trial' && a !== b)
  })
  const usable = both.filter((item) => !shortItems.includes(item))
  const before: number[] = []
  const after: number[] = []
  let singleTrials: boolean
  if (pairing.by === 'trial') {
    for (const item of usable) {
      const a = champion.get(item)!
      const b = candidate.get(item)!
      for (let k = 0; k < a.length; k++) {
        before.push(a[k]!)
        after.push(b[k]!)
      }
    }
    singleTrials = true
  } else if (pairing.by === 'item') {
    for (const item of usable) {
      before.push(mean(champion.get(item)!))
      after.push(mean(candidate.get(item)!))
    }
    singleTrials = usable.every(
      (item) => champion.get(item)!.length === 1 && candidate.get(item)!.length === 1,
    )
  } else {
    const byUnit = new Map<string, string[]>()
    for (const item of usable) {
      const unit = pairing.units[item]
      if (typeof unit !== 'string' || unit.length === 0) {
        throw new ValidationError(`keep rule: pairing.units names no unit for item '${item}'`)
      }
      byUnit.set(unit, [...(byUnit.get(unit) ?? []), item])
    }
    for (const unit of [...byUnit.keys()].sort(compareCodeUnits)) {
      const items = byUnit.get(unit)!
      before.push(mean(items.map((item) => mean(champion.get(item)!))))
      after.push(mean(items.map((item) => mean(candidate.get(item)!))))
    }
    singleTrials = [...byUnit.values()].every(
      (items) =>
        items.length === 1 &&
        champion.get(items[0]!)!.length === 1 &&
        candidate.get(items[0]!)!.length === 1,
    )
  }
  return {
    items: both.length,
    before,
    after,
    candidateMissing,
    championMissing,
    shortItems,
    singleTrials,
  }
}

/** Each item's values in trial order: by run, then trial number. */
function trialsByItem(rows: readonly MeasurementRow[]): Map<string, number[]> {
  const sorted = [...rows].sort((a, b) => compareCodeUnits(a.run, b.run) || a.trial - b.trial)
  const out = new Map<string, number[]>()
  for (const row of sorted) out.set(row.item, [...(out.get(row.item) ?? []), row.value])
  return out
}

/** Why a pairing is incomplete: items one candidate lacks, and items short of trials. */
function pairingCoverageReasons(
  where: string,
  paired: {
    items: number
    candidateMissing: string[]
    championMissing: string[]
    shortItems: string[]
  },
  minTrials: number,
  pairing: KeepPairing,
): string[] {
  const out: string[] = []
  if (paired.candidateMissing.length > 0) {
    out.push(
      `${where}: the candidate was not measured on ${paired.candidateMissing.length} of the ${paired.items + paired.candidateMissing.length} items the champion was`,
    )
  }
  if (paired.championMissing.length > 0) {
    out.push(
      `${where}: the champion was not measured on ${paired.championMissing.length} of the ${paired.items + paired.championMissing.length} items the candidate was`,
    )
  }
  if (paired.shortItems.length > 0) {
    out.push(
      `${where}: ${paired.shortItems.length} of the ${paired.items} items have fewer than ${minTrials} trials of a candidate${pairing.by === 'trial' ? ' or unequal trials of the two' : ''} (${listed(paired.shortItems)})`,
    )
  }
  return out
}

function checkGuard(
  guard: KeepGuardSettings | undefined,
  split: string,
): { split: string; margin: number; pairing: KeepPairing } | null {
  if (guard === undefined) return null
  if (typeof guard.split !== 'string' || guard.split.length === 0) {
    throw new ValidationError('keep rule: guard.split names the split of the items to guard')
  }
  if (guard.split === split) {
    throw new ValidationError(
      `keep rule: guard.split is the target split '${split}'; the guard reads other items`,
    )
  }
  const margin = guard.margin ?? 0
  if (!Number.isFinite(margin) || margin < 0) {
    throw new ValidationError(
      `keep rule: guard.margin must be finite and at least 0, got ${margin}`,
    )
  }
  return { split: guard.split, margin, pairing: checkPairing(guard.pairing, 'guard.pairing') }
}

function checkPairing(pairing: KeepPairing | undefined, where: string): KeepPairing {
  if (pairing === undefined) return { by: 'item' }
  if (pairing.by === 'item' || pairing.by === 'trial') return pairing
  if (pairing.by === 'unit') {
    if (pairing.units === null || typeof pairing.units !== 'object') {
      throw new ValidationError(`keep rule: ${where}.units maps each item to its unit`)
    }
    return pairing
  }
  throw new ValidationError(`keep rule: ${where}.by is item, unit or trial`)
}

function unitWord(pairing: KeepPairing): string {
  return pairing.by === 'item' ? 'items' : pairing.by === 'unit' ? 'units' : 'trials'
}

/** Up to five ids, then how many more. */
function listed(ids: readonly string[]): string {
  return ids.length <= 5
    ? ids.join(', ')
    : `${ids.slice(0, 5).join(', ')} and ${ids.length - 5} more`
}

/** The declared floors and those the settings add, keyed by measure and by what they read; settings only tighten. */
function floorRules(
  measures: readonly PathMeasure[],
  added: NonNullable<KeepRuleSettings['floors']>,
  onPath: (stage: string, metric: string) => PathMeasure | undefined,
  pathId: string,
): FloorRule[] {
  const rules = new Map<string, FloorRule>()
  const key = (entry: PathMeasure, k?: number) =>
    `${entry.stage}.${entry.measure.metric}${k === undefined ? '' : `@${k}`}`
  for (const entry of measures) {
    if (entry.measure.floor !== undefined)
      rules.set(key(entry), { entry, floor: entry.measure.floor })
  }
  const named = new Set<string>()
  for (const floor of added) {
    const entry = onPath(floor.stage, floor.metric)
    const where = `keep rule: the floor on ${floor.stage}.${floor.metric}`
    if (!entry) throw new ValidationError(`${where} names no measure on path '${pathId}'`)
    if (!Number.isFinite(floor.floor)) throw new ValidationError(`${where} must be finite`)
    if (floor.passAllK !== undefined) {
      checkPassAllK(floor.passAllK, `${where}: pass^k`)
      if (entry.measure.pass === undefined)
        throw new ValidationError(`${where}: the measure declares no pass`)
    }
    const id = key(entry, floor.passAllK)
    if (named.has(id)) throw new ValidationError(`${where} is set twice`)
    named.add(id)
    const declared = rules.get(id)
    if (declared !== undefined) {
      const higher = entry.measure.direction === 'higher'
      const looser = higher ? floor.floor < declared.floor : floor.floor > declared.floor
      if (looser) {
        throw new ValidationError(
          `${where} (${floor.floor}) is looser than its declared floor (${declared.floor}); settings may only add or tighten floors`,
        )
      }
    }
    rules.set(id, {
      entry,
      floor: floor.floor,
      ...(floor.passAllK === undefined ? {} : { passAllK: floor.passAllK }),
    })
  }
  return [...rules.values()]
}

/** Each item's mean over its rows and how many rows it has: trials of an item are one unit, never several. */
export function itemStats(
  rows: readonly MeasurementRow[],
): Map<string, { mean: number; n: number }> {
  const sums = new Map<string, { sum: number; n: number }>()
  for (const row of rows) {
    const entry = sums.get(row.item) ?? { sum: 0, n: 0 }
    entry.sum += row.value
    entry.n += 1
    sums.set(row.item, entry)
  }
  return new Map([...sums].map(([item, { sum, n }]) => [item, { mean: sum / n, n }]))
}

function mean(values: readonly number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

function round(value: number): number {
  return Number(value.toPrecision(4))
}

function compareJudges(a: string | null, b: string | null): number {
  return compareCodeUnits(a ?? '', b ?? '')
}
