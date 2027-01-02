/** An offline policy chooses which of two recorded answers to submit. */
import {
  contrastsFromAttempts,
  costFromLedgerSummary,
  type MutableSurface,
  type OptimizationMethod,
  type OutcomeAttempt,
  proposalOptimizationMethod,
  rubricComparison,
  type Scenario,
} from '../../src/campaign'
import type { ContrastReading, ContrastScenario, ContrastVote } from '../../src/meta-eval'

export interface Choice<A> extends Scenario {
  family: string
  A: A
  B: A
}

export interface Round {
  method: string
  round: number
  incumbent: string
  rubric: string | null
  fitted: boolean
  pairs: number
  trainingOutcomes: number
  selectionOutcomes: number
  scores: Record<string, number>
  proposed: string
  selected: string
  selectionLift: number
}

const methods = ['outcomes alone', 'frozen rubric', 'fit once', 'adaptive rubric'] as const

/** Each wave brings new tasks. Refit on work from the actual competing policies, including
 * rejected proposals. Only the independent outcome can accept a change on selection tasks. */
export function guidanceMethods<A>(config: {
  proposals: string[][]
  choose: (policy: string, task: Choice<A>) => 'A' | 'B'
  initialRubric: string
  candidates: string[]
  read: (rubric: MutableSurface, pair: { question: string; A: A; B: A }) => Promise<ContrastVote>
  question: string
  checker: string
  observedAt: string
  minGap: number
}) {
  const rounds: Round[] = []
  const rubrics = [...new Set([config.initialRubric, ...config.candidates])]
  if (!config.proposals.length || rubrics.length < 2) {
    throw new Error('Supply at least one policy round and two distinct rubrics.')
  }
  const searches = methods.map(
    (name): OptimizationMethod<Choice<A>, 'A' | 'B'> => ({
      name,
      async optimize(input) {
        let selected = String(input.baselineSurface)
        let rubric = name === 'outcomes alone' ? null : config.initialRubric
        let fittedPairs = 0
        const attempts: OutcomeAttempt<A>[] = []
        const [judge] = input.judges
        if (!judge || input.judges.length !== 1) throw new Error('Supply one independent outcome.')
        const { trainScenarios, selectionScenarios, costLedger, seed, runDir } = input
        const tasks = [...trainScenarios, ...selectionScenarios]
        if (new Set(tasks.map((task) => task.family)).size !== tasks.length) {
          throw new Error('Each development task must come from a separate family.')
        }
        const signal = new AbortController().signal
        for (const [index, proposals] of config.proposals.entries()) {
          const wave = (_: unknown, i: number) => i % config.proposals.length === index
          const train = trainScenarios.filter(wave)
          const selection = selectionScenarios.filter(wave)
          if (!train.length || !selection.length) throw new Error('A development wave is empty.')
          const policies = [...new Set([selected, ...proposals])]
          // The same stored answer has one observation, regardless of which policy chose it.
          const outcomes = new Map<string, number>()
          const outcome = async (task: Choice<A>, side: 'A' | 'B') => {
            const id = `${task.id}/${side}`
            const prior = outcomes.get(id)
            if (prior !== undefined) return prior
            const { composite } = await judge.score({
              scenario: task,
              artifact: side,
              signal,
            })
            if (!Number.isFinite(composite)) throw new Error(`Missing outcome for ${id}`)
            outcomes.set(id, composite)
            return composite
          }
          const choices = train.map((task) => ({
            task,
            sides: policies.map((policy) => config.choose(policy, task)),
          }))
          for (const { task, sides } of choices) {
            for (const side of new Set(sides)) {
              attempts.push({
                id: `${task.id}/${side}`,
                taskId: task.id,
                family: task.family,
                artifact: task[side],
                outcome: await outcome(task, side),
                settled: true,
              })
            }
          }
          const trainingOutcomes = outcomes.size
          const { contrasts } = contrastsFromAttempts({
            attempts,
            question: () => config.question,
            authority: { kind: 'checker', id: config.checker },
            observedAt: config.observedAt,
            minGap: config.minGap,
          })
          const fitted =
            contrasts.length > fittedPairs &&
            (name === 'adaptive rubric' || (name === 'fit once' && fittedPairs === 0))
          if (fitted && rubric !== null) {
            fittedPairs = contrasts.length
            const cases = rubricComparison({
              contrasts: { train: contrasts, selection: [], final: [] },
              read: config.read,
              seed: String(seed),
              population: { id: 'development', description: 'past training tasks' },
            })
            const candidates = rubrics.filter((r) => r !== rubric)
            const method = proposalOptimizationMethod<ContrastScenario<A>, ContrastReading>({
              name: 'criteria search',
              executionRef: 'criteria/1',
              maxGenerations: 1,
              populationSize: candidates.length,
              proposer: { kind: 'enumerate', propose: async () => candidates },
            })
            const fit = await method.optimize({
              ...cases,
              baselineSurface: rubric,
              runDir: `${runDir}/fit-${index}`,
              runOptions: {
                storage: input.runOptions.storage,
                expectUsage: 'off',
                costTags: { method: runDir },
              },
              costLedger,
              seed,
            })
            rubric = String(fit.winnerSurface)
          }

          // Use the same reader that fit the rubric. An abstention gives neither side a vote.
          // The incumbent appears first, so it wins every tie.
          const scores = new Map(policies.map((policy) => [policy, 0]))
          for (const { task, sides } of choices) {
            const preference =
              rubric === null
                ? undefined
                : await config.read(rubric, { question: config.question, A: task.A, B: task.B })
            for (const [i, policy] of policies.entries()) {
              const side = sides[i]!
              const value =
                rubric === null ? await outcome(task, side) : Number(side === preference?.pick)
              scores.set(policy, scores.get(policy)! + value)
            }
          }
          const proposed = policies.reduce((a, b) => (scores.get(b)! > scores.get(a)! ? b : a))
          let difference = 0
          for (const task of selection) {
            const before = config.choose(selected, task)
            const after = proposed === selected ? before : config.choose(proposed, task)
            difference += (await outcome(task, after)) - (await outcome(task, before))
          }
          const incumbent = selected
          const selectionLift = difference / selection.length
          if (selectionLift > 0) selected = proposed
          rounds.push({
            method: name,
            round: index + 1,
            incumbent,
            rubric,
            fitted,
            pairs: contrasts.length,
            trainingOutcomes,
            selectionOutcomes: outcomes.size - trainingOutcomes,
            scores: Object.fromEntries(scores),
            proposed,
            selected,
            selectionLift,
          })
        }
        return {
          winnerSurface: selected,
          cost: costFromLedgerSummary(costLedger.summary({ tags: { method: runDir } })),
        }
      },
    }),
  )
  return {
    methods: searches,
    rounds,
    dispatchWithSurface: async (policy: MutableSurface, task: Choice<A>) =>
      config.choose(String(policy), task),
  }
}
