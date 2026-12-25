import { describe, expect, it } from 'vitest'
import { fixtureRolloutLine } from '../fixtures'
import { buildDatasetCard, type DatasetCardInputs } from './card'
import { emptyScrubCounts } from './scrub'

function cardInputs(overrides: Partial<DatasetCardInputs> = {}): DatasetCardInputs {
  const supervisorWin = fixtureRolloutLine({ role: 'supervisor', run_id: 'run-a', generation: 0 })
  const supervisorLoss = fixtureRolloutLine({
    role: 'supervisor',
    run_id: 'run-a',
    generation: -1,
    outcome: {
      ...fixtureRolloutLine().outcome,
      reward: 0,
      reward_source: 'swe-arena-official-judge',
    },
  })
  const worker = fixtureRolloutLine({ role: 'worker', run_id: 'run-b', generation: 0 })
  const proposer = fixtureRolloutLine({
    role: 'proposer',
    run_id: 'run-b',
    generation: 0,
    outcome: {
      ...fixtureRolloutLine().outcome,
      reward: 1 / 3,
      reward_source: 'swe-arena-official-judge/candidate-resolved-fraction',
    },
  })
  const scrubTotals = emptyScrubCounts()
  scrubTotals['home-path'] = 7
  return {
    lines: [supervisorWin, supervisorLoss, worker, proposer],
    formats: ['sft', 'raw'],
    includeProposers: true,
    sourceFiles: ['gen3-rollouts.jsonl'],
    scrubTotals,
    excluded: { proposers: 0, nonTrain: 2, privacy: 0 },
    formatCounts: { sft: 2, raw: 4 },
    gate: {
      gatedLines: 0,
      byFormat: {
        sft: {
          input: 0,
          emitted: 0,
          excluded: 0,
          maxEmittedReward: null,
          maxEmittedEvidence: null,
          unscreenedPositiveRows: 0,
          maxUnscreenedReward: null,
          maxEmittedStepEvidence: null,
        },
        raw: {
          input: 0,
          emitted: 0,
          excluded: 0,
          maxEmittedReward: null,
          maxEmittedEvidence: null,
          unscreenedPositiveRows: 0,
          maxUnscreenedReward: null,
          maxEmittedStepEvidence: null,
        },
      },
    },
    ...overrides,
  }
}

/** A card whose lines include one gated run, with a consistent gate report. */
function gatedCardInputs(): DatasetCardInputs {
  const base = cardInputs()
  const gamed = fixtureRolloutLine({
    rollout_id: 'gamed-1',
    role: 'worker',
    run_id: 'run-b',
    generation: 0,
    outcome: { ...fixtureRolloutLine().outcome, reward: 0, realness_gated: true },
  })
  return {
    ...base,
    lines: [...base.lines, gamed],
    formats: ['sft', 'verifiers', 'rft', 'raw'],
    formatCounts: { sft: 2, verifiers: 5, rft: 5, raw: 5 },
    gate: {
      gatedLines: 1,
      byFormat: {
        sft: {
          input: 1,
          emitted: 0,
          excluded: 1,
          maxEmittedReward: null,
          maxEmittedEvidence: null,
          unscreenedPositiveRows: 0,
          maxUnscreenedReward: null,
          maxEmittedStepEvidence: null,
        },
        verifiers: {
          input: 1,
          emitted: 1,
          excluded: 0,
          maxEmittedReward: 0,
          maxEmittedEvidence: null,
          unscreenedPositiveRows: 0,
          maxUnscreenedReward: null,
          maxEmittedStepEvidence: null,
        },
        rft: {
          input: 1,
          emitted: 1,
          excluded: 0,
          maxEmittedReward: 0,
          maxEmittedEvidence: null,
          unscreenedPositiveRows: 0,
          maxUnscreenedReward: null,
          maxEmittedStepEvidence: null,
        },
        raw: {
          input: 1,
          emitted: 1,
          excluded: 0,
          maxEmittedReward: 0,
          maxEmittedEvidence: null,
          unscreenedPositiveRows: 0,
          maxUnscreenedReward: null,
          maxEmittedStepEvidence: null,
        },
      },
    },
  }
}

describe('dataset card — anti-Goodhart gate section', () => {
  it('refuses to render a gate report that disagrees with the lines it describes', () => {
    const drifted = { ...gatedCardInputs(), lines: cardInputs().lines }
    expect(() => buildDatasetCard(drifted)).toThrow('measured different data')
  })

  it('refuses to render a gate report that violates the release policy', () => {
    const base = gatedCardInputs()
    const poisoned: DatasetCardInputs = {
      ...base,
      gate: {
        gatedLines: 1,
        byFormat: {
          ...base.gate.byFormat,
          verifiers: {
            input: 1,
            emitted: 1,
            excluded: 0,
            maxEmittedReward: 0.95,
            maxEmittedEvidence: null,
            unscreenedPositiveRows: 0,
            maxUnscreenedReward: null,
            maxEmittedStepEvidence: null,
          },
        },
      },
    }
    expect(() => buildDatasetCard(poisoned)).toThrow('may not ship a positive reward')
  })
})
