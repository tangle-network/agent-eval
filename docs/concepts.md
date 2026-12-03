# Concepts

`agent-eval` records agent runs, scores their outputs, compares variants, and applies caller-defined release rules.

An agent can claim success while a build, browser flow, or integration fails.
Required source evidence can also be missing.
This package lets code, model judges, and human feedback check those outcomes through the same run format.

## The top-level functions

Start with `defineAgentEval()` from `/contract` for one agent, judge, case set, and baseline surface.
Its `evaluate()` method returns campaign measurements.
Its `improve()` method searches and returns a final comparison with a release decision.
Use `selfImprove()` directly when you do not need shared configuration.

Use `analyzeRuns()` from `/contract` for existing `RunRecord[]` evidence.
[The README workflows](../README.md#choose-a-workflow) link to runnable examples.
[The surface map](./eval-surface-map.md) lists lower-level execution and analysis APIs.

Root `Scenario`, `JudgeScore`, and `GateDecision` use the same definitions as `/contract` and `/campaign`.
The product-judging shapes have explicit root names: `ProductScenario` and `DimensionJudgeScore`.
The separate `HeldOutGate` class returns `HeldOutGateDecision` over `RunRecord` comparisons.

### The five release decisions

`selfImprove()` returns a `gateDecision` from the campaign `GateDecision` union.
Keep its five values distinct because they require different actions.

| Decision | What it means | What to do next |
|---|---|---|
| `ship` | All required configured checks support release. | Review the evidence and release the candidate. |
| `hold` | The gate does not justify release. A required check can fail or lack sufficient evidence. | Inspect the contributions to distinguish regression from an unresolved comparison. |
| `need_more_work` | The gate reports that more work or evidence is required. | Address the reported gap before another decision. |
| `model_ceiling` | Reserved for a caller-supplied gate that attributes the limit to the model. | Handle it; no gate in this package emits it. |
| `arch_ceiling` | Reserved for a caller-supplied gate that attributes the limit to the architecture. | Handle it; no gate in this package emits it. |

Handle all five values when accepting caller-supplied gates.

Read the contributing checks before interpreting a refused release.
An unresolved comparison does not establish that the candidate is worse.
Absent optional checks remain `not_evaluated`, including when the required checks support `ship`.

When gates are composed, `ship` requires every gate to ship.
Otherwise the strongest hold wins, in this order: `arch_ceiling`, `model_ceiling`, `hold`, `need_more_work`.

`analyzeRuns()` returns an `InsightReport`; `selfImprove()` includes one in its result.
The report includes score distributions, cost, and recommendations.
Paired lift, failure clusters, contamination checks, and outcome associations require their corresponding inputs.
[`insight-report.md`](./insight-report.md) defines every field.

## Package Boundary

`agent-runtime` and `agent-knowledge` may import `agent-eval`.
`agent-eval` must not import either package.

Run records, scenarios, judge scores, statistics, and release decisions belong here because they work without an agent runtime.
Agent sessions, worker coordination, sandbox execution, and runtime-specific profiles belong in `agent-runtime`.

## Product integration scenarios

`runSandboxScenario()` from `@tangle-network/agent-eval/campaign` runs a
`HarnessScenario`: setup, named steps, expectations and a time budget.
The product supplies transport callbacks and keeps its SDK, credentials and
resource authorization. Steps receive one scope for measurement, assertions,
condition polling and retirement registration. Register retirement immediately
after allocation; callbacks use the scope signal for workload cancellation.
Retirements run in reverse order even after setup or workload failure, and a
failed retirement remains a failed assertion in the report.

Use `scope.resource({ name, create, ready, retire, onCreate })` to measure acquisition,
register retirement before readiness, and retain the allocated resource when readiness fails.
A step marked `advisory` retains its failure timing while required expectations still gate
the report. Unmarked steps and all setup/cleanup measurements remain required.

Expectations accept the existing assertion objects or `[name, passed, details?]` tuples.
Both produce the same named assertion report; details retain expected/actual/message fields.

Use `scope.skip(name, message, metadata?)` for an unavailable precondition. It ends
work, retains a named skip assertion and reason, and still runs every retirement.
A failed retirement remains a failure; an unavailable check is never a measured pass.

Pass the product's existing `measure` adapter to retain its server timing
ledgers. A poll returns `undefined` when its budget expires; the scenario must
assert the condition when exhaustion is a failure. The scope's budget signal
is cooperative: callbacks must pass it through to their transport. Campaigns
remain the owner of scenario scheduling, retries, artifacts and run reports.

## Measuring a complete profile

Use the profile improvement functions from `/contract` when a host owns immutable agent-profile snapshots.
`sealAgentProfileImprovementExperiment()` freezes the exact baseline, candidate diff, held-out tasks, model, limits, and policy.
`runAgentProfileImprovementExperiment()` asks the host to execute every frozen baseline/candidate cell and requires one complete receipt per execution by default.
An explicit `allowIncomplete: true` accepts Interface's profile-only recorded receipts with nullable unavailable accounting facts. The same scheduler and CostLedger retain every paired receipt and conserve uncertain reservations. Its incomplete result has `status: 'incomplete'`, `decision: 'hold'`, missing-fact reasons and a null measurement cost. It cannot become a measured comparison, proposal or activation. Existing complete receipt and result types remain unchanged.

A profile experiment normally freezes one task model for both arms. Opt in to `modelBinding.kind: 'profile-default'` to treat an exact static profile model change; each arm binds authored hints and its resolved model/snapshot. Interface's `agentProfileImprovementExpectedModel()` is the shared policy interpretation used by schema and Eval. `task.model` must still equal the baseline binding, and every actual receipt must match its arm. The source-owning executor supplies the actual profile to this helper and independently observes the resolved identity. Dynamic, fallback and ambiguous routes refuse; a proposed model string alone is not observed execution evidence.
`measuredComparisonFromAgentProfileImprovementExperiment()` recomputes scores, uncertainty, cost, latency, and the release decision from those receipts.
`RunTokenUsage.tokensKnown: false` marks incomplete provider usage; its counts are known subtotals, and token-efficiency ratios stay absent.
Live and resumed campaign cells derive failed-call accounting from their agent receipts, independently of served-model identity.
A failed call with a complete usage receipt retains its measured tokens and cost, including an explicit zero, even when no served model was reported.
A failed cell without agent receipts carries unknown usage and uncaptured cost; profile matrices consume this same cell evidence without reinterpreting accounting from model names.
A call that cannot spend (a local retrieval, an in-process search) declares it before it runs: `ctx.cost.runPaidCall` with `maximumCharge: { externallyEnforcedMaximumUsd: 0 }` and a receipt of zero tokens and `actualCostUsd: 0`; the ledger keeps the declaration as `declaredFree: true`, and its cell reports an observed $0.
`expectUsage` and the loop provenance verdict count a call as work when it reports tokens, or a positive charge, or it was declared free and settled without error at $0, so such a cell passes `expectUsage: 'assert'`.
A cell with no agent call, or only zero-token calls that report $0 without that declaration, is a stub: a model call through a provider that drops usage reports exactly that, so a reported $0 is not evidence.
`assertRealBackend` reads run records, which carry no declaration, and judges them by tokens alone.
The OTLP run-record readers also set this flag when reconciled model-call input or output coverage is incomplete or a call explicitly reports unknown usage. Existing parent-aggregate inheritance still applies to unflagged calls. A failed call remains counted and measured zero remains zero. An explicit unknown-call marker remains incomplete when a parent aggregate supplies numbers; reasoning-only output remains a subtotal.

This API never activates a candidate or runs an agent itself.
The host owns authorization, billing, task isolation, profile materialization, execution, and durable evidence.
The portable profile contract accepts prompt and skill changes.
A host needs an adapter for exact state before measuring tools, MCP servers, hooks, subagents, or external knowledge.

## Main Objects

| Thing | What it is | One-line example |
|---|---|---|
| **Judge** | A function that scores one piece of output. | "Did this scaffold implement async fetching?" |
| **Rubric** | The recipe a judge uses: what to score on, with what weights. | "Score on buyer_quality (0.5), voice (0.3), signal (0.2)." |
| **Verifier** | A pipeline of judges run in order, with dependencies. | "install → typecheck → build → semantic" |
| **Feedback trajectory** | A multi-shot record of attempts, approvals, rejections, edits, metrics, and policy outcomes. | "draft → user rejects → revised draft → approved → measured" |

Traces, datasets, optimization, statistics, and reports build on these objects.
Scorers that retain evidence separately can return its content-addressed references in `JudgeScore.artifacts`.
The campaign carries those references into the search ledger for the attempt it scored.

## Release check results

Every entry in `GateResult.contributingGates` has a `status` of `pass`, `fail`, or `not_evaluated`.
`pass` and `fail` mean the check ran with sufficient input.
`not_evaluated` means the check was unconfigured or lacked required input or evidence.
`defaultProductionGate` always requires held-out significance.
Its other checks are optional until their input is configured or their name is included in `requiredChecks`.
A required check with missing or insufficient evidence remains `not_evaluated` and holds the release decision.
An absent optional check records `not_evaluated` and never appears as a successful check.
Run history is shared input only.
Enable reward-hacking and canary monitoring independently with `rewardHacking` and `canary`.

`selfImprove()` uses `defaultProductionGate()` unless you pass a custom `gate`.
The optional `paretoSignificanceGate()` applies each objective's regression floor to its deciding confidence interval.
Its confidence level applies per objective; the gate does not adjust for multiple objectives or repeated comparisons.
It pairs execution cells directly; custom gates must apply any grouping required by a claim.
For detected binary outcomes, that interval accounts for uncertainty even when every observed pair agrees.
At 95% confidence, 20 matching all-positive binary pairs leave approximately 16 percentage points of uncertainty in either direction.
A declared five-point regression tolerance therefore holds that candidate; 100 matching pairs narrow the interval enough to clear that floor.
Another objective must still show a significant gain before promotion.
An axis labeled `regressed` has not cleared its configured floor.
Its interval can permit a regression without demonstrating one.
An interval with zero width or non-finite bounds produces an `indeterminate` axis verdict and a `not_evaluated` check.
If no other axis breaches its regression floor, the gate returns `need_more_work`.
This includes undeclared all-zero outcomes, whose binary scale cannot be inferred, and continuous observations with constant paired differences.
Additional identical observations do not resolve an unknown outcome scale or a collapsed bootstrap interval.
Consumers with custom policies must handle `indeterminate` as unresolved evidence.

Set an objective's `binaryScale: 1` for known `{0, 1}` observations, including all-zero error indicators.
Use `binaryScale: 100` for `{0, 100}` observations; its default regression tolerance is 5.
The shared `decidePairedPromotion()` function accepts the same declaration.
The scale must be positive and finite, and every paired cell score must be zero or that scale.
Declared binary outcomes use the risk-difference mean and reject `statistic: 'median'`.
The declaration identifies the outcome support; it does not reduce sample requirements or supply missing observations.

When the thing being evaluated is an agent that should keep working, use
[`runAgentControlLoop`](./control-runtime.md). It turns validators into a
runtime loop: observe typed state, validate it, decide the next action, act,
and repeat until the task passes, blocks, times out, spends too much, or stops
making progress.

When normal agent usage should become reusable training or eval data, use
[`FeedbackTrajectory`](./feedback-trajectories.md). It captures approvals,
rejections, edits, option choices, metrics, and policy blocks as portable data
that can seed memory, replay scenarios, and optimization.

## Terms

| Term | Plain English |
|---|---|
| **Artifact** | The thing being judged. Often a workdir of files, sometimes a string of text. |
| **Snapshot** | A frozen view of an artifact (every file path → content). This is the input the judge reads. |
| **Harness** | A description of *how to run* the artifact: setup command, test command, working dir, timeout. |
| **Sandbox driver** | Executes commands inside the harness, using a local subprocess or remote container. |
| **Layer** | One stage of a verifier pipeline (install, typecheck, build, semantic, …). |
| **Finding** | A specific issue a judge found: file, line, severity, message. |
| **Trace store** | The append-only log of every span/event during a run. Replay = read this back. |
| **Composite score** | An aggregate on the judge's declared scale. Gates must use thresholds on that scale. |
| **Rubric version** | A stable hash of the rubric. Comparing revisions requires calibration against shared independent labels. |

### Running an evaluation

| Term | Plain English |
|---|---|
| **Case** (`Scenario`) | One task the agent must do. Variants can share an independent source unit. |
| **Surface** | The value being changed: a prompt, a skill, or a serialized configuration. |
| **Dispatch** | The function that runs your agent on one case and returns the artifact. |
| **Campaign** | One complete pass of every case, executed, scored, and cached under a run directory. |
| **Cell** | One (case × replicate) of a campaign. With caching enabled, matching completed cells can be reused. |
| **Receipt** | A settled call record with cost, token usage, and flags for unknown measurements. |
| **Cost ledger** | The spend account receipts are written to. A capped ledger refuses a call that would exceed the cap. |
| **Provenance** | Where a number came from: the package version, the source revision, the run identity, the exact attempt. |
| **`RunRecord`** | The analysis-time projection of one run: who ran, on what, with which seed, at what cost, and what it scored. |

### Read provider usage

Use the public `extractUsage` reader for retained provider response bodies.
It preserves reported cache reads and writes, including Router prompt details and `prompt_cache` fields.
An explicit cache zero remains zero; an absent cache component remains omitted.
The reader does not establish complete physical-call coverage or authoritative billing.
Keep raw usage and its source identity beside the projection.

### Improving a surface

| Term | Plain English |
|---|---|
| **Optimizer** | Any procedure that writes candidate surfaces and picks one. |
| **GEPA** | An open-source optimizer that mutates text using reflection over failures. It searches; this package executes and scores. |
| **SkillOpt** | Microsoft's skill optimizer. Same division of labour. |
| **Engine** | One named search procedure inside GEPA. |
| **Recipe** | How several engines are composed: in order, adaptively, best-of, or by vote. |
| **Train cases** | Evidence the optimizer reads to write candidates. |
| **Selection cases** | Evidence the optimizer reads to choose among its candidates. |
| **Final cases** | Held back from the optimizer entirely. They produce the reported lift. |
| **Rollout** | One conversation between the candidate agent and a simulated user, scored by a code check of its outcome. See [multi-turn optimization](./multi-turn-optimization.md). |
| **pass^k** | Success in all k repeats of a case. Reported beside mean success, which hides a case that passes on some seeds only. |

Keep scenario identifiers disjoint across the three partitions.
For new-unit claims or fresh final evidence, also keep source units separate between development and final cases.
Fixed-roster development can share sources while retaining independent-unit counts in its reports.
Renamed variants from one incident can leak information across splits.
A final comparison supports only the declared population and measured conditions.

### Proving a result

| Term | Meaning |
|---|---|
| **Claim** | The intended use, population, sampling frame, independent unit, generalization target, and optional minimum useful effect. |
| **Independent unit** | The source task, incident, or family that contributes one independent observation to an inference. |
| **Experiment** | Arms, admission, estimand, interval, and decision rules declared before results are inspected. |
| **Seal** | A digest binding the experiment's rules and claim to the executed specification. |
| **Estimand** | The quantity being estimated, such as the mean difference across independent task families. |
| **Funnel** | Counts of input rows, exclusions at each stage, and retained evidence. |
| **Final-evidence reservation** | A durable claim on source units before search; exposure records the evaluated candidates before dispatch. |
| **Verification strategy** | A method of checking a result, with documented assumptions and failure modes. |
| **Certification** | The checker identity, strategy, unverified assumptions, and evidence associated with a verdict. |
| **Analyst** | A function that reads recorded evidence and returns cited findings. |

Use `defineEvaluationClaim()` from `/experiment` to declare what a result can describe.
Pass it as the top-level `claim` when improving a surface or comparing optimization methods.
`fixed-roster` concerns the listed units; `new-units` attempts to generalize to further units from the declared population.
A declared sampling frame does not itself establish representative sampling.

Count repetitions separately from independent units.
For example, 100 retries of one incident produce 100 observations and one independent incident.
Campaign aggregate `n` describes its observed scores.
The default improvement gate and method comparisons retain their independent-unit and paired-cell counts.

Set `minimumEffect` when the decision concerns a practically useful change.
Development and absolute-rate claims can omit it.
Sealed power checks assess the declared effect.
A design that detects only much larger effects cannot pass that adequacy check.
Inference also needs the interval and clustering rule to match the claim.

Unit-aware comparison does not require a final-evidence ledger.
For fresh confirmation, add `finalEvidence: { ledger, requestId, evaluatorDigest }` alongside the top-level `claim`.
This reserves final units before search.
Use one durable ledger across related campaigns and stable source identities across renamed variants.
Exposure remains recorded if measurement fails or the process stops.
The host enforces access isolation; the ledger cannot inspect reads outside this workflow.

See [evaluation integrity](./evaluation-integrity.md) for claims, final evidence, and evaluator admission.
[Registered experiments](./experiment.md) describes seals, decision rules, and refusal artifacts.

## The feedback trajectory loop

Normal review activity can provide labels without a separate labeling interface:

```text
agent proposes -> user approves/rejects/edits/selects -> agent revises -> outcome is measured
```

`FeedbackTrajectory` is the portable record of that loop. Browser agents can
store task outcomes, coding agents can store patch review plus test results,
and research agents can store reviewer corrections. The domain changes; the
shape stays the same.

Those trajectories can be converted into preference memory, `DatasetScenario`
rows, optimizer rows, and held-out examples for overfit checks.

## Code Generator Eval

Generated-code evaluations can score the agent session, the build, and the running application.
Each layer detects different failures:

```
L0  builder        Did the agent's session itself work?
                   (Did it produce an artifact at all?)
                              │
                              ▼
L1  app-build      Does the artifact build / typecheck / test?
                   (Static signal, ground-truth gate.)
                              │
                              ▼
L2  app-runtime    Does the artifact actually run end-to-end?
                   (Dynamic signal: requires a runnable application.)
```

`BuilderSession` coordinates these checks.
It opens at `startChat`, runs the build at `ship`, and runs the application check at `runAppScenario`.
Each layer emits a trace span.
`scoreProject` reports each layer's score and whether the required measurements are complete.

- L0: The agent crashed during generation and left an incomplete artifact.
- L1: Files exist but do not typecheck or build.
- L2: Code compiles but behaves incorrectly when executed.

## How rubrics work

A rubric describes:

1. **Dimensions**: the axes you score on (e.g. `buyer_quality`, `voice`, `signal`).
2. **Weights**: how to combine dimensions into a composite (`0.5 * buyer_quality + 0.3 * voice + 0.2 * signal`).
3. **Failure modes**: named patterns the judge looks for ("ai-cadence", "vague-claim").
4. **Wins**: named positive patterns ("specific-component", "earned-detail").
5. **System prompt**: what to tell the judging LLM about the persona and the task.

Built-in rubrics ship in `src/wire/rubrics.ts`, including `anti-slop` for technical-buyer voice.
You can also pass the same rubric shape inline at the call site.

A rubric is plain data.
Its digest and encoding scheme identify the `rubricVersion`.
Changing the rubric starts a new comparison series.
Evaluate rubric revisions against independent labels before combining their scores.

## How verifiers work

When you have a multi-step pipeline (install → typecheck → build → lint → semantic), use `MultiLayerVerifier`:

```ts
const verifier = new MultiLayerVerifier([
  installLayer, // runs `pnpm install`
  typecheckLayer, // runs `tsc --noEmit`, depends on install
  buildLayer, // runs `pnpm build`, depends on typecheck
  semanticLayer, // LLM judge, weight 3, depends on build
])

const report = await verifier.run({ env })
report.allPass // every layer passed and the task measurement is complete
report.taskScore // complete task score, or undefined
report.blendedScore // diagnostic weighted aggregate, possibly partial
report.layers // per-layer status, findings, duration
```

`env` carries the sandbox driver, the working directory, and the harness commands each layer runs.

Use `taskScore` when creating task labels or training data.
A complete scoring panel needs at least one valid score from a positive-weight layer.
Positive-weight layers that error, time out, or skip leave `taskScore` undefined.
Passing layers can omit a numeric score.
A failed layer contributes only when `failContributesToScore` is enabled and it supplies a valid score.
Zero-weight layers can still fail `allPass` without removing `taskScore`.
Use `blendedScore` only to inspect the measurements that did complete.

Two rules that will save you bugs:

1. Run build checks and structural assertions.
   They detect different failures.
2. Preserve a failed build as a deterministic release failure.
   A semantic score cannot override it.

## Judge calibration

Compare a judge with independent labels and other judges before using its scores for decisions:

1. **Does it agree with humans?** `calibrateJudge(golden, candidate)` reports Pearson, MAE, integer-rounded κ, and the five largest errors on matched item IDs.
2. **Does it agree with other judges?**
   `continuousAgreement()` and `calibrateJudgeContinuous()` report agreement and bootstrap intervals on continuous scores.

Each statistic answers a different question:

| Statistic | What it answers | What it misses |
|---|---|---|
| Pearson | Do the two raters move together? | Constant offset and constant scaling |
| Spearman | Do they rank the same way? | The size of any gap |
| MAE (mean absolute error) | How far apart are they, on average? | Whether the gap is systematic |
| κ (Cohen's kappa) | Do they agree more than chance? | Everything below the rounding step |
| ICC(2,1) | Do raters agree in absolute score under its variance model? | Shared errors against the intended outcome |

Use two flavours of κ for one reason.
`calibrateJudge` rounds each score to an integer first.
For a fine-grained judge that throws information away: 0.78 and 0.81 both round to 1 and look perfectly agreed.
Use `calibrateJudgeContinuous`, or `continuousAgreement` for two or more raters, when the scores are continuous.

ICC(2,1) catches a bias Pearson cannot see.
If judge B always scores twice judge A, the two move together perfectly and Pearson stays near 1, while ICC drops.
That drop is the signal.

ICC and continuous weighted κ have percentile bootstrap intervals, with `ciLevel: 0.95` by default.
Pearson, Spearman, and MAE are point estimates in these reports.

Import calibration and bias functions from `/meta-eval`.

### Gate only on a calibrated judge

A judge that passes or blocks anything (a model judge or a deterministic grader) needs measured agreement with the person it stands in for.
The `/meta-eval` gate contract (also exported from the package root) provides it:

1. **Register the owner's verdicts.** `registerCalibrationSet({ judgeId, owner, examples })` validates labelled items; every verdict names who gave it, when, and the record it came from (`source`).
   `addCalibrationVerdicts(set, verdicts)` joins verdicts as the owner gives them: rerunning the same source changes nothing, and a later verdict on an item replaces an earlier one.
2. **Measure agreement.** Replay the judge on the set, once or several times, and pass its decisions to `measureJudgeAgreement(set, runs, { judgeId, judgeModel, rubricVersion, measuredAt })`.
   It reports accuracy over runs, Cohen's κ for the pass/fail pair (null when one side used a single verdict), the confusion table, an exact 95% interval over examples, variance between runs and between a run's samples, and every disagreement.
3. **Decide whether it may gate.** `judgeGateDecision({ judgeId, judgeModel, rubricVersion, agreement, asOf, history })` refuses with named reasons when the judge was never measured, was measured on another model or rubric, has fewer judged examples than the policy requires (by default 10, and at least one of each verdict), has a report older than 30 days, falls below 90% accuracy or κ 0.6, or has an alarmed drift history.
   `assertJudgeMayGate(decision)` throws `JudgeGateRefusedError`; a refused judge's verdict is advisory.
   A judge that only blocks, such as a copy or policy check that never passes work on its own, takes `policy: { decides: 'veto' }`: owners reject for reasons it does not cover, so it is held instead to its false-fail rate on owner passes (at most 10%, over at least 10 owner passes), and its catch rate is reported.
4. **Record drift.** `snapshotFromJudgeAgreement(agreement, { decides })` stores accuracy (for a veto judge, the share of owner passes it let through) as `sentinelPassRate` and κ as `calibrationKappa` in the judge sentinel, so each calibration run appends one snapshot and `judgeSentinelReport` alarms on decay, a silent model change or staleness.

| Probe | Input | Observation |
|---|---|---|
| `positionalBias()` | The same items judged with their presentation order swapped. | Mean paired score difference by position. |
| `verbosityBias()` | Output lengths and judge scores. | Correlation between length and score. |
| `selfPreference()` | Scores grouped by whether judge and output share a model family. | Difference between the group means. |

These probes are descriptive diagnostics.
Length and family groups can also differ in task quality; an observed association alone does not isolate bias.
Inspect sample counts before interpreting a diagnostic, especially `n: 0`.

Use `auditEvaluator()` for admission against predeclared false-acceptance and false-rejection limits.
Its observation records distinguish fresh controls, development exposure, and unknown judgments.
It counts source families rather than repeated variants and reports simultaneous exact bounds for both error rates.
The host must enforce independent authorship and control access.

Use `rubricPredictiveValidity()` to compare rubric scores with declared deployment outcomes.
Specify whether each outcome should increase or decrease.
The report preserves signed associations, direction-aligned associations, and exclusions.
An `inverse` association is a reason to investigate; it does not prove that reversing a rubric will improve behavior.
See [outcome validity](./outcome-validity.md).

## Trace Model

Instrumented execution writes structured spans into a `TraceStore`.
A builder run can have this tree:

```
builder-session                 [span]
├── chat-turn                   [span]
├── ship                        [span]
│   ├── harness.install         [span]
│   ├── harness.typecheck       [span]
│   └── harness.build           [span]
└── app-runtime                 [span]
    └── scenario.run            [span]
```

Recorded spans preserve their identifiers and relationships.
Trace inspection reads this evidence; executable replay separately reruns recorded operations.
OTLP export sends spans to distributed tracing systems.

You usually should not build this tree by hand. Product runtimes,
`runAgentControlLoop`, harnesses, and verifiers should emit it while they run.
Use traces when debugging a flaky run, building replay data, or explaining a
release decision.

## Where to go next

- **Choosing a candidate-generation method?** Read [campaign-proposers.md](./campaign-proposers.md) for the available methods, their inputs, and runnable composition examples.
- **Choosing a `run*` function or grading produced state?** Read [eval-surface-map.md](./eval-surface-map.md) for a use-case table and complete grading composition.
- **Need the feature map?** Read [feature-guide.md](./feature-guide.md) for integration patterns and operational limits.
- **Scoring a string from another language?** Read [wire-protocol.md](./wire-protocol.md) for the HTTP/RPC interface.
- **Diagnosing failures across a batch of runs?** Read [trace-analysis.md](./trace-analysis.md) for the recursive DSPy-RLM analyst and the public benchmark it's calibrated against.
- **Stating what a finding holds for?** Read [finding-layers.md](./finding-layers.md) for layers, scope, lineage, promotion and the findings ledger.
- **Building a driver and worker loop?** Read [control-runtime.md](./control-runtime.md) for coding, browser, computer-use, and research patterns.
- **Turning review feedback into reusable data?** Read [feedback-trajectories.md](./feedback-trajectories.md) for dataset, optimization, and preference-memory examples.
- **Building a code-generator eval?** → Start with `BuilderSession`, `SandboxHarness`, and `MultiLayerVerifier`.
- **Multi-layer verifier?** → Use [control-runtime.md](./control-runtime.md) and `MultiLayerVerifier` for ordered gates with dependencies.
- **Adding a new judge or rubric?** → `src/wire/rubrics.ts` for the cross-language path; `src/anti-slop.ts` and `src/judges.ts` for the in-process path.
- **Registering an experiment before the data arrives?** Read [experiment.md](./experiment.md) for the rule AST, the seal, the funnel, and the refusals.
- **Certifying a result with no answer key?** Read [verification-strategies.md](./verification-strategies.md) for the ten-member family and the blind two-arm protocol.
- **Reading a verdict someone else produced?** Read [verdicts.md](./verdicts.md) for what `certification` carries and what an absent one means.
- **Grading a finding by executing its repair?** Read [trace-repair-grader.md](./trace-repair-grader.md), and [trajectory-replay.md](./trajectory-replay.md) for re-executing a recorded failure.
- **Checking package ownership?** Read [charter.md](./charter.md) for the implemented foundations and host responsibilities.

## Independent sample statistics

The root export owns `summarizeSample`, `sampleMedian`, and `welchsTTest`.
`summarizeSample` reports finite sample facts, interpolated quartiles and a seeded median-bootstrap spread.
An empty sample returns `null`; a zero mean leaves relative dispersion (`cv`) unavailable.
Fewer than three observations retain a null `medianInterval`, not a confidence interval fabricated from the observed range.
The bootstrap interval describes the observed sample, not a significance test or generalization guarantee.
Confidence and resample count are explicit, and nonfinite input is refused.
Stability labels and decisions remain consumer policy.

`welchsTTest(a,b)` compares independent samples with positive direction meaning B minus A.
Its existing `status: 'ok'` result includes means, difference, standard error, t statistic, fractional degrees of freedom, two-sided p-value, effect size and 95% interval.
Too few samples or zero within-group variance retains the existing `insufficient-sample` or `zero-variance` status, observed means and difference, NaN inferential fields and a null interval.
An unavailable test is not evidence that the groups are equivalent.
Use the existing `cohensD` alongside it; an undefined standardized effect stays null.

The root also exports contingency-table inference, normal and Student-t tails, and centered linear-regression slope inference.
`twoByTwoPValue` chooses Fisher exact inference for sparse expected counts and the Pearson chi-squared tail otherwise.
A regression with insufficient residual degrees of freedom or constant x retains a null slope p-value.
These primitives do not choose product acceptance thresholds or authorize release.

### Matrix cost units

`measureCampaignCost` from `/campaign` reads Sandbox's live pricing endpoint and
Z.AI's published coding-plan credit calculation at execution time. Pass observed
Router `routerUsd` (including a measured zero), the actual sandbox resource size
and elapsed seconds, and seat model plus known raw usage. `inputTokens` includes
`cachedTokens`; cached usage must be explicit, even when zero. Attach its result
as `costBreakdown` on the existing `ctx.cost.runPaidCall` receipt. Keep
`actualCostUsd` equal to the observed Router charge, or `costUnknown: true` when
that charge is unavailable. The receipt validates that these observations agree.

The ledger summary and campaign cell retain Router USD, additional sandbox USD
and standard model credits separately, with live source URLs, fetch times,
hashes and the rates actually used. Existing `costUsd` stays the provider USD
subtotal and its ceiling retains its existing meaning; it is not an all-in total.
Sandbox seconds are supplied by the execution owner, not assumed from judge time.
Seat credits are estimates before off-peak discounts and MCP charges, not billed
credits or amortized seat USD. A changed/unreadable live rate source yields an
uncaptured component. Unknown cached usage cannot produce a credit estimate.
Mixed legacy receipts and pending calls keep the split unknown; legacy results
without a split remain unchanged. Do not add component values across units.

The retained-artifact integration command is
`node --import tsx scripts/creative-matrix-proof.ts manifest.json output-dir python`.
Its manifest names three or more real PNG paths, their SHA-256 hashes, source
measurements and higher-is-better objective maps. An optional `receipt` with
`receiptSource` replays already-settled raw seat usage into a persisted campaign
cell. No model or image requests are made. The command runs the official GEPA
baseline frontier and builds its actual multimodal reflection prompt; it checks
that every objective and image survives. It proves transport, not creative gain.
