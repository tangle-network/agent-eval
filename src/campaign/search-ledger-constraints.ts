/** Shared ledger limits and structural event constraints for writers and replay. */

import { SearchLedgerIntegrityError } from './search-ledger-errors'
import type {
  SearchCellStage,
  SearchClaimForm,
  SearchClaimOutcome,
  SearchOpenedEvent,
  SearchSplit,
} from './search-ledger-types'

export const MAX_LABEL_CHARS = 200
export const USD_TOLERANCE = 1e-9
/** Finalists a claim tests against the root when its header names no limit.
 * Each one adds a row of test cells to the claim reserve. */
export const DEFAULT_SEARCH_CLAIM_MAX_FINALISTS = 3

/** A header's claim settings with every default filled in. */
export interface ResolvedSearchClaimForm {
  maxFinalists: number
  pairwise: boolean
  /** Null: no set contrast. */
  topK: number | null
  onUnresolvable: 'estimate' | 'refuse'
  outcome: SearchClaimOutcome
  /** Null: the claim bounds no judge error. */
  judgeError: {
    maxFalseAcceptRate: number | null
    maxFalseRejectRate: number | null
    minPlants: number
  } | null
  /** Null: every test unit decides and no result is read by method. */
  grading: { byUnit: Readonly<Record<string, string>>; primary: readonly string[] | null } | null
}

/** The one reading of `objective.claimForm`, for the claim, the kernel and replay. */
export function resolveSearchClaimForm(form: SearchClaimForm | undefined): ResolvedSearchClaimForm {
  return {
    maxFinalists: form?.maxFinalists ?? DEFAULT_SEARCH_CLAIM_MAX_FINALISTS,
    pairwise: form?.contrasts?.pairwise ?? false,
    topK: form?.contrasts?.topK ?? null,
    onUnresolvable: form?.onUnresolvable ?? 'estimate',
    outcome: form?.outcome ?? { kind: 'score' },
    judgeError: form?.judgeError
      ? {
          maxFalseAcceptRate: form.judgeError.maxFalseAcceptRate ?? null,
          maxFalseRejectRate: form.judgeError.maxFalseRejectRate ?? null,
          minPlants: form.judgeError.minPlants ?? 1,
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

/**
 * The decisions a claim's family-wise confidence is divided among when
 * `finalists` go to test: one per finalist against the root, two per pair of
 * finalists (either may be declared better), and one for the set.
 */
export function searchClaimFamily(
  form: Pick<ResolvedSearchClaimForm, 'pairwise' | 'topK'>,
  finalists: number,
): number {
  const k = Math.max(1, finalists)
  return k + (form.pairwise ? k * (k - 1) : 0) + (searchClaimSetSize(form, k) > 0 ? 1 : 0)
}

/** Refuse a header whose claim settings contradict each other or its test split. */
export function assertSearchClaimForm(header: SearchOpenedEvent): void {
  if (header.objective.claimForm === undefined) return
  const form = resolveSearchClaimForm(header.objective.claimForm)
  if (form.outcome.kind === 'cost-to-first-correct' && form.topK !== null) {
    throw integrity(
      'the claim form asks for a set contrast under the cost outcome; a set averages scores per unit, and a censored cost has no mean',
    )
  }
  if (
    form.judgeError !== null &&
    form.judgeError.maxFalseAcceptRate === null &&
    form.judgeError.maxFalseRejectRate === null
  ) {
    throw integrity(
      'the claim form names judgeError without a bound; set maxFalseAcceptRate or maxFalseRejectRate',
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
