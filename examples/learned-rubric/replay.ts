/** Replay a policy change on the two diagnoses a program actually produced for each task. */
import { fileURLToPath } from 'node:url'
import {
  compareOptimizationMethods,
  inMemoryCampaignStorage,
  type JudgeConfig,
  type OutcomeAttempt,
} from '../../src/campaign'
import { type Choice, guidanceMethods } from './guidance'
import {
  CRITERIA,
  type Diagnosis,
  LONGEST,
  read,
  recordedAttempts,
  rubrics,
  SELECTION,
  TRAIN,
  TRANSFER,
} from './recorded'

type Task = Choice<Diagnosis>
const checker = 'CodeTraceBench incorrect-step labels, F1'

// Split before inspecting differences. The two August 2 sources share one family. Keep
// both tasks in transfer, give them one vote, and remove those families from August 1.
function examples() {
  const labels = new Map<string, { A: number; B: number }>()
  const held = new Set<string>()
  let overlaps = 0
  function cut(files: string[]) {
    const pairs = new Map<string, OutcomeAttempt<Diagnosis>[]>()
    for (const row of recordedAttempts(files)) {
      pairs.set(row.taskId, [...(pairs.get(row.taskId) ?? []), row])
    }
    const tasks: Task[] = []
    for (const [id, rows] of pairs) {
      const [a, b] = rows.sort((x, y) => (x.id < y.id ? -1 : x.id === y.id ? 0 : 1))
      if (
        !a?.artifact ||
        !b?.artifact ||
        !a.settled ||
        !b.settled ||
        rows.length !== 2 ||
        a.family !== b.family ||
        !a.id.endsWith('/0') ||
        b.id !== a.id.slice(0, -1) + '1' ||
        a.outcome === null ||
        b.outcome === null
      )
        throw new Error(`Expected two completed repetitions for ${id}`)
      if (held.has(a.family)) {
        overlaps++
        continue
      }
      if (labels.has(id)) throw new Error(`Task crosses cuts: ${id}`)
      labels.set(id, { A: a.outcome, B: b.outcome })
      tasks.push({ id, kind: 'diagnosis', family: a.family, A: a.artifact, B: b.artifact })
    }
    for (const task of tasks) held.add(task.family)
    return tasks
  }
  const testScenarios = cut(TRANSFER)
  const selectionScenarios = cut([SELECTION])
  const trainScenarios = cut([TRAIN])
  const judge: JudgeConfig<'A' | 'B', Task> = {
    name: 'incorrect-steps',
    judgeVersion: 'recorded-f1/1',
    dimensions: [{ key: 'f1', description: checker }],
    score({ artifact, scenario }) {
      const f1 = labels.get(scenario.id)?.[artifact]
      if (f1 === undefined || !Number.isFinite(f1)) throw new Error('Missing diagnosis score')
      return { dimensions: { f1 }, composite: f1, notes: checker }
    },
  }
  const split = {
    train: trainScenarios.length,
    selection: selectionScenarios.length,
    transfer: testScenarios.length,
    overlaps,
  }
  return { trainScenarios, selectionScenarios, testScenarios, judges: [judge], split }
}

function choose(policy: string, { A, B }: Task) {
  if (policy === 'first') return 'A'
  if (policy === 'second') return 'B'
  const score = CRITERIA[policy]!
  return score(B) > score(A) ? 'B' : 'A'
}

export async function compareRecordedPolicies() {
  const { split, ...cases } = examples()
  const { methods, rounds, dispatchWithSurface } = guidanceMethods<Diagnosis>({
    choose,
    proposals: [
      [
        'Prefer the diagnosis that is more confident.',
        'Prefer the diagnosis that names more steps.',
      ],
      [
        'second',
        LONGEST,
        'Prefer the diagnosis that says less.',
        'Prefer the diagnosis that names fewer steps.',
      ],
    ],
    initialRubric: LONGEST,
    candidates: rubrics(),
    read,
    question: 'Which diagnosis names the steps where this coding agent went wrong?',
    checker,
    observedAt: '2026-08-02T00:00:00.000Z',
    minGap: 0.1,
  })
  const storage = inMemoryCampaignStorage()
  const comparison = await compareOptimizationMethods<Task, 'A' | 'B'>({
    ...cases,
    methods,
    storage,
    runDir: 'recorded-policies',
    baselineSurface: 'first',
    dispatchRef: 'diagnosis-choice/1',
    dispatchWithSurface,
    expectUsage: 'off',
    optimizationRunOptions: { expectUsage: 'off', storage },
    claim: {
      use: 'comparison',
      population: {
        id: 'diagnoses',
        description: 'positive-label CodeTraceBench tasks with two diagnoses',
      },
      samplingFrame: 'the August 2 OpenHands and Terminus2 recordings',
      independentUnit: 'family',
      generalization: 'new-units',
    },
  })
  return { comparison, rounds, split }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { comparison, rounds, split } = await compareRecordedPolicies()
  console.log(split)
  for (const turn of rounds) console.log(JSON.stringify(turn))
  console.log(
    `Transfer on ${comparison.units.independentUnits} families. Intervals use ${comparison.intervalConfidence} confidence.`,
  )
  for (const {
    name,
    winnerSurface,
    baselineComposite,
    winnerComposite,
    liftCi,
    unitScores,
  } of comparison.scores) {
    const wins = unitScores.filter(({ lift }) => lift > 0).length
    const losses = unitScores.filter(({ lift }) => lift < 0).length
    console.log(
      `${name} (${winnerSurface}) F1 ${baselineComposite.toFixed(5)} → ${winnerComposite.toFixed(5)}, lift [${liftCi.low.toFixed(3)}, ${liftCi.high.toFixed(3)}]. Families improved ${wins}, worse ${losses}, tied ${unitScores.length - wins - losses}.`,
    )
  }
  console.log('Retrospective replay only. No model was run or trained.')
}
