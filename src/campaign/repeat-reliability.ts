// Reliability across seeded repeats: how often a scenario succeeds in every one
// of k repeats, reported beside its mean success and counted per independent
// unit. A conversation that resolves the user's problem on two seeds out of
// four has a mean success of 0.5 and a pass^4 of 0; an agent a user can rely
// on needs the second number, which a mean never shows.

import { classifyFailureReason, type FailureBlame } from '../failure-taxonomy'
import { countRepeats, type RepeatConsistency, type RepeatRow } from '../statistics/repeat-counts'
import type { CampaignCellResult } from './types'

export interface RepeatReliabilityOptions<TArtifact> {
  /** Repeats every success must hold over: pass^k. A scenario with fewer scored
   *  repeats than `k` reports no pass^k and is listed as incomplete. */
  k: number
  /** Objective success of one repeat, decided by code from the artifact. */
  success: (artifact: TArtifact) => boolean
  /** Independent sampling unit for each scenario; scenarios sharing a unit are
   *  averaged before units are weighted equally. Default: each scenario is its
   *  own unit. */
  independentUnitByScenarioId?: ReadonlyMap<string, string>
}

export interface ScenarioRepeatReliability {
  scenarioId: string
  unit: string
  /** Scored repeats: cells that produced an artifact without an error. */
  repeats: number
  successes: number
  meanSuccess: number
  /** Unbiased pass^k over the scored repeats; null below `k` repeats. */
  passAllK: number | null
  consistency: RepeatConsistency
}

export interface RepeatReliability {
  k: number
  /** Scenarios in first-seen cell order. */
  scenarios: ScenarioRepeatReliability[]
  /** Independent units with at least one scored repeat. */
  units: number
  /** Mean success, each unit weighted equally; null with no scored repeat. */
  meanSuccess: number | null
  /** Mean success over the complete scenarios, the population `passAllK` is read on. */
  meanSuccessComplete: number | null
  /** pass^k, each unit weighted equally over its complete scenarios; null when
   *  no scenario has `k` scored repeats. */
  passAllK: number | null
  /**
   * pass^k counting a dispatch-stage error as a failed repeat unless it is blamed on the machine;
   * judge-stage errors stay voided (a measurement failure, not the agent's). An agent that hangs
   * on one of four repeats keeps pass^3 = 1 over its three scored repeats; this reads 0.25.
   */
  passAllKLowerBound: number | null
  /**
   * pass^k counting every repeat that needed a retry as failed on its first attempt: with a
   * retry policy, the scored pass^k reads "eventually passed", closer to pass@N. The cell keeps
   * only its retry count, not why the first attempt failed, so a retry of a machine fault or a
   * judge error is counted against the agent here too: read it as a lower bound on first-attempt
   * reliability, and beside `retriedCells`.
   */
  passAllKFirstAttempt: number | null
  /** Scored repeats that needed at least one retry (`retryAttempts > 0`). */
  retriedCells: number
  /** Errored cells by stage, and dispatch errors by who their reason blames. */
  erroredCells: { dispatch: Partial<Record<FailureBlame, number>>; judge: number }
  /** Scenarios with fewer than `k` scored repeats. */
  incompleteScenarios: string[]
  /** Cells that failed in dispatch or judging (the sum of `erroredCells`). */
  failedCells: number
}

/** pass^k beside mean success over a campaign's seeded repeats. */
export function repeatReliability<TArtifact>(
  cells: ReadonlyArray<CampaignCellResult<TArtifact>>,
  opts: RepeatReliabilityOptions<TArtifact>,
): RepeatReliability {
  if (!Number.isSafeInteger(opts.k) || opts.k < 1) {
    throw new RangeError(`repeatReliability: k must be a positive integer, got ${opts.k}`)
  }
  const unitOf = (scenarioId: string) =>
    opts.independentUnitByScenarioId?.get(scenarioId) ?? scenarioId
  const scored: RepeatRow[] = []
  const lowerBound: RepeatRow[] = []
  const firstAttempt: RepeatRow[] = []
  const erroredCells: RepeatReliability['erroredCells'] = { dispatch: {}, judge: 0 }
  let retriedCells = 0
  for (const cell of cells) {
    const task = cell.scenarioId
    const unit = unitOf(task)
    if (cell.error !== undefined) {
      if (cell.errorStage === 'judge') {
        erroredCells.judge += 1
        continue
      }
      // A dispatch error (or a cell from before stages were recorded) is the agent's failed
      // repeat for the lower bound, unless its reason blames the machine.
      const { blame } = classifyFailureReason(cell.error)
      erroredCells.dispatch[blame] = (erroredCells.dispatch[blame] ?? 0) + 1
      if (blame !== 'machine') {
        lowerBound.push({ task, unit, success: false })
        firstAttempt.push({ task, unit, success: false })
      }
      continue
    }
    const passed = opts.success(cell.artifact)
    if (typeof passed !== 'boolean') {
      throw new TypeError(`repeatReliability: success must return a boolean for '${task}'`)
    }
    const retried = (cell.retryAttempts ?? 0) > 0
    if (retried) retriedCells += 1
    scored.push({ task, unit, success: passed })
    lowerBound.push({ task, unit, success: passed })
    firstAttempt.push({ task, unit, success: passed && !retried })
  }

  const counts = countRepeats(scored, opts.k)
  const failedCells =
    erroredCells.judge + Object.values(erroredCells.dispatch).reduce((a, b) => a + (b ?? 0), 0)
  return {
    k: opts.k,
    scenarios: counts.tasks.map((task) => ({
      scenarioId: task.task,
      unit: task.unit,
      repeats: task.repeats,
      successes: task.successes,
      meanSuccess: task.meanSuccess,
      passAllK: task.passAllK,
      consistency: task.consistency,
    })),
    units: counts.units,
    meanSuccess: counts.meanSuccess,
    meanSuccessComplete: counts.meanSuccessComplete,
    passAllK: counts.passAllK,
    passAllKLowerBound: countRepeats(lowerBound, opts.k).passAllK,
    passAllKFirstAttempt: countRepeats(firstAttempt, opts.k).passAllK,
    retriedCells,
    erroredCells,
    incompleteScenarios: counts.incompleteTasks,
    failedCells,
  }
}
