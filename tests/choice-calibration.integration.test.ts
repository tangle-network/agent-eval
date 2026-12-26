import { describe, expect, it } from 'vitest'
import type { ChoiceGold, ChoicePrediction } from '../src/analyst/index'
import * as api from '../src/analyst/index'

// Fixture labels and probabilities test the arithmetic and wiring only; they are never calibration evidence.
describe('choice calibration', () => {
  it('calibrates an eight-label choice question with a row per option and a multi-class κ', () => {
    const labels = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']
    // 64 items, 8 per label over 8 clusters; 5 of each label are answered right, 3 slip to the next label.
    const items = labels.flatMap((label, l) =>
      Array.from({ length: 8 }, (_, i) => ({
        id: `${label}-${i}`,
        label,
        choice: i < 5 ? label : labels[(l + 1) % 8]!,
        cluster: `agent-${i}`,
      })),
    )
    const choiceGold: ChoiceGold[] = [
      ...items,
      { id: 'blank', label: null },
      { id: 'outside', label: 'insufficient_evidence' },
    ]
    const predictions: ChoicePrediction[] = items.map((item) => ({
      id: item.id,
      cluster: item.cluster,
      choice: item.choice,
      probabilities: Object.fromEntries(
        labels.map((label) => [label, label === item.choice ? 0.6 : 0.4 / 7]),
      ),
    }))
    const report = api.calibrateChoiceQuestion(choiceGold, predictions)
    expect(report).toMatchObject({
      options: labels,
      gold_n: 64,
      missingLabels: 2,
      missingPredictions: 0,
      abstentions: 0,
      agreement: 0.625,
    })
    expect(report.kappa!).toBeCloseTo(0.5714, 3)
    expect(report.kappaCi!.clusters).toBe(8)
    expect(report.rows).toHaveLength(8)
    for (const row of report.rows) {
      expect(row).toMatchObject({ gold_n: 8, predicted: 8, precision: 0.625, recall: 0.625 })
      expect(row.auc!).toBeCloseTo(0.7857, 3)
      expect(row.ci).toMatchObject({ clusters: 8, cluster: 'cluster', resamples: 2000 })
      expect(row.eligibleAuc).toBe(false)
    }
    const thin = api.calibrateChoiceQuestion(
      [
        { id: 'x1', label: 'x' },
        { id: 'y1', label: 'y' },
      ],
      [{ id: 'x1', choice: 'insufficient_evidence', probabilities: { x: 0.5, y: 0.5 } }],
    )
    expect(thin).toMatchObject({ gold_n: 2, missingPredictions: 1, abstentions: 1 })
    expect(thin.rows.map((row) => row.auc)).toEqual([null, null])
  })
})
