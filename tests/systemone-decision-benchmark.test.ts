import { describe, expect, it } from 'vitest'
import {
  compareDecisions,
  type DecisionConfiguration,
} from '../examples/systemone-decision-benchmark'
import { CostLedger } from '../src/cost-ledger'
import { systemOneEvaluator } from '../src/systemone'

const configs: DecisionConfiguration[] = [
  {
    id: 'always-route',
    version: 'v1',
    model: 'fixture',
    questions: {
      next: {
        type: 'choice',
        instructions: 'Choose only from the evidence.',
        criteria: { inspect: null, finish: null },
      },
    },
    decide: (r) => (r.answers.next!.type === 'choice' ? r.answers.next!.choice : null),
  },
  {
    id: 'abstain',
    version: 'v1',
    model: 'fixture',
    questions: {
      next: {
        type: 'choice',
        instructions: 'Choose only from the evidence.',
        criteria: { inspect: null, finish: null },
      },
    },
    decide: (r) =>
      r.answers.next!.type === 'choice' &&
      r.answers.next!.probabilities[r.answers.next!.choice]! >= 0.8
        ? r.answers.next!.choice
        : null,
  },
]

describe('decision configuration comparisons', () => {
  it('compares actual policies on the same inputs without showing held-out labels to inference', async () => {
    const seen: unknown[] = []
    const ledger = new CostLedger()
    const evaluate = systemOneEvaluator({
      evaluate: async (request) => {
        seen.push(request)
        return {
          model: 'fixture',
          answers: {
            next: {
              type: 'choice',
              choice: 'finish',
              confidence: 0.1,
              probabilities: { inspect: 0.45, finish: 0.55 },
            },
          },
          usage: { input_tokens: 10, output_tokens: 2 },
        }
      },
      receipt: () => ({ actualCostUsd: 0.01, inputTokens: 10, outputTokens: 2, model: 'fixture' }),
    })
    const observations: unknown[] = []
    const result = await compareDecisions({
      cases: [
        {
          id: 'case-1',
          sourceUnit: 'incident-1',
          input: { evidence: 'receipt missing' },
          expected: null,
        },
      ],
      configurations: configs,
      evaluate,
      context: { costLedger: ledger },
      onObservation: (row) => {
        observations.push(row)
      },
    })
    expect(result.passRate['always-route@v1']).toBe(0)
    expect(result.passRate['abstain@v1']).toBe(1)
    expect(result.run.aggregates.cost.totalCostUsd).toBeCloseTo(0.02)
    expect(ledger.summary().totalCalls).toBe(2)
    expect(observations).toHaveLength(2)
    expect(JSON.stringify(seen)).not.toContain('expected')
    expect(JSON.stringify(seen)).not.toContain('incident-1')
  })

  it('charges a call once when the evaluator and the comparison share a capped ledger', async () => {
    const costLedger = new CostLedger({ costCeilingUsd: 0.025 })
    const evaluate = systemOneEvaluator({
      costLedger,
      evaluate: async () => ({
        model: 'fixture',
        answers: {
          next: {
            type: 'choice',
            choice: 'finish',
            confidence: 1,
            probabilities: { inspect: 0, finish: 1 },
          },
        },
        usage: { input_tokens: 10, output_tokens: 2 },
      }),
      receipt: () => ({ model: 'fixture', actualCostUsd: 0.01, inputTokens: 10, outputTokens: 2 }),
    })
    const result = await compareDecisions({
      cases: [{ id: 'case', sourceUnit: 'incident', input: 'incident', expected: 'finish' }],
      configurations: configs,
      evaluate,
      context: { costLedger, maximumCharge: { externallyEnforcedMaximumUsd: 0.01 } },
    })
    expect(result.passRate).toEqual({ 'always-route@v1': 1, 'abstain@v1': 1 })
    expect(costLedger.summary()).toMatchObject({ totalCalls: 2, totalCostUsd: 0.02 })
  })

  it('keeps versions of one policy separate, including identities with @', async () => {
    const evaluate = systemOneEvaluator({
      evaluate: async () => ({
        model: 'fixture',
        answers: {
          next: {
            type: 'choice',
            choice: 'finish',
            confidence: 1,
            probabilities: { inspect: 0, finish: 1 },
          },
        },
        usage: { input_tokens: 10, output_tokens: 2 },
      }),
      receipt: () => ({ model: 'fixture', actualCostUsd: 0, inputTokens: 10, outputTokens: 2 }),
    })
    const result = await compareDecisions({
      cases: [
        { id: 'case', sourceUnit: 'incident', input: { evidence: 'route' }, expected: 'finish' },
      ],
      configurations: [
        { ...configs[0]!, id: 'a@b', version: 'c' },
        { ...configs[0]!, id: 'a', version: 'b@c', decide: () => null },
      ],
      evaluate,
    })
    expect(result.passRate['a%40b@c']).toBe(1)
    expect(result.passRate['a@b%40c']).toBe(0)
  })

  it('rejects duplicate configuration versions before running the evaluator', async () => {
    const evaluate = systemOneEvaluator({
      evaluate: async () => {
        throw new Error('should not run')
      },
      receipt: () => ({ model: 'fixture', actualCostUsd: 0 }),
    })
    await expect(
      compareDecisions({
        cases: [{ id: 'case', sourceUnit: 'incident', input: 'incident', expected: 'finish' }],
        configurations: [configs[0]!, configs[0]!],
        evaluate,
      }),
    ).rejects.toThrow('configuration id and version pairs must be unique')
  })

  it('keeps paid costs when a policy/observation callback fails instead of rewarding that configuration', async () => {
    const evaluate = systemOneEvaluator({
      evaluate: async () => ({
        model: 'fixture',
        answers: {
          next: {
            type: 'choice',
            choice: 'finish',
            confidence: 1,
            probabilities: { inspect: 0, finish: 1 },
          },
        },
        usage: { input_tokens: 10, output_tokens: 2 },
      }),
      receipt: () => ({ model: 'fixture', actualCostUsd: 0.1, inputTokens: 10, outputTokens: 2 }),
    })
    const result = await compareDecisions({
      cases: [{ id: 'a', sourceUnit: 'a', input: 'incident', expected: 'finish' }],
      configurations: [configs[0]!],
      evaluate,
      onObservation: () => {
        throw new Error('storage unavailable')
      },
    })
    expect(result.passRate['always-route@v1']).toBe(0)
    expect(result.run.aggregates.cost.totalCostUsd).toBeCloseTo(0.1)
    expect(result.run.cells[0]!.error).toContain('storage unavailable')
  })
})
