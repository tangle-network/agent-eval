/**
 * `@tangle-network/agent-eval/campaign` — measurement + improvement loop.
 *
 * `runCampaign` is the measurement primitive (a surface scored over scenarios);
 * `runImprovementLoop` is the proposer-agnostic improvement loop on top of it.
 */

export {
  makeProposalFinding,
  type ProposalFinding,
  type ProposalFindingOrigin,
} from '../analyst/types'
export type { CostBreakdown, CostLedgerHandle, PendingCostCallView } from '../cost-ledger'
export type { ModelComparison, ModelTreatment } from '../integrity/model-comparison'
// ── Judge builders (single-call bridge to a canonical JudgeConfig) ────
export type { LlmJudgeDimension, LlmJudgeOptions } from '../llm-judge'
export { llmJudge } from '../llm-judge'
export {
  createReferenceEquivalenceJudge,
  PERSON_ANSWER_CRITERIA,
  type ReferenceCriterion,
  type ReferenceEquivalenceJudgeOptions,
  type ReferenceEquivalenceScenario,
} from '../reference-equivalence-judge'
export {
  type HarnessAssertion,
  type HarnessExpectation,
  type HarnessReport,
  type HarnessScenario,
  type HarnessScope,
  type HarnessTiming,
  runSandboxScenario,
} from '../sandbox-harness'
export type { SeriesDistribution } from '../statistics'
export {
  type CampaignProblemAccounting,
  type CampaignProblemAccountingOptions,
  campaignProblemAccounting,
  campaignProblemReportCounts,
  checkReportedProblems,
  failureReasonProblemChecker,
  type ProblemAccountingSlice,
  type ProblemCheck,
  type ProblemChecker,
  type ProblemCheckInput,
} from './agent-problems'
// ── The search kernel: policies, allocation, executor and proposer ports ──
export {
  type AshaOptions,
  asha,
  type SearchAllocationSchedule,
  type SearchAllocationView,
  type SearchAllocator,
  type SearchCellPlan,
  type SearchRungDecision,
  type SearchUnitExtension,
  uniform,
} from './allocation'
// ── Meta-loop: optimize the analyst's OWN prompt as a surface ─────────
export type {
  BuildTraceAnalystSurfaceDispatchOptions,
  TraceAnalystArtifact,
  TraceAnalystScenario,
} from './analyst-surface'
// ── Auto-PR ──────────────────────────────────────────────────────────
export type { OpenAutoPrOptions, OpenAutoPrResult } from './auto-pr'
export type { CacheIssueReason, CacheRead } from './cell-cache'
export {
  buildCellSchedule,
  type CellScheduleSlot,
  cellCachePath,
} from './cell-schedule'
export {
  type CheckpointScore,
  type RetainedAttempt,
  readAttempts,
  readCheckpointArtifact,
  readCheckpointScores,
  scoreCheckpoints,
  type UnscoredWork,
} from './checkpoints'
export { measureCampaignCost } from './cost-breakdown'
export {
  assertCampaignDesign,
  type CampaignCoverage,
  campaignCoverage,
  campaignScenarioIdentity,
  campaignSplitDigest,
  campaignSplitDigestFromIdentities,
} from './coverage'
// ── Cross-surface interaction matrix + frozen bundle selection ──────
export { analyzeCrossSurfaceInteractions } from './cross-surface-interaction'
export type {
  AnalyzeCrossSurfaceInteractionsInput,
  CrossSurfaceAdditionDecision,
  CrossSurfaceAdditionRejectionReason,
  CrossSurfaceAttemptCompleteness,
  CrossSurfaceBestSingleSelection,
  CrossSurfaceBootstrapPolicy,
  CrossSurfaceCandidate,
  CrossSurfaceCandidateComparison,
  CrossSurfaceCandidateEvidence,
  CrossSurfaceCandidateOutcome,
  CrossSurfaceCandidateSummary,
  CrossSurfaceComponent,
  CrossSurfaceComponentEvidence,
  CrossSurfaceCompositionStep,
  CrossSurfaceDistribution,
  CrossSurfaceEligibility,
  CrossSurfaceEvidenceBreakdown,
  CrossSurfaceIneligibilityReason,
  CrossSurfaceInteractionAwareSelection,
  CrossSurfaceInteractionEffect,
  CrossSurfaceInteractionPath,
  CrossSurfaceInteractionReport,
  CrossSurfaceInteractionTask,
  CrossSurfaceNaiveStackSelection,
  CrossSurfacePairCompatibility,
  CrossSurfacePairEvidence,
  CrossSurfacePairIncompatibilityReason,
  CrossSurfacePairwiseEntry,
  CrossSurfaceRankedSingle,
  CrossSurfaceRelativeCost,
  CrossSurfaceSelectionPolicy,
  CrossSurfaceSelections,
  CrossSurfaceTaskRow,
} from './cross-surface-types'
// ── Design search: a pool of designs through the kernel's full path ─────
export {
  drawSearchTasks,
  kernelSearchOpening,
  type OpenKernelSearchOptions,
  openKernelSearch,
  planDesignSearch,
  type RunDesignNoiseFloorOptions,
  type RunDesignSearchOptions,
  type RunDesignSearchResult,
  type RunOptimizationSearchOptions,
  readSearchHeaderRecord,
  runDesignNoiseFloor,
  runDesignSearch,
  SEARCH_DESIGN_ROLE,
  SEARCH_TASK_DRAW_ROLE,
  type SearchDesign,
  type SearchDesignFactor,
  type SearchDesignFactors,
  type SearchIntakeBlob,
  type SearchIntakeRequest,
  type SearchKernelPreflight,
  type SearchLaneBlockReport,
  type SearchLaneBlocks,
  type SearchPoolCandidate,
  type SearchPoolProposerOptions,
  type SearchTaskDraw,
  type SearchTaskDrawOptions,
  type SearchTaskDrawResult,
  type SearchTaskDrawVerification,
  searchDesignCodec,
  searchIntakeIndex,
  searchLaneBlockReport,
  searchLaneBlocks,
  searchPoolProposer,
  verifySearchTaskDraw,
} from './design-search'
// ── Per-node statistics of a search ─────────────────────────────────────
export {
  type EstimateNodeCellsInput,
  estimateNode,
  estimateNodeFromCells,
  type NodePosterior,
  SEARCH_ESTIMATOR,
  type SearchPosterior,
  searchCellSetDigest,
  searchEstimateMethod,
  searchPosterior,
} from './estimate-node'
export type {
  ExternalOptimizerExecutionSummary,
  ExternalOptimizerObservationArtifact,
  ExternalOptimizerObservationSummary,
  ExternalOptimizerSubmittedCandidate,
} from './external-optimizer-observations'
export { readExternalOptimizerObservationArtifact } from './external-optimizer-observations'
export type {
  ExternalEvaluationMeasurement,
  ExternalOptimizerCallbackLimits,
  ExternalOptimizerChatRequest,
  ExternalOptimizerEndpointFormat,
  ExternalOptimizerEvaluationObservation,
  ExternalOptimizerEvaluationRefusalReason,
  ExternalOptimizerModelBudget,
  ExternalOptimizerModelCall,
  ExternalOptimizerModelCallRequest,
  ExternalOptimizerModelCallResult,
  ExternalOptimizerModelExecutionObservation,
  ExternalOptimizerProcessLimits,
  ExternalOptimizerRunnerCommand,
  ExternalTextCandidate,
} from './external-optimizer-process'
export {
  DEFAULT_EXTERNAL_OPTIMIZER_CALLBACK_LIMITS,
  DEFAULT_EXTERNAL_OPTIMIZER_PROCESS_LIMITS,
} from './external-optimizer-process'
export { decodeExternalTextCandidate } from './external-text-evaluation'
export {
  type ExternalOptimizationExample,
  type ExternalTextEvaluationResponse,
  type ExternalTextOptimizationMethodConfig,
  type ExternalTextOptimizerContext,
  type ExternalTextOptimizerResult,
  externalTextOptimizationMethod,
} from './external-text-optimization'
export {
  captureFinalEvidencePolicy,
  countUnusedFinalUnits,
  type FinalEvidencePolicy,
  type FinalEvidenceUse,
  finalUnitsHeldElsewhere,
  prepareSearchFinalEvidence,
  withFinalEvidenceSources,
} from './final-evidence'
// ── Fixture UX / dry-run planning ────────────────────────────────────
export {
  discoverEvalFixtures,
  type EvalFixture,
  type EvalFixtureFile,
  type EvalFixtureLoadOptions,
  type EvalFixtureRunPlan,
  type EvalFixtureScenario,
  type EvalFixtureValidationMode,
  type LoadEvalFixtureScenariosOptions,
  loadEvalFixture,
  loadEvalFixtureScenarios,
  type PlanEvalFixtureRunOptions,
  planEvalFixtureRun,
} from './fixtures'
// ── Gates ────────────────────────────────────────────────────────────
export { composeGate } from './gates/compose'
export {
  type DefaultProductionGateCheck,
  type DefaultProductionGateOptions,
  type DefaultProductionRewardHackingOptions,
  defaultProductionGate,
} from './gates/default-production-gate'
export { type HeldOutGateOptions, heldOutGate } from './gates/heldout-gate'
export {
  type NeutralizationGateOptions,
  neutralizationGate,
} from './gates/neutralization-gate'
export {
  type PowerPreflight,
  type PowerPreflightOptions,
  powerPreflight,
} from './gates/power-preflight'
export {
  type AxisEvidence,
  type AxisVerdict,
  type BuildEvidenceVectorOptions,
  buildEvidenceVector,
  buildPairedObjectiveEvidence,
  type EvidenceVector,
  type ObjectiveSource,
  type PairedObjectiveEvidence,
  type PairedObjectiveScores,
  type ParetoSignificanceGateOptions,
  type PromotionObjective,
  type PromotionPolicy,
  paretoPolicy,
  paretoSignificanceGate,
} from './gates/promotion-policy'
export {
  type SequentialDecideFn,
  type SequentialDecideOptions,
  type SequentialGateDecision,
  type SequentialObservation,
  type SequentialPairedGate,
  type SequentialPairedGateOptions,
  type SequentialStreamState,
  sequentialDecide,
  sequentialPairedGate,
} from './gates/sequential'
export {
  type DimensionRegression,
  dimensionRegressions,
  type HeldoutSignificance,
  type HeldoutSignificanceOptions,
  heldoutSignificance,
  type PairedHoldout,
  pairHoldout,
} from './gates/statistical-heldout'
export type {
  GepaCandidatePopulationArtifact,
  GepaCandidatePopulationCandidate,
  GepaCandidatePopulationSummary,
  GepaCandidateSelectionScore,
} from './gepa-candidate-population'
export { readGepaCandidatePopulationArtifact } from './gepa-candidate-population'
export {
  type GepaAdaptiveEngineRun,
  type GepaEngineOptions,
  type GepaEngineRun,
  type GepaOptimizationMethodConfig,
  type GepaOptimizationRecipe,
  type GepaRunnerCommand,
  gepaOptimizationMethod,
} from './gepa-optimization-method'
export {
  type ExternalSearchOptimizer,
  externalSurface,
  type GepaEvaluationImport,
  type GepaPopulationImport,
  importExternalEvaluations,
  importGepaPopulation,
} from './gepa-search-import'
export type {
  GepaSelectionComparison,
  GepaSelectionEvidence,
  GepaSelectionVerdict,
} from './gepa-selection-evidence'
// ── Grounded reflection + run hygiene (lifted from agent-lab R357/R358) ──
export type {
  RolloutArgumentDiff,
  RolloutArgumentDiffOptions,
  RolloutCall,
  ScoredRollout,
  UngroundedLiteralReport,
} from './grounded-reflection'
export type { FsLabeledScenarioStoreOptions } from './labeled-store/fs-adapter'
export {
  type AgentRevision,
  type ComparisonCoverage,
  type ContrastEvidence,
  type ContrastFit,
  type ContrastPair,
  contrastsFromAttempts,
  type LearnedRubricMethodOptions,
  learnedRubricMethod,
  type OutcomeAttempt,
  type RubricReader,
  type RubricRevision,
  rubricComparison,
  type SelectContrastPairs,
  type UnusableAttempt,
} from './learned-rubric'
export { neutralizeText } from './neutralize'
export {
  type ComparisonCost,
  costFromLedgerSummary,
  type OptimizationTokenUsage,
} from './optimization-cost'
export type {
  OptimizationMethod,
  OptimizationMethodComposition,
  OptimizationMethodInput,
  OptimizationMethodProvenance,
  OptimizationMethodResult,
  OptimizationMethodRunOptions,
  OptimizationPackageSource,
} from './optimization-method'
export {
  proposalOptimizationMethod,
  scopedOptimizationMethod,
  sequentialOptimizationMethod,
} from './optimization-method-composition'
export type {
  OpenAICompatibleOptimizerModel,
  OptimizerModelBudget,
} from './optimizer-model'
// ── Presets (the documented public surface) ──────────────────────────
export {
  type CompareOptimizationMethodsOptions,
  compareOptimizationMethods,
  type OptimizationMethodComparison,
  type OptimizationMethodPairwise,
  type OptimizationMethodScore,
} from './presets/compare-optimization-methods'
export {
  type PlaybackContext,
  type PlaybackDriver,
  type PlaybackStep,
  renderScoreboardMarkdown,
  type ScoreboardRenderOptions,
  type ScoreboardRow,
  type ScoreboardSummary,
  scoreboardSummary,
  scoreUserStory,
  type UserStory,
  type UserStoryVerdict,
  userStoryScoreboard,
} from './presets/playback'
export {
  analyzeProfileMatrix,
  type ProfileMatrixAnalysis,
  type ProfileMatrixAxisSummary,
  type ProfileMatrixCalibration,
  type ProfileMatrixCaseDifficulty,
  type ProfileMatrixCostAxis,
  type ProfileMatrixErrorOverlap,
  type ProfileMatrixFactorEffect,
  type ProfileMatrixFamily,
  type ProfileMatrixInterval,
  type ProfileMatrixPairedDifference,
  type ProfileMatrixPairwiseShare,
  type ProfileMatrixPower,
  type ProfileMatrixProfileStats,
  type ProfileMatrixReportOptions,
  type ProfileMatrixRunStability,
  type ProfileMatrixSliceCell,
  type ProfileMatrixVerdict,
} from './presets/profile-matrix-analysis'
export { renderProfileMatrixReport } from './presets/profile-matrix-report'
export {
  type ProfileMatrixRaceBatch,
  type ProfileMatrixRaceFinalRow,
  type ProfileMatrixRaceResult,
  type ProfileMatrixRaceStanding,
  type RaceProfileMatrixOptions,
  raceProfileMatrix,
} from './presets/race-profile-matrix'
export { type RunEvalOptions, runEval } from './presets/run-eval'
export {
  type HarnessAblationReading,
  type HarnessAblationResult,
  type HarnessAblationVariant,
  type HarnessComponent,
  type HarnessComponentAblation,
  type RunHarnessAblationOptions,
  runHarnessAblation,
} from './presets/run-harness-ablation'
export {
  type RunImprovementLoopOptions,
  type RunImprovementLoopResult,
  runImprovementLoop,
} from './presets/run-improvement-loop'
export {
  type PremeasuredOptimizationBaseline,
  type RunOptimizationOptions,
  type RunOptimizationResult,
  runOptimization,
} from './presets/run-optimization'
export {
  type ProfileDispatchFn,
  type ProfileSummary,
  type RunProfileMatrixOptions,
  type RunProfileMatrixResult,
  runProfileMatrix,
  type ScenarioRollup,
} from './presets/run-profile-matrix'
export {
  type CreateProfileMatrixPlanOptions,
  createProfileMatrixPlan,
  type FinalizedProfileMatrixResult,
  type FinalizeProfileMatrixOptions,
  finalizeProfileMatrix,
  type ProfileMatrixCoverage,
  type ProfileMatrixPlan,
  type ProfileMatrixRow,
  type ProfileMatrixSegmentResult,
  type RunProfileMatrixSegmentOptions,
  runProfileMatrixSegment,
} from './presets/segmented-profile-matrix'
export {
  type PrismOptimizationMethodConfig,
  prismOptimizationMethod,
} from './prism-optimization-method'
// ── Loop provenance (durable record + OTLP spans) ────────────────────
export {
  type BuildLoopProvenanceArgs,
  canonicalDigest,
  type EmitLoopProvenanceArgs,
  type EmitLoopProvenanceResult,
  emitLoopProvenance,
  type LoopProvenanceArgsFromResult,
  type LoopProvenanceBackend,
  type LoopProvenanceCandidate,
  type LoopProvenanceEvidence,
  type LoopProvenanceOptimizationMethod,
  type LoopProvenanceRecord,
} from './provenance'
export {
  type RepeatReliability,
  type RepeatReliabilityOptions,
  repeatReliability,
  type ScenarioRepeatReliability,
} from './repeat-reliability'
export {
  createRetainedDispatch,
  type RetainedDispatchOptions,
  type RetainedDispatchOutcome,
} from './retained-dispatch'
export {
  type ArmBudget,
  type ArmRoster,
  type ArmScenario,
  type ResourceAxis,
  readArmRoster,
  runArms,
} from './run-arms'
export {
  type CampaignCellFailureReceipt,
  type CampaignCellRetryPolicy,
  type CampaignRunPlan,
  type CampaignRunPlanCell,
  type PlanCampaignRunOptions,
  planCampaignRun,
  type RunCampaignOptions,
  runCampaign,
} from './run-campaign'
export { resolveRunDir } from './run-dir.js'
// ── Discriminative holdout selection (drop saturated ties) ───────────
export {
  type DiscriminationScore,
  type ScenarioSignal,
  scoreDiscrimination,
} from './scenario-selection'
export type { ComponentEvidence, ContrastiveEvidencePolicy } from './score-utils'
export {
  type ArtifactEvidenceOptions,
  type CampaignBreakdown,
  campaignBreakdown,
  campaignMeanComposite,
  type DescribeArtifact,
} from './score-utils'
export {
  type CampaignCellMeasurement,
  campaignCellMeasurement,
  campaignCellSearchResult,
  searchModelIdentity,
  searchProposalExecution,
  searchReceiptAccounting,
} from './search-campaign-cell'
// ── The claim: finalists, power, and the paired test on the sealed split ──
export {
  decideSearchClaim,
  type PlanSearchClaimInput,
  planSearchClaim,
  SEARCH_CLAIM_RULE,
  type SearchClaimContrastKind,
  type SearchClaimDecision,
  type SearchClaimPairedTest,
  type SearchClaimPlan,
  type SearchClaimPowerInput,
  type SearchClaimVerification,
  searchClaimConfidence,
  searchClaimDecision,
  searchClaimPairedTest,
  searchClaimPower,
  searchClaimResamples,
  searchClaimReserveUsd,
  verifySearchClaim,
} from './search-claim'
// ── Compact proof over a search ledger ─────────────────────────────────
export {
  assertSearchHistoryMatchesState,
  type CreateSearchHistoryReceiptInput,
  createSearchHistoryReceipt,
  type SearchHistoryAdmissionOptions,
  type SearchHistoryAuditSummary,
  type SearchHistoryCoverage,
  type SearchHistoryCoverageRow,
  type SearchHistoryPolicy,
  type SearchHistoryReceipt,
  verifySearchHistoryArtifact,
  verifySearchHistoryReceipt,
} from './search-history-receipt'
export {
  type RunSearchOptions,
  runSearch,
  SEARCH_KERNEL_SOURCE,
  type SearchArtifactCodec,
  type SearchCellResult,
  type SearchCellWork,
  type SearchExecutor,
  type SearchLane,
  SearchLanePausedError,
  type SearchProposalBlob,
  type SearchProposalDispatch,
  type SearchProposalRequest,
  type SearchProposalResult,
  type SearchProposedChild,
  type SearchProposerPort,
  type SearchRunResult,
  searchDivergence,
  searchPolicyView,
} from './search-kernel'
// ── Search ledger: nodes, edges and cells of one search ────────────────
export {
  FileSearchLedger,
  type NodeEstimate,
  type OpenSearchLedgerOptions,
  openSearchLedger,
  parseSearchLedgerLine,
  replaySearchLedgerText,
  SEARCH_LEDGER_SCHEMA,
  type SearchArtifactKind,
  type SearchArtifactRef,
  type SearchAttemptAccounting,
  type SearchAudit,
  type SearchBudget,
  type SearchCancelReason,
  type SearchCandidateSurface,
  type SearchCellAllocatedEvent,
  type SearchCellCancelledEvent,
  type SearchCellSettledEvent,
  type SearchCellStage,
  type SearchClaim,
  type SearchClaimEstimator,
  type SearchClaimFinalist,
  type SearchClaimPower,
  type SearchClaimTest,
  type SearchClosedEvent,
  type SearchCloseReason,
  type SearchCostAccounting,
  type SearchEdgeAttribution,
  type SearchEdgeOperator,
  type SearchEdgeRecordedEvent,
  type SearchEstimateMethod,
  type SearchExecutionIdentity,
  type SearchFailureReason,
  type SearchLedger,
  type SearchLedgerAppendResult,
  type SearchLedgerEntry,
  SearchLedgerError,
  type SearchLedgerEvent,
  type SearchLedgerHash,
  SearchLedgerIntegrityError,
  type SearchLedgerTrustedHeadMode,
  type SearchModelIdentity,
  type SearchNodeDecidedEvent,
  type SearchNodeDecision,
  type SearchNodeRef,
  type SearchNodeRegisteredEvent,
  type SearchNodeStatus,
  type SearchOpenedEvent,
  type SearchOperationKind,
  type SearchOperationRecordedEvent,
  type SearchOperationStartedEvent,
  type SearchProposer,
  type SearchProposerKind,
  type SearchReservation,
  type SearchSourceRef,
  type SearchSplit,
  type SearchSplits,
  type SearchSplitTasks,
  type SearchSurfaceEffect,
  type SearchSurfaceEvidence,
  type SearchSurfaceKind,
  type SearchTask,
  type SearchTaskOutcome,
  type SearchTokenAccounting,
  type SearchTokenCounts,
  type SearchTokenUnknownCause,
  type SearchTraceRef,
  type SearchUnknown,
  validateSearchLedgerEvent,
} from './search-ledger'
// ── Claim forms: the header's claim settings and the family they make ──
export {
  DEFAULT_SEARCH_CLAIM_MAX_FINALISTS,
  DEFAULT_SEARCH_JUDGE_ERROR_CONFIDENCE,
  type ResolvedSearchClaimForm,
  resolveSearchClaimForm,
  searchClaimDecidingAll,
  searchClaimFamily,
  searchClaimSetSize,
} from './search-ledger-constraints'
export {
  type AllocateSearchCellInput,
  developmentClaim,
  type RecordSearchEdgeInput,
  type RegisterSearchNodeInput,
  type SearchLedgerBinding,
  type SearchOpening,
  SearchRecorder,
  type SearchRecorderOptions,
  type SearchRunIdentity,
  type SettleSearchCellInput,
  searchEdgeId,
  surfaceDiff,
  surfaceNode,
} from './search-ledger-recording'
export type {
  SearchClaimContrast,
  SearchClaimDeciding,
  SearchClaimForm,
  SearchClaimGradingStratum,
  SearchClaimJudgeError,
  SearchClaimOutcome,
  SearchClaimPlantRate,
} from './search-ledger-types'
// ── Search plan: cost and resolution before the first cell, against the ledger at close ──
export {
  measureSearchTierValidity,
  planSearch,
  renderSearchPlan,
  renderSearchPlanReport,
  SEARCH_PLAN_DEFAULTS,
  SEARCH_PLAN_RULE,
  type SearchPlan,
  type SearchPlanBlobReader,
  type SearchPlanFigures,
  type SearchPlanFlag,
  type SearchPlanFlagCode,
  type SearchPlanInput,
  type SearchPlanLimits,
  type SearchPlanNoise,
  type SearchPlanOutcome,
  type SearchPlanProportion,
  type SearchPlanRate,
  SearchPlanRefusedError,
  type SearchPlanReport,
  type SearchPlanReportFigure,
  type SearchPlanReportRow,
  type SearchPlanReportUnavailable,
  type SearchPlanRequest,
  type SearchPlanResolution,
  type SearchPlanResolutionAt,
  type SearchPlanResolvedInput,
  type SearchPlanRow,
  type SearchPlanRung,
  type SearchPlanScreen,
  type SearchPlanSettings,
  type SearchPlanStage,
  type SearchPlanTier,
  type SearchPlanTierPrice,
  type SearchPlanTotals,
  SearchPlanUnsoundError,
  type SearchTierDesignScores,
  type SearchTierValidityInput,
  type SearchTierValidityRecord,
  type SearchTierValidityRules,
  searchLaneRate,
  searchNoiseFloorNoise,
  searchPilotNoise,
  searchPlanRefusal,
  searchPlanReport,
  storedSearchPlan,
  storedSearchPlanReport,
} from './search-plan'
export {
  type AideOptions,
  aide,
  beam,
  crowdedFrontierParent,
  incumbent,
  incumbentWithOperatorBandit,
  type SearchExpansion,
  type SearchFrontierResource,
  type SearchPolicy,
  type SearchPolicyNode,
  type SearchPolicyTrial,
  type SearchPolicyView,
} from './search-policy'
export {
  type SearchProposalPortfolioOptions,
  type SearchProposalSelection,
  searchProposalPortfolio,
} from './search-proposal-portfolio'
export {
  type SearchCell,
  type SearchCompletion,
  type SearchDecisionRecord,
  type SearchNode,
  type SearchOperation,
  type SearchScoredCell,
  type SearchSpend,
  SearchState,
  SearchStateView,
  type SearchUnitScore,
  searchCellId,
  searchNodeId,
  searchTaskSetDigest,
  searchUnitScores,
} from './search-state'
// ── The agent's view: renderSearchSummary and the train-only proposer view ─
export {
  renderSearchSummary,
  type SearchProposerView,
  type SearchSummaryOptions,
  searchProposerView,
} from './search-summary'
export {
  acquireSingleRunLock,
  type SingleRunLock,
  type SingleRunLockOptions,
} from './single-run-lock'
export {
  type SkillOptOptimizationMethodConfig,
  type SkillOptRunnerCommand,
  type SkillOptTrainerConfig,
  skillOptOptimizationMethod,
} from './skillopt-optimization-method'
export {
  type SkyDiscoverSolutionMethodConfig,
  skyDiscoverSolutionOptimizationMethod,
} from './skydiscover-solution-method'
export {
  type CampaignStorage,
  createRunCostLedger,
  fsCampaignStorage,
  inMemoryCampaignStorage,
} from './storage'
// ── Code-surface content identity ────────────────────────────────────
export {
  assertCodeSurfaceIdentity,
  codeSurfaceIdentityMaterial,
  componentSurfaceIdentityMaterial,
  renderSurfaceDiff,
  surfaceContentHash,
  surfaceDispatchRef,
  surfaceHash,
} from './surface-identity'
export {
  isTransientTransportFailure,
  type TransientFailureOptions,
  transientDispatchFailure,
} from './transient-failure'
export type {
  CampaignAggregates,
  CampaignArtifactWriter,
  CampaignCellResult,
  CampaignCheckpoint,
  CampaignCostMeter,
  CampaignProblemReportCounts,
  CampaignResult,
  CampaignScenarioIdentity,
  CampaignTokenUsage,
  CampaignTraceWriter,
  CheckpointNote,
  CheckpointSpend,
  CodeSurface,
  ComponentSurface,
  DispatchContext,
  DispatchFn,
  Gate,
  GateCheckStatus,
  GateContext,
  GateContribution,
  GateDecision,
  GateResult,
  GenerationCandidate,
  GenerationRecord,
  JudgeAggregate,
  JudgeConfig,
  JudgeDimension,
  JudgeScore,
  LabeledScenarioRecord,
  LabeledScenarioSampleArgs,
  LabeledScenarioSource,
  LabeledScenarioStore,
  LabeledScenarioWrite,
  LabelTrust,
  MutableSurface,
  ObservedHarnessReceipt,
  OptimizerConfig,
  ParetoParent,
  ProposalTrackContext,
  ProposeContext,
  ProposedCandidate,
  RedactionStatus,
  Scenario,
  ScenarioAggregate,
  ScoredSurfaceOutcome,
  SessionScript,
  SurfaceProposer,
  TraceSpan,
} from './types'
export { isProposedCandidate } from './types'
export type {
  AutoevalsScoreLike,
  AutoevalsScorerLike,
  PhoenixEvaluationResultLike,
  PhoenixEvaluatorLike,
} from './upstream-evaluators'
// ── Worktree adapter (VCS-pluggable; code-tier surfaces) ─────────────
export {
  type CodeSurfaceVerification,
  type GitWorktreeAdapterOptions,
  gitWorktreeAdapter,
  resolveWorktreePath,
  verifyCodeSurface,
  type Worktree,
  type WorktreeAdapter,
} from './worktree'

// ── Noise floor, pooled estimates and the screen's random-promotion share ──

export type { MeasurementSuite, SuiteItem, SuiteTreatment } from '../suite/definition'
export {
  fixtureHost,
  replayMeasurementSuite,
  runMeasurementSuite,
  type SuiteHost,
} from '../suite/run'
export { SEARCH_RANDOM_PROMOTION_RULE, searchRandomPromotionDrawn } from './allocation'
export {
  type SearchNodeStage,
  type SearchPooling,
  type SearchReportedEstimate,
  type SearchReportedEstimates,
  searchNodeStages,
  searchReportedEstimates,
} from './estimate-node'
export type { CampaignMeasurement } from './measurement'
export {
  formatNoiseFloor,
  isNoiseFloorSearch,
  measureNoiseFloor,
  NOISE_FLOOR_EXPANSION,
  NOISE_FLOOR_REPLICATION_SOURCE,
  NOISE_FLOOR_RULE,
  type NoiseFloorArm,
  type NoiseFloorComparison,
  type NoiseFloorMeasure,
  type NoiseFloorOptions,
  type NoiseFloorRate,
  type NoiseFloorRecord,
  type NoiseFloorSettings,
  noiseFloor,
  noiseFloorDifference,
  noiseFloorExpansion,
  noiseFloorSettings,
} from './noise-floor'
export {
  type NoiseFloorOpeningOptions,
  type NoiseFloorRun,
  noiseFloorOpening,
  type RunNoiseFloorOptions,
  runNoiseFloor,
} from './presets/run-noise-floor'
