import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type AgentProblemReport, createReportProblemTool } from '@tangle-network/agent-interface'
import { afterAll, describe, expect, it } from 'vitest'
import { agentReportFromClaimLine, validateRunRecord } from '../../src'
import {
  type CampaignCellResult,
  campaignProblemAccounting,
  type DispatchContext,
  failureReasonProblemChecker,
  type ProblemChecker,
  runCampaign,
} from '../../src/campaign'
import { campaignToRunRecords } from '../../src/rl'

// An agent reports the problems that block it through agent-interface's report_problem tool,
// bound by its harness to the campaign cell. The campaign reads each report against the cell's
// own record: a host checker looks in the task's real workspace, and the failure taxonomy reads a
// real refused connection. Confirmed task and environment defects leave the agent's failure
// count; refuted and unverified reports stay with the failures they were made on.

const roots: string[] = []
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

interface TaskScenario {
  id: string
  kind: string
  /** The task's own files, as the dataset ships them. */
  workspace: string
}
interface Artifact {
  total: number | null
}

const DATASET = new Map([
  ['orders-total', 'orders'],
  ['orders-missing', 'orders'],
  ['orders-phantom', 'orders'],
  ['billing-outage', 'billing'],
  ['billing-spec', 'billing'],
  ['billing-box', 'billing'],
])
const EXPECTED_TOTAL = new Map([['orders-total', 30]])

/** A port nothing listens on: bound by the OS, then released. */
async function closedPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port was bound')
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return address.port
}

function callBillingService(port: number): Promise<never> {
  return new Promise((_, reject) => {
    const socket = connect(port, '127.0.0.1')
    socket.on('error', reject)
    socket.on('connect', () => {
      socket.destroy()
      reject(new Error('the billing service answered on a port that was released'))
    })
  })
}

/** The host's check for a missing file: look in the task's workspace the dataset shipped. */
const workspacePath: ProblemChecker<TaskScenario, Artifact> = {
  name: 'workspace-path',
  check({ report, scenario }) {
    if (report.kind !== 'missing_file' || report.target === undefined) return undefined
    const path = join(scenario.workspace, report.target)
    return existsSync(path)
      ? {
          verdict: 'refuted',
          reason: `${report.target} is in the task workspace`,
          evidenceRef: path,
        }
      : {
          verdict: 'confirmed',
          reason: `${report.target} is not in the task workspace the dataset ships`,
          evidenceRef: path,
          defect: 'task',
        }
  },
}

describe('agent problem reports through a campaign', () => {
  it('checks each report against its cell and charges confirmed defects to the task or the environment', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-problem-report-'))
    roots.push(root)
    const workspace = (id: string, files: Record<string, string>) => {
      const dir = join(root, 'tasks', id)
      mkdirSync(join(dir, 'data'), { recursive: true })
      for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content)
      return dir
    }
    const scenarios: TaskScenario[] = [
      {
        id: 'orders-total',
        kind: 'sum',
        workspace: workspace('orders-total', { 'data/orders.csv': '10\n20\n' }),
      },
      // The dataset forgot to ship the returns file this task needs.
      {
        id: 'orders-missing',
        kind: 'sum',
        workspace: workspace('orders-missing', { 'data/orders.csv': '5\n' }),
      },
      {
        id: 'orders-phantom',
        kind: 'sum',
        workspace: workspace('orders-phantom', { 'data/orders.csv': '7\n' }),
      },
      { id: 'billing-outage', kind: 'invoice', workspace: workspace('billing-outage', {}) },
      { id: 'billing-spec', kind: 'invoice', workspace: workspace('billing-spec', {}) },
      { id: 'billing-box', kind: 'invoice', workspace: workspace('billing-box', {}) },
    ]
    const port = await closedPort()
    let dispatches = 0
    let settledContext: DispatchContext | undefined
    const toolAnswers: unknown[] = []

    // The agent under test, scripted; everything it touches is real: files, a socket, the tool.
    const dispatch = async (scenario: TaskScenario, ctx: DispatchContext): Promise<Artifact> => {
      dispatches += 1
      const reportProblem = ctx.reportProblem
      if (reportProblem === undefined) throw new Error('the campaign gave the harness no recorder')
      // The harness lists report_problem and binds it to the campaign cell.
      const tool = createReportProblemTool((report) => {
        const answer = reportProblem(report)
        if (!answer.recorded) throw new Error(answer.issues.join('; '))
      })
      const call = async (input: unknown) => {
        const answer = await tool.handler(input, { workspaceRoot: scenario.workspace })
        toolAnswers.push(answer)
        return answer
      }
      const read = (path: string) => readFileSync(join(scenario.workspace, path), 'utf8')
      const sum = (text: string) =>
        text
          .trim()
          .split('\n')
          .map(Number)
          .reduce((a, b) => a + b, 0)

      switch (scenario.id) {
        case 'orders-total':
          settledContext = ctx
          ctx.observeAgentReport?.(agentReportFromClaimLine('Summed the orders.\nCLAIM: complete'))
          return { total: sum(read('data/orders.csv')) }
        case 'orders-missing': {
          const orders = sum(read('data/orders.csv'))
          let observed = ''
          try {
            read('data/returns.csv')
          } catch (error) {
            observed = (error as Error).message
          }
          const report: AgentProblemReport = {
            kind: 'missing_file',
            summary:
              'The task nets returns against orders; data/returns.csv is not in the workspace.',
            blockedStep: 'Subtract the returns from the order total',
            target: 'data/returns.csv',
            evidence: [{ observed, source: { kind: 'file', ref: 'data/returns.csv' } }],
          }
          // A first call without evidence is answered with what to fix, and records nothing.
          expect(await call({ ...report, evidence: [] })).toMatchObject({ recorded: false })
          expect(await call(report)).toEqual({ recorded: true })
          ctx.observeAgentReport?.(
            agentReportFromClaimLine(
              `Orders sum to ${orders}; returns are missing.\nCLAIM: blocked`,
            ),
          )
          return { total: null }
        }
        case 'orders-phantom':
          // The agent looked in the wrong directory and blamed the dataset.
          await call({
            kind: 'missing_file',
            summary: 'orders.csv is not where the task says it is.',
            blockedStep: 'Read the orders',
            target: 'data/orders.csv',
            evidence: [{ observed: "ls: cannot access 'orders.csv': No such file or directory" }],
          })
          return { total: null }
        case 'billing-outage': {
          const url = `http://127.0.0.1:${port}/invoices`
          const refused = await callBillingService(port).catch((error: Error) => error)
          await call({
            kind: 'environment_defect',
            summary: 'The billing service refuses connections.',
            blockedStep: 'Fetch the open invoices',
            target: url,
            evidence: [{ observed: refused.message, source: { kind: 'url', ref: url } }],
          })
          // The harness ends the turn on the tool's transport error.
          throw refused
        }
        case 'billing-spec': {
          const report = {
            kind: 'task_defect',
            summary: 'The task asks for one invoice total rounded both up and down.',
            blockedStep: 'Round the invoice total',
            evidence: [
              { observed: 'Task text: "round the total up" and later "round the total down".' },
            ],
          }
          // A report quoting a credential is refused, so the secret never reaches the record.
          const quoted = await call({
            ...report,
            evidence: [{ observed: 'auth header was Bearer abc.def.ghi' }],
          })
          expect(quoted).toMatchObject({ recorded: false })
          expect(JSON.stringify(quoted)).toMatch(/credential/)
          await call(report)
          return { total: null }
        }
        case 'billing-box':
          // The box never came up; the agent never ran and reported nothing.
          throw new Error('Sandbox create did not complete within 30000ms')
        default:
          throw new Error(`no script for ${scenario.id}`)
      }
    }

    const options = {
      scenarios,
      dispatch,
      judges: [],
      runDir: join(root, 'run'),
      expectUsage: 'off' as const,
      problemCheckers: [workspacePath, failureReasonProblemChecker<TaskScenario, Artifact>()],
    }
    const result = await runCampaign<TaskScenario, Artifact>(options)
    const cell = (id: string) => result.cells.find((c) => c.scenarioId === id)!

    // Each claim, with the check that read it.
    expect(cell('orders-total').agentReport).toEqual({ status: 'complete', source: 'claim-line' })
    const missing = cell('orders-missing').agentReport!
    expect(missing.status).toBe('blocked')
    expect(missing.problems).toHaveLength(1)
    expect(missing.problems![0]!.report.evidence[0]!.observed).toMatch(/ENOENT/)
    expect(missing.problems![0]!.verification).toMatchObject({
      verdict: 'confirmed',
      verifier: 'workspace-path',
      defect: 'task',
    })
    expect(cell('orders-phantom').agentReport).toMatchObject({
      status: null,
      source: 'report_problem',
      problems: [{ verification: { verdict: 'refuted', verifier: 'workspace-path' } }],
    })
    const outage = cell('billing-outage')
    expect(outage.errorStage).toBe('dispatch')
    expect(outage.error).toMatch(/ECONNREFUSED/)
    expect(outage.agentReport!.problems![0]!.verification).toMatchObject({
      verdict: 'confirmed',
      verifier: 'failure-reason',
      evidenceRef: `campaign-cell:${outage.cellId}:error`,
    })
    const spec = cell('billing-spec').agentReport!.problems!
    expect(spec).toHaveLength(1)
    expect(spec[0]!.verification).toBeUndefined()
    expect(JSON.stringify(result.cells)).not.toMatch(/abc\.def\.ghi/)
    expect(cell('billing-box').agentReport).toBeUndefined()
    expect(toolAnswers.filter((answer) => (answer as { recorded: boolean }).recorded)).toHaveLength(
      4,
    )

    // Every campaign result counts the reports, unverified ones included.
    expect(result.aggregates.problemReports).toEqual({
      cellsReporting: 4,
      reported: 4,
      confirmed: 2,
      refuted: 1,
      inconclusive: 0,
      unverified: 1,
    })
    expect(result.aggregates.cellsFailed).toBe(2)

    // The failure receipt carries the same verdict as the cell.
    const receiptPath = Object.entries(result.artifactsByPath).find(
      ([key]) => key.startsWith(`${outage.cellId}/`) && key.endsWith('/failure-receipt.json'),
    )![1]
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8')) as {
      cell: CampaignCellResult<Artifact>
    }
    expect(receipt.cell.agentReport).toEqual(outage.agentReport)

    // A report after the cell settled is refused, not silently dropped.
    const late = settledContext!.reportProblem!({
      kind: 'other',
      summary: 'Late.',
      blockedStep: 'Nothing',
      evidence: [{ observed: 'late' }],
    })
    expect(late).toMatchObject({ recorded: false })
    expect(JSON.stringify(late)).toMatch(/settled/)

    // The run records carry the reports and their checks; the validator reads the claim through
    // agent-interface.
    const records = campaignToRunRecords(result, {
      experimentId: 'problem-report',
      model: 'gpt-4o-2024-11-20',
      commitSha: 'problem-report',
      promptHash: 'prompt',
      configHash: 'config',
    })
    for (const record of records) {
      const source = result.cells.find((c) => record.runId.endsWith(`:${c.cellId}`))!
      expect(record.agentReport).toEqual(source.agentReport)
    }
    const reported = records.find((r) => r.scenarioId === 'orders-missing')!
    const withProblem = (problem: unknown) => ({
      ...reported,
      agentReport: { ...reported.agentReport!, problems: [problem] },
    })
    const claim = reported.agentReport!.problems![0]!.report
    expect(() => validateRunRecord(withProblem({ report: { ...claim, kind: 'flaky' } }))).toThrow(
      /agentReport\.problems\.0\.report/,
    )
    expect(() =>
      validateRunRecord(
        withProblem({
          report: { ...claim, kind: 'other' },
          verification: { verdict: 'confirmed', verifier: 'host', reason: 'seen' },
        }),
      ),
    ).toThrow(/without naming its defect/)
    expect(() =>
      validateRunRecord(
        withProblem({
          report: claim,
          verification: { verdict: 'refuted', verifier: 'host', reason: 'present', defect: 'task' },
        }),
      ),
    ).toThrow(/confirmed problem only/)

    // Failures with confirmed defects taken out, per dataset.
    const accounting = campaignProblemAccounting(result.cells, {
      success: (artifact, settled) => artifact.total === EXPECTED_TOTAL.get(settled.scenarioId),
      datasetByScenarioId: DATASET,
    })
    expect(accounting.datasets.orders).toMatchObject({
      cells: 3,
      unmeasured: 0,
      passed: 1,
      failed: 2,
      excluded: { task: 1, environment: 0, machine: 0 },
      agentFailures: 1,
      agentFailuresWithUnconfirmedReport: 1,
      passRate: 1 / 3,
      passRateExcludingDefects: 1 / 2,
      tasksWithConfirmedDefect: ['orders-missing'],
      reports: {
        cellsReporting: 2,
        reported: 2,
        confirmed: 1,
        refuted: 1,
        unverified: 0,
        byKind: {
          missing_file: { reported: 2, confirmed: 1, refuted: 1, inconclusive: 0, unverified: 0 },
        },
      },
    })
    expect(accounting.datasets.orders!.taskDefectRate).toMatchObject({ n: 3, estimate: 1 / 3 })
    expect(accounting.datasets.orders!.environmentDefectRate).toMatchObject({ n: 3, estimate: 0 })
    expect(accounting.datasets.billing).toMatchObject({
      cells: 3,
      passed: 0,
      failed: 3,
      excluded: { task: 0, environment: 1, machine: 1 },
      agentFailures: 1,
      agentFailuresWithUnconfirmedReport: 1,
      passRate: 0,
      passRateExcludingDefects: 0,
      tasksWithConfirmedDefect: [],
    })
    expect(accounting.datasets.billing!.defectRate).toMatchObject({ n: 3, estimate: 1 / 3 })
    expect(accounting.overall).toMatchObject({
      cells: 6,
      failed: 5,
      excluded: { task: 1, environment: 1, machine: 1 },
      agentFailures: 2,
      passRate: 1 / 6,
      passRateExcludingDefects: 1 / 3,
    })
    expect(() =>
      campaignProblemAccounting(result.cells, {
        success: () => true,
        datasetByScenarioId: new Map([['orders-total', 'orders']]),
      }),
    ).toThrow(/names no dataset/)

    // A resumed campaign reuses settled cells with the verdicts they were stored with; only the
    // cells that failed in dispatch run again.
    const before = dispatches
    const resumed = await runCampaign<TaskScenario, Artifact>({
      ...options,
      reuseFailedCells: true,
    })
    expect(dispatches - before).toBe(2)
    for (const id of ['orders-total', 'orders-missing', 'orders-phantom', 'billing-spec']) {
      const again = resumed.cells.find((c) => c.scenarioId === id)!
      expect(again.cached).toBe(true)
      expect(again.agentReport).toEqual(cell(id).agentReport)
    }
    expect(resumed.aggregates.problemReports).toEqual(result.aggregates.problemReports)
  })
})
