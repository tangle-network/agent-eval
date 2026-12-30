import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import {
  type ComponentEvidence,
  type ComponentSurface,
  compareOptimizationMethods,
  type ExternalTextEvaluationResponse,
  externalTextOptimizationMethod,
  gepaOptimizationMethod,
  type OptimizationMethod,
  type Scenario,
  scopedOptimizationMethod,
} from '../../src/campaign'
import { localOptimizerModel, startModelServer } from './official-optimizer-test-support'

interface Artifact {
  nodes: Record<string, string>
  answer: string
}

const baseline: ComponentSurface = {
  kind: 'components',
  components: { router: 'ROUTER_PROMPT', planner: 'PLANNER_PROMPT' },
}
const officialPython = process.env.AGENT_EVAL_TEST_PYTHON?.trim()
let runDir: string
beforeEach(async () => {
  runDir = await mkdtemp(join(tmpdir(), 'component-evidence-'))
})
afterEach(() => rm(runDir, { recursive: true, force: true }))

const describeNodes = (artifact: Artifact): ComponentEvidence => ({
  kind: 'component-evidence',
  components: artifact.nodes,
  shared: artifact.answer,
})

/** Every run is a two-node graph whose nodes and final answer each leave their own trace. */
function compare(method: OptimizationMethod<Scenario, Artifact>, reps = 1) {
  const graphCase = (id: string) => ({ id, kind: 'graph' })
  return compareOptimizationMethods<Scenario, Artifact>({
    methods: [method],
    baselineSurface: baseline,
    trainScenarios: [graphCase('train')],
    selectionScenarios: [graphCase('selection')],
    testScenarios: [graphCase('test-1'), graphCase('test-2')],
    dispatchWithSurface: async (_surface, _scenario, { rep }) => ({
      nodes: { router: `ROUTER_TRACE_${rep}`, planner: `PLANNER_TRACE_${rep}` },
      answer: `FINAL_ANSWER_${rep}`,
    }),
    judges: [
      {
        name: 'outcome',
        dimensions: [{ key: 'solved', description: 'The graph solved the case' }],
        score: ({ artifact }) => {
          const solved = artifact.answer.endsWith('_1') ? 1 : 0
          return { composite: solved, dimensions: { solved }, notes: '' }
        },
      },
    ],
    runDir,
    costCeiling: 1,
    seed: 7,
    resamples: 40,
    expectUsage: 'off',
    optimizationRunOptions: { expectUsage: 'off', reps },
  })
}

/** An optimizer that scores its seed once and keeps what it was shown. */
function observer(
  shown: ExternalTextEvaluationResponse['info'][],
  describeArtifact: (artifact: Artifact) => unknown,
  maxEvidenceChars?: number,
) {
  return externalTextOptimizationMethod<Scenario, Artifact>({
    name: 'observer',
    source: { kind: 'package', package: 'observer', version: '1.0.0' },
    objective: 'Read the evidence.',
    evaluationId: 'component-evidence',
    maxEvaluations: 1,
    maxOptimizerCostUsd: 0,
    describeArtifact,
    ...(maxEvidenceChars === undefined ? {} : { maxEvidenceChars }),
    async run(context) {
      const { info } = await context.evaluate({
        candidate: context.seedCandidate,
        exampleId: 'train',
      })
      shown.push(info)
      return {
        bestCandidate: context.seedCandidate,
        resumed: false,
        costAccounting: { kind: 'no-paid-work' },
      }
    },
  })
}

it('gives a component search only the evidence about the components it holds', async () => {
  const shown: ExternalTextEvaluationResponse['info'][] = []
  await compare(observer(shown, describeNodes))
  const router = scopedOptimizationMethod<Scenario, Artifact>({
    name: 'router-only',
    method: observer(shown, describeNodes),
    project: (surface) => ({
      kind: 'components',
      components: { router: (surface as ComponentSurface).components.router! },
    }),
    merge: (whole, part) => ({
      kind: 'components',
      components: {
        ...(whole as ComponentSurface).components,
        ...(part as ComponentSurface).components,
      },
    }),
  })
  await rm(runDir, { recursive: true, force: true })
  await compare(router)
  expect(shown).toMatchObject([
    {
      artifact: 'FINAL_ANSWER_0',
      componentEvidence: { router: 'ROUTER_TRACE_0', planner: 'PLANNER_TRACE_0' },
    },
    { artifact: 'FINAL_ANSWER_0', componentEvidence: { router: 'ROUTER_TRACE_0' } },
  ])
  expect(shown[1]!.componentEvidence).not.toHaveProperty('planner')
})

it('shares the evidence limit between components instead of dropping one', async () => {
  const shown: ExternalTextEvaluationResponse['info'][] = []
  const long = (name: string) => ({ log: `${name}_HEAD ${'step '.repeat(400)}${name}_TAIL` })
  await compare(
    observer(
      shown,
      () => ({
        kind: 'component-evidence',
        components: { router: long('ROUTER'), planner: long('PLANNER') },
      }),
      1_200,
    ),
  )
  expect(JSON.stringify(shown[0]).length).toBeLessThanOrEqual(1_200)
  for (const [name, evidence] of Object.entries(shown[0]!.componentEvidence!)) {
    expect(evidence).toContain(`${name.toUpperCase()}_HEAD`)
    expect(evidence).toContain(`${name.toUpperCase()}_TAIL`)
  }
})

it('refuses evidence that names no component of the candidate', async () => {
  const misspelled = () => ({ kind: 'component-evidence', components: { ruoter: 'trace' } })
  await expect(compare(observer([], misspelled))).rejects.toThrow(/ruoter.*router, planner/s)
})

/** The reflection requests official GEPA sent, by the component whose text each one revises. */
async function reflections(contrastive: boolean) {
  const server = await startModelServer('```\nREVISED_PROMPT\n```')
  try {
    await compare(
      gepaOptimizationMethod<Scenario, Artifact>({
        objective: 'Solve the case.',
        evaluationId: 'component-evidence',
        recipe: {
          kind: 'engine',
          run: {
            engine: 'gepa',
            maxEvaluations: 6,
            maxProposerCostUsd: 1,
            maxConcurrency: 1,
            engineConfig: {
              engine: {
                capture_stdio: false,
                max_workers: 1,
                parallel: false,
                raise_on_exception: true,
              },
              reflection: { reflection_minibatch_size: 1, skip_perfect_score: false },
            },
          },
        },
        optimizer: localOptimizerModel(server.baseUrl),
        describeArtifact: describeNodes,
        ...(contrastive
          ? {
              contrastiveEvidence: {
                judge: 'outcome',
                dimension: 'solved',
                failureAtMost: 0,
                successAtLeast: 1,
              },
            }
          : {}),
        runner: { command: officialPython!, args: ['-m', 'agent_eval_rpc.gepa_bridge'] },
      }),
      contrastive ? 2 : 1,
    )
    const sent = server.requests.map(({ body }) => JSON.stringify(body))
    const about = (prompt: string) => sent.filter((request) => request.includes(prompt))
    return { router: about('ROUTER_PROMPT'), planner: about('PLANNER_PROMPT') }
  } finally {
    await server.close()
  }
}

it.skipIf(!officialPython).each([false, true])(
  'lets official GEPA revise each component from its own evidence (contrast: %s)',
  async (contrastive) => {
    const { router, planner } = await reflections(contrastive)
    expect(router.length).toBeGreaterThan(0)
    expect(planner.length).toBeGreaterThan(0)
    for (const request of router) {
      expect(request).toContain('ROUTER_TRACE_0')
      expect(request).toContain('FINAL_ANSWER_0')
      expect(request).not.toContain('PLANNER_TRACE')
      if (contrastive) expect(request).toContain('ROUTER_TRACE_1')
    }
    for (const request of planner) {
      expect(request).toContain('PLANNER_TRACE_0')
      expect(request).not.toContain('ROUTER_TRACE')
    }
  },
  300_000,
)
