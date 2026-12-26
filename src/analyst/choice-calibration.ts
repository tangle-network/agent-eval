import { DECISION_POINT_AUC_BAR } from '../decision-point'
import { type NominalAgreementOptions, nominalAgreement } from '../statistics/agreement-irr'
import { rocAuc } from '../statistics/comparison-effects'
import { type BootstrapInterval, clusterBootstrap } from '../statistics/internal'
import type { CalibrationInterval } from './finding-scope'

/** One-vs-rest reading of a class: precision and recall from hard answers; the AUC of its probability
 * (null without a scored member of each class) with a seeded cluster bootstrap; the AUC bar line. */
export interface ClassCalibration {
  precision: number | null
  recall: number | null
  auc: number | null
  ci: CalibrationInterval | null
  eligibleAuc: boolean
}
export interface ChoiceGold {
  id: string
  label: string | null
}
export interface ChoicePrediction {
  id: string
  cluster?: string
  choice: string | null
  probabilities: Record<string, number> | null
}
/** `gold_n` is the gold items labeled with this option, `predicted` the labeled items that chose it. */
export interface ChoiceOptionCalibration extends ClassCalibration {
  option: string
  gold_n: number
  predicted: number
}
export interface ChoiceCalibration {
  options: string[]
  gold_n: number
  missingLabels: number
  missingPredictions: number
  abstentions: number
  agreement: number | null
  /** Multi-class Cohen's κ over the hard choices, with its cluster bootstrap. */
  kappa: number | null
  kappaCi: BootstrapInterval | null
  rows: ChoiceOptionCalibration[]
}
const finite = (value: number) => (Number.isFinite(value) ? value : null)
const { auc: minAuc, ciLow, gold_n: minGold } = DECISION_POINT_AUC_BAR

/** A Choice question over any option set: a one-vs-rest row per option plus the multi-class κ. A null
 * or out-of-set gold label is an exclusion; an out-of-set choice an abstention, a null choice missing. */
export function calibrateChoiceQuestion(
  gold: readonly ChoiceGold[],
  findings: readonly ChoicePrediction[],
  options: NominalAgreementOptions & { options?: readonly string[] } = {},
): ChoiceCalibration {
  const predictions = new Map(findings.map((finding) => [finding.id, finding]))
  if (predictions.size !== findings.length) throw new TypeError('Duplicate choice prediction')
  const names = [
    ...(options.options ?? new Set(findings.flatMap((f) => Object.keys(f.probabilities ?? {})))),
  ]
  const labeled = gold.filter((item) => item.label !== null && names.includes(item.label))
  if (new Set(labeled.map((item) => item.id)).size !== labeled.length)
    throw new TypeError('Duplicate choice gold label')
  const joined = labeled.map((item) => ({ ...item, prediction: predictions.get(item.id) }))
  const cluster = (item: (typeof joined)[number]) => item.prediction?.cluster ?? item.id
  const agreement = nominalAgreement(
    joined.map((item) => [item.label!, item.prediction?.choice ?? '(missing prediction)'] as const),
    { ...options, clusters: joined.map(cluster) },
  )
  return {
    options: names,
    gold_n: agreement.n,
    missingLabels: gold.length - labeled.length,
    missingPredictions: joined.filter((item) => item.prediction?.choice == null).length,
    abstentions: joined.filter(
      (item) => item.prediction?.choice != null && !names.includes(item.prediction.choice),
    ).length,
    agreement: finite(agreement.agreement),
    kappa: finite(agreement.kappa),
    kappaCi: Number.isFinite(agreement.kappaCi.low) ? agreement.kappaCi : null,
    rows: names.map((option) => {
      const items = joined.map((item) => ({
        cluster: cluster(item),
        gold: item.label === option,
        chosen: item.prediction?.choice === option,
        score: item.prediction?.probabilities?.[option] ?? null,
      }))
      const chosen = items.filter((item) => item.chosen)
      const hits = chosen.filter((item) => item.gold).length
      const gold_n = items.filter((item) => item.gold).length
      // Precision and recall read every labeled item; the AUC and its interval read scored items only.
      const scored = items.filter((item) => item.score !== null)
      const area = (sample: typeof items) =>
        rocAuc(
          sample.map((i) => i.score!),
          sample.map((i) => Number(i.gold)),
        ) ?? Number.NaN
      const auc = finite(scored.length ? area(scored) : Number.NaN)
      const boot = auc !== null && clusterBootstrap(scored, (i) => i.cluster, area, options)
      const ci = boot && Number.isFinite(boot.low) ? { ...boot, cluster: 'cluster' } : null
      return {
        option,
        gold_n,
        predicted: chosen.length,
        precision: chosen.length ? hits / chosen.length : null,
        recall: gold_n ? hits / gold_n : null,
        auc,
        ci,
        eligibleAuc: ci !== null && auc! >= minAuc && ci.low >= ciLow && gold_n >= minGold,
      }
    }),
  }
}
