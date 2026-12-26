import type { TraceQuestionOutcome } from '../analyst/trace-questions'
import type { DecisionRecord } from '../decision-point-records'
import type { MeasuredChange } from './measure-records'

/** The caller's own measures. A question may not take the name of one. */
function suppliedMeasures(
  measures: Readonly<MeasuredChange['measures']>,
  questions: Readonly<Record<string, unknown>>,
): MeasuredChange['measures'] {
  const values: MeasuredChange['measures'] = Object.create(null)
  for (const [name, value] of Object.entries(measures)) {
    if (Object.hasOwn(questions, name)) {
      throw new TypeError(`A question and a supplied measure share the name "${name}"`)
    }
    if (Number.isFinite(value)) values[name] = value
  }
  return values
}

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
  const values = suppliedMeasures(measures, questions)
  for (const [name, option] of Object.entries(questions)) {
    if (record.error !== null || !Object.hasOwn(record.answers, name)) continue
    const { probabilities } = record.answers[name]!
    if (Object.hasOwn(probabilities, option)) values[name] = probabilities[option]!
  }
  return { id: record.invocationId, at, unit, measures: values }
}

/**
 * The answers about one run as measures of it, to join with how the run turned
 * out. A question without an answer has no measure: it is never read as zero.
 */
export function traceAnswersMeasuredChange({
  outcomes,
  at,
  unit,
  questions,
  measures = {},
}: {
  /** Rows of `askTraceQuestions` about one run. */
  outcomes: readonly TraceQuestionOutcome[]
  at: number
  unit: string
  /**
   * Question id (also the measure id) to the answer that counts as 1, or null
   * for a question whose value is a number. For a question asked of each
   * member the measure is the mean over the members that have an answer, and
   * `<id>.answered` is the share that have one.
   */
  questions: Readonly<Record<string, string | null>>
  /** Additional measurements, such as size or cost. */
  measures?: Readonly<MeasuredChange['measures']>
}): MeasuredChange {
  const runs = new Set(outcomes.map((row) => row.runId))
  if (runs.size !== 1) {
    throw new TypeError(`traceAnswersMeasuredChange takes the rows of one run, not of ${runs.size}`)
  }
  const values = suppliedMeasures(measures, questions)
  for (const [name, option] of Object.entries(questions)) {
    const rows = outcomes.filter((row) => row.id === name)
    const numbers = rows.flatMap(({ status, value }) => {
      if (status !== 'answered') return []
      if (option !== null) return [Number(value === option)]
      return typeof value === 'number' || typeof value === 'boolean' ? [Number(value)] : []
    })
    if (numbers.length > 0) {
      values[name] = numbers.reduce((sum, value) => sum + value, 0) / numbers.length
    }
    if (rows.some((row) => row.member !== null)) {
      values[`${name}.answered`] = numbers.length / rows.length
    }
  }
  return { id: [...runs][0]!, at, unit, measures: values }
}
