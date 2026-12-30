import { openFindingsLedger } from '../../src/analyst/index'
import {
  type DecisionQuestionPolicy,
  decisionPoint,
  decisionQuestionDigest,
  type SystemOneEvaluatorOptions,
} from '../../src/systemone'

const identity = { id: 'forecast', version: '1', model: 'forecaster' }

/** One question of each type. `state` gives the noul's probability and the score's distribution. */
const questions = {
  finishes: { type: 'noul', instructions: 'Will the run finish the task?' },
  effort: {
    type: 'score',
    instructions: 'How much rework will it need?',
    criteria: ['None', 'Some', 'Most of it'],
  },
  risk: {
    type: 'choice',
    instructions: 'What is most likely to go wrong?',
    criteria: { tests: 'A test fails', scope: 'It does too much' },
  },
} as const

const record = { action: 'record' } as const
/** Acts on a confident yes from the model the certificate names. */
export const finishes = (servedModel: string): DecisionQuestionPolicy => ({
  minimumProbability: 0.7,
  minimumMargin: 0.2,
  options: { true: { action: 'act', route: 'continue' }, false: record },
  calibration: {
    servedModel,
    gold_n: 20,
    agreement: 0.95,
    kappa: 0.9,
    questionDigest: decisionQuestionDigest({
      ...identity,
      servedModel,
      name: 'finishes',
      question: questions.finishes,
    }),
    evidenceRefs: [{ kind: 'artifact', uri: 'artifact://labels/finishes' }],
  },
})
const measured = { recordOnly: true, minimumProbability: 0, minimumMargin: 0 }

export function forecast(
  path: string,
  evaluate: SystemOneEvaluatorOptions['evaluate'],
  policy: Partial<Record<keyof typeof questions, DecisionQuestionPolicy>> = {},
) {
  return decisionPoint({
    ...identity,
    layers: ['turn'],
    questions,
    policy: {
      finishes: finishes(identity.model),
      effort: { ...measured, options: { 0: record, 1: record, 2: record } },
      risk: { ...measured, options: { tests: record, scope: record } },
      ...policy,
    },
    ledger: openFindingsLedger({ path }),
    evaluator: { evaluate, pricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
  })
}

export function answers(finishesP: number, effort: readonly [number, number, number]) {
  return {
    model: identity.model,
    answers: {
      finishes: { type: 'noul', noul: finishesP },
      effort: {
        type: 'score',
        score: effort[1] + 2 * effort[2],
        confidence: 0.5,
        legend: { 0: 'None', 1: 'Some', 2: 'Most of it' },
        probabilities: { 0: effort[0], 1: effort[1], 2: effort[2] },
      },
      risk: {
        type: 'choice',
        choice: 'tests',
        confidence: 0.5,
        probabilities: { tests: 0.75, scope: 0.25 },
      },
    },
    usage: { input_tokens: 1, output_tokens: 1 },
  }
}

export function invocation(invocationId: string, state: Record<string, string> = {}) {
  const at = '2026-12-30T00:00:00Z'
  return {
    runId: 'run',
    invocationId,
    consumer: 'integration',
    layer: 'turn' as const,
    state,
    at,
    evidenceRefs: [{ kind: 'event' as const, uri: `event://${invocationId}` }],
    scope: { population: [invocationId], n: 1, window: { from: at, to: at } },
  }
}

// A process that reserves a decision, starts the call and never gets an answer.
if (process.env.DECISION_FORECAST_HOLD) {
  setInterval(() => undefined, 1_000)
  await forecast(process.env.DECISION_FORECAST_HOLD, () => {
    console.log('called')
    return new Promise(() => undefined)
  }).decide(invocation('killed'))
}
