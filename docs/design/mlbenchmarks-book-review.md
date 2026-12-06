# What the benchmark book changes for agent-eval

This review of Moritz Hardt's *The Emerging Science of Machine Learning Benchmarks* asks what would justify trusting a system that writes its own evaluations. It assessed repository revision `fe1cc5111aab5d588bf7db3a3785325635937a91`. The recommendations below are design judgments from that review. [Book](https://mlbenchmarks.org/) · [Source manifest](./mlbenchmarks-review/sources.json)

## Decision

First specify the claim and the population it covers. Then account for what final evidence the researcher has seen. Require independent calibration and challenge before a generated evaluator can authorize a release. A new optimizer can search faster while making an undetected measurement error more consequential.

## Reading scope and method

The manifest records the chapters available to the reviewers and their content hashes. Chapter 9 was unavailable at the time. The review paired a reading of the book with repository inspection and offline counterexamples. The inspected source, inputs and observations can be revisited independently. [Manifest](./mlbenchmarks-review/sources.json) · [Probes](./mlbenchmarks-review/probes.mts) · [Historical observations](./mlbenchmarks-review/observations.json)

## The book, chapter by chapter

Read the chapters on populations, detecting differences and holdouts together when choosing how evidence should generalize. The chapters on test-set reuse and scientific crisis explain why an analyst's earlier decisions matter to a later estimate. The replication and aggregation chapters ask whether a ranking survives fresh tasks and defensible choices of weights. The later chapters connect deployment to the users and outcomes that enter the next dataset. The [chapter manifest](./mlbenchmarks-review/sources.json) indexes the readings.

### What transfers, and what does not

A benchmark win can establish a difference under its sampling and scoring rules. Explaining the mechanism, predicting a customer outcome and transferring to another population each require new evidence. Historical examples of stable rankings justify testing stability in agent tasks. They cannot supply it.

## What agent-eval already has

Build on the existing [experiment contract](../experiment.md), [search ledger](../search-ledger.md) and [evaluation-integrity workflow](../evaluation-integrity.md). Before adding an abstraction, identify a wrong or unresolved decision that these components cannot already address.

## Concrete findings from offline checks

The historical probes cover repeated observations, reuse of final cases, metric selection, mismatched task pairs and sequential stopping assumptions. Reducing the wrong metric can reverse the apparent association, and comparing two marginal curves can give a verdict about tasks the arms never shared. Reproduce a counterexample at its recorded revision and inspect the current behavior before treating it as an open defect. [Probe source](./mlbenchmarks-review/probes.mts) · [Recorded results](./mlbenchmarks-review/observations.json)

## Prioritized improvements

### 1. Bind the claim to the design

Identify the sampling frame, independent unit, time horizon and smallest worthwhile effect. Repeating one incident measures variation conditional on that incident. A claim about unseen incidents needs independently sampled incidents. Assess power at the effect that would change the decision. [Independent-unit comparison](../../tests/experiment/evaluation-claim.test.ts)

### 2. Account for evidence exposure across campaigns

A retry that replays a recorded measurement has different consequences from a fresh adaptive decision informed by that measurement. Keep source identities across renames and reserve fresh final evidence across concurrent users. The host also controls who can read it. [Durable evidence checks](../../tests/experiment/final-evidence.test.ts)

### 3. Treat evaluation authoring as a measured task

Give authors independent examples of both acceptable and defective outcomes. Keep whole source families out of development, including generated variants. Measure missed consequential defects alongside false rejection. A check that always rejects can look excellent if only failures are sampled. [Evaluator admission](../../src/meta-eval/evaluator-admission.ts)

### 4. Measure ranking validity and aggregation sensitivity

A judge can agree with most labels while consistently favoring one candidate on the few cases that separate two agents. Plant such a reversal. Preserve per-family scores and vary defensible population weights, then test whether adding an irrelevant alternative changes the ordering of the original pair. Report which deployment decisions remain stable. Aggregate agreement alone cannot answer that question.

### 5. Distinguish reproducibility from replication and transfer

Rerunning the same artifacts tests reproducibility. Drawing new independent units tests whether a conclusion replicates. A different repository, task mix or later deployment period tests a transfer claim. A ranking can survive a change that moves both agents' absolute outcomes.

### 6. Make deployment feedback interpretable

A product can appear to improve because difficult users leave. Compare outcomes within cohorts and report how their denominators changed. Use a deployment comparison with defensible assignment or propensity evidence before attributing the shift to the candidate. [Outcome validity](../outcome-validity.md)

## A design for automated evaluation engineering

Keep the evaluator fixed while comparing agents. Keep the independent audit fixed while comparing evaluators. Use later product outcomes to test whether either decision still serves its intended population.

### How to evaluate the eval author

Start in a domain with executable ground truth. Compare a human procedure, simple fixture mutation and one autonomous author at equal measured cost, including review, failed experiments and final scoring. Register the acceptable false rejection rate and the consequential defect classes in advance. Keep the denominator for every family. Evaluate the complete adaptive process on known nulls and improvements, then investigate whether its decisions transfer to fresh incidents.

### Stop the recursive trust problem at explicit authority

An author cannot establish its own evaluator's independence by naming an auditor in a record. A separate owner must control the reference labels or executable checks. When both agent and judge change, score old and new outputs under both judges against independent references. If no check distinguishes success from failure, narrow the claim or seek an observation that can.

### Allocate work by the uncertainty that changes the decision

Collect new task families for population uncertainty, repetitions for execution noise, and independent labels for suspected judge bias. When all candidates tie, examine whether the cases can distinguish them. Compare an adaptive allocation with a fixed allocation using correct decisions per measured budget.

## Build order and decisions to defer

Repair reproduced measurement defects first. Establish independent-unit and exposure controls before piloting evaluator authoring. Extend ranking audits or allocation machinery when a pilot demonstrates a better decision. Defer a universal capability score or unrestricted evaluator self-modification until there is an independent way to validate what it rewards.

## Verification and limits

The manifest and observed outputs support the historical diagnosis at the inspected revision. They cannot establish the frequency of a defect in production or the gain from a proposed intervention. [Historical observations](./mlbenchmarks-review/observations.json)
