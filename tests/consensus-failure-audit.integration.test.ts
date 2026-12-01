import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { proposeSynthesisTargets } from '../src/active-learning'
import { parseVerificationOutcome } from '../src/analyst/benchmark-verification-outcome'
import { Dataset } from '../src/dataset'
import {
  consensusFailureAudit,
  falseRejectionSample,
  regradeRetainedOutputs,
  sealErrata,
} from '../src/meta-eval/consensus-failure-audit'
import { runTestGradedScenario } from '../src/test-graded-scenario'
import { FileSystemTraceStore } from '../src/trace/store'

// Docs-only later-fix tasks from the sixth press, and the source-overlap ones.
const docsOnly = ['agent-app-865', 'agent-app-867', 'sandbox-ui-322', 'traces-103']
const sourceOverlap = [
  'agent-gateway-52',
  'agent-gateway-53',
  'agent-runtime-2608',
  'sandbox-ui-329',
]

const roots: string[] = []
afterAll(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))))

describe('consensus failure audit', () => {
  it('ranks an isolated failing check above a case the panel misses broadly', () => {
    const models = [
      { profileId: 'glm', servedModel: 'glm-5.3' },
      { profileId: 'kimi', servedModel: 'kimi-k2.6' },
    ]
    const panel = [...docsOnly, ...sourceOverlap].flatMap((scenarioId) =>
      models.map((model) => ({
        scenarioId,
        ...model,
        checks: docsOnly.includes(scenarioId)
          ? [
              { id: 'own-tests', passed: true },
              { id: 'later-fix', passed: false },
            ]
          : [
              { id: 'own-tests', passed: false },
              { id: 'later-fix', passed: false },
            ],
      })),
    )
    const ranked = consensusFailureAudit([
      ...panel,
      {
        scenarioId: 'traces-103',
        profileId: 'oracle',
        servedModel: 'oracle',
        role: 'oracle',
        checks: [
          { id: 'own-tests', passed: true },
          { id: 'later-fix', passed: true },
        ],
      },
      {
        scenarioId: 'traces-103',
        profileId: 'null',
        servedModel: 'null',
        role: 'null',
        checks: [
          { id: 'own-tests', passed: false },
          { id: 'later-fix', passed: false },
        ],
      },
    ])
    const order = ranked.map((row) => row.scenarioId)
    const firstOverlap = order.findIndex((id) => sourceOverlap.includes(id))
    expect(firstOverlap).toBeGreaterThan(0)
    expect(order.slice(0, firstOverlap).every((id) => docsOnly.includes(id))).toBe(true)
    expect(new Set(order.filter((id) => docsOnly.includes(id)))).toEqual(new Set(docsOnly))
    expect(new Set(order.filter((id) => sourceOverlap.includes(id)))).toEqual(
      new Set(sourceOverlap),
    )
  })

  it('lists only the check that demands 150000.0', () => {
    const expected = '150000.0'
    const answers = [
      { profileId: 'comma', servedModel: 'glm-5.3', answer: '150,000' },
      { profileId: 'plain', servedModel: 'glm-5.3', answer: '150000' },
      { profileId: 'scientific', servedModel: 'kimi-k2.6', answer: '1.5e5' },
    ]
    const ranked = consensusFailureAudit(
      answers.map((profile) => ({
        scenarioId: 'amount-case',
        profileId: profile.profileId,
        servedModel: profile.servedModel,
        checks: [
          { id: 'amount', passed: profile.answer === expected },
          { id: 'unit', passed: true },
          { id: 'label', passed: profile.profileId !== 'comma' },
        ],
      })),
    )
    expect(ranked.map((row) => row.checkId)).toEqual(['amount'])
  })

  it('samples failed cells from both strata and does not return the whole consensus set', () => {
    const failed = [
      ...['c1', 'c2', 'c3', 'c4'].map((id) => ({ id, consensus: true })),
      ...['o1', 'o2', 'o3'].map((id) => ({ id, consensus: false })),
    ]
    const sample = falseRejectionSample(failed, { seed: 16, perStratum: 2 })
    expect(sample.consensus).toHaveLength(2)
    expect(sample.other).toHaveLength(2)
    expect(sample.consensus.every((cell) => cell.consensus)).toBe(true)
    expect(sample.other.every((cell) => !cell.consensus)).toBe(true)
    expect(falseRejectionSample(failed, { seed: 16, perStratum: 2 })).toEqual(sample)
  })

  it('regrades retained output and stores a missing output as a grader defect', () => {
    const errata = sealErrata({
      checkId: 'later-fix',
      verdict: 'defect',
      auditor: 'reader',
      author: 'author',
      auditRef: 'traces-103/later-fix',
    })
    expect(() => sealErrata({ ...errata, auditor: errata.author })).toThrow(/auditor/)
    const [kept, missing] = regradeRetainedOutputs(
      [
        {
          id: 'kept',
          output: 'retained',
          checks: [{ id: 'later-fix', passed: false }],
        },
        {
          id: 'missing',
          checks: [{ id: 'later-fix', passed: false }],
        },
      ],
      [errata],
      () => true,
    )
    expect(kept).toEqual({ id: 'kept', before: 0, after: 1 })
    expect(missing).toEqual({
      id: 'missing',
      before: 0,
      after: null,
      unmeasured: { reason: 'grader-defect', auditRef: 'traces-103/later-fix' },
    })
  })

  it('marks checks past the reported-name cap null and keeps the counts', () => {
    const parser_results = Object.fromEntries(
      Array.from({ length: 21 }, (_, index) => [
        `check-${String(index).padStart(2, '0')}`,
        'failed',
      ]),
    )
    const outcome = parseVerificationOutcome([
      {
        relativePath: 'results.json',
        content: JSON.stringify({
          is_resolved: false,
          failure_mode: 'unset',
          parser_results,
        }),
      },
    ])
    expect(outcome.failedCheckCount).toBe(21)
    expect(outcome.failedChecks).toHaveLength(20)
    expect(outcome.checks).toHaveLength(21)
    expect(outcome.checks?.filter((check) => check.passed === null)).toEqual([
      { id: 'check-20', passed: null },
    ])
  })

  it('does not call a hidden test for an unstated export a format failure', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tests-failed-'))
    roots.push(root)
    await writeFile(join(root, 'index.mjs'), 'export function answer() { return 1 }\n')
    await writeFile(
      join(root, 'hidden.test.mjs'),
      [
        "import { unstatedExport } from './index.mjs'",
        "if (typeof unstatedExport !== 'function') process.exit(1)",
        '',
      ].join('\n'),
    )
    const store = new FileSystemTraceStore({ dir: root })
    const scenarioIds = ['export-a', 'export-b', 'export-c']
    const results = []
    for (const id of scenarioIds) {
      results.push(
        await runTestGradedScenario(
          { id, harness: { cwd: root, testCommand: 'node hidden.test.mjs' } },
          store,
        ),
      )
    }
    expect(results.every((result) => result.failureClass === 'tests_failed')).toBe(true)
    expect(results.some((result) => result.failureClass === 'format_drift')).toBe(false)
    const dataset = new Dataset({
      name: 'unstated-export',
      provenance: { createdAt: '2026-12-01T00:00:00Z', version: '1' },
      scenarios: scenarioIds.map((id) => ({ id, payload: {}, difficulty: 'medium' as const })),
    })
    const targets = await proposeSynthesisTargets(dataset, store)
    expect(targets.some((target) => target.reason === 'failure-cluster')).toBe(false)
  })
})
