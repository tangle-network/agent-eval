import { readFileSync } from 'node:fs'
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
  type OptimizationMethod,
  type OptimizationMethodResult,
  readGepaCandidatePopulationArtifact,
  type Scenario,
  type SearchRunIdentity,
} from '../../src/campaign'
import { localOptimizerModel, startModelServer } from './official-optimizer-test-support'

/**
 * The faults one real 190-evaluation tuning run hit (#1647), each replayed
 * through the public comparison, the real Python bridge and the pinned GEPA
 * source. Only the model's replies and the scores are scripted.
 */

const officialPython = process.env.AGENT_EVAL_TEST_PYTHON?.trim()
const officialIt = officialPython ? it : it.skip

const identity: SearchRunIdentity = {
  agent: { uri: 'fixture:agent', revision: 'a'.repeat(40) },
  proposer: {
    kind: 'deterministic',
    source: { uri: 'fixture:optimizer', revision: 'b'.repeat(40) },
  },
  search: { uri: 'fixture:search', revision: 'c'.repeat(40) },
  model: { provider: 'fixture', alias: 'local-model', unknown: 'the fixture declares an alias' },
}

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
  /** `nth` is the number of the comparison that is running, from 1. */
  optimizer?: (
    model: OpenAICompatibleOptimizerModel,
    nth: () => number,
  ) => OpenAICompatibleOptimizerModel
  runnerArgs?: string[]
  /** True for an evaluation that fails to run instead of returning an answer. */
  fails?: (candidate: string, scenarioId: string) => boolean
  /** True for an evaluation that throws and so ends the whole run. */
  crashes?: (candidate: string, scenarioId: string) => boolean
  /** Make the same call this often, from the second on the saved run. Returns the last result. */
  calls?: number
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
  const ledger = join(runDir, 'search-ledger.jsonl')
  const optimized: OptimizationMethodResult[] = []
  /** Keep what the method returned, also when the comparison then refuses it. */
  const recorded = (
    method: OptimizationMethod<Scenario, Answer>,
  ): OptimizationMethod<Scenario, Answer> => ({
    ...method,
    optimize: async (input) => {
      const result = await method.optimize(input)
      optimized.push(result)
      return result
    },
  })
  let nth = 0
  const compare = () => {
    nth += 1
    return compareOptimizationMethods<Scenario, Answer>({
      methods: [
        gepaOptimizationMethod<Scenario, Answer>({
          objective: 'Raise the scripted score.',
          evaluationId: 'gepa-official-faults',
          recipe: args.recipe,
          optimizer: args.optimizer?.(optimizer, () => nth) ?? optimizer,
          describeScenario: ({ id }) => ({ id }),
          describeArtifact: ({ candidate }) => ({ candidate }),
          runner: {
            command: officialPython!,
            args: args.runnerArgs ?? ['-m', 'agent_eval_rpc.gepa_bridge'],
          },
          ...(args.calls
            ? {
                resume: 'if-compatible' as const,
                trustResumeState: true,
                searchLedger: { identity, path: ledger },
              }
            : {}),
        }),
      ].map(recorded),
      baselineSurface: 'version 0',
      trainScenarios: scenarios('train', 12),
      selectionScenarios: scenarios('selection', args.selectionCases),
      testScenarios: scenarios('test', 2),
      dispatchWithSurface: async (surface, scenario) => {
        const answer = { candidate: String(surface), scenarioId: scenario.id }
        measured.push(answer)
        if (args.crashes?.(answer.candidate, answer.scenarioId)) throw new Error('scripted crash')
        if (args.fails?.(answer.candidate, answer.scenarioId)) throw new Error('scripted failure')
        return answer
      },
      judges: [judge],
      runDir,
      costCeiling: 1,
      seed: 7,
      resamples: 40,
      expectUsage: 'off',
      ...(args.calls ? { dispatchRef: 'test:gepa-official-faults' } : {}),
      optimizationRunOptions: {
        expectUsage: 'off',
        // A throwing evaluation ends the run only when asked to; otherwise it scores zero.
        ...(args.fails || args.crashes ? { abortOnCellError: args.crashes !== undefined } : {}),
      },
    }).then(
      (result) => ({
        best: result.best,
        selectedNodeId: result.searchHistory.producers[0]?.receipt?.summary.selectedNodeId,
      }),
      (error: unknown) => ({ failure: describeError(error) }),
    )
  }
  try {
    const first = await compare()
    let comparison = first
    let searched = 0
    let prompted = 0
    while (nth < (args.calls ?? 1)) {
      searched = searchCases(measured)
      prompted = model.requests.length
      comparison = await compare()
    }
    const provenance = 'best' in comparison ? comparison.best.provenance! : undefined
    const population = provenance?.gepaCandidatePopulation
      ? readGepaCandidatePopulationArtifact({ summary: provenance.gepaCandidatePopulation })
      : undefined
    return {
      ...comparison,
      first,
      /** What the method itself returned, one entry for each call. */
      optimized,
      /** Search evaluations the last call ran again. */
      repeated: searchCases(measured) - searched,
      /** Reflection requests the last call made. */
      promptedAgain: model.requests.length - prompted,
      baselineNodeId: args.calls ? baselineNode(readFileSync(ledger, 'utf8')) : undefined,
      provenance,
      population,
      measured,
      prompts: model.requests,
    }
  } finally {
    await model.close()
    await rm(runDir, { recursive: true, force: true })
  }
}

const searchCases = (measured: readonly Answer[]): number =>
  measured.filter(({ scenarioId }) => !scenarioId.startsWith('test-')).length

function baselineNode(ledger: string): string | undefined {
  const events = ledger
    .trim()
    .split('\n')
    .map((line) => (JSON.parse(line) as { event: Record<string, unknown> }).event)
  return events.find(({ kind, label }) => kind === 'edge-recorded' && label === 'baseline')
    ?.childNodeId as string | undefined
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
    const scored = new Set(
      search
        .filter(({ scenarioId }) => scenarioId === 'selection-17')
        .map(({ candidate }) => candidate),
    )
    const wasted = evaluations - search.length + discarded(search, 18)
    // One line, so the same command on another revision gives its own figures.
    console.log('[replay]', {
      evaluations,
      unspent: 190 - evaluations,
      newResults: search.length,
      discarded: discarded(search, 18),
      wastedShare: wasted / evaluations,
      versionsScored: scored.size,
      versionsSaved: run.population?.candidates.length ?? 0,
    })
    expect(evaluations).toBeLessThanOrEqual(190)
    expect(1 - wasted / evaluations).toBeGreaterThanOrEqual(0.9)
    // A search that merely spends less also has a small wasted share. The original run got 109
    // useful answers out of its 190, so this one has to learn more than that.
    expect(search.length - discarded(search, 18)).toBeGreaterThan(109)

    // No stage may spend another's remainder, so the run says what was left over.
    expect(run.provenance!.warnings).toContainEqual(
      expect.stringMatching(
        new RegExp(`GEPA left ${190 - evaluations} evaluations unspent.*explore-0.*continue`),
      ),
    )

    // Both sides count the same evaluations, so there is no gap to explain.
    expect(run.provenance!.upstreamReportedEvaluations).toBe(evaluations)
    expect(run.provenance!.evaluationCountGap).toBeUndefined()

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
  'returns the best version by real scores when an explore stage could not measure it',
  async () => {
    // The baseline is best, but nothing scores it until the second explore stage starts:
    // its shared first scoring and the first stage's own both fail.
    const attempts = new Map<string, number>()
    const run = await tune({
      recipe: omni(28, 40),
      selectionCases: 4,
      score: (candidate, scenarioId) => {
        const version = versionOf(candidate)
        if (scenarioId.startsWith('train-')) return { correctness: 0.3 + version * 0.01 }
        return { correctness: version === 0 ? 0.9 : 0.6 }
      },
      fails: (candidate, scenarioId) => {
        if (versionOf(candidate) !== 0 || !scenarioId.startsWith('selection-')) return false
        const attempt = (attempts.get(scenarioId) ?? 0) + 1
        attempts.set(scenarioId, attempt)
        return attempt <= 2
      },
    })

    expect(Math.min(...attempts.values())).toBeGreaterThanOrEqual(3)
    const { candidates, bestIndex } = run.population!
    expect(candidates.length).toBeGreaterThan(1)
    expect(candidates[bestIndex]!.candidate).toBe('version 0')
    expect(candidates[bestIndex]!.aggregateScore).toBeCloseTo(0.9)
  },
  300_000,
)

officialIt(
  'returns the baseline when the winner scored lower wherever both ran, and again when resumed',
  async () => {
    const run = await tune({
      calls: 2,
      // The baseline's selection scores and one whole round.
      recipe: { kind: 'engine', run: gepaRun(54) },
      selectionCases: 24,
      score: (candidate, scenarioId) => {
        const [split, index] = scenarioId.split('-')
        const version = versionOf(candidate)
        if (split === 'train') return { correctness: 0.3 + version * 0.01 }
        return { correctness: version > 0 ? 0.8 : 0.9 + (Number(index) % 5) * 0.02 }
      },
      fails: (candidate, scenarioId) =>
        versionOf(candidate) === 0 && /^selection-[0-3]$/.test(scenarioId),
    })

    expect(run.provenance!.gepaSelectionEvidence!.comparisons[0]).toMatchObject({
      against: 'baseline',
      cases: 20,
      verdict: 'behind',
    })
    expect('best' in run.first && run.first.best.winnerSurface).toBe('version 0')
    // The run is finished, so the second call returns its result and measures nothing.
    expect(run.provenance!.resumed).toBe(true)
    expect(run.repeated).toBe(0)
    expect('best' in run && run.best.winnerSurface).toBe('version 0')
    // The search ledger names the version the run returned, not the one GEPA chose.
    expect(run.baselineNodeId).toBeDefined()
    expect('best' in run.first && run.first.selectedNodeId, 'the version the ledger selects').toBe(
      run.baselineNodeId,
    )
    expect('best' in run && run.selectedNodeId).toBe(run.baselineNodeId)
    expect(run.population!.candidates[run.population!.bestIndex]!.candidate).toBe('version 1')
  },
  300_000,
)

officialIt(
  'records the baseline of a crashed run that only its first attempt scored',
  async () => {
    let crashed = false
    const run = await tune({
      calls: 2,
      // The baseline's selection scores and one whole round of 30. The crash in that round leaves
      // 26, so the second attempt starts no round and returns the baseline.
      recipe: { kind: 'engine', run: gepaRun(54) },
      selectionCases: 24,
      score: (candidate) => ({ correctness: 0.5 + versionOf(candidate) * 0.01 }),
      crashes: (candidate) => {
        if (crashed || versionOf(candidate) === 0) return false
        crashed = true
        return true
      },
    })

    expect('failure' in run.first && run.first.failure).toBeTruthy()
    // 24 baseline cases, 3 of its train cases, and the child's first one, which crashed.
    expect(run.provenance!.evaluationCount).toBe(28)
    expect(run.provenance!.resumed).toBe(true)
    expect('best' in run && run.best.winnerSurface).toBe('version 0')
    expect(run.baselineNodeId).toBeDefined()
    expect('best' in run && run.selectedNodeId, 'the version the ledger selects').toBe(
      run.baselineNodeId,
    )
  },
  300_000,
)

/** Mean 0.0025, and positive on half the cases. */
const NOISE = [0.1, -0.09, 0.1, -0.09, 0.05, -0.055]

for (const { lead, cases, failing = 0, verdict, says } of [
  {
    lead: (index: number) => NOISE[index % NOISE.length]!,
    cases: 24,
    verdict: 'within-noise',
    says: /lead of 0\.0025 over the baseline on 24 selection cases is within noise/,
  },
  {
    lead: (index: number) => 0.6 + (index % 5) * 0.02,
    cases: 24,
    verdict: 'separated',
    says: undefined,
  },
  {
    // GEPA scores a failed run zero. Counted, these would look like a lead of the winner.
    lead: (index: number) => 0.6 + (index % 5) * 0.02,
    cases: 24,
    failing: 6,
    verdict: 'too-few-cases',
    says: /over the baseline on 18 selection cases is untested.*needs 20 cases/,
  },
  {
    lead: (index: number) => 0.6 + (index % 5) * 0.02,
    cases: 18,
    verdict: 'too-few-cases',
    says: /lead of 0\.6\d+ over the baseline on 18 selection cases is untested.*needs 20 cases/,
  },
] as const) {
  officialIt(
    `reports a lead as ${verdict} on ${cases} selection cases, ${failing} of them failed`,
    async () => {
      const run = await tune({
        // The baseline's selection scores and one whole round.
        recipe: { kind: 'engine', run: gepaRun(2 * cases + 6) },
        selectionCases: cases,
        score: (candidate, scenarioId) => {
          const [split, index] = scenarioId.split('-')
          const version = versionOf(candidate)
          if (split === 'train') return { correctness: 0.3 + version * 0.01 }
          return { correctness: 0.3 + (version > 0 ? lead(Number(index)) : 0) }
        },
        ...(failing
          ? {
              fails: (candidate: string, scenarioId: string) =>
                versionOf(candidate) === 0 &&
                scenarioId.startsWith('selection-') &&
                Number(scenarioId.split('-')[1]) < failing,
            }
          : {}),
      })

      expect(run.provenance!.gepaSelectionEvidence!.comparisons[0]).toMatchObject({
        against: 'baseline',
        cases: cases - failing,
        minimumCases: 20,
        verdict,
      })
      const leads = (run.provenance!.warnings ?? []).filter((warning) => warning.includes('lead of'))
      expect(leads).toEqual(says ? [expect.stringMatching(says)] : [])
      const leftOut = (run.provenance!.warnings ?? []).filter((warning) =>
        warning.includes('left out of the comparison'),
      )
      expect(leftOut).toEqual(
        failing
          ? [expect.stringContaining(`${failing} of ${cases} selection cases are left out`)]
          : [],
      )
    },
    300_000,
  )
}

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
  'stops at the first reply when it comes from another model',
  async () => {
    const run = await tune({
      recipe: { kind: 'engine', run: gepaRun(60) },
      selectionCases: 4,
      score: (candidate) => ({ correctness: 0.5 + versionOf(candidate) * 0.01 }),
      optimizer: (model) => ({
        ...model,
        call: async (request) => {
          const reply = await model.call(request)
          if (!reply.succeeded) return reply
          return {
            ...reply,
            response: { ...reply.response, model: 'other-model' },
            receipt: { ...reply.receipt, model: 'other-model' },
          }
        },
      }),
    })

    expect(run.prompts).toHaveLength(1)
    expect('failure' in run && run.failure).toMatch(/other-model/)
  },
  300_000,
)

officialIt(
  'says that every reflection call failed, and why',
  async () => {
    const run = await tune({
      recipe: { kind: 'engine', run: gepaRun(60) },
      selectionCases: 4,
      score: (candidate) => ({ correctness: 0.5 + versionOf(candidate) * 0.01 }),
      optimizer: (model) => ({
        ...model,
        call: async (request) => {
          const { receipt, execution } = await model.call(request)
          return { succeeded: false, error: 'provider answered 500', receipt, execution } as const
        },
      }),
    })

    expect(run.provenance!.warnings).toContainEqual(
      expect.stringMatching(
        /(\d+) of \1 optimizer model call\(s\) gave no usable reply; the first: provider answered 500/,
      ),
    )
  },
  300_000,
)

officialIt(
  'says why a search that keeps repeating one version stopped, and does not go on when called again',
  async () => {
    const run = await tune({
      calls: 2,
      recipe: { kind: 'engine', run: gepaRun(190) },
      selectionCases: 4,
      score: (candidate) => ({ correctness: 0.5 + versionOf(candidate) * 0.01 }),
      reply: () => '```\nversion 1\n```',
    })

    // Evaluations are left, but the run is finished: the same call may not spend them.
    expect([run.repeated, run.promptedAgain], 'work of the second call').toEqual([0, 0])
    const evaluations = run.provenance!.evaluationCount
    expect(run.provenance!.warnings).toContainEqual(
      expect.stringMatching(
        new RegExp(
          `GEPA left ${190 - evaluations} evaluations unspent.*rounds in a row measured nothing new`,
        ),
      ),
    )
    expect('best' in run.first && run.first.best.provenance!.evaluationCount).toBe(evaluations)
    expect('best' in run.first && run.first.best.winnerSurface).toBe('version 1')
    expect('best' in run && run.best.winnerSurface).toBe('version 1')
    expect('best' in run && run.selectedNodeId).toBe(
      'best' in run.first && run.first.selectedNodeId,
    )
  },
  300_000,
)

officialIt(
  'goes on when the model answers again, and is finished when its evaluations are spent',
  async () => {
    let requests = 0
    const run = await tune({
      calls: 3,
      recipe: { kind: 'engine', run: gepaRun(60) },
      selectionCases: 4,
      score: (candidate) => ({ correctness: 0.5 + versionOf(candidate) * 0.01 }),
      optimizer: (model, nth) => ({
        ...model,
        call: async (request) => {
          const reply = await model.call(request)
          requests += 1
          // Down for the whole first comparison. After that every other request still fails.
          if (nth() > 1 && requests % 2 === 0) return reply
          const { receipt, execution } = reply
          return { succeeded: false, error: 'provider answered 500', receipt, execution } as const
        },
      }),
    })

    const [outage, back] = run.optimized
    // Three rounds without any answer, before the 60 requests of the model budget are used up.
    expect(outage!.provenance!.unfinished, 'an outage leaves the run open').toEqual({
      failedModelCalls: expect.any(Number),
    })
    expect(outage!.winnerSurface).toBe('version 0')
    expect(outage!.searchHistory).toBeUndefined()
    expect('best' in run.first && run.first.best.provenance!.unfinished).toBeDefined()

    expect(back!.provenance!.unfinished).toBeUndefined()
    expect(back!.winnerSurface).not.toBe('version 0')
    expect(back!.provenance!.evaluationCount).toBeGreaterThan(outage!.provenance!.evaluationCount)
    expect(back!.searchHistory).toBeDefined()
    // Its evaluations ended that one, so calls that failed on the way do not keep it open.
    expect([run.repeated, run.promptedAgain], 'work of the third call').toEqual([0, 0])
    expect('best' in run && run.best.winnerSurface).toBe(back!.winnerSurface)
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
  "reports a difference in GEPA's evaluation count whose cause nothing measured",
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

    const gap = run.provenance!.evaluationCountGap!
    expect(gap).toMatchObject({ evaluations: -4, explained: false })
    expect(run.provenance!.warnings).toContain(gap.reason)
  },
  300_000,
)
