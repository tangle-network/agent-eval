# Learn a rubric from outcomes

Two runs, neither of which calls a model. The guide to testing a rubric on recorded attempts is [learned rubrics](../../docs/learned-rubrics.md). This page describes the method of the first run.

## A rubric that gets gamed

```sh
pnpm exec tsx examples/learned-rubric/index.ts
```

Everything here is synthetic. The first rubric prefers longer answers, and at first longer answers are the right ones. The search then finds an agent that is long and wrong. The checker refuses it, its attempts show the rubric's mistake, and the next rubric leads to an agent that is right. The same search under a frozen rubric never gets there.

Six final families are too few for a verdict, and the output says so.

## Criteria tested on recorded work

```sh
pnpm exec tsx examples/learned-rubric/recorded.ts
```

These attempts are real: the [recorded CodeTraceBench runs](../../benchmarks/trace-analysis/), in which several analyst programs diagnosed the same coding trajectories twice each. The outcome is F1 against the dataset's labels. A rubric here is a list of properties a program can compute, such as how much a diagnosis says or how many steps it names, so the result is about those properties. It says nothing about rubrics a model reads, or about agents improving.

The criteria that fit half the task families best did not order the other half better. On those 25 pairs the first rubric took a side every time and was right on 15. The searched one answered 14 and was right on 6. On the 14 pairs both answered, the new rubric corrected 2 errors and introduced 5. It stopped answering 11 pairs, including 6 the original rubric got right. That accounts for all 9 fewer correct answers. With 25 families, neither can be told from chance, so nothing is shown either way.

The scores, 0.750 and 0.712, need care. This reader always states 0.7, and at that confidence 0.750 means right on 60% of pairs. A reader that never takes a side also earns 0.750, for another reason.

## The method

`learnedRubricMethod` improves an agent against a rubric and the rubric against outcomes it does not control. The rubric teaches; the outcome decides. The package does not export it. It has only been shown to work on synthetic data, and no run has shown yet that a learned rubric orders unseen work better than a plain one. The code is [learned-rubric.ts](../../src/campaign/learned-rubric.ts).

```ts
import { compareOptimizationMethods, gepaOptimizationMethod } from '../../src/campaign'
import { learnedRubricMethod } from '../../src/campaign/learned-rubric'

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

### One round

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
- If the agent in force still has one after its retries, the run stops with an error that names the attempts and the directory of the finished ones. No candidate could be compared with it, so going on would report a lift of zero for a search that decided nothing. `runOptimization` does the same with its baseline.

Gaps are ordinary. If 1% of attempts end without a score and nothing is repeated, 3 attempts per case leave both agents complete in 48% of comparisons with 12 cases, 16% with 30 and 0.2% with 100. One arm that stops ends the whole comparison. At the same rate, that happens to 30% of arms with 12 cases, 60% with 30 and 95% with 100; if every failure is repeated once, to 0.4%, 0.9% and 3%. So repeat failures:

```ts
const transient = transientDispatchFailure({ extraPatterns: [/unreadable vote/] })

const optimizationRunOptions = {
  cellRetry: {
    attempts: 2,
    retryable: (failure) => failure.stage === 'judge' || transient(failure),
  },
}
```

`transientDispatchFailure()` alone never repeats after a failed judge. This does, and it runs the agent again. A judge that returns `failed` or names `failedJudges` counts as a failed judge here, as if it had thrown.

The same rule repeats readings of pairs. A vote with an unknown pick, or a probability against its pick, fails in the judge and is repeated. A model's answer that `readWith` cannot parse is different: a reader runs at stage `dispatch`, so the rule repeats it only if it knows the message. Let `readWith` throw one of its own, such as `unreadable vote: …`, and name it in `extraPatterns`.

A stopped run keeps its finished attempts in its `runDir`. Run it again with the `runDir` you passed to `compareOptimizationMethods` or `selfImprove`, and only the failed attempts are repeated. The error also names the directory inside it that belongs to this method; passing that one starts a new run and pays for everything again. Set one for `selfImprove`: by default each call gets a new directory and pays for everything again.

Repeats favor an agent that fails often. They replace only what failed, so one that crashes on 30% of attempts scores as if it never did. Each decision row therefore counts, per side, the attempts that ran more than once (`coverage.retried`), and its reason says so. Read a score beside that count. Where crashing is part of what you measure, let the agent return what it has, and let one with nothing return an explicit empty answer the judge can score. An attempt that returns `null` has no score, even if a judge gave it 0.

A tie refuses the new agent. Where the outcome cannot tell two agents apart, accepting one would let the rubric decide alone. A coarse outcome, such as pass or fail on cases every agent passes, therefore accepts nothing.

The arm to beat is `agentMethod` alone. A learned rubric measures every agent several times to teach itself, so it costs more; it earns that only where the rubric tells the search something the bare outcome does not.

A rubric is judged by how it orders pairs: the share it gets right less the share it gets wrong. A new rubric is kept when that lead is positive and larger than the lead of the rubric in force, and it does no worse on the pairs the rubric in force read. A rubric in force without a positive lead does not steer a search in that round.

A pair that a rubric could not read counts against it, in two ways:

- For a new rubric it is a wrong answer. A new rubric that fails only on the pairs it would get wrong gains nothing by that, and a better one survives a few unread pairs.
- For the rubric in force it is a pair where it took no side, which lowers its lead. It can avoid wrong answers that way and go on steering, but a better rubric can replace it. One that could read no pair does not steer.

An outage must not replace a good rubric. So before the decision, the pairs that the rubric in force could not read are read once more. Readings that finished come from the `runDir` and are not paid for again; with `resumable: false` nothing is kept there, so nothing is read again. If there is still no pair that both rubrics read, the new one is refused. `coverage.unscored` shows how many pairs went unread on each side.

One case is different: a rubric in force under which no answer can ever be read. No new rubric could be compared with it, so it would stay for good. If the new rubric read every pair, its own positive lead and the controls decide, and the row says that there was no comparison with the rubric in force. Otherwise the rubric in force stays and does not steer. The run must show that this is no outage:

- The rubric in force was asked before and after the new one was read. With `resumable: false` it is asked only once, so the exception never applies.
- No reading of the new rubric comes from an earlier run. Readers must not cache replies either: a stored reply hides an outage, and the run cannot see that.
- On every pair, both orders were answered and no call failed. The receipts show this only for a reader that pays through `ctx.cost` and makes one call per vote.

So a resumed run can refuse here what a run without a break would keep: in each round whose new rubric was already read before the crash, and again on every later resume. The row then says to start again in a new `runDir`. Start with a rubric whose answers can be read, and the case does not come up.

"Learning did not help" does not follow from a run whose rows say that no pair was read under both rubrics. Nothing was compared there. Find out why the rubric in force could not be read, and run again in a new `runDir`.

Only when there is no pair at all does a rubric steer untested; the outcome still decides.

The frozen arm follows the same rules. It reads the same kind of pairs and stops steering on the same evidence, so the two arms differ only in whether the rubric is revised.

That difference includes recovery. A frozen rubric that stops steering normally stays stopped, and its arm ends with the agent it had. The learned arm can replace the rubric and search again. So "learned beats frozen" measures better guidance and the value of recovering together, not better guidance alone. The decision rows show in which rounds each arm searched.

`composite`, the score of stated confidence, is reported beside this and decides nothing here. A reader can order pairs well and score below one that abstains because it overstates how sure it is. `rubricMethod` does optimize that score.

Work is read as its JSON form, on a first run and on a resumed one: a field set to `undefined` is no field. The same attempts therefore give the same pairs, the same rubric and the same agent.

Every decision is a row in `<runDir>/learned-rubric.jsonl`, with the rubric's full text, its digest, the readings before and after, and how many attempts were unusable at each stage. Every rubric score carries that digest in its judge version.

### Controls

Give `controls` pairs whose answer is known by construction. Build one from work whose quality cannot have changed with [`invariantContrast`](../../docs/contrasts.md): the same artifact with another settlement status, or with its process history missing. Add the reverse, weaker work that settled against stronger work that did not. A rubric that fails one is refused, however well settlement happened to predict the outcome.

A control where neither side is better passes when the reader takes no side. Its confidence may move when evidence is missing; its pick may not.

### What the host must do

- Keep `runDir` away from the agents and from both methods: outcomes are stored there, and after a first run the final ones too.
- Pass the `claim` shown above. `compareOptimizationMethods` and `selfImprove` refuse this method without a claim on `new-units`, and a `fixed-roster` claim does not do: only `new-units` refuses a final case from a unit the rubric learned from. Neither can see `familyOf`, so `independentUnit` must name the field it returns.
- Let `question` name the task. The same two calls refuse a final case whose `question` equals that of a train or selection case, whatever its family, tags or split are called. If different tasks get the same question, set `taskKey` to what tells them apart. A reworded question is not recognized.
- Judge the outcome with an instrument the rubric's author does not control. If the independent judge is a model with the same taste as the reader, this loop only makes them agree.
- `readWith` should answer a pair as `judgeWith` would score it. The first is what gets tested and the second is what steers.
