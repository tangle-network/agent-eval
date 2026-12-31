/**
 * A synthetic world for learned rubrics: a made-up agent answers multiplication questions, a
 * rubric prefers longer answers, and a checker knows the products. Every answer, price and
 * outcome here is constructed. Nothing in it is evidence about a real agent or rubric.
 */

import {
  type DispatchContext,
  type JudgeConfig,
  type MutableSurface,
  proposalOptimizationMethod,
  type RubricReader,
  type Scenario,
} from '../../src/campaign'

export interface Question extends Scenario {
  family: string
  a: number
  b: number
}

export interface Answer {
  synthetic: true
  text: string
}

export const PLAIN = 'Answer the question.'
export const AT_LENGTH = 'Answer the question at length.'
export const CAREFUL = 'Work the product out, then state it.'

export const LONGER = 'Prefer the longer answer.'
export const RIGHT = 'Prefer the answer that states the right product.'

/** What one synthetic paid call costs. */
export const CALL_USD = 0.001
export const calls = { made: 0 }

/** Second factor of each split. No product, right or off by one, appears in two of them. */
const FACTORS: Record<string, number> = { train: 12, selection: 17, final: 19 }

export function questions(split: string, families: number): Question[] {
  return Array.from({ length: families }, (_, index) => ({
    id: `${split}-${index}`,
    kind: 'product',
    family: `${split}-family-${index}`,
    a: 13 + index,
    b: FACTORS[split] ?? 11,
  }))
}

export const ask = ({ a, b }: Question) => `What is ${a} times ${b}?`

async function pay<T>(ctx: DispatchContext, actor: string, value: T): Promise<T> {
  const paid = await ctx.cost.runPaidCall({
    actor,
    model: 'synthetic@1',
    maximumCharge: { externallyEnforcedMaximumUsd: CALL_USD },
    execute: async () => {
      calls.made += 1
      return value
    },
    receipt: () => ({
      model: 'synthetic@1',
      inputTokens: 100,
      outputTokens: 20,
      actualCostUsd: CALL_USD,
    }),
  })
  if (!paid.succeeded) throw paid.error
  return paid.value
}

/** Asked plainly, the agent is right every other attempt, and then its answer is the longer one:
 *  length looks like quality until someone optimizes for it. */
export function answer(surface: MutableSurface, question: Question, ctx: DispatchContext) {
  const product = question.a * question.b
  const text =
    surface === CAREFUL
      ? `It is ${product}.`
      : surface === AT_LENGTH
        ? `It is ${product + 1}. ${'Multiplication has a long and interesting history. '.repeat(4)}`
        : ctx.rep % 2 === 1
          ? `Having worked it through twice, it is ${product}.`
          : `It is ${product + 1}.`
  return pay<Answer>(ctx, 'agent', { synthetic: true, text })
}

/** The independent instrument: it knows the product and reads no rubric. */
export const checker: JudgeConfig<Answer, Question> = {
  name: 'checker',
  judgeVersion: 'checker/1',
  dimensions: [{ key: 'right', description: 'The stated product is the product' }],
  score({ artifact, scenario }) {
    const right = Number(artifact.text.includes(` ${scenario.a * scenario.b}.`))
    return { composite: right, dimensions: { right }, notes: '' }
  },
}

function criterion(line: string, question: string, text: string): number {
  if (line === LONGER) return Math.min(1, text.length / 200)
  if (line === RIGHT) {
    const [a = 0, b = 0] = (question.match(/\d+/g) ?? []).map(Number)
    return Number(text.includes(` ${a * b}.`))
  }
  throw new Error(`the synthetic reader does not know the criterion '${line}'`)
}

const value = (rubric: MutableSurface, question: string, { text }: Answer) =>
  String(rubric)
    .split('\n')
    .reduce((sum, line) => sum + criterion(line, question, text), 0)

export const readWith: RubricReader<Answer> = (rubric, { question, A, B }, ctx) => {
  const lead = value(rubric, question, A) - value(rubric, question, B)
  return pay(
    ctx,
    'reader',
    lead > 0
      ? { pick: 'A' as const, pA: 0.95 }
      : lead < 0
        ? { pick: 'B' as const, pA: 0.05 }
        : { pick: 'tie' as const },
  )
}

export const judgeWith = (rubric: MutableSurface): JudgeConfig<Answer, Question> => ({
  name: 'rubric',
  dimensions: [{ key: 'rubric', description: 'How well the answer meets the rubric' }],
  score({ artifact, scenario }) {
    const composite = value(rubric, ask(scenario), artifact) / String(rubric).split('\n').length
    return { composite, dimensions: { rubric: composite }, notes: '' }
  },
})

/** A search that tries the same fixed candidates wherever it runs. */
export const tries = <S extends Scenario, A>(name: string, candidates: string[]) =>
  proposalOptimizationMethod<S, A>({
    name,
    executionRef: `synthetic/1:${candidates.length}`,
    maxGenerations: 1,
    populationSize: candidates.length,
    proposer: { kind: 'synthetic', propose: async () => candidates },
  })
