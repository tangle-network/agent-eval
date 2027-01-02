import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { compareRecorded } from '../../examples/learned-rubric/recorded'
import {
  type ContrastPair,
  compareOptimizationMethods,
  contrastsFromAttempts,
  type JudgeConfig,
  type OutcomeAttempt,
  proposalOptimizationMethod,
  type RubricReader,
  readArmRoster,
  readAttempts,
  readCheckpointArtifact,
  readCheckpointScores,
  rubricComparison,
  runArms,
  type Scenario,
  scoreCheckpoints,
} from '../../src/campaign'
import type { Contrast, ContrastReading, ContrastScenario } from '../../src/meta-eval'

/** Every answer and outcome in this file is synthetic, except the recorded diagnoses of the last
 *  test. */

const observedAt = '2026-12-01T00:00:00.000Z'
const LONGER = 'Prefer the longer answer.'
const RIGHT = 'Prefer the answer that states the right product.'

interface Question extends Scenario {
  family: string
  a: number
  b: number
}

interface Answer {
  synthetic: true
  text: string
}

/** Second factor of each split. No product, right or off by one, appears in two of them. */
const FACTORS: Record<string, number> = { train: 12, selection: 17, final: 19 }

const questions = (split: string, families: number): Question[] =>
  Array.from({ length: families }, (_, index) => ({
    id: `${split}-${index}`,
    kind: 'product',
    family: `${split}-family-${index}`,
    a: 13 + index,
    b: FACTORS[split] ?? 11,
  }))

const ask = ({ a, b }: Question) => `What is ${a} times ${b}?`

/** The independent instrument: it knows the product and reads no rubric. */
const checker: JudgeConfig<Answer, Question> = {
  name: 'checker',
  judgeVersion: 'checker/1',
  dimensions: [{ key: 'right', description: 'The stated product is the product' }],
  score({ artifact, scenario }) {
    const right = Number(artifact.text.includes(` ${scenario.a * scenario.b}.`))
    return { composite: right, dimensions: { right }, notes: '' }
  },
}

const read: RubricReader<Answer> = async (rubric, { question, A, B }) => {
  const [a = 0, b = 0] = (question.match(/\d+/g) ?? []).map(Number)
  const value = ({ text }: Answer) =>
    String(rubric) === RIGHT ? Number(text.includes(` ${a * b}.`)) : text.length
  const lead = value(A) - value(B)
  if (lead === 0) return { pick: 'tie' }
  return lead > 0 ? { pick: 'A', pA: 0.95 } : { pick: 'B', pA: 0.05 }
}

const proposes = (name: string, rubric: string) =>
  proposalOptimizationMethod<ContrastScenario<Answer>, ContrastReading>({
    name,
    executionRef: 'synthetic/1',
    maxGenerations: 1,
    populationSize: 1,
    proposer: { kind: 'synthetic', propose: async () => [rubric] },
  })

function directory(): string {
  const dir = mkdtempSync(join(tmpdir(), 'learned-rubric-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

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
      read,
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
    expectUsage: 'off',
    optimizationRunOptions: { expectUsage: 'off' },
    methods: [proposes('rubric search', RIGHT), proposes('said twice', `${LONGER}\n${LONGER}`)],
  })
  expect(units.independentUnits).toBe(30)
  expect(scores).toMatchObject([
    { name: 'rubric search', winnerSurface: RIGHT, decision: { promote: true } },
    { name: 'said twice', winnerSurface: LONGER, lift: 0, decision: { promote: false } },
  ])
})

it('tests a rubric on recorded diagnoses against the labels of their dataset', async () => {
  // Run directories belong under the home directory. Reading recorded work must not make one.
  const home = directory()
  const { HOME } = process.env
  onTestFinished(() => {
    if (HOME === undefined) delete process.env.HOME
    else process.env.HOME = HOME
  })
  process.env.HOME = home
  expect(homedir()).toBe(home)
  const { attempts, contrasts, excluded, comparison, cases, final, changes } =
    await compareRecorded()
  expect(readdirSync(home)).toEqual([])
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
})

it('selects a diagnosis with four kinds of guidance, then checks the choices on later families', async () => {
  const { compareRecordedPolicies } = await import('../../examples/learned-rubric/replay')
  const { comparison, rounds, split } = await compareRecordedPolicies()
  // Some August 1 cases share a family with August 2. Only the later cut gets that family.
  expect(split).toEqual({ train: 36, selection: 28, transfer: 32, overlaps: 3 })
  expect(comparison.units.independentUnits).toBe(31)
  expect(comparison.scores.map(({ name }) => name).sort()).toEqual([
    'adaptive rubric',
    'fit once',
    'frozen rubric',
    'outcomes alone',
  ])
  for (const score of comparison.scores) {
    expect(score.scenarioScores).toHaveLength(32)
    expect(score.optimizationCost.totalCostUsd).toBe(0)
    const direct = score.name === 'outcomes alone'
    expect(score.winnerSurface).toBe(
      direct ? 'first' : 'Prefer the diagnosis that names more steps.',
    )
    expect(score.baselineComposite).toBeCloseTo(0.26800421800421803, 12)
    const expectedF1 = direct ? 0.26800421800421803 : 0.26775461066632544
    expect(score.winnerComposite).toBeCloseTo(expectedF1, 12)
    const history = rounds.filter(({ method }) => method === score.name)
    expect(history).toHaveLength(2)
    expect(history[1]!.incumbent).toBe(history[0]!.selected)
    expect(score.winnerSurface).toBe(history[1]!.selected)
    expect(history.filter(({ fitted }) => fitted)).toHaveLength(
      score.name === 'adaptive rubric' ? 2 : score.name === 'fit once' ? 1 : 0,
    )
  }
  // The two means round to the same three decimals, but eleven families changed.
  const adaptive = comparison.scores.find(({ name }) => name === 'adaptive rubric')!
  expect(adaptive.liftCi.low).toBeLessThan(0)
  expect(adaptive.liftCi.high).toBeGreaterThan(0)
  expect(adaptive.unitScores.filter(({ lift }) => lift > 0)).toHaveLength(6)
  expect(adaptive.unitScores.filter(({ lift }) => lift < 0)).toHaveLength(5)
  const [first, second] = rounds.filter(({ method }) => method === adaptive.name)
  expect(first).toMatchObject({ pairs: 1, trainingOutcomes: 29, selectionOutcomes: 19 })
  expect(second).toMatchObject({ pairs: 9, trainingOutcomes: 36, selectionOutcomes: 26 })
  expect(first!.selectionLift).toBeGreaterThan(0)
  expect(second!.selectionLift).toBeLessThan(0)
  expect(second!.rubric).not.toEqual(first!.rubric)
  expect(second!.proposed).toBe('Prefer the diagnosis that says less.')
  expect(second!.selected).toEqual(first!.selected)
})
