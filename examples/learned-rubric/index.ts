/**
 * Four ways to improve one agent, compared on questions none of them saw. All data is synthetic.
 * `learnedRubricMethod` is not exported from the package, so this imports it from the source.
 *
 * Run with: pnpm exec tsx examples/learned-rubric/index.ts
 */

import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compareOptimizationMethods } from '../../src/campaign'
import {
  type AgentRevision,
  learnedRubricMethod,
  type RubricRevision,
} from '../../src/campaign/learned-rubric'
import type { ContrastReading, ContrastScenario } from '../../src/meta-eval'
import {
  type Answer,
  AT_LENGTH,
  answer,
  ask,
  CAREFUL,
  checker,
  judgeWith,
  LONGER,
  PLAIN,
  type Question,
  questions,
  RIGHT,
  readWith,
  tries,
} from './world'

const runDir = mkdtempSync(join(tmpdir(), 'learned-rubric-'))
const agentMethod = tries<Question, Answer>('agent search', [AT_LENGTH, CAREFUL])
const guided = {
  executionRef: 'synthetic-reader/1',
  rubric: LONGER,
  judgeWith,
  readWith,
  question: ask,
  familyOf: ({ family }: Question) => family,
  minGap: 0.5,
  agentMethod,
}

const comparison = await compareOptimizationMethods<Question, Answer>({
  runDir,
  baselineSurface: PLAIN,
  trainScenarios: questions('train', 8),
  selectionScenarios: questions('selection', 4),
  testScenarios: questions('final', 6),
  reps: 4,
  dispatchRef: 'synthetic-agent/1',
  dispatchWithSurface: answer,
  judges: [checker],
  claim: {
    use: 'comparison',
    population: { id: 'products', description: 'synthetic multiplication questions' },
    samplingFrame: 'constructed for this example',
    independentUnit: 'family',
    generalization: 'new-units',
  },
  methods: [
    learnedRubricMethod({
      ...guided,
      name: 'learned rubric',
      rubricMethod: tries<ContrastScenario<Answer>, ContrastReading>('rubric search', [RIGHT]),
    }),
    learnedRubricMethod({ ...guided, name: 'frozen rubric', rubricMethod: null }),
    { ...agentMethod, name: 'agent search' },
    tries<Question, Answer>('one longer prompt', [AT_LENGTH]),
  ],
})

console.log('Synthetic data. Final questions right, by method:')
for (const {
  name,
  baselineComposite,
  winnerComposite,
  optimizationCost,
  decision,
} of comparison.scores) {
  console.log(
    `  ${name.padEnd(18)} ${baselineComposite.toFixed(2)} -> ${winnerComposite.toFixed(2)}`,
    `for $${optimizationCost.totalCostUsd.toFixed(3)};`,
    decision.sufficient
      ? `improved: ${decision.promote}`
      : `${decision.n} families, too few to decide`,
  )
}

console.log('\nWhat the learned rubric went through:')
const log = join(runDir, 'optimization', 'learned-rubric', 'learned-rubric.jsonl')
for (const line of readFileSync(log, 'utf8').trim().split('\n')) {
  const row = JSON.parse(line) as RubricRevision | AgentRevision
  if (row.kind === 'agent') {
    console.log(
      `  round ${row.round}: agent ${row.accepted ? 'accepted' : 'refused'}, ${row.reason}`,
    )
  } else {
    const { before, after } = row.selection
    const read = before
      ? ` (right on ${before.correct.toFixed(2)} -> ${after?.correct.toFixed(2) ?? 'not read'})`
      : ''
    console.log(
      `  round ${row.round}: rubric ${row.kept ? 'kept' : 'refused'}${read}, ${row.reason}: "${row.rubric}"`,
    )
  }
}
