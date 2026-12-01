import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { runBenchmarkAdapter } from '../src/benchmarks'
import * as routing from '../src/benchmarks/routing/index'
import { runProfileMatrix } from '../src/campaign'
import { inMemoryCampaignStorage } from '../src/campaign/storage'
import { type HarnessTreatment, analyzeRuns, runImprovementLoop } from '../src/contract'
import { exportProductBenchmark } from '../src/product-benchmark/export'
import type { RunRecord } from '../src/run-record'

// The harness a campaign cell ran, as its runtime reports it through `ctx.observeHarness`, read
// back from the profile matrix's records, a final comparison, a benchmark report and the product
// export. The receipt is agent-interface's preparation receipt shape.

const receipt = (harness: string, harnessVersion: string) => ({
  kind: 'agent-execution-preparation' as const,
  schemaVersion: 1 as const,
  backend: 'sandbox',
  harness,
  harnessVersion,
})
const model = 'gpt-4.1-2025-04-14'
const scenarios = ['t1', 't2', 's1', 'h1', 'h2'].map((id) => ({ id, kind: 'fixture' }))
const roots: string[] = []
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

describe('the harness a campaign cell ran', () => {
  it('records the observed build on the cell and the run, over the profile harness', async () => {
    const matrix = await runProfileMatrix({
      profiles: [
        { name: 'observed', model: { default: model }, harness: 'claude-code' },
        { name: 'declared', model: { default: model }, harness: 'claude-code' },
      ],
      scenarios: scenarios.slice(0, 2),
      storage: inMemoryCampaignStorage(),
      runDir: 'mem://harness-identity-matrix',
      commitSha: 'fixture',
      integrity: 'off',
      dispatch: async (profile, _scenario, context) => {
        if (profile.name === 'observed') context.observeHarness?.(receipt('codex', '0.172.0'))
        const paid = await context.cost.runPaidCall({
          actor: 'worker',
          model,
          execute: async () => 'done',
          receipt: () => ({ model, inputTokens: 3, outputTokens: 2, actualCostUsd: 0.001 }),
        })
        if (!paid.succeeded) throw paid.error
        return paid.value
      },
      judges: [
        {
          name: 'done',
          dimensions: [{ key: 'done', description: 'The agent finished' }],
          score: () => ({ composite: 1, dimensions: { done: 1 }, notes: '' }),
        },
      ],
    })
    const byProfile = (name: string) =>
      matrix.records.filter((record) => record.agentProfile?.profileId.startsWith(`${name}-`))
    const observed = byProfile('observed')
    const declared = byProfile('declared')
    expect(observed).toHaveLength(2)
    expect(declared).toHaveLength(2)
    for (const record of observed) {
      expect(record.resolvedHarness).toEqual({ id: 'codex', version: '0.172.0' })
      expect(record.agentProfile?.harness).toEqual({ id: 'codex', version: '0.172.0' })
    }
    // Nothing observed the declared profile's harness: the cell names the profile's harness,
    // and the record claims no observation.
    for (const record of declared) {
      expect(record.resolvedHarness).toBeUndefined()
      expect(record.agentProfile?.harness).toEqual({ id: 'claude-code' })
    }

    const several = await runProfileMatrix({
      profiles: [
        { name: 'one-build', model: { default: model } },
        { name: 'two-builds', model: { default: model } },
      ],
      scenarios: scenarios.slice(0, 1),
      storage: inMemoryCampaignStorage(),
      runDir: 'mem://harness-identity-several',
      commitSha: 'fixture',
      integrity: 'off',
      dispatch: async (profile, _scenario, context) => {
        context.observeHarness?.(receipt('codex', '0.1.0'))
        if (profile.name === 'two-builds') context.observeHarness?.(receipt('codex', '0.2.0'))
        const paid = await context.cost.runPaidCall({
          actor: 'worker',
          model,
          execute: async () => 'done',
          receipt: () => ({ model, inputTokens: 3, outputTokens: 2, actualCostUsd: 0.001 }),
        })
        if (!paid.succeeded) throw paid.error
        return paid.value
      },
      judges: [
        {
          name: 'done',
          dimensions: [{ key: 'done', description: 'The agent finished' }],
          score: () => ({ composite: 1, dimensions: { done: 1 }, notes: '' }),
        },
      ],
    })
    const one = several.records.find((record) =>
      record.agentProfile?.profileId.startsWith('one-build-'),
    )!
    const two = several.records.find((record) =>
      record.agentProfile?.profileId.startsWith('two-builds-'),
    )!
    expect(two.resolvedHarnesses).toEqual([
      { id: 'codex', version: '0.1.0' },
      { id: 'codex', version: '0.2.0' },
    ])
    expect(two.agentProfile?.harness).toBeUndefined()
    const compared = await analyzeRuns({
      runs: [one, two],
      baselineCandidateId: one.candidateId,
      candidateCandidateId: two.candidateId,
    })
    expect(compared.lift?.harnessComparison.eligible).toBe(false)
    expect(compared.lift?.harnessComparison.unreportedPairs).toBe(0)

    const runDir = mkdtempSync(join(tmpdir(), 'harness-export-'))
    roots.push(runDir)
    writeFileSync(
      join(runDir, 'records.jsonl'),
      matrix.records.map((record: RunRecord) => JSON.stringify(record)).join('\n'),
    )
    const exported = exportProductBenchmark({
      runDir,
      outDir: join(runDir, 'bundle'),
      projectId: 'fixture-agent',
      benchmarkId: 'harness-identity',
      agentProfilePath: 'profiles/fixture.json',
      materializeSourceRuns: false,
      backendVersion: '1.0.0',
      substrate: {
        agentEval: '0.0.0-test',
        agentRuntime: '0.0.0-test',
        agentInterface: '0.0.0-test',
        sandbox: '0.0.0-test',
      },
    })
    const rows = readFileSync(exported.recordsPath, 'utf8')
      .trim()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as {
            runId: string
            agentProfile: { declared: { harness: string }; resolved: { harness: string } }
          },
      )
    const row = (record: RunRecord) => rows.find((r) => r.runId === record.runId)!
    expect(row(observed[0]!).agentProfile.declared.harness).toBe('codex')
    expect(row(observed[0]!).agentProfile.resolved.harness).toBe('codex')
    // A harness only declared is never written as the one that ran, and none is invented.
    expect(row(declared[0]!).agentProfile.declared.harness).toBe('claude-code')
    expect(row(declared[0]!).agentProfile.resolved.harness).toBe('unknown')
  })

  async function loop(winnerBuild: string, harnessTreatment?: HarnessTreatment) {
    let gateCalls = 0
    const result = await runImprovementLoop({
      scenarios: scenarios.slice(0, 3),
      holdoutScenarios: scenarios.slice(3),
      baselineSurface: 'BASE',
      storage: inMemoryCampaignStorage(),
      runDir: `mem://harness-identity-loop-${winnerBuild}`,
      proposer: { kind: 'fixed', propose: async () => ['WIN'] },
      populationSize: 1,
      maxGenerations: 1,
      autoOnPromote: 'none',
      model,
      ...(harnessTreatment ? { harnessTreatment } : {}),
      dispatchWithSurface: async (surface, _scenario, context) => {
        context.observeHarness?.(receipt('codex', surface === 'BASE' ? '0.171.0' : winnerBuild))
        return { quality: surface === 'BASE' ? 0.2 : 0.8 }
      },
      judges: [
        {
          name: 'quality',
          dimensions: [{ key: 'quality', description: 'Observed task quality' }],
          score: ({ artifact }) => ({
            composite: artifact.quality,
            dimensions: { quality: artifact.quality },
            notes: '',
          }),
        },
      ],
      gate: {
        name: 'custom-promotion',
        decide: async () => {
          gateCalls++
          return { decision: 'ship', reasons: [], contributingGates: [] }
        },
      },
    })
    return { result, gateCalls }
  }

  it('holds a promotion whose arms ran different harness builds, before the gate', async () => {
    const changed = await loop('0.172.0')
    expect(changed.result.winnerOnHoldout.cells[0]?.resolvedHarness).toEqual({
      id: 'codex',
      version: '0.172.0',
    })
    expect(changed.result.harnessComparison).toMatchObject({ eligible: false, checkedPairs: 2 })
    expect(changed.result.gateResult.decision).toBe('hold')
    expect(changed.gateCalls).toBe(0)
    expect(changed.result.gateResult.contributingGates).toContainEqual(
      expect.objectContaining({ name: 'harness-identity', status: 'fail' }),
    )

    const same = await loop('0.171.0')
    expect(same.result.harnessComparison).toMatchObject({ eligible: true, checkedPairs: 2 })
    expect(same.gateCalls).toBe(1)
    expect(same.result.gateResult.decision).toBe('ship')

    const declared = await loop('0.172.0', {
      baseline: { id: 'codex', version: '0.171.0' },
      candidate: { id: 'codex', version: '0.172.0' },
    })
    expect(declared.result.harnessComparison).toMatchObject({ policy: 'treatment', eligible: true })
    expect(declared.gateCalls).toBe(1)
  })

  it('names the served models and the harness builds a benchmark ran', async () => {
    const result = await runBenchmarkAdapter({
      adapter: new routing.RoutingAdapter(),
      splits: ['search', 'dev', 'holdout'],
      runDir: '/runs/harness-identity-benchmark',
      storage: inMemoryCampaignStorage(),
      respond: async ({ item, context }) => {
        context.observeHarness?.(receipt('opencode', '1.2.3'))
        const paid = await context.cost.runPaidCall({
          actor: 'unit-test',
          model,
          execute: async () => `route=${item.payload.route}`,
          receipt: () => ({ model, inputTokens: 3, outputTokens: 2, actualCostUsd: 0.001 }),
        })
        if (!paid.succeeded) throw paid.error
        return paid.value
      },
    })
    expect(result.report.servedModels).toEqual([model])
    expect(result.report.harnesses).toEqual([{ id: 'opencode', version: '1.2.3' }])
  })
})
