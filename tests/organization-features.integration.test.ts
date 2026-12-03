/**
 * Organization features over run records committed in this repository: one
 * single-agent harness session, Runtime team runs, a supervision tree written
 * as rollout rows, structure-only team journals and an OpenTelemetry trace.
 *
 * Every reading goes through a public entry module. The command test drives
 * the same path `agent-eval supervisor-run organization` runs.
 */

import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  incumbent,
  openSearchLedger,
  runSearch,
  type SearchArtifactCodec,
  type SearchAttemptAccounting,
  type SearchExecutor,
  type SearchProposerPort,
  SearchRecorder,
  surfaceNode,
  uniform,
} from '../src/campaign'
import { developmentClaim } from '../src/campaign/search-ledger-recording'
import { type ArmAssignment, comparePairedArms, type PairedArmRow } from '../src/experiment/index'
import { formationRate } from '../src/index'
import { hashCanonical } from '../src/ledger-core/canonical'
import { InMemoryOutcomeStore, measureValidityStudy } from '../src/meta-eval'
import { harnessSessionRefs, harnessSessionRolloutLines, type RolloutLine } from '../src/rollout'
import { makeRng } from '../src/statistics/internal'
import {
  checkOrganizationInvariants,
  isUnavailable,
  type OrganizationInvariant,
  type OrganizationRecord,
  type OrganizationReport,
  organizationAttribution,
  organizationFeatureChange,
  organizationFeatures,
  organizationFeatureValidityPlan,
  organizationLens,
  organizationMeasureId,
  organizationRecordFromJournal,
  organizationRecordFromOtlpText,
  organizationRecordFromRollouts,
  organizationRecordFromSources,
  parseOrganizationInvariants,
  readRuntimeSupervisorRun,
} from '../src/supervisor-run'
import { runSupervisorRunCommand } from '../src/supervisor-run/report-command'

const FIXTURES = join(process.cwd(), 'tests', 'fixtures')
const SESSION = join(FIXTURES, 'harness-sessions', 'claude-code.jsonl')
const TEAM_OF_ONE = join(FIXTURES, 'supervisor-run', 'runtime-run-winner')
const TEAM_OF_FOUR = join(FIXTURES, 'supervisor-run', 'runtime-run-r1-no-winner')
const TREE_ROWS = join(FIXTURES, 'supervisor-run', 'claude-code-session-rollout.jsonl')
const JOURNALS = join(FIXTURES, 'team-shape')
const SPANS = join(FIXTURES, 'trace-analyst', 'tiny-trace.jsonl')

function ok<T>(
  outcome: { succeeded: true; value: T } | { succeeded: false; error: { message: string } },
): T {
  if (!outcome.succeeded) throw new Error(outcome.error.message)
  return outcome.value
}

async function sessionRecord(): Promise<{ record: OrganizationRecord; line: RolloutLine }> {
  const refs = await harnessSessionRefs(SESSION, { harness: 'claude-code' })
  const lines: RolloutLine[] = []
  for await (const item of harnessSessionRolloutLines(refs)) {
    if (item.line) lines.push(item.line)
    else throw new Error(item.error)
  }
  expect(lines).toHaveLength(1)
  const line = lines[0]!
  return { record: ok(organizationRecordFromRollouts(line.rollout_id, lines)), line }
}

async function runtimeRecord(runDir: string): Promise<OrganizationRecord> {
  return ok(organizationRecordFromSources(await readRuntimeSupervisorRun(runDir)))
}

const invariants = (value: unknown): OrganizationInvariant[] =>
  ok(parseOrganizationInvariants(value))

/** A lone design: one member and nothing under it. */
const LONE = invariants([
  { id: 'one-member', left: { feature: 'members' }, op: 'eq', right: { value: 1 } },
])
/** A team design: at least two members under the root. */
const TEAM = invariants([
  { id: 'members-under-root', left: { count: { depth: 1 } }, op: 'gte', right: { value: 2 } },
])

describe('organization features read the run record', () => {
  it('describes a single-agent harness session without inventing what it cannot see', async () => {
    const { record, line } = await sessionRecord()
    const { values, tokensByRole, fanOutOverTime } = organizationFeatures(record)
    expect(values).toMatchObject({
      members: 1,
      roots: 1,
      'unplaced-members': 0,
      depth: 0,
      'fan-out.root': 0,
      'fan-out.max': 0,
      'delegating-share': 0,
      teams: 0,
      'fan-out.peak-live': 0,
      'tokens.reporting-share': 1,
      'tokens.root-share': 1,
      'judge.count': 0,
    })
    expect(values['tokens.total']).toBe(line.cost.tokens_in! + line.cost.tokens_out!)
    expect(values['tokens.total']).toBeGreaterThan(0)
    expect(tokensByRole).toMatchObject({ agent: { members: 1 } })
    expect(fanOutOverTime).toEqual([])
    // Rollout rows carry no exchange between members: unavailable, never zero.
    for (const id of ['messages.total', 'reads.total', 'judge.shared-context-share']) {
      expect(isUnavailable(values[id])).toBe(true)
    }
  })

  it('describes a Runtime team run: fan-out over time, depth and tokens by role', async () => {
    const { values, tokensByRole, fanOutOverTime } = organizationFeatures(
      await runtimeRecord(TEAM_OF_ONE),
    )
    expect(values).toMatchObject({
      members: 2,
      roots: 1,
      depth: 1,
      'fan-out.root': 1,
      'fan-out.max': 1,
      teams: 0,
      'fan-out.peak-live': 1,
      'fan-out.waves': 1,
      'fan-out.late-start-share': 0,
      'tokens.reporting-share': 1,
      'tokens.total': 80509 + 766 + 31608 + 221,
    })
    expect(values['tokens.root-share']).toBeCloseTo((80509 + 766) / 113104, 9)
    expect(values['tokens.leaf-share']).toBeCloseTo((31608 + 221) / 113104, 9)
    expect(values['tokens.share.supervisor']).toBeCloseTo((80509 + 766) / 113104, 9)
    expect(values['tokens.share.worker']).toBeCloseTo((31608 + 221) / 113104, 9)
    expect(tokensByRole).toEqual({
      supervisor: { input: 80509, output: 766, members: 1 },
      worker: { input: 31608, output: 221, members: 1 },
    })
    // The one worker started 15.839 s into a 33.887 s record and ran to its end.
    expect(values['fan-out.peak-at-share']).toBeCloseTo(15839 / 33887, 6)
    expect(values['fan-out.mean-live']).toBeCloseTo(18048 / 33887, 6)
    expect(fanOutOverTime).toEqual([
      { at: Date.parse('2026-09-01T15:12:41.067Z'), live: 1 },
      { at: Date.parse('2026-09-01T15:12:59.115Z'), live: 0 },
    ])
    // The run kept no coordination log and its journal holds no edge rows.
    expect(isUnavailable(values['messages.total'])).toBe(true)
    expect(isUnavailable(values['reads.cross-team'])).toBe(true)
    expect(isUnavailable(values['judge.count'])).toBe(true)
  })

  it('shows that four assigned workers ran one at a time, and keeps an unreported spend unknown', async () => {
    const record = await runtimeRecord(TEAM_OF_FOUR)
    const features = organizationFeatures(record)
    expect(features.values).toMatchObject({
      members: 5,
      depth: 1,
      'fan-out.root': 4,
      'fan-out.peak-live': 1,
      'fan-out.waves': 4,
      'fan-out.late-start-share': 0.75,
      'tokens.reporting-share': 0.8,
    })
    // One worker's settled row says its token count is not known: no total, no shares.
    for (const id of ['tokens.total', 'tokens.root-share', 'tokens.share.worker']) {
      expect(isUnavailable(features.values[id])).toBe(true)
    }
    expect(isUnavailable(features.tokensByRole)).toBe(true)

    const formation = checkOrganizationInvariants(
      record,
      features,
      invariants([
        { id: 'four-under-root', left: { count: { depth: 1 } }, op: 'eq', right: { value: 4 } },
        {
          id: 'in-parallel',
          left: { feature: 'fan-out.peak-live' },
          op: 'gte',
          right: { value: 2 },
        },
        {
          id: 'one-answer-per-member',
          left: { count: { depth: 1 }, distinct: 'output' },
          op: 'eq',
          right: { count: { depth: 1 } },
        },
        {
          id: 'no-reads-across-teams',
          left: { feature: 'reads.cross-team' },
          op: 'eq',
          right: { value: 0 },
        },
      ]),
    )
    expect(formation.invariants).toEqual({
      'four-under-root': 'formed',
      'in-parallel': 'not-formed',
      'one-answer-per-member': 'unknown',
      'no-reads-across-teams': 'unknown',
    })
    expect(formation.formed).toBe(false)
    expect(formation.reason).toContain('in-parallel')
    expect(formation.readings[2]!.reason).toContain('1 of 4 selected members carry no output')
  })

  it('reads a supervision tree written as rollout rows', async () => {
    const lines = (await readFile(TREE_ROWS, 'utf8'))
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as RolloutLine)
    const root = lines.find((line) => line.parent_rollout_id === null)!
    const { values } = organizationFeatures(
      ok(organizationRecordFromRollouts(root.rollout_id, lines)),
    )
    expect(values).toMatchObject({ members: 53, roots: 1, depth: 1, 'fan-out.root': 52, teams: 0 })
    expect(values['fan-out.peak-live']).toBeGreaterThan(1)
    expect(values['fan-out.mean-live']).toBeGreaterThan(0)
    // Most workers report no tokens, so the total is unknown rather than a partial sum.
    expect(values['tokens.reporting-share']).toBeLessThan(1)
    expect(isUnavailable(values['tokens.total'])).toBe(true)
  })

  it('reads structure-only team journals to the agents and depth their labels record', async () => {
    const labels = JSON.parse(await readFile(join(JOURNALS, 'labels.json'), 'utf8')) as {
      runs: Record<string, { depth: number; agents: number }>
    }
    const journals = (await readdir(JOURNALS)).filter((name) => name.endsWith('.spawn.jsonl'))
    expect(journals.length).toBe(Object.keys(labels.runs).length)
    for (const [run, label] of Object.entries(labels.runs)) {
      const record = ok(
        organizationRecordFromJournal({
          runRef: run,
          spawnJournal: await readFile(join(JOURNALS, `${run}.spawn.jsonl`), 'utf8'),
          coordinationLog: await readFile(join(JOURNALS, `${run}.coord.jsonl`), 'utf8'),
        }),
      )
      const { values } = organizationFeatures(record)
      expect(values).toMatchObject({ members: label.agents, depth: label.depth, roots: 1 })
      expect(values['messages.total']).toBeGreaterThan(0)
      expect(values['fan-out.peak-live']).toBeGreaterThan(0)
      expect(isUnavailable(values['tokens.total'])).toBe(true)
      expect(isUnavailable(values['reads.total'])).toBe(true)
    }
  })

  it('reads the members an OpenTelemetry trace names', async () => {
    const record = ok(organizationRecordFromOtlpText('trace', await readFile(SPANS, 'utf8')))
    const { values } = organizationFeatures(record)
    expect(values.members).toBeGreaterThanOrEqual(1)
    expect(values['tokens.total']).toBeGreaterThan(0)
    expect(isUnavailable(values['messages.total'])).toBe(true)
  })
})

/**
 * A Runtime run directory written for one design: explorers, one team per
 * candidate answer and a judge. No committed run record carries peer mail, a
 * data edge or a continued session, so these rows are constructed; they are
 * read through the same Runtime reader as a real run.
 */
async function designRun(dir: string, formed: boolean): Promise<OrganizationRecord> {
  const root = 'design-run'
  const started = Date.parse('2026-11-01T00:00:00.000Z')
  const teams = [`${root}:s0`, `${root}:s1`]
  let seq = 0
  // Each member that delegates owns a journal tree; its children are recorded in it.
  const event = (fields: Record<string, unknown>, tree = root) =>
    JSON.stringify({
      kind: 'event',
      root: tree,
      event: { ...fields, seq, at: new Date(started + 1000 * seq++).toISOString() },
    })
  const spawn = (id: string, label: string, parent?: string, more: Record<string, unknown> = {}) =>
    event(
      { kind: 'spawned', id, label, ...(parent === undefined ? {} : { parent }), ...more },
      parent ?? root,
    )
  const settle = (id: string, outRef: string) =>
    event({ kind: 'settled', id, status: 'done', outRef })
  const data = (id: string, from: string, outcome = 'delivered') =>
    event({ kind: 'edge', id, edge: { kind: 'data', from, to: id }, traversal: 1, outcome })
  const explorers = formed ? ['a', 'b'] : ['a', 'b', 'c']
  const journal = [
    ...[root, ...teams].map((tree) =>
      JSON.stringify({ kind: 'begin', root: tree, at: new Date(started).toISOString() }),
    ),
    spawn(root, 'root'),
    ...explorers.map((name, index) => spawn(`${root}:e${index}`, `explorer-${name}`, root)),
    ...explorers.map((name, index) => settle(`${root}:e${index}`, `sha256:answer-${name}`)),
    spawn(teams[0]!, 'team-a', root),
    spawn(teams[1]!, 'team-b', root),
    spawn(`${teams[0]}:s0`, 'member', teams[0]),
    spawn(`${teams[0]}:s1`, 'member', teams[0]),
    spawn(`${teams[1]}:s0`, 'member', teams[1]),
    data(teams[0]!, 'explorer-a'),
    data(teams[1]!, 'explorer-b'),
    // An edge that delivered nothing is not a read; a command edge is not one either.
    data(`${teams[1]}:s0`, 'team-a', 'empty'),
    event({
      kind: 'edge',
      id: `${teams[0]}:s0`,
      edge: { kind: 'delegates', from: 'team-a', to: 'member' },
      traversal: 1,
      outcome: 'delivered',
    }),
    // In the run that did not form, a member of team b receives team a's state.
    ...(formed ? [] : [data(`${teams[1]}:s0`, 'team-a')]),
    // And its judge continues team a's session instead of starting its own.
    spawn(
      `${root}:j0`,
      'judge',
      root,
      formed ? {} : { continues: { ofWorker: teams[0], environmentId: 'environment' } },
    ),
  ]
  const mail = (from: string, to: string, index: number) =>
    JSON.stringify({
      runId: root,
      seq: index,
      at: new Date(started + 60_000 + index).toISOString(),
      event: { type: 'mail', mail: { envelope: { from, to }, delivered: true } },
    })
  const coordination = [
    mail(`${root}:s0:s0`, `${root}:s0:s1`, 0),
    ...(formed ? [] : [mail(`${root}:s0:s0`, `${root}:s1:s0`, 1)]),
  ]
  await writeFile(join(dir, 'spawn-journal.jsonl'), `${journal.join('\n')}\n`)
  await writeFile(join(dir, 'coordination-log.jsonl'), `${coordination.join('\n')}\n`)
  return runtimeRecord(dir)
}

const DESIGN = invariants([
  {
    id: 'one-team-per-answer',
    left: { count: { depth: 1, delegating: true } },
    op: 'eq',
    right: { count: { labelPrefix: 'explorer-' }, distinct: 'output' },
  },
  {
    id: 'no-reads-across-teams',
    left: { feature: 'reads.cross-team' },
    op: 'eq',
    right: { value: 0 },
  },
  {
    id: 'judge-is-independent',
    left: { sharedContexts: { a: { label: 'judge' }, b: { depth: 1, delegating: true } } },
    op: 'eq',
    right: { value: 0 },
  },
])

describe('a design declares invariants and each cell records whether they formed', () => {
  it('decides explorers, one team per answer and an independent judge from the run record', async () => {
    const good = await mkdtemp(join(tmpdir(), 'organization-formed-'))
    const bad = await mkdtemp(join(tmpdir(), 'organization-not-formed-'))
    try {
      const formed = await designRun(good, true)
      const formedFeatures = organizationFeatures(formed)
      expect(formedFeatures.values).toMatchObject({
        members: 9,
        depth: 2,
        'fan-out.root': 5,
        teams: 2,
        'reads.total': 2,
        'reads.cross-team': 0,
        'messages.total': 1,
        'messages.lateral-share': 1,
        'messages.cross-team-share': 0,
      })
      expect(checkOrganizationInvariants(formed, formedFeatures, DESIGN)).toMatchObject({
        formed: true,
        invariants: {
          'one-team-per-answer': 'formed',
          'no-reads-across-teams': 'formed',
          'judge-is-independent': 'formed',
        },
      })

      const notFormed = await designRun(bad, false)
      const notFormedFeatures = organizationFeatures(notFormed)
      expect(notFormedFeatures.values).toMatchObject({
        teams: 2,
        'reads.total': 3,
        'reads.cross-team': 1,
        'messages.total': 2,
        'messages.cross-team-share': 0.5,
      })
      const verdict = checkOrganizationInvariants(notFormed, notFormedFeatures, DESIGN)
      expect(verdict.formed).toBe(false)
      expect(verdict.invariants).toEqual({
        'one-team-per-answer': 'not-formed',
        'no-reads-across-teams': 'not-formed',
        'judge-is-independent': 'not-formed',
      })
      expect(verdict.readings[0]).toMatchObject({ left: 2, right: 3 })
    } finally {
      await rm(good, { recursive: true, force: true })
      await rm(bad, { recursive: true, force: true })
    }
  })

  it('reads whether a judge span shared a conversation with the agent it judged', () => {
    const span = (id: string, name: string, attributes: Record<string, unknown>) =>
      JSON.stringify({
        trace_id: 't1',
        span_id: id,
        parent_span_id: '',
        name,
        kind: 'SPAN_KIND_INTERNAL',
        start_time: '2026-11-01T00:00:00.000000000Z',
        end_time: '2026-11-01T00:00:05.000000000Z',
        status: { code: 'STATUS_CODE_OK', message: '' },
        resource: { attributes: { 'service.name': 'run' } },
        attributes,
      })
    const trace = (judgeConversation: string) =>
      [
        span('s1', 'agent.solver', {
          'openinference.span.kind': 'AGENT',
          'agent.name': 'solver',
          'gen_ai.conversation.id': 'solver-conversation',
        }),
        span('s2', 'grade', {
          'openinference.span.kind': 'EVALUATOR',
          'gen_ai.conversation.id': judgeConversation,
        }),
      ].join('\n')
    const share = (judgeConversation: string) =>
      organizationFeatures(ok(organizationRecordFromOtlpText('trace', trace(judgeConversation))))
        .values
    expect(share('judge-conversation')).toMatchObject({
      'judge.count': 1,
      'judge.shared-context-share': 0,
    })
    expect(share('solver-conversation')).toMatchObject({
      'judge.count': 1,
      'judge.shared-context-share': 1,
    })
  })

  it('refuses a malformed invariant instead of reading it as unknown', () => {
    const bad = parseOrganizationInvariants([
      { id: 'x', left: { count: { depth: 1 } }, op: 'about', right: { value: 1 } },
    ])
    expect(bad.succeeded).toBe(false)
    const duplicate = parseOrganizationInvariants([
      { id: 'x', left: { value: 1 }, op: 'eq', right: { value: 1 } },
      { id: 'x', left: { value: 1 }, op: 'eq', right: { value: 1 } },
    ])
    expect(duplicate.succeeded).toBe(false)
  })
})

describe('cells are scored as assigned', () => {
  it('reports the populations: as assigned first, formation as an outcome, as formed second', async () => {
    const lone = (await sessionRecord()).record
    const one = await runtimeRecord(TEAM_OF_ONE)
    const four = await runtimeRecord(TEAM_OF_FOUR)
    const formed = (record: OrganizationRecord, design: OrganizationInvariant[]) =>
      checkOrganizationInvariants(record, organizationFeatures(record), design)
    const assignments: ArmAssignment[] = ['lone', 'team'].flatMap((arm) =>
      ['p1', 'p2', 'p3'].map((pairKey) => ({ arm, pairKey })),
    )
    const observations: PairedArmRow[] = [
      {
        arm: 'lone',
        pairKey: 'p1',
        pass: true,
        metrics: { score: 1 },
        formation: formed(lone, LONE),
      },
      {
        arm: 'lone',
        pairKey: 'p2',
        pass: false,
        metrics: { score: 0 },
        formation: formed(lone, LONE),
      },
      // The lone arm's third cell ran a tree: assigned lone, did not form.
      {
        arm: 'lone',
        pairKey: 'p3',
        pass: true,
        metrics: { score: 1 },
        formation: formed(one, LONE),
      },
      {
        arm: 'team',
        pairKey: 'p1',
        pass: false,
        metrics: { score: 0 },
        formation: formed(four, TEAM),
      },
      // One worker under the root is not the team the design declares.
      {
        arm: 'team',
        pairKey: 'p2',
        pass: true,
        metrics: { score: 1 },
        formation: formed(one, TEAM),
      },
      // team/p3 never reported: it stays in the roster and in every denominator.
    ]
    const report = comparePairedArms(JSON.parse(JSON.stringify(observations)), {
      baselineArm: 'lone',
      treatmentArm: 'team',
      assignments,
      metricNames: ['score'],
      bootstrap: { seed: 7, resamples: 50 },
    })
    const team = report.armPopulations!.find((reading) => reading.arm === 'team')!
    expect(team.asAssigned).toMatchObject({
      n: 3,
      passed: 1,
      failed: 1,
      missingOutcomes: 1,
      passRate: null,
    })
    expect(team.formation).toEqual({ formed: 1, notFormed: 1, unknown: 1 })
    expect(team.formationRate).toMatchObject({
      assigned: 3,
      rate: null,
      bounds: { lower: 1 / 3, upper: 2 / 3 },
      byInvariant: { 'members-under-root': { formed: 1, notFormed: 1, unknown: 1 } },
    })
    expect(team.formationRate.interval.lower).toBeLessThan(1 / 3)
    expect(team.formationRate.interval.upper).toBeGreaterThan(2 / 3)
    expect(team.asFormed).toMatchObject({ n: 1, passed: 0, failed: 1 })

    const loneArm = report.armPopulations!.find((reading) => reading.arm === 'lone')!
    expect(loneArm.formationRate).toMatchObject({
      assigned: 3,
      formed: 2,
      notFormed: 1,
      rate: 2 / 3,
    })
    // As assigned keeps the cell that did not form; as formed drops it.
    expect(loneArm.asAssigned).toMatchObject({ n: 3, passed: 2, passRate: 2 / 3 })
    expect(loneArm.asFormed).toMatchObject({ n: 2, passed: 1, passRate: 0.5 })
  })

  it('formation-rate interval misses the true rate at most at its stated level, whatever hides cells', () => {
    const rng = makeRng(20261202)
    const confidence = 0.95
    const trials = 4000
    let missed = 0
    let droppedMissed = 0
    for (let trial = 0; trial < trials; trial += 1) {
      const rate = 0.2 + 0.6 * rng()
      const assigned = 20 + Math.floor(rng() * 40)
      let formed = 0
      let notFormed = 0
      let unknown = 0
      for (let cell = 0; cell < assigned; cell += 1) {
        const didForm = rng() < rate
        // Records go missing far more often where the design did not form.
        if (rng() < (didForm ? 0.02 : 0.8)) unknown += 1
        else if (didForm) formed += 1
        else notFormed += 1
      }
      const { interval } = formationRate({ formed, notFormed, unknown }, [], confidence)
      if (rate < interval.lower || rate > interval.upper) missed += 1
      // The reading this replaces: drop undecided cells and read the rest.
      const decided = formationRate({ formed, notFormed, unknown: 0 }, [], confidence).interval
      if (rate < decided.lower || rate > decided.upper) droppedMissed += 1
    }
    expect(missed / trials).toBeLessThanOrEqual(1 - confidence)
    // Dropping the undecided cells reads formation too high far more often than 5%.
    expect(droppedMissed / trials).toBeGreaterThan(0.3)
  })
})

const source = (name: string) => ({ uri: `fixture:${name}`, revision: hashCanonical(name) })
const identity = {
  model: { provider: 'fixture', alias: 'no-model', unknown: 'deterministic scoring' },
  agent: source('agent'),
  benchmark: source('benchmark'),
}
const accounting: SearchAttemptAccounting = {
  cost: { status: 'known', usd: 0.1, source: 'pricing-table' },
  tokens: { status: 'known', inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
}
const codec: SearchArtifactCodec<string> = {
  node: (recorder, artifact) => surfaceNode(recorder, artifact),
  diff: () => ({ unknown: 'the candidates are designs' }),
  load: (recorder, node) => (recorder.readBlob(node.artifact) as { surface: string }).surface,
}

/** A two-design search whose executor keys each cell's run by the run id the kernel hands it. */
async function designSearch(dir: string) {
  const path = join(dir, 'ledger.jsonl')
  const recorder = await SearchRecorder.open(
    { ledger: openSearchLedger({ path, searchId: 'designs' }) },
    {
      subject: 'designs',
      process: { name: 'design search', executionRef: source('designs') },
      artifactKind: 'prompt',
      objective: {
        metric: 'score',
        direction: 'maximize',
        judge: source('judge'),
        claim: developmentClaim('designs'),
      },
      splits: {
        train: ['t1', 't2'].map((id) => ({ taskId: id, unitId: id, source: source(id) })),
        selection: [],
        test: [],
        heldOutUnits: true,
      },
      policy: { expansion: 'incumbent', allocation: 'uniform', seed: 1 },
      budget: {
        maxNodes: 10,
        maxCells: 20,
        maxUsd: 10,
        deadline: null,
        maxConcurrency: 2,
        reservedClaimUsd: 0,
      },
      containment: null,
      derivedFrom: null,
      identity,
    },
  )
  /** Which committed run record a design's cell ran, by the run id of the attempt. */
  const ran = new Map<string, string>()
  const recordDirs: Record<string, Record<string, string>> = {
    '0.4': { t1: TEAM_OF_ONE, t2: TEAM_OF_ONE },
    '0.8': { t1: TEAM_OF_FOUR, t2: TEAM_OF_ONE },
  }
  const executor: SearchExecutor<string> = {
    lanes: () => [{ name: 'in-process', capacity: 2, costCap: 'hard', cellUsd: 0.1 }],
    place: () => 'in-process',
    adopt: async () => null,
    async run(work) {
      const runDir = recordDirs[work.artifact]?.[work.taskId]
      if (runDir !== undefined) ran.set(work.runId, runDir)
      const score = Number(work.artifact)
      return {
        outcome: { status: 'passed', score, metrics: { score } },
        accounting,
        identity,
        placement: { lane: work.lane, boxId: null },
      }
    },
  }
  const proposer: SearchProposerPort<string> = {
    name: 'designs',
    kind: 'optimizer',
    source: source('designs'),
    execution: { kind: 'deterministic', source: source('designs') },
    childrenPerProposal: 2,
    reservationUsd: 0.2,
    async propose() {
      return {
        children: [
          {
            artifact: '0.4',
            label: 'one worker',
            rationale: 'a root and one worker',
            attribution: organizationAttribution({
              invariants: invariants([
                {
                  id: 'one-under-root',
                  left: { count: { depth: 1 } },
                  op: 'eq',
                  right: { value: 1 },
                },
              ]),
            }),
          },
          {
            artifact: '0.8',
            label: 'team',
            rationale: 'a root and a team',
            attribution: organizationAttribution({ invariants: TEAM }),
          },
        ],
        accounting,
      }
    },
  }
  const result = await runSearch({
    recorder,
    root: '0.1',
    codec,
    policy: incumbent(),
    allocation: uniform(),
    proposer,
    executor,
    maxExpansions: 1,
  })
  return { path, recorder, state: result.state, ran }
}

describe('a search cell joins to the run record of the organization that ran in it', () => {
  it('reads organization features and formation per node through the proposal attribution', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'organization-search-'))
    try {
      const { recorder, state, ran } = await designSearch(dir)
      const records = new Map<string, OrganizationRecord>()
      for (const [runId, runDir] of ran) records.set(runId, await runtimeRecord(runDir))
      const lens = organizationLens(state, {
        readArtifact: (ref) => recorder.readBlob(ref),
        recordFor: (id) => records.get(id),
      })
      expect(lens.data.gaps).toEqual([])
      const byLabel = new Map(
        lens.data.nodes.map((node) => [
          state.edge(state.node(node.nodeId)!.edgeIds[0]!)!.label,
          node,
        ]),
      )
      const team = byLabel.get('team')!
      expect(team.declared).toBe(true)
      expect(team.cells).toHaveLength(2)
      expect(team.cells.every((cell) => cell.joinedBy === 'cell-run-id')).toBe(true)
      // One of the team's two cells built a team; the other ran one worker.
      expect(team.formation).toMatchObject({ assigned: 2, formed: 1, notFormed: 1, rate: 0.5 })
      expect(team.features['fan-out.root']).toEqual({ n: 2, missing: 0, mean: 2.5 })
      // A feature one cell could not show is counted missing for it, not averaged as zero.
      expect(team.features['tokens.total']).toEqual({ n: 1, missing: 1, mean: 113104 })

      const single = byLabel.get('one worker')!
      expect(single.formation).toMatchObject({ assigned: 2, formed: 2, rate: 1 })
      // The root design was never proposed: nothing declared, no record, formation undecided.
      const root = lens.data.nodes.find((node) => !node.declared)!
      expect(root.cells.every((cell) => cell.features === null)).toBe(true)
      expect(root.formation).toMatchObject({ formed: 0, notFormed: 0, rate: null })
      const cells = state.cells()
      const joined = cells.filter((cell) => cell.lastRunId !== null && ran.has(cell.lastRunId))
      expect(joined).toHaveLength(4)
      expect(lens.signal.value).toBeCloseTo(joined.length / cells.length, 9)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('the feature set is a measure and takes the measure-validity test', () => {
  it('admits a feature that predicts the outcome and no feature that does not', async () => {
    const real = [
      (await sessionRecord()).record,
      await runtimeRecord(TEAM_OF_ONE),
      await runtimeRecord(TEAM_OF_FOUR),
    ].map((record) => organizationFeatures(record))
    const plan = organizationFeatureValidityPlan({
      id: 'organization-features',
      cut: 1_000,
      level: 0.05,
      outcomes: [{ id: 'solved', direction: 'higher-is-better', kind: 'binary' }],
      features: ['fan-out.root', 'members', 'depth'],
      minJoined: 100,
      seed: 11,
    })
    expect(plan.plan.measures.map((measure) => measure.id)).toEqual(
      ['fan-out.root', 'members', 'depth'].map(organizationMeasureId),
    )

    // Three real readings are far below the plan's floor: nothing is admitted on them.
    const store = new InMemoryOutcomeStore()
    const few = real.map((features, index) =>
      organizationFeatureChange({ features, at: 2_000 + index, unit: `task-${index}` }),
    )
    expect(few[0]!.measures[organizationMeasureId('members')]).toBe(1)
    expect(Object.keys(few[2]!.measures)).not.toContain(organizationMeasureId('tokens.total'))
    for (const change of few) {
      await store.append({ runId: change.id, capturedAt: change.at + 1, metrics: { solved: 1 } })
    }
    const thin = await measureValidityStudy({ plan, changes: few, outcomes: store })
    expect(thin.admitted).toBe(0)
    expect(thin.pairs.every((pair) => pair.label === 'insufficient')).toBe(true)

    // Seeded runs in which the outcome follows `fan-out.root` and ignores `members`.
    const rng = makeRng(77)
    const planted = new InMemoryOutcomeStore()
    const changes = []
    for (let index = 0; index < 1200; index += 1) {
      const fanOut = Math.floor(rng() * 6)
      const change = {
        id: `run-${index}`,
        at: index < 300 ? 500 : 2_000 + index,
        unit: `task-${index % 60}`,
        measures: {
          [organizationMeasureId('fan-out.root')]: fanOut,
          [organizationMeasureId('members')]: 1 + Math.floor(rng() * 6),
        },
      }
      changes.push(change)
      await planted.append({
        runId: change.id,
        capturedAt: change.at + 1,
        metrics: { solved: rng() < 0.15 + 0.14 * fanOut ? 1 : 0 },
      })
    }
    const study = await measureValidityStudy({ plan, changes, outcomes: planted })
    const label = (feature: string) =>
      study.pairs.find((pair) => pair.measure === organizationMeasureId(feature))!.label
    expect(label('fan-out.root')).toMatch(/^predicts/)
    expect(label('members')).toBe('not-shown')
    // `depth` was never measured in these runs: unmeasured, not a failed measure.
    expect(label('depth')).toBe('insufficient')
  })
})

describe('agent-eval supervisor-run organization', () => {
  it('writes features, formation, populations, the search join and the validity rows', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'organization-command-'))
    try {
      const { path: ledger, ran } = await designSearch(dir)
      const file = async (name: string, value: unknown) => {
        const path = join(dir, name)
        await writeFile(path, JSON.stringify(value))
        return path
      }
      const { record: lone } = await sessionRecord()
      const out: string[] = []
      const err: string[] = []
      const code = await runSupervisorRunCommand(
        [
          'organization',
          `one=${TEAM_OF_ONE}`,
          `four=${TEAM_OF_FOUR}`,
          ...[...ran].map(([runId, runDir]) => `${runId}=${runDir}`),
          '--sessions',
          `claude-code:${SESSION}`,
          '--rollouts',
          TREE_ROWS,
          '--spans',
          `trace=${SPANS}`,
          '--design',
          await file('design.json', { invariants: TEAM }),
          '--observations',
          await file('observations.json', [
            { arm: 'lone', pairKey: 'p1', pass: true, runRecordId: lone.runRecordId },
            { arm: 'team', pairKey: 'p1', pass: false, runRecordId: 'four' },
            { arm: 'team', pairKey: 'p2', pass: true, runRecordId: 'one' },
          ]),
          '--assignments',
          await file(
            'assignments.json',
            ['lone', 'team'].flatMap((arm) =>
              ['p1', 'p2', 'p3'].map((pairKey) => ({ arm, pairKey })),
            ),
          ),
          '--baseline',
          'lone',
          '--treatment',
          'team',
          '--search',
          ledger,
          '--validity-plan',
          await file('plan.json', {
            id: 'organization-features',
            cut: 0,
            level: 0.05,
            outcomes: [{ id: 'solved', direction: 'higher-is-better', kind: 'binary' }],
          }),
        ],
        { stdout: (text) => out.push(text), stderr: (text) => err.push(text) },
      )
      expect(err).toEqual([])
      const report = JSON.parse(out.join('')) as OrganizationReport
      expect(report.errors).toEqual([])
      expect(code).toBe(0)

      const record = (id: string) => report.records.find((row) => row.runRecordId === id)!
      expect(record(lone.runRecordId).features.values).toMatchObject({ members: 1, depth: 0 })
      expect(record('four').features.values).toMatchObject({ members: 5, 'fan-out.root': 4 })
      expect(record('four').formation!.formed).toBe(true)
      expect(record('one').formation!.formed).toBe(false)
      expect(record('trace').features.values.members).toBeGreaterThanOrEqual(1)
      expect(
        report.records
          .filter((row) => row.features.source === 'rollouts')
          .map((row) => row.features.values.members),
      ).toContain(53)

      expect(report.populations).toMatchObject({ primary: 'as-assigned', secondary: 'as-formed' })
      const team = report.populations!.readings.find((reading) => reading.arm === 'team')!
      expect(team.asAssigned).toMatchObject({ n: 3, passed: 1, failed: 1, missingOutcomes: 1 })
      expect(team.formationRate).toMatchObject({ assigned: 3, formed: 1, notFormed: 1, unknown: 1 })
      expect(team.asFormed).toMatchObject({ n: 1, passed: 0, failed: 1 })

      expect(report.search!.coverage).toBeGreaterThan(0)
      expect(report.search!.gaps).toEqual([])
      expect(report.search!.nodes.filter((node) => node.declared)).toHaveLength(2)
      expect(report.validity!.plan.plan.measures.length).toBeGreaterThan(20)
      expect(report.validity!.changes.length).toBe(
        report.records.length - report.validity!.skipped.length,
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('refuses a call with no source and reports a source it cannot read', async () => {
    const err: string[] = []
    const io = { stdout: () => undefined, stderr: (text: string) => err.push(text) }
    expect(await runSupervisorRunCommand(['organization'], io)).toBe(2)
    expect(err.join('')).toContain('no sources given')
    const out: string[] = []
    const code = await runSupervisorRunCommand(
      ['organization', '--spans', join(FIXTURES, 'no-such-trace.jsonl')],
      { stdout: (text) => out.push(text), stderr: () => undefined },
    )
    expect(code).toBe(1)
    expect((JSON.parse(out.join('')) as OrganizationReport).errors).toHaveLength(1)
  })
})
