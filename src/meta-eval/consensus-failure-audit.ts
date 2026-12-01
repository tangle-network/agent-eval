/**
 * Checks every panel profile fails, ranked by how much of the rest of the
 * case those profiles pass. An isolated failure ranks above a case the panel
 * misses broadly. Oracle and null controls are not panel members.
 *
 * The seeded sample is the population for a false-rejection bound. It is
 * stratified, and it is not the consensus-selected set: do not hand either
 * stratum, or the consensus rows, to `auditEvaluator` as its population.
 */

import { compareCodeUnits } from '../ledger-core/canonical'
import { mulberry32 } from '../statistics/random'

export interface ConsensusCheck {
  id: string
  /** Null means the check was not measured. */
  passed: boolean | null
}

export interface ConsensusPanelCell {
  scenarioId: string
  profileId: string
  servedModel: string
  /** Omitted cells are panel members. */
  role?: 'panel' | 'oracle' | 'null'
  checks: readonly ConsensusCheck[]
}

export interface ConsensusFailure {
  scenarioId: string
  checkId: string
  /** Share of this case's other measured checks that the panel profiles passed. */
  otherChecksPassRate: number
}

export function consensusFailureAudit(
  cells: readonly ConsensusPanelCell[],
): ConsensusFailure[] {
  const panel = cells.filter((cell) => cell.role === undefined || cell.role === 'panel')
  const models = new Set(
    panel.map((cell) => cell.servedModel.trim()).filter((model) => model.length > 0),
  )
  if (models.size < 2) {
    throw new Error('consensus failure audit needs two served models')
  }
  const byScenario = new Map<string, ConsensusPanelCell[]>()
  for (const cell of panel) {
    const rows = byScenario.get(cell.scenarioId) ?? []
    rows.push(cell)
    byScenario.set(cell.scenarioId, rows)
  }
  const failures: ConsensusFailure[] = []
  for (const [scenarioId, rows] of byScenario) {
    const profiles = rows.map(checksById)
    const ids = [...new Set(profiles.flatMap((profile) => [...profile.keys()]))].sort(
      compareCodeUnits,
    )
    for (const checkId of ids) {
      if (!profiles.every((profile) => profile.get(checkId) === false)) continue
      failures.push({
        scenarioId,
        checkId,
        otherChecksPassRate: otherPassRate(profiles, checkId),
      })
    }
  }
  return failures.sort((a, b) => {
    if (a.otherChecksPassRate !== b.otherChecksPassRate) {
      return b.otherChecksPassRate - a.otherChecksPassRate
    }
    const scenario = compareCodeUnits(a.scenarioId, b.scenarioId)
    return scenario === 0 ? compareCodeUnits(a.checkId, b.checkId) : scenario
  })
}

function checksById(cell: ConsensusPanelCell): Map<string, boolean | null> {
  const checks = new Map<string, boolean | null>()
  for (const check of cell.checks) {
    if (checks.has(check.id)) {
      throw new Error(`duplicate check '${check.id}' on ${cell.scenarioId}/${cell.profileId}`)
    }
    checks.set(check.id, check.passed)
  }
  return checks
}

function otherPassRate(
  profiles: ReadonlyArray<Map<string, boolean | null>>,
  checkId: string,
): number {
  let measured = 0
  let passed = 0
  for (const profile of profiles) {
    for (const [id, verdict] of profile) {
      if (id === checkId || verdict === null) continue
      measured += 1
      if (verdict === true) passed += 1
    }
  }
  return measured === 0 ? 0 : passed / measured
}

export interface FailedAuditCell {
  id: string
  consensus: boolean
}

/** A seeded sample of failed cells, split by whether the failure is a consensus row. */
export function falseRejectionSample<T extends FailedAuditCell>(
  failed: readonly T[],
  options: { seed: number; perStratum: number },
): { consensus: T[]; other: T[] } {
  if (!Number.isInteger(options.perStratum) || options.perStratum < 1) {
    throw new Error('falseRejectionSample perStratum must be a positive integer')
  }
  const rng = mulberry32(options.seed)
  const byId = (a: FailedAuditCell, b: FailedAuditCell) => compareCodeUnits(a.id, b.id)
  const consensus = failed.filter((cell) => cell.consensus).sort(byId)
  const other = failed.filter((cell) => !cell.consensus).sort(byId)
  return {
    consensus: shuffle(consensus, rng).slice(0, options.perStratum),
    other: shuffle(other, rng).slice(0, options.perStratum),
  }
}

function shuffle<T>(items: readonly T[], rng: () => number): T[] {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1))
    const swap = out[i] as T
    out[i] = out[j] as T
    out[j] = swap
  }
  return out
}

export interface GraderErrata {
  checkId: string
  verdict: 'defect'
  auditor: string
  author: string
  auditRef: string
}

/** Refuse an errata record whose auditor is the check's author. */
export function sealErrata(record: GraderErrata): GraderErrata {
  const auditor = record.auditor.trim()
  const author = record.author.trim()
  if (auditor.length === 0 || author.length === 0 || auditor === author) {
    throw new Error('an errata auditor must differ from the check author')
  }
  return {
    ...record,
    auditor,
    author,
    auditRef: record.auditRef.trim(),
    checkId: record.checkId.trim(),
  }
}

export interface RetainedGrade {
  id: string
  /** Absent when the output was not retained, so the errata cannot regrade it. */
  output?: string
  checks: readonly ConsensusCheck[]
}

export interface RegradedRun {
  id: string
  before: number | null
  after: number | null
  unmeasured?: { reason: 'grader-defect'; auditRef: string }
}

/**
 * Apply sealed errata to retained outputs. A row whose output was not kept is
 * stored unmeasured, with the errata's audit reference, instead of a new score.
 */
export function regradeRetainedOutputs(
  rows: readonly RetainedGrade[],
  errata: readonly GraderErrata[],
  regradeCheck: (output: string, checkId: string) => boolean | null,
): RegradedRun[] {
  return rows.map((row) => {
    const before = checkScore(row.checks)
    const defects = errata.filter((record) =>
      row.checks.some((check) => check.id === record.checkId),
    )
    if (defects.length === 0) return { id: row.id, before, after: before }
    const auditRef = defects[0]?.auditRef ?? ''
    if (row.output === undefined) {
      return { id: row.id, before, after: null, unmeasured: { reason: 'grader-defect', auditRef } }
    }
    const output = row.output
    const checks = row.checks.map((check) => {
      if (!defects.some((record) => record.checkId === check.id)) return check
      return { id: check.id, passed: regradeCheck(output, check.id) }
    })
    return { id: row.id, before, after: checkScore(checks) }
  })
}

function checkScore(checks: readonly ConsensusCheck[]): number | null {
  const measured = checks.filter((check) => check.passed !== null)
  if (measured.length === 0) return null
  return measured.filter((check) => check.passed === true).length / measured.length
}
