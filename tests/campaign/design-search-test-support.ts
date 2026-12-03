/**
 * Shared by the design-search integration test and the child process it
 * kills: the designs, the dataset, the scoring rule and the cell runner. The
 * designs are plain programs for a team runner this package knows nothing
 * about; the runner here scores them from a fixed lift per design plus a
 * per-task and a per-cell spread, so no cell calls a model.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  openSearchLedger,
  type RunDesignSearchOptions,
  type SearchCellResult,
  type SearchCellWork,
  type SearchDesign,
  type SearchTask,
} from '../../src/campaign'
import { openFinalEvidenceLedger } from '../../src/experiment'
import { hashCanonical } from '../../src/ledger-core/canonical'

export interface TeamSpec {
  roles: string[]
  rounds: number
}
export type TeamFactors = { size: number; shape: string }
export type TeamDesign = SearchDesign<TeamSpec, TeamFactors>

const source = (name: string) => ({ uri: `fixture:${name}`, revision: hashCanonical(name) })

const team = (label: string, shape: string, size: number, rounds: number): TeamDesign => ({
  label,
  spec: { roles: Array.from({ length: size }, (_, index) => `${shape}-${index}`), rounds },
  factors: { size, shape },
})

export const RING = team('ring-5', 'ring', 5, 2)
export const CONTROL = team('solo', 'solo', 1, 1)
export const POOL = [
  team('peers-4', 'peers', 4, 2),
  team('tree-3', 'tree', 3, 2),
  team('pair', 'pair', 2, 1),
  team('swarm-6', 'swarm', 6, 3),
]

/** What each design adds to the control's score: the fixture's ground truth. */
const LIFT: Record<string, number> = {
  solo: 0,
  'peers-4': 0.45,
  'tree-3': 0.25,
  pair: 0.02,
  'swarm-6': -0.2,
  'ring-5': 0.1,
}

export const SEARCH_ID = 'design-search'
export const SEED = 20261202
export const DATASET = source('dataset-edition-1')
export const TASKS: SearchTask[] = Array.from({ length: 60 }, (_, index) => ({
  taskId: `task-${String(index).padStart(2, '0')}`,
  unitId: `unit-${String(index).padStart(2, '0')}`,
  source: source(`task-${index}`),
}))
export const SPLIT_UNITS = { train: 4, selection: 12, test: 24 }
export const LANES = [
  { name: 'seat-a', capacity: 2, costCap: 'hard' as const, cellUsd: 0.05 },
  { name: 'seat-b', capacity: 1, costCap: 'hard' as const, cellUsd: 0.05 },
]

const identity = {
  model: { provider: 'fixture', alias: 'no-model', unknown: 'deterministic scoring' },
  agent: source('team-runner'),
}

/** A value in [-spread, spread] fixed by `key`. */
function spread(key: string, width: number): number {
  const word = Number.parseInt(createHash('sha256').update(key).digest('hex').slice(0, 8), 16)
  return (word / 0xffffffff - 0.5) * 2 * width
}

export function score(design: TeamDesign, taskId: string): number {
  const value =
    0.35 +
    LIFT[design.label]! +
    spread(`task:${taskId}`, 0.08) +
    spread(`${design.label}:${taskId}`, 0.04)
  return Math.min(1, Math.max(0, value))
}

function cellResult(work: SearchCellWork<TeamDesign>): SearchCellResult {
  const value = score(work.artifact, work.taskId)
  return {
    outcome: { status: 'passed', score: value, metrics: { score: value } },
    accounting: {
      cost: { status: 'known', usd: 0.03, source: 'pricing-table' },
      tokens: { status: 'known', inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
    },
    identity: { ...identity, benchmark: DATASET },
    placement: { lane: work.lane, boxId: null },
  }
}

/**
 * The executor callback, with the executor's own durable record of each
 * attempt: a result is written to `storeDir` under its run id the moment it
 * exists, before the kernel hears of it. `stallAfter` makes every later
 * attempt keep its result and never return, which is what a search process
 * killed between an attempt finishing and the ledger recording it looks like.
 */
export function cellRunner(
  storeDir: string,
  options: { stallAfter?: number; onStall?: () => void } = {},
) {
  mkdirSync(storeDir, { recursive: true })
  const path = (runId: string): string => join(storeDir, `${runId.replace(':', '@')}.json`)
  const ran: string[] = []
  const adopted: string[] = []
  return {
    ran,
    adopted,
    stored: (): string[] =>
      readdirSync(storeDir).map((name) => name.replace(/\.json$/, '').replace('@', ':')),
    async run(work: SearchCellWork<TeamDesign>): Promise<SearchCellResult> {
      work.signal.throwIfAborted()
      const result = cellResult(work)
      writeFileSync(path(work.runId), JSON.stringify(result))
      ran.push(work.runId)
      if (options.stallAfter !== undefined && ran.length > options.stallAfter) {
        options.onStall?.()
        await new Promise<never>(() => {})
      }
      return result
    },
    async adopt(work: SearchCellWork<TeamDesign>): Promise<SearchCellResult | null> {
      if (!existsSync(path(work.runId))) return null
      adopted.push(work.runId)
      return JSON.parse(readFileSync(path(work.runId), 'utf8')) as SearchCellResult
    },
  }
}

/** The operator's record of sealed units, shared by every search in `dir`. */
export const finalEvidencePath = (dir: string): string => join(dir, 'final-evidence.jsonl')

/** The options of the one search every process in the test runs. */
export function designSearchOptions(
  dir: string,
  runner: Pick<ReturnType<typeof cellRunner>, 'run' | 'adopt'>,
): RunDesignSearchOptions<TeamSpec, TeamFactors> {
  return {
    ledger: openSearchLedger({ path: join(dir, 'ledger.jsonl'), searchId: SEARCH_ID }),
    subject: 'team/structure',
    control: CONTROL,
    pool: POOL,
    tasks: { dataset: DATASET, tasks: TASKS, units: SPLIT_UNITS },
    seed: SEED,
    objective: {
      metric: 'score',
      direction: 'maximize',
      judge: source('answer-key'),
      claim: {
        use: 'comparison',
        population: { id: 'dataset-edition-1', description: 'tasks of the pinned edition' },
        samplingFrame: 'a seeded draw of the edition',
        independentUnit: 'unitId',
        generalization: 'new-units',
        minimumEffect: 0.2,
      },
    },
    finalEvidence: {
      ledger: openFinalEvidenceLedger({ path: finalEvidencePath(dir) }),
      requestId: SEARCH_ID,
      evaluatorDigest: source('answer-key').revision,
    },
    identity,
    lanes: LANES,
    run: runner.run,
    adopt: runner.adopt,
    budget: { maxUsd: 10 },
    allocation: { units: 6, eta: 2 },
  }
}
