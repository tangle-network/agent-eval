/**
 * Skill usage over recorded sessions, through the real transcript reader.
 *
 * `fixtures/skill-usage/projects` is a small Claude Code projects directory
 * written for this test: every prompt, path and id in it is invented. It holds
 * two top-level sessions and one subagent on one project, and an older session
 * on another:
 *
 * | Session | What it records |
 * |---|---|
 * | A | an agent invokes `tidy` twice (one version), starts a `reviewer` subagent, a tool error after it, a response split over two records, a request snapshot that quotes the first call |
 * | A's subagent | the harness preloads `helper-contract`, the agent invokes `tidy`, a model with no rate, a tool call with no result |
 * | B | a copy of A's first call, a command the CLI answers itself, a typed `tidy` command at a newer version, a bundled skill,
 *     a refused skill, a subagent's record |
 * | C | one older `tidy` call and a line that is not JSON |
 *
 * `{{SKILL_ROOT}}` in the transcripts becomes a real folder holding the current
 * `tidy` skill file, so the report reads it; `helper-contract` has no file.
 */

import { createHash } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readSessionInput } from '@tangle-network/harness-sessions'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  buildSkillUsageReport,
  claudeCodeSkillSessions,
  readSkillFile,
  renderSkillUsageTable,
  type SkillSessionRead,
  type SkillUsageReport,
  type SkillUsageRow,
  skillSessionFromHarnessSession,
} from '../src/skill-usage'
import { runSkillUsageCommand } from '../src/skill-usage/command'
import { compileTraceContractSpec } from '../src/trace-contracts'

const FIXTURE = join(import.meta.dirname, 'fixtures/skill-usage')
const SESSION_C = '-work-notes/cccccccc-0000-4000-8000-000000000003.jsonl'
const WINDOW_OPENS = '2026-03-01T00:00:00.000Z'

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')
const TIDY_V1 = sha256('# Tidy\n\nRemove dead code, then run the checks.')
const TIDY_V2 = sha256('# Tidy\n\nRemove dead code and duplicated logic, then run the checks.')
const HELPER = sha256('# Helper contract\n\nCall the helper with one task at a time.')

let root: string
let projects: string
let skills: string

function copyTranscripts(from: string, to: string): void {
  mkdirSync(to, { recursive: true })
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name)
    if (entry.isDirectory()) copyTranscripts(source, join(to, entry.name))
    else {
      writeFileSync(
        join(to, entry.name),
        readFileSync(source, 'utf8').replaceAll('{{SKILL_ROOT}}', skills),
      )
    }
  }
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'skill-usage-'))
  projects = join(root, 'projects')
  skills = join(root, 'skills')
  copyTranscripts(join(FIXTURE, 'projects'), projects)
  mkdirSync(join(skills, 'tidy'), { recursive: true })
  writeFileSync(join(skills, 'tidy', 'SKILL.md'), readFileSync(join(FIXTURE, 'skills/tidy.md')))
  // A transcript that cannot be read: the link's target does not exist.
  symlinkSync(join(root, 'missing.jsonl'), join(projects, '-work-app', 'dangling.jsonl'))
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

function row(report: SkillUsageReport, skill: string, bodySha256: string | null): SkillUsageRow {
  const found = report.rows.find(
    (candidate) =>
      candidate.skill === skill && (candidate.version?.bodySha256 ?? null) === bodySha256,
  )
  if (found === undefined) throw new Error(`no row for ${skill} at ${bodySha256}`)
  return found
}

describe('skill usage from Claude Code transcripts', () => {
  it('counts each invocation once, by who started it, one row per skill and version', async () => {
    const report = await buildSkillUsageReport(claudeCodeSkillSessions(projects), { readSkillFile })

    expect(report.since).toBeNull()
    // Two calls in A, a preload and a call in its subagent, three in B, one in C. B's copy of
    // A's first call and the request snapshot that quotes it add nothing; the `/model` command
    // and the subagent's record inside B are not invocations of B.
    expect(report.invocations).toEqual({
      total: 8,
      agent: 6,
      user: 1,
      harness: 1,
      duplicates: 1,
      beforeWindow: 0,
      undated: 0,
    })
    expect(report.skills).toBe(4)
    expect(report.sessions).toMatchObject({ read: 4, subagent: 1, withInvocation: 4 })
    expect(report.rows.map((entry) => [entry.skill, entry.version?.bodySha256 ?? null])).toEqual([
      ['tidy', TIDY_V1],
      ['bundled-helper', null],
      ['ghost', null],
      ['helper-contract', HELPER],
      ['tidy', TIDY_V2],
    ])

    const first = row(report, 'tidy', TIDY_V1)
    expect(first.invocations).toEqual({ total: 4, agent: 4, user: 0, harness: 0 })
    expect(first.sessions).toBe(3)
    expect(first.subagentSessions).toBe(1)
    expect(first.subagentShare).toBe(0.25)
    expect(first.firstAt).toBe('2026-02-01T08:00:10.000Z')
    expect(first.lastAt).toBe('2026-03-10T10:04:10.000Z')
    expect(first.version).toEqual({ bodySha256: TIDY_V1, source: 'session' })

    // The typed command ran a newer text of the same skill: its own row.
    const second = row(report, 'tidy', TIDY_V2)
    expect(second.invocations).toEqual({ total: 1, agent: 0, user: 1, harness: 0 })
    expect(second.subagentShare).toBe(0)

    const preload = row(report, 'helper-contract', HELPER)
    expect(preload.invocations).toEqual({ total: 1, agent: 0, user: 0, harness: 1 })
    expect(preload.subagentShare).toBe(1)

    expect(row(report, 'ghost', null).failedInvocations).toBe(1)
    expect(row(report, 'bundled-helper', null).failedInvocations).toBe(0)
  })

  it('reports what sessions did after the first invocation, and prices only what has a rate', async () => {
    const report = await buildSkillUsageReport(claudeCodeSkillSessions(projects))

    // A: a failed Bash, an Edit and an Agent call, three responses. Subagent: a Grep and a Bash
    // with no result, two responses from a model with no rate. C: one response.
    const tidy = row(report, 'tidy', TIDY_V1).afterFirstInvocation
    expect(tidy).toMatchObject({
      toolCalls: 5,
      toolErrors: 1,
      toolCallsUnsettled: 1,
      modelCalls: 6,
      modelCallsWithoutUsage: 0,
      tokens: { input: 1350, output: 270, cached: 13300, cacheWrite: 100, total: 15020 },
      wallMs: 640_000,
      sessionsWithWallTime: 3,
      pricedModelCalls: 4,
      unpricedModelCalls: 2,
    })
    // The ledger's rates for the priced model are $3 in, $15 out, $0.30 cache read and $3.75
    // cache write per million. A: 1200 in, 12000 cache reads, 100 cache writes, 240 out.
    // C: 20 in, 4 out.
    expect(tidy.costUsd).toBeCloseTo(0.011175 + 0.00012, 10)
    expect(tidy.perSessionMedian).toMatchObject({
      toolCalls: 2,
      toolErrors: 0,
      tokens: 1456,
      wallMs: 50_000,
    })
    expect(tidy.perSessionMedian.costUsd).toBeCloseTo((0.011175 + 0.00012) / 2, 10)

    // Every response after the preload came from a model with no rate: unknown, not free.
    const preload = row(report, 'helper-contract', HELPER).afterFirstInvocation
    expect(preload).toMatchObject({
      toolCalls: 2,
      toolCallsUnsettled: 1,
      modelCalls: 3,
      tokens: { input: 180, output: 36, cached: 1800, cacheWrite: 0, total: 2016 },
      wallMs: 60_000,
      costUsd: null,
      pricedModelCalls: 0,
      unpricedModelCalls: 3,
    })
    expect(preload.perSessionMedian.costUsd).toBeNull()

    // The typed command: one Read, then four responses, the last without usage.
    expect(row(report, 'tidy', TIDY_V2).afterFirstInvocation).toMatchObject({
      toolCalls: 1,
      toolErrors: 0,
      modelCalls: 4,
      modelCallsWithoutUsage: 1,
      tokens: { input: 3300, output: 630, cached: 0, cacheWrite: 0, total: 3930 },
      wallMs: 240_000,
    })

    // Only a response without usage followed the refused call: no token reading, no price.
    const ghost = row(report, 'ghost', null).afterFirstInvocation
    expect(ghost).toMatchObject({ modelCalls: 1, modelCallsWithoutUsage: 1, costUsd: null })
    expect(ghost.perSessionMedian.tokens).toBeNull()

    expect(report.models).toEqual([
      { model: 'claude-sonnet-4-20250514', modelCalls: 12, priced: true },
      { model: 'fixture-model-without-rate', modelCalls: 3, priced: false },
    ])

    // Rates the caller supplies price the model the ledger does not know, cache reads included.
    const priced = await buildSkillUsageReport(claudeCodeSkillSessions(projects), {
      pricing: (model) =>
        model === 'fixture-model-without-rate'
          ? { inputUsdPerMillion: 1, cachedInputUsdPerMillion: 0.1, outputUsdPerMillion: 2 }
          : undefined,
    })
    const pricedPreload = row(priced, 'helper-contract', HELPER).afterFirstInvocation
    expect(pricedPreload.costUsd).toBeCloseTo(180e-6 + 1800e-7 + 36 * 2e-6, 12)
    expect(pricedPreload.unpricedModelCalls).toBe(0)
    expect(priced.models[1]).toMatchObject({ priced: true })
  })

  it('keeps what could not be read apart from zero', async () => {
    const report = await buildSkillUsageReport(claudeCodeSkillSessions(projects), { readSkillFile })

    // The dangling transcript is a failed read with its reason, not a session without skills.
    expect(report.sessions.unreadable).toBe(1)
    expect(report.unreadable).toHaveLength(1)
    expect(report.unreadable[0]?.source).toBe(join(projects, '-work-app', 'dangling.jsonl'))
    expect(report.unreadable[0]?.error).toContain('ENOENT')
    // B skipped a subagent's record and C holds a line that is not JSON.
    expect(report.sessions.withGaps).toBeGreaterThanOrEqual(2)

    // The skill file today is the newer text: the old row's version came from the session.
    const tidyFile = join(skills, 'tidy', 'SKILL.md')
    const fileSha256 = sha256(readFileSync(tidyFile, 'utf8'))
    expect(row(report, 'tidy', TIDY_V1).skillFile).toEqual({
      path: tidyFile,
      state: 'changed',
      fileSha256,
    })
    expect(row(report, 'tidy', TIDY_V2).skillFile).toEqual({
      path: tidyFile,
      state: 'current',
      fileSha256,
    })
    // A skill whose file is gone still has the version the session recorded.
    expect(row(report, 'helper-contract', HELPER).skillFile).toEqual({
      path: join(skills, 'helper-contract', 'SKILL.md'),
      state: 'unreadable',
      error: 'ENOENT',
    })
    // A bundled skill and a refused one record no text: no version, and no file to read.
    for (const skill of ['bundled-helper', 'ghost']) {
      expect(row(report, skill, null).version).toBeNull()
      expect(row(report, skill, null).skillFile).toBeNull()
    }

    const table = renderSkillUsageTable(report)
    expect(table).toMatch(/^bundled-helper\s+not recorded\s+1\s+1\/0\/0/m)
    expect(table).toMatch(/^ghost\s+not recorded.*no reading.*not priced$/m)
    expect(table).toMatch(/^helper-contract\s+\w{12}\s+1\s+0\/0\/1.*not priced$/m)
    expect(table).toContain('1 unreadable')

    // Without a file reader the file is named and marked unread.
    const unread = await buildSkillUsageReport(claudeCodeSkillSessions(projects))
    expect(row(unread, 'tidy', TIDY_V1).skillFile).toEqual({ path: tidyFile, state: 'not-read' })
  })

  it('names the subagent type a tool call starts', async () => {
    const sessions: SkillSessionRead[] = []
    for await (const read of claudeCodeSkillSessions(projects)) sessions.push(read)
    const a = sessions.find(
      (read) => read.succeeded && read.value.sessionId === 'aaaaaaaa-0000-4000-8000-000000000001',
    )
    if (a === undefined || !a.succeeded) throw new Error('session A was not read')
    const tools = a.value.events.flatMap((event) => (event.kind === 'tool' ? [event] : []))
    // A's `Agent` call names the type it started; its `Edit` call starts none.
    expect(tools.find((event) => event.id === 'toolu_a_agent1')).toMatchObject({
      name: 'Agent',
      subagent: 'reviewer',
    })
    const edit = tools.find((event) => event.id === 'toolu_a_edit1')
    expect(edit?.name).toBe('Edit')
    expect(edit).not.toHaveProperty('subagent')
  })

  // A procedure contract checked while the sessions are read: a tool call's command and an
  // answer's text are what its rules match, and each session carries its counts.
  it('checks each session against the contracts it is given while reading it', async () => {
    const contract = compileTraceContractSpec({
      name: 'fixture-procedure',
      rules: [
        {
          kind: 'never',
          label: 'checks-run-directly',
          p: { kind: 'TOOL', attr: { 'input.value': { $regex: 'run-checks', flags: '' } } },
        },
        {
          kind: 'neverUnless',
          label: 'edit-before-read',
          p: { kind: 'TOOL', tool: 'Edit' },
          prior: { kind: 'TOOL', tool: 'Read' },
        },
        {
          kind: 'never',
          label: 'done-without-evidence',
          p: { kind: 'LLM', attr: { 'output.value': { $regex: '^Done\\.$', flags: '' } } },
        },
      ],
    })
    const sessions: SkillSessionRead[] = []
    for await (const read of claudeCodeSkillSessions(projects, { contracts: [contract] }))
      sessions.push(read)
    const a = sessions.find(
      (read) => read.succeeded && read.value.sessionId === 'aaaaaaaa-0000-4000-8000-000000000001',
    )
    if (a === undefined || !a.succeeded) throw new Error('session A was not read')
    // A runs the checks once by hand and ends with a bare "Done.", and reads before it edits.
    expect(a.value.contractChecks).toEqual([
      {
        contract: 'fixture-procedure',
        status: 'fail',
        violations: { 'checks-run-directly': 1, 'done-without-evidence': 1 },
        errors: [],
      },
    ])
    for (const read of sessions)
      if (read.succeeded) expect(read.value.contractChecks).toHaveLength(1)

    const unchecked: SkillSessionRead[] = []
    for await (const read of claudeCodeSkillSessions(projects)) unchecked.push(read)
    for (const read of unchecked)
      if (read.succeeded) expect(read.value.contractChecks).toBeUndefined()
  })

  it('counts only invocations inside the window', async () => {
    const sinceMs = Date.parse(WINDOW_OPENS)
    const report = await buildSkillUsageReport(claudeCodeSkillSessions(projects), { sinceMs })

    expect(report.since).toBe(WINDOW_OPENS)
    expect(report.invocations).toMatchObject({ total: 7, beforeWindow: 1, duplicates: 1 })
    const tidy = row(report, 'tidy', TIDY_V1)
    expect(tidy.invocations.total).toBe(3)
    expect(tidy.sessions).toBe(2)
    expect(tidy.subagentShare).toBeCloseTo(1 / 3, 12)
    expect(tidy.firstAt).toBe('2026-03-10T10:01:00.000Z')
  })
})

describe('agent-eval skill-usage', () => {
  it('prints the JSON report and the table from one command over a directory', async () => {
    // A transcript last written before the window is not opened at all.
    const old = new Date('2026-02-02T00:00:00.000Z')
    utimesSync(join(projects, SESSION_C), old, old)
    const rates = join(root, 'rates.json')
    writeFileSync(
      rates,
      JSON.stringify({
        'fixture-model-without-rate': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
      }),
    )

    let stdout = ''
    let stderr = ''
    const io = {
      stdout: (text: string) => {
        stdout += text
      },
      stderr: (text: string) => {
        stderr += text
      },
    }
    const code = await runSkillUsageCommand(
      [projects, '--since', WINDOW_OPENS, '--pricing', rates],
      io,
    )

    expect(code).toBe(0)
    const report = JSON.parse(stdout) as SkillUsageReport
    expect(report.since).toBe(WINDOW_OPENS)
    expect(report.sessions).toMatchObject({ read: 3, unreadable: 1, subagent: 1 })
    expect(report.invocations).toMatchObject({ total: 7, agent: 5, user: 1, harness: 1 })
    expect(report.invocations.beforeWindow).toBe(0)
    expect(row(report, 'tidy', TIDY_V1).skillFile?.state).toBe('changed')
    // 180 fresh and 1800 cached tokens at the input rate, 36 out.
    expect(row(report, 'helper-contract', HELPER).afterFirstInvocation.costUsd).toBeCloseTo(
      1980e-6 + 72e-6,
      12,
    )
    expect(stderr).toContain(`window: since ${WINDOW_OPENS}`)
    expect(stderr).toContain('invocations: 7 across 4 skills: 5 agent, 1 user, 1 harness')
    expect(stderr).toMatch(/^tidy\s+\w{12}\s+3\s+3\/0\/0\s+2\s+33%/m)

    stdout = ''
    stderr = ''
    expect(await runSkillUsageCommand([projects, '--format', 'table', '--limit', '1'], io)).toBe(0)
    expect(stdout).toContain('... 4 more rows')
    expect(stderr).toBe('')
  })

  it('refuses a bad invocation and names a directory it cannot read', async () => {
    const run = async (argv: string[]): Promise<{ code: number; stderr: string }> => {
      let stderr = ''
      const code = await runSkillUsageCommand(argv, {
        stdout: () => {},
        stderr: (text) => {
          stderr += text
        },
      })
      return { code, stderr }
    }

    expect(await run([])).toMatchObject({ code: 2 })
    expect((await run([projects, '--since', 'soon'])).stderr).toContain('--since expects')
    expect((await run([projects, '--window', '7d'])).stderr).toContain('unknown flag "--window"')
    const missing = await run([join(root, 'no-such-directory')])
    expect(missing.code).toBe(1)
    expect(missing.stderr).toContain('cannot read')
  })
})

describe('skill usage from any session source', () => {
  it('reads records a caller supplies, and a failed read stays a failed read', async () => {
    const source: SkillSessionRead[] = [
      {
        succeeded: true,
        source: 'caller-store:1',
        value: {
          harness: 'caller-harness',
          sessionId: 'caller-1',
          parentSessionId: null,
          endedAt: '2026-04-01T00:10:00.000Z',
          events: [
            {
              kind: 'skill',
              callId: 'call-1',
              skill: 'tidy',
              invoker: 'agent',
              at: '2026-04-01T00:00:00.000Z',
              version: null,
              // The record names no text, so the version is the skill file as it is now.
              skillFile: join(skills, 'tidy', 'SKILL.md'),
              failed: false,
            },
            { kind: 'tool', id: 'tool-1', name: 'shell', at: null, failed: true },
            { kind: 'model', id: 'model-1', at: null, model: null, usage: null },
          ],
          gaps: [],
        },
      },
      { succeeded: false, source: 'caller-store:2', error: 'store offline' },
    ]

    const report = await buildSkillUsageReport(source, { readSkillFile })

    expect(report.sessions).toMatchObject({ read: 1, unreadable: 1 })
    expect(report.unreadable).toEqual([{ source: 'caller-store:2', error: 'store offline' }])
    const tidy = row(report, 'tidy', TIDY_V2)
    expect(tidy.version).toEqual({ bodySha256: TIDY_V2, source: 'file' })
    expect(tidy.skillFile?.state).toBe('current')
    expect(tidy.afterFirstInvocation).toMatchObject({
      toolCalls: 1,
      toolErrors: 1,
      modelCalls: 1,
      modelCallsWithoutUsage: 1,
      wallMs: 600_000,
      costUsd: null,
    })
    expect(report.models).toEqual([{ model: null, modelCalls: 1, priced: false }])
  })

  it('reads a Codex session, which records tool and model calls and marks no skill', async () => {
    const text = readFileSync(
      join(
        import.meta.dirname,
        'fixtures/harness-sessions/codex-rollout/rollout-2026-10-04T21-50-21-01a108e5-81d9-71b0-9cec-e5d33586604f.jsonl',
      ),
      'utf8',
    )
    const session = readSessionInput('codex', { text }, { nativeSessionId: 'fixture-codex' })

    const record = skillSessionFromHarnessSession(session)
    expect(record.harness).toBe('codex')
    expect(record.events.map((event) => event.kind)).toEqual([
      'model',
      'tool',
      'model',
      'tool',
      'model',
    ])
    const report = await buildSkillUsageReport([
      { succeeded: true, source: 'codex', value: record },
    ])
    expect(report.sessions).toMatchObject({ read: 1, withInvocation: 0 })
    expect(report.invocations.total).toBe(0)
    expect(report.rows).toEqual([])

    // A caller that knows how its harness marks a skill supplies the marker.
    const marked = skillSessionFromHarnessSession(session, {
      skillOfToolCall: (call) => (call.id === session.toolCalls[0]?.id ? 'caller-marked' : null),
    })
    const markedReport = await buildSkillUsageReport([
      { succeeded: true, source: 'codex', value: marked },
    ])
    expect(markedReport.rows).toHaveLength(1)
    expect(markedReport.rows[0]).toMatchObject({
      skill: 'caller-marked',
      version: null,
      invocations: { total: 1, agent: 1 },
      afterFirstInvocation: { toolCalls: 1, modelCalls: 2 },
    })
  })
})

/**
 * Opt-in `--documents` visibility: Claude mixed session (opaque channels force
 * unknown negatives), Claude read-only closed session (never-opened allowed),
 * and a native Codex rollout with realistic process-exit control.
 */
describe('agent-eval skill-usage --documents', () => {
  it('reports per-session repository-document visibility from native fixture replay', async () => {
    const visibilityRoot = mkdtempSync(join(tmpdir(), 'skill-usage-visibility-'))
    const projectsDir = join(visibilityRoot, 'projects')
    const skillsDir = join(visibilityRoot, 'skills')
    const codexDir = join(visibilityRoot, 'codex-sessions')
    try {
      mkdirSync(join(skillsDir, 'tidy'), { recursive: true })
      writeFileSync(
        join(skillsDir, 'tidy', 'SKILL.md'),
        readFileSync(join(FIXTURE, 'skills/tidy.md')),
      )
      mkdirSync(join(projectsDir, '-work-repo'), { recursive: true })
      for (const name of [
        'dddddddd-0000-4000-8000-000000000004.jsonl',
        'eeeeeeee-0000-4000-8000-000000000005.jsonl',
      ]) {
        writeFileSync(
          join(projectsDir, '-work-repo', name),
          readFileSync(join(FIXTURE, 'visibility-projects/-work-repo', name), 'utf8').replaceAll(
            '{{SKILL_ROOT}}',
            skillsDir,
          ),
        )
      }

      const skillFile = join(skillsDir, 'tidy', 'SKILL.md')
      const inventoryPath = join(visibilityRoot, 'documents.json')
      writeFileSync(
        inventoryPath,
        JSON.stringify({
          documents: [
            { id: 'guide', path: '/work/repo/docs/guide.md' },
            { id: 'skill-md', path: skillFile },
            { id: 'opaque', path: '/work/repo/docs/opaque.md' },
            { id: 'missing', path: '/work/repo/docs/missing.md' },
            { id: 'pending', path: '/work/repo/docs/pending.md' },
            { id: 'never', path: '/work/repo/docs/never.md' },
          ],
        }),
      )

      let stdout = ''
      const code = await runSkillUsageCommand(
        [projectsDir, '--format', 'json', '--documents', inventoryPath],
        {
          stdout: (text) => {
            stdout += text
          },
          stderr: () => {},
        },
      )
      expect(code).toBe(0)
      const report = JSON.parse(stdout) as SkillUsageReport
      expect(report.visibility).toBeDefined()
      expect(report.visibility?.length).toBe(2)

      const mixed = report.visibility?.find(
        (row) => row.sessionId === 'dddddddd-0000-4000-8000-000000000004',
      )
      const readOnly = report.visibility?.find(
        (row) => row.sessionId === 'eeeeeeee-0000-4000-8000-000000000005',
      )
      expect(mixed?.visibilityComplete).toBe(false)
      expect(readOnly?.visibilityComplete).toBe(true)

      const mixedById = Object.fromEntries((mixed?.documents ?? []).map((row) => [row.id, row]))
      expect(mixedById.guide).toMatchObject({
        status: 'opened',
        readsSucceeded: 1,
        promptLoads: 0,
      })
      // Basename-only failed Read must not invent a cwd match onto /work/repo/docs/guide.md.
      expect(mixedById.guide?.readsFailed ?? 0).toBe(0)
      expect(JSON.stringify(mixedById.guide?.evidence)).not.toContain('Public fixture text')

      expect(mixedById['skill-md']).toMatchObject({
        status: 'unknown',
        promptLoads: 1,
        readsSucceeded: 0,
      })
      expect(mixedById['skill-md']?.evidence.every((item) => item.kind === 'prompt-load')).toBe(
        true,
      )
      expect(mixedById.opaque).toMatchObject({
        status: 'unknown',
        readsSucceeded: 0,
        readsOpaque: 1,
      })
      expect(mixedById.missing).toMatchObject({
        status: 'opened-failed',
        readsFailed: 1,
        readsSucceeded: 0,
      })
      expect(mixedById.pending).toMatchObject({
        status: 'unknown',
        readsUnsettled: 1,
        readsSucceeded: 0,
      })
      // Opaque channels (Bash, Skill, …) force unknown negatives — not never-opened.
      expect(mixedById.never).toMatchObject({
        status: 'unknown',
        readsSucceeded: 0,
        promptLoads: 0,
      })

      const readOnlyById = Object.fromEntries(
        (readOnly?.documents ?? []).map((row) => [row.id, row]),
      )
      expect(readOnlyById.guide).toMatchObject({ status: 'opened', readsSucceeded: 1 })
      expect(readOnlyById.never).toMatchObject({
        status: 'never-opened',
        readsSucceeded: 0,
        readsOpaque: 0,
      })

      // Codex native control: explicit exit vs missing exit; AGENTS directory load;
      // python open is opaque; absent path stays unknown while shells are present.
      mkdirSync(codexDir, { recursive: true })
      copyTranscripts(join(FIXTURE, 'visibility-codex'), codexDir)
      const agentsBody = '# AGENTS\n\nRepo rules for /work/repo.'
      const agentsHash = sha256(agentsBody)
      const codexInventory = join(visibilityRoot, 'codex-documents.json')
      writeFileSync(
        codexInventory,
        JSON.stringify({
          documents: [
            { id: 'guide', path: '/work/repo/docs/guide.md' },
            { id: 'noexit', path: '/work/repo/docs/noexit.md' },
            { id: 'opaque', path: '/work/repo/docs/opaque.md' },
            {
              id: 'agents',
              path: '/work/repo/AGENTS.md',
              contentSha256: agentsHash,
            },
            { id: 'never', path: '/work/repo/docs/never.md' },
          ],
        }),
      )

      stdout = ''
      expect(
        await runSkillUsageCommand(
          [codexDir, '--harness', 'codex', '--format', 'json', '--documents', codexInventory],
          {
            stdout: (text) => {
              stdout += text
            },
            stderr: () => {},
          },
        ),
      ).toBe(0)
      const codexReport = JSON.parse(stdout) as SkillUsageReport
      expect(codexReport.visibility).toHaveLength(1)
      expect(codexReport.visibility?.[0]?.visibilityComplete).toBe(false)
      const codexById = Object.fromEntries(
        (codexReport.visibility?.[0]?.documents ?? []).map((row) => [row.id, row]),
      )
      expect(codexById.guide).toMatchObject({
        status: 'opened',
        readsSucceeded: 1,
      })
      // Missing process exit is unsettled, not a successful open.
      expect(codexById.noexit).toMatchObject({
        status: 'unknown',
        readsSucceeded: 0,
        readsUnsettled: 1,
      })
      expect(codexById.opaque).toMatchObject({
        status: 'unknown',
        readsSucceeded: 0,
        readsOpaque: 1,
      })
      // Joined AGENTS load is a directory-load; exact file only via verified hash.
      expect(codexById.agents).toMatchObject({
        directoryLoads: 1,
        instructionLoads: 1,
        readsSucceeded: 0,
        status: 'unknown',
      })
      expect(codexById.agents?.evidence.some((item) => item.kind === 'directory-load')).toBe(true)
      expect(codexById.agents?.evidence.some((item) => item.kind === 'instruction-load')).toBe(true)
      expect(codexById.never).toMatchObject({ status: 'unknown', readsSucceeded: 0 })

      // Default behavior without --documents stays free of visibility.
      stdout = ''
      expect(
        await runSkillUsageCommand([projectsDir, '--format', 'json'], {
          stdout: (text) => {
            stdout += text
          },
          stderr: () => {},
        }),
      ).toBe(0)
      expect((JSON.parse(stdout) as SkillUsageReport).visibility).toBeUndefined()
    } finally {
      rmSync(visibilityRoot, { recursive: true, force: true })
    }
  })
})
