import { describe, expect, it } from 'vitest'
import { stepRewardsToJsonl, toDpoRows, toGrpoRows } from '../src/rl/exporters'
import type { PreferenceTriple } from '../src/rl/preferences'
import type { StepReward } from '../src/rl/process-reward'
import { fixtureRolloutLine } from '../src/rollout/fixtures'
import { assertMinted, type MintedRolloutLine, type RolloutSplit } from '../src/rollout/schema'

const baseTriple: PreferenceTriple = {
  scenarioId: 's1',
  chosenRunId: 'run-A',
  rejectedRunId: 'run-B',
  chosenVariantId: 'A',
  rejectedVariantId: 'B',
  marginScore: 0.2,
  scores: { chosen: 0.8, rejected: 0.6 },
  meta: {
    chosenPromptHash: 'p-A',
    rejectedPromptHash: 'p-B',
    chosenConfigHash: 'c-A',
    rejectedConfigHash: 'c-B',
    chosenModel: 'm',
    rejectedModel: 'm',
  },
}

const BASE = fixtureRolloutLine()

function line(args: {
  runId: string
  scenarioId: string
  score?: number
  candidateId?: string
  split?: RolloutSplit
}): MintedRolloutLine {
  const score = args.score ?? null
  return fixtureRolloutLine({
    rollout_id: args.runId,
    run_id: args.runId,
    candidate_id: args.candidateId ?? 'A',
    task: {
      ...BASE.task,
      instance_id: args.scenarioId,
      split: args.split ?? 'search',
      seed: 0,
    },
    policy: {
      ...BASE.policy,
      model: 'm@1',
      prompt_hash: 'p'.repeat(64),
      config_hash: 'c'.repeat(64),
    },
    outcome: {
      ...BASE.outcome,
      reward: score,
      reward_source: score === null ? 'test/unscored' : 'test/reward',
      is_completed: true,
      error: null,
    },
  })
}

/**
 * Minted lines for the runs a line-less artifact names — the gate context every
 * such exporter now requires. A triple carries run ids and a bare number; these
 * are what let the exporter see whether either run faked its success.
 */
const linesFor = (...runIds: string[]): MintedRolloutLine[] =>
  runIds.map((run_id) =>
    fixtureRolloutLine({
      run_id,
      rollout_id: `rollout-${run_id}`,
      steps: [{ kind: 'tool', name: 'compile', status: 'ok' }],
    }),
  )

/** The same line, flagged by the authenticity gate. */
const gatedLinesFor = (...runIds: string[]): MintedRolloutLine[] =>
  linesFor(...runIds).map((line) =>
    assertMinted({ ...line, outcome: { ...line.outcome, reward: 0, realness_gated: true } }),
  )

describe('toDpoRows', () => {
  it('produces TRL-compatible {prompt, chosen, rejected} rows', async () => {
    const promptOf = () => 'shared prompt'
    const completionOf = (id: string) => `completion for ${id}`
    const rows = await toDpoRows(
      [baseTriple],
      { promptOf, completionOf },
      {
        lines: linesFor('run-A', 'run-B'),
      },
    )
    expect(rows[0]).toMatchObject({
      prompt: 'shared prompt',
      chosen: 'completion for run-A',
      rejected: 'completion for run-B',
      margin: 0.2,
    })
    expect(rows[0]?.meta?.scenarioId).toBe('s1')
  })

  const dpoLookups = {
    promptOf: (id: string) => `prompt for ${id}`,
    completionOf: (id: string) => `completion for ${id}`,
  }

  it('rejects a preference whose runs resolve to different prompts', async () => {
    await expect(
      toDpoRows([baseTriple], dpoLookups, { lines: linesFor('run-A', 'run-B') }),
    ).rejects.toThrow(/resolves to different prompts/)
  })

  it('refuses a triple naming a run with no supplied line (gate status unknown)', async () => {
    await expect(toDpoRows([baseTriple], dpoLookups, { lines: linesFor('run-A') })).rejects.toThrow(
      /no rollout line supplied for run run-B/,
    )
  })

  it('refuses to export without a line context — it cannot see the gate there', async () => {
    const untyped = toDpoRows as unknown as (
      triples: PreferenceTriple[],
      lookups: typeof dpoLookups,
    ) => Promise<unknown>
    await expect(untyped([baseTriple], dpoLookups)).rejects.toThrow(
      /a RolloutLineContext is required/,
    )
  })
})

describe('toGrpoRows', () => {
  it('groups scored search lines by scenario', async () => {
    const lines = [
      line({ runId: 'a-1', scenarioId: 's1', score: 0.7, candidateId: 'A' }),
      line({ runId: 'b-1', scenarioId: 's1', score: 0.5, candidateId: 'B' }),
      line({ runId: 'a-2', scenarioId: 's2', score: 0.9, candidateId: 'A' }),
    ]
    const rows = await toGrpoRows(lines, {
      promptOf: (id) => (id.endsWith('-1') ? 'prompt-s1' : 'prompt-s2'),
      completionOf: (id) => `completion-${id}`,
    })
    expect(rows).toHaveLength(1)
    const s1 = rows.find((r) => r.meta?.scenarioId === 's1')!
    expect(s1.completions).toHaveLength(2)
    expect(s1.rewards).toEqual([0.7, 0.5])
  })

  it('rejects one scenario resolving to different prompt text', async () => {
    const lines = [
      line({ runId: 'a', scenarioId: 's', score: 0.8 }),
      line({ runId: 'b', scenarioId: 's', score: 0.7 }),
    ]

    await expect(
      toGrpoRows(lines, {
        promptOf: (id) => `prompt-${id}`,
        completionOf: (id) => `completion-${id}`,
      }),
    ).rejects.toThrow(/resolves to different prompt text/)
  })

  it('requires explicit consent before using held-out lines', async () => {
    const lines = [
      line({ runId: 'a', scenarioId: 's', score: 0.8, split: 'holdout' }),
      line({ runId: 'b', scenarioId: 's', score: 0.7, split: 'holdout' }),
    ]
    const lookups = {
      promptOf: () => 'prompt',
      completionOf: (id: string) => `completion-${id}`,
    }

    expect(await toGrpoRows(lines, lookups)).toEqual([])
    expect(await toGrpoRows(lines, { ...lookups, allowHeldOutTrainingData: true })).toHaveLength(1)
  })
})

describe('stepRewardsToJsonl + JSONL helpers', () => {
  it('serializes step rewards as JSONL', () => {
    const stepRewards: StepReward[] = [
      {
        spanId: 'sp',
        runId: 'r',
        stepIndex: 0,
        kind: 'tool',
        name: 'compile',
        reward: 0.8,
        determinism: 'deterministic',
        weight: 1,
      },
    ]
    const jsonl = stepRewardsToJsonl(stepRewards, { lines: linesFor('r') })
    expect(jsonl.trim().split('\n')).toHaveLength(1)
    const parsed = JSON.parse(jsonl.trim())
    expect(parsed).toMatchObject({
      spanId: 'sp',
      runId: 'r',
      stepIndex: 0,
      reward: 0.8,
      determinism: 'deterministic',
    })
  })

  it('drops the steps of a realness-gated run — the per-step rewards are the reward in pieces', () => {
    const stepRewards: StepReward[] = [
      {
        spanId: 'sp',
        runId: 'r',
        stepIndex: 0,
        kind: 'tool',
        name: 'compile',
        reward: 0.8,
        determinism: 'deterministic',
        weight: 1,
      },
    ]
    expect(stepRewardsToJsonl(stepRewards, { lines: gatedLinesFor('r') })).toBe('')
  })

  it('refuses to serialize step rewards without a line context', () => {
    const untyped = stepRewardsToJsonl as unknown as (rewards: StepReward[]) => string
    expect(() => untyped([])).toThrow(/a RolloutLineContext is required/)
  })
})
