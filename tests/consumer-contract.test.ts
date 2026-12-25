import { describe, expect, it } from 'vitest'
import * as agentEval from '../src/index'
import * as rl from '../src/rl/index'
import * as testing from '../src/testing'

/**
 * Public-surface contract for `@tangle-network/agent-eval`.
 *
 * Pins the symbols the five product-agent consumers (tax/creative/legal/gtm/agent-builder)
 * import from this package. A failure here means a consumer would silently break on the
 * next version bump — fix the export (preferred) or coordinate the rename across all
 * consumers before changing this list.
 *
 * Sourced by scanning `import ... from '@tangle-network/agent-eval'` across the
 * consumer repos on 2026-08-11. Update this list when consumers adopt new exports.
 */

const ROOT_ERROR_CLASSES = [
  // Runtime error constructors. Type-only exports like `AgentEvalErrorCode`
  // (a string-literal union) are validated by the namespace import compiling.
  'AgentEvalError',
  'BudgetBreachError',
  'ConfigError',
  'JudgeError',
  'NotFoundError',
  'ValidationError',
] as const

const ROOT_RUNTIME_SYMBOLS = [
  // Trace storage
  'FileSystemTraceStore',
  'InMemoryTraceStore',
  'isJudgeSpan',
  // agent-runtime supervise surface imports these from the root
  'isToolSpan',
  'OUTPUT_VALUE',
  // Caller-owned model transport + retry
  'withJudgeRetry',
  'createChatClient',
  // Verifier / review / campaign
  'MultiLayerVerifier',
  'runEvalCampaign',
  'HeldOutGate',
  'runCanaries',
  // Propose/review loop (discovery-lab tools/propose-v9.mjs imports these from the root)
  'createLlmReviewer',
  'jsonlReviewStore',
  'makeProposalFinding',
  // Product benchmark packaging (creative-agent eval/research-package.ts)
  'assertProductBenchmarkRun',
  'exportProductBenchmark',
  'exportProductBenchmarkRuns',
  'productBenchmarkRepoIdentity',
  'readProductBenchmarkManifest',
  // Budget guard (creative-agent scripts/evals/run-driver-soak.ts)
  'BudgetGuard',
  // Paired statistics (gtm-agent eval/matrix/report.ts, agent-container intelligence)
  'pairedDeltaTest',
  'pairRunRecords',
  // Runtime trajectory + knowledge readiness (agent-container platform/intelligence)
  'projectRuntimeTrajectoryEvidence',
  'knowledgeReadinessTracePayload',
  // Substrate primitives
  'discoverPersonas',
  'scoreKnowledgeReadiness',
  // Stats helpers
  'estimateCost',
  'estimateTokens',
  'iqr',
  'pairedEvalueSequence',
  'corpusInterRaterAgreement',
  'corpusInterRaterAgreementFromJudgeScores',
  // Preference memory rendering
  'renderPreferenceMemoryMarkdown',
  'summarizePreferenceMemory',
] as const

const RL_SYMBOLS = [
  'campaignToRunRecords',
  // Process rewards: a consumer builds `prmTrainingPairs` input with these.
  'extractStepRewards',
  'runwiseStepRewardSummary',
] as const
describe('public-surface contract for consumers', () => {
  it('exports every load-bearing runtime symbol from the root entry', () => {
    const missing = ROOT_RUNTIME_SYMBOLS.filter(
      (name) => (agentEval as Record<string, unknown>)[name] === undefined,
    )
    expect(missing, `removed/renamed symbols would break consumers: ${missing.join(', ')}`).toEqual(
      [],
    )
  })

  it('exports every error class from the root entry', () => {
    const missing = ROOT_ERROR_CLASSES.filter(
      (name) => (agentEval as Record<string, unknown>)[name] === undefined,
    )
    expect(missing, `missing error exports: ${missing.join(', ')}`).toEqual([])
  })

  it('exports the rl subpath surface consumers depend on', () => {
    const missing = RL_SYMBOLS.filter((name) => (rl as Record<string, unknown>)[name] === undefined)
    expect(missing, `missing rl subpath exports: ${missing.join(', ')}`).toEqual([])
    expect(typeof (rl as Record<string, unknown>).toSftRowsWithLookups).toBe('function')
    expect(typeof (rl as Record<string, unknown>).runRLCampaign).toBe('function')
  })

  it('exposes testing-only helpers only through the testing subpath', () => {
    expect((agentEval as Record<string, unknown>).resetLockedAppendersForTesting).toBeUndefined()
    expect(typeof testing.resetLockedAppendersForTesting).toBe('function')
  })
})
