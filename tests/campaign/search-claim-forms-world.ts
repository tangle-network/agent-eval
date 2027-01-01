/**
 * What the claim-form tests share: whole searches through `runSearch`, and
 * seeded simulation worlds written cell by cell through `SearchRecorder`, with
 * the claim's design fixed by `planSearchClaim` and every replicate decided
 * by `decideSearchClaim`.
 */

import { deepStrictEqual } from 'node:assert/strict'
import {
  type CampaignStorage,
  decideSearchClaim,
  incumbent,
  inMemoryCampaignStorage,
  openSearchLedger,
  planSearchClaim,
  runSearch,
  type SearchArtifactCodec,
  type SearchCellWork,
  type SearchClaim,
  type SearchClaimForm,
  type SearchClaimPlan,
  type SearchExecutor,
  type SearchProposerPort,
  SearchRecorder,
  type SearchTaskOutcome,
  surfaceNode,
  uniform,
} from '../../src/campaign'
import type { SearchLedgerEntry } from '../../src/campaign/search-ledger-types'
import { SearchState } from '../../src/campaign/search-state'
import { definePlant, type JudgePlantRecord, type Plant } from '../../src/meta-eval'
import { mulberry32 } from '../../src/statistics'

const REVISION = `sha256:${'a'.repeat(64)}`
export const SOURCE = { uri: 'test:claim-forms', revision: REVISION }
const IDENTITY = {
  model: { provider: 'test', alias: 'test', unknown: 'no model' },
  agent: SOURCE,
  benchmark: { uri: 'test://tasks', revision: REVISION },
}
export const ALPHA = 0.05
const LEDGER_PATH = '/search/ledger.jsonl'

export const tasks = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => ({
    taskId: `${prefix}${index}`,
    unitId: `${prefix}${index}`,
    source: { uri: `test://${prefix}${index}`, revision: REVISION },
  }))

/** A seed from a string, so a cell's draw depends on what it is and not on when it ran. */
export function seedOf(text: string): number {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index++) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193)
  }
  return hash | 0
}

export const uniformOf = (text: string): number => mulberry32(seedOf(text))()

export function normal(random: () => number): number {
  const radius = Math.sqrt(-2 * Math.log(Math.max(random(), 1e-12)))
  return radius * Math.cos(2 * Math.PI * random())
}

/** Three standard errors of a binomial rate: the simulation error a bound allows. */
export const simulationError = (rate: number, replicates: number): number =>
  3 * Math.sqrt((rate * (1 - rate)) / replicates)

/**
 * The gap allowed between a planned power and the observed one. Both are
 * simulated: the plan's from 500 decisions, the observed from 600 or more
 * replicates. At a power near 0.88 that is about three standard errors of the gap.
 */
export const POWER_TOLERANCE = 0.06

export const rate = (hits: boolean[]): number => hits.filter(Boolean).length / hits.length

export async function openRecorder(input: {
  searchId: string
  train?: number
  selection: number
  test: number
  claimForm?: SearchClaimForm
  minimumEffect?: number
  allocation?: string
  maxNodes?: number
  judge?: typeof SOURCE | { unknown: string }
  storage?: CampaignStorage
}): Promise<SearchRecorder> {
  const storage = input.storage ?? inMemoryCampaignStorage()
  let clock = Date.parse('2026-10-06T00:00:00Z')
  return SearchRecorder.open(
    {
      ledger: openSearchLedger({
        path: LEDGER_PATH,
        searchId: input.searchId,
        store: storage,
      }),
      storage,
      now: () => (clock += 1000),
    },
    {
      subject: 'test/prompt',
      process: { name: 'claim-forms-test', executionRef: SOURCE },
      artifactKind: 'prompt',
      objective: {
        metric: 'score',
        direction: 'maximize',
        judge: input.judge ?? SOURCE,
        claim: {
          population: { id: 'claim-forms', description: 'synthetic units' },
          samplingFrame: 'every synthetic unit',
          independentUnit: 'id',
          generalization: 'new-units',
          use: 'comparison',
          minimumEffect: input.minimumEffect ?? 0.2,
        },
        ...(input.claimForm ? { claimForm: input.claimForm } : {}),
      },
      splits: {
        train: tasks('t', input.train ?? 0),
        selection: tasks('s', input.selection),
        test: tasks('x', input.test),
        heldOutUnits: true,
      },
      policy: { expansion: 'incumbent', allocation: input.allocation ?? 'uniform', seed: 7 },
      budget: {
        maxUsd: null,
        maxCells: null,
        maxNodes: input.maxNodes ?? 4,
        deadline: null,
        maxConcurrency: null,
        reservedClaimUsd: 0,
      },
      containment: null,
      derivedFrom: null,
      identity: IDENTITY,
    },
  )
}

export interface CellReading {
  score: number
  metrics?: Record<string, number>
  tokens?: number
  judgePlants?: JudgePlantRecord
  /** The cell ends in an error no retry can fix, with no score. */
  error?: string
}

/** One whole search through the kernel: the root, one proposal of `children`, and the claim. */
export async function search(input: {
  searchId: string
  children: string[]
  selection?: number
  test: number
  reps?: number
  claimForm?: SearchClaimForm
  minimumEffect?: number
  cell(work: SearchCellWork<string>): Promise<CellReading> | CellReading
}) {
  const allocation = uniform({ reps: input.reps ?? 1 })
  const recorder = await openRecorder({
    searchId: input.searchId,
    train: 2,
    selection: input.selection ?? 10,
    test: input.test,
    claimForm: input.claimForm,
    minimumEffect: input.minimumEffect,
    allocation: allocation.name,
    maxNodes: input.children.length + 1,
  })
  const codec: SearchArtifactCodec<string> = {
    node: (rec, prompt) => surfaceNode(rec, prompt),
    diff: () => ({ unknown: 'not needed' }),
    load: (rec, node) => (rec.readBlob(node.artifact) as { surface: string }).surface,
  }
  const free = {
    tokens: { status: 'known', inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
    cost: { status: 'known', usd: 0, source: 'free' },
  } as const
  const executor: SearchExecutor<string> = {
    lanes: () => [{ name: 'test', capacity: 4, costCap: 'hard', cellUsd: 0 }],
    place: () => 'test',
    adopt: async () => null,
    run: async (work) => {
      const reading = await input.cell(work)
      const outcome: SearchTaskOutcome =
        reading.error !== undefined
          ? {
              status: 'errored',
              metrics: {},
              error: { code: 'environment', message: reading.error, retryable: false },
            }
          : {
              status: 'passed',
              score: reading.score,
              metrics: { score: reading.score, ...(reading.metrics ?? {}) },
              ...(reading.judgePlants ? { judgePlants: reading.judgePlants } : {}),
            }
      return {
        outcome,
        accounting: {
          tokens: {
            status: 'known',
            inputTokens: reading.tokens ?? 2,
            outputTokens: 0,
            cachedTokens: 0,
          },
          cost: free.cost,
        },
        identity: IDENTITY,
        placement: { lane: work.lane, boxId: null },
      }
    },
  }
  const proposer: SearchProposerPort<string> = {
    name: 'fixed-children',
    kind: 'optimizer',
    source: SOURCE,
    execution: { kind: 'deterministic', source: SOURCE },
    childrenPerProposal: input.children.length,
    async propose() {
      return {
        children: input.children.map((artifact) => ({
          artifact,
          label: artifact,
          rationale: `try ${artifact}`,
        })),
        accounting: free,
      }
    },
  }
  const result = await runSearch({
    recorder,
    root: 'baseline',
    codec,
    policy: incumbent(),
    allocation,
    proposer,
    executor,
    maxExpansions: 1,
  })
  const nodeOf = (label: string): string => {
    const edge = result.state.edges().find((candidate) => candidate.label === label)
    if (!edge) throw new Error(`no node was proposed as ${label}`)
    return edge.childNodeId
  }
  const claimCells = result.state.cells().filter((cell) => cell.stage === 'claim').length
  return { ...result, claim: result.claim as SearchClaim, nodeOf, claimCells }
}

/** A per-unit score that differs by artifact and wobbles by task, never by run order. */
export const steady =
  (levels: Record<string, number>, spread = 0.1) =>
  (work: SearchCellWork<string>): CellReading => ({
    score:
      (levels[work.artifact] ?? 0) +
      spread * (uniformOf(`${work.artifact}:${work.taskId}:${work.rep}`) - 0.5),
  })

export interface WorldInput {
  searchId: string
  /** Nodes besides the root. */
  arms: number
  selectionUnits: number
  testUnits: number
  claimForm?: SearchClaimForm
  minimumEffect?: number
  /** Arm 0 is the root. */
  selection(arm: number, unit: number): SimulatedCell
}

export interface SimulatedCell {
  score: number
  usd?: number
  metrics?: Record<string, number>
  judgePlants?: JudgePlantRecord
}

/** One replicate's test cells. Arm 0 is the root. */
type TestCells = (arm: number, unit: number) => SimulatedCell

export type World = Awaited<ReturnType<typeof openWorld>>

/** What a settled cell's event says about a simulated cell. */
const settlementOf = (cell: SimulatedCell) => ({
  outcome: {
    status: 'passed' as const,
    score: cell.score,
    metrics: { ...(cell.metrics ?? {}) },
    ...(cell.judgePlants ? { judgePlants: cell.judgePlants } : {}),
  },
  accounting: {
    tokens: { status: 'known' as const, inputTokens: 1, outputTokens: 0, cachedTokens: 0 },
    cost:
      cell.usd === undefined
        ? { status: 'known' as const, usd: 0, source: 'free' as const }
        : { status: 'known' as const, usd: cell.usd, source: 'provider' as const },
  },
})

/** A ledger with a root, `arms` children and their selection cells, written cell by cell. */
export async function openWorld(input: WorldInput) {
  const storage = inMemoryCampaignStorage()
  const recorder = await openRecorder({
    storage,
    searchId: input.searchId,
    selection: input.selectionUnits,
    test: input.testUnits,
    claimForm: input.claimForm,
    minimumEffect: input.minimumEffect,
    maxNodes: input.arms + 1,
  })
  const settle = async (cellId: string, cell: SimulatedCell) =>
    recorder.settleCell({ cellId, ...settlementOf(cell), identity: IDENTITY })
  const ids: string[] = []
  for (let arm = 0; arm <= input.arms; arm++) {
    const { nodeId } = await recorder.registerNode(surfaceNode(recorder, `arm-${arm}`))
    await recorder.recordEdge({
      childNodeId: nodeId,
      parents: arm === 0 ? [] : [ids[0] as string],
      operator: arm === 0 ? 'seed' : 'improve',
      attribution: 'explicit',
      proposer:
        arm === 0
          ? null
          : { kind: 'optimizer', name: 'simulated', operationId: null, source: SOURCE },
      proposalKey: `arm-${arm}`,
      rationale: { unknown: 'a simulated arm' },
      diffs: arm === 0 ? [] : [{ unknown: 'not recorded' }],
    })
    ids.push(nodeId)
    for (let unit = 0; unit < input.selectionUnits; unit++) {
      const cellId = await recorder.allocateCell({
        nodeId,
        taskId: `s${unit}`,
        split: 'selection',
        rep: 0,
        stage: arm === 0 ? 'root' : 'screen',
      })
      await settle(cellId, input.selection(arm, unit))
    }
  }
  return {
    recorder,
    settle,
    root: ids[0] as string,
    nodes: ids.slice(1),
    testUnits: input.testUnits,
    /** Every entry written so far, in order. */
    entries: (): SearchLedgerEntry[] =>
      (storage.read(LEDGER_PATH) ?? '')
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line)),
  }
}

/** Decide the plan's finalists, run their test cells with the root's, and decide the claim. */
export async function runClaim(
  world: World,
  plan: SearchClaimPlan,
  test: TestCells,
): Promise<{ claim: SearchClaim }> {
  const { recorder } = world
  for (const finalist of plan.finalists) {
    await recorder.decideNode({
      nodeId: finalist.nodeId,
      decision: { status: 'finalist' },
      rule: 'simulated',
      reason: 'the plan sends it to test',
    })
  }
  const arms = [world.root, ...plan.finalists.map((finalist) => finalist.nodeId)]
  for (let unit = 0; unit < world.testUnits; unit++) {
    for (const nodeId of arms) {
      const cellId = await recorder.allocateCell({
        nodeId,
        taskId: `x${unit}`,
        split: 'test',
        rep: 0,
        stage: 'claim',
      })
      const arm = nodeId === world.root ? 0 : world.nodes.indexOf(nodeId) + 1
      await world.settle(cellId, test(arm, unit))
    }
  }
  return decideSearchClaim(await recorder.state(), plan)
}

/**
 * Decide the claim of a search whose ledger is `entries`, with its test cells
 * settled by `test` instead. `SearchState` applies every entry and refuses an
 * invalid one, as it does behind the recorder; nothing is hashed or stored.
 */
function decideWithTestCells(
  entries: readonly SearchLedgerEntry[],
  world: World,
  plan: SearchClaimPlan,
  test: TestCells,
): SearchClaim {
  const state = new SearchState(world.recorder.searchId)
  const drawn = new Map<string, () => SimulatedCell>()
  for (const [index, entry] of entries.entries()) {
    const { event } = entry
    if (event.kind === 'cell-allocated' && event.stage === 'claim') {
      const arm = event.nodeId === world.root ? 0 : world.nodes.indexOf(event.nodeId) + 1
      drawn.set(event.cellId, () => test(arm, Number(event.taskId.slice(1))))
    }
    const draw = event.kind === 'cell-settled' ? drawn.get(event.cellId) : undefined
    const settled = draw && ({ ...event, ...settlementOf(draw()) } as SearchLedgerEntry['event'])
    state.apply(settled ? { ...entry, event: settled } : entry, index)
  }
  return decideSearchClaim(state.snapshot(), plan).claim
}

/** Replicates written to a ledger of their own, to hold the quick path to the recorder's claim. */
const RECORDED_REPLICATES = 2

/**
 * Replicates of one design. Every replicate has the same selection data, so
 * the plan made on the first holds for all of them, and only the test cells
 * differ. Writing the ledger again takes most of a replicate's time and says
 * nothing about a rate, so the first ledger's entries stand for all of them;
 * the first replicates are also recorded whole, and both claims must be equal.
 */
export async function simulate<T>(input: {
  world: WorldInput
  replicates: number
  seed: number
  test(random: () => number, seed: number): TestCells | Promise<TestCells>
  read(claim: SearchClaim, world: World): T
  /** Called once with the plan, before the first test cell is drawn. */
  onPlan?(plan: SearchClaimPlan): void
}): Promise<{ plan: SearchClaimPlan; readings: T[] }> {
  const world = await openWorld(input.world)
  const plan = planSearchClaim(await world.recorder.state(), {
    stopReason: 'converged',
    reps: 1,
    affordable: () => true,
  })
  input.onPlan?.(plan)
  const draw = (replicate: number) =>
    input.test(mulberry32(input.seed + replicate), input.seed + replicate)
  const recorded = [(await runClaim(world, plan, await draw(0))).claim]
  const entries = world.entries()
  while (recorded.length < Math.min(RECORDED_REPLICATES, input.replicates)) {
    const again = await openWorld(input.world)
    recorded.push((await runClaim(again, plan, await draw(recorded.length))).claim)
  }
  const readings: T[] = []
  for (let replicate = 0; replicate < input.replicates; replicate++) {
    const claim = decideWithTestCells(entries, world, plan, await draw(replicate))
    if (replicate < recorded.length) deepStrictEqual(claim, recorded[replicate])
    readings.push(input.read(claim, world))
  }
  return { plan, readings }
}

/**
 * Selection scores with exact sample statistics: 8 units, the root at 0.5,
 * and each arm at 0.6 plus `sd` times a shape of unit sample variance whose
 * shapes correlate 0.5 pairwise. Every arm minus the root and every pair of
 * arms then has sample variance `sd^2`, which the plan's power check reads.
 */
export function correlatedSelection(sd: number): (arm: number, unit: number) => SimulatedCell {
  const c = Math.sqrt(7 / 8)
  const z = [1, -1, 1, -1, 1, -1, 1, -1].map((value) => c * value)
  const w = [1, 1, -1, -1, 1, 1, -1, -1].map((value) => c * value)
  const v = [1, 1, 1, 1, -1, -1, -1, -1].map((value) => c * value)
  // The third shape meets the second at 0.5: 0.25 + sqrt(0.75) * b = 0.5.
  const b = 0.25 / Math.sqrt(0.75)
  const shapes = [
    (unit: number) => z[unit] as number,
    (unit: number) => 0.5 * (z[unit] as number) + Math.sqrt(0.75) * (w[unit] as number),
    (unit: number) =>
      0.5 * (z[unit] as number) +
      b * (w[unit] as number) +
      Math.sqrt(1 - 0.25 - b * b) * (v[unit] as number),
  ]
  return (arm, unit) => {
    if (arm === 0) return { score: 0.5 }
    const shape = shapes[arm - 1]
    if (!shape) throw new Error(`correlatedSelection shapes 3 arms, not ${arm}`)
    return { score: 0.6 + sd * shape(unit) }
  }
}

/**
 * 5 known-wrong items and 2 known-equivalent ones, named for the task they are
 * graded with: each test unit brings its own plants, and the root and every
 * finalist grade the same ones on it.
 */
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
