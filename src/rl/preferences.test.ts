import { describe, expect, it } from 'vitest'
import { mintRolloutRows } from '../rollout/mint'
import { assertMinted, type MintedRolloutLine } from '../rollout/schema'
import type { RunRecord } from '../run-record'
import { InMemoryTraceStore } from '../trace/store'
import { extractPreferences, toTRLFormat } from './preferences'

function rec(args: {
  runId: string
  candidateId: string
  scenarioId: string
  seed: number
  score: number
}): RunRecord {
  return {
    runId: args.runId,
    experimentId: 'exp',
    candidateId: args.candidateId,
    seed: args.seed,
    model: 'm@1',
    promptHash: `p-${args.candidateId}`,
    configHash: `c-${args.candidateId}`,
    commitSha: 'abcd',
    wallMs: 100,
    costUsd: 0.01,
    costProvenance: { kind: 'observed', usd: 0.01 },
    tokenUsage: { input: 1, output: 1 },
    terminalOutcome: 'succeeded',
    splitTag: 'search',
    scenarioId: args.scenarioId,
    outcome: {
      searchScore: args.score,
      raw: {},
    },
  }
}

async function mint(records: RunRecord[]): Promise<MintedRolloutLine[]> {
  const { rows } = await mintRolloutRows(records, new InMemoryTraceStore())
  return rows
}

describe('extractPreferences', () => {
  const records = [
    rec({ runId: 'a-0', candidateId: 'a', scenarioId: 's', seed: 0, score: 0.5 }),
    rec({ runId: 'b-0', candidateId: 'b', scenarioId: 's', seed: 0, score: 0.8 }),
  ]

  it('reports lines it cannot pair because they carry no candidate_id', async () => {
    const lines = (await mint(records)).map((line, i) =>
      // Rebuilt object → the brand is re-earned through `assertMinted`, the
      // same path any caller reconstructing a line has to take.
      i === 0 ? assertMinted({ ...line, candidate_id: null }) : line,
    )
    const report = extractPreferences(lines, {})
    expect(report.linesWithoutCandidateId).toBe(1)
    expect(report.pairs).toHaveLength(0)
  })

  it('toTRLFormat rows carry completion TEXT, never prompt hashes', async () => {
    // TRL's DPODataset contract: chosen/rejected are the two completions. A
    // trainer fed hashes would optimize the policy toward emitting hex digests.
    const lines = await mint(records)
    const { pairs } = extractPreferences(lines)
    const lookups = {
      promptOf: () => 'shared prompt text',
      completionOf: (runId: string) => `completion-of-${runId}`,
    }
    const rows = await toTRLFormat(pairs, lookups, { lines })
    expect(rows).toEqual([
      {
        prompt: 'shared prompt text',
        chosen: 'completion-of-b-0',
        rejected: 'completion-of-a-0',
      },
    ])
    // The prompt hashes the triple carries (`p-a` / `p-b`) appear nowhere.
    expect(JSON.stringify(rows)).not.toContain('p-a')
    expect(JSON.stringify(rows)).not.toContain('p-b')
  })
})
