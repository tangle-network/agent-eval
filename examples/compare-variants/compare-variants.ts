/**
 * Compare variants of an agent: one campaign each, one list of run records, three readings of it.
 *
 * This replaces `runEvalCampaign` and `runRLCampaign`, which 5.0.0 removed.
 */

import { createHash } from 'node:crypto'
import {
  type CampaignStorage,
  type JudgeConfig,
  runCampaign,
  type Scenario,
} from '../../src/campaign'
import type { CostReceiptInput } from '../../src/cost-ledger'
import {
  evaluateInterimReleaseConfidence,
  pairedDeltaSeries,
  researchReport,
} from '../../src/reporting'
import { campaignToRunRecords, extractPreferences } from '../../src/rl'
import { mintRolloutRows } from '../../src/rollout'
import { type RunRecord, runTaskScore } from '../../src/run-record'
import { InMemoryTraceStore, TraceEmitter } from '../../src/traces'

export interface SupportCase extends Scenario {
  question: string
}

const citesTicket: JudgeConfig<string, SupportCase> = {
  name: 'cites-ticket',
  judgeVersion: '1',
  dimensions: [{ key: 'cited', description: 'The answer names the ticket' }],
  score: ({ artifact, scenario }) => {
    const cited = artifact.includes(scenario.id) ? 1 : 0
    return { dimensions: { cited }, composite: cited, notes: '' }
  },
}

/** Run every variant on the same cases with the same seed, so their records pair. */
export async function runVariants(options: {
  /** Candidate id to system prompt. */
  variants: Readonly<Record<string, string>>
  cases: readonly SupportCase[]
  /** One model call. Its receipt says what the call used and cost. */
  agent: (prompt: string, test: SupportCase) => Promise<{ text: string; receipt: CostReceiptInput }>
  model: string
  commitSha: string
  /** The split the records are written on. A report has to read the same one. */
  split: 'search' | 'holdout'
  runDir: string
  storage?: CampaignStorage
}) {
  // Use `FileSystemTraceStore` when a later process has to read the traces. Give it a new directory
  // whenever cells run again: a second attempt has the same run id, and one row would mix both.
  const traces = new InMemoryTraceStore()
  const records: RunRecord[] = []
  for (const [candidateId, prompt] of Object.entries(options.variants)) {
    const promptHash = createHash('sha256').update(prompt).digest('hex')
    const campaign = await runCampaign<SupportCase, string>({
      scenarios: [...options.cases],
      judges: [citesTicket],
      seed: 42,
      // A second run in this directory returns the saved cells of the same `dispatchRef`.
      runDir: `${options.runDir}/${candidateId}`,
      dispatchRef: `${candidateId}@${options.commitSha}:${promptHash}`,
      storage: options.storage,
      dispatch: async (test, ctx) => {
        // The record of this cell gets the same run id. That is how a trace finds its record.
        const trace = new TraceEmitter(traces, { runId: `${candidateId}:${ctx.cellId}` })
        await trace.startRun({ scenarioId: test.id, layer: 'app-runtime' })
        const paid = await ctx.cost.runPaidCall({
          actor: candidateId,
          model: options.model,
          execute: () => options.agent(prompt, test),
          receipt: (answer) => answer.receipt,
        })
        if (!paid.succeeded) {
          await trace.endRun({ pass: false })
          throw paid.error
        }
        const span = await trace.llm({
          name: 'answer',
          model: options.model,
          messages: [
            { role: 'system', content: prompt },
            { role: 'user', content: test.question },
          ],
          output: paid.value.text,
        })
        await span.end()
        await trace.endRun({ pass: true })
        return paid.value.text
      },
    })
    records.push(
      ...campaignToRunRecords(campaign, {
        experimentId: 'support-prompt',
        candidateId,
        splitTag: options.split,
        model: options.model,
        commitSha: options.commitSha,
        promptHash,
        configHash: createHash('sha256').update(options.model).digest('hex'),
      }),
    )
  }
  return { records, traces }
}

/** The comparison. A cell that failed is a record without a score, and it counts as a dealt pair. */
export async function compareRecords(
  records: RunRecord[],
  comparator: string,
  split: 'search' | 'holdout',
) {
  const onSplit = records.filter((record) => record.splitTag === split)
  return {
    report: await researchReport(records, { comparator, split }),
    interim: evaluateInterimReleaseConfidence({
      deltaSeries: pairedDeltaSeries(onSplit, comparator),
    }),
  }
}

/** Preference pairs for training. They come from `search` records, never from `holdout`. */
export async function trainingPreferences(records: RunRecord[], traces: InMemoryTraceStore) {
  const scored = records.filter((record) => runTaskScore(record) !== undefined)
  const { rows } = await mintRolloutRows(scored, traces)
  return { rows, preferences: extractPreferences(rows) }
}
