// `@tangle-network/agent-eval/analyst` — the full analyst surface.
//
// The root barrel re-exports only the consumer-facing happy path (registries,
// kind specs, FindingsStore, the Analyst/AnalystFinding types). The internal
// machinery — chat-client transports, the finding-signature/subject parsers,
// tolerant JSON coercion, tool groups, prose-recovery, the judge/verifier
// adapters — lives here so it has a home without crowding the root surface.

export type {
  ChangeLedger,
  ChangeLedgerAction,
  ChangeLedgerRow,
  ChangeLedgerSession,
  ClaudeCodeSkillSessionsOptions,
  CodexSkillSessionsOptions,
  HarnessSkillMarkers,
  LoadedSkillText,
  MessageSkillInvocation,
  ModelCallEvent,
  SessionChange,
  SessionContractCheck,
  SessionInjectedTurn,
  SessionInstructionFile,
  SessionUserTurn,
  SkillFileRead,
  SkillFileState,
  SkillInvocationEvent,
  SkillInvoker,
  SkillSessionEvent,
  SkillSessionRead,
  SkillSessionRecord,
  SkillSessionSource,
  SkillUsageAfterInvocation,
  SkillUsageReport,
  SkillUsageReportOptions,
  SkillUsageRow,
  SkillUsageTokens,
  SkillVersionEvidence,
  ToolCallEvent,
} from '../skill-usage'
// Skill usage is a deterministic reading of recorded sessions: no model call.
// Each harness has one session reader, and the change ledger joins any of them.
export {
  buildSkillUsageReport,
  CHANGE_LEDGER_ACTIONS,
  claudeCodeSkillSessions,
  codexSkillSessions,
  parseChangeLedger,
  readChangeLedger,
  readSkillFile,
  renderSkillUsageTable,
  skillSessionFromHarnessSession,
  withChangeLedger,
} from '../skill-usage'
export type { SemanticConceptJudgeAdapterOpts } from './adapters'

export type { BehavioralAnalystOptions } from './behavioral-analyst'
export {
  assertFailureClasses,
  BEHAVIORAL_FAILURE_CLASS,
  behavioralAnalyst,
  pinBehavioralFailureClass,
} from './behavioral-analyst'
export type {
  BehavioralQuestionCalibration,
  BehavioralTraceAnswer,
  BehavioralTraceEvent,
  BehavioralTraceEventMap,
  BehavioralTraceLayer,
  BehavioralTraceQuestionId,
  BehavioralTraceQuestionsOptions,
  BehavioralTraceSupport,
  BehavioralTraceWindow,
  BehavioralWindowPolicy,
} from './behavioral-trace-questions'
export {
  BEHAVIORAL_TRACE_QUESTIONS,
  BEHAVIORAL_TRACE_QUESTIONS_VERSION,
  behavioralTraceQuestionDigest,
} from './behavioral-trace-questions'
export type {
  AnalystBenchmarkCase,
  AnalystBenchmarkDatasetRef,
  AnalystBenchmarkDescriptor,
  AnalystBenchmarkError,
  AnalystBenchmarkLabelState,
  AnalystBenchmarkObservation,
  AnalystBenchmarkOutput,
  AnalystBenchmarkProvenance,
  AnalystBenchmarkResult,
  AnalystBenchmarkRunner,
  AnalystBenchmarkSummary,
  AnalystEvidenceExpectation,
  AnalystEvidenceResolution,
  AnalystEvidenceResolutionError,
  AnalystEvidenceResolver,
  AnalystFindingScore,
  AnalystIssueExpectation,
  AnalystLatencyDistribution,
  RunAnalystBenchmarkOptions,
} from './benchmark'
export { runAnalystBenchmark, traceStoreEvidenceResolver } from './benchmark'
export type {
  AgentRxCalibrationRunnerSummary,
  AgentRxCalibrationSummary,
} from './benchmark-agentrx-calibration'
export type {
  BehavioralTraceCalibrationRow,
  BehavioralTraceGold,
  ChoiceCalibration,
  ChoiceGold,
  ChoiceOptionCalibration,
  ChoicePrediction,
  ClassCalibration,
} from './benchmark-behavioral-calibration'
export {
  calibrateBehavioralTraceQuestions,
  calibrateChoiceQuestion,
} from './benchmark-behavioral-calibration'

export type {
  AnalystBenchmarkArtifact,
  AnalystBenchmarkCommandConfig,
  AnalystBenchmarkCommandDependencies,
  AnalystBenchmarkLocalRunReceipt,
  AnalystBenchmarkProgressRow,
  AnalystBenchmarkRunIdentity,
  AnalystBenchmarkRunManifest,
  VerificationAvailabilitySummary,
} from './benchmark-command'
export {
  AGENT_RX_UPSTREAM_REVISION,
  ANALYST_BENCHMARK_COST_LEDGER_FILE,
  ANALYST_BENCHMARK_LOCAL_RECEIPT_FILE,
  ANALYST_BENCHMARK_MANIFEST_FILE,
  ANALYST_BENCHMARK_OBSERVATIONS_FILE,
  readAnalystBenchmarkArtifact,
  runAnalystBenchmarkCommand,
} from './benchmark-command'
export type {
  AnalystComparisonMetric,
  AnalystMetricComparison,
  AnalystRunnerComparison,
} from './benchmark-comparison'

export type {
  AgentRxBenchmarkCaseOptions,
  AgentRxFailure,
  AgentRxPrediction,
  AgentRxPredictionReport,
  AgentRxRow,
  CodeTraceBenchCaseOptions,
  CodeTraceBenchLabelOptions,
  CodeTraceBenchLabelSet,
  CodeTraceBenchRow,
  CodeTracerLabelGroup,
  CodeTracerPredictionAdapterOptions,
  CodeTracerPredictions,
  CodeTracerStepLabel,
  CodeTraceStageAnnotation,
  StepLabelAdapterOptions,
  UpstreamPredictionAdapterOptions,
} from './benchmark-datasets'
export {
  agentRxBenchmarkCase,
  agentRxPredictionsToFindings,
  codeTraceBenchCase,
  codeTracerPredictionsToFindings,
} from './benchmark-datasets'
export {
  ANALYST_BENCHMARK_EVIDENCE_DEPENDENCY_LOCK_SHA256,
  ANALYST_BENCHMARK_EVIDENCE_IMPLEMENTATION_SHA256,
  ANALYST_BENCHMARK_IMPLEMENTATION_FILES,
} from './benchmark-implementation'

export type {
  CodeTraceCalibrationRunnerSummary,
  CodeTraceCalibrationSummary,
} from './benchmark-public-calibration'

export {
  type PublicBenchmarkModelPrediction,
  type PublicDirectDefinitionArgs,
  publicDirectAnalystDefinition,
} from './benchmark-public-model'
export { type PublicRlmDefinitionArgs, publicRlmAnalystDefinition } from './benchmark-public-rlm'
export type {
  AnalystInstructionsOverride,
  PreparedPublicAnalystBenchmark,
  PublicAnalystBenchmarkDataset,
  PublicAnalystBenchmarkModelConfig,
  PublicAnalystBenchmarkModelOwner,
  PublicAnalystBenchmarkModelSettings,
  PublicBenchmarkDistributions,
  PublicBenchmarkSelectionReport,
  PublicBenchmarkValueDistribution,
} from './benchmark-real-model'
export {
  CODE_TRACE_BENCH_ANALYST_PROMPT,
  type CodeTraceBlockDiagnostics,
  type CodeTraceFailureBlock,
  createPrimeBenchmarkRunner,
  createPublicBenchmarkDirectRunner,
  createPublicBenchmarkRlmRunner,
  expandCodeTraceFailureBlocks,
  loadPublicBenchmarkRows,
  nodeHttpPrimeBridgeTransport,
  type PrimeBenchmarkRunnerOptions,
  type PrimeBridgeTransport,
  type PrimeBridgeTransportRequest,
  type PrimeBridgeTransportResult,
  primeAnalystProtocolSha256,
  publicBenchmarkProtocolSha256,
} from './benchmark-real-model'

export {
  type PrimeCodeTraceDefinitionArgs,
  primeCodeTraceAnalystDefinition,
} from './benchmark-runner-prime'

export type {
  LoadedVerificationArtifacts,
  VerificationArtifactFile,
  VerificationArtifactManifest,
  VerificationArtifactRole,
} from './benchmark-verification-artifacts'

export type {
  VerificationOutcome,
  VerificationOutcomeSource,
  VerificationOutcomeStatus,
  VerificationResultFile,
} from './benchmark-verification-outcome'

export { type AnalystTransportBinding, bindAnalyst } from './bind'
export type {
  ChatCallOpts,
  ChatClient,
  ChatRequest,
  ChatResponse,
  ChatTransport,
  CreateChatClientOpts,
  CustomTransportOpts,
  MockTransportOpts,
  OpenAiCompatibleTransportOpts,
  SandboxSdkTransportOpts,
} from './chat-client'
export { createChatClient } from './chat-client'
export type { ChatTraceEngineOptions } from './chat-trace-engine'
export { createChatTraceEngine } from './chat-trace-engine'
export {
  buildDefaultAnalystRegistry,
  type DefaultAnalystRegistryOptions,
} from './default-registry'
export type {
  DefineCustomAnalystOptions,
  DefineExactCustomAnalystOptions,
} from './define'
export { defineCustomAnalyst, defineTraceAnalyst } from './define'
export type {
  AnalystBudgetDeclaration,
  AnalystDefinition,
  AnalystDefinitionAsymmetry,
  AnalystDefinitionAsymmetryReport,
  AnalystEvidenceBinding,
  AnalystProfileFragment,
  AnalystRepairDeclaration,
  AnalystRowExpansion,
  ChunkedEvidenceBinding,
  EvidenceProjection,
  ExpandRowsArgs,
  InlineEvidenceBinding,
  ReplVariableConsensusPort,
  ReplVariableEvidenceBinding,
} from './definition'
export {
  AnalystExpressivenessError,
  analystDefinitionAsymmetries,
  analystDefinitionProtocolSha256,
} from './definition'
export type {
  DomainTaxonomy,
  TaxonomyAttachment,
  TaxonomyNode,
  TaxonomyNodeLayer,
  TaxonomyOutcome,
} from './domain-taxonomy'
export {
  attachToTaxonomy,
  defineDomainTaxonomy,
  domainPathOf,
  LAB_NODE_ID,
  lowestCommonAncestor,
  resolveDomainPath,
  taxonomyAncestry,
  taxonomyLayerOf,
} from './domain-taxonomy'
export type { DspyRlmTraceEngineOptions } from './dspy-rlm-engine'
export { createDspyRlmTraceEngine } from './dspy-rlm-engine'
export type {
  TraceAnalysisActivity,
  TraceAnalysisEngine,
  TraceAnalysisEngineRequest,
  TraceAnalysisEngineResult,
  TraceAnalystLimits,
} from './engine'

export type {
  ExactAnalystBudgetSnapshot,
  ExactAnalystExecutionPlanSnapshot,
  ExactAnalystRunCompletion,
  ExactAnalystRunEvent,
  ExactAnalystRunPolicySnapshot,
  ExactAnalystRunResult,
  ExactAnalystRunSummary,
  ExactAnalystSnapshot,
  ExactCapableAnalyst,
  ExactExecutionComponentIdentity,
  ExactExecutionComponentSnapshot,
} from './exact-types'
export type {
  FailureModeGold,
  FailureModeGoldSources,
  FailureModeLabel,
  FailureModeLabelItem,
  FailureModesAnalystOptions,
  FailureModesCalibration,
  FailureModesOutcome,
} from './failure-modes'
export {
  calibrateFailureModes,
  createFailureModesAnalyst,
  FAILURE_MODE_LABELS,
  FAILURE_MODES_ANALYST_ID,
  FAILURE_MODES_MIN_KAPPA,
  FAILURE_MODES_QUESTIONS,
  FAILURE_MODES_VERSION,
  loadFailureModeGold,
} from './failure-modes'
export type { FindingConditions, FindingTreatment, TreatmentLayer } from './finding-composition'
export { TREATMENT_LAYERS } from './finding-composition'
export type {
  CalibrationInterval,
  FindingCalibration,
  FindingEvidenceUnit,
  FindingLayer,
  FindingMeasure,
  FindingMethod,
  FindingParseOutcome,
  FindingReaderLabel,
  FindingScope,
  FindingScopeReading,
} from './finding-scope'
export {
  FINDING_LAYERS,
  independentUnitCount,
  lineageRoots,
  ProposalFindingSchema,
  parseAnalystFinding,
  readFindingScope,
} from './finding-scope'
export type {
  RawAnalystEvidence,
  RawAnalystFinding,
} from './finding-signature'
export {
  evidenceRefsFromRawFinding,
  parseRawFinding,
  RAW_FINDING_SCHEMA_PROMPT,
  RawAnalystFindingSchema,
} from './finding-signature'
export type { FindingSubject, FindingSubjectKind } from './finding-subject'
export {
  FINDING_SUBJECT_KINDS,
  FINDING_SUBJECT_SYNTAX,
  findingSubjectGrammarPromptFor,
  KIND_EXPECTED_SUBJECTS,
  parseFindingSubject,
  renderFindingSubject,
} from './finding-subject'
export type {
  FindingsLedger,
  FindingsLedgerOutcome,
  FindingsLedgerRead,
  FindingsQuery,
  FindingsTimeStep,
  LedgerFinding,
} from './findings-ledger'
export { diffFindingsOverTime, openFindingsLedger, queryFindings } from './findings-ledger'
export type { DiffPolicy, FindingsDiff, PersistedFinding } from './findings-store'
export { diffFindings, FindingsStore } from './findings-store'
export type {
  CreateTraceAnalystOptions,
  TraceAnalystDefinition,
} from './kind-factory'
export { createTraceAnalyst, runTraceAnalyst } from './kind-factory'
export {
  DEFAULT_TRACE_ANALYST_KINDS,
  FAILURE_MODE_KIND_SPEC,
  IMPROVEMENT_KIND_SPEC,
  KNOWLEDGE_GAP_KIND_SPEC,
  KNOWLEDGE_POISONING_KIND_SPEC,
} from './kinds'
export {
  CONTROL_INTEGRITY_ANALYST,
  ControlIntegrityAnalyst,
  emitControlIntegrityFindings,
} from './kinds/control-integrity'
export { stripCodeFences } from './parse-tolerant'
export {
  analystUsageReceiptFromPrimeUsage,
  buildPrimePrompt,
  buildPrimeRepairPrompt,
  mergePrimeRawUsage,
  normalizePrimeUsage,
  type PrimeExchangeOptions,
  type PrimeExchangeOutcome,
  type PrimeFailure,
  type PrimeProjectionDelivery,
  type PrimeProjectionOutcome,
  type PrimeProjectionSource,
  type PrimePromptSpec,
  type PrimeProtocolIdentity,
  type PrimeRawUsage,
  type PrimeRejectedRow,
  type PrimeRepairPromptSpec,
  type PrimeRepairState,
  type PrimeReplyContract,
  type PrimeRowDecoded,
  type PrimeTurnRecord,
  primeProtocolSha256,
  projectPrimeTrajectory,
  runPrimeExchange,
} from './prime-protocol'
export type { PromoteOptions, PromotionHold, PromotionResult } from './promote'
export { promote } from './promote'
export { assertProposalFindings } from './proposal-findings'
export type {
  AnalystHooks,
  AnalystRegistryOptions,
  BudgetPolicy,
  ExactAnalystBudgetPolicy,
  ExactRegistryRunOpts,
  RegistryRunOpts,
} from './registry'
export {
  AnalystRegistry,
  ExactAnalystRunExecutionError,
} from './registry'
export type {
  DecodedReply,
  ReplyContract,
  ReplyEnvelope,
  ReplyRowDecoded,
  ReplyRowRejection,
} from './reply-contract'

export type { RollupInput, RollupOptions, RollupResult } from './rollup'
export { rollupFindings } from './rollup'
export type {
  NotObservable,
  TeamIntegration,
  TeamShape,
  TeamShapeCheck,
  TeamShapeClass,
  TeamShapeEdge,
  TeamShapeFeatures,
  TeamShapeInput,
  TeamShapeObserved,
  TeamShapeOutcome,
  TeamStructure,
  TeamStructureAgent,
  TeamStructureDelivery,
  TeamStructureExchange,
  TeamStructureOutcome,
} from './team-shape'
export {
  classifyTeamShape,
  NOT_OBSERVABLE,
  readTeamStructure,
  TEAM_SHAPE_ANALYST_ID,
  TEAM_SHAPE_CLASSES,
  TEAM_SHAPE_VERSION,
  teamShapeAnalyst,
  teamShapeInputFromSources,
} from './team-shape'
export type { TraceToolGroupName } from './tool-groups'
export { buildTraceToolsForGroup } from './tool-groups'
export type {
  AskTraceQuestionsOptions,
  TraceQuestionOutcome,
  TraceQuestionSpec,
  VerifiedTraceFinding,
} from './trace-questions'
export { askTraceQuestions } from './trace-questions'
export type {
  Analyst,
  AnalystContext,
  AnalystCost,
  AnalystFinding,
  AnalystFindingSchemaVersion,
  AnalystInputKind,
  AnalystRequirements,
  AnalystRunEvent,
  AnalystRunInputs,
  AnalystRunResult,
  AnalystRunSummary,
  AnalystSeverity,
  AnalystUsageReceipt,
  EvidenceRef,
  ExecutionProbe,
  ExecutionProbeOutcome,
  ExecutionProbeRequest,
  ProposalFinding,
  ProposalFindingOrigin,
} from './types'
export { computeFindingId, makeFinding, makeProposalFinding } from './types'
