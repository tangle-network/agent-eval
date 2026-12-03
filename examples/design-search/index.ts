/**
 * Search a pool of designs to a sealed claim. No model call runs here.
 *
 * Run with: pnpm exec tsx examples/design-search/index.ts
 *
 * A design is a program another package runs: here a retrieval setting with a
 * chunk size, a reranker and a result count. `runDesignSearch` draws its
 * splits from a pinned dataset, screens the pool on the selection split with
 * asha, runs the sealed test split once on the control and at most three
 * finalists, and closes with a claim that anyone holding the ledger can make
 * again. The cell runner below scores each design from a fixed quality plus a
 * per-question spread, in place of running it.
 */

import { createHash } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  openSearchLedger,
  runDesignSearch,
  type SearchCellResult,
  type SearchCellWork,
  type SearchDesign,
  type SearchTask,
  verifySearchClaim,
} from '../../src/campaign'
import { openFinalEvidenceLedger } from '../../src/experiment'
import { hashCanonical } from '../../src/ledger-core'

interface RetrievalSpec {
  chunkTokens: number
  reranker: 'none' | 'cross-encoder'
  topK: number
}
type RetrievalDesign = SearchDesign<RetrievalSpec>

const source = (name: string) => ({ uri: `example:${name}`, revision: hashCanonical(name) })

const control: RetrievalDesign = {
  label: 'baseline',
  spec: { chunkTokens: 512, reranker: 'none', topK: 5 },
}
const pool: RetrievalDesign[] = [
  { label: 'rerank', spec: { chunkTokens: 512, reranker: 'cross-encoder', topK: 5 } },
  { label: 'small-chunks', spec: { chunkTokens: 256, reranker: 'none', topK: 5 } },
  { label: 'rerank-small', spec: { chunkTokens: 256, reranker: 'cross-encoder', topK: 8 } },
  { label: 'wide', spec: { chunkTokens: 512, reranker: 'none', topK: 20 } },
]

/** The fixture's ground truth: what each setting adds to the baseline's score. */
function quality(spec: RetrievalSpec): number {
  return (
    0.4 +
    (spec.reranker === 'cross-encoder' ? 0.3 : 0) +
    (spec.chunkTokens === 256 ? 0.04 : 0) -
    (spec.topK > 10 ? 0.12 : 0)
  )
}

/** A value in [-width, width] fixed by `key`. */
function spread(key: string, width: number): number {
  const word = Number.parseInt(createHash('sha256').update(key).digest('hex').slice(0, 8), 16)
  return (word / 0xffffffff - 0.5) * 2 * width
}

const dataset = source('support-questions-edition-3')
const tasks: SearchTask[] = Array.from({ length: 60 }, (_, index) => {
  const id = `question-${String(index).padStart(2, '0')}`
  return { taskId: id, unitId: id, source: source(id) }
})
const identity = {
  model: { provider: 'example', alias: 'no-model', unknown: 'the example scores without a model' },
  agent: source('retrieval-runner'),
}

async function run(work: SearchCellWork<RetrievalDesign>): Promise<SearchCellResult> {
  // A spread per question that every design shares, and one per design and
  // question, so the paired differences vary.
  const raw =
    quality(work.artifact.spec) +
    spread(`task:${work.taskId}`, 0.08) +
    spread(`${work.artifact.label}:${work.taskId}`, 0.04)
  const value = Math.min(1, Math.max(0, raw))
  return {
    outcome: { status: 'passed', score: value, metrics: { score: value } },
    accounting: {
      cost: { status: 'known', usd: 0.004, source: 'pricing-table' },
      tokens: { status: 'known', inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
    },
    identity: { ...identity, benchmark: dataset },
    placement: { lane: work.lane, boxId: null },
  }
}

const dir = mkdtempSync(join(tmpdir(), 'design-search-example-'))
const searchId = 'retrieval-settings'
const result = await runDesignSearch<RetrievalSpec>({
  ledger: openSearchLedger({ path: join(dir, 'ledger.jsonl'), searchId }),
  subject: 'support/retrieval',
  control,
  pool,
  tasks: { dataset, tasks, units: { train: 0, selection: 12, test: 24 } },
  seed: 7,
  objective: {
    metric: 'score',
    direction: 'maximize',
    judge: source('answer-key'),
    claim: {
      use: 'comparison',
      population: { id: 'support-questions-edition-3', description: 'questions of the edition' },
      samplingFrame: 'a seeded draw of the edition',
      independentUnit: 'unitId',
      generalization: 'new-units',
      minimumEffect: 0.2,
    },
  },
  // The operator's shared record of sealed units: a second search on this
  // dataset draws its test units from the ones this search did not seal.
  finalEvidence: {
    ledger: openFinalEvidenceLedger({ path: join(dir, 'final-evidence.jsonl') }),
    requestId: searchId,
    evaluatorDigest: source('answer-key').revision,
  },
  identity,
  lanes: [{ name: 'local', capacity: 4, costCap: 'hard', cellUsd: 0.01 }],
  run,
  budget: { maxUsd: 5 },
  allocation: { units: 6, eta: 2 },
})

for (const entry of result.designs) {
  console.log(`${entry.design.label.padEnd(14)} ${entry.status}`)
}
const selected = result.designs.find((entry) => entry.nodeId === result.claim?.selected)
console.log('claim:           ', result.claim?.decision, selected?.design.label ?? '')
// The plan the search stated before its first cell, against what ran.
const report = result.plan?.report
if (report?.kind === 'search-plan-report') {
  const { planned, realized } = report.totals.cells
  console.log('cells planned:   ', Math.round(planned), 'ran:', realized)
}
// What to report for the selected design: its test gain, not its screen mean.
console.log('reported effect: ', result.estimates.selected?.reported ?? 'none')
// A reader that holds only the ledger makes the claim again and compares.
const reread = await openSearchLedger({ path: join(dir, 'ledger.jsonl'), searchId }).state()
console.log('made again:      ', verifySearchClaim(reread)?.status ?? 'the search made no claim')
console.log('ledger:          ', join(dir, 'ledger.jsonl'))
