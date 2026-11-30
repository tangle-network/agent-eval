/**
 * @stable
 *
 * Eval scorecard — the persistent (persona × profile) score timeline.
 *
 * Every benchmark run folds into per-cell entries; a cell is
 * `(scenarioId, profileHash)` and its timeline carries one entry per commit.
 * The scorecard answers the question a single run cannot: did THIS change
 * regress persona P on profile F, even while the aggregate improved?
 *
 * Storage is an append-only JSONL log — one line per (cell, commit). Appends
 * never read-modify-write, so concurrent campaign runs cannot clobber each
 * other; `loadScorecard` folds the log into the queryable `Scorecard`, and a
 * malformed line never breaks the read. `diffScorecard` compares the latest
 * entry of each cell against its predecessor on the mean of its repeats: Fisher's
 * exact test when every score is 0 or 1, otherwise Cohen's d + Welch's t-test.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { AgentProfile } from './agent-profile'
import { agentProfileHash, agentProfileModelId } from './agent-profile'
import { welchsTTest } from './baseline'
import { type RunRecord, runTaskScore } from './run-record'
import { cohensD } from './statistics'
import { fisherExactTwoSided } from './statistics/inference'
import { medianInPlace } from './statistics/internal'
import { mean } from './statistics/mean'
import { mannWhitneyU } from './statistics/rank-tests'

// ── Types ────────────────────────────────────────────────────────────

/** One commit's measurement of one (scenario, profile) cell. */
export interface ScorecardEntry {
  commitSha: string
  /** ISO timestamp the entry was recorded. */
  timestamp: string
  /** Per-seed (or per-rep) scores for this cell at this commit. */
  scores: number[]
  /** Median of `scores` — the cell's headline score for the commit. */
  composite: number
  /** Per-dimension means, when the runs carried a judge breakdown. */
  perDimension?: Record<string, number>
  /** RunRecord ids folded into this entry — provenance. */
  runIds: string[]
}

/** A (scenario, profile) cell and its commit-ordered score timeline. */
export interface ScorecardCell {
  scenarioId: string
  profileHash: string
  /** Model id — denormalised from the profile for readable filtering. */
  model: string
  timeline: ScorecardEntry[]
}

/** The folded scorecard: every cell, plus the profile definitions by hash. */
export interface Scorecard {
  cells: ScorecardCell[]
  /** Profile definitions seen — keeps the scorecard self-describing. */
  profiles: Record<string, AgentProfile>
}

/** One append-only log line — a single cell's entry for a single commit. */
export interface ScorecardLogLine {
  scenarioId: string
  profileHash: string
  model: string
  profile: AgentProfile
  entry: ScorecardEntry
}

// ── Recording ────────────────────────────────────────────────────────

export interface RecordRunsOptions {
  /** The profile that produced these runs — keys the cell. */
  profile: AgentProfile
  commitSha: string
  /** Defaults to `new Date().toISOString()`. */
  timestamp?: string
}

// Cells rank on `runTaskScore` — RAW on purpose: a scorecard reports the
// measurement, and hiding a gamed run's score behind a 0 would make the gaming
// invisible in the report.

/** Mean of each judge dimension across the runs that reported one. */
function aggregatePerDimension(runs: RunRecord[]): Record<string, number> | undefined {
  const sums = new Map<string, { total: number; count: number }>()
  for (const run of runs) {
    const dims = run.outcome.judgeScores?.perDimMean
    if (!dims) continue
    for (const [dim, value] of Object.entries(dims)) {
      if (!Number.isFinite(value)) continue
      const acc = sums.get(dim) ?? { total: 0, count: 0 }
      acc.total += value
      acc.count += 1
      sums.set(dim, acc)
    }
  }
  if (sums.size === 0) return undefined
  const out: Record<string, number> = {}
  for (const [dim, acc] of sums) out[dim] = acc.total / acc.count
  return out
}

/**
 * Fold a benchmark's `RunRecord[]` into per-cell scorecard log lines — one
 * line per scenario the runs cover. All runs are attributed to the single
 * `profile` in `opts` (the harness ran them under it); the cell key is
 * `(scenarioId, agentProfileHash(profile))`.
 */
export function recordRuns(runs: RunRecord[], opts: RecordRunsOptions): ScorecardLogLine[] {
  const profileHash = agentProfileHash(opts.profile)
  const model = agentProfileModelId(opts.profile)
  const timestamp = opts.timestamp ?? new Date().toISOString()

  const byScenario = new Map<string, RunRecord[]>()
  for (const run of runs) {
    const scenarioId = run.scenarioId
    if (!scenarioId) continue // un-keyed run — cannot place it in a cell
    const bucket = byScenario.get(scenarioId)
    if (bucket) bucket.push(run)
    else byScenario.set(scenarioId, [run])
  }

  const lines: ScorecardLogLine[] = []
  for (const [scenarioId, scenarioRuns] of byScenario) {
    const scored = scenarioRuns
      .map((run) => ({ run, score: runTaskScore(run) }))
      .filter((s): s is { run: RunRecord; score: number } => s.score !== undefined)
    if (scored.length === 0) continue
    const scores = scored.map((s) => s.score)
    const entry: ScorecardEntry = {
      commitSha: opts.commitSha,
      timestamp,
      scores,
      composite: medianInPlace([...scores]),
      runIds: scored.map((s) => s.run.runId),
    }
    const perDimension = aggregatePerDimension(scenarioRuns)
    if (perDimension) entry.perDimension = perDimension
    lines.push({
      scenarioId,
      profileHash,
      model,
      profile: opts.profile,
      entry,
    })
  }
  return lines
}

// ── Storage ──────────────────────────────────────────────────────────

/** Append cell entries to the JSONL scorecard log. Creates the file/dir. */
function appendScorecard(logPath: string, lines: ScorecardLogLine[]): void {
  if (lines.length === 0) return
  mkdirSync(dirname(logPath), { recursive: true })
  appendFileSync(logPath, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`)
}

/** Record runs and append them to the log in one call. Returns the lines. */
export function recordRunsToScorecard(
  logPath: string,
  runs: RunRecord[],
  opts: RecordRunsOptions,
): ScorecardLogLine[] {
  const lines = recordRuns(runs, opts)
  appendScorecard(logPath, lines)
  return lines
}

/**
 * Fold the JSONL log into a queryable `Scorecard`. A missing file yields an
 * empty scorecard; a malformed line is skipped — a corrupt append never
 * breaks the read. Each cell's timeline is sorted chronologically.
 */
export function loadScorecard(logPath: string): Scorecard {
  if (!existsSync(logPath)) return { cells: [], profiles: {} }
  const cells = new Map<string, ScorecardCell>()
  const profiles: Record<string, AgentProfile> = {}

  for (const raw of readFileSync(logPath, 'utf8').split('\n')) {
    const line = raw.trim()
    if (!line) continue
    let parsed: ScorecardLogLine
    try {
      parsed = JSON.parse(line) as ScorecardLogLine
    } catch {
      continue // skip a malformed line rather than failing the whole read
    }
    if (!parsed?.scenarioId || !parsed.profileHash || !parsed.entry) continue
    const key = `${parsed.scenarioId}::${parsed.profileHash}`
    let cell = cells.get(key)
    if (!cell) {
      cell = {
        scenarioId: parsed.scenarioId,
        profileHash: parsed.profileHash,
        model: parsed.model,
        timeline: [],
      }
      cells.set(key, cell)
    }
    cell.timeline.push(parsed.entry)
    if (parsed.profile) profiles[parsed.profileHash] = parsed.profile
  }

  for (const cell of cells.values()) {
    cell.timeline.sort((a, b) => a.timestamp.localeCompare(b.timestamp))
  }
  return { cells: [...cells.values()], profiles }
}

// ── Diff ─────────────────────────────────────────────────────────────

export type CellVerdict = 'improved' | 'regressed' | 'flat' | 'new'

/** Which rule decided a cell's verdict. */
export type ScorecardDiffTest = 'fisher-exact' | 'welch' | 'mann-whitney' | 'raw-delta'

/** How a binary entry's repeats agree: every repeat passed, none did, or some did. */
export type ScoreConsistency = 'allPass' | 'mixed' | 'allFail'

/** An entry whose every score is 0 or 1, counted. */
export interface BinaryRepeats {
  successes: number
  repeats: number
  consistency: ScoreConsistency
}

export interface ScorecardCellDiff {
  scenarioId: string
  profileHash: string
  model: string
  /**
   * With ≥ 2 repeats a side, decided on the means: their difference gives the sign and `test`
   * the significance. With fewer, the median difference against `minDelta` decides.
   */
  verdict: CellVerdict
  /** Composite (median) of the latest entry. */
  current: number
  /** Composite (median) of the comparison entry — `null` when `verdict === 'new'`. */
  baseline: number | null
  /** Median difference `current − baseline` — `null` when new. Decides only with < 2 repeats a side. */
  delta: number | null
  /** Mean of the latest entry's scores. */
  currentMean: number
  /** Mean of the comparison entry's scores — `null` when new. */
  baselineMean: number | null
  /** `currentMean − baselineMean`, the difference the verdict tests — `null` when new. */
  meanDelta: number | null
  /** The rule that decided the verdict — `null` when new. */
  test: ScorecardDiffTest | null
  /** Cohen's d of current vs baseline samples — `null` when new or n < 2. */
  cohensD: number | null
  /** The deciding test's p-value — `null` when new, n < 2 or untestable. */
  pValue: number | null
  /** The latest entry counted, when every score in it is 0 or 1. */
  currentRepeats: BinaryRepeats | null
  /** The comparison entry counted, when every score in it is 0 or 1 — `null` when new. */
  baselineRepeats: BinaryRepeats | null
  /**
   * pass^k on each side: whether all k repeats passed. `null` unless both entries are binary
   * with the same repeat count k.
   */
  passAllK: { k: number; baseline: boolean; current: boolean } | null
  /** How the repeats' agreement moved, when both entries are binary and it changed; else `null`. */
  consistencyChanged: { from: ScoreConsistency; to: ScoreConsistency } | null
  currentCommit: string
  baselineCommit: string | null
}

export interface ScorecardDiff {
  cells: ScorecardCellDiff[]
  summary: { improved: number; regressed: number; flat: number; new: number }
}

export interface DiffScorecardOptions {
  /** Compare each cell against this commit instead of its immediate predecessor. */
  baselineCommit?: string
  /** |Cohen's d| at/above which a move of continuous scores counts as real. Default 0.5. */
  minEffect?: number
  /** p-value at/below which a move is significant. Default 0.05. */
  maxP?: number
  /**
   * |delta| at/above which a move counts when statistics are unavailable (a
   * cell with fewer than 2 samples on either side), and the pass-rate
   * difference at/above which a move of 0/1 scores counts. Default 0.05.
   */
  minDelta?: number
}

const isBinary = (scores: readonly number[]) =>
  scores.length > 0 && scores.every((score) => score === 0 || score === 1)

const isConstant = (scores: readonly number[]) => scores.every((score) => score === scores[0])

function binaryRepeats(scores: readonly number[]): BinaryRepeats | null {
  if (!isBinary(scores)) return null
  const successes = scores.filter((score) => score === 1).length
  const consistency: ScoreConsistency =
    successes === scores.length ? 'allPass' : successes === 0 ? 'allFail' : 'mixed'
  return { successes, repeats: scores.length, consistency }
}

/**
 * Compare the latest entry of every cell against its predecessor (or against
 * `baselineCommit`) and classify the move of the mean score. A move is
 * `improved`/`regressed` only when it clears both the effect-size and
 * significance gates; otherwise `flat`. With every score 0 or 1 the test is
 * Fisher's exact on the success counts and the effect the pass-rate
 * difference against `minDelta`; with zero spread on both sides, an exact
 * rank test (Welch has no answer there); otherwise Welch's t-test with
 * Cohen's d against `minEffect`. With fewer than 2 repeats on a side there is
 * no test, and the median difference against `minDelta` decides.
 * Cells with no prior entry are `new`.
 */
export function diffScorecard(
  scorecard: Scorecard,
  opts: DiffScorecardOptions = {},
): ScorecardDiff {
  const minEffect = opts.minEffect ?? 0.5
  const maxP = opts.maxP ?? 0.05
  const minDelta = opts.minDelta ?? 0.05

  const cells: ScorecardCellDiff[] = []
  for (const cell of scorecard.cells) {
    const timeline = cell.timeline
    if (timeline.length === 0) continue
    const current = timeline[timeline.length - 1]!

    const baseline = opts.baselineCommit
      ? [...timeline].reverse().find((e) => e.commitSha === opts.baselineCommit && e !== current)
      : timeline[timeline.length - 2]

    const currentRepeats = binaryRepeats(current.scores)
    const base = {
      scenarioId: cell.scenarioId,
      profileHash: cell.profileHash,
      model: cell.model,
      current: current.composite,
      currentMean: mean(current.scores),
      currentRepeats,
      currentCommit: current.commitSha,
    }

    if (!baseline) {
      cells.push({
        ...base,
        verdict: 'new',
        baseline: null,
        delta: null,
        baselineMean: null,
        meanDelta: null,
        test: null,
        cohensD: null,
        pValue: null,
        baselineRepeats: null,
        passAllK: null,
        consistencyChanged: null,
        baselineCommit: null,
      })
      continue
    }

    const baselineMean = mean(baseline.scores)
    const meanDelta = base.currentMean - baselineMean
    const baselineRepeats = binaryRepeats(baseline.scores)
    const canStat = baseline.scores.length >= 2 && current.scores.length >= 2
    let d: number | null = null
    let p: number | null = null
    let test: ScorecardDiffTest
    let verdict: CellVerdict

    const delta = current.composite - baseline.composite
    if (canStat) {
      d = cohensD(baseline.scores, current.scores)
      let effectClears: boolean
      if (baselineRepeats && currentRepeats) {
        // 0/1 repeats: Fisher's exact test on the success counts, and the effect is the pass-rate
        // difference itself. Cohen's d on 0/1 scores needs a move of about 25 points to reach 0.5,
        // so it cancelled significant moves such as 30/50 -> 18/50.
        test = 'fisher-exact'
        p = fisherExactTwoSided(
          currentRepeats.successes,
          currentRepeats.repeats - currentRepeats.successes,
          baselineRepeats.successes,
          baselineRepeats.repeats - baselineRepeats.successes,
        )
        effectClears = Math.abs(meanDelta) >= minDelta
      } else {
        if (isConstant(baseline.scores) && isConstant(current.scores)) {
          // Both sides have zero spread, so Welch has no answer; a rank test does. With every
          // repeat on one side beyond every repeat on the other, its exact p is 2 / C(n1+n2, n1).
          test = 'mann-whitney'
          p = meanDelta === 0 ? 1 : mannWhitneyU(baseline.scores, current.scores).p
          // cohensD reads summation residue as spread here (0.8 x 10 gave d = -5.4e15); with no
          // spread the standardized effect is unbounded, which the gate below reads as null.
          d = meanDelta === 0 ? 0 : null
        } else {
          test = 'welch'
          const t = welchsTTest(baseline.scores, current.scores)
          p = Number.isFinite(t.p) ? t.p : null
        }
        // `canStat` guarantees ≥ 2 samples per side, so a null d means zero
        // pooled spread across a real mean gap — an unbounded standardized
        // effect, which clears any finite threshold.
        effectClears = d === null || Math.abs(d) >= minEffect
      }
      const significant = effectClears && p !== null && p <= maxP && meanDelta !== 0
      verdict = significant ? (meanDelta > 0 ? 'improved' : 'regressed') : 'flat'
    } else {
      // Too few repeats for a test: the median difference against `minDelta` decides, as it did.
      test = 'raw-delta'
      verdict = Math.abs(delta) >= minDelta ? (delta > 0 ? 'improved' : 'regressed') : 'flat'
    }

    const passAllK =
      baselineRepeats && currentRepeats && baselineRepeats.repeats === currentRepeats.repeats
        ? {
            k: currentRepeats.repeats,
            baseline: baselineRepeats.consistency === 'allPass',
            current: currentRepeats.consistency === 'allPass',
          }
        : null
    cells.push({
      ...base,
      verdict,
      baseline: baseline.composite,
      delta,
      baselineMean,
      meanDelta,
      test,
      cohensD: d,
      pValue: p,
      baselineRepeats,
      passAllK,
      consistencyChanged:
        baselineRepeats &&
        currentRepeats &&
        baselineRepeats.consistency !== currentRepeats.consistency
          ? { from: baselineRepeats.consistency, to: currentRepeats.consistency }
          : null,
      baselineCommit: baseline.commitSha,
    })
  }

  const summary = { improved: 0, regressed: 0, flat: 0, new: 0 }
  for (const cell of cells) summary[cell.verdict] += 1
  return { cells, summary }
}

const TEST_LABELS: Record<ScorecardDiffTest, string> = {
  'fisher-exact': 'Fisher p',
  welch: 'Welch p',
  'mann-whitney': 'Mann-Whitney p',
  'raw-delta': 'p',
}

/**
 * Render a scorecard diff as a human-readable report — the block a feature
 * PR prints. Regressions are listed first; flat cells are summarised, not
 * enumerated. Each listed cell shows the means its verdict tested (as success
 * counts when its repeats are 0 or 1), and the medians when they differ.
 */
export function formatScorecardDiff(diff: ScorecardDiff): string {
  const lines: string[] = []
  const { summary } = diff
  lines.push(
    `Scorecard: ${summary.regressed} regressed · ${summary.improved} improved · ` +
      `${summary.flat} flat · ${summary.new} new`,
  )

  const fmt = (n: number) => n.toFixed(3)
  const noteworthy = diff.cells
    .filter((c) => c.verdict === 'regressed' || c.verdict === 'improved')
    .sort((a, b) => {
      // Regressions first, then by magnitude of the tested (mean) difference.
      if (a.verdict !== b.verdict) return a.verdict === 'regressed' ? -1 : 1
      return Math.abs(b.meanDelta ?? 0) - Math.abs(a.meanDelta ?? 0)
    })

  const signed = (n: number) => (n >= 0 ? `+${fmt(n)}` : fmt(n))
  for (const cell of noteworthy) {
    const mark = cell.verdict === 'regressed' ? 'REGRESSED' : 'improved'
    const counts =
      cell.baselineRepeats && cell.currentRepeats
        ? `${cell.baselineRepeats.successes}/${cell.baselineRepeats.repeats} → ` +
          `${cell.currentRepeats.successes}/${cell.currentRepeats.repeats}`
        : null
    const means = `mean ${fmt(cell.baselineMean ?? 0)} → ${fmt(cell.currentMean)}`
    const medians =
      cell.baseline !== null &&
      (fmt(cell.baseline) !== fmt(cell.baselineMean ?? 0) ||
        fmt(cell.current) !== fmt(cell.currentMean))
        ? ` (median ${fmt(cell.baseline)} → ${fmt(cell.current)})`
        : ''
    const test = TEST_LABELS[cell.test ?? 'raw-delta']
    const parts = [
      cell.cohensD !== null ? `d=${cell.cohensD.toFixed(2)}` : null,
      cell.pValue !== null ? `${test}=${cell.pValue.toFixed(3)}` : null,
    ].filter((part): part is string => part !== null)
    const stat = parts.length ? ` (${parts.join(', ')})` : ''
    const consistency = cell.consistencyChanged
      ? ` [${cell.consistencyChanged.from} → ${cell.consistencyChanged.to}]`
      : ''
    lines.push(
      `  ${mark}  ${cell.scenarioId} · ${cell.model} · ${cell.profileHash.slice(0, 8)}  ` +
        `${counts ? `${counts}, ` : ''}${means}${medians}  ` +
        `${cell.meanDelta !== null ? signed(cell.meanDelta) : '—'}${stat}${consistency}`,
    )
  }

  return lines.join('\n')
}
