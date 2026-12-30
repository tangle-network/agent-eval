import { isRecord } from '../llm-client/json'
import { decidePairedPromotion } from '../paired-promotion-decision'
import { bonferroniConfidence } from '../statistics/multiplicity'
import type { ExternalOptimizerEvaluationObservation } from './external-optimizer-contracts'
import type {
  GepaCandidatePopulationArtifact,
  GepaCandidatePopulationCandidate,
} from './gepa-candidate-population'

/**
 * What the paired test says about a lead. `separated`: more than chance.
 * `within-noise`: chance explains it. `too-few-cases` and `no-spread` (every
 * case moved by the same amount): the test cannot tell, whatever the lead.
 */
export type GepaSelectionVerdict = 'separated' | 'within-noise' | 'too-few-cases' | 'no-spread'

/** The selected candidate against one other candidate, case by case. */
export interface GepaSelectionComparison {
  against: 'baseline' | 'runner-up'
  /** Population index of the other candidate. */
  candidateIndex: number
  /** Selection cases on which this attempt measured both candidates. */
  cases: number
  /** Mean selected-minus-other score over those cases. */
  delta: number
  /** Interval on `delta`, at the confidence corrected for every candidate compared. */
  low: number
  high: number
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
 * winner was chosen from. The selection itself is unchanged: the caller's
 * final comparison on unseen cases decides promotion.
 *
 * GEPA keeps a zero for a case that failed to run. Only cases the observations
 * show as scored are compared, so a resumed run counts none from before it
 * resumed. A recipe whose first engine keeps no pool has no baseline scores,
 * and then only the runner-up is compared.
 */
export function gepaSelectionEvidence(
  population: Pick<GepaCandidatePopulationArtifact, 'bestIndex' | 'candidates'>,
  baselineHash: string,
  observations: readonly ExternalOptimizerEvaluationObservation[],
): GepaSelectionEvidence | undefined {
  const best = population.candidates.find(({ index }) => index === population.bestIndex)
  if (!best || best.candidateHash === baselineHash) return undefined
  const baseline = population.candidates.find((entry) => entry.candidateHash === baselineHash)
  const measured = measuredCases(observations)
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
    const otherScores = new Map(other.selectionScores.map((row) => [row.scenarioId, row.score]))
    const paired = best.selectionScores.filter(
      ({ scenarioId }) =>
        otherScores.has(scenarioId) &&
        measured.has(caseKey(best.candidateHash, scenarioId)) &&
        measured.has(caseKey(other.candidateHash, scenarioId)),
    )
    if (paired.length === 0) return
    const decision = decidePairedPromotion(
      paired.map(({ scenarioId }) => otherScores.get(scenarioId)!),
      paired.map(({ score }) => score),
      { confidence: bonferroniConfidence(CONFIDENCE, population.candidates.length - 1) },
    )
    comparisons.push({
      against,
      candidateIndex: other.index,
      cases: decision.n,
      delta: decision.delta,
      low: decision.low,
      high: decision.high,
      minimumCases: decision.minimumPairs,
      verdict: !decision.sufficient
        ? 'too-few-cases'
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

/** Every candidate and case with a score and no failed run, so no penalty is read as quality. */
function measuredCases(
  observations: readonly ExternalOptimizerEvaluationObservation[],
): ReadonlySet<string> {
  const scored = new Set<string>()
  const failed = new Set<string>()
  for (const observation of observations) {
    if (observation.kind !== 'evaluation') continue
    const { response, candidateHash, exampleId } = observation
    const info = isRecord(response) ? response.info : undefined
    const status = isRecord(info) ? info.status : undefined
    if (status === 'scored') scored.add(caseKey(candidateHash, exampleId))
    if (status === 'failed') failed.add(caseKey(candidateHash, exampleId))
  }
  return new Set([...scored].filter((key) => !failed.has(key)))
}

/** One plain sentence per comparison the selection cases cannot settle. */
export function gepaSelectionWarnings(evidence: GepaSelectionEvidence | undefined): string[] {
  return (evidence?.comparisons ?? []).flatMap((comparison) => {
    const { against, cases, delta, minimumCases, verdict } = comparison
    if (verdict === 'separated') return []
    const lead = `the selected candidate's lead of ${delta.toFixed(4)} over the ${against} on ${cases} selection case${cases === 1 ? '' : 's'}`
    if (verdict === 'too-few-cases') {
      return [`${lead} is untested: telling it from luck needs ${minimumCases} cases`]
    }
    if (verdict === 'no-spread') {
      return [`${lead} is the same on every case, so a paired test cannot judge it`]
    }
    return [`${lead} is within noise; add cases or repetitions before calling it better`]
  })
}
