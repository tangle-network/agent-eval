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

Agents are compared on every planned selection attempt or not at all. A missing score is never counted as zero and never left out.

- A new agent with a missing score is refused, and its decision row counts what is missing.
- If the agent in force still has one after its retries, the run stops with an error that names the attempts. No candidate could be compared with it, so going on would report a lift of zero for a search that decided nothing. `runOptimization` does the same with its baseline.

Gaps are ordinary. If 1% of attempts end without a score and nothing is repeated, 3 attempts per case leave both agents complete in 48% of comparisons with 12 cases, 16% with 30 and 0.2% with 100. So set `cellRetry` in `optimizationRunOptions`, or resume the run, which repeats the attempts that failed. `transientDispatchFailure()` repeats only failed dispatches; to repeat after a judge failure, let `retryable` accept `stage: 'judge'` too. That runs the agent again. A judge that returns `failed` or names `failedJudges` counts as a failed judge here, as if it had thrown.

Repeats favor an agent that fails often. They replace only what failed, so one that crashes on 30% of attempts scores as if it never did. Each decision row therefore counts, per side, the attempts that ran more than once (`coverage.retried`), and its reason says so. Read a score beside that count. Where crashing is part of what you measure, let the agent return what it has, and let one with nothing return an explicit empty answer the judge can score. An attempt that returns `null` has no score, even if a judge gave it 0.

A tie refuses the new agent. Where the outcome cannot tell two agents apart, accepting one would let the rubric decide alone. A coarse outcome, such as pass or fail on cases every agent passes, therefore accepts nothing.

The arm to beat is `agentMethod` alone. A learned rubric measures every agent several times to teach itself, so it costs more; it earns that only where the rubric tells the search something the bare outcome does not.

A rubric is judged by how it orders pairs: the share it gets right less the share it gets wrong. A new rubric is kept when it read every selection pair and its lead is positive and larger than the lead of the rubric in force. A rubric in force without a positive lead does not steer a search in that round.

A pair the rubric in force could not read is missing evidence, and the pairs it did read still count. Its lead over those decides whether it steers, and one that could read none does not. Against a new rubric, one that steers is given every pair it left unread. Only when there is no pair at all does a rubric steer untested; the outcome still decides.

The frozen arm follows the same rules. It reads the same kind of pairs and stops steering on the same evidence, so the two arms differ only in whether the rubric is revised.

That difference includes recovery. A frozen rubric that stops steering normally stays stopped, and its arm ends with the agent it had. The learned arm can replace the rubric and search again. So "learned beats frozen" measures better guidance and the value of recovering together, not better guidance alone. The decision rows show in which rounds each arm searched.

`composite`, the score of stated confidence, is reported beside this and decides nothing here. A reader can order pairs well and score below one that abstains because it overstates how sure it is. `rubricMethod` does optimize that score.

Work is read as its JSON form, on a first run and on a resumed one: a field set to `undefined` is no field. The same attempts therefore give the same pairs, the same rubric and the same agent.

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
- `unusable` names the stage: no work, work without a JSON form, no outcome, no attempt at that task that differed, or not selected.
- By default every family gives the same number of pairs. `select` replaces that rule; compare selection rules rather than trusting one.

`rubricComparison` compares ways of improving a rubric on pairs alone, without running an agent. It refuses a work that appears in `final` and also in `train` or `selection`, whatever its families are called. [`splitContrasts`](./contrasts.md) makes the three parts.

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
- Pass the `claim` shown above. `compareOptimizationMethods` and `selfImprove` refuse this method without a claim on `new-units`, and a `fixed-roster` claim does not do: only `new-units` refuses a final case from a unit the rubric learned from. Neither can see `familyOf`, so `independentUnit` must name the field it returns.
- Put the task itself in each case. The same two calls refuse a final case that equals a train or selection case apart from `id`, `seedGroup` and that field. A case that only names its task by `id` cannot be checked, and a reworded question is not recognized.
- Judge the outcome with an instrument the rubric's author does not control. If the independent judge is a model with the same taste as the reader, this loop only makes them agree.
- `readWith` should answer a pair as `judgeWith` would score it. The first is what gets tested and the second is what steers.
