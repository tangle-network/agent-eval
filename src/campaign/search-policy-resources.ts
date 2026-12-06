/** Resource comparison over identical admitted search trials. */
import { compareCodeUnits } from '../ledger-core/canonical'
import { dominates, type Objective, paretoFrontier, paretoFrontierWithCrowding } from '../pareto'
import { mean } from '../statistics/mean'
import type { SearchPolicyTrial, SearchPolicyView } from './search-policy'

export type SearchFrontierResource = 'billedUsd' | 'attemptWallMs'

interface Member {
  nodeId: string
  ordinal: number
  mean: number
  quality: number
  resourceEvidence: Record<string, number>
  distance: number
}

/**
 * A full paired cohort is the root's admitted trials on the policy split.
 * A candidate cannot enter by measuring only the tasks or repeats it handles
 * cheaply. A resource may be unknown even when the scored cohort matches.
 */
export function measuredFrontier(
  view: SearchPolicyView,
  resources: readonly SearchFrontierResource[],
): { frontier: Member[]; evidence: Record<string, number> } {
  const { members, evidence } = measureCohort(view, resources)
  const axes: Objective<Member>[] = [
    { name: 'quality', direction: view.direction, value: (member) => member.quality },
    ...resourceAxes(resources),
  ]
  // A constant axis cannot distinguish members. In particular, a fully free
  // cohort should not have arbitrary boundaries solely because of its cost.
  const active = axes.filter((axis) =>
    members.some((member) => axis.value(member) !== axis.value(members[0]!)),
  )
  const frontier =
    active.length === 0
      ? members
      : paretoFrontierWithCrowding(members, active).map(({ candidate, distance }) => ({
          ...candidate,
          distance,
        }))
  return { frontier, evidence: { ...evidence, frontierSize: frontier.length } }
}

/** Select an eligible non-dominated alternative in registration order. A gain
 * on one unit cannot compensate for a quality loss on another here. */
export function measuredResourceAdvance(
  view: SearchPolicyView,
  resources: readonly SearchFrontierResource[],
  qualityLeader: string,
): string {
  const { members } = measureCohort(view, resources)
  const held = members.find(({ nodeId }) => nodeId === qualityLeader)
  if (!held) return qualityLeader
  const quality = view.unitScores(qualityLeader)
  const axes = resourceAxes(resources)
  const eligible = members.filter((candidate) => {
    if (!dominates(candidate, held, axes)) return false
    const scores = view.unitScores(candidate.nodeId)
    return (
      scores.length === quality.length &&
      scores.every((score, index) => {
        const original = quality[index]!
        return score.unitId === original.unitId && score.mean === original.mean
      })
    )
  })
  return paretoFrontier(eligible, axes).frontier[0]?.nodeId ?? qualityLeader
}

function resourceAxes(resources: readonly SearchFrontierResource[]): Objective<Member>[] {
  return resources.map((resource) => ({
    name: resource,
    direction: 'minimize',
    value: (member) => member.resourceEvidence[resource]!,
  }))
}

/** Recheck the recorded leader change from the same admitted trials the policy consumed. */
export function pairedResourceAdvance(
  view: SearchPolicyView,
  resources: readonly SearchFrontierResource[],
  previous: string,
  next: string,
) {
  if (previous === next || measuredResourceAdvance(view, resources, previous) !== next) {
    throw new Error('Search trials do not support a resource advance over the incumbent')
  }
  const before = view.trials!(previous)
  const after = view.trials!(next)
  return {
    matchedTrials: before.length,
    resources: resources.map((resource) => ({
      resource,
      incumbent: average(before, resource)!,
      candidate: average(after, resource)!,
    })),
  }
}

function measureCohort(view: SearchPolicyView, resources: readonly SearchFrontierResource[]) {
  const cohort = orderedTrials(view.trials?.(view.rootNodeId) ?? [])
  const comparable =
    cohort.length > 0 && cohort.every((trial) => trial.lane !== null && scored(trial))
  const evidence = {
    matchedTrials: comparable ? cohort.length : 0,
    unmatchedCandidates: 0,
    unknownBilledCandidates: 0,
    unknownWallCandidates: 0,
  }
  const members: Member[] = []
  const sign = view.direction === 'maximize' ? 1 : -1
  view.screened.forEach((nodeId, ordinal) => {
    const trials = nodeId === view.rootNodeId ? cohort : orderedTrials(view.trials?.(nodeId) ?? [])
    if (!comparable || !matchesCohort(trials, cohort)) {
      evidence.unmatchedCandidates += 1
      return
    }
    const billedUsd = average(trials, 'billedUsd')
    const attemptWallMs = average(trials, 'attemptWallMs')
    if (billedUsd === null) evidence.unknownBilledCandidates += 1
    if (attemptWallMs === null) evidence.unknownWallCandidates += 1
    const measured = { billedUsd, attemptWallMs }
    const quality = mean(view.unitScores(nodeId).map((unit) => unit.mean))
    if (!Number.isFinite(quality) || resources.some((resource) => measured[resource] === null)) {
      return
    }
    const resourceEvidence: Record<string, number> = { pairedQuality: quality }
    for (const resource of resources) resourceEvidence[resource] = measured[resource]!
    members.push({ nodeId, ordinal, mean: sign * quality, quality, resourceEvidence, distance: 0 })
  })
  return { members, evidence }
}

function scored(trial: SearchPolicyTrial): boolean {
  return trial.score !== null && Number.isFinite(trial.score)
}

function orderedTrials(trials: readonly SearchPolicyTrial[]): SearchPolicyTrial[] {
  return [...trials].sort(
    (left, right) => compareCodeUnits(left.taskId, right.taskId) || left.rep - right.rep,
  )
}

function matchesCohort(
  trials: readonly SearchPolicyTrial[],
  cohort: readonly SearchPolicyTrial[],
): boolean {
  return (
    trials.length === cohort.length &&
    trials.every((trial, index) => {
      const expected = cohort[index]!
      return (
        scored(trial) &&
        trial.taskId === expected.taskId &&
        trial.rep === expected.rep &&
        trial.lane === expected.lane
      )
    })
  )
}

function average(
  trials: readonly SearchPolicyTrial[],
  resource: SearchFrontierResource,
): number | null {
  let total = 0
  for (const trial of trials) {
    const value = trial[resource]
    if (value === null) return null
    total += value
  }
  const result = total / trials.length
  return Number.isFinite(result) ? result : null
}
