import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { openFindingsLedger } from '../src/analyst/index'
import { sealMeasureValidityPlan } from '../src/experiment'
import {
  decisionMeasuredChange,
  InMemoryOutcomeStore,
  type MeasuredChange,
  measureValidityStudy,
} from '../src/meta-eval'
import { type DecisionInvocation, decisionPoint } from '../src/systemone'

let directory: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'decision-measures-'))
})
afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

function choice(yes: number) {
  return {
    type: 'choice',
    choice: yes > 0.5 ? 'yes' : 'no',
    confidence: Math.max(yes, 1 - yes),
    probabilities: { yes, no: 1 - yes },
  }
}

function openDecisions() {
  const question = { type: 'choice', criteria: { yes: 'Present', no: 'Absent' } } as const
  const policy = {
    minimumProbability: 1,
    minimumMargin: 1,
    options: { yes: { action: 'record' }, no: { action: 'record' } },
  } as const
  const point = decisionPoint({
    id: 'forecast',
    version: '1',
    layers: ['event'],
    model: 'fixture',
    questions: {
      signal: { ...question, instructions: 'Is the signal present?' },
      ancillary: { ...question, instructions: 'Is the ancillary feature present?' },
    },
    policy: { signal: policy, ancillary: { ...policy, recordOnly: true } },
    ledger: openFindingsLedger({ path: join(directory, 'decisions.jsonl') }),
    evaluator: {
      pricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
      evaluate: async ({ model, state }) => {
        if (!Array.isArray(state)) throw new Error('Measurement unavailable')
        const [signal, ancillary] = state
        if (typeof signal !== 'number' || typeof ancillary !== 'number') {
          throw new Error('Expected probabilities')
        }
        return {
          model,
          answers: { signal: choice(signal), ancillary: choice(ancillary) },
          usage: { input_tokens: 2, output_tokens: 2 },
        }
      },
    },
  })
  return async (at: number, state: DecisionInvocation['state']) => {
    const date = new Date(at).toISOString()
    const result = await point.decide({
      runId: 'session',
      invocationId: `invocation-${at}`,
      consumer: 'study',
      layer: 'event',
      state,
      at: date,
      scope: { population: ['cohort'], n: 1, window: { from: date, to: date } },
      evidenceRefs: [{ kind: 'event', uri: `event://decision/${at}` }],
    })
    if (!result.succeeded) throw new Error(result.error.message)
    if (!result.value.record) throw new Error('Decision has no durable result')
    return result.value.record
  }
}

it('reads named options from a replayed decision and preserves unknown measurements', async () => {
  const decide = openDecisions()
  const original = await decide(0, [0.25, 0])
  const record = await openDecisions()(0, [0.25, 0])
  expect(record).toEqual(original)
  expect(record.answers.ancillary).toMatchObject({ reason: 'record-only', choice: 'no' })
  const questions = Object.freeze({ signal: 'yes', ancillary: 'yes', absent: 'yes' })
  const measures = Object.freeze({ exposure: 0 })
  const input = { record, at: 0, unit: 'cohort', questions, measures }
  const change = decisionMeasuredChange(input)
  expect(change).toEqual({
    id: 'invocation-0',
    at: 0,
    unit: 'cohort',
    measures: { signal: 0.25, ancillary: 0, exposure: 0 },
  })
  expect(record).toEqual(original)
  expect(decisionMeasuredChange({ ...input, questions: { signal: 'unrecorded' } }).measures).toEqual(
    { exposure: 0 },
  )
  expect(() => decisionMeasuredChange({ ...input, measures: { ancillary: 0 } })).toThrow(
    /ancillary/,
  )
  const failed = await decide(1, 'unavailable')
  expect(failed.error).toBe('evaluation-failed')
  expect(decisionMeasuredChange({ ...input, at: 1, record: failed }).measures).toEqual({
    exposure: 0,
  })
})

it('tests a predictive and an unrelated question against observations after the time cut', async () => {
  const cut = 80
  const plan = sealMeasureValidityPlan({
    id: 'decision-forecasts',
    cut,
    level: 0.05,
    measures: [{ id: 'signal' }, { id: 'ancillary' }],
    outcomes: [{ id: 'observed', kind: 'binary', direction: 'higher-is-better' }],
    minJoined: 8,
    minUnits: 4,
    minMinority: 2,
    resamples: 99,
    seed: 7,
  })
  const decide = openDecisions()
  const outcomes = new InMemoryOutcomeStore()
  const changes: MeasuredChange[] = []
  for (let i = 0; i < 25; i++) {
    const at = i * 10
    const observed = i % 2
    const signal = observed ? 0.75 : 0.25
    // The ancillary question tracks the outcome before the cut only.
    const ancillary = at < cut ? signal : i % 4 < 2 ? 0.75 : 0.25
    const record = await decide(at, i === 24 ? 'unavailable' : [signal, ancillary])
    changes.push(
      decisionMeasuredChange({
        record,
        at,
        unit: `unit-${Math.floor(i / 2)}`,
        questions: { signal: 'yes', ancillary: 'yes' },
      }),
    )
    await outcomes.append({
      runId: record.invocationId,
      capturedAt: at === cut - 10 ? cut + 1 : at + 1,
      metrics: { observed },
    })
  }
  const report = await measureValidityStudy({ plan, changes, outcomes })
  expect(report.excludedObservations.capturedAfterCutForPreCutChange).toBe(1)
  expect(report.coverage.find((row) => row.measure === 'signal')?.postCut).toEqual({
    changes: 17,
    measured: 16,
  })
  expect(report.pairs.find((pair) => pair.measure === 'signal')).toMatchObject({
    label: 'predicts',
    preCut: { n: 7 },
    postCut: { n: 16, units: 8, association: { estimate: 1 } },
  })
  expect(report.pairs.find((pair) => pair.measure === 'ancillary')).toMatchObject({
    label: 'not-shown',
    postCut: { association: { estimate: 0.5 } },
  })
})
