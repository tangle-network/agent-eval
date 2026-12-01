import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { BenchmarkAdapter, BenchmarkDatasetItem } from '../src/benchmarks'
import { runBenchmarkAdapter } from '../src/benchmarks'
import { campaignCellToRunRecord } from '../src/campaign/run-record'
import { leaderboard } from '../src/leaderboard'
import { evaluateReleaseConfidence } from '../src/release-confidence'
import { type RunRecord, runTaskScore } from '../src/run-record'

// The article's two 70% agents through the real benchmark runner at reps = 5 over ten items.
// Agent A solves a fixed seven items every time; agent B solves every item with probability 0.7
// (a seeded draw with exactly 35 of 50 solved). One pass rate; two very different agents.

const roots: string[] = []
afterAll(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))))

type Item = BenchmarkDatasetItem<{ index: number }>
const items: Item[] = Array.from({ length: 10 }, (_, index) => ({
  id: `item-${index}`,
  payload: { index },
  split: 'search',
}))
const adapter: BenchmarkAdapter<Item, { index: number }, string> = {
  id: 'integration/pass-all-k',
  family: 'custom',
  taskKind: 'custom',
  loadDataset: async (split) => (split === 'search' ? items : []),
  evaluate: async (_item, artifact) => ({
    score: artifact === 'solved' ? 1 : 0,
    passed: artifact === 'solved',
    raw: {},
  }),
}

// Seeded Bernoulli(0.7) draws for B: the first seed whose 50 draws hold exactly 35 successes.
function drawsWithTotal(total: number): boolean[][] {
  for (let seed = 1; ; seed++) {
    let state = seed
    const next = () => {
      // Park-Miller: every product stays below 2^53, so the draws are exact in JavaScript.
      state = (state * 48_271) % 2_147_483_647
      return state / 2_147_483_647
    }
    const draws = items.map(() => Array.from({ length: 5 }, () => next() < 0.7))
    if (draws.flat().filter(Boolean).length === total) return draws
  }
}
const bDraws = drawsWithTotal(35)

async function run(agent: 'A' | 'B') {
  const root = await mkdtemp(join(tmpdir(), `pass-all-k-${agent}-`))
  roots.push(root)
  const result = await runBenchmarkAdapter({
    adapter,
    runDir: join(root, 'run'),
    reps: 5,
    respond: ({ item, context }: { item: Item; context: { rep: number } }) =>
      (agent === 'A' ? item.payload.index < 7 : bDraws[item.payload.index]![context.rep]!)
        ? 'solved'
        : 'missed',
  })
  const records: RunRecord[] = result.campaign.cells.map((cell, index) =>
    campaignCellToRunRecord(cell, {
      runId: `${agent}-${index}`,
      experimentId: 'pass-all-k',
      candidateId: agent,
      model: 'fixture@2026-12-01',
      promptHash: 'prompt',
      configHash: 'config',
      commitSha: 'head',
      splitTag: 'search',
      scenarioId: cell.scenarioId,
    }),
  )
  return { report: result.report, records }
}

describe('pass^k where decisions are made', () => {
  it('separates the fixed-seven agent from the 70%-everywhere agent at one pass rate', async () => {
    const a = await run('A')
    const b = await run('B')
    // One pooled pass rate.
    expect(a.report.splits.search!.passRate).toBeCloseTo(0.7, 12)
    expect(b.report.splits.search!.passRate).toBeCloseTo(0.7, 12)

    // The benchmark report at reps = 5: pass^5 by item.
    const bAllPass = bDraws.filter((draws) => draws.every(Boolean)).length
    expect(a.report.repeatReliability).toMatchObject({
      k: 5,
      passAllK: 0.7,
      consistency: { allPass: 7, mixed: 0, allFail: 3 },
      incompleteTasks: [],
    })
    expect(b.report.repeatReliability!.passAllK).toBeCloseTo(bAllPass / 10, 12)
    expect(b.report.repeatReliability!.passAllK!).toBeLessThan(0.5)
    expect(b.report.repeatReliability!.consistency.mixed).toBeGreaterThan(0)

    // The leaderboard, opted in: the pass rates tie; pass^5 does not.
    const rows = leaderboard([...a.records, ...b.records], {
      passed: (record) => runTaskScore(record) === 1,
      groupBy: (record) => record.candidateId,
      reliability: { k: 5 },
    })
    const row = (key: string) => rows.find((r) => r.key === key)!
    expect(row('A').passRate).toBeCloseTo(row('B').passRate, 12)
    expect(row('A').observationUnit).toBe('cell')
    expect(row('A').reliability).toMatchObject({
      k: 5,
      tasks: 10,
      passAllK: 0.7,
      passAllKInterval: null,
    })
    expect(row('B').reliability!.passAllK).toBeCloseTo(bAllPass / 10, 12)

    // Release confidence with a pass^5 floor of 0.5: A clears it, B does not.
    const thresholds = { minPassAllK: 0.5, passAllKRepeats: 5 }
    const codes = (records: RunRecord[]) =>
      evaluateReleaseConfidence({ target: 'agent', runs: records, thresholds }).issues.map(
        (i) => i.code,
      )
    const aCard = evaluateReleaseConfidence({ target: 'agent', runs: a.records, thresholds })
    expect(aCard.metrics.repeatPassAllK).toBe(0.7)
    expect(aCard.metrics.repeatPassAllKScenarios).toBe(10)
    expect(codes(a.records)).not.toContain('repeat_pass_all_k_below_threshold')
    expect(codes(b.records)).toContain('repeat_pass_all_k_below_threshold')
    // Fails closed when no scenario has k runs.
    expect(
      evaluateReleaseConfidence({
        target: 'agent',
        runs: a.records.slice(0, 4),
        thresholds,
      }).issues.map((i) => i.code),
    ).toContain('missing_repeat_evidence')
  })

  it('reports a unit-clustered interval for pass^k when units are named, descriptive below 20', async () => {
    const a = await run('A')
    const [row] = leaderboard(a.records, {
      passed: (record) => runTaskScore(record) === 1,
      groupBy: () => 'A',
      reliability: {
        k: 5,
        unitOf: (record) => `family-${Number(record.scenarioId.slice(-1)) % 5}`,
      },
    })
    expect(row!.reliability!.passAllKInterval).toMatchObject({ units: 5, descriptive: true })
    // Unit means 1, 1, 0.5, 0.5, 0.5: resampling units with replacement reaches 0.9 at the top
    // (four draws of 1 and one of 0.5 fall inside the 95% band), not the 0.833 of a resample that
    // counted a unit drawn twice once.
    expect(row!.reliability!.passAllKInterval!.low).toBeLessThanOrEqual(0.6)
    expect(row!.reliability!.passAllKInterval!.high).toBeGreaterThanOrEqual(0.9)
    expect(() =>
      evaluateReleaseConfidence({
        target: 'agent',
        runs: a.records,
        thresholds: { passAllKRepeats: 2.5 },
      }),
    ).toThrow(/passAllKRepeats must be a positive integer/)
  })
})
