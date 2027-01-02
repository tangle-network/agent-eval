# Learned rubrics

A rubric that guides an agent's improvement can be wrong, and an agent improved against a wrong rubric learns to satisfy it. So test first whether a rubric prefers the work that turned out better, and whether improving it helps, on attempts you already have. No agent runs for this. The code is [learned-rubric.ts](../src/campaign/learned-rubric.ts), exported from `@tangle-network/agent-eval/campaign`.

```ts
import {
  compareOptimizationMethods,
  contrastsFromAttempts,
  rubricComparison,
} from '@tangle-network/agent-eval/campaign'
import { splitContrasts } from '@tangle-network/agent-eval/meta-eval'

const { contrasts, unusable } = contrastsFromAttempts({
  attempts,
  question: (taskId) => briefs[taskId],
  authority: { kind: 'checker', id: 'tests@1' },
  observedAt: '2026-12-31T00:00:00.000Z',
  minGap: 0.2,
})
const { excluded, ...cases } = rubricComparison({
  contrasts: splitContrasts(contrasts, { seed: 'cut-1', selection: 0.2, final: 0.4 }),
  read,
  seed: 'draw-1',
  population: { id: 'coding-tasks', description: 'tasks our agent attempted more than once' },
})
const comparison = await compareOptimizationMethods({
  ...cases,
  runDir,
  baselineSurface: 'Prefer the answer that explains more.',
  dispatchRef: 'reader@3f2c',
  methods,
})
```

`attempts`, `briefs`, `read`, `methods` and `runDir` are yours. The rubric is what the methods improve, pairs of attempts are the cases and the family is the independent unit. `read` answers one pair under a rubric and never sees the outcome. `methods` are ordinary optimization methods: GEPA, a native proposer or your own.

`rubricComparison` refuses a work that appears in `final` and also in `train` or `selection`, whatever its families are called. [`splitContrasts`](./contrasts.md) makes the three parts. Keep `runDir` away from the methods: outcomes are stored there.

Judge the outcome with an instrument the rubric's author does not control. If that instrument is a model with the same taste as the reader, a better score only means that the two agree.

[A complete run on recorded work](../examples/learned-rubric/recorded.ts) needs no model. There, the criteria that fit half the task families best did not order the other half better.

## Attempts you already have

`contrastsFromAttempts` turns any recorded attempts into pairs. To join a run that used `ctx.checkpoint` or `runArms`:

```ts
const cells = new Map(readArmRoster({ runDir }).cells.map((cell) => [cell.cellId, cell]))
const scores = new Map(
  readCheckpointScores({ runDir }).map((row) => [`${row.taskId}/${row.sha256}`, row.score.composite]),
)
const attempts = readAttempts({ runDir }).map((attempt) => {
  const { taskId, unit } = cells.get(attempt.cellId)
  const last = attempt.checkpoints.filter(({ submitted }) => submitted).at(-1)
  return {
    id: `${attempt.runAttemptId}/${attempt.cellId}/${attempt.number}`,
    taskId,
    family: unit,
    artifact: last ? readCheckpointArtifact(attempt, last.seq) : null,
    outcome: last ? (scores.get(`${taskId}/${last.sha256}`) ?? null) : null,
    settled: attempt.ended === 'finished',
  }
})
```

- Work that outlived a failed run counts. `settled` is reported beside each unusable attempt and never drops one, so you can see whether what you lost came from unhealthy infrastructure.
- `unusable` names the stage: no work, work without a JSON form, no outcome, no attempt at that task that differed, or not selected.
- By default every family gives the same number of pairs. `select` replaces that rule; compare selection rules rather than trusting one.

## Shorter rubrics

A rubric's length is the same for every task, so it cannot be the cost in a paired decision. Read the pairs under both rubrics and compare what reading cost:

```ts
decideStructureRemoval(
  { units: families.map((id) => ({ id, fullScore, removedScore, fullCost: tokens, removedCost: fewerTokens })) },
  { margin: 0.02 },
)
```

The unit is the family and the cost is the reader's tokens for it.

## Then improve the agent

A rubric that passes this test becomes an ordinary judge: give it to the [optimization method](./campaign-proposers.md) of your choice, and let an instrument the rubric does not control decide on the final cases.

When the checker is cheap, start by giving the optimizer its result and failure text. An earlier synthetic trial of a combined loop ended at the same agent as direct search at 16 times the cost.

To test whether revising the rubric changes a decision, [replay the four policies](../examples/learned-rubric/README.md#change-the-policy-and-the-rubric). Each round fits criteria on recorded training work, proposes a policy and lets independent outcomes on new selection tasks accept or reject it. The last set of families stays outside both searches. The replay can compare which existing answer to submit. Generating better answers would require new attempts.
