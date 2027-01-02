# Eval surface map: which primitive, when

Start with the [workflow guide](../README.md#choose-a-workflow). The choice turns on what you have to decide and which evidence you already possess.

## The run primitives

Use `runCampaign` for a judged scenario grid and `runEval` for a single surface. Choose a profile matrix when profiles are a comparison axis; `expandProfileAxes` crosses harness, model and, with `efforts`, reasoning effort, and `profileAxisFactors` hands those levels to the matrix analysis. Keep the same scenarios and per-repetition randomness across paired variants. A race can save calls during selection; reserve separate evidence for confirming its winner. [Campaign example](../examples/plan-before-you-spend/) · [Profile matrix and racing](../examples/profile-matrix-report/)

## Several ways of doing one task

`runArms` runs any functions (one agent, a relay, a team, an external command) on the same tasks and seeds as one campaign. `ctx.checkpoint` keeps each version of the work, failed and killed attempts included, and `scoreCheckpoints` judges those versions afterwards, so a new judge reruns no agent. [Retained work](./retained-work.md)

To see what each arm had submitted by every amount it had spent, and one verdict at the budget declared before the run, use `analyzeAnytime` or `agent-eval anytime <runDir>`. It reads failed, killed and running attempts too. [What each arm had to show, and when](./anytime.md)

## Which structure can go

`runHarnessAblation` takes one profile and the components a caller declares removable (a prompt section, a tool, a sub-agent policy, an effort level, a budget), each as a function that returns the profile without it. It runs the full profile, one leave-one-out variant per component and an all-off variant through the profile matrix, on the same scenarios, seed and repetitions. Each component gets `remove`, `keep` or `inconclusive` from `decideStructureRemoval`: the paired score must hold within a declared non-inferiority margin and the paired cost (dollars by default, or tokens or seconds) must drop. Every axis is reported as a removed-minus-full interval, verdicts share a Bonferroni-split error rate by default, and a cost no receipt established is never read as zero. The `factors` it returns feed `analyzeProfileMatrix`. [Preset](../src/campaign/presets/run-harness-ablation.ts) · [Decision](../src/paired-promotion-decision.ts)

A promotion gate can price the candidate too. A `{ kind: 'cost' }` objective in `paretoSignificanceGate` reads each held-out cell's agent cost from its receipt, and `defaultProductionGate({ costPerTask: { maxIncreaseUsd } })` holds a candidate unless the paired interval rules out a larger increase per task. A held-out cell without a recorded cost keeps the candidate from promotion. [Statistical evidence](./statistical-evidence.md#cost-per-task)

## Several agents in one place

For several agents acting in one place, use `playWorld` from `./world`. For one agent working through a budget over weeks, use `runWorldEpisode`. Compare ways of playing with `runArms`, one task per world seed. [Shared worlds](./world.md)

## Search and release

For development search, choose an [optimization method or proposer](./campaign-proposers.md). For a release decision, use the [improvement loop](./trajectory-optimization.md). To compare search methods, equalize their actual resources and measure the surfaces each selected on the same final cases. [Method comparison](../examples/compare-optimization-methods/)

## Claims, evaluator checks, and final evidence

Declare the independent unit before pairing observations. Preserve source identity across renames. Choose [registered experiments](./experiment.md) for admission and decisions, [evaluation integrity](./evaluation-integrity.md) for fresh final evidence and [evaluator construction](./evaluator-construction.md) to assess errors against verified controls. To test a judge against choices people made, checker results or deployed outcomes, pair the works as [outcome contrasts](./contrasts.md). Specify the expected direction when testing an association with future outcomes. An association motivates a causal experiment. [Outcome validity](./outcome-validity.md)

To test a rubric against outcomes you already have, make pairs of past attempts with `contrastsFromAttempts` and compare ways of improving the rubric with `rubricComparison`. No agent runs for this. [Learned rubrics](./learned-rubrics.md)

## Specialist imports

Start with [session intake](./code-agent-intake.md) for existing transcripts, [stages and paths](./stages-and-paths.md) for product-flow measurements, or [multi-turn optimization](./multi-turn-optimization.md) for whole conversations. The [package exports](../package.json) own the full list of entry points.

Import from the root in anything you bundle, such as a Cloudflare Worker: the package has no import-time side effects, so the bundler keeps only what you use. Node loads all of the entry you name, so a process that starts often should import the narrow one, such as `./errors` for the error classes or `./model-identity` for what a model id pins.

## What a campaign result reports: the mean and the spread

Read the distribution and measured coverage alongside the mean. A judge splitting cases between zero and one can have the same mean as a judge giving every case half credit. Check which cases account for the difference and whether both arms measured them. Failure to distinguish two methods leaves equivalence unresolved. [Profile matrix report](../examples/profile-matrix-report/)

## Planning the cell grid without a run directory

Use `buildCellSchedule` to inspect a proposed grid before it has a run directory. Use the campaign planner against the real directory to decide which cached cells will be reused. For case folders, use the [fixture workflow](./eval-fixtures.md). [Planning example](../examples/plan-before-you-spend/)

## Evidence receipts: `attest`

Bind the report to its provenance before signing it. The host owns the signing key and the independent evidence behind its declarations. [Evidence and decisions](./experiment.md#bind-final-measurements-to-execution-evidence)

## Failed cells: receipts and bounded retry

Read the attempt receipt before choosing a retry policy. A transport interruption, a judge failure and a measured bad answer can require different treatment. Retain the original attempt, seed and total spend. Keep missing results separate from observed zeros when interpreting coverage. [Campaign planner and runner](../src/campaign/)

A chat call that receives HTTP 503 with the provider error code `reasoning_budget_exhausted` raises `LlmReasoningBudgetError` immediately at temperature zero (the default). Sampled requests can retry within their configured attempt budget. [Chat client](../src/llm-client.ts)

## Problems the agent reported: claims, checks and agent-failure counts

An agent says that something outside its control blocked a step through agent-interface's `report_problem` tool; the harness binds it to `ctx.reportProblem`, and the cell keeps each report in `agentReport.problems`, through its failure receipt, its cache and its run record. A report is a claim. `problemCheckers` read it against the settled cell: `failureReasonProblemChecker` confirms an environment or credential report when the cell's own dispatch failure reads as the machine's, and a host adds checkers that look in the task's workspace or run its reference check. A report no checker answered stays unverified and never excuses a failure. `campaignProblemAccounting` takes confirmed task and environment defects out of the agent's failure count per dataset, reports the defect rate with a task-clustered interval, and keeps refuted and unverified reports beside the failures they were made on. [Agent problems](../src/campaign/agent-problems.ts)

## What happened in this run?

Use `askTraceQuestions` for your own list of questions about one agent or a team: each answer is computed from a fact or checked by a second reader, and rows compare across runs. For the fixed set of analysts use the [analyst registry](./prime-analyst.md). [Ask questions of a recorded run](./team-questions.md)

## Is this page better than today's?

`agent-eval page-judge` compares a page or an app screen with today's version and a real company's page through blind readers, and with a rubric says what is weak in it: the words, the order of the text, the presses to an answer. The built-in rubric `app` has 49 lines for pages on which people follow work. [Page judge](./page-judge.md)

For retained pictures or texts, [blind pairs](./blind-pairs.md) makes an offline ballot people vote on, and reads each judge against how far those people agree.

## Grade produced state through a judge

Use the host's correctness checker on the state emitted by the actual execution. For a task that promises a saved deliverable, a title, a reported success or evidence of a tool call cannot establish the deliverable’s contents. [Produced state](./produced-state.md) · [Product adapters](./product-eval-adoption.md#product-patterns)

### The in-band body contract

Have the persistence owner emit the saved body with the artifact or proposal event. Grade that version so a later edit in mutable product storage cannot change the evaluation. Verify this at the product boundary by comparing persisted bytes with what the judge received. [Event projection](../src/produced-state.ts)
