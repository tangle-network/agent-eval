# Optimization Methods And Candidate Generators

Choose the search interface according to who selects the next candidate. An upstream optimizer that maintains its own history should own the whole search. A worker or product rule that only suggests edits can supply a proposer to Eval's loop.

## Choose The Entry Point

Use `selfImprove()` to decide whether a selected candidate earns release. Use `compareOptimizationMethods()` to compare the candidates several methods selected under the same evidence and resource allowance. When serving identity is provisional, keep the run exploratory until an independently verified snapshot is available. [Single-method example](../examples/self-improve-optimizer/) · [Method comparison](../examples/compare-optimization-methods/)

## Compose searches over a candidate

When changing one component, judge it in its complete parent configuration. A projection merged back without an edit should reproduce the baseline. Compare staged and joint search when changing components in sequence could miss an interaction. Use the upstream recipe when only the optimizer engine changes. Resolve external state at dispatch using its immutable identity. Keep sealed cases outside callbacks, shared files and previous optimizer state. [Composition contracts](../src/campaign/optimization-method-composition.ts)

## Read An Improvement Result

Read the gate decision and its contributing checks before calling the selected surface an improvement. Selection can find a candidate that subsequently loses on final cases. When receipts are missing, report the known subtotal and identify which calls remain unpriced. [Release decisions](./concepts.md#the-five-release-decisions)

## Bind Cached Measurements To Their Evaluator

Change the dispatch reference when behavior changes outside the surface, including captured configuration. Change the judge revision when the scoring rule changes. A function name cannot distinguish two closures with different behavior. [Cache and resume checks](../tests/campaign/run-campaign.test.ts)

## Adapt A Third-Party Text Optimizer

Keep the upstream package in charge of search and return its selected artifact with the cost of producing it. Preserve failure and restoration status. The host chooses what the optimizer can see through case descriptions and artifact feedback. [Runnable adapter](../examples/adapt-a-text-optimizer/)

### SkyDiscover solution search

Use the fixed-strategy adapter for candidate solutions. A design that also evolves executable search strategies needs its own execution isolation and communication policy. [Python optimizer guides](../clients/python/README.md)

## Compare Complete Methods

Share the baseline, task partitions, judge and resource constraints. Reserve enough budget to score every finalist. Compare paired results per independent source unit, and retain how many executions contributed. A common evaluation ceiling alone does not make actual spending equal. [Comparison example](../examples/compare-optimization-methods/) · [Evaluation integrity](./evaluation-integrity.md)

## Run Airbnb PRISM

Use a dedicated Python environment for the official optimizer. Retain the search ledger if the claim depends on the history of prompts, measurements and spend. [Dependency groups](../clients/python/pyproject.toml) · [Search ledger](./search-ledger.md)

## Install Official GEPA

```sh
cd clients/python
uv sync --frozen --group gepa-release
cd ../..
export OPTIMIZER_PYTHON="$PWD/clients/python/.venv/bin/python"
```

For SkillOpt from source:

```sh
cd clients/python
uv sync --frozen --group skillopt-source
cd ../..
export OPTIMIZER_PYTHON="$PWD/clients/python/.venv/bin/python"
```

## Configure GEPA

Bind the optimizer's caller to the execution owner. Supply a dollar cap when that owner can enforce billed dollars. Keep the serving model and the criteria for accepting a substitution in the experiment identity. [Execution-owner example](../examples/_shared/openai-compatible-owner.ts)

### What the evaluation limit buys

A repeated candidate and case is answered from its first measurement and is not charged. A GEPA round starts only when all of it fits in what its engine run has left: the parent and child on one minibatch, then the child on every selection case. Give each engine run `selection + rounds × (2 × minibatch + selection)` evaluations; a smaller remainder is left unspent and stays with that engine run, whose limit is yours. A search also stops after ten rounds in a row, or one pass over the train cases if that is longer, that measure nothing new. A `best_of_n` run without `max_n` draws at most as many samples as its evaluations could pay for, `maxEvaluations` divided by the train cases, and warns when repeats left some unspent. A parallel recipe scores the seed once, on its first GEPA run's account.

Omni starts its continue stage from every version the explore stages accepted, so a cheaper or faster version that scores a little lower stays in GEPA's Pareto selection. The saved candidate population covers every stage. A case that failed in one stage and was measured in a later one counts with its measured score, so a failure cannot make a worse version win. GEPA scores a failed run zero. Where that zero can change which version is best, the case runs once more on evaluations a finished engine run left over. If it fails again, or none are left, the zero stays, and a warning says how many other versions may be better. A run with a refiner is left out, because its scores belong to the refined text: a case that failed there keeps its zero, and a warning says so. So is a version from an engine that keeps no candidate pool, such as `best_of_n`. When GEPA chose such a version and a rerun lifts a pooled version above the score it was chosen by, the run returns the pooled one. This is GEPA's own rule, applied to the corrected score, and not an improvement. `best_of_n` scores on the train cases and a pool on the selection cases, so the two scores are not comparable: with noisy scores such a swap is right only a little more often than wrong, and it can lose a little when the train cases are the harder ones. A warning gives both scores and the number of cases behind each. Compare the two versions on the same cases before you rely on either.

Read `provenance.warnings` before trusting a winner. It names a stage that could not start a round, unspent evaluations that could have paid for another round, model calls without a usable reply, proposals that were never scored, an unexplained count difference, and a lead that `gepaSelectionEvidence` cannot separate from chance. A graded score needs at least 20 selection cases for that test. A selection case that failed is left out of the test: `excluded` counts them, a warning names the number, and with no case left the verdict is `too-few-cases`. The verdict `behind` means that GEPA's choice scored measurably lower on the cases both ran: it won only on cases the other version has no score for. When it is behind the baseline, the run returns the baseline as `winnerSurface`. The search ledger selects the baseline too, and the saved population still names GEPA's choice. A resumed run judges by the measurements of all its attempts. Find out why those baseline cases fail, then run again. More selection cases or `reps` settle a lead within noise. A model callback that returns an unreadable reply or cost receipt, or whose first reply comes from another model, stops the run at that reply.

### Metered agent CLI engines

Budget an aggregate evaluation for every train case it scores. A budget exhausted partway through can register an unusable candidate score. Allow for the CLI's multiple model calls and keep credentials out of persisted engine settings. [Engine setup and compatibility](../clients/python/README.md#gepa)

## Show each component its own evidence

When a candidate has several components, such as the prompts of a graph's nodes, say which part of the run each one produced. Otherwise every component is revised from the whole run. Return `ComponentEvidence` from `describeArtifact`:

```ts
describeArtifact: (run) => ({
  kind: 'component-evidence',
  components: { router: run.nodes.router, planner: run.nodes.planner },
  shared: run.answer,
})
```

GEPA shows a component its own entry and `shared`. Other external optimizers receive `info.componentEvidence`. A search scoped to some components gets only theirs. Leave a component undefined when the run never reached it. A name the complete candidate does not have is refused as a misspelling, so put evidence about anything else in `shared`. [Behavior](../tests/campaign/component-evidence.integration.test.ts)

## Runtime controls

Set limits at the layer that incurs the work. A process timeout, model-call ceiling and campaign dispatch shutdown deadline protect different resources. Include retries and in-flight settlements when reconciling spend. Qualify results against the model actually served.

## Install Official SkillOpt

Use the locked source group and its interpreter. Select the upstream CLI directly when the experiment needs a provider backend outside the adapter. [SkillOpt setup](../clients/python/README.md#skillopt)

## Use Official DSPy Optimizers

Keep program and optimizer state in DSPy and supply rubric feedback through its metric. Use a separate environment for incompatible optimizer dependencies. [DSPy setup](../clients/python/README.md#dspy)

## Resume A Compatible Run

Give concurrent comparisons separate run directories. Verify what the upstream method actually restored before counting resumed work or comparing budgets. [Adapter guides](../clients/python/README.md)

A GEPA run with one `gepa` engine can be resumed. Its key covers the recipe, the evaluation limit, the seed, the baseline, the content of every train and selection scenario, `reps`, the dispatch reference, `evaluationId`, and the exact bridge and GEPA source. Change any of these and the same call starts a new run. Judges are functions, so they count only through `evaluationId`: change it when a judge, its model or its scoring changes, or the run goes on with scores from the old judge.

**Upgrading this package starts a new paid run.** A run saved by version 4.0.0 or older is never resumed. `resume: 'if-compatible'` pays for the whole search again, up to the full `maxEvaluations` and the optimizer's model budget. `resume: 'required'` fails instead and spends nothing on the search. Finish a run you want to keep with the version that started it.

A run is finished when it returns a result. The same call then returns that result and measures nothing, also when evaluations are left or its search ledger still has to be written. To search on, raise `maxEvaluations`, which starts a new run. Run one process per run: a result is refused when another process measured for the same run meanwhile.

An outage of the reflection model does not finish a run. When every model call failed in three rounds in a row, the search stops, and the same call goes on from there once the model answers. Until then the method's result carries `provenance.unfinished`, and with `finalEvidence` `compareOptimizationMethods` refuses it before the final cases are used. Without `finalEvidence` the comparison goes on with the best version so far, so check that field before you rely on its place. The search ledger is written when the run is finished. Under `searchHistoryPolicy: 'require-complete'` the comparison reports the missing receipt instead.

A run that ended because its evaluations or its model budget were spent, or because it reached `stopAtScore`, is finished however many calls failed on the way. One failed round makes up to eight model requests, because GEPA tries again, so an outage is recognized only when `maxRequests` leaves about 24. **Most timeouts finish the run too:** a call that timed out usually has no known usage, and the next attempt could not keep to the model budget. A warning then says so, and raising `maxEvaluations` starts a new run. Failed calls are seen only with `optimizer`.

A search ledger holds one search. A call whose ledger file belongs to another run is refused before it spends anything: give it another `searchLedger.path` or run directory.

## Write A Custom Candidate Generator

Use a proposer for bounded edits, explicit parameter combinations or candidates supplied by a worker. A label and rationale make a surprising selection easier to investigate. Version any custom attribution format at the consumer that interprets it. [Search options](../src/campaign/presets/run-optimization.ts)

### Choose The Parent

Choose the current winner for local refinement. Choose a frontier policy when candidates with different quality or resource tradeoffs should survive. Report which objectives and constraints determined that choice. [Search ledger](./search-ledger.md)

### Use Several Proposal Methods In One Search

Use one shared search to study how proposal methods contribute to its outcome. Compare independently budgeted methods on sealed cases when the question is which method wins on its own.

## Data And Cost Rules

Keep optimizer-visible train and selection evidence separate from final cases, including across related campaigns. Retain missing costs as gaps and charge caller-owned work as well as measured dispatches. A result's comparison budget should cover proposal, selection and confirmation.

### Creative artifacts in GEPA reflection

Preserve the original media and measurement evidence when the optimizer needs to distinguish visual alternatives. A text summary alone can erase the feature that drove the choice. [Retained-artifact proof](../scripts/creative-matrix-proof.ts)
