/** Shared ledger limits and structural event constraints for writers and replay. */

import {
  type JudgeErrorPolicy,
  type JudgePlantRate,
  type JudgePlantRecord,
  judgeErrorFromRecords,
} from '../meta-eval/plants'
import { SearchLedgerIntegrityError } from './search-ledger-errors'
import { compareStrings } from './search-ledger-ordering'
import type {
  SearchCellStage,
  SearchClaimDeciding,
  SearchClaimForm,
  SearchClaimJudgeError,
  SearchClaimOutcome,
  SearchOpenedEvent,
  SearchSplit,
} from './search-ledger-types'

export const MAX_LABEL_CHARS = 200
export const USD_TOLERANCE = 1e-9
/** Finalists a claim tests against the root when its header names no limit.
 * Each one adds a row of test cells to the claim reserve. */
export const DEFAULT_SEARCH_CLAIM_MAX_FINALISTS = 3
/** Joint confidence of a judge's two error-rate intervals when the header's
 * `claimForm.judgeError` names none. */
export const DEFAULT_SEARCH_JUDGE_ERROR_CONFIDENCE = 0.95

/** A header's claim settings with every default filled in. */
export interface ResolvedSearchClaimForm {
  maxFinalists: number
  pairwise: boolean
  /** Null: no set contrast. */
  topK: number | null
  onUnresolvable: 'estimate' | 'refuse'
  outcome: SearchClaimOutcome
  /** Null: the claim bounds no judge error. A null limit reports that rate
   * without bounding it. */
  judgeError: JudgeErrorPolicy | null
  /** Null: every test unit decides and no result is read by method. */
  grading: { byUnit: Readonly<Record<string, string>>; primary: readonly string[] | null } | null
}

/** The part of a header the claim settings are read from. */
export interface SearchClaimFormSource {
  objective: { claimForm?: SearchClaimForm }
  /** Present when the search reserved sealed final evidence. */
  finalEvidence?: unknown
}

/**
 * The one reading of `objective.claimForm`, for the claim, the kernel and
 * replay. `onUnresolvable` defaults to `estimate`, except in a search that
 * reserved sealed final evidence: an estimate exposes the reserved units, so
 * there it defaults to `refuse`.
 */
export function resolveSearchClaimForm(header: SearchClaimFormSource): ResolvedSearchClaimForm {
  const form = header.objective.claimForm
  return {
    maxFinalists: form?.maxFinalists ?? DEFAULT_SEARCH_CLAIM_MAX_FINALISTS,
    pairwise: form?.contrasts?.pairwise ?? false,
    topK: form?.contrasts?.topK ?? null,
    onUnresolvable:
      form?.onUnresolvable ?? (header.finalEvidence === undefined ? 'estimate' : 'refuse'),
    outcome: form?.outcome ?? { kind: 'score' },
    judgeError: form?.judgeError
      ? {
          confidence: form.judgeError.confidence ?? DEFAULT_SEARCH_JUDGE_ERROR_CONFIDENCE,
          maxFalseAcceptanceRate: form.judgeError.maxFalseAcceptanceRate ?? null,
          maxFalseRejectionRate: form.judgeError.maxFalseRejectionRate ?? null,
        }
      : null,
    grading: form?.grading
      ? { byUnit: form.grading.byUnit, primary: form.grading.primary ?? null }
      : null,
  }
}

/** Finalists the set contrast averages when `finalists` go to test; 0 when
 * the claim tests no set. One finalist is its own contrast against the root. */
export function searchClaimSetSize(
  form: Pick<ResolvedSearchClaimForm, 'topK'>,
  finalists: number,
): number {
  return form.topK !== null && finalists >= 2 ? Math.min(form.topK, finalists) : 0
}

/** Every contrast `finalists` make under the header decides. */
export function searchClaimDecidingAll(
  form: Pick<ResolvedSearchClaimForm, 'pairwise' | 'topK'>,
  finalists: number,
): SearchClaimDeciding {
  return {
    finalists,
    pairwise: form.pairwise && finalists >= 2,
    set: searchClaimSetSize(form, finalists) > 0,
  }
}

/**
 * The decisions a claim's family-wise confidence is divided among when
 * `finalists` go to test and `deciding` names the contrasts that decide: one
 * per deciding finalist against the root, two per pair of finalists when the
 * pairs decide (either may be declared better), and one for the set when it
 * decides. Estimates take no share. Without `deciding`, every contrast the
 * header registers decides. At least 1, so a claim of estimates alone reports
 * its intervals at the family-wise confidence.
 */
export function searchClaimFamily(
  form: Pick<ResolvedSearchClaimForm, 'pairwise' | 'topK'>,
  finalists: number,
  deciding: SearchClaimDeciding = searchClaimDecidingAll(form, finalists),
): number {
  const k = Math.max(1, finalists)
  return Math.max(
    1,
    deciding.finalists + (deciding.pairwise ? k * (k - 1) : 0) + (deciding.set ? 1 : 0),
  )
}

/** The test units the claim decides on: those of a primary grading method,
 * or every one when the header names no primary set. In unitId order. */
export function searchClaimDecidingUnits(
  header: Pick<SearchOpenedEvent, 'splits'>,
  form: Pick<ResolvedSearchClaimForm, 'grading'>,
): string[] {
  const all = [...new Set(header.splits.test.tasks.map((task) => task.unitId))].sort(
    compareStrings,
  )
  const grading = form.grading
  if (grading === null || grading.primary === null) return all
  return all.filter((unit) => grading.primary!.includes(grading.byUnit[unit]!))
}

/**
 * One node's judge error on the plant records of its scored test cells, by
 * the rule that admits an evaluator: distinct plants are the independent
 * units, an undecided plant counts against the judge in the upper bound, and
 * a bounded rate passes only when its exact upper bound is at or under the
 * limit. Without a registered bound the rates are reported unbounded.
 */
export function searchJudgeError(
  form: Pick<ResolvedSearchClaimForm, 'judgeError'>,
  nodeId: string,
  records: readonly JudgePlantRecord[],
): SearchClaimJudgeError {
  const report = judgeErrorFromRecords(
    records,
    form.judgeError ?? {
      confidence: DEFAULT_SEARCH_JUDGE_ERROR_CONFIDENCE,
      maxFalseAcceptanceRate: null,
      maxFalseRejectionRate: null,
    },
  )
  return { nodeId, cells: records.length, ...report }
}

/**
 * Why the registered judge-error bound stops a ship of `finalist` over
 * `root`: a bounded rate of either node whose verdict is not `pass`, or two
 * nodes that graded different plant sets, whose rates then measure different
 * things. Empty when the header registers no bound. The claim and the ledger
 * replay both decide with this function.
 */
export function searchJudgeErrorBlockers(
  form: Pick<ResolvedSearchClaimForm, 'judgeError'>,
  entries: readonly SearchClaimJudgeError[],
  root: string,
  finalist: string,
): string[] {
  if (form.judgeError === null) return []
  const blockers: string[] = []
  const of = (nodeId: string) => entries.find((entry) => entry.nodeId === nodeId)
  for (const nodeId of [root, finalist]) {
    const entry = of(nodeId)
    for (const [rate, verb, plant] of [
      [entry?.falseAcceptance, 'accepted', 'known-wrong'],
      [entry?.falseRejection, 'rejected', 'known-equivalent'],
    ] as const) {
      const why = rateBlocker(rate, verb, plant)
      if (why !== null) blockers.push(`the judge of ${nodeId} ${why}`)
    }
  }
  const rootSets = of(root)?.plantSets ?? []
  const finalistSets = of(finalist)?.plantSets ?? []
  if (
    rootSets.length > 0 &&
    finalistSets.length > 0 &&
    (rootSets.length !== finalistSets.length ||
      rootSets.some((digest, index) => digest !== finalistSets[index]))
  ) {
    blockers.push(
      `the judges of ${root} and ${finalist} graded different plant sets, so their error rates are not comparable`,
    )
  }
  return blockers
}

function rateBlocker(
  rate: JudgePlantRate | undefined,
  verb: 'accepted' | 'rejected',
  plant: 'known-wrong' | 'known-equivalent',
): string | null {
  if (rate === undefined) return `graded no ${plant} plant on the test split`
  if (rate.limit === null || rate.verdict === 'pass') return null
  if (rate.plants === 0) return `graded no ${plant} plant on the test split`
  const [low, high] = rate.interval!
  const undecided = rate.undecided > 0 ? `, ${rate.undecided} without a verdict,` : ''
  return rate.verdict === 'fail'
    ? `${verb} ${rate.errors} of ${rate.plants} distinct ${plant} plants${undecided} and its lower bound ${round(low)} is above the registered ${rate.limit}`
    : `${verb} ${rate.errors} of ${rate.plants} distinct ${plant} plants${undecided} and its upper bound ${round(high)} is above the registered ${rate.limit}`
}

function round(value: number): number {
  return Math.round(value * 1e4) / 1e4
}

/** Refuse a header whose claim settings contradict each other or its test split. */
export function assertSearchClaimForm(header: SearchOpenedEvent): void {
  if (header.objective.claimForm === undefined) return
  const form = resolveSearchClaimForm(header)
  if (form.outcome.kind === 'cost-to-first-correct' && form.topK !== null) {
    throw integrity(
      'the claim form asks for a set contrast under the cost outcome; a set averages scores per unit, and a censored cost has no mean',
    )
  }
  if (
    form.judgeError !== null &&
    form.judgeError.maxFalseAcceptanceRate === null &&
    form.judgeError.maxFalseRejectionRate === null
  ) {
    throw integrity(
      'the claim form names judgeError without a bound; set maxFalseAcceptanceRate or maxFalseRejectionRate',
    )
  }
  if (form.grading === null) return
  const testUnits = new Set(header.splits.test.tasks.map((task) => task.unitId))
  const labelled = Object.keys(form.grading.byUnit)
  const stray = labelled.filter((unit) => !testUnits.has(unit))
  if (stray.length > 0) {
    throw integrity(`the claim form grades ${stray.join(', ')}, which are not test units`)
  }
  const unlabelled = [...testUnits].filter((unit) => !Object.hasOwn(form.grading!.byUnit, unit))
  if (unlabelled.length > 0) {
    throw integrity(
      `the claim form names no grading method for test units ${unlabelled.join(', ')}`,
    )
  }
  if (form.grading.primary === null) return
  assertUnique([...form.grading.primary], 'primary grading method', 'search-opened')
  const methods = new Set(Object.values(form.grading.byUnit))
  const unused = form.grading.primary.filter((method) => !methods.has(method))
  if (unused.length > 0) {
    throw integrity(`no test unit is graded by the primary methods ${unused.join(', ')}`)
  }
}

export function assertStageSplit(
  cellId: string,
  stage: SearchCellStage,
  split: SearchSplit,
  isRoot: boolean,
): void {
  const allowed: Record<SearchCellStage, readonly SearchSplit[]> = {
    root: ['train', 'selection'],
    train: ['train'],
    screen: ['selection'],
    rung: ['selection'],
    claim: ['test'],
    external: ['train', 'selection'],
  }
  if (!allowed[stage].includes(split)) {
    throw integrity(`cell ${cellId}: a ${stage} cell cannot run on the ${split} split`)
  }
  if (stage === 'root' && !isRoot) {
    throw integrity(`cell ${cellId}: only the root node runs root cells`)
  }
}

export function assertUnique(values: readonly string[], label: string, eventId: string): void {
  if (new Set(values).size !== values.length) {
    throw integrity(`event ${eventId} contains duplicate ${label} values`)
  }
}
export function integrity(message: string): SearchLedgerIntegrityError {
  return new SearchLedgerIntegrityError(message)
}
