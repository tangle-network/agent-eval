import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import {
  compareOptimizationMethods,
  gepaOptimizationMethod,
  type GepaOptimizationRecipe,
  type JudgeConfig,
  type OpenAICompatibleOptimizerModel,
  readGepaCandidatePopulationArtifact,
  type Scenario,
} from '../../src/campaign'
import { localOptimizerModel, startModelServer } from './official-optimizer-test-support'

/**
 * The faults one real 190-evaluation tuning run hit (#1647), each replayed
 * through the public comparison, the real Python bridge and the pinned GEPA
 * source. Only the model's replies and the scores are scripted.
 */

const officialPython = process.env.AGENT_EVAL_TEST_PYTHON?.trim()
const officialIt = officialPython ? it : it.skip

interface Answer {
  candidate: string
  scenarioId: string
}

type Objectives = Record<string, number>

function gepaRun(maxEvaluations: number) {
  return {
    engine: 'gepa',
    maxEvaluations,
    maxProposerCostUsd: 1,
    maxConcurrency: 1,
    engineConfig: {
      engine: { capture_stdio: false, max_workers: 1, parallel: false, raise_on_exception: true },
      reflection: { reflection_minibatch_size: 3, skip_perfect_score: false },
    },
  }
}

const omni = (explore: number, continued: number): GepaOptimizationRecipe => ({
  kind: 'omni',
  // One worker keeps the scripted replies in stage order.
  maxWorkers: 1,
  explore: [gepaRun(explore), gepaRun(explore)],
  continueWith: gepaRun(continued),
})

/** Run one tuning job and record what every evaluation measured. */
async function tune(args: {
  recipe: GepaOptimizationRecipe
  selectionCases: number
  score: (candidate: string, scenarioId: string) => Objectives
  /** The reflection model's reply to its nth request. */
  reply?: (call: number) => string
  optimizer?: (model: OpenAICompatibleOptimizerModel) => OpenAICompatibleOptimizerModel
  runnerArgs?: string[]
}) {
  const runDir = await mkdtemp(join(tmpdir(), 'agent-eval-gepa-faults-'))
  const model = await startModelServer(args.reply ?? ((call) => `\`\`\`\nversion ${call}\n\`\`\``))
  const measured: Answer[] = []
  const scenarios = (split: string, count: number): Scenario[] =>
    Array.from({ length: count }, (_, index) => ({ id: `${split}-${index}`, kind: 'qa' }))
  const objectives = Object.keys(args.score('version 0', 'selection-0'))
  const judge: JudgeConfig<Answer, Scenario> = {
    name: 'scripted',
    dimensions: objectives.map((key) => ({ key, description: key })),
    score: ({ artifact }) => {
      const dimensions = args.score(artifact.candidate, artifact.scenarioId)
      return { dimensions, composite: dimensions[objectives[0]!]!, notes: '' }
    },
  }
  const optimizer = localOptimizerModel(model.baseUrl, { maxRequests: 60 })
  try {
    const comparison = await compareOptimizationMethods<Scenario, Answer>({
      methods: [
        gepaOptimizationMethod<Scenario, Answer>({
          objective: 'Raise the scripted score.',
          evaluationId: 'gepa-official-faults',
          recipe: args.recipe,
          optimizer: args.optimizer?.(optimizer) ?? optimizer,
          describeScenario: ({ id }) => ({ id }),
          describeArtifact: ({ candidate }) => ({ candidate }),
          runner: {
            command: officialPython!,
            args: args.runnerArgs ?? ['-m', 'agent_eval_rpc.gepa_bridge'],
          },
        }),
      ],
      baselineSurface: 'version 0',
      trainScenarios: scenarios('train', 12),
      selectionScenarios: scenarios('selection', args.selectionCases),
      testScenarios: scenarios('test', 2),
      dispatchWithSurface: async (surface, scenario) => {
        const answer = { candidate: String(surface), scenarioId: scenario.id }
        measured.push(answer)
        return answer
      },
      judges: [judge],
      runDir,
      costCeiling: 1,
      seed: 7,
      resamples: 40,
      expectUsage: 'off',
      optimizationRunOptions: { expectUsage: 'off' },
    }).then(
      (result) => ({ best: result.best }),
      (error: unknown) => ({ failure: describeError(error) }),
    )
    const provenance = 'best' in comparison ? comparison.best.provenance! : undefined
    const population = provenance?.gepaCandidatePopulation
      ? readGepaCandidatePopulationArtifact({ summary: provenance.gepaCandidatePopulation })
      : undefined
    return { ...comparison, provenance, population, measured, prompts: model.requests }
  } finally {
    await model.close()
    await rm(runDir, { recursive: true, force: true })
  }
}

function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const nested = error instanceof AggregateError ? error.errors : [error.cause]
  return [error.message, ...nested.filter(Boolean).map(describeError)].join('\n')
}

/** Selection evaluations of versions that were never scored on every selection case. */
function discarded(measured: readonly Answer[], selectionCases: number): number {
  const byCandidate = new Map<string, number>()
  for (const { candidate, scenarioId } of measured) {
    if (!scenarioId.startsWith('selection-')) continue
    byCandidate.set(candidate, (byCandidate.get(candidate) ?? 0) + 1)
  }
  return [...byCandidate.values()]
    .filter((count) => count < selectionCases)
    .reduce((total, count) => total + count, 0)
}

const versionOf = (candidate: string): number => Number(/\d+/.exec(candidate)?.[0] ?? 0)

officialIt(
  'spends its evaluations on new results and saves every stage (18 selection cases, limit 190)',
  async () => {
    const run = await tune({
      recipe: omni(61, 68),
      selectionCases: 18,
      score: (candidate) => ({ correctness: 0.5 + versionOf(candidate) * 0.01 }),
    })

    const evaluations = run.provenance?.evaluationCount ?? 0
    const search = run.measured.filter(({ scenarioId }) => !scenarioId.startsWith('test-'))
    const wasted = evaluations - search.length + discarded(search, 18)
    // One line, so the same command on another revision gives its own figure.
    console.log(
      `[replay] evaluations=${evaluations} new=${search.length} discarded=${discarded(search, 18)} wasted=${((100 * wasted) / evaluations).toFixed(1)}% fully-scored=${new Set(search.filter(({ scenarioId }) => scenarioId === 'selection-17').map(({ candidate }) => candidate)).size} saved=${run.population?.candidates.length ?? 0}`,
    )
    expect(evaluations).toBeLessThanOrEqual(190)
    expect(1 - wasted / evaluations).toBeGreaterThanOrEqual(0.9)

    // Both sides count the same evaluations, so there is no gap to explain.
    expect(run.provenance!.upstreamReportedEvaluations).toBe(evaluations)
    expect(run.provenance!.evaluationCountGap).toBeUndefined()

    const scored = new Set(
      search
        .filter(({ scenarioId }) => scenarioId === 'selection-17')
        .map(({ candidate }) => candidate),
    )
    expect(scored.size).toBeGreaterThan(3)
    expect(new Set(run.population!.candidates.map(({ candidate }) => candidate))).toEqual(scored)
  },
  300_000,
)

officialIt(
  'keeps a cheaper version that scores a little lower alive into the continue stage',
  async () => {
    // Version 1 is the cheap one, version 2 the slightly better one; nothing later beats either.
    const quality = [0.5, 0.8826, 0.8863]
    const economy = [0.1, 0.9, 0.2]
    const run = await tune({
      recipe: omni(28, 100),
      selectionCases: 4,
      score: (candidate, scenarioId) => {
        const version = versionOf(candidate)
        const training = scenarioId.startsWith('train-') ? version * 0.0001 : 0
        return {
          correctness: (quality[version] ?? 0.4) + training,
          economy: economy[version] ?? 0,
        }
      },
      reply: (call) => `\`\`\`\nversion ${call}\n\`\`\``,
    })

    expect(run.population!.candidates[run.population!.bestIndex]!.candidate).toBe('version 2')
    expect(run.population!.candidates.map(({ candidate }) => candidate)).toContain('version 1')
    // A stage that inherited only the winner can never revise the cheaper version.
    const continued = run.prompts.slice(-8).map(({ body }) => JSON.stringify(body.messages))
    expect(continued.some((prompt) => prompt.includes('version 1\\n'))).toBe(true)
  },
  300_000,
)

officialIt(
  'says when the winner leads by no more than chance',
  async () => {
    const noise = [0.1, -0.09, 0.1, -0.09, 0.05, -0.055]
    const run = await tune({
      recipe: { kind: 'engine', run: gepaRun(24) },
      selectionCases: noise.length,
      score: (candidate, scenarioId) => {
        const version = versionOf(candidate)
        if (scenarioId.startsWith('train-')) return { correctness: 0.5 + version * 0.01 }
        return { correctness: 0.8 + (version % 2) * noise[Number(scenarioId.split('-')[1]) % 6]! }
      },
    })

    const evidence = run.provenance!.gepaSelectionEvidence!
    expect(evidence.comparisons[0]).toMatchObject({
      against: 'baseline',
      cases: noise.length,
      separated: false,
    })
    expect(evidence.comparisons[0]!.delta).toBeCloseTo(0.0025, 4)
    expect(run.provenance!.warnings).toContainEqual(
      expect.stringMatching(/lead of 0\.0025 over the baseline on 6 selection cases is within noise/),
    )
  },
  300_000,
)

officialIt(
  "stops at the first reply whose adapter omitted 'raw' and names the field",
  async () => {
    const run = await tune({
      recipe: { kind: 'engine', run: gepaRun(60) },
      selectionCases: 4,
      score: (candidate) => ({ correctness: 0.5 + versionOf(candidate) * 0.01 }),
      optimizer: (model) => ({
        ...model,
        call: async (request) => {
          const reply = await model.call(request)
          if (reply.succeeded) delete (reply.response as unknown as Record<string, unknown>).raw
          return reply
        },
      }),
    })

    expect(run.prompts).toHaveLength(1)
    expect('failure' in run && run.failure).toMatch(/first broken reply/)
    expect('failure' in run && run.failure).toMatch(/\braw\b/)
  },
  300_000,
)

officialIt(
  "stops at the first receipt whose 'mixed' model lists no servedModels and names the field",
  async () => {
    const run = await tune({
      recipe: { kind: 'engine', run: gepaRun(60) },
      selectionCases: 4,
      score: (candidate) => ({ correctness: 0.5 + versionOf(candidate) * 0.01 }),
      optimizer: (model) => ({
        ...model,
        call: async (request) => {
          const reply = await model.call(request)
          return { ...reply, receipt: { ...reply.receipt!, model: 'mixed' } } as typeof reply
        },
      }),
    })

    expect(run.prompts).toHaveLength(1)
    expect('failure' in run && run.failure).toMatch(/servedModels/)
  },
  300_000,
)

officialIt(
  'warns when the reflection model answers but no new version is ever scored',
  async () => {
    const run = await tune({
      recipe: { kind: 'engine', run: gepaRun(60) },
      selectionCases: 4,
      score: () => ({ correctness: 0.5 }),
      reply: () => '```\nversion 0\n```',
    })

    expect(run.prompts.length).toBeGreaterThan(0)
    expect(run.provenance!.warnings).toContainEqual(
      expect.stringMatching(/optimizer model call\(s\) succeeded but no new candidate was ever/),
    )
  },
  300_000,
)

officialIt(
  "explains a difference between GEPA's evaluation count and the callback's",
  async () => {
    const run = await tune({
      recipe: { kind: 'engine', run: gepaRun(24) },
      selectionCases: 4,
      score: (candidate) => ({ correctness: 0.5 + versionOf(candidate) * 0.01 }),
      runnerArgs: [
        '-c',
        [
          'import json, runpy, sys',
          'runpy.run_module("agent_eval_rpc.gepa_bridge", run_name="__main__")',
          'path = sys.argv[sys.argv.index("--output") + 1]',
          'value = json.load(open(path))',
          'if "upstreamReportedEvaluations" in value:',
          '    value["upstreamReportedEvaluations"] -= 4',
          '    json.dump(value, open(path, "w"))',
        ].join('\n'),
      ],
    })

    expect(run.provenance!.evaluationCountGap).toEqual({
      evaluations: -4,
      reason: expect.stringMatching(/GEPA did not count 4 charged evaluation/),
    })
  },
  300_000,
)
