import { decidePairedPromotion } from '../paired-promotion-decision'
import { bonferroniConfidence } from '../statistics/multiplicity'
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
  /** Selection cases both candidates were scored on. */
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
 */
export function gepaSelectionEvidence(
  population: Pick<GepaCandidatePopulationArtifact, 'bestIndex' | 'candidates'>,
): GepaSelectionEvidence | undefined {
  const [baseline] = population.candidates
  const best = population.candidates.find(({ index }) => index === population.bestIndex)
  if (!baseline || !best || best.index === baseline.index) return undefined
  const runnerUp = population.candidates
    .filter(({ index, aggregateScore }) => index !== best.index && aggregateScore !== null)
    .reduce<GepaCandidatePopulationCandidate | undefined>(
      (top, entry) =>
        top === undefined || entry.aggregateScore! > top.aggregateScore! ? entry : top,
      undefined,
    )
  const comparisons: GepaSelectionComparison[] = []
  const compare = (against: GepaSelectionComparison['against'], other: typeof baseline): void => {
    const otherScores = new Map(other.selectionScores.map((row) => [row.scenarioId, row.score]))
    const paired = best.selectionScores.filter(({ scenarioId }) => otherScores.has(scenarioId))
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
  compare('baseline', baseline)
  if (runnerUp && runnerUp.index !== baseline.index) compare('runner-up', runnerUp)
  return comparisons.length === 0 ? undefined : { confidence: CONFIDENCE, comparisons }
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
