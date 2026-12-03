/**
 * Shared pieces of the seeded search simulations: a search opened on
 * in-memory storage, a string codec, an executor that scores from a function
 * of the cell, a proposer that returns a fixed batch of children once, and the
 * shipped `agent-eval search show` command run on a ledger's bytes.
 */

import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  inMemoryCampaignStorage,
  openSearchLedger,
  type SearchArtifactCodec,
  type SearchCellWork,
  type SearchExecutor,
  type SearchOpening,
  type SearchProposerPort,
  SearchRecorder,
  type SearchStateView,
  surfaceNode,
} from '../../src/campaign'
import { hashCanonical } from '../../src/ledger-core/canonical'
import { mulberry32 } from '../../src/statistics'

export const source = (name: string) => ({ uri: `fixture:${name}`, revision: hashCanonical(name) })

const IDENTITY = {
  model: { provider: 'fixture', alias: 'no-model', unknown: 'deterministic scoring' },
  agent: source('agent'),
  benchmark: source('benchmark'),
}

export const LEDGER_PATH = '/search/ledger.jsonl'

export function tasks(prefix: string, count: number): SearchOpening['splits']['train'] {
  return Array.from({ length: count }, (_, index) => {
    const id = `${prefix}${String(index).padStart(4, '0')}`
    return { taskId: id, unitId: id, source: source(id) }
  })
}

/** A search header over the given splits, with no cap that would stop a simulation. */
export function opening(input: {
  subject: string
  train?: SearchOpening['splits']['train']
  selection?: SearchOpening['splits']['selection']
  test?: SearchOpening['splits']['test']
  policy: SearchOpening['policy']
  maxNodes: number
  claim?: SearchOpening['objective']['claim']
  direction?: 'maximize' | 'minimize'
}): SearchOpening {
  return {
    subject: input.subject,
    process: { name: 'seeded simulation', executionRef: source('simulation') },
    artifactKind: 'prompt',
    objective: {
      metric: 'score',
      direction: input.direction ?? 'maximize',
      judge: source('judge'),
      claim: input.claim ?? {
        use: 'development',
        population: { id: input.subject, description: 'synthetic units' },
        samplingFrame: 'every synthetic unit',
        independentUnit: 'taskId',
        generalization: 'fixed-roster',
      },
    },
    splits: {
      train: input.train ?? [],
      selection: input.selection ?? [],
      test: input.test ?? [],
      heldOutUnits: true,
    },
    policy: input.policy,
    budget: {
      maxUsd: null,
      maxCells: null,
      maxNodes: input.maxNodes,
      deadline: null,
      maxConcurrency: null,
      reservedClaimUsd: 0,
    },
    containment: null,
    derivedFrom: null,
    identity: IDENTITY,
  }
}

/**
 * Open a search on in-memory storage. `reopen` reads its ledger back from the
 * bytes; `text` is those bytes, the file a search leaves on disk.
 */
export async function openRecorder(
  searchId: string,
  header: SearchOpening,
): Promise<{
  recorder: SearchRecorder
  reopen: () => Promise<SearchStateView>
  text: () => string
}> {
  const storage = inMemoryCampaignStorage()
  let clock = Date.parse('2026-12-01T00:00:00Z')
  const recorder = await SearchRecorder.open(
    {
      ledger: openSearchLedger({ path: LEDGER_PATH, searchId, store: storage }),
      storage,
      now: () => {
        clock += 1000
        return clock
      },
    },
    header,
  )
  return {
    recorder,
    reopen: () => openSearchLedger({ path: LEDGER_PATH, searchId, store: storage }).state(),
    text: () => storage.read(LEDGER_PATH)!,
  }
}

const CLI = fileURLToPath(new URL('../../src/cli.ts', import.meta.url))

/**
 * What `agent-eval search show <ledger> <flags> --json` prints for a ledger
 * with these bytes: the command as shipped, in its own process, reading a file.
 */
export function showSearch(ledgerText: string, flags: readonly string[]): Record<string, unknown> {
  const directory = mkdtempSync(join(tmpdir(), 'search-show-'))
  try {
    const path = join(directory, 'ledger.jsonl')
    writeFileSync(path, ledgerText)
    const output = execFileSync(
      process.execPath,
      ['--import', 'tsx', CLI, 'search', 'show', path, ...flags, '--json'],
      { encoding: 'utf8', timeout: 60_000 },
    )
    return JSON.parse(output) as Record<string, unknown>
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

/** A value as the command prints it and a reader parses it back. */
export function asPrinted<T>(value: T): unknown {
  return JSON.parse(JSON.stringify(value))
}

export const stringCodec: SearchArtifactCodec<string> = {
  node: (recorder, artifact) => surfaceNode(recorder, artifact),
  diff: () => ({ unknown: 'the artifacts are labels' }),
  load: (recorder, node) => (recorder.readBlob(node.artifact) as { surface: string }).surface,
}

/** An executor whose score is a function of the cell, at a known cost per cell. */
export function scoringExecutor(
  score: (work: SearchCellWork<string>) => number,
  usd = 0,
): SearchExecutor<string> {
  return {
    lanes: () => [{ name: 'in-process', capacity: 8, costCap: 'hard', cellUsd: usd }],
    place: () => 'in-process',
    adopt: async () => null,
    async run(work) {
      work.signal.throwIfAborted()
      const value = score(work)
      return {
        outcome: { status: 'passed', score: value, metrics: { score: value } },
        accounting: {
          tokens: { status: 'known', inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
          cost:
            usd === 0
              ? { status: 'known', usd: 0, source: 'free' }
              : { status: 'known', usd, source: 'pricing-table' },
        },
        identity: IDENTITY,
        placement: { lane: work.lane, boxId: null },
      }
    },
  }
}

/** A proposer that returns every child in its first proposal and then stops the expansion. */
export function batchProposer(children: readonly string[], usd = 0): SearchProposerPort<string> {
  const proposer = source('batch-proposer')
  return {
    name: 'batch',
    kind: 'optimizer',
    source: proposer,
    execution: { kind: 'deterministic', source: proposer },
    childrenPerProposal: children.length,
    async propose() {
      return {
        children: children.map((artifact) => ({ artifact, label: artifact, rationale: 'planted' })),
        stop: 'every planted child is registered',
        accounting: {
          tokens: { status: 'known', inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
          cost:
            usd === 0
              ? { status: 'known', usd: 0, source: 'free' }
              : { status: 'known', usd, source: 'pricing-table' },
        },
      }
    },
  }
}

/** A standard normal draw from a uniform generator (Box-Muller). */
export function normal(rng: () => number): number {
  return Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng())
}

/** A generator seeded from any JSON value, so a score is a pure function of its coordinates. */
export function seeded(...key: unknown[]): () => number {
  const digest = hashCanonical(key)
  return mulberry32(Number.parseInt(digest.slice('sha256:'.length, 'sha256:'.length + 8), 16) | 0)
}

export function mean(values: readonly number[]): number {
  let total = 0
  for (const value of values) total += value
  return total / values.length
}
