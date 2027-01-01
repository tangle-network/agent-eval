/**
 * Shared by the end-to-end design-search test and the child process it kills.
 *
 * Three designs of one agent system, written before the search: a single
 * agent, a team and a staged system, beside the single agent the search
 * compares them with. They are opaque programs to the package; the runner
 * here plays them on seeded synthetic tasks with a known true effect per
 * design, a per-task spread, a design-by-task spread and a per-run spread, so
 * two runs of one design differ the way two real runs do and no cell calls a
 * model. The team forms on about four tasks in five; where it does not, one
 * lead works alone and scores like the control. Every cell's answer is graded
 * beside planted items whose verdicts are known, and the judge accepts one
 * known-wrong plant on every twelfth task. The runner keeps its own durable
 * record of every attempt and the run record of the organization that ran.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type NoiseFloorRecord,
  openSearchLedger,
  type RunDesignSearchOptions,
  type SearchCellResult,
  type SearchCellWork,
  type SearchDesign,
  type SearchTask,
} from '../../src/campaign'
import { openFinalEvidenceLedger } from '../../src/experiment'
import { hashCanonical } from '../../src/ledger-core/canonical'
import { definePlant, gradeWithPlants, type Plant } from '../../src/meta-eval'
import {
  type OrganizationInvariant,
  type OrganizationMember,
  type OrganizationRecord,
  parseOrganizationInvariants,
} from '../../src/supervisor-run'

export type AgentShape = 'single' | 'team' | 'staged'
export interface AgentSpec {
  shape: AgentShape
  /** The members the design asks for, its root first. */
  roles: string[]
  prompt: string
}
export type AgentFactors = { shape: string; members: number }
export type AgentDesign = SearchDesign<AgentSpec, AgentFactors>

const source = (name: string) => ({ uri: `fixture:${name}`, revision: hashCanonical(name) })

const design = (
  label: string,
  shape: AgentShape,
  roles: string[],
  prompt: string,
): AgentDesign => ({
  label,
  spec: { shape, roles, prompt },
  factors: { shape, members: roles.length },
})

export const CONTROL = design('single-agent', 'single', ['agent'], 'baseline')
export const SINGLE = design('single-agent-terse', 'single', ['agent'], 'terse')
export const TEAM = design(
  'team-of-three',
  'team',
  ['lead', 'worker', 'worker', 'worker'],
  'baseline',
)
export const STAGED = design(
  'plan-build-review',
  'staged',
  ['orchestrator', 'planner', 'builder', 'reviewer'],
  'baseline',
)
export const POOL = [SINGLE, TEAM, STAGED]

/** What each design adds to the control's score where it forms: the fixture's ground truth. */
export const LIFT: Record<string, number> = {
  'single-agent': 0,
  'single-agent-terse': -0.08,
  'team-of-three': 0.45,
  'plan-build-review': 0.15,
}

export const SEARCH_ID = 'design-search-end-to-end'
export const NOISE_FLOOR_SEARCH_ID = 'design-search-end-to-end-a-a'
export const SEED = 20261203
export const DATASET = source('synthetic-edition-1')
export const TASKS: SearchTask[] = Array.from({ length: 60 }, (_, index) => ({
  taskId: `task-${String(index).padStart(2, '0')}`,
  unitId: `unit-${String(index).padStart(2, '0')}`,
  source: source(`synthetic-task-${index}`),
}))
export const SPLIT_UNITS = { train: 4, selection: 12, test: 24 }
export const MINIMUM_EFFECT = 0.15
/** A dearer lane with two slots and a cheaper one with one. */
export const LANES = [
  { name: 'lane-a', capacity: 2, costCap: 'hard' as const, cellUsd: 0.05 },
  { name: 'lane-b', capacity: 1, costCap: 'hard' as const, cellUsd: 0.04 },
]
export const RANDOM_PROMOTION = 0.75

const identity = {
  model: { provider: 'fixture', alias: 'no-model', unknown: 'deterministic scoring' },
  agent: source('agent-system-runner'),
}

/** A value in [0, 1) fixed by `key`. */
function uniform(key: string): number {
  return Number.parseInt(createHash('sha256').update(key).digest('hex').slice(0, 8), 16) / 2 ** 32
}
/** A value in [-width, width) fixed by `key`. */
const spread = (key: string, width: number): number => (uniform(key) - 0.5) * 2 * width

/** Whether the team built a team on this task; where it does not, its lead works alone. */
export const teamForms = (taskId: string): boolean => uniform(`formation:${taskId}`) >= 0.2

/** Whether the design built what it declares on this task. */
export const forms = (design: AgentDesign, taskId: string): boolean =>
  design.spec.shape !== 'team' || teamForms(taskId)

/** A design's expected score on a task, before the run's own spread. */
export function expectedScore(design: AgentDesign, taskId: string): number {
  return (
    0.3 +
    (forms(design, taskId) ? LIFT[design.label]! : 0) +
    spread(`task:${taskId}`, 0.08) +
    spread(`${design.label}:${taskId}`, 0.04)
  )
}

/** The task number of `task-NN`. */
const taskNumber = (taskId: string): number => Number(taskId.slice('task-'.length))

/** The judge accepts the first known-wrong plant of every twelfth task. */
export const judgeErrsOn = (taskId: string): boolean => taskNumber(taskId) % 12 === 0

/** 5 known-wrong items and 2 known-equivalent ones per task: the root and
 * every finalist grade the same set on one task. */
export function plantsFor(taskId: string): Plant[] {
  return [
    ...Array.from({ length: 5 }, (_, index) =>
      definePlant({
        id: `wrong-${taskId}-${index}`,
        kind: 'wrong-value',
        item: { itemId: `plant-wrong-${taskId}-${index}`, humanScore: 0 },
        expectedVerdict: 'reject',
      }),
    ),
    ...Array.from({ length: 2 }, (_, index) =>
      definePlant({
        id: `equivalent-${taskId}-${index}`,
        kind: 'equivalent',
        item: { itemId: `plant-equivalent-${taskId}-${index}`, humanScore: 1 },
        expectedVerdict: 'accept',
      }),
    ),
  ]
}

const parse = (value: unknown): OrganizationInvariant[] => {
  const parsed = parseOrganizationInvariants(value)
  if (!parsed.succeeded) throw new Error(parsed.error.message)
  return parsed.value
}

/** What each shape declares its run must show for the organization to count as formed. */
export const INVARIANTS: Record<AgentShape, OrganizationInvariant[]> = {
  single: parse([
    { id: 'one-member', left: { feature: 'members' }, op: 'eq', right: { value: 1 } },
  ]),
  team: parse([
    { id: 'workers-under-lead', left: { count: { depth: 1 } }, op: 'gte', right: { value: 2 } },
  ]),
  staged: parse([
    { id: 'three-stages', left: { count: { role: 'stage' } }, op: 'eq', right: { value: 3 } },
  ]),
}

const NOT_RECORDED = { unavailable: 'the fixture runner records membership only' }

/** The run record of the organization that ran: who took part, and under whom. */
export function organizationRecord(
  runRecordId: string,
  design: AgentDesign,
  taskId: string,
): OrganizationRecord {
  const member = (id: string, parent: string | null, role: string): OrganizationMember => ({
    id,
    parent,
    role,
    label: id,
    startedAt: null,
    endedAt: null,
    tokens: NOT_RECORDED,
    subtreeTokens: NOT_RECORDED,
    contexts: NOT_RECORDED,
    output: NOT_RECORDED,
    toolCalls: NOT_RECORDED,
    entries: NOT_RECORDED,
  })
  const [root, ...rest] = design.spec.roles
  const members = [member(root!, null, root!)]
  if (forms(design, taskId)) {
    rest.forEach((role, index) => {
      members.push(
        member(`${role}-${index}`, root!, design.spec.shape === 'staged' ? 'stage' : role),
      )
    })
  }
  return {
    runRecordId,
    source: 'journal',
    members,
    window: NOT_RECORDED,
    messages: NOT_RECORDED,
    deliveries: NOT_RECORDED,
    reads: NOT_RECORDED,
    judges: NOT_RECORDED,
    caveats: { members: null, tokens: null },
  }
}

async function cellResult(work: SearchCellWork<AgentDesign>): Promise<SearchCellResult> {
  const value =
    expectedScore(work.artifact, work.taskId) + spread(`run:${work.searchId}:${work.runId}`, 0.04)
  const graded = await gradeWithPlants({
    realItemId: `answer-${work.runId}`,
    plants: plantsFor(work.taskId),
    seed: Math.floor(uniform(`plants:${work.runId}`) * 2 ** 31),
    grade: (itemId) =>
      itemId.startsWith('plant-wrong-')
        ? judgeErrsOn(work.taskId) && itemId.endsWith('-0')
          ? 1
          : 0
        : itemId.startsWith('plant-equivalent-')
          ? 1
          : value,
  })
  return {
    outcome: {
      status: 'passed',
      score: graded.score!,
      metrics: { score: graded.score! },
      judgePlants: graded.record,
    },
    accounting: {
      cost: { status: 'known', usd: 0.03, source: 'pricing-table' },
      tokens: { status: 'known', inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
    },
    identity: { ...identity, benchmark: DATASET },
    placement: { lane: work.lane, boxId: null },
  }
}

export type CellRunner = ReturnType<typeof cellRunner>

/**
 * The executor callbacks, with the executor's own durable records under
 * `dir`: an attempt's result and its run record are written the moment they
 * exist, before the kernel hears of them. `stallAfter` makes every later
 * attempt keep its result and never return, which is what a search process
 * killed between an attempt finishing and the ledger recording it looks like.
 */
export function cellRunner(
  dir: string,
  options: { stallAfter?: number; onStall?: () => void } = {},
) {
  const attempts = join(dir, 'attempts')
  const records = join(dir, 'records')
  mkdirSync(attempts, { recursive: true })
  mkdirSync(records, { recursive: true })
  const file = (store: string, runId: string): string =>
    join(store, `${encodeURIComponent(runId)}.json`)
  const ran: string[] = []
  const adopted: string[] = []
  return {
    ran,
    adopted,
    stored: (): string[] =>
      readdirSync(attempts).map((name) => decodeURIComponent(name.replace(/\.json$/, ''))),
    /** The run record a cell's run left, by its run id. */
    record: (runRecordId: string): OrganizationRecord | undefined =>
      existsSync(file(records, runRecordId))
        ? (JSON.parse(readFileSync(file(records, runRecordId), 'utf8')) as OrganizationRecord)
        : undefined,
    async run(work: SearchCellWork<AgentDesign>): Promise<SearchCellResult> {
      work.signal.throwIfAborted()
      const result = await cellResult(work)
      writeFileSync(
        file(records, work.runId),
        JSON.stringify(organizationRecord(work.runId, work.artifact, work.taskId)),
      )
      writeFileSync(file(attempts, work.runId), JSON.stringify(result))
      ran.push(work.runId)
      if (options.stallAfter !== undefined && ran.length > options.stallAfter) {
        options.onStall?.()
        await new Promise<never>(() => {})
      }
      return result
    },
    async adopt(work: SearchCellWork<AgentDesign>): Promise<SearchCellResult | null> {
      if (!existsSync(file(attempts, work.runId))) return null
      adopted.push(work.runId)
      return JSON.parse(readFileSync(file(attempts, work.runId), 'utf8')) as SearchCellResult
    },
  }
}

/** The operator's record of sealed units, shared by every search in `dir`. */
export const finalEvidencePath = (dir: string): string => join(dir, 'final-evidence.jsonl')
/** Where the A/A's record is kept for the search to read. */
export const noiseFloorPath = (dir: string): string => join(dir, 'noise-floor.json')
export const ledgerPath = (dir: string): string => join(dir, 'ledger.jsonl')

/** The options of the one search every process in the test runs. */
export function endToEndOptions(
  dir: string,
  runner: Pick<CellRunner, 'run' | 'adopt' | 'record'>,
  noiseFloor?: NoiseFloorRecord,
): RunDesignSearchOptions<AgentSpec, AgentFactors> {
  return {
    ledger: openSearchLedger({ path: ledgerPath(dir), searchId: SEARCH_ID }),
    subject: 'agent/organization',
    control: CONTROL,
    pool: POOL,
    tasks: { dataset: DATASET, tasks: TASKS, units: SPLIT_UNITS },
    seed: SEED,
    objective: {
      metric: 'score',
      direction: 'maximize',
      judge: source('answer-key-with-plants'),
      claim: {
        use: 'comparison',
        population: { id: 'synthetic-edition-1', description: 'tasks of the pinned edition' },
        samplingFrame: 'a seeded draw of the edition',
        independentUnit: 'unitId',
        generalization: 'new-units',
        minimumEffect: MINIMUM_EFFECT,
      },
      claimForm: {
        maxFinalists: 2,
        judgeError: { maxFalseAcceptanceRate: 0.1, maxFalseRejectionRate: 0.2 },
      },
    },
    finalEvidence: {
      ledger: openFinalEvidenceLedger({ path: finalEvidencePath(dir) }),
      requestId: SEARCH_ID,
      evaluatorDigest: source('answer-key-with-plants').revision,
    },
    identity,
    lanes: LANES,
    run: runner.run,
    adopt: runner.adopt,
    budget: { maxUsd: 20 },
    allocation: { units: 6, eta: 2, randomPromotion: RANDOM_PROMOTION },
    ...(noiseFloor ? { noiseFloor } : {}),
    organization: {
      invariants: (entry) => INVARIANTS[entry.spec.shape],
      record: runner.record,
    },
  }
}
