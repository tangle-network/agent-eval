/**
 * The design search end to end, through its public entry: an A/A of the
 * control on the search's own path gives the noise floor; a search whose
 * minimum effect is under that floor is refused before it writes anything;
 * the search proper is killed mid-run in its own process and restarted; and
 * the plan, the screen, the claim with its judge error, the reported
 * estimates and the organization readings are read again from the ledger
 * alone and agree with what the run returned.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'
import {
  openSearchLedger,
  planDesignSearch,
  runDesignNoiseFloor,
  runDesignSearch,
  SEARCH_RANDOM_PROMOTION_RULE,
  type SearchArtifactRef,
  type SearchLedgerEvent,
  SearchPlanUnsoundError,
  storedSearchPlan,
  storedSearchPlanReport,
  verifySearchClaim,
} from '../../src/campaign'
import { reportedEstimates, screenFalseDrop } from '../../src/search'
import { organizationLens } from '../../src/supervisor-run'
import {
  type AgentDesign,
  CONTROL,
  cellRunner,
  endToEndOptions,
  finalEvidencePath,
  forms,
  INVARIANTS,
  judgeErrsOn,
  LANES,
  LIFT,
  ledgerPath,
  MINIMUM_EFFECT,
  NOISE_FLOOR_SEARCH_ID,
  noiseFloorPath,
  POOL,
  RANDOM_PROMOTION,
  SINGLE,
  SPLIT_UNITS,
  STAGED,
  TEAM,
} from './design-search-end-to-end-world'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'design-search-end-to-end-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const lines = (path: string): string[] => readFileSync(path, 'utf8').split('\n')
const events = (text: readonly string[]): SearchLedgerEvent[] =>
  text
    .filter((line) => line.trim().length > 0)
    .map((line) => (JSON.parse(line) as { event: SearchLedgerEvent }).event)

/** Run the search in its own process and kill it once every lane slot holds a
 * finished attempt the ledger has not recorded. */
function runUntilKilled(stallAfter: number): Promise<void> {
  const script = fileURLToPath(new URL('./design-search-end-to-end-process.ts', import.meta.url))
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

// An A/A, a killed process and its restart run about 200 cells through the ledger.
it('screens, claims and reports a pool of agent designs from one ledger across a killed process', async () => {
  // ── The A/A: the control against copies of itself on the search's path ──
  const aaRunner = cellRunner(join(dir, 'a-a'))
  const aaLedger = join(dir, 'a-a.jsonl')
  const aa = await runDesignNoiseFloor(endToEndOptions(dir, aaRunner), {
    ledger: openSearchLedger({ path: aaLedger, searchId: NOISE_FLOOR_SEARCH_ID }),
  })
  const floor = aa.record
  expect(floor.source.searchId).toBe(NOISE_FLOOR_SEARCH_ID)
  // Two copies beside the control, on every selection unit; no test unit is
  // seen and nothing is sealed.
  expect(floor.copies).toBe(2)
  expect(floor.units).toBe(SPLIT_UNITS.selection)
  expect(floor.identicalCopies).toBe(false)
  expect(floor.pairedDifference.variance).toBeGreaterThan(0)
  const aaHeader = aa.search.state.header!
  expect(aaHeader.process.name).toBe('runDesignNoiseFloor')
  expect(aaHeader.splits.test.tasks).toEqual([])
  expect(aaHeader.finalEvidence).toBeUndefined()
  writeFileSync(noiseFloorPath(dir), JSON.stringify(floor))

  // ── A minimum effect under the floor is refused before anything is written ──
  const refusedRunner = cellRunner(join(dir, 'refused'))
  const base = endToEndOptions(dir, refusedRunner, floor)
  const refusal = await runDesignSearch({
    ...base,
    ledger: openSearchLedger({ path: join(dir, 'refused.jsonl'), searchId: 'refused' }),
    objective: { ...base.objective, claim: { ...base.objective.claim, minimumEffect: 0.001 } },
    finalEvidence: { ...base.finalEvidence!, requestId: 'refused' },
    // Sizing an effect this small simulates the claim at thousands of units;
    // the refusal needs no count beyond the test split's.
    plan: {
      settings: { refuseUnresolvable: true, sizingMaxUnits: 4 * SPLIT_UNITS.test },
      onWarning: () => {},
    },
  }).then(
    () => null,
    (error: unknown) => error,
  )
  expect(refusal).toBeInstanceOf(SearchPlanUnsoundError)
  const refusedPlan = (refusal as SearchPlanUnsoundError).plan
  expect(refusedPlan.input.noise?.source).toBe('noise-floor')
  expect(refusedPlan.flags).toContainEqual(
    expect.objectContaining({ code: 'under-noise-floor', refuses: true }),
  )
  expect(existsSync(join(dir, 'refused.jsonl'))).toBe(false)
  expect(refusedRunner.ran).toEqual([])

  // ── The search proper: killed mid-run in its own process ──────────────
  const stallAfter = 30
  await runUntilKilled(stallAfter)
  const killedLines = lines(ledgerPath(dir))
  expect(killedLines.at(-1)).toBe('')
  const killed = events(killedLines)
  expect(killed.some((event) => event.kind === 'search-closed')).toBe(false)
  const settledBefore = new Set(
    killed.flatMap((event) => (event.kind === 'cell-settled' ? [event.runId] : [])),
  )
  expect(settledBefore.size).toBe(stallAfter)
  const storedBefore = cellRunner(join(dir, 'search')).stored()
  const unrecorded = storedBefore.filter((runId) => !settledBefore.has(runId))
  const slots = LANES.reduce((sum, lane) => sum + lane.capacity, 0)
  expect(unrecorded.length).toBeGreaterThanOrEqual(1)
  expect(unrecorded.length).toBeLessThanOrEqual(slots)

  // ── The restart: the same options on the same ledger ──────────────────
  const runner = cellRunner(join(dir, 'search'))
  const result = await runDesignSearch(endToEndOptions(dir, runner, floor))
  const finalLines = lines(ledgerPath(dir))
  expect(finalLines.slice(0, killedLines.length - 1)).toEqual(killedLines.slice(0, -1))
  expect([...runner.adopted].sort()).toEqual([...unrecorded].sort())
  expect(runner.ran.filter((runId) => storedBefore.includes(runId))).toEqual([])
  const cells = result.state.cells()
  expect(cells.every((cell) => cell.attempts === 1 && cell.score !== null)).toBe(true)
  expect(storedBefore.length + runner.ran.length).toBe(cells.length)

  // ── A reader that holds only the ledger and its blobs ─────────────────
  const state = await openSearchLedger({
    path: ledgerPath(dir),
    searchId: result.state.searchId,
  }).state()
  const read = (ref: SearchArtifactRef): unknown =>
    JSON.parse(
      readFileSync(join(dir, 'blobs', `${ref.sha256.slice('sha256:'.length)}.json`), 'utf8'),
    )
  const nodeOf = (entry: AgentDesign): string =>
    result.designs.find((design) => design.design.label === entry.label)!.nodeId
  const team = nodeOf(TEAM)
  const staged = nodeOf(STAGED)
  const single = nodeOf(SINGLE)
  const root = state.rootNodeId!
  expect(root).toBe(nodeOf(CONTROL))
  expect(state.closed?.reason).toBe('max-nodes')

  // The plan was stated before the first cell, with the A/A's variance, and
  // compared with the closed ledger.
  const plan = storedSearchPlan(state, read)!
  expect(plan).toEqual(result.plan!.plan)
  expect(plan.input.noise).toMatchObject({
    source: 'noise-floor',
    ledger: { searchId: NOISE_FLOOR_SEARCH_ID },
  })
  expect(plan.input.noise!.floor!.difference).toBeLessThan(MINIMUM_EFFECT)
  expect(plan.flags.map((flag) => flag.code)).not.toContain('under-noise-floor')
  expect(plan.input.designs).toBe(POOL.length)
  expect(plan.input.claim.finalists).toBe(2)
  expect(plan.input.randomPromotionShare).toBe(RANDOM_PROMOTION)
  const header = state.header!
  expect(header.policy.allocation).toBe(
    `asha(units=6,eta=2,train=0,reps=1,random=${RANDOM_PROMOTION})`,
  )
  const report = storedSearchPlanReport(state, read)!
  expect(report).toEqual(result.plan!.report)
  if (report.kind !== 'search-plan-report') throw new Error(report.reason)
  expect(report.totals.cells.realized).toBe(cells.length)
  expect(report.totals.cells.realized).toBeLessThanOrEqual(report.totals.cells.upper)
  expect(report.designs).toEqual({ planned: POOL.length, realized: POOL.length })
  // Cells ran on both lanes, as the plan's one tier states.
  expect(report.deviations.filter((line) => line.includes('lane'))).toEqual([])

  // The verdict: made again from the ledger alone, it is the recorded one.
  expect(verifySearchClaim(state)).toEqual({ status: 'verified' })
  expect(result.claimVerification).toEqual({ status: 'verified' })
  const claim = state.closed!.claim!
  expect(claim.decision).toBe('ship')
  expect(claim.selected).toBe(team)
  expect(claim.finalists.map((finalist) => finalist.nodeId)).toEqual([team, staged])
  expect(report.claim.realized).toMatchObject({ decision: 'ship', tested: 2, selected: team })
  // The judge was measured on the plants graded beside the test cells' real
  // answers: its known false acceptances, and no false rejection.
  const testTasks = header.splits.test.tasks.map((task) => task.taskId)
  const knownErrors = testTasks.filter(judgeErrsOn).length
  for (const nodeId of [root, team]) {
    const judged = claim.judgeError!.find((entry) => entry.nodeId === nodeId)!
    expect(judged.cells).toBe(SPLIT_UNITS.test)
    expect(judged.falseAcceptance).toMatchObject({
      plants: SPLIT_UNITS.test * 5,
      errors: knownErrors,
      verdict: 'pass',
    })
    expect(judged.falseRejection).toMatchObject({
      plants: SPLIT_UNITS.test * 2,
      errors: 0,
      verdict: 'pass',
    })
  }

  // The screen: asha kept the team and the staged system, and its random
  // share measured the single agent it dropped one rung further.
  const promoted = state
    .nodes()
    .flatMap((node) =>
      node.decisions.filter((record) => record.rule === SEARCH_RANDOM_PROMOTION_RULE),
    )
  const screen = screenFalseDrop(state).data
  expect(screen).toEqual(result.screen)
  expect(screen.rungs[0]!.drawn).toBe(promoted.length)
  expect(screen.sampled).toBeGreaterThanOrEqual(1)
  expect(state.unitScores(single, 'selection')).toHaveLength(SPLIT_UNITS.selection)
  // The single agent is worse than the control, so dropping it was right.
  expect(screen.falseDrops).toBe(0)
  expect(screen.rate).toBe(0)

  // Estimates: a finalist's is its test gain, near its true effect as
  // assigned; a node without test cells is reported at its pooled mean.
  const estimates = reportedEstimates(state).data
  expect(estimates).toEqual(result.estimates)
  const estimate = (nodeId: string) => estimates.nodes.find((node) => node.nodeId === nodeId)!
  const teamFormedShare =
    testTasks.filter((taskId) => forms(TEAM, taskId)).length / testTasks.length
  expect(estimate(team).source).toMatch(/^retest/)
  expect(estimate(team).retest!.mean).toBeCloseTo(LIFT[TEAM.label]! * teamFormedShare, 1)
  expect(estimate(staged).source).toBe('retest')
  expect(estimate(staged).retest!.mean).toBeCloseTo(LIFT[STAGED.label]!, 1)
  expect(estimate(single).source).toBe('shrunken')
  expect(estimate(single).reported).toBe(estimate(single).shrunken)
  expect(estimate(single).shrinkage).toBeGreaterThan(0)
  expect(estimates.selected?.nodeId).toBe(team)

  // Organization: every cell counts as assigned; the team formed where its
  // run shows workers under its lead, and its formed cells score higher.
  const organization = organizationLens(state, {
    readArtifact: read,
    recordFor: runner.record,
    rootInvariants: INVARIANTS.single,
  }).data
  expect(organization).toEqual(result.organization)
  expect(organization.gaps).toEqual([])
  const organized = (nodeId: string) => organization.nodes.find((node) => node.nodeId === nodeId)!
  const teamCells = state.cells({ nodeId: team })
  const formedCells = teamCells.filter((cell) => forms(TEAM, cell.taskId)).length
  const teamReading = organized(team)
  expect(teamReading.declared).toBe(true)
  expect(teamReading.formation).toMatchObject({
    assigned: teamCells.length,
    formed: formedCells,
    notFormed: teamCells.length - formedCells,
    unknown: 0,
  })
  expect(teamReading.asAssigned).toMatchObject({ n: teamCells.length, missing: 0 })
  expect(teamReading.asFormed).toMatchObject({ n: formedCells, missing: 0 })
  expect(teamReading.asFormed.mean!).toBeGreaterThan(teamReading.asAssigned.mean!)
  for (const nodeId of [root, staged, single]) {
    expect(organized(nodeId).declared).toBe(true)
    expect(organized(nodeId).formation.rate).toBe(1)
    expect(organized(nodeId).asFormed).toEqual(organized(nodeId).asAssigned)
  }
}, 600_000)

it('prices the owner-pinned split before reservation and keeps it across a resume', async () => {
  const options = endToEndOptions(dir, cellRunner(join(dir, 'runs')))
  const ids = [...new Set(options.tasks.tasks.map(task => task.unitId))]
  const sizes = options.tasks.units
  const train = ids.slice(0, sizes.train)
  const selection = ids.slice(sizes.train, sizes.train + sizes.selection)
  const test = ids.slice(-sizes.test)
  options.tasks.pinnedUnits = { train, selection, test }
  const preview = await planDesignSearch(options)
  expect((await options.ledger.state()).header).toBeNull()
  expect(existsSync(finalEvidencePath(dir))).toBe(false)

  const opened = await runDesignSearch(options)
  expect(opened.plan?.plan).toEqual(preview)
  expect(opened.taskDraw.units.test).toEqual([...test].sort())
  expect(opened.taskDraw.units.selection).toEqual([...selection].sort())
  expect((await runDesignSearch(options)).taskDraw).toEqual(opened.taskDraw)

  options.tasks.pinnedUnits = {
    train,
    selection: [test[0]!, ...selection.slice(1)],
    test: [selection[0]!, ...test.slice(1)],
  }
  await expect(runDesignSearch(options)).rejects.toThrow(/different|changed/u)
  options.tasks.pinnedUnits = { train, selection, test: [selection[0]!, ...test.slice(1)] }
  await expect(planDesignSearch(options)).rejects.toThrow(/repeated/u)
}, 120_000)
