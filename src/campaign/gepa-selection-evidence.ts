import { isRecord } from '../llm-client/json'
import { decidePairedPromotion } from '../paired-promotion-decision'
import { bonferroniConfidence } from '../statistics/multiplicity'
import { BOOTSTRAP_GATE_MIN_N } from '../statistics/paired-tests'
import type {
  ExternalOptimizerEvaluationObservation,
  ExternalTextCandidate,
} from './external-optimizer-contracts'
import type {
  GepaCandidatePopulationArtifact,
  GepaCandidatePopulationCandidate,
} from './gepa-candidate-population'

/**
 * What the paired test says about a lead. `separated`: more than chance.
 * `behind`: the selected candidate scored lower by more than chance.
 * `within-noise`: chance explains the difference. `too-few-cases` and
 * `no-spread` (every case moved by the same amount): the test cannot tell.
 */
export type GepaSelectionVerdict =
  | 'separated'
  | 'behind'
  | 'within-noise'
  | 'too-few-cases'
  | 'no-spread'

/** The selected candidate against one other candidate, case by case. */
export interface GepaSelectionComparison {
  against: 'baseline' | 'runner-up'
  /** Population index of the other candidate. */
  candidateIndex: number
  /** Selection cases on which the run measured both candidates. */
  cases: number
  /** Selection cases left out: a candidate has no score there, because its run failed. */
  excluded: number
  /** Mean selected-minus-other score over `cases`. Null when none is left. */
  delta: number | null
  /** Interval on `delta`, at the confidence corrected for every candidate compared. */
  low: number | null
  high: number | null
  /** Cases the paired test needs before it can decide. */
  minimumCases: number
  verdict: GepaSelectionVerdict
}

export interface GepaSelectionEvidence {
  /** Family-wise confidence of every comparison below. */
  confidence: number
  comparisons: GepaSelectionComparison[]
}

const CONFIDENCE = 0.95

/**
 * How far the selected candidate's lead can be trusted.
 *
 * GEPA picks the highest mean over the selection cases, so the winner of many
 * close candidates is partly the luckiest one. Each comparison pairs the two
 * candidates by case, and the confidence is divided among every candidate the
 * winner was chosen from. The caller's final comparison on unseen cases decides
 * promotion. A winner `behind` the baseline is not returned: see
 * {@link gepaKeepsBaseline}.
 *
 * GEPA keeps a zero for a case that failed to run, so scores come from the
 * observations: for a resumed run, pass those of its earlier attempts too, oldest
 * first. A case one candidate has no score for is excluded. With no case left the
 * verdict is `too-few-cases`. A recipe whose first engine keeps no pool has no
 * baseline scores, and then only the runner-up is compared.
 */
export function gepaSelectionEvidence(
  population: Pick<GepaCandidatePopulationArtifact, 'bestIndex' | 'candidates'> & {
    summary: Pick<GepaCandidatePopulationArtifact['summary'], 'scenarioIds'>
  },
  baselineHash: string,
  observations: readonly ExternalOptimizerEvaluationObservation[],
): GepaSelectionEvidence | undefined {
  const best = population.candidates.find(({ index }) => index === population.bestIndex)
  if (!best || best.candidateHash === baselineHash) return undefined
  const baseline = population.candidates.find((entry) => entry.candidateHash === baselineHash)
  const measured = measuredScores(observations)
  const { scenarioIds } = population.summary
  const runnerUp = population.candidates
    .filter(({ index, aggregateScore }) => index !== best.index && aggregateScore !== null)
    .reduce<GepaCandidatePopulationCandidate | undefined>(
      (top, entry) =>
        top === undefined || entry.aggregateScore! > top.aggregateScore! ? entry : top,
      undefined,
    )
  const comparisons: GepaSelectionComparison[] = []
  const compare = (
    against: GepaSelectionComparison['against'],
    other: GepaCandidatePopulationCandidate,
  ): void => {
    const selectedScores: number[] = []
    const otherScores: number[] = []
    for (const scenarioId of scenarioIds) {
      const selected = measured.get(caseKey(best.candidateHash, scenarioId))
      const compared = measured.get(caseKey(other.candidateHash, scenarioId))
      if (selected === undefined || compared === undefined) continue
      selectedScores.push(selected)
      otherScores.push(compared)
    }
    const excluded = scenarioIds.length - selectedScores.length
    if (selectedScores.length === 0) {
      comparisons.push({
        against,
        candidateIndex: other.index,
        cases: 0,
        excluded,
        delta: null,
        low: null,
        high: null,
        minimumCases: BOOTSTRAP_GATE_MIN_N,
        verdict: 'too-few-cases',
      })
      return
    }
    const decision = decidePairedPromotion(otherScores, selectedScores, {
      confidence: bonferroniConfidence(CONFIDENCE, population.candidates.length - 1),
    })
    comparisons.push({
      against,
      candidateIndex: other.index,
      cases: decision.n,
      excluded,
      delta: decision.delta,
      low: decision.low,
      high: decision.high,
      minimumCases: decision.minimumPairs,
      verdict: !decision.sufficient
        ? 'too-few-cases'
        : decision.high < 0
          ? 'behind'
          : decision.indeterminate
            ? 'no-spread'
            : decision.promote
              ? 'separated'
              : 'within-noise',
    })
  }
  if (baseline) compare('baseline', baseline)
  if (runnerUp && runnerUp.index !== baseline?.index) compare('runner-up', runnerUp)
  return comparisons.length === 0 ? undefined : { confidence: CONFIDENCE, comparisons }
}

const caseKey = (candidateHash: string, scenarioId: string) => `${candidateHash}:${scenarioId}`

/** The score of every candidate and case that ran, so no failure penalty is read as quality. */
function measuredScores(
  observations: readonly ExternalOptimizerEvaluationObservation[],
): ReadonlyMap<string, number> {
  const scores = new Map<string, number>()
  for (const observation of observations) {
    if (observation.kind !== 'evaluation') continue
    const { response, candidateHash, exampleId } = observation
    if (!isRecord(response) || !isRecord(response.info)) continue
    if (response.info.status !== 'scored' || typeof response.score !== 'number') continue
    scores.set(caseKey(candidateHash, exampleId), response.score)
  }
  return scores
}

/** What earlier attempts of a run measured on `scenarioIds`, as the bridge reads it. */
export interface GepaEarlierEvaluations {
  candidate: ExternalTextCandidate
  /** The last score of each case that ran. */
  scores: Record<string, number>
  /** How often each case failed to run. */
  failures: Record<string, number>
}

/** One entry per candidate. GEPA's saved state does not say which of its zeros were failures. */
export function gepaEarlierEvaluations(
  observations: readonly ExternalOptimizerEvaluationObservation[],
  scenarioIds: readonly string[],
): GepaEarlierEvaluations[] {
  const wanted = new Set(scenarioIds)
  const versions = new Map<string, GepaEarlierEvaluations>()
  for (const observation of observations) {
    if (observation.kind !== 'evaluation' || !wanted.has(observation.exampleId)) continue
    const { response, candidate, candidateHash, exampleId } = observation
    if (!isRecord(response) || !isRecord(response.info)) continue
    const version = versions.get(candidateHash) ?? { candidate, scores: {}, failures: {} }
    if (response.info.status === 'failed') {
      version.failures[exampleId] = (version.failures[exampleId] ?? 0) + 1
    } else if (response.info.status === 'scored' && typeof response.score === 'number') {
      version.scores[exampleId] = response.score
    } else continue
    versions.set(candidateHash, version)
  }
  return [...versions.values()]
}

/**
 * True when GEPA's choice scored measurably lower than the baseline on the cases both ran. GEPA
 * then preferred it only for cases the baseline has no score for, so the baseline is returned.
 */
export function gepaKeepsBaseline(evidence: GepaSelectionEvidence | undefined): boolean {
  return (evidence?.comparisons ?? []).some(
    ({ against, verdict }) => against === 'baseline' && verdict === 'behind',
  )
}

/** Plain sentences: what the selection cases cannot settle, and how many of them were left out. */
export function gepaSelectionWarnings(evidence: GepaSelectionEvidence | undefined): string[] {
  return (evidence?.comparisons ?? []).flatMap((comparison) => {
    const { against, cases, excluded } = comparison
    const left = `${excluded} of ${cases + excluded} selection cases`
    const why = 'a run failed there'
    if (comparison.delta === null) {
      return [
        `the selected candidate's lead over the ${against} is untested: ${left} have no score for both (${why})`,
      ]
    }
    return [
      ...unsettledLead(comparison, comparison.delta),
      ...(excluded > 0
        ? [`${left} are left out of the comparison with the ${against}: ${why}`]
        : []),
    ]
  })
}

function unsettledLead(comparison: GepaSelectionComparison, delta: number): string[] {
  const { against, cases, minimumCases, verdict } = comparison
  if (verdict === 'separated') return []
  const on = `the ${against} on ${cases} selection case${cases === 1 ? '' : 's'}`
  if (verdict === 'behind') {
    const then =
      against === 'baseline'
        ? 'the baseline is returned instead'
        : 'it was chosen for cases the runner-up has no score for'
    return [
      `GEPA's choice scored ${(-delta).toFixed(4)} below ${on}, more than chance explains; ${then}`,
    ]
  }
  const difference =
    delta < 0
      ? `the selected candidate's score of ${(-delta).toFixed(4)} below ${on}`
      : `the selected candidate's lead of ${delta.toFixed(4)} over ${on}`
  if (verdict === 'too-few-cases') {
    return [`${difference} is untested: telling it from luck needs ${minimumCases} cases`]
  }
  if (verdict === 'no-spread') {
    return [`${difference} is the same on every case, so a paired test cannot judge it`]
  }
  return [`${difference} is within noise; add cases or repetitions before calling it better`]
}
