# Eval surface map: which primitive, when

Start with the [workflow guide](../README.md#choose-a-workflow). The choice turns on what you have to decide and which evidence you already possess.

## The run primitives

Use `runCampaign` for a judged scenario grid and `runEval` for a single surface. Choose a profile matrix when profiles are a comparison axis. Keep the same scenarios and per-repetition randomness across paired variants. A race can save calls during selection; reserve separate evidence for confirming its winner. [Campaign example](../examples/plan-before-you-spend/) · [Profile matrix and racing](../examples/profile-matrix-report/)

For development search, choose an [optimization method or proposer](./campaign-proposers.md). For a release decision, use the [improvement loop](./trajectory-optimization.md). To compare search methods, equalize their actual resources and measure the surfaces each selected on the same final cases. [Method comparison](../examples/compare-optimization-methods/)

## Claims, evaluator checks, and final evidence

Declare the independent unit before pairing observations. Preserve source identity across renames. Choose [registered experiments](./experiment.md) for admission and decisions, [evaluation integrity](./evaluation-integrity.md) for fresh final evidence and [evaluator construction](./evaluator-construction.md) to assess errors against verified controls. Specify the expected direction when testing an association with future outcomes. An association motivates a causal experiment. [Outcome validity](./outcome-validity.md)

## Specialist imports

Start with [session intake](./code-agent-intake.md) for existing transcripts, [stages and paths](./stages-and-paths.md) for product-flow measurements, or [multi-turn optimization](./multi-turn-optimization.md) for whole conversations. The [package exports](../package.json) own the full list of entry points.

## What a campaign result reports: the mean and the spread

Read the distribution and measured coverage alongside the mean. A judge splitting cases between zero and one can have the same mean as a judge giving every case half credit. Check which cases account for the difference and whether both arms measured them. Failure to distinguish two methods leaves equivalence unresolved. [Profile matrix report](../examples/profile-matrix-report/)

## Planning the cell grid without a run directory

Use `buildCellSchedule` to inspect a proposed grid before it has a run directory. Use the campaign planner against the real directory to decide which cached cells will be reused. For case folders, use the [fixture workflow](./eval-fixtures.md). [Planning example](../examples/plan-before-you-spend/)

## Evidence receipts: `attest`

Bind the report to its provenance before signing it. The host owns the signing key and the independent evidence behind its declarations. [Evidence and decisions](./experiment.md#bind-final-measurements-to-execution-evidence)

## Failed cells: receipts and bounded retry

Read the attempt receipt before choosing a retry policy. A transport interruption, a judge failure and a measured bad answer can require different treatment. Retain the original attempt, seed and total spend. Keep missing results separate from observed zeros when interpreting coverage. [Campaign planner and runner](../src/campaign/)

## Problems the agent reported: claims, checks and agent-failure counts

An agent says that something outside its control blocked a step through agent-interface's `report_problem` tool; the harness binds it to `ctx.reportProblem`, and the cell keeps each report in `agentReport.problems`, through its failure receipt, its cache and its run record. A report is a claim. `problemCheckers` read it against the settled cell: `failureReasonProblemChecker` confirms an environment or credential report when the cell's own dispatch failure reads as the machine's, and a host adds checkers that look in the task's workspace or run its reference check. A report no checker answered stays unverified and never excuses a failure. `campaignProblemAccounting` takes confirmed task and environment defects out of the agent's failure count per dataset, reports the defect rate with a task-clustered interval, and keeps refuted and unverified reports beside the failures they were made on. [Agent problems](../src/campaign/agent-problems.ts)

## Grade produced state through a judge

Use the host's correctness checker on the state emitted by the actual execution. For a task that promises a saved deliverable, a title, a reported success or evidence of a tool call cannot establish the deliverable’s contents. [Produced state](./produced-state.md) · [Product adapters](./product-eval-adoption.md#product-patterns)

### The in-band body contract

Have the persistence owner emit the saved body with the artifact or proposal event. Grade that version so a later edit in mutable product storage cannot change the evaluation. Verify this at the product boundary by comparing persisted bytes with what the judge received. [Event projection](../src/produced-state.ts)
