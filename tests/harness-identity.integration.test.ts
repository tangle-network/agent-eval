import { describe, expect, it } from 'vitest'
import { verifyAgentProfileCell } from '../src/agent-profile-cell'
import { analyzeRuns, fromClaudeCodeSession, fromCodexSession } from '../src/contract'
import { licenseClassOf } from '../src/rollout/license'
import { mintRolloutRows } from '../src/rollout/mint'
import type { RunRecord } from '../src/run-record'
import { InMemoryTraceStore } from '../src/trace/store'

// The harness a session ran, read from the transcript the harness wrote, through intake, the
// rollout mint and analyzeRuns. Codex records its build on `session_meta.payload.cli_version`;
// Claude Code stamps `version` on every line.

function codexSession(id: string, cliVersion: string, model: string): Record<string, unknown>[] {
  return [
    {
      timestamp: '2026-11-30T10:00:00Z',
      type: 'session_meta',
      payload: {
        id,
        cwd: '/work/app',
        originator: 'codex_exec',
        cli_version: cliVersion,
        model_provider: 'zai',
      },
    },
    {
      timestamp: '2026-11-30T10:00:01Z',
      type: 'turn_context',
      payload: { model, cwd: '/work/app' },
    },
    { type: 'turn.started' },
    { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } },
  ]
}

describe('the harness a session ran', () => {
  it('stamps the Codex build on the run and mints it, so codex on GLM stays restricted', async () => {
    const { runs } = fromCodexSession({
      entries: codexSession('codex-glm-1', '0.172.0', 'glm-4.6'),
      scenarioId: 'task-a',
      score: 1,
    })
    const [run] = runs
    expect(run!.agentProfile?.harness).toEqual({ id: 'codex', version: '0.172.0' })
    expect(await verifyAgentProfileCell(run!.agentProfile!)).toBe(true)

    const { rows } = await mintRolloutRows(runs, new InMemoryTraceStore(), {
      now: () => new Date('2026-11-30T12:00:00Z'),
    })
    const [line] = rows
    expect(line!.policy).toMatchObject({
      harness: 'codex',
      harness_version: '0.172.0',
      model: 'glm-4.6@observed-local',
    })
    expect(line!.policy.agent_profile_cell_id).toBe(run!.agentProfile!.cellId)
    expect(licenseClassOf(line!)).toBe('restricted')

    // A forked rollout carries its parent's header after its own; the child ran its own build.
    const forked = fromCodexSession({
      entries: [
        ...codexSession('codex-child', '0.172.0', 'glm-4.6'),
        ...codexSession('codex-parent', '0.170.0', 'glm-4.6'),
      ],
    })
    expect(forked.runs[0]!.agentProfile?.harness).toEqual({ id: 'codex', version: '0.172.0' })
    expect(forked.runs[0]!.resolvedHarness).toEqual({ id: 'codex', version: '0.172.0' })
  })

  it('reads the Claude Code build from its lines, and names every build a resumed session ran', () => {
    const line = (version: string, type: string) => ({
      type,
      version,
      sessionId: 'cc-1',
      cwd: '/work/app',
      message:
        type === 'assistant'
          ? { model: 'claude-sonnet-4-5-20250929', content: [{ type: 'text', text: 'done' }] }
          : { role: 'user', content: 'fix the bug' },
    })
    const one = fromClaudeCodeSession({
      entries: [line('2.0.14', 'user'), line('2.0.14', 'assistant')],
    })
    expect(one.runs[0]!.agentProfile?.harness).toEqual({ id: 'claude-code', version: '2.0.14' })
    const resumed = fromClaudeCodeSession({
      entries: [line('2.0.15', 'user'), line('2.0.14', 'assistant'), line('2.0.15', 'assistant')],
    })
    expect(resumed.runs[0]!.agentProfile?.harness?.version).toBe('2.0.14,2.0.15')
  })
})

describe('a lift across harness builds', () => {
  // Twenty scenarios per cohort, the bootstrap floor; one pinned model; the candidate scores higher.
  const model = 'gpt-5-codex-2025-09-15'
  const cohort = (candidateId: string, cliVersion: string, score: (index: number) => number) =>
    Array.from(
      { length: 20 },
      (_, index) =>
        fromCodexSession({
          entries: codexSession(`${candidateId}-${cliVersion}-${index}`, cliVersion, model),
          candidateId,
          scenarioId: `s${index}`,
          seed: 0,
          score: score(index),
        }).runs,
    ).flat()
  const baseline = cohort('baseline', '0.171.0', (index) => 0.2 + index / 100)
  const analyze = (
    candidate: RunRecord[],
    extra: Parameters<typeof analyzeRuns>[0] = { runs: [] },
  ) =>
    analyzeRuns({
      ...extra,
      runs: [...baseline, ...candidate],
      baselineCandidateId: 'baseline',
      candidateCandidateId: 'candidate',
    })

  it('holds a lift whose arms ran different Codex builds', async () => {
    const report = await analyze(cohort('candidate', '0.172.0', () => 0.8))
    expect(report.lift?.modelComparison).toMatchObject({ eligible: true, checkedPairs: 20 })
    expect(report.lift?.harnessComparison).toMatchObject({
      eligible: false,
      checkedPairs: 20,
      unreportedPairs: 0,
    })
    expect(report.lift?.harnessComparison?.issues[0]?.reason).toBe(
      'baseline and candidate ran different harness versions',
    )
    expect(report.lift?.decisionEligible).toBe(false)
    expect(report.release.axes).toContainEqual(
      expect.objectContaining({ name: 'harness-identity', status: 'fail' }),
    )
    expect(report.recommendations.some((row) => row.kind === 'ship')).toBe(false)
    expect(report.recommendations).toContainEqual(
      expect.objectContaining({ kind: 'hold', evidencePath: 'lift.harnessComparison' }),
    )
  })

  it('decides a lift on one build, and a declared harness change', async () => {
    const same = await analyze(cohort('candidate', '0.171.0', () => 0.8))
    expect(same.lift?.harnessComparison).toMatchObject({ eligible: true, checkedPairs: 20 })
    expect(same.lift?.decisionEligible).toBe(true)

    const declared = await analyze(cohort('candidate', '0.172.0', () => 0.8), {
      runs: [],
      harnessTreatment: {
        baseline: { id: 'codex', version: '0.171.0' },
        candidate: { id: 'codex', version: '0.172.0' },
      },
    })
    expect(declared.lift?.harnessComparison).toMatchObject({ policy: 'treatment', eligible: true })
    expect(declared.lift?.decisionEligible).toBe(true)
  })

  it('reads records without a harness as unreported, never as a conflict', async () => {
    const strip = (runs: RunRecord[]) =>
      runs.map(
        ({ agentProfile: _, resolvedHarness: __, ...run }) => run as RunRecord,
      )
    const report = await analyzeRuns({
      runs: [...strip(baseline), ...strip(cohort('candidate', '0.172.0', () => 0.8))],
      baselineCandidateId: 'baseline',
      candidateCandidateId: 'candidate',
    })
    expect(report.lift?.harnessComparison).toMatchObject({
      eligible: true,
      checkedPairs: 0,
      unreportedPairs: 20,
    })
    expect(report.lift?.decisionEligible).toBe(true)
    expect(report.release.axes).toContainEqual(
      expect.objectContaining({ name: 'harness-identity', status: 'not_evaluated' }),
    )
  })
})
