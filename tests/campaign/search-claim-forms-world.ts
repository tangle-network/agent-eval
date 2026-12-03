/**
 * What the claim-form tests share: whole searches through `runSearch`, and
 * seeded simulation worlds written cell by cell through `SearchRecorder`, with
 * the claim's design fixed by `planSearchClaim` and every replicate decided
 * by `decideSearchClaim`. Everything here goes through the public entries.
 */

import {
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
}): Promise<SearchRecorder> {
  const storage = inMemoryCampaignStorage()
  let clock = Date.parse('2026-10-06T00:00:00Z')
  return SearchRecorder.open(
    {
      ledger: openSearchLedger({
        path: '/search/ledger.jsonl',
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

export type World = Awaited<ReturnType<typeof openWorld>>

/** A ledger with a root, `arms` children and their selection cells, written cell by cell. */
export async function openWorld(input: WorldInput) {
  const recorder = await openRecorder({
    searchId: input.searchId,
    selection: input.selectionUnits,
    test: input.testUnits,
    claimForm: input.claimForm,
    minimumEffect: input.minimumEffect,
    maxNodes: input.arms + 1,
  })
  const settle = async (cellId: string, cell: SimulatedCell) =>
    recorder.settleCell({
      cellId,
      outcome: {
        status: 'passed',
        score: cell.score,
        metrics: { ...(cell.metrics ?? {}) },
        ...(cell.judgePlants ? { judgePlants: cell.judgePlants } : {}),
      },
      accounting: {
        tokens: { status: 'known', inputTokens: 1, outputTokens: 0, cachedTokens: 0 },
        cost:
          cell.usd === undefined
            ? { status: 'known', usd: 0, source: 'free' }
            : { status: 'known', usd: cell.usd, source: 'provider' },
      },
      identity: IDENTITY,
    })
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
  }
}

/** Decide the plan's finalists, run their test cells with the root's, and decide the claim. */
export async function runClaim(
  world: World,
  plan: SearchClaimPlan,
  test: (arm: number, unit: number) => SimulatedCell,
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
 * Replicates of one design. Every replicate rebuilds the same selection
 * data, so the plan made on the first holds for all of them, and only the
 * test cells differ.
 */
export async function simulate<T>(input: {
  world: WorldInput
  replicates: number
  seed: number
  test(random: () => number): (arm: number, unit: number) => SimulatedCell
  read(claim: SearchClaim, world: World): T
  /** Called once with the plan, before the first test cell is drawn. */
  onPlan?(plan: SearchClaimPlan): void
}): Promise<{ plan: SearchClaimPlan; readings: T[] }> {
  let plan: SearchClaimPlan | null = null
  const readings: T[] = []
  for (let replicate = 0; replicate < input.replicates; replicate++) {
    const world = await openWorld(input.world)
    if (plan === null) {
      plan = planSearchClaim(await world.recorder.state(), {
        stopReason: 'converged',
        reps: 1,
        affordable: () => true,
      })
      input.onPlan?.(plan)
    }
    const { claim } = await runClaim(world, plan, input.test(mulberry32(input.seed + replicate)))
    readings.push(input.read(claim, world))
  }
  return { plan: plan as SearchClaimPlan, readings }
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
