/**
 * Release confidence gate.
 *
 * This is the production-facing composition layer over the lower-level
 * primitives:
 *   - Dataset manifests prove corpus/version coverage.
 *   - RunRecord rows prove reproducible search/holdout outcomes.
 *   - Multi-shot trace evidence carries turn counts and ASI diagnostics.
 *   - HeldOutGate decisions remain the paired promotion authority.
 *
 * The gate is intentionally pure and conservative. Missing declared evidence
 * fails closed instead of being treated as a neutral zero.
 */

import type { DatasetManifest, DatasetScenario, DatasetSplit } from './dataset'
import { ValidationError, VerificationError } from './errors'
import type { HeldOutGateDecision } from './held-out-gate'
import { isRealnessGated, observedSplitScore } from './rollout/reward'
import { type RunRecord, type RunSplitTag, validateRunRecord } from './run-record'
import { summarizeNumberSeries } from './statistics'
import { countRepeats } from './statistics/repeat-counts'
import { FAILURE_CLASSES, type FailureClass } from './trace/schema'

/** Severity of an actionable finding attached to a run/trace. */
type AsiSeverity = 'info' | 'warning' | 'error' | 'critical'

/** Actionable side-info — a diagnosed finding the loop can act on. */
export interface ActionableSideInfo {
  /** Stable expectation/check id when available. */
  expectationId?: string
  /** Human-readable diagnosis of what happened. */
  message: string
  severity?: AsiSeverity
  /** Concrete trace excerpt, file path, tool call, screenshot id, etc. */
  evidence?: string
  /** Prompt/tool/context surface likely responsible. */
  responsibleSurface?: string
  /** Suggested fix in natural language. */
  suggestion?: string
  /** Whether this expectation was satisfied. Defaults to false for ASI rows. */
  matched?: boolean
  metadata?: Record<string, unknown>
}

export type ReleaseConfidenceStatus = 'pass' | 'warn' | 'fail'
export type ReleaseConfidenceAxisName =
  | 'corpus'
  | 'quality'
  | 'reliability'
  | 'generalization'
  | 'diagnostics'
  | 'efficiency'

export interface ReleaseTraceEvidence {
  scenarioId: string
  candidateId?: string
  split?: RunSplitTag
  score?: number
  ok?: boolean
  turnCount?: number
  costUsd?: number
  durationMs?: number
  /** Canonical task-failure class. Free-form detail belongs in ASI. */
  failureClass?: FailureClass
  asi?: ActionableSideInfo[]
  metadata?: Record<string, unknown>
}

export interface ReleaseConfidenceThresholds {
  /** Require a Dataset manifest or explicit scenarios. Default true. */
  requireCorpus?: boolean
  minScenarioCount?: number
  minSearchRuns?: number
  minHoldoutRuns?: number
  /** Require at least one holdout scenario/run. Default true. */
  requireHoldout?: boolean
  minPassRate?: number
  minMeanScore?: number
  /** Search mean may exceed holdout mean by at most this much. */
  maxOverfitGap?: number
  maxMeanCostUsd?: number
  maxP95WallMs?: number
  /** Low-score/failed rows must carry ASI. Default true. */
  requireAsiForFailures?: boolean
  /** Score below this is considered a failure for ASI coverage. Default 0.5. */
  failureScoreThreshold?: number
  /**
   * Repeats `repeatPassAllK` is read over: pass^k per scenario, from the runs (or trace rows)
   * of each scenarioId. Default 0, which computes nothing; `minPassAllK` requires it.
   */
  passAllKRepeats?: number
  /**
   * Minimum `repeatPassAllK`: how often each scenario succeeds in every one of k repeats,
   * scenarios weighted equally. A suite where one agent solves a fixed 70% of scenarios every
   * time and another solves every scenario 70% of the time has one pass rate; this tells them
   * apart. Fails closed when no scenario has k runs. Unset (the default) checks nothing.
   */
  minPassAllK?: number
}

export interface ReleaseConfidenceInput {
  target: string
  candidateId?: string
  baselineId?: string
  dataset?: DatasetManifest
  scenarios?: readonly DatasetScenario[]
  runs?: readonly RunRecord[]
  traces?: readonly ReleaseTraceEvidence[]
  gateDecision?: HeldOutGateDecision | null
  thresholds?: ReleaseConfidenceThresholds
}

export interface ReleaseConfidenceAxis {
  name: ReleaseConfidenceAxisName
  status: ReleaseConfidenceStatus
  score: number | null
  detail: string
}

export interface ReleaseConfidenceIssue {
  axis: ReleaseConfidenceAxisName
  severity: 'critical' | 'warning'
  code: string
  detail: string
}

export interface ReleaseConfidenceMetrics {
  scenarioCount: number
  /** Search rows with a finite search score. */
  searchRuns: number
  /** Holdout rows with a finite holdout score. */
  holdoutRuns: number
  /** Runs with neither a split-matched score nor an explicit task failure. */
  unscoredRuns: number
  /** Run rows, or trace rows when no runs exist, with no classified terminal result. */
  unclassifiedTerminalRuns: number
  /** Run rows, or trace rows when no runs exist, that ended unsuccessfully. */
  terminalFailureRuns: number
  /** Success fraction when every run or fallback trace row has a classified result. */
  reliabilityRate: number | null
  passRate: number | null
  meanScore: number | null
  searchMeanScore: number | null
  holdoutMeanScore: number | null
  overfitGap: number | null
  meanCostUsd: number | null
  p95WallMs: number | null
  failedRows: number
  failuresWithAsi: number
  singleShotTraces: number
  multiShotTraces: number
  splitCounts: Record<DatasetSplit, number>
  domainCounts: Record<string, number>
  failureClassCounts: Partial<Record<FailureClass, number>>
  responsibleSurfaceCounts: Record<string, number>
  /**
   * Runs excluded from `passRate` because the authenticity gate flagged them as
   * gamed. Surfaced, never silent: a release whose pass rate is computed over a
   * shrunken denominator has to say by how much, or the exclusion is just a
   * different way of hiding the same runs.
   */
  realnessGatedRuns: number
  /**
   * pass^k per scenario (k = `passAllKRepeats`), scenarios weighted equally over those with k
   * runs. Null when k is not set or no scenario has k runs. Distinct from `reliabilityRate`,
   * which counts terminal success per run.
   */
  repeatPassAllK: number | null
  /** Scenarios with k runs that `repeatPassAllK` was read over. */
  repeatPassAllKScenarios: number
}

export interface ReleaseConfidenceScorecard {
  target: string
  candidateId: string | null
  baselineId: string | null
  status: ReleaseConfidenceStatus
  promote: boolean
  axes: ReleaseConfidenceAxis[]
  issues: ReleaseConfidenceIssue[]
  metrics: ReleaseConfidenceMetrics
  dataset: DatasetManifest | null
  gateDecision: HeldOutGateDecision | null
  summary: string
}

const DEFAULT_THRESHOLDS: Required<ReleaseConfidenceThresholds> = {
  requireCorpus: true,
  minScenarioCount: 1,
  minSearchRuns: 1,
  minHoldoutRuns: 1,
  requireHoldout: true,
  minPassRate: 0.8,
  minMeanScore: 0.7,
  maxOverfitGap: 0.15,
  maxMeanCostUsd: Number.POSITIVE_INFINITY,
  maxP95WallMs: Number.POSITIVE_INFINITY,
  requireAsiForFailures: true,
  failureScoreThreshold: 0.5,
  passAllKRepeats: 0,
  minPassAllK: Number.NEGATIVE_INFINITY,
}

export function evaluateReleaseConfidence(
  input: ReleaseConfidenceInput,
): ReleaseConfidenceScorecard {
  const thresholds = { ...DEFAULT_THRESHOLDS, ...input.thresholds }
  if (
    thresholds.passAllKRepeats !== 0 &&
    !(Number.isSafeInteger(thresholds.passAllKRepeats) && thresholds.passAllKRepeats >= 1)
  ) {
    throw new ValidationError(
      `releaseConfidence: passAllKRepeats must be a positive integer, got ${thresholds.passAllKRepeats}`,
    )
  }
  if (Number.isFinite(thresholds.minPassAllK) && !(thresholds.passAllKRepeats >= 1)) {
    throw new ValidationError(
      'releaseConfidence: minPassAllK needs passAllKRepeats, the k repeats every success must hold over',
    )
  }
  const candidateId = input.candidateId ?? null
  const runs = filterCandidate(
    (input.runs ?? []).map(validateRunRecord),
    candidateId,
    input.baselineId,
  )
  const traces = filterTraceCandidate(
    (input.traces ?? []).map(validateReleaseTraceEvidence),
    candidateId,
    input.baselineId,
  )
  const scenarios = input.scenarios ?? []
  const scenarioCount = input.dataset?.scenarioCount ?? scenarios.length
  const splitCounts = input.dataset?.splitCounts ?? countScenarioSplits(scenarios)
  const searchScores = scoresFor(runs, 'search')
  const holdoutScores = scoresFor(runs, 'holdout')
  const runScores = runs.map(runSplitScore).filter(isFiniteNumber)
  const traceScores = traces.map((t) => t.score).filter(isFiniteNumber)
  const scoreUniverse = runs.length > 0 ? runScores : traceScores
  const qualityRuns = runs.filter((run) => runSplitScore(run) !== undefined)
  const unscoredRuns = runs.filter(
    (run) =>
      runSplitScore(run) === undefined &&
      !hasExplicitTaskFailure(run) &&
      !isFailedTerminalOutcome(run.terminalOutcome),
  ).length
  // Realness-gated runs are EXCLUDED from the pass rate — numerator AND
  // denominator — and the count of what was dropped ships beside the rate as
  // `metrics.realnessGatedRuns`. Counting a gamed run as a pass made faking a
  // success the cheapest way to improve a release scorecard; scoring it 0
  // instead would be the other error, silently deflating the rate with a run
  // the gate says carries no usable verdict at all.
  const honestRuns = runs.filter((run) => !isRealnessGated(run))
  const passOutcomes =
    runs.length > 0
      ? honestRuns.map((run) => runPassOutcome(run, thresholds.failureScoreThreshold))
      : traces.map((trace) => tracePassOutcome(trace, thresholds.failureScoreThreshold))
  const reliabilityRows =
    runs.length > 0
      ? runs.map((run) => terminalSuccess(run.terminalOutcome))
      : traces.map((trace) => trace.ok)
  const unclassifiedTerminalRuns = reliabilityRows.filter((outcome) => outcome === undefined).length
  const terminalFailureRuns = reliabilityRows.filter((outcome) => outcome === false).length
  const reliabilityRate =
    reliabilityRows.length === 0 || unclassifiedTerminalRuns > 0
      ? null
      : (reliabilityRows.length - terminalFailureRuns) / reliabilityRows.length
  const searchRuns = qualityRuns.filter((r) => r.splitTag === 'search').length
  const holdoutRuns = qualityRuns.filter((r) => r.splitTag === 'holdout').length
  const failed = failedRows(runs, traces, thresholds.failureScoreThreshold)
  const searchMeanScore = meanOrNull(searchScores)
  const holdoutMeanScore = meanOrNull(holdoutScores)
  const runCosts = runs.flatMap((run) =>
    run.costProvenance.usd === null ? [] : [run.costProvenance.usd],
  )
  const traceCosts = traces.map((trace) => trace.costUsd).filter(isFiniteNumber)
  const meanCostUsd =
    runs.length > 0
      ? runCosts.length === runs.length
        ? meanOrNull(runCosts)
        : null
      : meanOrNull(traceCosts)
  const wallTimes =
    runs.length > 0
      ? runs.map((run) => run.wallMs)
      : traces.map((trace) => trace.durationMs).filter(isFiniteNumber)
  const metrics: ReleaseConfidenceMetrics = {
    scenarioCount,
    searchRuns,
    holdoutRuns,
    unscoredRuns,
    unclassifiedTerminalRuns,
    terminalFailureRuns,
    reliabilityRate,
    passRate: passOutcomeRate(passOutcomes),
    realnessGatedRuns: runs.length - honestRuns.length,
    ...repeatPassAllKFor(
      runs.length > 0
        ? honestRuns.map((run) => ({
            scenarioId: run.scenarioId,
            pass: runPassOutcome(run, thresholds.failureScoreThreshold),
          }))
        : traces.map((trace) => ({
            scenarioId: trace.scenarioId,
            pass: tracePassOutcome(trace, thresholds.failureScoreThreshold),
          })),
      thresholds.passAllKRepeats,
    ),
    meanScore: meanOrNull(scoreUniverse),
    searchMeanScore,
    holdoutMeanScore,
    overfitGap: diffOrNull(searchMeanScore, holdoutMeanScore),
    meanCostUsd,
    p95WallMs: summarizeNumberSeries(wallTimes, { percentiles: [95] })?.percentiles?.[95] ?? null,
    failedRows: failed.length,
    failuresWithAsi: failed.filter((row) => row.hasAsi).length,
    singleShotTraces: traces.filter((t) => t.turnCount === 1).length,
    multiShotTraces: traces.filter((t) => (t.turnCount ?? 0) > 1).length,
    splitCounts,
    domainCounts: countDomains(scenarios),
    failureClassCounts: countFailureClasses(runs, traces, thresholds.failureScoreThreshold),
    responsibleSurfaceCounts: countResponsibleSurfaces(traces),
  }

  const issues: ReleaseConfidenceIssue[] = []
  checkCorpus(input, thresholds, metrics, issues)
  checkQuality(thresholds, metrics, issues)
  checkReliability(metrics, issues)
  checkRepeatPassAllK(metrics, thresholds, issues)
  checkGeneralization(input.gateDecision ?? null, thresholds, metrics, issues)
  checkDiagnostics(thresholds, metrics, issues)
  checkEfficiency(thresholds, metrics, issues)

  const axes = buildAxes(metrics, thresholds, issues)
  const status = issues.some((i) => i.severity === 'critical')
    ? 'fail'
    : issues.length > 0
      ? 'warn'
      : 'pass'

  return {
    target: input.target,
    candidateId,
    baselineId: input.baselineId ?? null,
    status,
    promote: status === 'pass' && (input.gateDecision ? input.gateDecision.promote : true),
    axes,
    issues,
    metrics,
    dataset: input.dataset ?? null,
    gateDecision: input.gateDecision ?? null,
    summary: renderSummary(input.target, status, metrics, issues),
  }
}

export function assertReleaseConfidence(input: ReleaseConfidenceInput): ReleaseConfidenceScorecard {
  const scorecard = evaluateReleaseConfidence(input)
  if (scorecard.status === 'fail') {
    throw new VerificationError(scorecard.summary)
  }
  return scorecard
}

function filterCandidate(
  runs: readonly RunRecord[],
  candidateId: string | null,
  baselineId?: string,
): RunRecord[] {
  if (candidateId) return runs.filter((r) => r.candidateId === candidateId)
  if (baselineId) return runs.filter((r) => r.candidateId !== baselineId)
  return [...runs]
}

function filterTraceCandidate(
  traces: readonly ReleaseTraceEvidence[],
  candidateId: string | null,
  baselineId?: string,
): ReleaseTraceEvidence[] {
  if (candidateId)
    return traces.filter((t) => t.candidateId === undefined || t.candidateId === candidateId)
  if (baselineId)
    return traces.filter((t) => t.candidateId === undefined || t.candidateId !== baselineId)
  return [...traces]
}

function validateReleaseTraceEvidence(
  trace: ReleaseTraceEvidence,
  index: number,
): ReleaseTraceEvidence {
  const value = trace as unknown as Record<string, unknown>
  if (Object.hasOwn(value, 'failureMode')) {
    throw new ValidationError(
      `traces[${index}].failureMode is not supported; use canonical failureClass`,
    )
  }
  if (trace.failureClass !== undefined && !FAILURE_CLASSES.includes(trace.failureClass)) {
    throw new ValidationError(
      `traces[${index}].failureClass must be one of ${FAILURE_CLASSES.join(', ')}`,
    )
  }
  return trace
}

function checkCorpus(
  input: ReleaseConfidenceInput,
  thresholds: Required<ReleaseConfidenceThresholds>,
  metrics: ReleaseConfidenceMetrics,
  issues: ReleaseConfidenceIssue[],
): void {
  if (thresholds.requireCorpus && !input.dataset && (input.scenarios?.length ?? 0) === 0) {
    issues.push({
      axis: 'corpus',
      severity: 'critical',
      code: 'missing_corpus',
      detail: 'No Dataset manifest or scenarios supplied.',
    })
  }
  if (metrics.scenarioCount < thresholds.minScenarioCount) {
    issues.push({
      axis: 'corpus',
      severity: 'critical',
      code: 'few_scenarios',
      detail: `${metrics.scenarioCount} scenario(s) < min ${thresholds.minScenarioCount}.`,
    })
  }
  if (thresholds.requireHoldout && metrics.splitCounts.holdout === 0) {
    issues.push({
      axis: 'corpus',
      severity: 'critical',
      code: 'missing_holdout_split',
      detail: 'Corpus has no holdout scenarios.',
    })
  }
}

function checkQuality(
  thresholds: Required<ReleaseConfidenceThresholds>,
  metrics: ReleaseConfidenceMetrics,
  issues: ReleaseConfidenceIssue[],
): void {
  if (metrics.searchRuns < thresholds.minSearchRuns) {
    issues.push({
      axis: 'quality',
      severity: 'critical',
      code: 'few_search_runs',
      detail: `${metrics.searchRuns} search run(s) < min ${thresholds.minSearchRuns}.`,
    })
  }
  if (metrics.unscoredRuns > 0) {
    issues.push({
      axis: 'quality',
      severity: 'critical',
      code: 'unscored_runs',
      detail: `${metrics.unscoredRuns} supplied run(s) have no task result.`,
    })
  }
  if (metrics.passRate === null || metrics.meanScore === null) {
    issues.push({
      axis: 'quality',
      severity: 'critical',
      code: 'missing_quality_scores',
      detail: 'No task-quality scores are available for pass-rate and mean-score checks.',
    })
  }
  if (metrics.passRate !== null && metrics.passRate < thresholds.minPassRate) {
    issues.push({
      axis: 'quality',
      severity: 'critical',
      code: 'low_pass_rate',
      detail: `passRate ${fmt(metrics.passRate)} < ${fmt(thresholds.minPassRate)}.`,
    })
  }
  if (metrics.meanScore !== null && metrics.meanScore < thresholds.minMeanScore) {
    issues.push({
      axis: 'quality',
      severity: 'critical',
      code: 'low_mean_score',
      detail: `meanScore ${fmt(metrics.meanScore)} < ${fmt(thresholds.minMeanScore)}.`,
    })
  }
}

function checkReliability(
  metrics: ReleaseConfidenceMetrics,
  issues: ReleaseConfidenceIssue[],
): void {
  if (metrics.reliabilityRate === null) {
    issues.push({
      axis: 'reliability',
      severity: 'critical',
      code: 'missing_reliability_evidence',
      detail:
        metrics.unclassifiedTerminalRuns > 0
          ? `${metrics.unclassifiedTerminalRuns} supplied run(s) have no classified terminal result.`
          : 'No classified terminal results are available.',
    })
  }
  if (metrics.terminalFailureRuns > 0) {
    issues.push({
      axis: 'reliability',
      severity: 'critical',
      code: 'terminal_run_failures',
      detail: `${metrics.terminalFailureRuns} run(s) ended failed, cancelled, or incomplete.`,
    })
  }
}

function checkGeneralization(
  gateDecision: HeldOutGateDecision | null,
  thresholds: Required<ReleaseConfidenceThresholds>,
  metrics: ReleaseConfidenceMetrics,
  issues: ReleaseConfidenceIssue[],
): void {
  if (thresholds.requireHoldout && metrics.holdoutRuns < thresholds.minHoldoutRuns) {
    issues.push({
      axis: 'generalization',
      severity: 'critical',
      code: 'few_holdout_runs',
      detail: `${metrics.holdoutRuns} holdout run(s) < min ${thresholds.minHoldoutRuns}.`,
    })
  }
  if (metrics.overfitGap !== null && metrics.overfitGap > thresholds.maxOverfitGap) {
    issues.push({
      axis: 'generalization',
      severity: 'critical',
      code: 'overfit_gap',
      detail: `search-holdout gap ${fmt(metrics.overfitGap)} > ${fmt(thresholds.maxOverfitGap)}.`,
    })
  }
  if (gateDecision && !gateDecision.promote) {
    issues.push({
      axis: 'generalization',
      severity: 'critical',
      code: `gate_${gateDecision.rejectionCode ?? 'reject'}`,
      detail: gateDecision.reason,
    })
  }
}

function checkDiagnostics(
  thresholds: Required<ReleaseConfidenceThresholds>,
  metrics: ReleaseConfidenceMetrics,
  issues: ReleaseConfidenceIssue[],
): void {
  if (!thresholds.requireAsiForFailures) return
  if (metrics.failedRows > metrics.failuresWithAsi) {
    issues.push({
      axis: 'diagnostics',
      severity: 'critical',
      code: 'missing_failure_asi',
      detail: `${metrics.failedRows - metrics.failuresWithAsi} failed row(s) have no actionable side information.`,
    })
  }
}

function checkEfficiency(
  thresholds: Required<ReleaseConfidenceThresholds>,
  metrics: ReleaseConfidenceMetrics,
  issues: ReleaseConfidenceIssue[],
): void {
  if (Number.isFinite(thresholds.maxMeanCostUsd) && metrics.meanCostUsd === null) {
    issues.push({
      axis: 'efficiency',
      severity: 'critical',
      code: 'missing_cost',
      detail: 'A finite cost limit was configured but no cost evidence is available.',
    })
  } else if (metrics.meanCostUsd !== null && metrics.meanCostUsd > thresholds.maxMeanCostUsd) {
    issues.push({
      axis: 'efficiency',
      severity: 'critical',
      code: 'cost_budget',
      detail: `meanCostUsd ${fmt(metrics.meanCostUsd)} > ${fmt(thresholds.maxMeanCostUsd)}.`,
    })
  }
  if (Number.isFinite(thresholds.maxP95WallMs) && metrics.p95WallMs === null) {
    issues.push({
      axis: 'efficiency',
      severity: 'critical',
      code: 'missing_latency',
      detail: 'A finite latency limit was configured but no latency evidence is available.',
    })
  } else if (metrics.p95WallMs !== null && metrics.p95WallMs > thresholds.maxP95WallMs) {
    issues.push({
      axis: 'efficiency',
      severity: 'critical',
      code: 'latency_budget',
      detail: `p95WallMs ${fmt(metrics.p95WallMs)} > ${fmt(thresholds.maxP95WallMs)}.`,
    })
  }
}

function buildAxes(
  metrics: ReleaseConfidenceMetrics,
  thresholds: Required<ReleaseConfidenceThresholds>,
  issues: ReleaseConfidenceIssue[],
): ReleaseConfidenceAxis[] {
  return [
    axis(
      'corpus',
      issues,
      bounded(metrics.scenarioCount / Math.max(1, thresholds.minScenarioCount)),
      `${metrics.scenarioCount} scenarios; holdout=${metrics.splitCounts.holdout}`,
    ),
    axis(
      'quality',
      issues,
      metrics.passRate === null || metrics.meanScore === null
        ? null
        : Math.min(metrics.passRate, metrics.meanScore),
      `passRate=${fmt(metrics.passRate)} meanScore=${fmt(metrics.meanScore)}`,
    ),
    axis(
      'reliability',
      issues,
      metrics.reliabilityRate,
      `successRate=${fmt(metrics.reliabilityRate)} terminalFailures=${metrics.terminalFailureRuns} unclassified=${metrics.unclassifiedTerminalRuns}`,
    ),
    axis(
      'generalization',
      issues,
      gapScore(metrics.overfitGap, thresholds.maxOverfitGap),
      `holdoutRuns=${metrics.holdoutRuns} overfitGap=${fmt(metrics.overfitGap)}`,
    ),
    axis(
      'diagnostics',
      issues,
      metrics.failedRows === 0 ? 1 : metrics.failuresWithAsi / metrics.failedRows,
      `failuresWithAsi=${metrics.failuresWithAsi}/${metrics.failedRows}`,
    ),
    axis(
      'efficiency',
      issues,
      efficiencyScore(metrics, thresholds),
      `meanCostUsd=${fmt(metrics.meanCostUsd)} p95WallMs=${fmt(metrics.p95WallMs)}`,
    ),
  ]
}

function axis(
  name: ReleaseConfidenceAxisName,
  issues: ReleaseConfidenceIssue[],
  score: number | null,
  detail: string,
): ReleaseConfidenceAxis {
  const own = issues.filter((i) => i.axis === name)
  const status = own.some((i) => i.severity === 'critical')
    ? 'fail'
    : own.length > 0
      ? 'warn'
      : 'pass'
  return { name, status, score: score === null ? null : bounded(score), detail }
}

function countScenarioSplits(scenarios: readonly DatasetScenario[]): Record<DatasetSplit, number> {
  const counts: Record<DatasetSplit, number> = { train: 0, dev: 0, test: 0, holdout: 0 }
  for (const scenario of scenarios) counts[scenario.split ?? 'train']++
  return counts
}

function countDomains(scenarios: readonly DatasetScenario[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const scenario of scenarios) {
    const domain = scenario.tags?.domain ?? scenario.tags?.category ?? 'uncategorized'
    out[domain] = (out[domain] ?? 0) + 1
  }
  return out
}

function countFailureClasses(
  runs: readonly RunRecord[],
  traces: readonly ReleaseTraceEvidence[],
  threshold: number,
): Partial<Record<FailureClass, number>> {
  const out: Partial<Record<FailureClass, number>> = {}
  for (const run of runs) {
    // Ungated: a failure-mode census counts what the runs REPORTED, which is
    // the only way a gamed run's inflated score is visible at all. It is not a
    // promotion number — `passRate` is, and that one excludes gated runs and
    // publishes the excluded count as `metrics.realnessGatedRuns`.
    if (runPassOutcome(run, threshold) === false) {
      const failureClass =
        run.failureClass !== undefined && run.failureClass !== 'success'
          ? run.failureClass
          : 'unknown'
      out[failureClass] = (out[failureClass] ?? 0) + 1
    }
  }
  for (const trace of traces) {
    if (tracePassOutcome(trace, threshold) === false) {
      const failureClass =
        trace.failureClass !== undefined && trace.failureClass !== 'success'
          ? trace.failureClass
          : 'unknown'
      out[failureClass] = (out[failureClass] ?? 0) + 1
    }
  }
  return out
}

function countResponsibleSurfaces(traces: readonly ReleaseTraceEvidence[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const trace of traces) {
    for (const asi of trace.asi ?? []) {
      const surface = asi.responsibleSurface ?? 'unknown'
      out[surface] = (out[surface] ?? 0) + 1
    }
  }
  return out
}

function failedRows(
  runs: readonly RunRecord[],
  traces: readonly ReleaseTraceEvidence[],
  threshold: number,
): Array<{ hasAsi: boolean }> {
  const out: Array<{ hasAsi: boolean }> = []
  for (const run of runs) {
    if (runPassOutcome(run, threshold) === false) {
      const asiMetric = run.outcome.raw.asi
      out.push({ hasAsi: typeof asiMetric === 'number' && asiMetric > 0 })
    }
  }
  for (const trace of traces) {
    if (tracePassOutcome(trace, threshold) === false) {
      out.push({ hasAsi: (trace.asi?.length ?? 0) > 0 })
    }
  }
  return out
}

function passOutcomeRate(outcomes: readonly (boolean | null)[]): number | null {
  const classified = outcomes.filter((outcome): outcome is boolean => outcome !== null)
  if (classified.length === 0) return null
  return classified.filter(Boolean).length / classified.length
}

/** pass^k per scenario over the rows with a pass outcome; nothing when k is not set. */
function repeatPassAllKFor(
  rows: ReadonlyArray<{ scenarioId: string; pass: boolean | null }>,
  k: number,
): Pick<ReleaseConfidenceMetrics, 'repeatPassAllK' | 'repeatPassAllKScenarios'> {
  if (!(k >= 1)) return { repeatPassAllK: null, repeatPassAllKScenarios: 0 }
  const counts = countRepeats(
    rows.flatMap((row) =>
      row.pass === null ? [] : [{ task: row.scenarioId, unit: row.scenarioId, success: row.pass }],
    ),
    k,
  )
  return {
    repeatPassAllK: counts.passAllK,
    repeatPassAllKScenarios: counts.tasks.length - counts.incompleteTasks.length,
  }
}

function checkRepeatPassAllK(
  metrics: ReleaseConfidenceMetrics,
  thresholds: Required<ReleaseConfidenceThresholds>,
  issues: ReleaseConfidenceIssue[],
): void {
  if (!Number.isFinite(thresholds.minPassAllK)) return
  if (metrics.repeatPassAllK === null) {
    issues.push({
      axis: 'reliability',
      severity: 'critical',
      code: 'missing_repeat_evidence',
      detail: `No scenario has ${thresholds.passAllKRepeats} runs with a pass outcome, so pass^${thresholds.passAllKRepeats} is unmeasured.`,
    })
    return
  }
  if (metrics.repeatPassAllK < thresholds.minPassAllK) {
    issues.push({
      axis: 'reliability',
      severity: 'critical',
      code: 'repeat_pass_all_k_below_threshold',
      detail: `pass^${thresholds.passAllKRepeats} ${metrics.repeatPassAllK.toFixed(3)} over ${metrics.repeatPassAllKScenarios} scenario(s) is below ${thresholds.minPassAllK}.`,
    })
  }
}

function runPassOutcome(run: RunRecord, threshold: number): boolean | null {
  if (hasExplicitTaskFailure(run)) return false
  const score = runSplitScore(run)
  return score === undefined ? null : score >= threshold
}

function hasExplicitTaskFailure(run: RunRecord): boolean {
  return run.failureClass !== undefined && run.failureClass !== 'success'
}

function tracePassOutcome(trace: ReleaseTraceEvidence, threshold: number): boolean | null {
  if (trace.failureClass !== undefined && trace.failureClass !== 'success') return false
  if (trace.ok === false) return false
  if (isFiniteNumber(trace.score)) return trace.score >= threshold
  return trace.ok === true ? true : null
}

function isFailedTerminalOutcome(
  outcome: RunRecord['terminalOutcome'],
): outcome is 'failed' | 'cancelled' | 'incomplete' {
  return outcome === 'failed' || outcome === 'cancelled' || outcome === 'incomplete'
}

function terminalSuccess(outcome: RunRecord['terminalOutcome']): boolean | undefined {
  if (outcome === 'succeeded') return true
  if (isFailedTerminalOutcome(outcome)) return false
  return undefined
}

function scoresFor(runs: readonly RunRecord[], split: RunSplitTag): number[] {
  return runs
    .filter((run) => run.splitTag === split)
    .map(runSplitScore)
    .filter(isFiniteNumber)
}

/**
 * RAW and split-exact (`observedSplitScore`): this feeds the per-split means,
 * the overfit gap, and the pass threshold — descriptions of what the runs
 * reported. A gamed run inflating them is visible next to `realnessGatedRuns`,
 * and the promotion number (`passRate`) excludes gated runs entirely.
 */
function runSplitScore(run: RunRecord): number | undefined {
  const score = observedSplitScore(run, run.splitTag === 'holdout' ? 'holdout' : 'search')
  return isFiniteNumber(score) ? score : undefined
}

function meanOrNull(xs: readonly number[]): number | null {
  if (xs.length === 0) return null
  return xs.reduce((sum, x) => sum + x, 0) / xs.length
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function diffOrNull(a: number | null, b: number | null): number | null {
  if (a === null || b === null) return null
  return a - b
}

function gapScore(gap: number | null, maxGap: number): number | null {
  if (gap === null) return null
  if (maxGap <= 0) return gap <= 0 ? 1 : 0
  return bounded(1 - Math.max(0, gap) / maxGap)
}

function efficiencyScore(
  metrics: ReleaseConfidenceMetrics,
  thresholds: Required<ReleaseConfidenceThresholds>,
): number | null {
  const cost = Number.isFinite(thresholds.maxMeanCostUsd)
    ? metrics.meanCostUsd === null
      ? null
      : bounded(thresholds.maxMeanCostUsd / Math.max(metrics.meanCostUsd, 1e-12))
    : 1
  const latency = Number.isFinite(thresholds.maxP95WallMs)
    ? metrics.p95WallMs === null
      ? null
      : bounded(thresholds.maxP95WallMs / Math.max(metrics.p95WallMs, 1e-12))
    : 1
  if (cost === null || latency === null) return null
  return Math.min(cost, latency)
}

function bounded(x: number): number {
  if (!Number.isFinite(x)) return 0
  return Math.max(0, Math.min(1, x))
}

function renderSummary(
  target: string,
  status: ReleaseConfidenceStatus,
  metrics: ReleaseConfidenceMetrics,
  issues: ReleaseConfidenceIssue[],
): string {
  const prefix = `release confidence ${status}: ${target}`
  const metricText = `scenarios=${metrics.scenarioCount} searchRuns=${metrics.searchRuns} holdoutRuns=${metrics.holdoutRuns} passRate=${fmt(metrics.passRate)} meanScore=${fmt(metrics.meanScore)}`
  if (issues.length === 0) return `${prefix}; ${metricText}`
  return `${prefix}; ${metricText}; issues=${issues.map((i) => i.code).join(',')}`
}

function fmt(x: number | null): string {
  if (x === null) return 'n/a'
  return x.toFixed(4)
}
