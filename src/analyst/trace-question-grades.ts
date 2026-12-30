/** How often answers to each question are right, against answers people gave. */

import { type ProportionInterval, wilson } from '../statistics'
import { type ChoiceCalibration, calibrateChoiceQuestion } from './choice-calibration'
import type { RunFact } from './trace-question-facts'
import type { TraceQuestionOutcome } from './trace-questions'

/** A person's answer to one question about one run. */
export interface TraceAnswerMark {
  readonly runId: string
  /** The question's id. */
  readonly id: string
  readonly member?: string | null
  /**
   * The right value: one of the question's answers, a count, minutes or a fact;
   * null for something that never happened. `'unknown'`: the record does not
   * settle it, so a row that says so is right.
   */
  readonly value?: RunFact
  /** For prose: whether this answer is right. */
  readonly right?: boolean
}

export interface TraceQuestionGrade {
  readonly id: string
  /** Marks for this question, those whose row is missing or failed included. */
  readonly marks: number
  /** Marked rows that are neither missing nor failed. */
  readonly judged: number
  readonly right: number
  /** `right` of `judged`, with a 95 % Wilson interval; null when nothing was judged. */
  readonly accuracy: ProportionInterval | null
  /** Answers that passed the check and are wrong. */
  readonly passedWrong: number
  /** Right answers that did not pass the check. Prose has no value to compare, so none are counted. */
  readonly refusedRight: number
  /** For a question with fixed answers: agreement by answer, and Cohen's kappa. */
  readonly choices: ChoiceCalibration | null
}

const UNKNOWN = 'unknown'

const key = (row: { runId: string; id: string; member?: string | null }): string =>
  JSON.stringify([row.runId, row.id, row.member ?? null])

/**
 * Grade rows by hand marks, one grade for each marked question. A grade belongs
 * to one wording, one answer form and one pair of readers, so rows of a question
 * that differ in those are refused: grade each kind alone. A row does not hold
 * the question's `instructions`, so keep rows from before a change of those apart.
 */
export function gradeTraceAnswers(
  outcomes: readonly TraceQuestionOutcome[],
  marks: readonly TraceAnswerMark[],
): TraceQuestionGrade[] {
  const rows = new Map(outcomes.map((row) => [key(row), row]))
  if (rows.size !== outcomes.length) throw new TypeError('gradeTraceAnswers: a row is there twice')
  if (new Set(marks.map(key)).size !== marks.length) {
    throw new TypeError('gradeTraceAnswers: an answer is marked twice')
  }
  for (const mark of marks) {
    if ((mark.value === undefined) === (mark.right === undefined)) {
      throw new TypeError(`gradeTraceAnswers: a mark of ${mark.id} needs either value or right`)
    }
    const form = rows.get(key(mark))?.form
    if (
      typeof form === 'object' &&
      mark.value !== undefined &&
      mark.value !== UNKNOWN &&
      !form.includes(mark.value as string)
    ) {
      throw new TypeError(
        `gradeTraceAnswers: ${mark.id} has no answer ${JSON.stringify(mark.value)}, only ${form.join(', ')}`,
      )
    }
  }
  return [...new Set(marks.map((mark) => mark.id))].map((id) => {
    const joined = marks
      .filter((mark) => mark.id === id)
      .map((mark) => ({ mark, row: rows.get(key(mark)) }))
    const kinds = new Set(
      joined.flatMap(({ row }) =>
        row === undefined
          ? []
          : [JSON.stringify([row.question, row.form, row.reader, row.verifier])],
      ),
    )
    if (kinds.size > 1) {
      throw new TypeError(
        `gradeTraceAnswers: the rows of ${id} differ in wording, answer form, reader or verifier, and one grade cannot stand for all of them`,
      )
    }
    const judged = joined.flatMap(({ mark, row }) =>
      row === undefined || row.status === 'failed' ? [] : [{ mark, row }],
    )
    const isRight = ({ mark, row }: (typeof judged)[number]): boolean => {
      if (mark.right !== undefined) return mark.right
      return row.status === 'unknown' ? mark.value === UNKNOWN : row.value === mark.value
    }
    const right = judged.filter(isRight).length
    const listed = joined.flatMap(({ row }) => (typeof row?.form === 'object' ? row.form : []))
    const texts = joined.filter(
      ({ mark }) => typeof mark.value === 'string' && mark.value !== UNKNOWN,
    )
    return {
      id,
      marks: joined.length,
      judged: judged.length,
      right,
      accuracy: judged.length === 0 ? null : wilson(right, judged.length),
      passedWrong: judged.filter((pair) => pair.row.status === 'answered' && !isRight(pair)).length,
      refusedRight: judged.filter(
        ({ mark, row }) =>
          row.status === 'unknown' && mark.value != null && row.proposed?.value === mark.value,
      ).length,
      choices:
        texts.length === 0
          ? null
          : calibrateChoiceQuestion(
              texts.map(({ mark }) => ({ id: key(mark), label: mark.value as string })),
              texts.flatMap(({ mark, row }) =>
                row === undefined || row.status === 'failed'
                  ? []
                  : [
                      {
                        id: key(mark),
                        cluster: mark.runId,
                        choice: row.status === 'answered' ? String(row.value) : null,
                        probabilities: null,
                      },
                    ],
              ),
              {
                options: [
                  ...new Set([...listed, ...texts.map(({ mark }) => mark.value as string)]),
                ].sort(),
              },
            ),
    }
  })
}
