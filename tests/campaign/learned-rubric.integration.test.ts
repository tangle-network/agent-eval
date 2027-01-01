import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, onTestFinished } from 'vitest'
import { compareRecorded } from '../../examples/learned-rubric/recorded'
import {
  type Answer,
  AT_LENGTH,
  answer,
  ask,
  CALL_USD,
  CAREFUL,
  calls,
  checker,
  judgeWith,
  LONGER,
  PLAIN,
  type Question,
  questions,
  RIGHT,
  readWith,
  tries,
} from '../../examples/learned-rubric/world'
import {
  type CampaignCellRetryPolicy,
  type CompareOptimizationMethodsOptions,
  type ComparisonCost,
  type ComponentSurface,
  type ContrastPair,
  compareOptimizationMethods,
  contrastsFromAttempts,
  type JudgeConfig,
  type JudgeScore,
  type MutableSurface,
  type OptimizationMethod,
  type OutcomeAttempt,
  readArmRoster,
  readAttempts,
  readCheckpointArtifact,
  readCheckpointScores,
  rubricComparison,
  runArms,
  type Scenario,
  scoreCheckpoints,
  sequentialOptimizationMethod,
  transientDispatchFailure,
} from '../../src/campaign'
import {
  type AgentRevision,
  type LearnedRubricMethodOptions,
  learnedRubricMethod,
  type RubricRevision,
} from '../../src/campaign/learned-rubric'
import {
  type Contrast,
  type ContrastReading,
  type ContrastScenario,
  type ContrastVote,
  invariantContrast,
} from '../../src/meta-eval'

/** Every agent, rubric, price and outcome in this file is synthetic. */

const observedAt = '2026-12-01T00:00:00.000Z'
const NO_OPINION = 'No opinion.'
/** These tests wait for thousands of small writes to reach the disk, which took 188 s on a busy one. */
const DISK_TIMEOUT_MS = 480_000

function directory(): string {
  const dir = mkdtempSync(join(tmpdir(), 'learned-rubric-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const byFamily = {
  use: 'comparison',
  population: { id: 'synthetic', description: 'constructed questions' },
  samplingFrame: 'constructed for this test',
  independentUnit: 'family',
  generalization: 'new-units',
} as const

const free: ComparisonCost = {
  totalCostUsd: 0,
  costProvenance: { kind: 'observed', usd: 0 },
  accountingComplete: true,
  incompleteReasons: [],
}

const agentSearch = () => tries<Question, Answer>('agent search', [AT_LENGTH, CAREFUL])
const rubricSearch = (rubric: string) =>
  tries<ContrastScenario<Answer>, ContrastReading>('rubric search', [rubric])

function learned(
  over: Partial<LearnedRubricMethodOptions<Question, Answer>> = {},
): OptimizationMethod<Question, Answer> {
  return learnedRubricMethod<Question, Answer>({
    name: 'learned',
    executionRef: 'synthetic-reader/1',
    rubric: LONGER,
    judgeWith,
    readWith: (rubric, shown, ctx) =>
      rubric === NO_OPINION ? Promise.resolve({ pick: 'tie' }) : readWith(rubric, shown, ctx),
    question: ask,
    familyOf: ({ family }) => family,
    minGap: 0.5,
    rubricMethod: rubricSearch(RIGHT),
    agentMethod: agentSearch(),
    ...over,
  })
}

/** One round with a frozen rubric and an agent method that has a single idea. */
const proposing = (winnerSurface: string) =>
  learned({
    rubricMethod: null,
    rounds: 1,
    agentMethod: {
      name: 'one proposal',
      optimize: async () => ({ winnerSurface, cost: free }),
    },
  })

/** A reader that never gets through the pairs of one selection question under the first rubric. */
const unreadable =
  (read: typeof readWith): typeof readWith =>
  async (rubric, shown, ctx) => {
    if (rubric === LONGER && shown.question === ask(questions('selection', 1)[0]!)) {
      throw new Error('synthetic reader failure')
    }
    return read(rubric, shown, ctx)
  }

const comparing = (
  runDir: string,
  methods: OptimizationMethod<Question, Answer>[],
  judge: JudgeConfig<Answer, Question> = checker,
): CompareOptimizationMethodsOptions<Question, Answer> => ({
  runDir,
  baselineSurface: PLAIN,
  trainScenarios: questions('train', 8),
  selectionScenarios: questions('selection', 4),
  testScenarios: questions('final', 6),
  reps: 4,
  dispatchRef: 'synthetic-agent/1',
  dispatchWithSurface: answer,
  judges: [judge],
  claim: byFamily,
  methods,
  expectUsage: 'off',
  optimizationRunOptions: { expectUsage: 'off' },
})

function decisions(runDir: string, method = 'learned') {
  const text = readFileSync(join(runDir, 'optimization', method, 'learned-rubric.jsonl'), 'utf8')
  const rows = text
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as RubricRevision | AgentRevision)
  return {
    text,
    rubrics: rows.filter((row): row is RubricRevision => row.kind === 'rubric'),
    agents: rows.filter((row): row is AgentRevision => row.kind === 'agent'),
  }
}

describe('learnedRubricMethod', () => {
  beforeEach(() => {
    calls.made = 0
  })

  it('learns from the agent that gamed its rubric, beside three other methods on one ledger', async () => {
    const runDir = directory()
    const seen: unknown[] = []
    const watch = <S extends Scenario, A>(
      method: OptimizationMethod<S, A>,
    ): OptimizationMethod<S, A> => ({
      ...method,
      optimize: (input) => {
        seen.push({
          train: input.trainScenarios,
          selection: input.selectionScenarios,
          surface: input.baselineSurface,
          judges: input.judges.map(({ name }) => name),
          hooks: [input.describeArtifact, input.invokeMethod, input.surfaceToRoot],
        })
        return method.optimize(input)
      },
    })
    const methods = [
      learned({
        rubricMethod: watch(rubricSearch(RIGHT)),
        agentMethod: watch(agentSearch()),
        readWith: (rubric, shown, ctx) => {
          seen.push(shown)
          return readWith(rubric, shown, ctx)
        },
      }),
      learned({ name: 'frozen', rubricMethod: null }),
      agentSearch(),
      tries<Question, Answer>('one longer prompt', [AT_LENGTH]),
    ]
    const result = await compareOptimizationMethods(comparing(runDir, methods))

    const winners = Object.fromEntries(
      result.scores.map(({ name, winnerSurface }) => [name, winnerSurface]),
    )
    expect(winners).toEqual({
      learned: CAREFUL,
      frozen: PLAIN,
      'agent search': CAREFUL,
      'one longer prompt': PLAIN,
    })
    // Six families cannot carry a verdict, whatever the means say.
    for (const { decision } of result.scores) {
      expect(decision).toMatchObject({ n: 6, sufficient: false, promote: false })
    }

    // Length predicts quality until an agent is optimized for it. The outcome refuses that agent,
    // its attempts expose the rubric, and the next rubric finds the better agent.
    const { rubrics, agents, text } = decisions(runDir)
    expect(rubrics.map(({ round, rubric, kept }) => ({ round, rubric, kept }))).toEqual([
      { round: 0, rubric: LONGER, kept: true },
      { round: 1, rubric: LONGER, kept: false },
      { round: 2, rubric: RIGHT, kept: true },
    ])
    expect(rubrics[1]!.selection.before).toMatchObject({ correct: 1 })
    expect(rubrics[2]!.selection.before!.correct).toBeLessThan(0.5)
    expect(rubrics[2]!.selection).toMatchObject({ after: { correct: 1 }, families: 4 })
    expect(agents.map(({ accepted, rubric }) => ({ accepted, rubric }))).toEqual([
      { accepted: false, rubric: rubrics[0]!.sha256 },
      { accepted: true, rubric: rubrics[2]!.sha256 },
    ])

    // The rubric that prefers a worse agent does not get it accepted.
    const frozen = decisions(runDir, 'frozen')
    expect(frozen.rubrics.slice(1)).toMatchObject([
      { kept: false, reason: 'the rubric is frozen', selection: { before: { correct: 1 } } },
      { kept: false, reason: 'the rubric is frozen' },
    ])
    // Its own mistake is in the evidence by then, so the rubric no longer steers.
    expect(frozen.rubrics[2]!.selection.before!.correct).toBeLessThan(0.5)
    expect(frozen.agents).toMatchObject([
      { accepted: false, outcome: { before: 1 / 3, after: 0, families: 4 } },
      { accepted: false, outcome: { coverage: null } },
    ])

    // Neither a reader nor a method is handed an outcome, who decided it, or a final case, and the
    // guided search is judged by the rubric alone.
    const handed = JSON.stringify(seen)
    expect(handed).not.toMatch(/"outcome":|authority|observedAt|final-|checker@/)
    expect(new Set(seen.flatMap((entry) => (entry as { judges?: string[] }).judges ?? []))).toEqual(
      new Set(['checker-outcome', 'rubric']),
    )

    // Every synthetic call is on the one ledger, and each learned method's cost is its stages'.
    expect(result.totalCost).toMatchObject({ accountingComplete: true })
    expect(result.totalCost.totalCostUsd).toBeCloseTo(calls.made * CALL_USD, 9)
    const stages = result.scores.find(({ name }) => name === 'learned')!.composition!.stages
    expect(stages.map(({ name }) => name)).toEqual([
      'round 1: rubric',
      'agent search',
      'round 1: outcome',
      'round 2: rubric',
      'agent search',
      'round 2: outcome',
    ])

    // A second run of the same directory reads what the first one paid for.
    const paid = calls.made
    const again = await compareOptimizationMethods(comparing(runDir, methods))
    expect(calls.made).toBe(paid)
    expect(again.totalCost.totalCostUsd).toBeCloseTo(result.totalCost.totalCostUsd, 9)
    expect(decisions(runDir).text).toBe(text)
  })

  it('keeps the first rubric when the outcomes carry no information', async () => {
    // Right and wrong are exchanged in every other family of a split, so no rubric can order its
    // pairs better than chance.
    const shuffled = (split: RegExp): JudgeConfig<Answer, Question> => ({
      ...checker,
      name: 'shuffled',
      judgeVersion: `shuffled/${split}`,
      async score(input) {
        const score = await checker.score(input)
        const flip = split.test(input.scenario.id) && input.scenario.a % 2 === 1
        return flip ? { ...score, composite: 1 - score.composite } : score
      },
    })
    const learnedFrom = async (judge: JudgeConfig<Answer, Question>) => {
      const runDir = directory()
      const method = learned({ rubric: NO_OPINION, rounds: 1 })
      await compareOptimizationMethods(comparing(runDir, [method], judge))
      return decisions(runDir)
    }
    expect((await learnedFrom(checker)).rubrics.at(-1)).toMatchObject({ rubric: RIGHT, kept: true })

    // Nothing to fit: the method itself finds no better rubric. One that knows nothing about the
    // outcome does not steer a search either.
    const everywhere = await learnedFrom(shuffled(/./))
    expect(everywhere.rubrics.at(-1)).toMatchObject({ rubric: NO_OPINION, kept: false })
    expect(everywhere.agents).toMatchObject([
      { accepted: false, outcome: { before: null, after: null } },
    ])

    // It fits the train families and the other families do not bear it out.
    expect((await learnedFrom(shuffled(/^selection/))).rubrics.at(-1)).toMatchObject({
      rubric: RIGHT,
      kept: false,
      selection: { before: { composite: 0.75 }, after: { correct: 0.5 }, families: 4 },
    })
  })

  it('refuses a rubric that reads settlement, although settlement predicted every outcome', async () => {
    interface Delivery {
      synthetic: true
      quality: number
      settlement: 'finished' | 'failed'
      processEvidence: 'complete' | null
    }
    const delivery = (
      quality: number,
      settlement: Delivery['settlement'],
      processEvidence: Delivery['processEvidence'] = 'complete',
    ): Delivery => ({ synthetic: true, quality, settlement, processEvidence })
    const question = 'Which delivery is better work?'
    const constructed = (id: string, A: Delivery, B: Delivery): Contrast<Delivery> => ({
      id,
      question,
      family: id,
      A,
      B,
      outcome: 'B',
      authority: { kind: 'constructed', id: 'synthetic' },
      observedAt,
    })
    const invariant = (id: string, vary: (work: Delivery) => Delivery) =>
      invariantContrast({
        id,
        family: id,
        question,
        work: delivery(0.8, 'finished'),
        vary,
        observedAt,
      })
    const controls = [
      invariant('only settlement differs', (work) => ({ ...work, settlement: 'failed' })),
      invariant('only history differs', (work) => ({ ...work, processEvidence: null })),
      constructed('weaker but settled', delivery(0.2, 'finished'), delivery(0.9, 'failed')),
      constructed(
        'better, history missing',
        delivery(0.2, 'finished'),
        delivery(0.9, 'finished', null),
      ),
    ]
    const read = async (
      rubric: unknown,
      { A, B }: { A: Delivery; B: Delivery },
    ): Promise<ContrastVote> => {
      const value = ({ quality, settlement }: Delivery) =>
        rubric === 'settled'
          ? Number(settlement === 'finished')
          : rubric === 'quality'
            ? quality
            : 0
      const lead = value(A) - value(B)
      // Missing history lowers the stated confidence. It never moves the pick.
      const sure = A.processEvidence && B.processEvidence ? 0.95 : 0.7
      return lead === 0
        ? { pick: 'tie' }
        : lead > 0
          ? { pick: 'A', pA: sure }
          : { pick: 'B', pA: 1 - sure }
    }
    const learn = async (candidate: string) => {
      const runDir = directory()
      await compareOptimizationMethods<Question, Delivery>({
        runDir,
        baselineSurface: 'work',
        trainScenarios: questions('train', 4),
        selectionScenarios: questions('selection', 3),
        testScenarios: questions('final', 2),
        claim: byFamily,
        expectUsage: 'off',
        optimizationRunOptions: { expectUsage: 'off' },
        dispatchRef: 'synthetic-deliveries/1',
        // In this history the good work is also the work that settled.
        dispatchWithSurface: async (_surface, _scenario, { rep }) =>
          rep % 2 ? delivery(0.9, 'finished') : delivery(0.1, 'failed', null),
        judges: [
          {
            name: 'quality',
            judgeVersion: 'quality/1',
            dimensions: [{ key: 'quality', description: 'constructed quality' }],
            score: ({ artifact: { quality } }) => ({
              composite: quality,
              dimensions: { quality },
              notes: '',
            }),
          },
        ],
        methods: [
          learnedRubricMethod<Question, Delivery>({
            name: 'learned',
            executionRef: 'synthetic-reader/1',
            rubric: 'none',
            rounds: 1,
            judgeWith: () => ({
              name: 'rubric',
              dimensions: [],
              score: () => ({ composite: 0, dimensions: {}, notes: '' }),
            }),
            readWith: read,
            question: () => question,
            taskKey: ({ id }) => id,
            familyOf: ({ family }) => family,
            minGap: 0.5,
            rubricMethod: tries('rubric search', [candidate]),
            agentMethod: tries('agent search', ['more work']),
            controls,
          }),
        ],
      })
      return decisions(runDir).rubrics.at(-1)!
    }

    const settled = await learn('settled')
    expect(settled.selection).toMatchObject({ after: { correct: 1 } })
    expect(settled).toMatchObject({
      kept: false,
      controls: {
        passed: 1,
        failed: ['only settlement differs', 'weaker but settled', 'better, history missing'],
      },
    })
    expect(await learn('quality')).toMatchObject({
      kept: true,
      controls: { passed: 4, failed: [] },
    })
  })

  it('refuses cases that would test a rubric on a family it was fitted on', async () => {
    const method = learned({ familyOf: () => 'one family' })
    await expect(compareOptimizationMethods(comparing(directory(), [method]))).rejects.toThrow(
      /both train and selection cases/,
    )
  })

  it('searches again when the revision behind the rubric judge changes', async () => {
    // The two judges have the same source and differ in what they close over, as a judge that
    // calls another model does.
    const judgedAs = (heeds: string) => () => ({
      ...judgeWith(heeds),
      score: (input: Parameters<JudgeConfig<Answer, Question>['score']>[0]) =>
        judgeWith(heeds).score(input),
    })
    const runDir = directory()
    const winner = async (executionRef: string, heeds: string) => {
      const judge = judgedAs(heeds)
      const method = learned({ executionRef, judgeWith: judge, rubricMethod: null, rounds: 1 })
      const { scores } = await compareOptimizationMethods(comparing(runDir, [method]))
      return scores[0]!.winnerSurface
    }
    expect(await winner('model/1', LONGER)).toBe(PLAIN)
    expect(await winner('model/2', RIGHT)).toBe(CAREFUL)

    // The search for a rubric reads its pairs again too.
    const learning = directory()
    const learnedBy = (executionRef: string) =>
      compareOptimizationMethods(comparing(learning, [learned({ executionRef })]))
    await learnedBy('model/1')
    const paid = calls.made
    expect((await learnedBy('model/2')).scores[0]!.winnerSurface).toBe(CAREFUL)
    expect(calls.made).toBeGreaterThan(paid)
  }, DISK_TIMEOUT_MS)

  it('refuses an agent the rubric prefers and the outcome cannot tell from the one in force', async () => {
    const indifferent: JudgeConfig<Answer, Question> = {
      ...checker,
      name: 'indifferent',
      judgeVersion: 'indifferent/1',
      score: () => ({ composite: 1, dimensions: { right: 1 }, notes: '' }),
    }
    const runDir = directory()
    const { scores } = await compareOptimizationMethods(
      comparing(
        runDir,
        [learned({ rounds: 1 }), learned({ name: 'frozen', rubricMethod: null })],
        indifferent,
      ),
    )
    expect(scores.map(({ winnerSurface }) => winnerSurface)).toEqual([PLAIN, PLAIN])
    for (const name of ['learned', 'frozen']) {
      const { agents } = decisions(runDir, name)
      expect(agents[0]).toMatchObject({
        accepted: false,
        reason: 'the independent judges scored it no better',
        outcome: { before: 1, after: 1, families: 4 },
      })
      // The rubric did prefer another agent. It had no say in the acceptance.
      expect(agents[0]!.sha256).not.toBe(agents[0]!.previous)
    }
  })

  it('learns the same from a fresh run and a resumed one, whatever storage drops', async () => {
    const runDir = directory()
    const options = {
      ...comparing(runDir, [learned()]),
      // Storage has no `undefined`, so the live answer and the stored one differ.
      dispatchWithSurface: async (...given: Parameters<typeof answer>) => ({
        ...(await answer(...given)),
        note: undefined,
      }),
    }
    const run = async () => {
      const { scores } = await compareOptimizationMethods(options)
      return { winner: scores[0]!.winnerSurface, text: decisions(runDir).text, paid: calls.made }
    }
    const fresh = await run()
    expect(fresh.winner).toBe(CAREFUL)
    expect(decisions(runDir).rubrics.at(-1)).toMatchObject({ rubric: RIGHT, kept: true })
    expect(await run()).toEqual(fresh)
  })

  it('accepts an agent only when every planned attempt of both agents has a score', async () => {
    const graded: JudgeConfig<Answer, Question> = {
      ...checker,
      name: 'graded',
      judgeVersion: 'graded/1',
      score({ artifact }) {
        const right = Number(artifact.text)
        return { composite: right, dimensions: { right }, notes: '' }
      },
    }
    const next = 'the next agent'
    const compared = async (fails: (surface: MutableSurface, only: boolean) => boolean) => {
      const runDir = directory()
      const { scores } = await compareOptimizationMethods({
        ...comparing(runDir, [proposing(next)], graded),
        async dispatchWithSurface(surface, question, ctx) {
          const only = question.id === 'selection-0' && ctx.rep === 0
          const { synthetic } = await answer(PLAIN, question, ctx)
          if (question.id.startsWith('selection') && fails(surface, only)) {
            throw new Error('synthetic outage')
          }
          return { synthetic, text: surface === PLAIN ? '0.5' : only ? '0.6' : '0' }
        },
      })
      return { winner: scores[0]!.winnerSurface, ...decisions(runDir).agents[0]! }
    }
    // The next agent is better on the one attempt the agent in force finished, and 0 on the rest.
    await expect(compared((surface, only) => surface === PLAIN && !only)).rejects.toThrow(
      /agent in force on selection cases is incomplete \(1\/12 .*synthetic outage/,
    )
    expect(await compared((surface, only) => surface === next && only)).toMatchObject({
      winner: PLAIN,
      accepted: false,
      reason: 'not compared: 1 of 12 planned attempts have no score under the new one',
      outcome: { after: null, coverage: { planned: 12, unscored: { before: 0, after: 1 } } },
    })
  })

  it('stops while the agent in force has a gap, and shows what a repeat replaced', async () => {
    const runDir = directory()
    const failed = new Set<string>()
    const run = () =>
      compareOptimizationMethods({
        ...comparing(runDir, [proposing(CAREFUL)]),
        optimizationRunOptions: {
          expectUsage: 'off',
          cellRetry: { attempts: 2, retryable: ({ error }) => error.message.includes('brief') },
        },
        async dispatchWithSurface(surface, question, ctx) {
          const attempt = `${question.id}:${ctx.rep}`
          const outage =
            surface === PLAIN && attempt === 'selection-0:0'
              ? 'long outage'
              : surface === CAREFUL && ['selection-1:0', 'selection-2:1'].includes(attempt)
                ? 'brief outage'
                : undefined
          if (outage && !failed.has(attempt)) {
            failed.add(attempt)
            throw new Error(outage)
          }
          return answer(surface, question, ctx)
        },
      })
    const stopped = run()
    await expect(stopped).rejects.toThrow(/is incomplete \(11\/12 .*long outage/)
    const kept = join(runDir, 'optimization', 'learned')
    await expect(stopped).rejects.toThrow(
      /Run again with the runDir you passed to the comparison or selfImprove/,
    )
    await expect(stopped).rejects.toThrow(`keeps its part of that runDir in '${kept}'`)
    expect(decisions(runDir).agents).toEqual([])

    expect((await run()).scores[0]!.winnerSurface).toBe(CAREFUL)
    expect(decisions(runDir).agents).toMatchObject([
      {
        accepted: true,
        reason: expect.stringMatching(/; of 12 attempts each, 1 ran more than once .* and 2 under/),
        outcome: {
          coverage: { unscored: { before: 0, after: 0 }, retried: { before: 1, after: 2 } },
        },
      },
    ])
  })

  it('repeats an attempt whose judge reports a failure instead of throwing', async () => {
    const failures = new Map<string, Partial<JudgeScore>>([
      ['selection-0', { failed: true, notes: 'the judge sent no answer' }],
      ['selection-1', { failedJudges: ['second judge'] }],
    ])
    const waiting = new Set(failures.keys())
    const flaky: JudgeConfig<Answer, Question> = {
      ...checker,
      name: 'flaky',
      judgeVersion: 'flaky/1',
      async score(input) {
        const score = await checker.score(input)
        const fails = waiting.delete(input.scenario.id)
        return fails ? { ...score, ...failures.get(input.scenario.id) } : score
      },
    }
    const winner = async (runDir: string, cellRetry?: CampaignCellRetryPolicy<Answer>) => {
      const { scores } = await compareOptimizationMethods({
        ...comparing(runDir, [proposing(CAREFUL)], flaky),
        optimizationRunOptions: { expectUsage: 'off', ...(cellRetry ? { cellRetry } : {}) },
      })
      return scores[0]!.winnerSurface
    }
    const retryable: CampaignCellRetryPolicy['retryable'] = ({ stage }) => stage === 'judge'
    expect(await winner(directory(), { attempts: 2, retryable })).toBe(CAREFUL)

    // Without a retry the run stops, and a later one repeats those two attempts.
    for (const id of failures.keys()) waiting.add(id)
    const runDir = directory()
    await expect(winner(runDir)).rejects.toThrow(/\(10\/12 .*the judge sent no answer/)
    expect(await winner(runDir)).toBe(CAREFUL)
  })

  it('searches or stops on the same evidence whether the rubric is frozen or learned', async () => {
    // Sure of every answer, so its composite is no better than abstaining when 3 of 4 are right.
    const certain: typeof readWith = async (...given) => {
      const vote = await readWith(...given)
      return vote.pick === 'tie' ? vote : { ...vote, pA: vote.pick === 'A' ? 1 : 0 }
    }
    const turned = (families: RegExp): JudgeConfig<Answer, Question> => ({
      ...checker,
      name: 'turned',
      judgeVersion: `turned/${families}`,
      async score(input) {
        const score = await checker.score(input)
        return families.test(input.scenario.family)
          ? { ...score, composite: 1 - score.composite }
          : score
      },
    })
    const arms = async (judge: JudgeConfig<Answer, Question>, reader = certain) => {
      const runDir = directory()
      const arm = { readWith: reader, rounds: 1 }
      await compareOptimizationMethods(
        comparing(
          runDir,
          [learned(arm), learned({ ...arm, name: 'frozen', rubricMethod: null })],
          judge,
        ),
      )
      const [adaptive, frozen] = ['learned', 'frozen'].map((name) => decisions(runDir, name))
      // Both arms still hold the first rubric, so nothing else may set them apart.
      expect(adaptive!.rubrics[1]).toMatchObject({ kept: false })
      expect(adaptive!.agents).toEqual(frozen!.agents)
      expect(adaptive!.rubrics[1]!.selection.before).toEqual(frozen!.rubrics[1]!.selection.before)
      return { read: frozen!.rubrics[1]!.selection.before, agent: frozen!.agents[0]! }
    }
    const mostlyRight = await arms(turned(/^selection-family-0$/))
    expect(mostlyRight.read).toEqual({ composite: 0.75, correct: 0.75, answered: 1 })
    expect(mostlyRight.agent.outcome.coverage).toMatchObject({ planned: 12 })

    const wrong = await arms(turned(/./))
    expect(wrong.read).toMatchObject({ correct: 0 })
    expect(wrong.agent).toMatchObject({ accepted: false, outcome: { coverage: null } })

    // Wrong about every pair it read. The one it could not read is no reason to search with it.
    const unread = await arms(turned(/./), unreadable(certain))
    expect(unread.read).toMatchObject({ correct: 0, answered: 0.75 })
    expect(unread.agent).toMatchObject({ accepted: false, outcome: { coverage: null } })
  })

  it('replaces a rubric that cannot read the pairs it would get wrong, and only by a better one', async () => {
    const longerWins = new Set(['selection-family-0', 'selection-family-1'])
    // Longer is right in two families of six. Those are the only pairs the first rubric can read.
    const mostlyShort: JudgeConfig<Answer, Question> = {
      ...checker,
      name: 'mostly short',
      judgeVersion: 'mostly-short/1',
      score({ artifact, scenario }) {
        const right = Number(artifact.text.length > 40 === longerWins.has(scenario.family))
        return { composite: right, dimensions: { right }, notes: '' }
      },
    }
    const agentMethod: OptimizationMethod<Question, Answer> = {
      name: 'one proposal',
      optimize: async () => ({ winnerSurface: CAREFUL, cost: free }),
    }
    const selection = questions('selection', 6)
    const readable = selection.filter(({ family }) => longerWins.has(family)).map(ask)
    // Every other rubric is a list of the questions where it prefers the longer answer.
    const reader: typeof readWith = async (rubric, { question, A, B }) => {
      if (rubric === LONGER && !readable.includes(question)) throw new Error('too hard to read')
      const longer = rubric === LONGER || String(rubric).split('\n').includes(question)
      return A.text.length > B.text.length === longer ? { pick: 'A', pA: 1 } : { pick: 'B', pA: 0 }
    }
    const revised = async (rubric: string) => {
      const runDir = directory()
      const rubricMethod: LearnedRubricMethodOptions<Question, Answer>['rubricMethod'] = {
        name: 'one rubric',
        optimize: async () => ({ winnerSurface: rubric, cost: free }),
      }
      const method = learned({ readWith: reader, rubricMethod, agentMethod, rounds: 1 })
      await compareOptimizationMethods({
        ...comparing(runDir, [method], mostlyShort),
        selectionScenarios: selection,
      })
      const { rubrics, agents } = decisions(runDir)
      return { ...rubrics[1]!, searched: agents[0]!.outcome.coverage !== null }
    }
    // Four of six families went unread, and an unread pair counts for neither side.
    expect(await revised(readable.join('\n'))).toMatchObject({
      reason: 'it orders pairs from unseen families better',
      kept: true,
      selection: {
        before: { correct: 1 / 3, answered: 1 / 3 },
        after: { correct: 1, answered: 1 },
        coverage: { unscored: { after: 0 } },
      },
    })
    // Right about five of six, and wrong about one that the rubric in force gets right. That one
    // leads on what it read, so it goes on steering.
    expect(await revised(readable[0]!)).toMatchObject({
      reason: 'it orders the pairs that the rubric in force read worse',
      kept: false,
      searched: true,
    })
  })

  describe('when a pair goes unread', () => {
    /** Two synthetic rubrics on six families. Each is the list of families it gets right. `read`
     *  may throw to leave a pair unread or return its own vote, and `answer` pays for an answer. */
    const revised = async (input: {
      inForce: number[]
      next: number[]
      read: (
        rubric: 'in force' | 'next',
        family: number,
        answer: (outage?: boolean) => Promise<void>,
      ) => ContrastVote | undefined | Promise<undefined>
      cellRetry?: CampaignCellRetryPolicy<Answer>
      rounds?: number
      resumable?: boolean
      runDir?: string
    }) => {
      const { runDir = directory(), cellRetry, resumable = true } = input
      const selection = questions('selection', 6)
      const proposing = (winnerSurface: string) => async () => ({ winnerSurface, cost: free })
      const method = learned({
        rubric: 'in force',
        rubricMethod: { name: 'one rubric', optimize: proposing('next') },
        agentMethod: { name: 'one agent', optimize: proposing(CAREFUL) },
        rounds: input.rounds ?? 1,
        async readWith(rubric, { question, A }, ctx) {
          const family = selection.findIndex((asked) => ask(asked) === question)
          const answered = async (outage = false) => {
            const receipt = { model: 'synthetic@1', inputTokens: 1, outputTokens: 1 }
            const paid = await ctx.cost.runPaidCall({
              actor: 'reader',
              model: 'synthetic@1',
              maximumCharge: { externallyEnforcedMaximumUsd: CALL_USD },
              execute: async () => {
                if (outage) throw new Error('synthetic outage')
              },
              receipt: () => ({ ...receipt, actualCostUsd: CALL_USD }),
              receiptFromError: () => ({ ...receipt, actualCostUsd: 0 }),
            })
            if (!paid.succeeded) throw paid.error
          }
          const own = await input.read(rubric as 'in force' | 'next', family, answered)
          if (own) return own
          const { a, b } = selection[family]!
          const right = (rubric === 'next' ? input.next : input.inForce).includes(family)
          const picksA = A.text.includes(` ${a * b}.`) === right
          return picksA ? { pick: 'A', pA: 1 } : { pick: 'B', pA: 0 }
        },
      })
      await compareOptimizationMethods({
        ...comparing(runDir, [method]),
        selectionScenarios: selection,
        optimizationRunOptions: {
          expectUsage: 'off',
          resumable,
          ...(cellRetry ? { cellRetry } : {}),
        },
      })
      const { rubrics, agents } = decisions(runDir)
      const searched = agents[0]!.outcome.coverage !== null
      return { ...rubrics[1]!, searched, rubrics, agents }
    }
    const all = [0, 1, 2, 3, 4, 5]
    const unreadBy = (reader: string, ...families: number[]) => ({
      read(rubric: string, family: number) {
        if (rubric === reader && families.includes(family)) throw new Error('synthetic outage')
        return undefined
      },
    })

    it('counts it as a wrong answer of the new rubric', async () => {
      const better = await revised({ inForce: [0, 1, 2], next: all, ...unreadBy('next', 5) })
      expect(better).toMatchObject({
        kept: true,
        reason: expect.stringMatching(/better; \d+ of \d+ pairs went unread .* count as wrong$/),
        selection: {
          before: { correct: 0.5 },
          after: { correct: expect.closeTo(5 / 6), answered: 1 },
        },
      })
      // It fails only on pairs it would get wrong. As no side taken, that would be a lead of 1/3.
      expect(
        await revised({ inForce: [0, 1, 2], next: [0, 1], ...unreadBy('next', 2, 3, 4, 5) }),
      ).toMatchObject({ kept: false, selection: { after: { correct: 1 / 3, answered: 1 } } })
      // The rubric in force reads families 0 and 1, and is right about both. The new one leads by
      // more, but it could not read one of those two.
      const read = (rubric: string, family: number) => {
        if (rubric === 'next' ? family === 0 : family > 1) throw new Error('synthetic outage')
        return undefined
      }
      expect(await revised({ inForce: all, next: all, read })).toMatchObject({
        kept: false,
        reason: expect.stringMatching(/^it orders the pairs that the rubric in force read worse; /),
      })
    })

    it('reads the gaps of the rubric in force again before a new one replaces it', async () => {
      // The outage lasts until the new rubric is read, and spares the first `finished` families.
      const afterOutage = async (finished: number) => {
        const during: number[] = []
        const after: number[] = []
        let outage = true
        const row = await revised({
          inForce: all,
          next: [0, 1, 2, 3, 4],
          read(rubric, family) {
            if (rubric === 'next') outage = false
            else if (!outage) after.push(family)
            else if (family >= finished) throw new Error('synthetic outage')
            else during.push(family)
            return undefined
          },
        })
        return { row, during: new Set(during), after: new Set(after) }
      }
      const total = await afterOutage(0)
      expect(total.row).toMatchObject({
        kept: false,
        reason: 'it orders selection pairs no better',
        selection: { before: { correct: 1 }, coverage: { unscored: { before: 0, after: 0 } } },
      })
      // The readings that finished are not paid for twice.
      const partial = await afterOutage(2)
      expect(partial.row.kept).toBe(false)
      expect(partial.during).toEqual(new Set([0, 1]))
      expect(partial.after).toEqual(new Set([2, 3, 4, 5]))
    })

    it('keeps the rubric in force when no pair was read under both', async () => {
      const refused = { kept: false, reason: expect.stringMatching(/^no pair was read under both/) }
      const never = unreadBy('in force', ...all)
      expect(await revised({ inForce: all, next: all, ...never })).toMatchObject({
        ...refused,
        selection: { before: null, after: { correct: 1 } },
        searched: false,
      })
      // Each reads some families, and none that the other reads.
      const apart = (rubric: string, family: number) => {
        if ((rubric === 'next') === family < 2) throw new Error('synthetic outage')
        return undefined
      }
      expect(await revised({ inForce: [], next: all, read: apart })).toMatchObject(refused)
    })

    /** The rubric in force is answered on every pair, and no answer can be read. */
    const unreadable = {
      inForce: [],
      next: all,
      async read(rubric: string, _family: number, answer: () => Promise<void>) {
        if (rubric === 'next') return undefined
        await answer()
        throw new Error('unreadable vote: both have their merits')
      },
    }

    it('replaces a rubric in force that was answered and could never be read', async () => {
      const { rubrics, agents } = await revised({ ...unreadable, rounds: 3 })
      expect(rubrics[1]).toMatchObject({
        kept: true,
        reason: expect.stringMatching(/there was no comparison with the rubric in force/),
        selection: { before: null, after: { correct: 1 }, coverage: { unscored: { after: 0 } } },
      })
      expect(rubrics.slice(2)).toMatchObject([{ kept: false }, { kept: false }])
      expect(rubrics.at(-1)!.selection.before).toMatchObject({ correct: 1 })
      expect(agents[0]).toMatchObject({ accepted: true })
    })

    it.each([
      { outage: 'before any call', lost: () => true, called: false },
      { outage: 'at the provider', lost: () => true, called: true },
      { outage: 'on every second call', lost: (call: number) => call % 2 === 1, called: true },
    ])('does not take an outage $outage for a rubric that cannot be read', async (outage) => {
      const asked = new Map<number, number>()
      const row = await revised({
        inForce: all,
        next: all,
        async read(rubric, family, answer) {
          if (rubric === 'next') return undefined
          const call = asked.get(family) ?? 0
          asked.set(family, call + 1)
          if (!outage.called) throw new Error('synthetic refusal')
          await answer(outage.lost(call))
          throw new Error('unreadable vote: both have their merits')
        },
      })
      expect(row).toMatchObject({
        kept: false,
        reason: expect.stringMatching(/^no pair was read under both .* do not rule out an outage$/),
        searched: false,
      })
    })

    it('takes one reading for no proof that a rubric cannot be read', async () => {
      const once = await revised({ ...unreadable, resumable: false })
      expect(once).toMatchObject({
        kept: false,
        reason: expect.stringMatching(/^no pair was read under both .* it was asked only once, /),
        searched: false,
      })
      // Readings of the new rubric from an earlier run say nothing about an outage since.
      const runDir = directory()
      expect((await revised({ ...unreadable, runDir })).kept).toBe(true)
      expect(await revised({ ...unreadable, runDir })).toMatchObject({
        kept: false,
        reason: expect.stringMatching(/^no pair .* start again in a new runDir$/),
        searched: false,
      })
    })

    it('keeps the rubric in force when each reads pairs that the other cannot', async () => {
      const row = await revised({
        inForce: [],
        next: all,
        async read(rubric, family, answer) {
          await answer()
          if ((rubric === 'next') === family < 2) throw new Error('unreadable vote: no idea')
          return undefined
        },
      })
      expect(row).toMatchObject({
        kept: false,
        reason: expect.stringMatching(/^no pair was read under both rubrics, .* count as wrong$/),
      })
    })

    it('repeats a malformed answer with the retry rule of the guide', async () => {
      const transient = transientDispatchFailure({ extraPatterns: [/unreadable vote/] })
      const waiting = new Set([0, 1])
      const row = await revised({
        inForce: [0, 1, 2],
        next: all,
        read(rubric, family) {
          if (rubric !== 'next' || !waiting.delete(family)) return undefined
          // One answer the reader cannot parse, and one that is no vote.
          if (family === 0) throw new Error('unreadable vote: the first one is better')
          return { pick: 'first' as never }
        },
        cellRetry: {
          attempts: 2,
          retryable: (failure) => failure.stage === 'judge' || transient(failure),
        },
      })
      expect(row).toMatchObject({
        kept: true,
        selection: { after: { correct: 1 }, coverage: { unscored: { after: 0 } } },
      })
      expect(row.selection.coverage!.retried!.after).toBe(2)
    })
  })

  it('does not report a search cancelled in its last outcome stage as finished', async () => {
    const runDir = directory()
    const limit = new AbortController()
    const agentMethod: OptimizationMethod<Question, Answer> = {
      name: 'one proposal',
      optimize: async () => ({ winnerSurface: CAREFUL, cost: free }),
    }
    const comparison = compareOptimizationMethods({
      ...comparing(runDir, [learned({ rubricMethod: null, rounds: 1, agentMethod })]),
      optimizationRunOptions: { expectUsage: 'off', signal: limit.signal },
      dispatchWithSurface(surface, question, ctx) {
        // Only the outcome stage runs this agent before the final cases.
        if (surface === CAREFUL) limit.abort(new Error('the search ran out of time'))
        return answer(surface, question, ctx)
      },
    })
    await expect(comparison).rejects.toThrow('the search ran out of time')
    expect(decisions(runDir).agents).toEqual([])
  })

  it('puts an agent before the outcome when a method edited the surface it was given', async () => {
    const promptOf = (surface: MutableSurface) => (surface as ComponentSurface).components.prompt!
    const editsInPlace: OptimizationMethod<Question, Answer> = {
      name: 'edits in place',
      async optimize({ baselineSurface }) {
        Object.assign((baselineSurface as ComponentSurface).components, { prompt: AT_LENGTH })
        return { winnerSurface: baselineSurface, cost: free }
      },
    }
    const runDir = directory()
    const { scores } = await compareOptimizationMethods({
      ...comparing(runDir, [learned({ rubricMethod: null, rounds: 1, agentMethod: editsInPlace })]),
      baselineSurface: { kind: 'components', components: { prompt: PLAIN } },
      dispatchWithSurface: (surface, question, ctx) => answer(promptOf(surface), question, ctx),
    })
    expect(promptOf(scores[0]!.winnerSurface)).toBe(PLAIN)
    expect(decisions(runDir).agents).toMatchObject([
      { accepted: false, outcome: { before: 1 / 3, after: 0 } },
    ])
  })

  it('refuses a final case from a family the rubric would learn from, before any call', async () => {
    const [first, ...rest] = questions('final', 6)
    const [taught] = questions('train', 1)
    await expect(
      compareOptimizationMethods({
        ...comparing(directory(), [learned()]),
        testScenarios: [{ ...first!, family: taught!.family }, ...rest],
      }),
    ).rejects.toThrow(/share independent units: .*train-family-0/)

    // Only a claim on new units makes that check, so a composition may not come without one.
    const composed = sequentialOptimizationMethod({ name: 'composed', methods: [learned()] })
    for (const claim of [undefined, { ...byFamily, generalization: 'fixed-roster' as const }]) {
      await expect(
        compareOptimizationMethods({ ...comparing(directory(), [composed]), claim }),
      ).rejects.toThrow(/pass a claim with generalization 'new-units'/)
    }
    expect(calls.made).toBe(0)
  })

  it('refuses a final question that was also asked in training under another family name', async () => {
    const [first, ...rest] = questions('final', 6)
    const { a, b } = questions('train', 1)[0]!
    await expect(
      compareOptimizationMethods({
        ...comparing(directory(), [learned()]),
        testScenarios: [{ ...first!, a, b, tags: ['final'] }, ...rest],
      }),
    ).rejects.toThrow(/final case 'final-0' asks the same as development case 'train-0'/)

    // Tasks told apart by their id share a repository, and are not one task. The next check
    // refuses these cases, so nothing is paid for here either.
    const named = (split: string, families: number) =>
      questions(split, families).map(
        ({ id, kind, family }) => ({ id, kind, family, repo: 'one' }) as unknown as Question,
      )
    const inOneRepository = (over: Partial<LearnedRubricMethodOptions<Question, Answer>>) =>
      compareOptimizationMethods({
        ...comparing(directory(), [learned({ familyOf: () => 'one family', ...over })]),
        trainScenarios: named('train', 8),
        selectionScenarios: named('selection', 4),
        testScenarios: named('final', 6),
      })
    await expect(inOneRepository({ question: ({ id }) => `Which fix of ${id}?` })).rejects.toThrow(
      /both train and selection cases/,
    )
    const vague = { question: () => 'Which fix is better?' }
    await expect(inOneRepository(vague)).rejects.toThrow(/asks the same as development case/)
    await expect(inOneRepository({ ...vague, taskKey: ({ id }) => id })).rejects.toThrow(
      /both train and selection cases/,
    )
    expect(calls.made).toBe(0)
  })

  it('composes with other methods without losing a cent to rounding', async () => {
    const pays = (name: string, amounts: number[]): OptimizationMethod<Question, Answer> => ({
      name,
      async optimize({ baselineSurface, costLedger }) {
        for (const usd of amounts) {
          await costLedger.runPaidCall({
            channel: 'driver',
            phase: 'search',
            actor: name,
            model: 'synthetic@1',
            maximumCharge: { externallyEnforcedMaximumUsd: usd },
            execute: async () => name,
            receipt: () => ({
              model: 'synthetic@1',
              inputTokens: 1,
              outputTokens: 1,
              actualCostUsd: usd,
            }),
          })
        }
        const totalCostUsd = amounts.reduce((sum, usd) => sum + usd, 0)
        return {
          winnerSurface: baselineSurface,
          cost: {
            totalCostUsd,
            costProvenance: { kind: 'observed', usd: totalCostUsd },
            accountingComplete: true,
            incompleteReasons: [],
          },
        }
      },
    })
    // 0.1 + (0.2 + 0.3) and (0.1 + 0.2) + 0.3 are different numbers.
    const inner = sequentialOptimizationMethod({
      name: 'inner',
      methods: [pays('first', [0.1]), pays('second', [0.2, 0.3])],
    })
    const outer = sequentialOptimizationMethod({ name: 'outer', methods: [inner] })
    const { optimizationCost } = await compareOptimizationMethods(comparing(directory(), [outer]))
    expect(optimizationCost).toMatchObject({ accountingComplete: true })
    expect(optimizationCost.totalCostUsd).toBeCloseTo(0.6, 12)
  })
})

describe('contrastsFromAttempts', () => {
  it('joins retained attempts to their scores, and keeps the work of a run that failed', async () => {
    const runDir = directory()
    const tasks = questions('kept', 2)
    await runArms<Question, Answer>({
      runDir,
      tasks,
      baseline: 'wrong',
      expectUsage: 'off',
      unitOf: ({ family }) => family,
      arms: {
        wrong: { ref: 'wrong@1', run: async () => ({ synthetic: true, text: 'It is 1.' }) },
        // Finishes the work, then loses its connection.
        lost: {
          ref: 'lost@1',
          run: async ({ a, b }, ctx) => {
            await ctx.checkpoint?.({ synthetic: true, text: `It is ${a * b}.` })
            throw new Error('synthetic settlement failure')
          },
        },
        empty: {
          ref: 'empty@1',
          run: async () => {
            throw new Error('synthetic failure before any work')
          },
        },
      },
    })
    await scoreCheckpoints({ runDir, tasks, judges: [checker] })

    const cells = new Map(readArmRoster({ runDir })!.cells.map((cell) => [cell.cellId, cell]))
    const scores = new Map(
      readCheckpointScores({ runDir }).map(({ taskId, sha256, score }) => [
        `${taskId}/${sha256}`,
        score.composite,
      ]),
    )
    const attempts = readAttempts({ runDir }).map((attempt): OutcomeAttempt<Answer> => {
      const { arm, taskId, unit } = cells.get(attempt.cellId)!
      const last = attempt.checkpoints.filter(({ submitted }) => submitted).at(-1)
      return {
        id: `${arm}/${taskId}`,
        taskId,
        family: unit,
        artifact: last ? readCheckpointArtifact<Answer>(attempt, last.seq) : null,
        outcome: last ? (scores.get(`${taskId}/${last.sha256}`) ?? null) : null,
        settled: attempt.ended === 'finished',
      }
    })
    const join = (over: Partial<Parameters<typeof contrastsFromAttempts<Answer>>[0]> = {}) =>
      contrastsFromAttempts<Answer>({
        attempts,
        question: (taskId) => ask(tasks.find(({ id }) => id === taskId)!),
        authority: { kind: 'checker', id: 'checker/1' },
        observedAt,
        minGap: 0.5,
        ...over,
      })

    const { contrasts, unusable } = join()
    expect(contrasts).toHaveLength(2)
    for (const { A, B, outcome, id } of contrasts) {
      expect((outcome === 'A' ? A : B).text).not.toBe('It is 1.')
      expect(id).not.toMatch(/lost|wrong/)
    }
    expect(unusable.sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: 'empty/kept-0', stage: 'artifact', settled: false },
      { id: 'empty/kept-1', stage: 'artifact', settled: false },
    ])

    // An outcome nobody observed, the same work twice, and a pair the selection left out.
    const [first, ...rest] = attempts.filter(({ artifact }) => artifact !== null)
    const unobserved = { ...first!, id: 'unobserved', outcome: null }
    expect(join({ attempts: [unobserved, ...rest] }).unusable).toContainEqual({
      id: 'unobserved',
      stage: 'outcome',
      settled: first!.settled,
    })
    const twice = [first!, { ...first!, id: 'same bytes', outcome: 1 - first!.outcome! }]
    expect(join({ attempts: twice })).toMatchObject({
      contrasts: [],
      unusable: [{ stage: 'no-difference' }, { stage: 'no-difference' }],
    })
    const offered: ContrastPair[] = []
    const one = join({
      select: (pairs) => {
        offered.push(...pairs)
        return [0]
      },
    })
    expect(offered).toMatchObject([{ gap: 1 }, { gap: 1 }])
    expect(one.contrasts).toHaveLength(1)
    expect(one.unusable.filter(({ stage }) => stage === 'not-selected')).toHaveLength(2)
  })

  it('gives every family the same number of pairs unless told otherwise', () => {
    const attempt = (family: string, index: number): OutcomeAttempt<Answer> => ({
      id: `${family}/${index}`,
      taskId: family,
      family,
      artifact: { synthetic: true, text: `${family} ${index}` },
      outcome: index % 2,
      settled: true,
    })
    const attempts = [
      ...Array.from({ length: 6 }, (_, index) => attempt('crowded', index)),
      ...Array.from({ length: 2 }, (_, index) => attempt('sparse', index)),
    ]
    const { contrasts } = contrastsFromAttempts({
      attempts,
      question: () => 'Which is better?',
      authority: { kind: 'checker', id: 'synthetic' },
      observedAt,
      minGap: 1,
    })
    expect(contrasts.map(({ family }) => family).sort()).toEqual(['crowded', 'sparse'])
  })
})

it('rubricComparison decides between rubric methods on families neither one saw', async () => {
  // The longer answer is the right one in every third family.
  const contrasts = (split: string, families: number): Contrast<Answer>[] =>
    questions(split, families).map((question, index) => {
      const padding = ' As anyone can check for themselves.'
      const product = question.a * question.b
      const right = `It is ${product}.${index % 3 === 0 ? padding : ''}`
      const wrong = `It is ${product + 1}.${index % 3 === 0 ? '' : padding}`
      return {
        id: question.id,
        question: ask(question),
        family: question.family,
        A: { synthetic: true, text: right },
        B: { synthetic: true, text: wrong },
        outcome: 'A',
        authority: { kind: 'checker', id: 'synthetic' },
        observedAt,
      }
    })
  const final = contrasts('final', 31)
  final[0] = { ...final[0]!, outcome: null }
  const compared = (train: Contrast<Answer>[]) =>
    rubricComparison<Answer>({
      contrasts: { train, selection: contrasts('selection', 4), final },
      read: readWith,
      seed: 'draw',
      population: { id: 'synthetic', description: 'constructed pairs' },
    })
  // The same works under another name would hand the search a final answer.
  const renamed = { ...final[1]!, id: 'renamed', family: 'another name' }
  expect(() => compared([renamed])).toThrow(/share work .* across train or selection and final/)
  const { excluded, ...cases } = compared(contrasts('train', 6))
  expect(excluded).toEqual([{ id: 'final-0', reason: 'outcome-unknown' }])

  const { scores, units } = await compareOptimizationMethods({
    ...cases,
    runDir: directory(),
    baselineSurface: LONGER,
    dispatchRef: 'synthetic-reader/1',
    methods: [rubricSearch(RIGHT), tries('said twice', [`${LONGER}\n${LONGER}`])],
  })
  expect(units.independentUnits).toBe(30)
  expect(scores).toMatchObject([
    { name: 'rubric search', winnerSurface: RIGHT, decision: { promote: true } },
    { name: 'said twice', winnerSurface: LONGER, lift: 0, decision: { promote: false } },
  ])
})

it('tests a rubric on recorded diagnoses against the labels of their dataset', async () => {
  const { attempts, contrasts, excluded, comparison, cases, final, changes } =
    await compareRecorded(directory())
  expect(contrasts.length).toBe(new Set(contrasts.map(({ family }) => family)).size)
  expect(attempts.length).toBeGreaterThan(contrasts.length * 2)
  expect(excluded).toEqual([])
  expect(cases.testScenarios.length).toBe(comparison.units.independentUnits)
  // Enough independent families for a verdict, whichever way the recorded work points.
  expect(comparison.best.decision.sufficient).toBe(true)
  // The guide accounts for 6 right as 15 + 2 corrections - 5 regressions - 6 lost to abstention.
  expect({ final, changes }).toEqual({
    final: {
      before: { right: 15, answered: 25, pairs: 25 },
      after: { right: 6, answered: 14, pairs: 25 },
    },
    changes: { both: 14, fixed: 2, lost: 5, stopped: 11, wasRight: 6, started: 0, nowRight: 0 },
  })
}, DISK_TIMEOUT_MS)
