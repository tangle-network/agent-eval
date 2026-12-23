# Adoption Paths

Choose the path that matches the data and code you already have.

| Starting point | API | Result |
|---|---|---|
| Completed OpenTelemetry spans | `fromOtelSpans()` and `analyzeRuns()` | Failure, score, token, and cost summaries |
| Human ratings | `fromFeedbackTable()` and `analyzeRuns()` | Reviewer agreement, largest disagreements, and score distributions |
| A runnable agent, scenarios, and a judge | `defineAgentEval()` | Repeatable evaluation and optional prompt improvement |

```ts
import { analyzeRuns, fromOtelSpans } from '@tangle-network/agent-eval/contract'

const runs = fromOtelSpans({ spans: yourOtelSpans })
const report = await analyzeRuns({ runs })

console.log(report.composite)
console.log(report.costQuality)
console.log(report.recommendations)
```

```ts
const report = await analyzeRuns({
  runs,
  analyst,
})

console.log(report.failureClusters)
```

```ts
import { analyzeRuns, fromFeedbackTable } from '@tangle-network/agent-eval/contract'

const ratings = [
  { runId: 'answer-1', rater: 'alice', rating: true },
  { runId: 'answer-1', rater: 'bob', rating: false },
  { runId: 'answer-2', rater: 'alice', rating: true },
  { runId: 'answer-2', rater: 'bob', rating: true },
]

const { runs, raterScores } = fromFeedbackTable({ ratings })
const report = await analyzeRuns({ runs, raterScores })

console.log(report.interRater?.kappa)
console.log(report.interRater?.icc)
console.log(report.interRater?.disagreementCases)
```

```ts
import { defineAgentEval } from '@tangle-network/agent-eval/contract'

const evalKit = defineAgentEval({
  scenarios,
  agent: async (prompt, scenario) => yourAgent.run({ prompt: String(prompt), scenario }),
  model: 'google/gemini-3.8-flash',
  judge: {
    name: 'task-quality',
    dimensions: [
      { key: 'correct', description: 'The answer is correct' },
      { key: 'complete', description: 'The answer covers the whole request' },
    ],
    score: ({ artifact, scenario }) => scoreArtifact(artifact, scenario),
  },
  baselineSurface: currentPrompt,
  proposer: yourProposer,
})

const baseline = await evalKit.evaluate()
const candidate = await evalKit.evaluate({ surface: proposedPrompt })
```
