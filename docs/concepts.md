# Concepts

Begin with the outcome a user can observe. For a code generator, producing files, passing a build and doing the requested work in the running application are three different outcomes.

## The top-level functions

Choose the workflow by the decision you need to make. Use a fixed-candidate evaluation to measure, an improvement loop to search, and a held-out comparison to decide whether to ship. [Workflow guide](../README.md#choose-a-workflow) · [API map](./eval-surface-map.md)

### The five release decisions

Release on `ship` after reviewing the required evidence. On `hold`, inspect the contributing checks to distinguish a demonstrated regression from insufficient evidence. On `need_more_work`, address the stated gap. A custom gate can return `model_ceiling` or `arch_ceiling`; the caller must decide what evidence supports that attribution and what to change. [Decision contract](../src/campaign/types.ts)

## Package Boundary

The host authorizes and executes runs and activates changes. Eval can make a measurement decision from the resulting artifacts. [Ownership rationale](./design.md)

## Product integration scenarios

Choose an observation downstream of the behavior you care about. A support answer needs evidence that it resolved the case. A coding assistant can pass a text judge yet produce an application that fails during use.

## Measuring a complete profile

Measure the materialized profile when instructions, tools, memory or runtime hooks can affect the outcome. Record how the host resolved each external dependency so that another execution can reproduce the comparison. A comparison of two prompt strings supports a narrower claim.

## Main Objects

Start with a case, a candidate, the artifact its execution produced, and a judge that can inspect that artifact. For an executable example, see the [held-out gate](../examples/held-out-gate/).

## Release check results

Read each check with its evidence. A failed required check and a required check lacking evidence can both hold a release, but only the former demonstrates a failure. An unevaluated optional check supplies no support for that aspect of a shipped result. Keep indeterminate objectives unresolved. [Gate implementation](../src/campaign/gates/default-production-gate.ts) · [Verdicts](./verdicts.md)

## Terms

### Running an evaluation

An execution can fail before the result is scorable. Retain that cell, its failure and its receipts so the denominator still describes what was attempted.

### Read provider usage

Keep raw usage with its source identity. Pricing, physical-call coverage and the provider's own billed total can require evidence beyond a parsed response. [Usage reader](../src/trace/extract-usage.ts)

### Improving a surface

A surface is the artifact a proposer can change. Let train and selection results guide edits. For interactive agents, match the simulated user and seed before comparing conversations. [Optimizer selection](./campaign-proposers.md) · [Multi-turn evaluations](./multi-turn-optimization.md)

### Proving a result

Name the intended population, source unit, practical effect and decision before inspecting final results. Group variants of an incident together. For fresh-evidence decisions across related campaigns, share a durable reservation ledger and keep the auditor's materials inaccessible to the author. [Evaluation integrity](./evaluation-integrity.md) · [Registered experiments](./experiment.md)

## The feedback trajectory loop

Capture the original proposal, the user's choice or revision, and the measured consequence. Approval records what somebody chose. An independent outcome tells you whether that choice helped. [Feedback trajectories](./feedback-trajectories.md)

## Code Generator Eval

Keep generation, build and application evidence distinct. A generated repository can be complete and compile while failing its intended user journey. Exercise the built artifact for claims about that journey. [Control runtime](./control-runtime.md)

## How rubrics work

Choose dimensions that reflect what the user values and explain what a consequential failure looks like. Preserve dimension scores when an aggregate could conceal that failure. [Outcome validity](./outcome-validity.md)

## How verifiers work

Combine deterministic build and structural checks with a check of the resulting behavior. A high semantic score cannot repair a failing build. Use partial scores to diagnose incomplete runs. [Control runtime](./control-runtime.md)

## Judge calibration

Compare a judge with independently adjudicated outcomes. Strong rank correlation can coexist with a constant offset or a scale error. Use agreement on the original scale for continuous scores and inspect error direction, denominators and variation across task families. [Calibration methods](../src/judge-calibration.ts)

### Gate only on a calibrated judge

Use held-back good and bad controls representative of the intended decision. Measure false acceptance and false rejection separately. The host must protect the controls and their independent authorship. Associations with length, position or model family warrant investigation before attributing bias. [Evaluator admission](./evaluation-integrity.md)

## Trace Model

Keep evidence from the execution that produced it. A trace helps distinguish an agent error from a failing build, unavailable dependency or missing observation. [Trace contracts](./trace-contracts.md)

The in-memory trace store patches the first appended span with the requested ID. If a patch renames that span, later patches use the first row that currently has the ID. [Trace store](../src/trace/store.ts)

## Where to go next

For batch diagnosis, see [trace analysis](./trace-analysis.md). For a finding's scope, see [finding layers](./finding-layers.md). For claims without an answer key, see [verification strategies](./verification-strategies.md).

## Independent sample statistics

Match the analysis to the unit sampled. Repeating one task improves the description of that task's execution variability. A claim about new tasks needs independent tasks. An unresolved difference is insufficient evidence for equivalence. [Statistics decisions](./design/statistics-decisions.md)

### Matrix cost units

Report provider dollars, seat credits and sandbox time separately. Convert a component only when its rate, units and source are known. Leave missing components visible. [Matrix example](../examples/profile-matrix-report/)
