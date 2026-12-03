/**
 * Reference benchmark wrappers — entry point.
 *
 * Core surface (exported here):
 *   - The `BenchmarkAdapter` contract.
 *   - `runBenchmarkAdapter` for campaign-backed benchmark execution.
 *   - `calibrateBenchmarkMetric` for weak/strong metric checks.
 *   - Standard retrieval parsers for BEIR/MTEB/MS MARCO/TREC/MIRACL-style files.
 *   - `createHarborBenchmarkAdapter` — a Harbor dataset checkout (Terminal-Bench and others)
 *     as an adapter whose scorer is the dataset's own verifier; `gradeHarborPatch` runs
 *     it on a code patch through the Harbor CLI's oracle agent.
 *   - `deterministicSplit` + `BENCHMARK_SPLIT_SEED` for split assignment.
 *   - `routing` — synthetic 16-task router benchmark. The only novel
 *     benchmark we built; ships in the package.
 *
 * Example wrappers (under `examples/benchmarks/`, NOT in the bundle):
 *   - `gsm8k`         — exact-match math reasoning (HF mirror, dataset
 *                       not bundled).
 *   - `swebench-lite` — 30-instance SWE-Bench subset via an external
 *                       grader command.
 *
 * The example wrappers are reference implementations of `BenchmarkAdapter`.
 * Read them, copy them, adapt them. They're intentionally not in the main
 * entry — every team will configure them differently.
 */

export {
  type BenchmarkMetricCalibrationOptions,
  type BenchmarkMetricCalibrationResult,
  calibrateBenchmarkMetric,
} from './calibration'
export {
  type BenchmarkDefinition,
  benchmarkDefinitionDigest,
  defineBenchmark,
} from './definition'
export {
  createHarborBenchmarkAdapter,
  gradeHarborPatch,
  type HarborBenchmarkAdapter,
  type HarborBenchmarkOptions,
  type HarborGradeOutcome,
  type HarborPatchGradeOptions,
  type HarborTaskItem,
  type HarborTaskPayload,
} from './harbor'
export {
  type HarborPatchCandidateCase,
  type SealHarborPatchBenchmarkSuiteOptions,
  sealHarborPatchBenchmarkSuite,
} from './harbor-candidate'
export {
  type CaseEnvironmentOptions,
  dockerHostEnv,
  HarborCaseEnvironmentFault,
  parkCaseEnvironment,
  prepareCaseEnvironment,
  releaseCaseEnvironment,
} from './harbor-environment'
export {
  gradeHarborTrial,
  type HarborTrialArtifact,
  type HarborTrialGradeOptions,
} from './harbor-regrade'
export {
  createNativeBenchmarkAdapter,
  type NativeBenchmarkAdapter,
  type NativeBenchmarkOptions,
} from './native'
export {
  type BenchmarkResult,
  benchmarkResult,
  benchmarkResultEvidenceDigest,
  defineBenchmarkResult,
} from './result'
export * as routing from './routing/index'
export {
  type BenchmarkDistribution,
  type BenchmarkReport,
  type BenchmarkRunOptions,
  type BenchmarkRunResult,
  type BenchmarkSliceSummary,
  benchmarkJudge,
  benchmarkScenarios,
  runBenchmarkAdapter,
} from './runner'
export {
  type BuildStandardRetrievalItemsOptions,
  buildStandardRetrievalItems,
  createRetrievalIdBenchmarkAdapter,
  evaluateStandardRetrieval,
  parseBeirCorpusJsonl,
  parseBeirQueriesJsonl,
  parseQrels,
  type RetrievalIdAdapterOptions,
  type StandardRetrievalArtifact,
  type StandardRetrievalDocument,
  type StandardRetrievalEvaluationOptions,
  type StandardRetrievalPayload,
  type StandardRetrievalQrel,
  type StandardRetrievalQuery,
  type StandardRetrievalResult,
} from './standard-formats'
export type {
  BenchmarkAdapter,
  BenchmarkDatasetItem,
  BenchmarkEvaluation,
  BenchmarkFamily,
  BenchmarkLoadOptions,
  BenchmarkResponder,
  BenchmarkRuntimeHooks,
  BenchmarkScenario,
  BenchmarkSource,
  BenchmarkTaskKind,
} from './types'
export { BENCHMARK_SPLIT_SEED, deterministicSplit, selectBenchmarkItems } from './types'
