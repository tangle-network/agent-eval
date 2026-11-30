import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { AgentProfile } from '../src/agent-profile'
import type { RunRecord } from '../src/run-record'
import {
  diffScorecard,
  formatScorecardDiff,
  loadScorecard,
  recordRunsToScorecard,
} from '../src/scorecard'

// The scorecard's whole path on a real append-only log: two commits' runs are recorded, the
// log is folded back, and each cell's latest commit is diffed against its predecessor.

const root = mkdtempSync(join(tmpdir(), 'scorecard-diff-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const profile: AgentProfile = {
  name: 'repeats',
  version: 'v1',
  model: { default: 'model-under-test' },
}

function run(scenarioId: string, commitSha: string, seed: number, score: number): RunRecord {
  return {
    runId: `${scenarioId}-${commitSha}-${seed}`,
    experimentId: 'scorecard-diff',
    candidateId: 'candidate',
    scenarioId,
    seed,
    model: 'model-under-test',
    promptHash: 'prompt',
    configHash: 'config',
    commitSha,
    wallMs: 1,
    costUsd: 0,
    costProvenance: { kind: 'observed', usd: 0 },
    tokenUsage: { input: 1, output: 1 },
    terminalOutcome: 'succeeded',
    outcome: { holdoutScore: score, raw: { score } },
    splitTag: 'holdout',
  }
}

const repeat = (value: number, count: number) => Array.from({ length: count }, () => value)

// Per scenario: the baseline commit's repeat scores, then the current commit's.
type Cells = Record<string, [number[], number[]]>
const cells: Cells = {
  // Binary repeats 6/10 -> 10/10: both medians are 1, so a median verdict saw no move.
  'six-to-ten': [[...repeat(1, 6), ...repeat(0, 4)], repeat(1, 10)],
  'ten-to-six': [repeat(1, 10), [...repeat(1, 6), ...repeat(0, 4)]],
  // 0/10 -> 10/10: zero spread on both sides, which Welch's test cannot judge.
  'zero-to-ten': [repeat(0, 10), repeat(1, 10)],
  // Continuous repeats whose medians are equal (0.5) while the mean rises 0.275 -> 0.725.
  'continuous-mean-rise': [
    [...repeat(0.5, 11), ...repeat(0, 9)],
    [...repeat(0.5, 11), ...repeat(1, 9)],
  ],
  // Constant continuous repeats: Welch has no answer (main threw on 0 -> 0.5 and read 0.8 -> 0.3
  // from rounding residue); an exact rank test does.
  'constant-shift': [repeat(0, 10), repeat(0.5, 10)],
  'deterministic-drop': [repeat(0.8, 10), repeat(0.3, 10)],
  // One baseline repeat: no test, so the median rule decides as it did (1 -> 1, flat).
  'one-repeat-baseline': [[1], [...repeat(1, 9), 0]],
  // 30/50 -> 18/50: Fisher p = 0.027; Cohen's d is -0.49, which a d gate of 0.5 cancelled.
  'binary-moderate-drop': [
    [...repeat(1, 30), ...repeat(0, 20)],
    [...repeat(1, 18), ...repeat(0, 32)],
  ],
}

let logs = 0
/** Record the baseline and current commits of `chosen` into a fresh log, fold it and diff it. */
function diffOf(chosen: string[]) {
  const log = join(root, `scorecard-${(logs += 1)}.jsonl`)
  const commits = [
    ['base', '2026-11-29T00:00:00.000Z'],
    ['head', '2026-11-30T00:00:00.000Z'],
  ] as const
  commits.forEach(([commitSha, timestamp], side) => {
    const runs = chosen.flatMap((scenarioId) =>
      cells[scenarioId]![side]!.map((score, seed) => run(scenarioId, commitSha, seed, score)),
    )
    recordRunsToScorecard(log, runs, { profile, commitSha, timestamp })
  })
  const diff = diffScorecard(loadScorecard(log))
  const cell = (scenarioId: string) => {
    const found = diff.cells.find((c) => c.scenarioId === scenarioId)
    if (!found) throw new Error(`no diff cell for ${scenarioId}`)
    return found
  }
  return { diff, cell }
}

describe('diffScorecard on a recorded scorecard log', () => {
  it('never calls 6/10 -> 10/10 a regression; Fisher exact decides binary repeats', () => {
    const { cell } = diffOf(['six-to-ten', 'ten-to-six'])
    const six = cell('six-to-ten')
    expect(six.verdict).not.toBe('regressed')
    expect(six.verdict).toBe('flat')
    expect(six.test).toBe('fisher-exact')
    expect(six.pValue).toBeCloseTo(0.0867, 3)
    expect(six.meanDelta).toBeCloseTo(0.4, 10)
    expect(six.delta).toBe(0)
    expect(six.baselineRepeats).toEqual({ successes: 6, repeats: 10, consistency: 'mixed' })
    expect(six.currentRepeats).toEqual({ successes: 10, repeats: 10, consistency: 'allPass' })
    expect(six.passAllK).toEqual({ k: 10, baseline: false, current: true })
    expect(six.consistencyChanged).toEqual({ from: 'mixed', to: 'allPass' })

    const ten = cell('ten-to-six')
    expect(ten.verdict).toBe('flat')
    expect(ten.pValue).toBeCloseTo(0.0867, 3)
    expect(ten.meanDelta).toBeCloseTo(-0.4, 10)
    expect(ten.consistencyChanged).toEqual({ from: 'allPass', to: 'mixed' })
  })

  it('calls 0/10 -> 10/10 an improvement', () => {
    const zero = diffOf(['zero-to-ten']).cell('zero-to-ten')
    expect(zero.verdict).toBe('improved')
    expect(zero.test).toBe('fisher-exact')
    expect(zero.pValue).toBeCloseTo(2 / 184_756, 9)
    expect(zero.meanDelta).toBe(1)
    expect(zero.passAllK).toEqual({ k: 10, baseline: false, current: true })
    expect(zero.consistencyChanged).toEqual({ from: 'allFail', to: 'allPass' })
  })

  it('takes the sign of a continuous move from the tested means, not the medians', () => {
    const rise = diffOf(['continuous-mean-rise']).cell('continuous-mean-rise')
    expect(rise.delta).toBe(0)
    expect(rise.meanDelta).toBeCloseTo(0.45, 10)
    expect(rise.test).toBe('welch')
    expect(rise.pValue).not.toBeNull()
    expect(rise.pValue!).toBeLessThan(0.001)
    expect(rise.verdict).toBe('improved')
    expect(rise.currentRepeats).toBeNull()
    expect(rise.passAllK).toBeNull()
    expect(rise.consistencyChanged).toBeNull()
  })

  it('tests zero-spread continuous repeats with an exact rank test', () => {
    const { cell } = diffOf(['constant-shift', 'deterministic-drop'])
    const rise = cell('constant-shift')
    expect(rise.test).toBe('mann-whitney')
    expect(rise.pValue).toBeCloseTo(2 / 184_756, 9)
    expect(rise.meanDelta).toBe(0.5)
    expect(rise.verdict).toBe('improved')
    const drop = cell('deterministic-drop')
    expect(drop.test).toBe('mann-whitney')
    expect(drop.cohensD).toBeNull()
    expect(drop.verdict).toBe('regressed')
  })

  it('keeps the median rule when a side has one repeat', () => {
    const one = diffOf(['one-repeat-baseline']).cell('one-repeat-baseline')
    expect(one.test).toBe('raw-delta')
    expect(one.delta).toBe(0)
    expect(one.meanDelta).toBeCloseTo(-0.1, 10)
    expect(one.verdict).toBe('flat')
  })

  it("gates 0/1 moves on the pass-rate difference, not on Cohen's d", () => {
    const drop = diffOf(['binary-moderate-drop']).cell('binary-moderate-drop')
    expect(drop.test).toBe('fisher-exact')
    expect(drop.pValue).toBeCloseTo(0.0272, 3)
    expect(drop.cohensD).toBeCloseTo(-0.49, 2)
    expect(drop.meanDelta).toBeCloseTo(-0.24, 10)
    expect(drop.verdict).toBe('regressed')
  })

  it('summarises and prints the means and counts that decided', () => {
    const { diff } = diffOf(Object.keys(cells))
    expect(diff.summary).toEqual({ improved: 3, regressed: 2, flat: 3, new: 0 })
    const report = formatScorecardDiff(diff)
    expect(report).toContain('2 regressed · 3 improved · 3 flat · 0 new')
    expect(report).not.toMatch(/REGRESSED {2}(six-to-ten|one-repeat-baseline)/)
    expect(report).toMatch(
      /REGRESSED {2}binary-moderate-drop .* 30\/50 → 18\/50, mean 0\.600 → 0\.360 \(median 1\.000 → 0\.000\) {2}-0\.240 \(d=-0\.49, Fisher p=0\.027\)/,
    )
    expect(report).toMatch(
      /REGRESSED {2}deterministic-drop .* mean 0\.800 → 0\.300 {2}-0\.500 \(Mann-Whitney p=0\.000\)/,
    )
    expect(report).toMatch(
      /improved {2}zero-to-ten .* 0\/10 → 10\/10, mean 0\.000 → 1\.000 {2}\+1\.000 \(Fisher p=0\.000\) \[allFail → allPass\]/,
    )
    expect(report).toMatch(
      /improved {2}continuous-mean-rise .* mean 0\.275 → 0\.725 \(median 0\.500 → 0\.500\) {2}\+0\.450 \(d=\d\.\d\d, Welch p=0\.000\)/,
    )
  })
})
