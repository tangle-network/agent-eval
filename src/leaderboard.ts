/**
 * Cross-profile leaderboard — rank agent profiles (or any grouping) over a corpus
 * of RunRecords on pass-rate with a Wilson CI, beside the mean score (partial
 * credit) with its interval, joined with the cost / token / latency rollup every
 * benchmark wants next to the score.
 *
 * This is substrate, not benchmark-specific: any consumer of agent-eval gets a
 * cross-harness × model leaderboard without re-implementing grouping, binomial
 * CIs, or the observability join. The benchmark supplies only what "passed"
 * means; everything else composes existing primitives (`wilson`, the RunRecord
 * cost/token/wall fields, the AgentProfileCell grouping key).
 */
import { type RunRecord, runTaskScore } from './run-record'
import { summarizeScoreForms } from './statistics'

export interface LeaderboardRow {
  /** Group key — the agent-profile cellId by default, else a caller dimension. */
  key: string
  /** Display label: `harness · model` when the profile carries them, else the key. */
  label: string
  harness?: string
  model?: string
  rank: number
  /** Measured runs in this group. */
  n: number
  passRate: number
  passRateCi95: [number, number]
  /**
   * Mean task score (partial credit) over the runs that carry one, beside the all-or-nothing
   * pass rate: the two forms can rank groups differently. `null` when no run carried a score.
   */
  meanScore: number | null
  /** Student-t interval for `meanScore`; `null` below 2 scored runs. */
  meanScoreCi95: [number, number] | null
  /** Observability rollup — means over the group; null when no run reported it. */
  meanCostUsd: number | null
  meanTokensIn: number | null
  meanTokensOut: number | null
  meanWallMs: number | null
}

export interface LeaderboardOptions {
  /** Per-run pass predicate — the benchmark defines what "passed" means (real-build
   *  hit-rate, test-pass, etc.). The leaderboard owns only the grouping + stats. */
  passed: (record: RunRecord) => boolean
  /** Group key. Default: the agent-profile cellId (harness × model × dimensions),
   *  so persona/harness/model sweeps separate without parsing labels. */
  groupBy?: (record: RunRecord) => string
}

function mean(xs: number[]): number | null {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null
}

/**
 * Group `records`, compute pass-rate + Wilson CI + cost/token/latency means per
 * group, and rank by pass-rate (cost as the tiebreaker — cheaper wins a tie).
 * Pure projection: no I/O, deterministic, safe to call on any RunRecord[].
 */
export function leaderboard(records: RunRecord[], opts: LeaderboardOptions): LeaderboardRow[] {
  const keyOf = opts.groupBy ?? ((r: RunRecord) => r.agentProfile?.cellId ?? 'ungrouped')
  const groups = new Map<string, RunRecord[]>()
  for (const r of records) {
    const k = keyOf(r)
    const g = groups.get(k)
    if (g) g.push(r)
    else groups.set(k, [r])
  }

  const rows: LeaderboardRow[] = [...groups.entries()].map(([key, rs]) => {
    // The predicate's answer is read as truthy, as it always was; a record with no outcome has
    // no score.
    const forms = summarizeScoreForms(
      rs.map((r) => ({
        score: r.outcome ? (runTaskScore(r) ?? null) : null,
        passed: Boolean(opts.passed(r)),
      })),
    )
    const profile = rs[0]!.agentProfile
    const harness = profile?.harness?.id
    const model = profile?.model
    const knownCosts = rs.map((r) => r.costUsd).filter(isFiniteNumber)
    return {
      key,
      label: harness && model ? `${harness} · ${model}` : key,
      ...(harness ? { harness } : {}),
      ...(model ? { model } : {}),
      rank: 0,
      n: rs.length,
      // Every run has a pass here (the predicate decides), so neither form is null.
      passRate: forms.passRate!,
      passRateCi95: forms.passRateCi95!,
      meanScore: forms.meanScore,
      meanScoreCi95: forms.meanScoreCi95,
      meanCostUsd: knownCosts.length === rs.length ? mean(knownCosts) : null,
      meanTokensIn: mean(rs.map((r) => r.tokenUsage.input)),
      meanTokensOut: mean(rs.map((r) => r.tokenUsage.output)),
      meanWallMs: mean(rs.map((r) => r.wallMs)),
    }
  })

  rows.sort(
    (a, b) => b.passRate - a.passRate || (a.meanCostUsd ?? Infinity) - (b.meanCostUsd ?? Infinity),
  )
  rows.forEach((row, i) => {
    row.rank = i + 1
  })
  return rows
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}
