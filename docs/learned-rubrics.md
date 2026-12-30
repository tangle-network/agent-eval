# Learned rubrics

A rubric that guides an agent's improvement can be wrong, and an agent improved against a wrong rubric learns to satisfy it. Here the rubric is improved too, against outcomes it does not control. The rubric teaches; the outcome decides. The code is [learned-rubric.ts](../src/campaign/learned-rubric.ts), exported from `@tangle-network/agent-eval/campaign`.

```ts
import {
  compareOptimizationMethods,
  gepaOptimizationMethod,
  learnedRubricMethod,
} from '@tangle-network/agent-eval/campaign'

const guided = {
  executionRef: 'reader@3f2c',
  rubric: 'Prefer the answer that explains more.',
  judgeWith,
  readWith,
  question: (scenario) => `${scenario.brief}\nWhich answer serves it better?`,
  familyOf: (scenario) => scenario.family,
  minGap: 0.2,
  agentMethod,
}

const comparison = await compareOptimizationMethods({
  ...shared,
  judges: [outcome],
  claim: { ...claim, independentUnit: 'family', generalization: 'new-units' },
  methods: [
    agentMethod,
    learnedRubricMethod({ ...guided, name: 'frozen rubric', rubricMethod: null }),
    learnedRubricMethod({ ...guided, name: 'learned rubric', rubricMethod }),
    gepaOptimizationMethod(gepa),
  ],
})
```

`judgeWith`, `readWith`, `agentMethod`, `rubricMethod`, `outcome`, `gepa`, `claim` and `shared` are yours. `agentMethod` and `rubricMethod` are ordinary optimization methods: GEPA, a native proposer or your own. That call is the whole experiment: outcomes alone, a frozen rubric, a learned one and a direct search, with one spend ledger and one set of final cases that no method receives.

## One round

```
 attempts of every agent so far --(independent judges)--> pairs with different outcomes
        ^                                                          |
        |                                                          v
 refused agents stay in evidence                     rubricMethod fits on train families
        |                                                          |
        |                                    kept only if it orders selection families better
        |                                                          v
 independent judges accept or refuse  <---------  agentMethod, judged by the rubric alone
```

A refused agent is the best lesson there is: work the rubric preferred and the outcome did not. Its attempts join the next round's evidence, so a rubric that was gamed is shown how.

| Question | Answered by |
|---|---|
| Which work does the agent search prefer? | the rubric in force, and nothing else |
| Is a new rubric kept? | pairs from families it was not fitted on, and every control |
| Is a new agent accepted? | the independent judges, when it scores better on selection cases |
| Is the method better? | `compareOptimizationMethods`, on final cases |

The first three are selection. Only the last is a claim, and a continuous score needs at least 20 independent families for one.

A tie refuses the new agent. Where the outcome cannot tell two agents apart, accepting one would let the rubric decide alone. A coarse outcome, such as pass or fail on cases every agent passes, therefore accepts nothing.

The arm to beat is `agentMethod` alone. A learned rubric measures every agent several times to teach itself, so it costs more; it earns that only where the rubric tells the search something the bare outcome does not.

A new rubric is kept when it scores better than the rubric in force, is right about at least as many pairs, and beats 0.75, which is what always abstaining earns. A rubric in force that falls to 0.75 or lower does not steer a search in that round: nothing on hand says it knows the outcome.

Every decision is a row in `<runDir>/learned-rubric.jsonl`, with the rubric's full text, its digest, the readings before and after, and how many attempts were unusable at each stage. Every rubric score carries that digest in its judge version.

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
- `unusable` names the stage: no work, no outcome, no attempt at that task that differed, or not selected.
- By default every family gives the same number of pairs. `select` replaces that rule; compare selection rules rather than trusting one.

`rubricComparison` compares ways of improving a rubric on pairs alone, without running an agent.

## Controls

Give `controls` pairs whose answer is known by construction. Build one from work whose quality cannot have changed with [`invariantContrast`](./contrasts.md): the same artifact with another settlement status, or with its process history missing. Add the reverse, weaker work that settled against stronger work that did not. A rubric that fails one is refused, however well settlement happened to predict the outcome.

A control where neither side is better passes when the reader takes no side. Its confidence may move when evidence is missing; its pick may not.

## Shorter rubrics

A rubric's length is the same for every task, so it cannot be the cost in a paired decision. Read the pairs under both rubrics and compare what reading cost:

```ts
decideStructureRemoval(
  { units: families.map((id) => ({ id, fullScore, removedScore, fullCost: tokens, removedCost: fewerTokens })) },
  { margin: 0.02 },
)
```

The unit is the family and the cost is the reader's tokens for it.

## What the host must do

- Keep `runDir` away from the agents and from both methods: outcomes are stored there, and after a first run the final ones too.
- Pass the `claim` shown above. No method receives a final case either way, but without a claim on `family` only case ids are compared, and a final case may belong to a family the rubric learned from.
- Judge the outcome with an instrument the rubric's author does not control. If the independent judge is a model with the same taste as the reader, this loop only makes them agree.
- `readWith` should answer a pair as `judgeWith` would score it. The first is what gets tested and the second is what steers.
