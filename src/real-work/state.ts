/**
 * The build's persisted state, `<outDir>/.work/state.json`. Each stage extends
 * it and checkpoints after every candidate, so an interrupted build resumes
 * from the last completed stage and the candidates still `pending`.
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { LedgerHash } from '../ledger-core/canonical'
import type { RealWorkConfig } from './config'
import type { EnvironmentRecord } from './environment'
import { readJsonFile, writeJsonAtomic } from './files'
import type { ChangedFile } from './git-history'
import type { Grader } from './grader'
import type { GraderProbe } from './grader-probe'
import type { LaterFix } from './later-fix'
import type { Receipt } from './receipts'
import type { PriorSeal, SealMethod, Split } from './seal'
import type { MiddleIdentity, SpreadCell } from './solvers'
import type { ProbedCanary } from './time-cut'

export const CANDIDATE_REASONS = [
  'task',
  'no-tests',
  'tests-flaky',
  'already-passes',
  'no-gate',
  'env-unbuildable',
  'merged-fails',
  'answer-in-notes',
  'too-large',
  'generated-only',
  'duplicate',
] as const
export type CandidateReason = (typeof CANDIDATE_REASONS)[number]

export interface Candidate {
  id: string
  repo: string
  prNumber: number | null
  mergedCommit: string
  mergedAt: string
  snapshotCommit: string
  subject: string
  branchSubject: string
  authorEmail: string
  paths: string[]
  testPaths: string[]
  addedLineCount: number
  /** `pending` until the grade stage decides; every other value is final. */
  reason: CandidateReason | 'pending'
}

export interface ChangeFile {
  path: string
  status: ChangedFile['status']
  /** The file at the merged commit, or null when the change deleted it. */
  content: string | null
  snapshotSha256: LedgerHash | null
  postSha256: LedgerHash | null
  added: string[]
  addedLineHashes: LedgerHash[]
}

export interface TaskRecord {
  id: string
  repo: string
  kind: string
  prNumber: number | null
  snapshotCommit: string
  mergedCommit: string
  mergedAt: string
  subject: string
  prompt: string
  changeFiles: ChangeFile[]
  grader: Grader
  testIds: string[]
  graderAuthor: { kind: string; ref: string }
  heldBackPaths: string[]
  receipts: { red: Receipt; green: Receipt }
  laterFix: LaterFix | null
  /** The fix's tests, which grade solvers on a later-fix task. */
  hiddenGrader: Grader | null
  solverWrites: string[]
  /**
   * `fresh-clone` once the solve stage graded every cell on a second clean
   * clone holding the solver's committed change; null before.
   */
  gradedIn: 'fresh-clone' | null
  /** Each solver's applied change digest, by solver name. */
  appliedChangeSha256: Record<string, LedgerHash>
  solvers: string[]
  timeCut: {
    baseTime: string
    latestObjectTime: string
    solverCommit: string
    canaries: ProbedCanary[]
  } | null
  split: Split | null
  /** Every probe of this task's grader, oldest first. Absent until the probe stage ran on it. */
  graderProbes?: GraderProbe[]
}

export interface RetrievalCell {
  task: string
  pass: boolean
  runId: string
  tools: string[]
}

export interface AuditRerun {
  task: string
  by: string
  redExit: number
  greenExit: number
}

export interface RealWorkState {
  stagesRun: string[]
  census: Record<string, number>
  candidates: Candidate[]
  environments: Record<string, EnvironmentRecord>
  tasks: TaskRecord[]
  spreadCells: SpreadCell[]
  retrievalCells: RetrievalCell[]
  auditReruns: AuditRerun[]
  /** The middle model's measurement identity, recorded when its cells were run. */
  middle: MiddleIdentity | null
  seal: {
    testSetSha256: LedgerHash
    testIds: string[]
    sealedAt: string
    method: SealMethod
    prior: PriorSeal | null
    promoted: string[]
  } | null
}

export interface BuildContext {
  config: RealWorkConfig
  workRoot: string
  statePath: string
  state: RealWorkState
}

const emptyState = (): RealWorkState => ({
  stagesRun: [],
  census: {},
  candidates: [],
  environments: {},
  tasks: [],
  spreadCells: [],
  retrievalCells: [],
  auditReruns: [],
  middle: null,
  seal: null,
})

/** The build context, resumed from the persisted state when there is one. */
export function openBuild(config: RealWorkConfig): BuildContext {
  const workRoot = join(config.outDir, '.work')
  const statePath = join(workRoot, 'state.json')
  let state = emptyState()
  if (existsSync(statePath)) {
    const saved = readJsonFile(statePath)
    if (
      saved === null ||
      typeof saved !== 'object' ||
      !Array.isArray((saved as RealWorkState).stagesRun)
    ) {
      throw new Error(`${statePath} is not a real-work build state`)
    }
    state = { ...state, ...(saved as RealWorkState) }
  }
  return { config, workRoot, statePath, state }
}

export function saveState(ctx: BuildContext): void {
  writeJsonAtomic(ctx.statePath, ctx.state)
}
