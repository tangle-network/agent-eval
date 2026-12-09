/**
 * Problems an agent reported during a campaign: the checks that read each report against its
 * cell, and the accounting that stops charging confirmed task and environment defects to the
 * agent.
 *
 * An agent reports a problem through agent-interface's `report_problem` tool, which a dispatch
 * records with `ctx.reportProblem`. The report is a claim. A `ProblemChecker` reads it against
 * the cell's own record (the dispatch failure, the task's workspace, the task's reference check)
 * and answers confirmed, refuted or inconclusive; the first checker that answers decides. A
 * report no checker answered stays unverified. Only a confirmed report moves a failure out of the
 * agent's count. Every other report stays on the cell, in the run record and in the counts.
 */

import type { AgentProblemReport } from '@tangle-network/agent-interface'
import {
  confirmedProblemDefect,
  type ProblemDefect,
  type ProblemVerification,
  problemKindDefect,
  type ReportedProblem,
  type ShareEstimate,
  taskClusteredShare,
} from '../agent-report'
import { ValidationError } from '../errors'
import {
  classifyFailureReason,
  type FailureClass,
  type FailureReasonRule,
} from '../failure-taxonomy'
import type { CampaignCellResult, CampaignProblemReportCounts, Scenario } from './types'

export interface ProblemCheckInput<TScenario extends Scenario, TArtifact> {
  /** The problem as the agent reported it. */
  report: AgentProblemReport
  scenario: TScenario
  /** The settled cell: artifact, error and its stage, judge scores. A recorded cell read back is the same shape. */
  cell: CampaignCellResult<TArtifact>
}

/** A checker's answer; the campaign records the checker's `name` as its `verifier`. */
export type ProblemCheck = Omit<ProblemVerification, 'verifier'>

/**
 * Reads one reported problem against the cell's own record. Return `undefined` for a report this
 * checker does not read, so the next checker can. A checker that throws answers `inconclusive`
 * with its error: the report is not confirmed, and the failure to check it stays on the record.
 */
export interface ProblemChecker<TScenario extends Scenario = Scenario, TArtifact = unknown> {
  name: string
  check(
    input: ProblemCheckInput<TScenario, TArtifact>,
  ): ProblemCheck | undefined | Promise<ProblemCheck | undefined>
}

const VERDICTS = new Set(['confirmed', 'refuted', 'inconclusive'])

/**
 * Read every unverified problem on the cell with `checkers`, in order; the first answer decides.
 * A problem that already carries a verification keeps it. Returns the cell unchanged when it
 * carries no problems.
 */
export async function checkReportedProblems<TScenario extends Scenario, TArtifact>(
  cell: CampaignCellResult<TArtifact>,
  scenario: TScenario,
  checkers: ReadonlyArray<ProblemChecker<TScenario, TArtifact>>,
): Promise<CampaignCellResult<TArtifact>> {
  const agentReport = cell.agentReport
  if (!agentReport?.problems?.length || checkers.length === 0) return cell
  const problems: ReportedProblem[] = []
  for (const problem of agentReport.problems) {
    problems.push(
      problem.verification ? problem : await checkProblem(problem, scenario, cell, checkers),
    )
  }
  return { ...cell, agentReport: { ...agentReport, problems } }
}

async function checkProblem<TScenario extends Scenario, TArtifact>(
  problem: ReportedProblem,
  scenario: TScenario,
  cell: CampaignCellResult<TArtifact>,
  checkers: ReadonlyArray<ProblemChecker<TScenario, TArtifact>>,
): Promise<ReportedProblem> {
  for (const checker of checkers) {
    let answer: ProblemCheck | undefined
    try {
      answer = await checker.check({ report: problem.report, scenario, cell })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return {
        ...problem,
        verification: {
          verdict: 'inconclusive',
          verifier: checker.name,
          reason: `the check failed: ${message}`,
        },
      }
    }
    if (answer === undefined) continue
    return { ...problem, verification: admitCheck(checker.name, problem.report, answer) }
  }
  return problem
}

/** A checker's answer must be one a run record can hold; a malformed answer is the checker's bug. */
function admitCheck(
  verifier: string,
  report: AgentProblemReport,
  answer: ProblemCheck,
): ProblemVerification {
  if (!VERDICTS.has(answer.verdict)) {
    throw new ValidationError(
      `problem checker '${verifier}' answered verdict '${String(answer.verdict)}'; expected confirmed, refuted or inconclusive`,
    )
  }
  if (typeof answer.reason !== 'string' || answer.reason.trim() === '') {
    throw new ValidationError(`problem checker '${verifier}' answered without a reason`)
  }
  if (answer.defect !== undefined && answer.verdict !== 'confirmed') {
    throw new ValidationError(
      `problem checker '${verifier}' named a defect on a ${answer.verdict} problem; only a confirmed problem is charged`,
    )
  }
  if (
    answer.verdict === 'confirmed' &&
    answer.defect === undefined &&
    problemKindDefect(report.kind) === null
  ) {
    throw new ValidationError(
      `problem checker '${verifier}' confirmed a '${report.kind}' problem without naming its defect (task or environment)`,
    )
  }
  return {
    verdict: answer.verdict,
    verifier,
    reason: answer.reason,
    ...(answer.evidenceRef === undefined ? {} : { evidenceRef: answer.evidenceRef }),
    ...(answer.defect === undefined ? {} : { defect: answer.defect }),
  }
}

/** Failure classes that mean a credential was absent or refused. */
const CREDENTIAL_FAILURE_CLASSES: ReadonlySet<FailureClass> = new Set<FailureClass>([
  'missing_credentials',
  'integration_auth_expired',
  'missing_integration_connection',
])

/**
 * Confirms an `environment_defect` or `bad_credential` report when the cell's own dispatch
 * failure reads, through the failure taxonomy's reason rules, as a class charged to the machine
 * (a credential class, for `bad_credential`). It answers nothing else: a cell that did not fail,
 * or failed in a way the taxonomy charges to the agent or cannot name, is no evidence either
 * way. Pass `rules` when the transport's wording needs rules of its own, as with
 * `classifyFailureReason`.
 */
export function failureReasonProblemChecker<
  TScenario extends Scenario = Scenario,
  TArtifact = unknown,
>(options: { rules?: readonly FailureReasonRule[] } = {}): ProblemChecker<TScenario, TArtifact> {
  return {
    name: 'failure-reason',
    check({ report, cell }) {
      if (report.kind !== 'environment_defect' && report.kind !== 'bad_credential') return undefined
      if (!dispatchFailed(cell)) return undefined
      const classified = classifyFailureReason(cell.error, options.rules)
      if (classified.blame !== 'machine') return undefined
      if (
        report.kind === 'bad_credential' &&
        !CREDENTIAL_FAILURE_CLASSES.has(classified.failureClass)
      ) {
        return undefined
      }
      return {
        verdict: 'confirmed',
        reason: `the cell's dispatch failure reads as ${classified.failureClass}, which the failure taxonomy charges to the machine`,
        evidenceRef: `campaign-cell:${cell.cellId}:error`,
      }
    },
  }
}

/** A dispatch-stage failure, or a failure from before stages were recorded; never a skip. */
function dispatchFailed(cell: Pick<CampaignCellResult<unknown>, 'error' | 'errorStage'>): boolean {
  return (
    typeof cell.error === 'string' &&
    cell.error !== '' &&
    !cell.error.startsWith('skipped:') &&
    cell.errorStage !== 'judge'
  )
}

/** Reports across cells, by verdict; `undefined` when no cell carries one. */
export function campaignProblemReportCounts(
  cells: ReadonlyArray<Pick<CampaignCellResult<unknown>, 'agentReport'>>,
): CampaignProblemReportCounts | undefined {
  const counts = emptyCounts()
  for (const cell of cells) addCellReports(counts, cell.agentReport?.problems)
  return counts.cellsReporting > 0 ? counts : undefined
}

function emptyCounts(): CampaignProblemReportCounts {
  return {
    cellsReporting: 0,
    reported: 0,
    confirmed: 0,
    refuted: 0,
    inconclusive: 0,
    unverified: 0,
  }
}

function addCellReports(
  counts: CampaignProblemReportCounts,
  problems: readonly ReportedProblem[] | undefined,
): void {
  if (!problems?.length) return
  counts.cellsReporting += 1
  for (const problem of problems) addReport(counts, problem)
}

type ReportCounts = Omit<CampaignProblemReportCounts, 'cellsReporting'>

function addReport(counts: ReportCounts, problem: ReportedProblem): void {
  counts.reported += 1
  const verdict = problem.verification?.verdict
  if (verdict === 'confirmed') counts.confirmed += 1
  else if (verdict === 'refuted') counts.refuted += 1
  else if (verdict === 'inconclusive') counts.inconclusive += 1
  else counts.unverified += 1
}

export interface CampaignProblemAccountingOptions<TArtifact> {
  /** Objective success of a cell that produced an artifact without an error, decided by code. */
  success: (artifact: TArtifact, cell: CampaignCellResult<TArtifact>) => boolean
  /**
   * The dataset each scenario belongs to. Default: every scenario in one dataset, `all`. With a
   * map, a cell whose scenario it does not name is refused rather than guessed.
   */
  datasetByScenarioId?: ReadonlyMap<string, string>
  /** Reason rules that decide a dispatch failure's machine blame; default the taxonomy's. */
  failureReasonRules?: readonly FailureReasonRule[]
}

export interface ProblemAccountingSlice {
  /** Cells that ran: every cell but a skip. */
  cells: number
  /** Cells whose judge failed: a measurement failure, neither a pass nor a failure. */
  unmeasured: number
  passed: number
  /** Measured cells that did not pass: dispatch failures and artifacts `success` rejected. */
  failed: number
  /**
   * Failures charged elsewhere, each cell once: to the task when a reported task defect was
   * confirmed, else to the environment when a reported environment defect was, else to the
   * machine when the cell's dispatch failure reads as a machine class (the rule
   * `repeatReliability` voids by).
   */
  excluded: { task: number; environment: number; machine: number }
  /** `failed` less every exclusion: the failures that remain the agent's. */
  agentFailures: number
  /** Agent failures on cells that carry a report no checker confirmed: still the agent's, and still visible. */
  agentFailuresWithUnconfirmedReport: number
  /** `passed` over measured cells; `null` with none. */
  passRate: number | null
  /**
   * Pass rate over the measured cells with no exclusion and no confirmed defect: what is left
   * once broken tasks and environments are taken out. `null` with none.
   */
  passRateExcludingDefects: number | null
  /** Cells that ran with a confirmed task or environment defect, passed or not. Task-clustered interval. */
  defectRate: ShareEstimate | null
  taskDefectRate: ShareEstimate | null
  environmentDefectRate: ShareEstimate | null
  /** Scenarios with a confirmed task defect on any cell, sorted: the dataset rows to repair. */
  tasksWithConfirmedDefect: string[]
  /** Every report made on these cells, by verdict, and by kind. */
  reports: CampaignProblemReportCounts & { byKind: Record<string, ReportCounts> }
}

export interface CampaignProblemAccounting {
  /** One slice per dataset, keyed by dataset name. */
  datasets: Record<string, ProblemAccountingSlice>
  /** Every cell together. */
  overall: ProblemAccountingSlice
}

interface AccountedCell {
  taskId: string
  dataset: string
  ran: boolean
  measured: boolean
  passed: boolean
  defects: ReadonlySet<ProblemDefect>
  machine: boolean
  problems: readonly ReportedProblem[]
}

/**
 * Agent failures with confirmed defects taken out, and the defect rate, per dataset and overall.
 *
 * A failure is a dispatch failure or an artifact `success` rejects. It stays the agent's unless a
 * check confirmed a task or environment defect the agent reported on that cell, or the dispatch
 * failure itself reads as the machine's. An unverified, refuted or inconclusive report never
 * moves a failure; it is counted beside it. Skipped cells are left out, and judge failures are
 * unmeasured.
 */
export function campaignProblemAccounting<TArtifact>(
  cells: ReadonlyArray<CampaignCellResult<TArtifact>>,
  options: CampaignProblemAccountingOptions<TArtifact>,
): CampaignProblemAccounting {
  const accounted = cells.map((cell) => accountCell(cell, options))
  const byDataset = new Map<string, AccountedCell[]>()
  for (const cell of accounted) {
    if (!cell.ran) continue
    const rows = byDataset.get(cell.dataset) ?? []
    rows.push(cell)
    byDataset.set(cell.dataset, rows)
  }
  const datasets: Record<string, ProblemAccountingSlice> = {}
  for (const name of [...byDataset.keys()].sort()) {
    datasets[name] = sliceOf(byDataset.get(name) ?? [])
  }
  return { datasets, overall: sliceOf(accounted.filter((cell) => cell.ran)) }
}

function accountCell<TArtifact>(
  cell: CampaignCellResult<TArtifact>,
  options: CampaignProblemAccountingOptions<TArtifact>,
): AccountedCell {
  const dataset = options.datasetByScenarioId
    ? options.datasetByScenarioId.get(cell.scenarioId)
    : 'all'
  if (dataset === undefined) {
    throw new ValidationError(
      `campaignProblemAccounting: datasetByScenarioId names no dataset for scenario '${cell.scenarioId}'`,
    )
  }
  const problems = cell.agentReport?.problems ?? []
  const defects = new Set<ProblemDefect>()
  for (const problem of problems) {
    const defect = confirmedProblemDefect(problem)
    if (defect) defects.add(defect)
  }
  const skipped = typeof cell.error === 'string' && cell.error.startsWith('skipped:')
  const judgeFailed = !skipped && cell.errorStage === 'judge'
  const dispatchFailure = dispatchFailed(cell)
  let passed = false
  if (!skipped && !judgeFailed && !dispatchFailure) {
    const verdict = options.success(cell.artifact, cell)
    if (typeof verdict !== 'boolean') {
      throw new TypeError(
        `campaignProblemAccounting: success must return a boolean for cell '${cell.cellId}'`,
      )
    }
    passed = verdict
  }
  const machine =
    dispatchFailure &&
    classifyFailureReason(cell.error, options.failureReasonRules).blame === 'machine'
  return {
    taskId: cell.scenarioId,
    dataset,
    ran: !skipped,
    measured: !skipped && !judgeFailed,
    passed,
    defects,
    machine,
    problems,
  }
}

function sliceOf(cells: readonly AccountedCell[]): ProblemAccountingSlice {
  const measured = cells.filter((cell) => cell.measured)
  const failures = measured.filter((cell) => !cell.passed)
  const excluded = { task: 0, environment: 0, machine: 0 }
  let agentFailures = 0
  let agentFailuresWithUnconfirmedReport = 0
  for (const cell of failures) {
    if (cell.defects.has('task')) excluded.task += 1
    else if (cell.defects.has('environment')) excluded.environment += 1
    else if (cell.machine) excluded.machine += 1
    else {
      agentFailures += 1
      if (cell.problems.some((problem) => problem.verification?.verdict !== 'confirmed')) {
        agentFailuresWithUnconfirmedReport += 1
      }
    }
  }
  const clean = measured.filter((cell) => cell.defects.size === 0 && !cell.machine)
  const reports = { ...emptyCounts(), byKind: {} as ProblemAccountingSlice['reports']['byKind'] }
  for (const cell of cells) {
    addCellReports(reports, cell.problems)
    for (const problem of cell.problems) {
      const kind = problem.report.kind
      const counts = reports.byKind[kind] ?? {
        reported: 0,
        confirmed: 0,
        refuted: 0,
        inconclusive: 0,
        unverified: 0,
      }
      addReport(counts, problem)
      reports.byKind[kind] = counts
    }
  }
  return {
    cells: cells.length,
    unmeasured: cells.length - measured.length,
    passed: measured.length - failures.length,
    failed: failures.length,
    excluded,
    agentFailures,
    agentFailuresWithUnconfirmedReport,
    passRate: rate(measured.length - failures.length, measured.length),
    passRateExcludingDefects: rate(clean.filter((cell) => cell.passed).length, clean.length),
    defectRate: taskClusteredShare(cells, (cell) => cell.defects.size > 0),
    taskDefectRate: taskClusteredShare(cells, (cell) => cell.defects.has('task')),
    environmentDefectRate: taskClusteredShare(cells, (cell) => cell.defects.has('environment')),
    tasksWithConfirmedDefect: [
      ...new Set(cells.filter((cell) => cell.defects.has('task')).map((cell) => cell.taskId)),
    ].sort(),
    reports,
  }
}

function rate(hits: number, n: number): number | null {
  return n === 0 ? null : hits / n
}
