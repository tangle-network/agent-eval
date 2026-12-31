import { z } from 'zod'
import { findingCalibrationSchema, findingEvidenceRefSchema } from './analyst/finding-primitives'
import type { FindingsLedger, FindingsLedgerOutcome } from './analyst/findings-ledger'
import type { AnalystFinding } from './analyst/types'
import {
  brierScore,
  type CalibrationPair,
  type CategoricalForecast,
  calibrationFromPairs,
  multiclassBrierScore,
  rankedProbabilityScore,
} from './meta-eval/calibration'
import {
  SYSTEM_ONE_PROBABILITY_TOLERANCE,
  type SystemOneQuestion,
  type SystemOneQuestions,
  systemOneLabels,
} from './systemone-protocol'

const identity = z
  .string()
  .min(1)
  .refine((value) => value.trim() === value)
export function validDecisionIdentity(value: unknown): value is string {
  return identity.safeParse(value).success
}

export const decisionCalibrationSchema = findingCalibrationSchema
  .extend({
    questionDigest: identity,
    servedModel: identity,
    evidenceRefs: z.array(findingEvidenceRefSchema).min(1),
  })
  .strict()

export const decisionObservationSchema = z
  .object({
    runId: identity,
    invocationId: identity,
    labels: z.record(identity, identity).refine((labels) => Object.keys(labels).length > 0),
    at: z.string().refine((value) => Number.isFinite(Date.parse(value))),
    evidenceRefs: z.array(findingEvidenceRefSchema).min(1),
  })
  .strict()

const probability = z.number().finite().min(0).max(1)
export const decisionRouteSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('act'), route: identity }).strict(),
  z.object({ action: z.literal('escalate') }).strict(),
  z.object({ action: z.literal('record') }).strict(),
])

/** A routing recommendation; the consumer retains execution authority. */
export type DecisionRoute = z.infer<typeof decisionRouteSchema>

export const decisionAnswerSchema = z
  .object({
    /** Every allowed answer. A noul question's are `true` and `false`, a score's are its levels. */
    probabilities: z.record(identity, probability),
    /** The most likely answer. */
    choice: identity,
    /** A noul's probability of yes, or a score's expected level. A choice has no number. */
    value: z.number().finite().optional(),
    recommendation: decisionRouteSchema,
    reason: z.enum(['threshold', 'uncalibrated', 'uncertain', 'model-mismatch', 'record-only']),
  })
  .strict()
  .refine(
    (answer) => {
      const entries = Object.entries(answer.probabilities)
      return (
        (answer.reason !== 'record-only' || answer.recommendation.action === 'record') &&
        entries.length >= 2 &&
        Object.hasOwn(answer.probabilities, answer.choice) &&
        Math.abs(entries.reduce((sum, [, value]) => sum + value, 0) - 1) <=
          SYSTEM_ONE_PROBABILITY_TOLERANCE &&
        entries.every(
          ([, value]) =>
            value - answer.probabilities[answer.choice]! <= SYSTEM_ONE_PROBABILITY_TOLERANCE,
        )
      )
    },
    { message: 'Invalid answer distribution or selected option' },
  )

const decisionRecordSchema = z
  .object({
    kind: z.literal('decision'),
    pointId: identity,
    definition: z.unknown(),
    consumer: identity,
    definitionDigest: identity,
    invocationId: identity,
    inputDigest: identity,
    stateDigest: identity,
    requestedModel: identity,
    servedModel: identity.nullable(),
    action: z.enum(['act', 'escalate', 'record']),
    answers: z.record(identity, decisionAnswerSchema),
    error: z
      .enum(['evaluation-failed', 'rate-limited', 'timeout', 'unparseable', 'cancelled'])
      .nullable(),
    receipt: z.unknown().optional(),
  })
  .strict()

export type DecisionRecord = z.infer<typeof decisionRecordSchema>

const outcomeSchema = z
  .object({
    kind: z.literal('decision-outcome'),
    definitionDigest: identity,
    decisionFindingId: identity,
    labels: z.record(identity, identity),
  })
  .strict()

// Key by the journal's deeply frozen payload, never by an id or a caller-owned row.
// Dropping a journal view releases its decoded records as well.
const projected = new WeakMap<object, DecisionRecord>()

/** Internal to the verified findings projector. A decision-shaped finding can still
 * have foreign or malformed metadata; it must remain readable as a finding. */
export function projectDecisionRecord(finding: AnalystFinding) {
  if (finding.analyst_id !== 'decision-point' || finding.area !== 'decision-point') return
  const value = finding.metadata?.decision_point
  if (!value || typeof value !== 'object') return
  const parsed = decisionRecordSchema.safeParse(value)
  if (parsed.success) projected.set(value, parsed.data)
}

/** Decode only records this owner wrote; foreign metadata never counts as a label. */
export function readDecisionRecord(finding: AnalystFinding): DecisionRecord | null {
  if (finding.analyst_id !== 'decision-point' || finding.area !== 'decision-point') return null
  const value = finding.metadata?.decision_point
  if (value && typeof value === 'object') {
    const record = projected.get(value)
    // Match the schema's fresh public answer objects. Definition and receipt are
    // opaque and already immutable in the journal.
    if (record) return { ...record, answers: structuredClone(record.answers) }
  }
  const parsed = decisionRecordSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

/**
 * How far off the stated probabilities were, by the proper scoring rule for the question's type.
 * Lower is better, and 0 is a certain forecast that was right every time.
 */
export interface DecisionForecastError {
  /** `brier` for noul, `multiclass-brier` for choice, `ranked-probability` for score. */
  rule: 'brier' | 'multiclass-brier' | 'ranked-probability'
  value: number
}

type LabeledAnswer = { answer: DecisionRecord['answers'][string]; label: string }

const CURVE_OUTCOME = {
  noul: 'observed-yes',
  score: 'observed-level',
  choice: 'observed-answer-correct',
} as const

/** What a question's own number is compared with: 1 for yes, the level that occurred, or a hit. */
function calibrationPair(type: SystemOneQuestion['type'], labeled: LabeledAnswer): CalibrationPair {
  const { answer, label } = labeled
  if (type === 'noul') return { evalScore: answer.value!, outcome: Number(label === 'true') }
  if (type === 'score') return { evalScore: answer.value!, outcome: Number(label) }
  return {
    evalScore: answer.probabilities[answer.choice]!,
    outcome: Number(answer.choice === label),
  }
}

function forecastError(
  question: SystemOneQuestion,
  labeled: readonly LabeledAnswer[],
): DecisionForecastError | null {
  if (!labeled.length) return null
  if (question.type === 'noul') {
    const pairs = labeled.map((item) => calibrationPair('noul', item))
    return { rule: 'brier', value: brierScore(pairs) }
  }
  // A stored distribution may miss 1 by the protocol's rounding tolerance; the scoring rules
  // allow only floating-point error.
  const labels = systemOneLabels(question)
  const forecasts = labeled.map(({ answer, label }): CategoricalForecast => {
    const sum = labels.reduce((total, name) => total + answer.probabilities[name]!, 0)
    return {
      probabilities: Object.fromEntries(
        labels.map((name) => [name, answer.probabilities[name]! / sum]),
      ),
      outcome: label,
    }
  })
  return question.type === 'choice'
    ? { rule: 'multiclass-brier', value: multiclassBrierScore(forecasts) }
    : {
        rule: 'ranked-probability',
        value: rankedProbabilityScore(
          forecasts.map(({ probabilities, outcome }) => ({
            probabilities: labels.map((name) => probabilities[name]!),
            outcome: Number(outcome),
          })),
        ),
      }
}

/** Exact-definition reliability, never workflow success. Record-only questions have no label duty:
 * one is measured once it has a label, and never makes a decision incomplete.
 * Capture-specific definitions do not form a cross-map probability calibration curve. */
export async function decisionPointReliability(
  ledger: FindingsLedger,
  definitionDigest: string,
  definition: SystemOneQuestions,
  recordOnlyQuestionNames: readonly string[] = [],
): Promise<
  FindingsLedgerOutcome<{
    ledgerRoot: string
    recordOnlyQuestions: string[]
    /** Evaluations reserved, resumes included. Each may have been paid for. */
    attempts: number
    /** Decisions without a result. */
    unresolved: number
    decisions: number
    failed: number
    labeled: number
    missingOutcomes: number
    questions: Record<
      string,
      {
        n: number
        predictions: number
        missingLabels: number
        /** Null until the question has a label. */
        forecastError: DecisionForecastError | null
        /** The answer's number against what was observed; a choice's is P(chosen) against a hit. */
        curve: ReturnType<typeof calibrationFromPairs>
        /** Whether the most likely answer was right, at each probability a policy could require. */
        thresholds: Array<{ threshold: number; n: number; accuracy: number }>
      }
    >
  }>
> {
  const read = await ledger.read()
  if (!read.succeeded) return read
  const decisions: Array<{
    finding: (typeof read.value.findings)[number]
    record: DecisionRecord
  }> = []
  for (const finding of read.value.findings) {
    if (
      finding.analyst_id !== 'decision-point' ||
      finding.area !== 'decision-point' ||
      (finding.metadata?.decision_point as Record<string, unknown> | undefined)
        ?.definitionDigest !== definitionDigest
    )
      continue
    const record = readDecisionRecord(finding)
    if (!record)
      return {
        succeeded: false,
        error: {
          kind: 'invalid',
          message: 'Malformed decision record cannot enter reliability measurements',
        },
      }
    decisions.push({ finding, record })
  }
  const outcomes = new Map<string, string>()
  for (const finding of read.value.findings) {
    if (finding.analyst_id !== 'decision-point' || finding.area !== 'decision-outcome') continue
    const parsed = outcomeSchema.safeParse(finding.metadata?.decision_point)
    if (parsed.success && parsed.data.definitionDigest === definitionDigest) {
      for (const [question, label] of Object.entries(parsed.data.labels)) {
        const key = JSON.stringify([finding.run_id, parsed.data.decisionFindingId, question])
        if (outcomes.has(key))
          return {
            succeeded: false,
            error: { kind: 'conflict', message: 'Duplicate decision outcome' },
          }
        outcomes.set(key, label)
      }
    }
  }
  const questionNames = Object.keys(definition)
  const answered = new Map(questionNames.map((name) => [name, [] as LabeledAnswer[]]))
  const predictions = new Map(questionNames.map((name) => [name, 0]))
  const recordOnly = new Set(recordOnlyQuestionNames)
  let labeled = 0
  for (const { finding, record } of decisions) {
    let complete = Object.keys(record.answers).some((name) => !recordOnly.has(name))
    for (const [question, answer] of Object.entries(record.answers)) {
      predictions.set(question, (predictions.get(question) ?? 0) + 1)
      const label = outcomes.get(JSON.stringify([finding.run_id, finding.finding_id, question]))
      if (label === undefined) {
        complete &&= recordOnly.has(question)
        continue
      }
      if (
        !Object.hasOwn(answer.probabilities, label) ||
        (answer.value === undefined && definition[question]?.type !== 'choice')
      )
        return {
          succeeded: false,
          error: { kind: 'invalid', message: 'Outcome does not label a stored answer' },
        }
      answered.get(question)?.push({ answer, label })
    }
    if (complete) labeled++
  }
  const reserved = (area: string) =>
    read.value.findings.filter(
      (finding) =>
        finding.analyst_id === 'decision-point' &&
        finding.area === area &&
        (finding.metadata?.decision_point as Record<string, unknown> | undefined)
          ?.definitionDigest === definitionDigest,
    ).length
  const invocations = reserved('decision-intent')
  return {
    succeeded: true,
    value: {
      ledgerRoot: read.value.merkleRoot,
      recordOnlyQuestions: [...recordOnly],
      attempts: invocations + reserved('decision-resume'),
      unresolved: invocations - decisions.length,
      failed: decisions.filter(({ record }) => record.error !== null).length,
      decisions: decisions.length,
      labeled,
      missingOutcomes: decisions.length - labeled,
      questions: Object.fromEntries(
        [...answered]
          .filter(([name, values]) => values.length > 0 || !recordOnly.has(name))
          .map(([name, values]) => {
            const question = definition[name]!
            const highest = question.type === 'score' ? question.criteria.length - 1 : 1
            const count = predictions.get(name)!
            const chosen = values.map((item) => calibrationPair('choice', item))
            return [
              name,
              {
                n: values.length,
                predictions: count,
                missingLabels: count - values.length,
                forecastError: forecastError(question, values),
                curve: calibrationFromPairs(
                  values.map((item) => calibrationPair(question.type, item)),
                  name,
                  CURVE_OUTCOME[question.type],
                  { range: { lo: 0, hi: highest } },
                ),
                // Development evidence for an explicit policy revision, never an automatic activation.
                thresholds: [...new Set(chosen.map((pair) => pair.evalScore))]
                  .sort((a, b) => a - b)
                  .map((threshold) => {
                    const selected = chosen.filter((pair) => pair.evalScore >= threshold)
                    return {
                      threshold,
                      n: selected.length,
                      accuracy:
                        selected.reduce((sum, pair) => sum + pair.outcome, 0) / selected.length,
                    }
                  }),
              },
            ]
          }),
      ),
    },
  }
}
