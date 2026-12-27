# Connect rubric scores to deployment outcomes

Before optimizing a rubric, ask whether its scores predict an outcome users care about. Join the score recorded at decision time to the later outcome for that run. Choose the outcome’s direction and observation window before looking at the association. The [worked example](../examples/measure-validity/) follows a measure from plan to report.

For a decision returned by `decisionPoint`, use `decisionMeasuredChange({ record, at, unit, questions, measures })` from `@tangle-network/agent-eval/meta-eval`. Map each question name to the option whose probability forecasts the outcome. A losing option and a record-only question both retain their recorded probabilities, including zero. Missing probabilities and failed decisions leave those question measures absent. Supply the decision time in epoch milliseconds, the independent unit, and any additional pre-decision measures under distinct names. In `measureValidityStudy`, the later observation’s `runId` joins to `record.invocationId`. [Integration example](../tests/decision-measures.integration.test.ts)

For the rows of [`askTraceQuestions`](team-questions.md) about one run, use `traceAnswersMeasuredChange({ outcomes, at, unit, questions, measures })`. Map each question to the answer that counts as 1, or to `null` when its value is a number. A question asked of each member gives the mean over the members that have an answer, and `<id>.answered`, the share that have one. A question without an answer is left out and never read as zero. A question with no rows, an answer the question does not list and an answer in prose throw. The later observation's `runId` joins to the rows' `runId`. [Integration example](../tests/team-questions.integration.test.ts)

## Read the report

Read the effect size, uncertainty and number of independent observations together. Constant scores cannot distinguish outcomes. Repeated runs from the same user, task or change can make an interval look too narrow. Aggregate at the independent unit or use a grouped study. Report all pairs explored and identify the target chosen in advance.

## Choose which measures to climb

Seal the plan before inspecting later changes. Document what counts as an outcome, how long it had to occur, which covariates can account for differences, and how much signal is worth its cost. Preserve measures intended as guards outside the optimization objective. For a code-change cohort, distinguish a candidate later fix from a verified defect. [Historical example](../examples/measure-validity/history.ts) · [Later-fix reading](real-work.md#reading-a-candidate-later-fix) · [Evidence](../evidence/INDEX.md#later-fix-reading-precision)

A predictive association can justify monitoring a measure. To justify changing work to raise it, test an intervention with randomized or interleaved assignment. Optimizing a previously predictive signal can change what it measures.

## Propose an experiment against one target

Name the target outcome, expected direction, candidate rubric and comparison. Specify an observation that would change the decision. Estimate the treatment effect from the intervention; the historical correlation has different units and a different interpretation.

## Store observations without losing failures

Retain failed runs and distinguish an observed failure from an unavailable outcome. Freeze the observation cut and link it to the plan so a later reader can reproduce the eligible set. [Observation store](../src/meta-eval/outcome-observations.ts)

## Inspect calibration by score range

For scores interpreted as probabilities, compare predictions with outcome frequencies within score ranges. Read the counts alongside each gap. A confident error and a sparse bin warrant different follow-up. [Measure implementation](../src/meta-eval/measure-validity.ts)
