import type { DecisionRecord } from '../decision-point-records'
import type { MeasuredChange } from './measure-records'

/** Project named option probabilities onto the change joined to this invocation's outcome. */
export function decisionMeasuredChange({
  record,
  at,
  unit,
  questions,
  measures = {},
}: {
  record: DecisionRecord
  at: number
  unit: string
  /** Question name (also the measure id) to the option predicting the outcome. */
  questions: Readonly<Record<string, string>>
  /** Additional pre-decision measurements, such as exposure. */
  measures?: Readonly<MeasuredChange['measures']>
}): MeasuredChange {
  const values: MeasuredChange['measures'] = Object.create(null)
  for (const [name, value] of Object.entries(measures)) {
    if (Number.isFinite(value)) values[name] = value
  }
  for (const [name, option] of Object.entries(questions)) {
    if (Object.hasOwn(measures, name)) {
      throw new TypeError(`Decision question and supplied measure share the name "${name}"`)
    }
    if (record.error !== null || !Object.hasOwn(record.answers, name)) continue
    const { probabilities } = record.answers[name]!
    if (Object.hasOwn(probabilities, option)) values[name] = probabilities[option]!
  }
  return { id: record.invocationId, at, unit, measures: values }
}
