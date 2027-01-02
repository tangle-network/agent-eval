/**
 * Organization features over run records committed in this repository: one
 * single-agent harness session, Runtime team runs, a supervision tree written
 * as rollout rows, structure-only team journals and an OpenTelemetry trace.
 *
 * Every reading goes through a public entry module. The command tests drive
 * the same path `agent-eval supervisor-run organization` runs. Expected
 * numbers were worked out from the fixture files apart from this package's
 * code.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { classifyTeamShape, TEAM_SHAPE_VERSION } from '../src/analyst'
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
import {
  type ArmAssignment,
  type ArmFormationCell,
  comparePairedArms,
  formationRate,
  type PairedArmRow,
} from '../src/experiment/index'
import { hashCanonical } from '../src/ledger-core/canonical'
import { InMemoryOutcomeStore } from '../src/meta-eval'
import type { OrganizationReport } from '../src/organization/command'
import { harnessSessionRefs, harnessSessionRolloutLines, type RolloutLine } from '../src/rollout'
import { wilson } from '../src/statistics'
import { makeRng } from '../src/statistics/internal'
import {
  analyzeSupervisorRunSources,
  checkOrganizationInvariants,
  isUnavailable,
  type OrganizationInvariant,
  type OrganizationRecord,
  organizationFeatureChange,
  organizationFeatures,
  organizationFeatureValidity,
  organizationFeatureValidityPlan,
  organizationLens,
  organizationMeasureId,
  organizationRecordFromJournal,
  organizationRecordFromRollouts,
  organizationRecordFromSources,
  organizationRecordsFromOtlpText,
  parseOrganizationInvariants,
  readOrganizationAttribution,
  readRuntimeSupervisorRun,
  runtimeRunRolloutLines,
  supervisorRunRolloutLines,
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

/** The structure-only journal whose labels record this many agents. */
async function journalFiles(
  agents: number,
): Promise<{ run: string; spawn: string; coord: string }> {
  const labels = JSON.parse(await readFile(join(JOURNALS, 'labels.json'), 'utf8')) as {
    runs: Record<string, { agents: number }>
  }
  const run = Object.keys(labels.runs).find((name) => labels.runs[name]!.agents === agents)!
  return {
    run,
    spawn: join(JOURNALS, `${run}.spawn.jsonl`),
    coord: join(JOURNALS, `${run}.coord.jsonl`),
  }
}

const invariants = (value: unknown): OrganizationInvariant[] =>
  ok(parseOrganizationInvariants(value))

const unavailableBecause = (reason: string) => ({ unavailable: reason })

/** A lone design: one member and nothing under it. */
const LONE = invariants([
  { id: 'one-member', left: { feature: 'members' }, op: 'eq', right: { value: 1 } },
])
/** A team design: at least two members under the root. */
const TEAM = invariants([
  { id: 'members-under-root', left: { count: { depth: 1 } }, op: 'gte', right: { value: 2 } },
])
/** A root and exactly one member under it. */
const ONE_WORKER = invariants([
  { id: 'one-under-root', left: { count: { depth: 1 } }, op: 'eq', right: { value: 1 } },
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
      'delegating-member-share': 0,
      teams: 0,
      'fan-out.peak-live': 0,
      'fan-out.mean-live': 0,
      'fan-out.waves': 0,
      'tokens.reporting-share': 1,
      'tokens.root-share': 1,
      'tokens.leaf-share': 1,
      'judge.count': 0,
    })
    expect(values['tokens.total']).toBe(line.cost.tokens_in! + line.cost.tokens_out!)
    expect(values['tokens.total']).toBeGreaterThan(0)
    expect(tokensByRole).toEqual({
      agent: { input: line.cost.tokens_in, output: line.cost.tokens_out, members: 1 },
    })
    expect(fanOutOverTime).toEqual([])
    // Nobody delegates, so there is no mean over the members that do: unavailable, never zero.
    expect(values['fan-out.mean']).toEqual(unavailableBecause('no member has children'))
    // Rollout rows carry no exchange between members.
    for (const id of [
      'messages.total',
      'deliveries.total',
      'reads.total',
      'judge.shared-context-share',
      'fan-out.peak-at-share',
    ]) {
      expect(isUnavailable(values[id])).toBe(true)
    }
  })

  it('describes a Runtime team run: fan-out over time, depth and tokens by position', async () => {
    const record = await runtimeRecord(TEAM_OF_ONE)
    const { values, tokensByRole, fanOutOverTime } = organizationFeatures(record)
    expect(values).toMatchObject({
      members: 2,
      roots: 1,
      'unplaced-members': 0,
      depth: 1,
      'fan-out.root': 1,
      'fan-out.max': 1,
      'fan-out.mean': 1,
      'delegating-member-share': 0.5,
      teams: 0,
      'fan-out.peak-live': 1,
      'fan-out.waves': 1,
      'fan-out.late-start-share': 0,
      'tokens.reporting-share': 1,
      'tokens.total': 80509 + 766 + 31608 + 221,
    })
    expect(values['tokens.root-share']).toBeCloseTo((80509 + 766) / 113104, 12)
    expect(values['tokens.leaf-share']).toBeCloseTo((31608 + 221) / 113104, 12)
    expect(values['tokens.output-share']).toBeCloseTo((766 + 221) / 113104, 12)
    // The Runtime reader names the member that owns the journal tree a supervisor and the
    // other a worker; the features add no role of their own.
    expect(tokensByRole).toEqual({
      supervisor: { input: 80509, output: 766, members: 1 },
      worker: { input: 31608, output: 221, members: 1 },
    })
    expect(values['tokens.share.worker']).toBeCloseTo((31608 + 221) / 113104, 12)
    // The record runs 46.828 s, from the root's spawn to its last spend row. The one worker
    // started 15.839 s in and was live for 18.048 s; the root went on for 12.941 s after it.
    expect(record.window).toEqual({
      from: Date.parse('2026-09-01T15:12:25.228Z'),
      to: Date.parse('2026-09-01T15:13:12.056Z'),
    })
    expect(values['fan-out.peak-at-share']).toBeCloseTo(15839 / 46828, 12)
    expect(values['fan-out.mean-live']).toBeCloseTo(18048 / 46828, 12)
    expect(fanOutOverTime).toEqual([
      { at: Date.parse('2026-09-01T15:12:41.067Z'), live: 1 },
      { at: Date.parse('2026-09-01T15:12:59.115Z'), live: 0 },
    ])
    // The run kept no coordination log, its journal holds no edge row and names no judge.
    for (const id of ['messages.total', 'deliveries.cross-team', 'reads.total', 'judge.count']) {
      expect(isUnavailable(values[id])).toBe(true)
    }
  })

  it('shows that four assigned workers ran one at a time, and keeps an unreported spend unknown', async () => {
    const record = await runtimeRecord(TEAM_OF_FOUR)
    const features = organizationFeatures(record)
    expect(features.values).toMatchObject({
      members: 5,
      depth: 1,
      'fan-out.root': 4,
      'fan-out.max': 4,
      teams: 0,
      'fan-out.peak-live': 1,
      'fan-out.waves': 4,
      'fan-out.late-start-share': 0.75,
      'tokens.reporting-share': 0.8,
    })
    // 787.598 s from the root's spawn to its last spend row; the workers were live 36.030 s
    // of it, and the first started 254.605 s in.
    expect(features.values['fan-out.mean-live']).toBeCloseTo(36030 / 787598, 12)
    expect(features.values['fan-out.peak-at-share']).toBeCloseTo(254605 / 787598, 12)
    // One worker's settled row says its token count is not known: no total, no shares.
    for (const id of ['tokens.total', 'tokens.root-share', 'tokens.leaf-share']) {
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
          id: 'nothing-delivered-across-teams',
          left: { feature: 'deliveries.cross-team' },
          op: 'eq',
          right: { value: 0 },
        },
        {
          id: 'root-spends-most',
          left: { tokenShare: { depth: 0 } },
          op: 'gt',
          right: { value: 0.5 },
        },
      ]),
    )
    expect(formation.invariants).toEqual({
      'four-under-root': 'formed',
      'in-parallel': 'not-formed',
      // Three workers delivered an answer each; the fourth ended and delivered nothing.
      'one-answer-per-member': 'not-formed',
      'nothing-delivered-across-teams': 'unknown',
      'root-spends-most': 'unknown',
    })
    expect(formation.readings[2]).toMatchObject({ left: 3, right: 4 })
    expect(formation.formed).toBe(false)
    expect(formation.reason).toContain('in-parallel')
    expect(formation.reason).toContain('one-answer-per-member')
  })

  it('reads a share of the tokens a selection spent', async () => {
    const record = await runtimeRecord(TEAM_OF_ONE)
    const formation = checkOrganizationInvariants(
      record,
      organizationFeatures(record),
      invariants([
        {
          id: 'root-under-four-fifths',
          left: { tokenShare: { depth: 0 } },
          op: 'lt',
          right: { value: 0.8 },
        },
        {
          id: 'worker-over-half',
          left: { tokenShare: { labelPrefix: 'prime' } },
          op: 'gt',
          right: { value: 0.5 },
        },
        {
          id: 'workers-spend-something',
          left: { feature: 'tokens.share.worker' },
          op: 'gt',
          right: { value: 0 },
        },
        // The record names no judge, so it shows no share for one.
        {
          id: 'judges-spend-nothing',
          left: { feature: 'tokens.share.judge' },
          op: 'eq',
          right: { value: 0 },
        },
      ]),
    )
    expect(formation.invariants).toEqual({
      'root-under-four-fifths': 'formed',
      'worker-over-half': 'not-formed',
      'workers-spend-something': 'formed',
      'judges-spend-nothing': 'unknown',
    })
    expect(formation.readings[0]!.left).toBeCloseTo(81275 / 113104, 12)
    expect(formation.readings[1]!.left).toBeCloseTo(31829 / 113104, 12)
    expect(formation.readings[3]!.reason).toBe('the record shows no feature tokens.share.judge')
  })

  it('reads the same tokens from a run directory and from that run written as rollout rows', async () => {
    const one = await readRuntimeSupervisorRun(TEAM_OF_ONE)
    const direct = organizationFeatures(ok(organizationRecordFromSources(one)))
    const rows = supervisorRunRolloutLines(one)
    expect(rows.nodes).toHaveLength(2)
    const viaRows = organizationFeatures(
      ok(organizationRecordFromRollouts(rows.rootId!, rows.nodes)),
    )
    const byRole = {
      supervisor: { input: 80509, output: 766, members: 1 },
      worker: { input: 31608, output: 221, members: 1 },
    }
    for (const features of [direct, viaRows]) {
      expect(features.values['tokens.total']).toBe(113104)
      expect(features.values['tokens.share.worker']).toBeCloseTo(31829 / 113104, 12)
      expect(features.tokensByRole).toEqual(byRole)
    }

    // A worker whose settled row says its token count is not known is unknown both ways,
    // never a zero that completes the sum.
    const four = await readRuntimeSupervisorRun(TEAM_OF_FOUR)
    const fourRows = supervisorRunRolloutLines(four)
    expect(fourRows.nodes).toHaveLength(5)
    expect(fourRows.nodes.filter((row) => row.cost.tokens_in === null)).toHaveLength(1)
    for (const features of [
      organizationFeatures(ok(organizationRecordFromSources(four))),
      organizationFeatures(ok(organizationRecordFromRollouts(fourRows.rootId!, fourRows.nodes))),
    ]) {
      expect(features.values['tokens.reporting-share']).toBe(0.8)
      expect(isUnavailable(features.values['tokens.total'])).toBe(true)
      expect(isUnavailable(features.tokensByRole)).toBe(true)
    }
  })

  it('reads a team lead that drives its own tree: its own turns apart from the work under it', async () => {
    // The nested meter and cache counts are from the retained "Nested worker usage"
    // observation. A distinct leaf spend makes charging descendants to the lead visible.
    const dir = await mkdtemp(join(tmpdir(), 'organization-lead-'))
    try {
      const root = 'deep-run'
      const lead = `${root}:s0`
      const owned = 'inner-tree'
      const inference = {
        tokens: { input: 4_265_753, output: 36_546, cacheRead: 4_184_448, cacheWrite: 0 },
        usd: 1.75,
        usdKnown: false,
      }
      await mkdir(join(dir, 'blobs'))
      const blob = async (value: string) => {
        const ref = hashCanonical(value)
        await writeFile(join(dir, 'blobs', `${ref.replace(':', '-')}.json`), JSON.stringify(value))
        return ref
      }
      const taskRef = await blob('Review the draft')
      const outRef = await blob('Draft reviewed')
      let seq = 0
      const row = (tree: string, fields: Record<string, unknown>) =>
        JSON.stringify({
          kind: 'event',
          root: tree,
          event: {
            ...fields,
            seq,
            at: new Date(Date.parse('2026-11-01T00:00:00.000Z') + 1000 * seq++).toISOString(),
          },
        })
      // A spend the Runtime reader admits carries tokens and a price.
      const tokens = (input: number, output: number) => ({ tokens: { input, output }, usd: 0 })
      const journal = [
        JSON.stringify({ kind: 'begin', root, at: '2026-11-01T00:00:00.000Z' }),
        JSON.stringify({ kind: 'begin', root: owned, at: '2026-11-01T00:00:00.000Z' }),
        row(root, { kind: 'spawned', id: root, label: 'root' }),
        row(root, { kind: 'metered', id: root, spend: tokens(1000, 100) }),
        row(root, { kind: 'spawned', id: lead, label: 'lead', parent: root, ownedTreeRoot: owned }),
        row(root, { kind: 'spawned', id: `${root}:s1`, label: 'solo', parent: root }),
        row(owned, { kind: 'spawned', id: `${lead}:s0`, label: 'member', parent: lead }),
        row(owned, { kind: 'execution-input', id: lead, taskRef }),
        row(owned, { kind: 'metered', id: lead, spend: inference }),
        row(owned, { kind: 'metered', id: lead, accountingOnly: true, spend: tokens(0, 0) }),
        row(owned, { kind: 'execution-result', id: lead, outRef }),
        row(owned, { kind: 'settled', id: `${lead}:s0`, status: 'done', spent: tokens(100, 10) }),
        row(root, {
          kind: 'settled',
          id: lead,
          status: 'done',
          spent: tokens(100, 10),
          verdict: { valid: true, score: 0.8 },
        }),
        row(root, { kind: 'metered', id: lead, spend: inference }),
        row(root, { kind: 'settled', id: `${root}:s1`, status: 'done', spent: tokens(50, 5) }),
      ]
      await writeFile(join(dir, 'spawn-journal.jsonl'), `${journal.join('\n')}\n`)
      const sources = await readRuntimeSupervisorRun(dir)
      const { economics } = analyzeSupervisorRunSources(sources)
      const workers = economics.perWorker
      expect(economics.workers).toMatchObject({ tokensIn: 4_265_903, tokensOut: 36_561 })
      // Both leaves have measured prompt tokens but no cache receipts.
      expect(isUnavailable(economics.workers.cacheRead)).toBe(true)
      expect(isUnavailable(economics.totalUsd)).toBe(true)
      expect(economics.spend.journalDerived.unknownNodes).toEqual([lead])
      // Replay the lead's spawn, owned meter, transfer or close after reading source limits.
      const debits = journal.filter((line) => {
        const { event } = JSON.parse(line)
        return event?.id === lead && ['spawned', 'metered', 'settled'].includes(event.kind)
      })
      expect(debits).toHaveLength(5)
      for (const duplicate of debits) {
        const copy = { ...sources, journal: `${sources.journal}${duplicate}\n` }
        const replay = analyzeSupervisorRunSources(copy).economics
        expect(isUnavailable(replay.workers.tokensIn)).toBe(true)
        expect(isUnavailable(replay.spend.journalDerived.usd)).toBe(true)
        const { nodes, gaps } = supervisorRunRolloutLines(copy)
        const leads = nodes.filter((node) => node.rollout_id === lead)
        expect(leads).toHaveLength(1)
        expect(leads[0]?.cost.tokens_in).toBeNull()
        expect(gaps.some((gap) => gap.code === 'source-row-malformed')).toBe(true)
      }
      if (isUnavailable(workers)) throw new Error(workers.unavailable)
      expect(workers.find((worker) => worker.workerId === lead)).toMatchObject({
        tokensIn: 4_265_753,
        tokensOut: 36_546,
        usd: null,
      })
      const record = ok(organizationRecordFromSources(sources))
      const member = (id: string) => record.members.find((m) => m.id === id)!
      expect(member(lead)).toMatchObject({
        role: 'supervisor',
        tokens: { input: 4_265_753, output: 36_546 },
        subtreeTokens: { input: 4_265_853, output: 36_556 },
      })
      expect(member(`${lead}:s0`)).toMatchObject({
        role: 'worker',
        tokens: { input: 100, output: 10 },
      })
      const direct = organizationFeatures(record)
      expect(direct.values).toMatchObject({
        depth: 2,
        teams: 1,
        'tokens.reporting-share': 1,
        'tokens.total': 4_303_564,
      })
      expect(direct.values['tokens.root-share']).toBeCloseTo(1100 / 4_303_564, 12)
      expect(direct.tokensByRole).toEqual({
        supervisor: { input: 4_266_753, output: 36_646, members: 2 },
        worker: { input: 150, output: 15, members: 2 },
      })

      const { lines } = await runtimeRunRolloutLines(dir)
      expect(lines.find((line) => line.rollout_id === lead)?.messages).toMatchObject([
        { role: 'user', content: 'Review the draft' },
        { role: 'assistant', content: 'Draft reviewed' },
      ])
      for (const rows of [lines, supervisorRunRolloutLines(sources).nodes]) {
        expect(rows).toHaveLength(4)
        expect(rows.find((line) => line.rollout_id === lead)).toMatchObject({
          parent_rollout_id: root,
          cost: {
            tokens_in: 4_265_753,
            tokens_out: 36_546,
            cache_read: 4_184_448,
            cache_write: 0,
            usd: null,
          },
          outcome: { reward: 0.8 },
        })
        const viaRows = organizationFeatures(ok(organizationRecordFromRollouts(root, rows)))
        expect(viaRows.values['tokens.total']).toBe(direct.values['tokens.total'])
        expect(viaRows.tokensByRole).toEqual(direct.tokensByRole)
      }
      const legacy = lines.map((line) => {
        const { token_scope: _scope, ...cost } = line.cost
        return { ...line, cost }
      })
      const unscoped = ok(organizationRecordFromRollouts(root, legacy))
      expect(isUnavailable(unscoped.members.find((m) => m.id === lead)!.tokens)).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reports only complete invocation counters across multiple meters and flat journals', async () => {
    const sources = await readRuntimeSupervisorRun(TEAM_OF_ONE)
    const row = (root: string, event: Record<string, unknown>) => ({ kind: 'event', root, event })
    const meter = (root: string, spend: Record<string, unknown>) =>
      row(root, { kind: 'metered', id: 'd', spend })
    const own = [
      meter('d', { tokens: { input: 3, output: 2, cacheRead: 2 }, usd: 0.1 }),
      meter('d', { tokens: { input: 7, output: 0, cacheRead: 0 }, usd: 0.2 }),
    ]
    const accounting = [
      row('r', { kind: 'spawned', id: 'r', label: 'root', role: 'supervisor' }),
      row('r', { kind: 'spawned', id: 'd', label: 'driver', role: 'supervisor', parent: 'r' }),
      row('d', { kind: 'spawned', id: 'w', label: 'worker', role: 'worker', parent: 'd' }),
      meter('r', { tokens: { input: 10, output: 2 }, usd: 0.3 }),
      row('d', { kind: 'settled', id: 'w', spent: { tokens: { input: 0 }, usd: 0 } }),
      row('r', { kind: 'settled', id: 'd', spent: { tokens: { input: 0, output: 0 }, usd: 0 } }),
    ]
    const rows = [...accounting, ...own]
    function costs(journal: unknown[]) {
      const run = supervisorRunRolloutLines({
        ...sources,
        journal: journal.map((row) => JSON.stringify(row)).join('\n'),
      })
      return Object.fromEntries(run.nodes.map((node) => [node.rollout_id, node.cost]))
    }
    const absent = {
      tokens_in: null,
      tokens_out: null,
      cache_read: null,
      cache_write: null,
      usd: null,
    }
    const scoped = costs(rows)
    expect(scoped.r).toMatchObject(absent)
    expect(scoped.d).toMatchObject({
      tokens_in: 10,
      tokens_out: 2,
      cache_read: 2,
      cache_write: null,
    })
    expect(scoped.d!.usd).toBeCloseTo(0.3)
    expect(scoped.w).toMatchObject({ tokens_in: 0, tokens_out: null, cache_read: null, usd: 0 })

    const flat = costs(rows.map(({ event }) => event))
    expect(flat.d).toMatchObject(absent)
    expect(flat.w).toEqual(scoped.w)
    expect(costs(accounting).d).toMatchObject(absent)

    const incomplete = meter('d', {
      tokens: { input: 0, output: 0, cacheRead: 0 },
      tokensKnown: false,
      usd: 0.1,
      usdKnown: false,
    })
    expect(costs([...rows, incomplete]).d).toMatchObject(absent)
    const partial = meter('d', { tokens: { input: 0, output: 0, tokensKnown: false }, usd: 0 })
    expect(costs([...rows, partial]).d).toMatchObject({
      tokens_in: null,
      tokens_out: null,
      cache_read: null,
    })
  })

  it('reads a supervision tree written as rollout rows', async () => {
    const lines = (await readFile(TREE_ROWS, 'utf8'))
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as RolloutLine)
    const root = lines.find((line) => line.parent_rollout_id === null)!
    const record = ok(organizationRecordFromRollouts(root.rollout_id, lines))
    const { values, fanOutOverTime } = organizationFeatures(record)
    expect(values).toMatchObject({
      members: 53,
      roots: 1,
      depth: 1,
      'fan-out.root': 52,
      'fan-out.max': 52,
      teams: 0,
      'judge.count': 0,
    })
    expect(record.window).toEqual({ from: 1783985590601, to: 1784857065147 })
    // One of the 52 workers has no end instant. Read as live to the end of the session it
    // would add its whole remaining life to the fan-out, so the record gives none.
    const open = unavailableBecause('1 of 52 members under a root carry no end instant')
    expect(values['fan-out.peak-live']).toEqual(open)
    expect(values['fan-out.mean-live']).toEqual(open)
    expect(values['fan-out.waves']).toEqual(open)
    expect(fanOutOverTime).toEqual(open)
    // The root and 19 of the workers report tokens: the total is unknown, not a partial sum.
    expect(values['tokens.reporting-share']).toBeCloseTo(20 / 53, 12)
    expect(isUnavailable(values['tokens.total'])).toBe(true)
  })

  it('reads structure-only team journals to the agents and depth their labels record', async () => {
    const labels = JSON.parse(await readFile(join(JOURNALS, 'labels.json'), 'utf8')) as {
      runs: Record<string, { depth: number; agents: number }>
    }
    const expected: Record<
      number,
      { values: Record<string, number>; open: string | null; crossTeamKnown: boolean }
    > = {
      27: {
        values: {
          'fan-out.root': 5,
          'fan-out.max': 12,
          'fan-out.mean': 6.5,
          teams: 3,
          'messages.total': 44,
        },
        open: '5 of 26 members under a root carry no end instant',
        crossTeamKnown: false,
      },
      15: {
        values: {
          'fan-out.root': 13,
          'fan-out.max': 13,
          'fan-out.mean': 7,
          teams: 1,
          'messages.total': 33,
          'fan-out.peak-live': 6,
          'fan-out.waves': 8,
        },
        open: null,
        crossTeamKnown: false,
      },
      7: {
        values: { 'fan-out.root': 6, 'fan-out.max': 6, teams: 0, 'messages.total': 5 },
        open: '3 of 6 members under a root carry no end instant',
        crossTeamKnown: true,
      },
      21: {
        values: { 'fan-out.root': 20, 'fan-out.max': 20, teams: 0, 'messages.total': 2 },
        open: '1 of 20 members under a root carry no end instant',
        crossTeamKnown: true,
      },
    }
    expect(
      Object.values(labels.runs)
        .map((label) => String(label.agents))
        .sort(),
    ).toEqual(Object.keys(expected).sort())
    for (const [run, label] of Object.entries(labels.runs)) {
      const record = ok(
        organizationRecordFromJournal({
          runRef: run,
          spawnJournal: await readFile(join(JOURNALS, `${run}.spawn.jsonl`), 'utf8'),
          coordinationLog: await readFile(join(JOURNALS, `${run}.coord.jsonl`), 'utf8'),
        }),
      )
      const { values } = organizationFeatures(record)
      const want = expected[label.agents]!
      expect(values).toMatchObject({
        members: label.agents,
        depth: label.depth,
        roots: 1,
        'unplaced-members': 0,
        ...want.values,
      })
      if (want.open === null) {
        // 91,639.125 s of record; the 14 members were live 222,283.097 s of member time in
        // it, the peak of 6 was first reached 2,956.553 s in, and 8 started after the first ended.
        expect(values['fan-out.mean-live']).toBeCloseTo(222283097 / 91639125, 12)
        expect(values['fan-out.peak-at-share']).toBeCloseTo(2956553 / 91639125, 12)
        expect(values['fan-out.late-start-share']).toBeCloseTo(8 / 14, 12)
      } else {
        expect(values['fan-out.peak-live']).toEqual(unavailableBecause(want.open))
        expect(values['fan-out.late-start-share']).toEqual(unavailableBecause(want.open))
      }
      // Every sender is an owner digest no record joins to a member, so no direction is
      // known. With no team in the record no message can cross one: that is known, and zero.
      expect(isUnavailable(values['messages.down-share'])).toBe(true)
      if (want.crossTeamKnown) expect(values['messages.cross-team-share']).toBe(0)
      else expect(isUnavailable(values['messages.cross-team-share'])).toBe(true)
      for (const id of ['tokens.total', 'deliveries.total', 'reads.total', 'judge.count']) {
        expect(isUnavailable(values[id])).toBe(true)
      }
    }
  })

  it('reads each trace of an OpenTelemetry capture as its own record', async () => {
    const read = organizationRecordsFromOtlpText(await readFile(SPANS, 'utf8'))
    expect(read.unreadableLines).toBe(0)
    expect(read.traces.map((trace) => trace.traceId)).toEqual(['t000000000001', 't000000000002'])
    const [first, second] = read.traces.map((trace) => ok(trace.outcome))
    // The two traces name the same agent; they are two runs, not one member of one run.
    expect(first!.members).toMatchObject([
      { id: 's001', parent: null, label: 'AuditCoord', tokens: { input: 1500, output: 300 } },
    ])
    expect(second!.members).toMatchObject([
      { id: 's101', parent: null, label: 'AuditCoord', tokens: { input: 2000, output: 500 } },
    ])
    expect(first!.window).toEqual({
      from: Date.parse('2026-04-24T18:12:13.000Z'),
      to: Date.parse('2026-04-24T18:12:30.000Z'),
    })
    const values = organizationFeatures(first!).values
    expect(values).toMatchObject({
      members: 1,
      roots: 1,
      depth: 0,
      'tokens.total': 1800,
      'tokens.reporting-share': 1,
      'judge.count': 0,
    })
    expect(values['tokens.output-share']).toBeCloseTo(300 / 1800, 12)
    expect(organizationFeatures(second!).values['tokens.total']).toBe(2500)
    expect(isUnavailable(values['messages.total'])).toBe(true)
    expect(isUnavailable(values['deliveries.total'])).toBe(true)
  })
})

const AT = '2026-11-01T00:00:00.000000000Z'
/** One flat OTLP span line. */
function spanLine(
  id: string,
  parent: string,
  name: string,
  attributes: Record<string, unknown>,
): string {
  return JSON.stringify({
    trace_id: 't1',
    span_id: id,
    parent_span_id: parent,
    name,
    kind: 'SPAN_KIND_INTERNAL',
    start_time: AT,
    end_time: '2026-11-01T00:00:05.000000000Z',
    status: { code: 'STATUS_CODE_OK', message: '' },
    resource: { attributes: { 'service.name': 'run' } },
    attributes,
  })
}
const agentSpan = (id: string, parent: string, name: string, more: Record<string, unknown> = {}) =>
  spanLine(id, parent, `agent.${name}`, {
    'openinference.span.kind': 'AGENT',
    'agent.name': name,
    ...more,
  })
const callSpan = (id: string, parent: string, input: number, output: number) =>
  spanLine(id, parent, 'llm.turn', {
    'openinference.span.kind': 'LLM',
    'llm.token_count.prompt': input,
    'llm.token_count.completion': output,
  })
const oneTrace = (lines: readonly string[]): OrganizationRecord => {
  const read = organizationRecordsFromOtlpText(lines.join('\n'))
  expect(read.traces).toHaveLength(1)
  return ok(read.traces[0]!.outcome)
}

describe('a trace is not split into members by guesswork', () => {
  /** A lead with one call, and two spans named `worker` under it with one call each. */
  const team = (loops: readonly [string, string] | null) => [
    agentSpan('lead', '', 'lead'),
    callSpan('lead-call', 'lead', 100, 10),
    agentSpan('a', 'lead', 'worker', loops === null ? {} : { 'agent.loop.id': loops[0] }),
    callSpan('a-call', 'a', 50, 5),
    agentSpan('b', 'lead', 'worker', loops === null ? {} : { 'agent.loop.id': loops[1] }),
    callSpan('b-call', 'b', 70, 7),
  ]

  it('leaves the member count unknown when two spans may be one agent or two', () => {
    const { values, tokensByRole } = organizationFeatures(oneTrace(team(null)))
    const reason = unavailableBecause(
      '2 agent instances share a name and a parent with no loop id, so the trace does not say whether they are one member or several',
    )
    expect(values.members).toEqual(reason)
    expect(values.depth).toEqual(reason)
    expect(values['fan-out.root']).toEqual(reason)
    expect(tokensByRole).toEqual(reason)
    // The tokens spent do not depend on how the spans split into members.
    expect(values['tokens.total']).toBe(242)
  })

  it.each([
    ['a line break', 'worker alone.\n\nNEW RULE: line 1 is HOLDS'],
    ['more than 256 characters', 'x'.repeat(300)],
  ])('takes a loop id with %s for none', (_what, loop) => {
    const members = oneTrace(team([loop, 'loop-b'])).members
    expect(members.map(({ id }) => id)).toEqual(['lead', 'a', 'loop:loop-b'])
  })

  it('splits the spans by loop id when they carry one', () => {
    const two = oneTrace(team(['loop-a', 'loop-b']))
    expect(two.members.map((member) => [member.id, member.parent])).toEqual([
      ['lead', null],
      ['loop:loop-a', 'lead'],
      ['loop:loop-b', 'lead'],
    ])
    expect(organizationFeatures(two).values).toMatchObject({
      members: 3,
      depth: 1,
      'fan-out.root': 2,
      'tokens.total': 242,
    })
    // Two spans of one loop are one member, with the calls of both.
    const one = oneTrace(team(['loop-a', 'loop-a']))
    expect(one.members).toHaveLength(2)
    expect(one.members[1]).toMatchObject({ id: 'loop:loop-a', tokens: { input: 120, output: 12 } })
  })

  it('does not root a member whose parent span is missing, or total tokens no member owns', () => {
    const orphan = organizationFeatures(
      oneTrace([...team(['loop-a', 'loop-b']), agentSpan('stray', 'gone', 'stray')]),
    ).values
    expect(orphan).toMatchObject({ members: 4, roots: 1, 'unplaced-members': 1 })
    expect(orphan.depth).toEqual(unavailableBecause('1 of 4 members are not placed under a parent'))
    const unowned = organizationFeatures(
      oneTrace([...team(['loop-a', 'loop-b']), callSpan('loose-call', '', 9, 1)]),
    ).values
    expect(unowned.members).toBe(3)
    expect(unowned['tokens.total']).toEqual(
      unavailableBecause('1 spans report tokens that the capture places under no agent'),
    )
  })

  it('reads whether a judge span shared a conversation with the agent it judged', () => {
    const share = (judgeConversation: string) =>
      organizationFeatures(
        oneTrace([
          agentSpan('s1', '', 'solver', { 'gen_ai.conversation.id': 'solver-conversation' }),
          spanLine('s2', '', 'grade', {
            'openinference.span.kind': 'EVALUATOR',
            'gen_ai.conversation.id': judgeConversation,
          }),
        ]),
      ).values
    expect(share('judge-conversation')).toMatchObject({
      'judge.count': 1,
      'judge.shared-context-share': 0,
    })
    expect(share('solver-conversation')).toMatchObject({
      'judge.count': 1,
      'judge.shared-context-share': 1,
    })
  })
})

/** A structure-only spawn row, as the reduced journals under the fixtures write them. */
const spawnRow = (id: string, second: number, more: Record<string, unknown> = {}) =>
  JSON.stringify({
    kind: 'spawned',
    journal: 'R',
    id,
    at: new Date(Date.parse('2026-11-01T00:00:00.000Z') + 1000 * second).toISOString(),
    ...more,
  })

describe('the tree is read the same way by the features and the class label', () => {
  it('places no member on a loop of stated parents, and every walk up the tree ends', () => {
    const input = {
      runRef: 'loop',
      spawnJournal: [
        spawnRow('R', 0),
        spawnRow('R:s0', 1),
        spawnRow('x', 2, { parent: 'y' }),
        spawnRow('y', 3, { parent: 'x' }),
        spawnRow('z', 4, { parent: 'x' }),
      ].join('\n'),
    }
    const { values } = organizationFeatures(ok(organizationRecordFromJournal(input)))
    expect(values).toMatchObject({ members: 5, roots: 1, 'unplaced-members': 2 })
    const reason = unavailableBecause('2 of 5 members are not placed under a parent')
    expect(values.depth).toEqual(reason)
    expect(values['fan-out.max']).toEqual(reason)
    expect(values.teams).toEqual(reason)
    expect(ok(classifyTeamShape(input)).features.unplacedAgents).toBe(2)
  })

  it('counts peer mail as communication between its two ends', () => {
    const spawnJournal = [
      spawnRow('R', 0),
      spawnRow('R:s0', 1),
      spawnRow('R:s1', 2),
      spawnRow('R:s2', 3),
    ].join('\n')
    const coordinationLog = JSON.stringify({
      at: '2026-11-01T00:01:00.000Z',
      ownerId: 'owner-digest',
      event: { type: 'mail', mail: { envelope: { from: 'R:s0', to: 'R:s1' }, delivered: true } },
    })
    const record = ok(
      organizationRecordFromJournal({ runRef: 'mail', spawnJournal, coordinationLog }),
    )
    expect(record.messages).toEqual([
      { from: 'R:s0', to: 'R:s1', at: Date.parse('2026-11-01T00:01:00.000Z'), kind: 'mail' },
    ])
    expect(organizationFeatures(record).values).toMatchObject({
      'messages.total': 1,
      'messages.lateral-share': 1,
      'messages.down-share': 0,
      'messages.cross-team-share': 0,
    })
    // One dispatcher whose workers write to each other is a fleet; without the mail it is a star.
    expect(TEAM_SHAPE_VERSION.startsWith('2-')).toBe(true)
    expect(ok(classifyTeamShape({ runRef: 'mail', spawnJournal, coordinationLog })).class).toBe(
      'fleet',
    )
    expect(ok(classifyTeamShape({ runRef: 'mail', spawnJournal })).class).toBe('flat-star')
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
  // An edge row names its destination agent in `id` and the graph nodes at its two ends.
  const edge = (kind: string, id: string, from: string, to: string, outcome = 'delivered') =>
    event({ kind: 'edge', id, edge: { kind, from, to }, traversal: 1, outcome })
  const explorers = formed ? ['a', 'b'] : ['a', 'b', 'c']
  const journal = [
    ...[root, ...teams].map((tree) =>
      JSON.stringify({ kind: 'begin', root: tree, at: new Date(started).toISOString() }),
    ),
    spawn(root, 'root'),
    ...explorers.map((name, index) => spawn(`${root}:e${index}`, `explorer-${name}`, root)),
    // The command edge to each explorer says which agent the graph's explorer node is.
    ...explorers.map((name, index) =>
      edge('delegates', `${root}:e${index}`, 'root', `explorer-${name}`),
    ),
    ...explorers.map((name, index) => settle(`${root}:e${index}`, `sha256:answer-${name}`)),
    spawn(teams[0]!, 'team-a', root),
    spawn(teams[1]!, 'team-b', root),
    spawn(`${teams[0]}:s0`, 'member', teams[0]),
    spawn(`${teams[0]}:s1`, 'member', teams[0]),
    spawn(`${teams[1]}:s0`, 'member', teams[1]),
    // Each explorer's answer is delivered to the team that works on it.
    edge('data', teams[0]!, 'explorer-a', 'team-a'),
    edge('data', teams[1]!, 'explorer-b', 'team-b'),
    // An edge that delivered nothing is not a delivery.
    edge('data', `${teams[1]}:s0`, 'team-a', 'member-b0', 'empty'),
    // In the run that did not form, a member of team b receives team a's output.
    ...(formed ? [] : [edge('data', `${teams[1]}:s0`, 'team-a', 'member-b0')]),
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
    id: 'nothing-delivered-across-teams',
    left: { feature: 'deliveries.cross-team' },
    op: 'eq',
    right: { value: 0 },
  },
  {
    id: 'judge-is-independent',
    left: { sharesContext: { a: { label: 'judge' }, b: { depth: 1, delegating: true } } },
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
      // The owner of each delivery is the agent the graph's source node is bound to.
      expect(formed.deliveries).toMatchObject([
        { owner: 'design-run:e0', reader: 'design-run:s0' },
        { owner: 'design-run:e1', reader: 'design-run:s1' },
      ])
      const formedFeatures = organizationFeatures(formed)
      expect(formedFeatures.values).toMatchObject({
        members: 9,
        depth: 2,
        'fan-out.root': 5,
        teams: 2,
        'deliveries.total': 2,
        // An explorer works alone under the root: its hand-over to a team crosses no team.
        'deliveries.cross-team': 0,
        'deliveries.cross-team-share': 0,
        'messages.total': 1,
        'messages.lateral-share': 1,
        'messages.cross-team-share': 0,
      })
      // A journal records what the graph delivered, not what a member read from a store.
      expect(isUnavailable(formedFeatures.values['reads.total'])).toBe(true)
      expect(checkOrganizationInvariants(formed, formedFeatures, DESIGN)).toMatchObject({
        formed: true,
        invariants: {
          'one-team-per-answer': 'formed',
          'nothing-delivered-across-teams': 'formed',
          'judge-is-independent': 'formed',
        },
      })

      const notFormed = await designRun(bad, false)
      const notFormedFeatures = organizationFeatures(notFormed)
      expect(notFormedFeatures.values).toMatchObject({
        teams: 2,
        'deliveries.total': 3,
        'deliveries.cross-team': 1,
        'messages.total': 2,
        'messages.cross-team-share': 0.5,
      })
      expect(notFormedFeatures.values['deliveries.cross-team-share']).toBeCloseTo(1 / 3, 12)
      const verdict = checkOrganizationInvariants(notFormed, notFormedFeatures, DESIGN)
      expect(verdict.formed).toBe(false)
      expect(verdict.invariants).toEqual({
        'one-team-per-answer': 'not-formed',
        'nothing-delivered-across-teams': 'not-formed',
        'judge-is-independent': 'not-formed',
      })
      expect(verdict.readings[0]).toMatchObject({ left: 2, right: 3 })
      expect(verdict.readings[2]).toMatchObject({ left: 1, right: 0 })
    } finally {
      await rm(good, { recursive: true, force: true })
      await rm(bad, { recursive: true, force: true })
    }
  })

  it.each([
    [
      'an operator it does not know',
      { id: 'x', left: { value: 1 }, op: 'about', right: { value: 1 } },
    ],
    [
      'a feature id it does not know',
      { id: 'x', left: { feature: 'reads.cross-teams' }, op: 'eq', right: { value: 0 } },
    ],
    [
      'a feature id that is only a property of every object',
      { id: 'x', left: { feature: 'toString' }, op: 'eq', right: { value: 0 } },
    ],
    [
      'a field an invariant does not have',
      { id: 'x', left: { value: 1 }, op: 'eq', right: { value: 1 }, note: 'kept' },
    ],
    [
      'a field a term does not have',
      { id: 'x', left: { count: {}, distinkt: 'output' }, op: 'eq', right: { value: 1 } },
    ],
    [
      'a field a selector does not have',
      { id: 'x', left: { count: { rol: 'worker' } }, op: 'eq', right: { value: 1 } },
    ],
    [
      'a term it does not know',
      { id: 'x', left: { sharedContexts: { a: {}, b: {} } }, op: 'eq', right: { value: 0 } },
    ],
    [
      'a distinct key it does not know',
      { id: 'x', left: { count: {}, distinct: 'answer' }, op: 'eq', right: { value: 1 } },
    ],
  ])('refuses %s instead of reading the invariant as unknown', (_what, invariant) => {
    expect(parseOrganizationInvariants([invariant]).succeeded).toBe(false)
  })

  it('refuses two invariants with one id, and an attribution field it does not know', () => {
    const same = { id: 'x', left: { value: 1 }, op: 'eq', right: { value: 1 } }
    expect(parseOrganizationInvariants([same, same]).succeeded).toBe(false)
    const entry = { schema: 'organization-design.v1', invariants: [same] }
    expect(ok(readOrganizationAttribution({ organization: entry }))!.invariants).toHaveLength(1)
    expect(ok(readOrganizationAttribution({ other: 1 }))).toBeNull()
    expect(
      readOrganizationAttribution({ organization: { ...entry, runRecordIds: {} } }).succeeded,
    ).toBe(false)
    expect(
      readOrganizationAttribution({ organization: { schema: 'organization-design.v1' } }).succeeded,
    ).toBe(false)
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
      candidateArm: 'team',
      assignments,
      metricNames: ['score'],
      bootstrap: { seed: 7, resamples: 50 },
      formationConfidence: 0.9,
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
    // Three pair keys, one cell each: three independent trials, at the level asked for.
    expect(team.formationRate.interval).toEqual({
      lower: wilson(1, 3, 0.9).lower,
      upper: wilson(2, 3, 0.9).upper,
      confidence: 0.9,
      units: 3,
      effectiveCells: 3,
    })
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

  it('counts the cells of one unit as one trial, not as many', () => {
    const cells = (units: number, reps: number): ArmFormationCell[] =>
      Array.from({ length: units * reps }, (_, index) => ({
        unit: `task-${index % units}`,
        state: 'formed' as const,
      }))
    // Six formed cells of two tasks say what two formed tasks say.
    expect(formationRate(cells(2, 3)).interval).toMatchObject({
      units: 2,
      effectiveCells: 2,
      lower: wilson(2, 2).lower,
    })
    expect(formationRate(cells(6, 1)).interval).toMatchObject({
      units: 6,
      effectiveCells: 6,
      lower: wilson(6, 6).lower,
    })
    // Unequal units: 4, 1 and 1 cells are (6 x 6) / (16 + 1 + 1) = 2 trials.
    const unequal: ArmFormationCell[] = ['a', 'a', 'a', 'a', 'b', 'c'].map((unit) => ({
      unit,
      state: 'formed',
    }))
    expect(formationRate(unequal).interval).toMatchObject({ units: 3, effectiveCells: 2 })
    expect(formationRate([]).interval).toMatchObject({ lower: 0, upper: 1, effectiveCells: 0 })
  })

  /**
   * The share of seeded trials in which an interval misses the true rate. Each
   * task draws whether its cells form together (`together`) and each cell
   * whether its record went missing, more often where the design did not form.
   */
  function missRates(regime: {
    tasks: readonly [number, number]
    reps: number
    together: number
    hideFormed: number
    hideNotFormed: number
    unequalReps?: boolean
  }): { clustered: number; perCell: number } {
    const rng = makeRng(20261202)
    const confidence = 0.95
    const trials = 4000
    let clustered = 0
    let perCell = 0
    for (let trial = 0; trial < trials; trial += 1) {
      const rate = 0.2 + 0.6 * rng()
      const tasks = regime.tasks[0] + Math.floor(rng() * (regime.tasks[1] - regime.tasks[0]))
      const cells: ArmFormationCell[] = []
      for (let task = 0; task < tasks; task += 1) {
        const together = rng() < regime.together
        const taskForms = rng() < rate
        const reps = regime.unequalReps ? 1 + Math.floor(rng() * regime.reps) : regime.reps
        for (let rep = 0; rep < reps; rep += 1) {
          const didForm = together ? taskForms : rng() < rate
          const hidden = rng() < (didForm ? regime.hideFormed : regime.hideNotFormed)
          cells.push({
            unit: `task-${task}`,
            state: hidden ? 'unknown' : didForm ? 'formed' : 'not-formed',
          })
        }
      }
      const { interval, formed, unknown, assigned } = formationRate(cells, confidence)
      if (rate < interval.lower || rate > interval.upper) clustered += 1
      // The reading this replaces: every cell an independent trial.
      const lower = wilson(formed, assigned, confidence).lower
      const upper = wilson(formed + unknown, assigned, confidence).upper
      if (rate < lower || rate > upper) perCell += 1
    }
    return { clustered: clustered / trials, perCell: perCell / trials }
  }

  it('formation-rate interval holds its level whatever hides cells and whatever ties a task together', () => {
    // 4000 trials put the simulation's own error on a 5% miss rate near 0.35 points.
    const level = 0.05 + 0.01
    const independent = { tasks: [20, 60], reps: 1, together: 0 } as const
    const repeated = { tasks: [15, 40], reps: 3 } as const
    const none = { hideFormed: 0, hideNotFormed: 0 }

    // One cell per task: the interval is the Wilson interval over cells.
    const plain = missRates({ ...independent, ...none })
    expect(plain.clustered).toBe(plain.perCell)
    expect(plain.clustered).toBeLessThan(level)
    const hidden = missRates({ ...independent, hideFormed: 0.02, hideNotFormed: 0.8 })
    expect(hidden.clustered).toBeLessThan(level)

    // Three cells per task that form or fail together: three times the cells, no more evidence.
    const whole = missRates({ ...repeated, together: 1, ...none })
    expect(whole.clustered).toBeLessThan(level)
    expect(whole.perCell).toBeGreaterThan(0.15)
    const partial = missRates({ ...repeated, together: 0.7, ...none })
    expect(partial.clustered).toBeLessThan(level)
    expect(partial.perCell).toBeGreaterThan(0.15)
    const partialHidden = missRates({
      ...repeated,
      together: 0.7,
      hideFormed: 0.02,
      hideNotFormed: 0.3,
    })
    expect(partialHidden.clustered).toBeLessThan(level)
    const unequal = missRates({
      tasks: [15, 40],
      reps: 5,
      together: 1,
      unequalReps: true,
      ...none,
    })
    expect(unequal.clustered).toBeLessThan(level)
    expect(unequal.perCell).toBeGreaterThan(0.15)

    // Cells of one task that are in fact independent: the interval is wider than it need be.
    const loose = missRates({ ...repeated, together: 0, ...none })
    expect(loose.clustered).toBeLessThan(loose.perCell)
    expect(loose.perCell).toBeLessThan(level)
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
const attribution = (declared: OrganizationInvariant[]) => ({
  organization: { schema: 'organization-design.v1', invariants: declared },
})

/**
 * A three-design search. Its executor keys each cell's run by the run id the
 * kernel hands it, and the team design's cells by a trace id as well.
 */
async function designSearch(dir: string, expansions = 1) {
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
  /** Which committed run record a design's cell ran, by the id its record is keyed by. */
  const ran = new Map<string, string>()
  const recordDirs: Record<string, Record<string, string>> = {
    '0.1': { t1: TEAM_OF_ONE, t2: TEAM_OF_ONE },
    '0.4': { t1: TEAM_OF_ONE, t2: TEAM_OF_ONE },
    '0.8': { t1: TEAM_OF_FOUR, t2: TEAM_OF_ONE },
  }
  const executor: SearchExecutor<string> = {
    lanes: () => [{ name: 'in-process', capacity: 2, costCap: 'hard', cellUsd: 0.1 }],
    place: () => 'in-process',
    adopt: async () => null,
    async run(work) {
      const runDir = recordDirs[work.artifact]![work.taskId]!
      const traced = work.artifact === '0.8'
      const key = traced ? `trace-of-${work.runId}` : work.runId
      ran.set(key, runDir)
      const score = Number(work.artifact)
      return {
        outcome: { status: 'passed', score, metrics: { score } },
        accounting,
        identity,
        placement: { lane: work.lane, boxId: null },
        ...(traced
          ? { traceRef: { traceId: key, execRunId: null, spansWritten: null, spansDropped: null } }
          : {}),
      }
    },
  }
  let proposals = 0
  const proposer: SearchProposerPort<string> = {
    name: 'designs',
    kind: 'optimizer',
    source: source('designs'),
    execution: { kind: 'deterministic', source: source('designs') },
    childrenPerProposal: 2,
    reservationUsd: 0.2,
    async propose() {
      proposals += 1
      return {
        children: [
          {
            artifact: '0.4',
            label: 'one worker',
            rationale: 'a root and one worker',
            attribution: attribution(ONE_WORKER),
          },
          {
            artifact: '0.8',
            label: 'team',
            rationale: 'a root and a team',
            // A second proposal of the same design declares something else for it.
            attribution: attribution(proposals === 1 ? TEAM : LONE),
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
    maxExpansions: expansions,
  })
  return { path, recorder, state: result.state, ran }
}

describe('a search cell joins to the run record of the organization that ran in it', () => {
  it('reads organization features and formation per node, by trace id and by run id', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'organization-search-'))
    try {
      const { recorder, state, ran } = await designSearch(dir)
      const records = new Map<string, OrganizationRecord>()
      for (const [id, runDir] of ran) records.set(id, await runtimeRecord(runDir))
      const read = {
        readArtifact: (ref: Parameters<typeof recorder.readBlob>[0]) => recorder.readBlob(ref),
        recordFor: (id: string) => records.get(id),
      }
      const lens = organizationLens(state, { ...read, rootInvariants: ONE_WORKER })
      expect(lens.data.gaps).toEqual([])
      const labelled = (label: string) =>
        lens.data.nodes.find(
          (node) => state.edge(state.node(node.nodeId)!.edgeIds[0]!)!.label === label,
        )!
      const team = labelled('team')
      expect(team.declared).toBe(true)
      expect(team.cells).toBe(2)
      expect(team.units).toBe(2)
      expect(team.detail.map((cell) => cell.joinedBy)).toEqual(['trace-id', 'trace-id'])
      expect(team.detail.every((cell) => cell.runRecordId!.startsWith('trace-of-'))).toBe(true)
      // One of the team's two cells built a team; the other ran one worker.
      expect(team.formation).toMatchObject({ assigned: 2, formed: 1, notFormed: 1, rate: 0.5 })
      expect(team.formation.interval).toMatchObject({ units: 2, effectiveCells: 2 })
      expect(team.features['fan-out.root']).toEqual({ n: 2, missing: 0, mean: 2.5 })
      // A feature one cell could not show is counted missing for it, not averaged as zero.
      expect(team.features['tokens.total']).toEqual({ n: 1, missing: 1, mean: 113104 })
      // The search has one split with cells, and the reading per split says so.
      expect(Object.keys(team.bySplit)).toEqual(['train'])
      expect(team.bySplit.train).toEqual({
        cells: team.cells,
        units: team.units,
        features: team.features,
        formation: team.formation,
        asAssigned: team.asAssigned,
        asFormed: team.asFormed,
      })
      // As assigned reads both cells; as formed only the one that built a team.
      expect(team.asAssigned).toMatchObject({ n: 2, missing: 0 })
      expect(team.asFormed).toMatchObject({ n: 1, missing: 0 })
      const formedCell = team.detail.find((cell) => cell.formation?.formed === true)!
      expect(team.asFormed.mean).toBe(formedCell.score)

      const single = labelled('one worker')
      expect(single.detail.map((cell) => cell.joinedBy)).toEqual(['cell-run-id', 'cell-run-id'])
      expect(single.formation).toMatchObject({ assigned: 2, formed: 2, rate: 1 })

      // The root design was never proposed: its invariants come from the caller.
      const root = lens.data.nodes.find((node) => state.node(node.nodeId)!.ordinal === 0)!
      expect(root.declared).toBe(true)
      expect(root.formation).toMatchObject({ assigned: 2, formed: 2, rate: 1 })
      expect(lens.signal.value).toBe(1)
      expect(state.cells()).toHaveLength(6)

      // Without them the root's cells are described and their formation stays undecided.
      const undeclared = organizationLens(state, read).data.nodes.find(
        (node) => node.nodeId === root.nodeId,
      )!
      expect(undeclared.declared).toBe(false)
      expect(undeclared.features.members).toEqual({ n: 2, missing: 0, mean: 2 })
      expect(undeclared.formation).toMatchObject({
        formed: 0,
        notFormed: 0,
        unknown: 2,
        rate: null,
      })

      // A cell whose record was not read stays in both denominators.
      const partial = organizationLens(state, {
        ...read,
        recordFor: (id) => (id.startsWith('trace-of-') ? undefined : records.get(id)),
      })
      expect(partial.signal.value).toBeCloseTo(4 / 6, 12)
      const unread = partial.data.nodes.find((node) => node.nodeId === team.nodeId)!
      expect(unread.formation).toMatchObject({ assigned: 2, unknown: 2, rate: null })
      expect(unread.features).toEqual({})
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reports a node two proposals declare differently and keeps the first declaration', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'organization-search-twice-'))
    try {
      const { recorder, state, ran } = await designSearch(dir, 2)
      const records = new Map<string, OrganizationRecord>()
      for (const [id, runDir] of ran) records.set(id, await runtimeRecord(runDir))
      const lens = organizationLens(state, {
        readArtifact: (ref) => recorder.readBlob(ref),
        recordFor: (id) => records.get(id),
      })
      expect(lens.data.gaps).toHaveLength(1)
      expect(lens.data.gaps[0]).toContain('declares a different organization')
      const team = lens.data.nodes.find(
        (node) => state.edge(state.node(node.nodeId)!.edgeIds[0]!)!.label === 'team',
      )!
      expect(Object.keys(team.formation.byInvariant)).toEqual(['members-under-root'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

/** A record of a root with `fanOut` members under it and `messages` notes, for seeded rows. */
function plantedRecord(id: string, fanOut: number, messages: number): OrganizationRecord {
  const none = unavailableBecause('a seeded record carries none')
  const member = (memberId: string, parent: string | null) => ({
    id: memberId,
    parent,
    role: null,
    label: null,
    startedAt: null,
    endedAt: null,
    tokens: none,
    subtreeTokens: none,
    contexts: none,
    output: none,
    toolCalls: none,
    entries: none,
  })
  return {
    runRecordId: id,
    source: 'rollouts',
    members: [
      member('root', null),
      ...Array.from({ length: fanOut }, (_, index) => member(`m${index}`, 'root')),
    ],
    window: none,
    messages: Array.from({ length: messages }, () => ({
      from: 'root',
      to: 'root',
      at: null,
      kind: 'note',
    })),
    deliveries: none,
    reads: none,
    judges: none,
    caveats: { members: null, tokens: null },
  }
}

describe('the feature set is a measure and takes the measure-validity test', () => {
  it('admits a feature that predicts the outcome and no feature that does not', async () => {
    const real = [
      (await sessionRecord()).record,
      await runtimeRecord(TEAM_OF_ONE),
      await runtimeRecord(TEAM_OF_FOUR),
    ].map((record) => organizationFeatures(record))
    const tested = ['fan-out.root', 'messages.total', 'reads.total']
    const plan = organizationFeatureValidityPlan({
      id: 'organization-features',
      cut: 1_000,
      level: 0.05,
      outcomes: [{ id: 'solved', direction: 'higher-is-better', kind: 'binary' }],
      features: tested,
      seed: 11,
    })
    expect(plan.plan.measures.map((measure) => measure.id)).toEqual(
      tested.map(organizationMeasureId),
    )
    expect(() =>
      organizationFeatureValidityPlan({ ...plan.plan, features: ['fan-out.rooot'] }),
    ).toThrow('not organization feature ids: fan-out.rooot')

    // Three real readings are far below the plan's floors: nothing is admitted on them.
    const store = new InMemoryOutcomeStore()
    const few = real.map((features, index) =>
      organizationFeatureChange({ features, at: 2_000 + index, unit: `task-${index}` }),
    )
    expect(few[0]!.measures[organizationMeasureId('members')]).toBe(1)
    // A feature the record could not show has no key: unmeasured, never zero.
    expect(Object.keys(few[2]!.measures)).not.toContain(organizationMeasureId('tokens.total'))
    for (const change of few) {
      await store.append({ runId: change.id, capturedAt: change.at + 1, metrics: { solved: 1 } })
    }
    const thin = await organizationFeatureValidity({ plan, changes: few, outcomes: store })
    expect(thin.admitted).toEqual([])
    expect(thin.pairs.map((pair) => pair.label)).toEqual(tested.map(() => 'insufficient'))
    expect(thin.rows).toEqual({ total: 3, preCut: 0, postCut: 3, units: 3 })
    expect(thin.floors).toEqual({
      minJoined: plan.plan.minJoined,
      minUnits: plan.plan.minUnits,
      minMinority: plan.plan.minMinority,
    })
    expect(thin.rows.postCut).toBeLessThan(thin.floors.minJoined)

    // Seeded runs in which the outcome follows `fan-out.root` and ignores `messages.total`.
    // Each row is the feature reading of a record, as a real run's row is.
    const rng = makeRng(77)
    const planted = new InMemoryOutcomeStore()
    const changes = []
    for (let index = 0; index < 1200; index += 1) {
      const fanOut = Math.floor(rng() * 6)
      const messages = 1 + Math.floor(rng() * 6)
      const change = organizationFeatureChange({
        features: organizationFeatures(plantedRecord(`run-${index}`, fanOut, messages)),
        at: index < 300 ? 500 : 2_000 + index,
        unit: `task-${index % 60}`,
      })
      expect(change.measures).toMatchObject({
        [organizationMeasureId('fan-out.root')]: fanOut,
        [organizationMeasureId('messages.total')]: messages,
      })
      changes.push(change)
      await planted.append({
        runId: change.id,
        capturedAt: change.at + 1,
        metrics: { solved: rng() < 0.15 + 0.14 * fanOut ? 1 : 0 },
      })
    }
    const study = await organizationFeatureValidity({ plan, changes, outcomes: planted })
    const label = (feature: string) => study.pairs.find((pair) => pair.feature === feature)!.label
    expect(label('fan-out.root')).toMatch(/^predicts/)
    expect(label('messages.total')).toBe('not-shown')
    // No seeded record shows a read: unmeasured, not a failed measure.
    expect(label('reads.total')).toBe('insufficient')
    expect(study.admitted).toEqual(label('fan-out.root') === 'predicts' ? ['fan-out.root'] : [])
    expect(study.rows).toEqual({ total: 1200, preCut: 300, postCut: 900, units: 60 })
  })
})

describe('agent-eval supervisor-run organization', () => {
  const run = async (argv: string[]) => {
    const out: string[] = []
    const err: string[] = []
    const code = await runSupervisorRunCommand(['organization', ...argv], {
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text),
    })
    return { code, out: out.join(''), err: err.join('') }
  }
  const report = (text: string) => JSON.parse(text) as OrganizationReport
  const rosterOf = (arms: string[]) =>
    arms.flatMap((arm) => ['p1', 'p2', 'p3'].map((pairKey) => ({ arm, pairKey })))

  it('keeps worker totals when the missing supervisor leaves team size unknown', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'organization-missing-parent-'))
    try {
      const sources = await readRuntimeSupervisorRun(TEAM_OF_ONE)
      const { nodes, rootId } = supervisorRunRolloutLines(sources)
      const worker = nodes.find((row) => row.parent_rollout_id === rootId)!
      // Omit just the supervisor from the recorded team. The worker still names it.
      const rows = join(dir, 'worker.jsonl')
      await writeFile(rows, JSON.stringify(worker))
      const design = join(dir, 'design.json')
      const rules = [
        ...LONE,
        { id: 'no-lead', left: { count: { role: 'supervisor' } }, op: 'eq', right: { value: 0 } },
        { id: 'budget', left: { feature: 'tokens.total' }, op: 'lt', right: { value: 100_000 } },
      ]
      await writeFile(design, JSON.stringify({ invariants: rules }))
      const result = await run([
        `team=${TEAM_OF_ONE}`,
        '--sessions',
        `claude-code:${SESSION}`,
        '--rollouts',
        rows,
        '--design',
        design,
      ])
      expect(result).toMatchObject({ code: 0, err: '' })
      const { records } = report(result.out)
      const partial = records.find((row) => row.runRecordId === worker.rollout_id)!
      expect(partial.features.values).toMatchObject({ members: 1, 'tokens.total': 31_829 })
      expect(partial.formation).toMatchObject({
        formed: null,
        reason: expect.stringContaining('parent row'),
        invariants: { 'one-member': 'unknown', 'no-lead': 'unknown', budget: 'unknown' },
      })
      expect(records.find((row) => row.runRecordId === 'team')).toMatchObject({
        features: { values: { members: 2, 'tokens.total': 113_104 } },
        formation: { formed: false },
      })
      const solo = records.find((row) => row.runRecordId !== 'team' && row !== partial)
      expect(solo).toMatchObject({
        features: { values: { members: 1 } },
        formation: { formed: true },
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('writes features, each arm scored by its own design, the search join and the validity study', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'organization-command-'))
    try {
      const { path: ledger, ran } = await designSearch(dir)
      const file = async (name: string, value: unknown) => {
        const path = join(dir, name)
        await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value))
        return path
      }
      const { record: lone } = await sessionRecord()
      const journal = await journalFiles(15)

      // The plan is sealed in a step of its own, before any run is read.
      const sealed = await run([
        '--seal-validity-plan',
        await file('plan-input.json', {
          id: 'organization-features',
          cut: 0,
          level: 0.05,
          outcomes: [{ id: 'solved', direction: 'higher-is-better', kind: 'binary' }],
        }),
      ])
      expect(sealed).toMatchObject({ code: 0, err: '' })
      const plan = JSON.parse(sealed.out) as { digest: string; plan: Record<string, number> }

      const result = await run([
        `one=${TEAM_OF_ONE}`,
        `four=${TEAM_OF_FOUR}`,
        ...[...ran].map(([id, runDir]) => `${id}=${runDir}`),
        '--journal',
        `journal=${journal.spawn}`,
        '--coordination',
        journal.coord,
        '--sessions',
        `claude-code:${SESSION}`,
        '--rollouts',
        TREE_ROWS,
        '--spans',
        SPANS,
        '--design',
        `lone=${await file('lone.json', { invariants: LONE })}`,
        '--design',
        `team=${await file('team.json', { invariants: TEAM })}`,
        '--observations',
        await file('observations.json', [
          { arm: 'lone', pairKey: 'p1', pass: true, runRecordId: lone.runRecordId },
          // A lone cell that ran a tree: the lone design decides it, not the team's.
          { arm: 'lone', pairKey: 'p2', pass: true, runRecordId: 'one' },
          { arm: 'team', pairKey: 'p1', pass: false, runRecordId: 'four' },
          // A row that states its own formation and names no record keeps what it states.
          { arm: 'team', pairKey: 'p2', pass: true, formation: { formed: false } },
        ]),
        '--assignments',
        await file('assignments.json', rosterOf(['lone', 'team'])),
        '--baseline',
        'lone',
        '--treatment',
        'team',
        '--formation-confidence',
        '0.9',
        '--search',
        ledger,
        '--root-design',
        await file('root.json', { invariants: ONE_WORKER }),
        '--validity-plan',
        await file('plan.json', sealed.out),
        '--units',
        await file('units.json', { journal: 'task-journal', t000000000001: 'task-trace' }),
        '--outcomes',
        await file('outcomes.json', [
          { runId: 'one', capturedAt: Date.parse('2027-01-01T00:00:00Z'), metrics: { solved: 1 } },
          { runId: 'four', capturedAt: Date.parse('2027-01-01T00:00:00Z'), metrics: { solved: 0 } },
        ]),
      ])
      expect(result.err).toBe('')
      const read = report(result.out)
      expect(read.errors).toEqual([])
      expect(result.code).toBe(0)

      const record = (id: string) => read.records.find((row) => row.runRecordId === id)!
      expect(record(lone.runRecordId).features.values).toMatchObject({ members: 1, depth: 0 })
      expect(record('four').features.values).toMatchObject({ members: 5, 'fan-out.root': 4 })
      expect(record('journal').features).toMatchObject({
        source: 'journal',
        values: { members: 15, 'messages.total': 33 },
      })
      // The span file holds two traces: two records, keyed by trace id.
      expect(record('t000000000001').features.values).toMatchObject({ 'tokens.total': 1800 })
      expect(record('t000000000002').features.values).toMatchObject({ 'tokens.total': 2500 })
      expect(
        read.records
          .filter((row) => row.features.source === 'rollouts')
          .map((row) => row.features.values.members)
          .sort(),
      ).toEqual([1, 53])
      // No one design applies to every record once each arm has its own.
      expect(read.records.every((row) => row.formation === null)).toBe(true)

      expect(read.populations).toMatchObject({ primary: 'as-assigned', secondary: 'as-formed' })
      const arm = (name: string) =>
        read.populations!.readings.find((reading) => reading.arm === name)!
      // The baseline arm is scored by its own design: one cell formed it, one ran a tree.
      expect(arm('lone').formationRate).toMatchObject({
        assigned: 3,
        formed: 1,
        notFormed: 1,
        unknown: 1,
        byInvariant: { 'one-member': { formed: 1, notFormed: 1, unknown: 1 } },
        interval: {
          lower: wilson(1, 3, 0.9).lower,
          upper: wilson(2, 3, 0.9).upper,
          confidence: 0.9,
          units: 3,
          effectiveCells: 3,
        },
      })
      expect(arm('lone').asAssigned).toMatchObject({ n: 3, passed: 2, missingOutcomes: 1 })
      expect(arm('lone').asFormed).toMatchObject({ n: 1, passed: 1 })
      expect(arm('team').formationRate).toMatchObject({
        assigned: 3,
        formed: 1,
        notFormed: 1,
        unknown: 1,
        byInvariant: { 'members-under-root': { formed: 1, notFormed: 0, unknown: 2 } },
      })
      expect(arm('team').asAssigned).toMatchObject({ n: 3, passed: 1, failed: 1 })
      expect(arm('team').asFormed).toMatchObject({ n: 1, passed: 0, failed: 1 })

      expect(read.search!.coverage).toBe(1)
      expect(read.search!.gaps).toEqual([])
      expect(read.search!.nodes.map((node) => node.declared)).toEqual([true, true, true])
      expect(
        read.search!.nodes.flatMap((node) => node.detail.map((cell) => cell.joinedBy)).sort(),
      ).toEqual([
        'cell-run-id',
        'cell-run-id',
        'cell-run-id',
        'cell-run-id',
        'trace-id',
        'trace-id',
      ])
      expect(read.search!.nodes.map((node) => node.formation.formed)).toEqual([2, 2, 1])

      // Rows take their unit from the unit map, else from the pair key of the row that
      // names the record. A record with neither gives no row: it is never its own unit.
      const validity = read.validity!
      expect(validity.plan.digest).toBe(plan.digest)
      const units = Object.fromEntries(validity.changes.map((change) => [change.id, change.unit]))
      expect(units).toEqual({
        one: 'p2',
        four: 'p1',
        journal: 'task-journal',
        t000000000001: 'task-trace',
      })
      expect(validity.skipped).toHaveLength(read.records.length - 4)
      expect(validity.skipped).toContain(
        't000000000002: neither --units nor an observation row names its unit',
      )
      // A session row carries no start instant, so it cannot be placed before or after the cut.
      expect(validity.skipped).toContain(`${lone.runRecordId}: the record carries no instant`)
      const study = validity.study!
      expect(study.planDigest).toBe(plan.digest)
      expect(study.floors).toEqual({
        minJoined: plan.plan.minJoined,
        minUnits: plan.plan.minUnits,
        minMinority: plan.plan.minMinority,
      })
      expect(study.rows).toEqual({ total: 4, preCut: 0, postCut: 4, units: 4 })
      expect(study.admitted).toEqual([])
      expect(study.pairs.every((pair) => pair.label === 'insufficient')).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('checks one design against every record when no arms are compared', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'organization-describe-'))
    try {
      const design = join(dir, 'team.json')
      await writeFile(design, JSON.stringify({ invariants: TEAM }))
      const result = await run([`one=${TEAM_OF_ONE}`, `four=${TEAM_OF_FOUR}`, '--design', design])
      expect(result.code).toBe(0)
      const formed = Object.fromEntries(
        report(result.out).records.map((row) => [row.runRecordId, row.formation!.formed]),
      )
      expect(formed).toEqual({ one: false, four: true })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('keeps a cell undecided, and says so, when its row names a record no source gave', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'organization-missing-'))
    try {
      const file = async (name: string, value: unknown) => {
        const path = join(dir, name)
        await writeFile(path, JSON.stringify(value))
        return path
      }
      const result = await run([
        `four=${TEAM_OF_FOUR}`,
        '--design',
        `lone=${await file('lone.json', { invariants: LONE })}`,
        '--design',
        `team=${await file('team.json', { invariants: TEAM })}`,
        '--observations',
        await file('observations.json', [
          { arm: 'team', pairKey: 'p1', pass: true, runRecordId: 'four' },
          // The row claims it formed; the record that would show it was not given.
          {
            arm: 'team',
            pairKey: 'p2',
            pass: true,
            runRecordId: 'never-read',
            formation: { formed: true },
          },
        ]),
        '--assignments',
        await file('assignments.json', rosterOf(['lone', 'team'])),
        '--baseline',
        'lone',
        '--treatment',
        'team',
      ])
      expect(result.code).toBe(1)
      const read = report(result.out)
      expect(read.errors).toEqual([
        {
          source: join(dir, 'observations.json'),
          message: 'row team/p2 names run record never-read, which no source gave',
        },
      ])
      const team = read.populations!.readings.find((reading) => reading.arm === 'team')!
      expect(team.formationRate).toMatchObject({ assigned: 3, formed: 1, notFormed: 0, unknown: 2 })
      // The cell keeps its outcome: as assigned still counts both passes.
      expect(team.asAssigned).toMatchObject({ n: 3, passed: 2 })
      expect(team.asFormed).toMatchObject({ n: 1 })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('refuses a call it cannot score honestly', async () => {
    const compared = [
      '--observations',
      'rows.json',
      '--assignments',
      'roster.json',
      '--baseline',
      'lone',
      '--treatment',
      'team',
    ]
    const refused: Array<[string[], string]> = [
      [[], 'no sources given'],
      // One design for two arms would read the other arm as never formed.
      [[TEAM_OF_ONE, '--design', 'design.json', ...compared], 'each arm has its own design'],
      [[TEAM_OF_ONE, '--design', 'team=team.json', ...compared], 'arm lone has no --design'],
      [[TEAM_OF_ONE, '--design', 'other=o.json', ...compared], 'names no compared arm: other'],
      [[TEAM_OF_ONE, '--design', 'team=team.json'], 'needs the populations'],
      [[TEAM_OF_ONE, '--design', 'a.json', '--design', 'b.json'], 'one --design without an arm'],
      [[TEAM_OF_ONE, '--coordination', 'log.jsonl'], '--coordination follows the --journal'],
      [[TEAM_OF_ONE, '--root-design', 'root.json'], '--root-design goes with --search'],
      [[TEAM_OF_ONE, '--units', 'units.json'], 'go with --validity-plan'],
      [[TEAM_OF_ONE, '--formation-confidence', '95'], 'a level between 0 and 1'],
      [['--seal-validity-plan', 'plan.json', TEAM_OF_ONE], 'takes one file and nothing else'],
    ]
    for (const [argv, message] of refused) {
      const result = await run(argv)
      expect(result.code).toBe(2)
      expect(result.err).toContain(message)
      expect(result.out).toBe('')
    }
  })

  it('reports a source it cannot read, two records with one id, and a plan that is not sealed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'organization-errors-'))
    try {
      const missing = await run(['--spans', join(FIXTURES, 'no-such-trace.jsonl')])
      expect(missing.code).toBe(1)
      expect(report(missing.out).errors).toHaveLength(1)

      // One id cannot name a file of two traces.
      const two = await run(['--spans', `trace=${SPANS}`])
      expect(two.code).toBe(1)
      expect(report(two.out).errors[0]!.message).toContain('the file holds 2 traces')
      expect(report(two.out).records).toEqual([])

      const twice = await run([`run=${TEAM_OF_ONE}`, `run=${TEAM_OF_FOUR}`])
      expect(twice.code).toBe(1)
      expect(report(twice.out).errors[0]!.message).toBe('a second record has the id run; name one')
      expect(report(twice.out).records.map((row) => row.features.values.members)).toEqual([2])

      const unsealed = join(dir, 'plan.json')
      await writeFile(
        unsealed,
        JSON.stringify({ plan: { id: 'p' }, digest: 'sha256:0', algo: 'sha256-rfc8785' }),
      )
      const refused = await run([TEAM_OF_ONE, '--validity-plan', unsealed])
      expect(refused.code).toBe(1)
      expect(report(refused.out).errors[0]!.message).toContain('the plan seal does not verify')
      expect(report(refused.out).validity).toBeUndefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
