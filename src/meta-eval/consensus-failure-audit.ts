/**
 * Stand-in for the red proof. It accepts the panel and returns no audit rows,
 * so the proof's assertions fail until the audit, the regrade, and tests_failed land.
 */

export interface ConsensusCheck {
  id: string
  passed: boolean | null
}

export interface ConsensusPanelCell {
  scenarioId: string
  profileId: string
  servedModel: string
  role?: 'panel' | 'oracle' | 'null'
  checks: readonly ConsensusCheck[]
}

export interface ConsensusFailure {
  scenarioId: string
  checkId: string
  otherChecksPassRate: number
}

export function consensusFailureAudit(
  _cells: readonly ConsensusPanelCell[],
): ConsensusFailure[] {
  return []
}

export interface FailedAuditCell {
  id: string
  consensus: boolean
}

export function falseRejectionSample<T extends FailedAuditCell>(
  _failed: readonly T[],
  _options: { seed: number; perStratum: number },
): { consensus: T[]; other: T[] } {
  return { consensus: [], other: [] }
}

export interface GraderErrata {
  checkId: string
  verdict: 'defect'
  auditor: string
  author: string
  auditRef: string
}

export function sealErrata(record: GraderErrata): GraderErrata {
  return record
}

export interface RetainedGrade {
  id: string
  output?: string
  checks: readonly ConsensusCheck[]
}

export interface RegradedRun {
  id: string
  before: number | null
  after: number | null
  unmeasured?: { reason: 'grader-defect'; auditRef: string }
}

export function regradeRetainedOutputs(
  _rows: readonly RetainedGrade[],
  _errata: readonly GraderErrata[],
  _regradeCheck: (output: string, checkId: string) => boolean | null,
): RegradedRun[] {
  return []
}
