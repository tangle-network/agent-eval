import { defineEvaluationClaim, type EvaluationClaim } from '../../experiment/claim'
import type { HarnessComparison, HarnessTreatment } from '../../integrity/harness-comparison'
import {
  captureModelTreatment,
  type ModelComparison,
  type ModelTreatment,
} from '../../integrity/model-comparison'
/**
 * Run a caller-owned candidate generator, compare its winner with the starting
 * surface on separate cases, apply a release rule, and optionally open a pull
 * request.
 */

import { openAutoPr } from '../auto-pr'
import { withUncapturedAgentSpend } from '../cell-aggregates'
import {
  assertIndependentEvaluationSplit,
  captureClaimEvidencePolicy,
  type FinalEvidencePolicy,
  type FinalEvidenceUse,
  reserveFinalEvidence,
} from '../final-evidence'
import { captureJudge } from '../judge-snapshot'
import { resolveRunDir } from '../run-dir'
import { createRunCostLedger, fsCampaignStorage } from '../storage'
import type { CampaignResult, Gate, MutableSurface, Scenario } from '../types'
import { finalComparisonCampaigns, runFinalComparison } from './run-final-comparison'
import type { RunOptimizationOptions, RunOptimizationResult } from './run-optimization'
import { runOptimization, searchCampaigns } from './run-optimization'

/** Default per-cell dispatch deadline (10 min). Generous enough that only a
 *  true hang trips it; a single agent turn that legitimately needs longer can
 *  raise `dispatchTimeoutMs`. Without it, one stalled dispatch hangs the loop
 *  (and the CI job above it) forever with no diagnostic. */
const DEFAULT_DISPATCH_TIMEOUT_MS = 600_000

export type RunImprovementLoopOptions<
  TScenario extends Scenario,
  TArtifact,
> = RunOptimizationOptions<TScenario, TArtifact> & {
  /** Holdout scenarios kept OUT of the training optimization pool — used
   *  ONLY to score baseline vs winner for the gate. */
  holdoutScenarios: TScenario[]
  claim?: EvaluationClaim
  finalEvidence?: FinalEvidencePolicy
  /** Snapshot identity for agents without model receipts. Receipts take precedence. */
  model?: string
  /** Declare a model change as part of the treatment before search starts. */
  modelTreatment?: ModelTreatment
  /** Require one reported model id per arm (two spellings of one snapshot count as two), even
   *  when neither arm reports a model call. Enabled by selfImprove. */
  requireReportedModel?: boolean
  /** Require matched pinned model rosters instead of single-model arms. */
  allowMixedServedModels?: boolean
  /** Declare a harness change as part of the treatment, checked against the builds each
   *  arm's runtime reported through `ctx.observeHarness`. */
  harnessTreatment?: HarnessTreatment
  /** Holdout policy. Default `'measured'`: baseline + winner are re-scored on
   *  `holdoutScenarios` and the gate decides on that held-out comparison.
   *  `'deferred'`: the improvement-set (search) campaigns run exactly as usual,
   *  but ZERO holdout cells are dispatched, the gate is forced to `'hold'`, and
   *  the result + provenance record carry `holdout: 'deferred'` with NO
   *  held-out lift — for callers that measure the held-out comparison in a
   *  separate later run instead of faking a static holdout scenario and
   *  recording a meaningless lift. */
  holdout?: 'measured' | 'deferred'
  /** Promotion gate. Substrate strongly recommends `defaultProductionGate`
   *  for production wiring (composes red-team / reward-hacking / canary /
   *  heldout). */
  gate: Gate<TArtifact, TScenario>
  /** What to do when the gate ships:
   *   - `'pr'`: open a PR via `openAutoPr`
   *   - `'none'`: just report — caller decides what to do with the winner
   *  Live-runtime self-mutation is intentionally unsupported. */
  autoOnPromote: 'pr' | 'none'
  /** GH owner / repo for the auto-PR. Required when autoOnPromote === 'pr'. */
  ghOwner?: string
  ghRepo?: string
  /** Placebo control. When supplied AND the winner differs from baseline, the
   *  loop scores a THIRD holdout arm: the winner surface with its content
   *  footprint-matched-blanked by this function (typically via `neutralizeText`).
   *  Its scores are exposed to the gate as `ctx.neutralizedJudgeScores`, letting
   *  a `neutralizationGate` reject a win whose lift survives blanking the content
   *  (decorative — driven by footprint, not content). Costs one extra holdout
   *  campaign; omit to skip. Return a byte/layout-matched blank of the winner. */
  neutralize?: (winnerSurface: MutableSurface, baselineSurface: MutableSurface) => MutableSurface
}

export interface RunImprovementLoopResult<TArtifact, TScenario extends Scenario>
  extends RunOptimizationResult<TArtifact, TScenario> {
  baselineOnHoldout: CampaignResult<TArtifact, TScenario>
  winnerOnHoldout: CampaignResult<TArtifact, TScenario>
  neutralizedOnHoldout?: CampaignResult<TArtifact, TScenario>
  neutralizedSurface?: MutableSurface
  gateResult: Awaited<ReturnType<Gate<TArtifact, TScenario>['decide']>>
  claim?: EvaluationClaim
  finalEvidence?: FinalEvidenceUse
  modelComparison: ModelComparison
  /** The harness builds the paired holdout cells reported; a different build holds promotion. */
  harnessComparison: HarnessComparison
  /** Present iff the loop ran with `holdout: 'deferred'`. When set,
   *  `baselineOnHoldout`/`winnerOnHoldout` are the shared EMPTY campaign (zero
   *  cells dispatched) and the gate verdict is the forced `'hold'`. */
  holdout?: 'deferred'
  /** Unified baseline→winner surface diff. Computed UNCONDITIONALLY (not only
   *  when `autoOnPromote === 'pr'`) so the diff that the gate decided on is
   *  always present on the result + in the emitted provenance record. Empty
   *  string when winner == baseline (no change to diff). */
  promotedDiff: string
  prResult?: ReturnType<typeof openAutoPr>
}

/**
 * Gated-promotion shell over `runOptimization`: scores the winner against the baseline on a holdout set, runs the release gate, and optionally opens a PR.
 */
export async function runImprovementLoop<TScenario extends Scenario, TArtifact>(
  opts: RunImprovementLoopOptions<TScenario, TArtifact>,
): Promise<RunImprovementLoopResult<TArtifact, TScenario>> {
  opts = {
    ...opts,
    judges: opts.judges?.map(captureJudge),
    modelTreatment: captureModelTreatment(opts.modelTreatment),
    ...(opts.claim || opts.finalEvidence
      ? {
          claim: opts.claim && defineEvaluationClaim(opts.claim),
          finalEvidence: captureClaimEvidencePolicy(opts.claim, opts.finalEvidence),
          scenarios: structuredClone(opts.scenarios),
          holdoutScenarios: structuredClone(opts.holdoutScenarios),
          ...(opts.search?.selectionScenarios
            ? {
                search: {
                  ...opts.search,
                  selectionScenarios: structuredClone(opts.search.selectionScenarios),
                },
              }
            : {}),
        }
      : {}),
  }
  // ── Safety pre-flight ─────────────────────────────────────────────
  if ((opts as { autoOnPromote?: string }).autoOnPromote === 'config') {
    throw new Error(
      "runImprovementLoop: autoOnPromote='config' requires isolated deployment, rollback, and independent validation. Use 'pr' or 'none'.",
    )
  }
  // Candidate history cannot be audited when tracing is disabled.
  if (opts.tracing === 'off' && opts.proposer) {
    throw new Error(
      "runImprovementLoop: tracing='off' is forbidden when a proposer is wired. The improvement loop without traces is unattributable; candidate surfaces cannot be cited back to spans and the optimization dataset goes unfed.",
    )
  }
  if (opts.autoOnPromote === 'pr' && (!opts.ghOwner || !opts.ghRepo)) {
    throw new Error("runImprovementLoop: autoOnPromote='pr' requires ghOwner + ghRepo.")
  }
  // train ∩ holdout must be empty. runOptimization trains on `opts.scenarios`;
  // the gate scores baseline-vs-winner ONLY on `opts.holdoutScenarios`. A shared
  // scenario means the optimizer adapted to a gate scenario, so the lift the gate
  // then reports is measured on data the optimization already saw — memorization
  // read as generalization. Fail loud before any rollout, not with an inflated
  // gate decision. (Mirrors the three-part split in complete optimization methods.)
  const holdoutIds = new Set(opts.holdoutScenarios.map((s) => s.id))
  const leaked = opts.scenarios.filter((s) => holdoutIds.has(s.id)).map((s) => s.id)
  if (leaked.length > 0) {
    throw new Error(
      `runImprovementLoop: training scenarios and holdoutScenarios must be disjoint (overlap: [${leaked.join(
        ', ',
      )}]) — a shared scenario leaks the held-out gate axis into the optimization, inflating reported lift.`,
    )
  }
  // The loop's one verdict is the comparison on holdoutScenarios. A sealed
  // search claim would be a second verdict on the same run, and a selection
  // scenario the gate also measures would pick the winner on the gate's units.
  const { search } = opts
  if (search?.testScenarios?.length || search?.finalEvidence || search?.reservedClaimUsd) {
    throw new Error(
      'runImprovementLoop: the loop claims on holdoutScenarios, so search.testScenarios, search.finalEvidence and search.reservedClaimUsd, which seal a second claim in the same run, must be unset; runOptimization makes a sealed search claim on its own',
    )
  }
  const selectionScenarios = search?.selectionScenarios ?? []
  const onHoldout = selectionScenarios.filter((s) => holdoutIds.has(s.id)).map((s) => s.id)
  if (onHoldout.length > 0) {
    const overlap = onHoldout.join(', ')
    throw new Error(
      `runImprovementLoop: search.selectionScenarios and holdoutScenarios must be disjoint (overlap: [${overlap}]) — the search would choose its winner on the units the gate then measures it on.`,
    )
  }
  // Every scenario the search ranks or trains on is development evidence.
  const developmentScenarios = [...opts.scenarios, ...selectionScenarios]

  if (typeof opts.runDir !== 'string' || opts.runDir.trim().length === 0) {
    throw new Error('runImprovementLoop: runDir is required and must be a non-empty string')
  }
  opts.runDir = resolveRunDir(opts.runDir, opts.repo)
  const storage = opts.storage ?? fsCampaignStorage()
  const costLedger =
    opts.costLedger ??
    createRunCostLedger({
      storage,
      runDir: opts.runDir,
      costCeilingUsd: opts.costCeiling,
    })

  // Per-cell dispatch deadline applied to EVERY campaign in the loop
  // (optimization + both holdout passes). A single non-settling dispatch — a
  // stalled model request, an exhausted runtime resource, a stream that never
  // closes — must fail its cell loud, not hang the whole loop (and the CI job)
  // indefinitely. Caller-overridable; default is generous so only true hangs
  // trip it.
  const dispatchTimeoutMs = opts.dispatchTimeoutMs ?? DEFAULT_DISPATCH_TIMEOUT_MS

  // ── (1) optimization loop produces a winner ────────────────────────
  opts.gate.admitHeldOut?.(opts.holdoutScenarios)
  if (opts.claim?.generalization === 'new-units') {
    assertIndependentEvaluationSplit(opts.claim, opts.holdoutScenarios, developmentScenarios)
  }
  if (opts.finalEvidence) {
    if (opts.holdout === 'deferred')
      throw new Error('final evidence requires a measured comparison')
    await reserveFinalEvidence(
      opts.finalEvidence,
      opts.claim,
      opts.holdoutScenarios,
      developmentScenarios,
    )
  }
  const optimization = await runOptimization({ ...opts, dispatchTimeoutMs, costLedger })
  const comparison = await runFinalComparison({
    ...opts,
    costLedger,
    dispatchTimeoutMs,
    baselineSurface: optimization.baselineSurface,
    winnerSurface: optimization.winnerSurface,
    scenarios: opts.holdoutScenarios,
  })
  const { winnerOnHoldout, gateResult, promotedDiff } = comparison

  let prResult: ReturnType<typeof openAutoPr> | undefined
  if (opts.autoOnPromote === 'pr' && gateResult.decision === 'ship') {
    prResult = openAutoPr({
      result: winnerOnHoldout,
      gate: gateResult,
      promotedDiff,
      ghOwner: opts.ghOwner!,
      ghRepo: opts.ghRepo!,
    })
  }

  return {
    ...optimization,
    ...comparison,
    prResult,
    cost: withUncapturedAgentSpend(costLedger.summary(), [
      ...searchCampaigns(optimization),
      ...finalComparisonCampaigns(comparison),
    ]),
  }
}
