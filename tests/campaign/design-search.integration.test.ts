import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'
import {
  openSearchLedger,
  runDesignSearch,
  SEARCH_TASK_DRAW_ROLE,
  type SearchArtifactRef,
  type SearchIntakeBlob,
  type SearchLedgerEvent,
  type SearchTaskDraw,
  searchLaneBlockReport,
  verifySearchClaim,
  verifySearchTaskDraw,
} from '../../src/campaign'
import { openFinalEvidenceLedger } from '../../src/experiment'
import {
  CONTROL,
  cellRunner,
  DATASET,
  designSearchOptions,
  finalEvidencePath,
  LANES,
  POOL,
  RING,
  SEARCH_ID,
  SEED,
  SPLIT_UNITS,
  type TeamDesign,
} from './design-search-test-support'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'design-search-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const ledgerPath = (): string => join(dir, 'ledger.jsonl')
const ledgerLines = (): string[] => readFileSync(ledgerPath(), 'utf8').split('\n')
/** A blob the ledger binds, read from the store beside it by its digest. */
const blob = (ref: SearchArtifactRef): unknown =>
  JSON.parse(readFileSync(join(dir, 'blobs', `${ref.sha256.slice('sha256:'.length)}.json`), 'utf8'))
const events = (lines: readonly string[]): SearchLedgerEvent[] =>
  lines
    .filter((line) => line.trim().length > 0)
    .map((line) => (JSON.parse(line) as { event: SearchLedgerEvent }).event)

/** Run the search in its own process and kill it once every lane slot holds a
 * finished attempt the ledger has not recorded. */
function runUntilKilled(stallAfter: number): Promise<void> {
  const script = fileURLToPath(new URL('./design-search-test-process.ts', import.meta.url))
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', script, dir, String(stallAfter)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
    })
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
      if (stdout.includes('STALLED')) child.kill('SIGKILL')
    })
    child.on('error', reject)
    child.on('exit', (code, signal) => {
      if (signal === 'SIGKILL') resolve()
      else reject(new Error(`the search process ended on its own (code ${code}): ${stderr}`))
    })
  })
}

it('runs a pool of designs to a sealed claim across a killed search process', async () => {
  // ── The first process: killed mid-search ──────────────────────────────
  const stallAfter = 20
  await runUntilKilled(stallAfter)

  const killedLines = ledgerLines()
  // A kill between two writes leaves whole lines; the last element is the
  // empty remainder after the final newline.
  expect(killedLines.at(-1)).toBe('')
  const killed = events(killedLines)
  expect(killed.some((event) => event.kind === 'search-closed')).toBe(false)
  const settledBefore = new Set(
    killed.flatMap((event) => (event.kind === 'cell-settled' ? [event.runId] : [])),
  )
  expect(settledBefore.size).toBe(stallAfter)
  const slots = LANES.reduce((sum, lane) => sum + lane.capacity, 0)
  const storedBefore = cellRunner(join(dir, 'attempts')).stored()
  const unrecorded = storedBefore.filter((runId) => !settledBefore.has(runId))
  expect(unrecorded.length).toBeGreaterThanOrEqual(1)
  expect(unrecorded.length).toBeLessThanOrEqual(slots)

  // ── The restart: the same options on the same ledger ──────────────────
  const runner = cellRunner(join(dir, 'attempts'))
  const result = await runDesignSearch(designSearchOptions(dir, runner))

  // Everything the killed process wrote is still the head of the ledger.
  const finalLines = ledgerLines()
  expect(finalLines.slice(0, killedLines.length - 1)).toEqual(killedLines.slice(0, -1))
  // Each attempt that finished before the kill is in the ledger once and was
  // not run again: the recorded ones replay, the unrecorded ones are adopted.
  expect([...runner.adopted].sort()).toEqual([...unrecorded].sort())
  expect(runner.ran.filter((runId) => storedBefore.includes(runId))).toEqual([])
  const cells = result.state.cells()
  expect(cells.every((cell) => cell.attempts === 1 && cell.score !== null)).toBe(true)
  expect(storedBefore.length + runner.ran.length).toBe(cells.length)

  // ── The full path, read from the ledger ───────────────────────────────
  const final = events(finalLines)
  const header = final[0]!
  if (header.kind !== 'search-opened') throw new Error('the ledger does not start with its header')
  expect(header.process.name).toBe('runDesignSearch')
  expect(header.artifactKind).toBe('runtime-config')
  expect(header.policy).toEqual({
    expansion: 'incumbent',
    allocation: 'asha(units=6,eta=2,train=0,reps=1)',
    seed: SEED,
  })
  expect(header.identity.benchmark).toEqual(DATASET)
  expect(header.splits.train.tasks).toHaveLength(SPLIT_UNITS.train)
  expect(header.splits.selection.tasks).toHaveLength(SPLIT_UNITS.selection)
  expect(header.splits.test.tasks).toHaveLength(SPLIT_UNITS.test)
  expect(header.splits.heldOutUnits).toBe(true)
  // The dollar cap, with the claim's cells reserved under it: the control and
  // three finalists on 24 test tasks at $0.05 a cell.
  expect(header.budget.maxUsd).toBe(10)
  expect(header.budget.reservedClaimUsd).toBeCloseTo(4.8, 9)
  expect(header.budget.maxNodes).toBe(1 + POOL.length)
  expect(result.state.audit.spend.committedUsd).toBeLessThanOrEqual(10)

  // The pool entered through the proposer port's intake, every design
  // registered before the first cell was allocated, as a node with no parent.
  const firstCell = final.findIndex((event) => event.kind === 'cell-allocated')
  const registered = final.flatMap((event, index) =>
    event.kind === 'node-registered' ? [{ index, event }] : [],
  )
  expect(registered).toHaveLength(1 + POOL.length)
  expect(registered.every(({ index }) => index < firstCell)).toBe(true)
  for (const { event } of registered) {
    expect(event.artifact.role).toBe('design')
    expect(event.surfaces).toEqual([
      { surfaceId: 'design', kind: 'runtime-config', artifact: event.artifact },
    ])
  }
  const edges = final.flatMap((event) => (event.kind === 'edge-recorded' ? [event] : []))
  expect(edges).toHaveLength(1 + POOL.length)
  for (const edge of edges) {
    expect(edge.operator).toBe('seed')
    expect(edge.parents).toEqual([])
    expect(edge.proposer).toBeNull()
  }
  expect(
    edges
      .slice(1)
      .map((edge) => edge.label)
      .sort(),
  ).toEqual(POOL.map((design) => design.label).sort())

  // ── A reader that holds only the ledger and its blobs ─────────────────
  const ledger = openSearchLedger({ path: ledgerPath(), searchId: SEARCH_ID })
  const state = await ledger.state()
  expect(state.closed?.reason).toBe('max-nodes')

  // The verdict: made again from the ledger alone, it is the recorded one.
  expect(verifySearchClaim(state)).toEqual({ status: 'verified' })
  expect(result.claimVerification).toEqual({ status: 'verified' })
  const claim = state.closed!.claim!
  expect(claim.decision).toBe('ship')
  const selected = result.designs.find((entry) => entry.nodeId === claim.selected)!
  expect(selected.design.label).toBe('peers-4')
  expect(selected.status).toBe('selected')
  // The stored design comes back whole, factors included, and the control leads the list.
  expect(selected.design).toEqual(POOL[0])
  expect(result.designs[0]!.design).toEqual(CONTROL)
  expect(result.designs.map((entry) => entry.design.label).sort()).toEqual(
    [CONTROL, ...POOL].map((design: TeamDesign) => design.label).sort(),
  )

  // The sealed test split was read only by the claim: test cells belong to the
  // control and the finalists, and every one was allocated after the claim's
  // plan was stored.
  const claimStarted = final.findIndex(
    (event) => event.kind === 'operation-started' && event.operationId === 'claim',
  )
  const finalists = new Set([state.rootNodeId!, ...claim.finalists.map((entry) => entry.nodeId)])
  const testCells = final.flatMap((event, index) =>
    event.kind === 'cell-allocated' && event.split === 'test' ? [{ index, event }] : [],
  )
  expect(testCells).toHaveLength(finalists.size * SPLIT_UNITS.test)
  expect(
    testCells.every(({ index, event }) => index > claimStarted && finalists.has(event.nodeId)),
  ).toBe(true)

  // asha screened on the selection split: every pool design ran the first
  // rung's 6 selection units, and only a design it advanced ran all 12.
  for (const node of state.nodes()) {
    if (node.nodeId === state.rootNodeId) continue
    const units = state.unitScores(node.nodeId, 'selection').length
    const advanced = node.decisions.some((record) => record.decision.status === 'advanced')
    expect(units).toBe(advanced ? SPLIT_UNITS.selection : 6)
  }
  expect(state.unitScores(claim.selected!, 'selection')).toHaveLength(SPLIT_UNITS.selection)
  const worst = result.designs.find((entry) => entry.design.label === 'swarm-6')!
  expect(finalists.has(worst.nodeId)).toBe(false)
  expect(state.unitScores(worst.nodeId, 'selection')).toHaveLength(6)
  expect(['pruned', 'rejected']).toContain(worst.status)

  // The task draw is in the header, and drawing again from its record gives
  // the header's splits.
  const drawRef = state.header!.artifacts.find(
    (artifact) => artifact.role === SEARCH_TASK_DRAW_ROLE,
  )!
  expect(final.findIndex((event) => event.kind === 'search-opened')).toBe(0)
  const draw = blob(drawRef) as SearchTaskDraw
  expect(draw).toEqual(result.taskDraw)
  expect(draw.seed).toBe(SEED)
  expect(draw.dataset).toEqual(DATASET)
  expect(verifySearchTaskDraw(state.header!, draw)).toEqual({ status: 'verified' })
  expect(verifySearchTaskDraw(state.header!, { ...draw, seed: SEED + 1 }).status).toBe('mismatch')

  // The drawn test units were reserved in the operator's shared record when
  // the search opened, and exposed once, to the control and the finalists.
  const shared = await openFinalEvidenceLedger({ path: finalEvidencePath(dir) }).read()
  if (!shared.succeeded) throw new Error(shared.error.message)
  expect(shared.value).toHaveLength(1)
  const reserved = shared.value[0]!
  expect(state.header!.finalEvidence).toEqual({
    requestId: SEARCH_ID,
    reservationHash: reserved.reservationHash,
  })
  expect(reserved.reservation.unitIds).toEqual([...draw.units.test].sort())
  expect(new Set(reserved.exposure?.measurement.candidateDigests)).toEqual(
    new Set([...finalists].map((nodeId) => state.node(nodeId)!.artifactDigest)),
  )
  // A second search on the same dataset draws only units no other search
  // holds. The first holds its 24 test units, which leaves 36 of the 60: a
  // second search of the first one's size does not fit and is refused before
  // it writes anything, and a smaller one draws its splits from the 36.
  const second = designSearchOptions(dir, cellRunner(join(dir, 'second-attempts')))
  const secondSearch = {
    ...second,
    ledger: openSearchLedger({ path: join(dir, 'second.jsonl'), searchId: 'second-search' }),
    finalEvidence: { ...second.finalEvidence!, requestId: 'second-search' },
  }
  await expect(runDesignSearch(secondSearch)).rejects.toThrow(
    'the splits ask for 40 units, but the dataset holds 60, 24 of them excluded',
  )
  expect(existsSync(join(dir, 'second.jsonl'))).toBe(false)
  const smaller = await runDesignSearch({
    ...secondSearch,
    tasks: { ...second.tasks, units: { train: 0, selection: 12, test: 24 } },
  })
  expect(smaller.taskDraw.excluded).toEqual([...draw.units.test].sort())
  const firstTest = new Set(draw.units.test)
  expect(smaller.taskDraw.units.test.some((unitId) => firstTest.has(unitId))).toBe(false)
  expect(verifySearchTaskDraw(smaller.state.header!, smaller.taskDraw)).toEqual({
    status: 'verified',
  })
  expect(verifySearchClaim(smaller.state)).toEqual({ status: 'verified' })

  // The intake's stored output names the pool in the order it was registered.
  const intake = state.operation('intake-0')!
  const intakeBlob = blob(
    intake.artifacts.find((artifact) => artifact.role === 'intake')!,
  ) as SearchIntakeBlob
  expect(intakeBlob.seed).toBe(SEED)
  expect(intakeBlob.returned).toBe(POOL.length)
  expect(intakeBlob.dropped).toEqual([])
  expect(intakeBlob.children.map((child) => child.node.artifactDigest)).toEqual(
    state
      .nodes()
      .slice(1)
      .map((node) => node.artifactDigest),
  )

  // No proposer reads train feedback in a pool-only search, so no train cell ran.
  expect(final.some((event) => event.kind === 'cell-allocated' && event.split === 'train')).toBe(
    false,
  )

  // Every arm of one task block ran on one lane, and both lanes were used.
  const blocks = searchLaneBlockReport(state)
  expect(blocks.split).toEqual([])
  expect(blocks.blocks).toHaveLength(SPLIT_UNITS.selection + SPLIT_UNITS.test)
  expect(new Set(blocks.blocks.flatMap((block) => block.lanes))).toEqual(
    new Set(LANES.map((lane) => lane.name)),
  )
  expect(result.laneBlocks).toEqual(blocks)
})

it('refuses to continue a search with another pool', async () => {
  const runner = cellRunner(join(dir, 'attempts'))
  const controller = new AbortController()
  let ran = 0
  const options = designSearchOptions(dir, {
    adopt: runner.adopt,
    run: async (work) => {
      if (++ran === 5) controller.abort(new Error('stop'))
      return runner.run(work)
    },
  })
  await expect(runDesignSearch({ ...options, signal: controller.signal })).rejects.toThrow('stop')
  const resumed = designSearchOptions(dir, runner)
  // A pool of another size changes the header; a pool of the same size with
  // one design replaced changes the intake the ledger recorded.
  await expect(runDesignSearch({ ...resumed, pool: POOL.slice(0, 3) })).rejects.toThrow(
    'a changed search is a derived search',
  )
  await expect(runDesignSearch({ ...resumed, pool: [...POOL.slice(0, 3), RING] })).rejects.toThrow(
    'a changed pool is a derived search',
  )
  // The same pool listed in another order is the same search: it continues to its claim.
  const reordered = await runDesignSearch({ ...resumed, pool: [...POOL].reverse() })
  expect(reordered.claim?.decision).toBe('ship')
  expect(verifySearchClaim(reordered.state)).toEqual({ status: 'verified' })
})

it('refuses a search the kernel would refuse before it writes or reserves anything', async () => {
  const runner = cellRunner(join(dir, 'attempts'))
  const options = designSearchOptions(dir, runner)
  const sharedRecords = async (): Promise<unknown[]> => {
    const shared = await openFinalEvidenceLedger({ path: finalEvidencePath(dir) }).read()
    if (!shared.succeeded) throw new Error(shared.error.message)
    return shared.value
  }
  const refusedUntouched = async (refused: Promise<unknown>, message: string): Promise<void> => {
    await expect(refused).rejects.toThrow(message)
    expect(existsSync(ledgerPath())).toBe(false)
    expect(await sharedRecords()).toEqual([])
    expect(runner.ran).toEqual([])
  }
  // A cap that holds the claim's reserve but not the control and one screen of the pool.
  await refusedUntouched(
    runDesignSearch({ ...options, budget: { maxUsd: 5 } }),
    'does not cover the root and one screening round',
  )
  // A node budget smaller than the control and the pool.
  await refusedUntouched(
    runDesignSearch({ ...options, budget: { maxUsd: 10, maxNodes: 3 } }),
    'declares an intake of 4 children, but its maxNodes 3 leaves room for 2',
  )
  // A unit path the task scenario's own id would answer.
  const { claim } = options.objective
  await refusedUntouched(
    runDesignSearch({
      ...options,
      objective: { ...options.objective, claim: { ...claim, independentUnit: 'id' } },
    }),
    "would read the task scenario's own id",
  )
  // A seed the seeded orders cannot read whole: it differs from 0 only above bit 31.
  await refusedUntouched(
    runDesignSearch({ ...options, seed: 2 ** 32 }),
    'seed must be an integer from 0 to 4294967295',
  )
})
