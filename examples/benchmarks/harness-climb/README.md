# Frozen harness comparison

The experiment asks whether searching over a harness improves held-out score per dollar relative to both vendor harnesses, and whether a frozen policy transfers to a domain withheld during search. Use the applied-board runner for every arm. Keep experiment data in private results storage. This directory contains the design and host controls.

## Before search

Seal the dataset revision, ordered split, strata, first five search IDs, grader version, resource limits, price schedule, candidate space, optimizer revision and budget for each arm. Pin model versions, harness revisions, verifier feedback and per-sample caps. Resolve the latest available Claude Code and Codex models with the board owner at freeze. Retain served revisions from receipts. Predeclare the deployment population over which to amortize search. Version changes require a separate comparison.

| Domain | Development | Independent decision |
| --- | --- | --- |
| Frontier-CS | Stratify the 179-task algorithmic roster into 60 search and 30 select tasks. Use five search tasks for the operational pilot. | Open the 89 test tasks once after freeze. Report native continuous scores. |
| Lean | Search and select disjoint statements on a separate corpus such as FATE-H. Deduplicate normalized statements across corpora through the custodian. | LeanEval with kernel verification, allowed axioms and matched statements. |
| Hardware | Search on designated development families and seeds. | Bind generator, grader, family, toolchain, harness and sample counts before drawing fresh seeds from a future beacon. Reserve one entire family. |

For transfer, pre-register a policy for each leave-one-domain-out fold. Exclude that domain's search and selection outcomes from its fold. Freeze all policies before the single joint test release. Distinguish these fold-specific measurements from testing one global frozen policy on all three domains. Treat a hardware family that shares components with training families as a new composition.

## Arms and budgets

Run Claude Code, Codex, the starting harness with independent parallel samples and the same verifier, prompt-only GEPA, a pruned minimal harness, and the selected policy. Give each arm the same total dollar ceiling. Charge the optimizer, abandoned proposals, failed calls, verification and inference to the arm that incurred them. Record shared costs and a predeclared allocation. Value subscription-token use at the pinned equivalent list rate and report seat utilization, actual Sandbox charges and paid API charges separately. Unknown cost leaves the matched-dollar comparison pending.

Select the operating point on development data. Budget baseline inference to use the same available total as the searched arm, including additional samples where affordable. Seal per-arm stopping and allocation before test. Record realized differences in total spend. If spend does not match at the registered operating point, report the observed cost-quality points and withhold the equal-spend claim.

## Independent scoring

The isolated checker owns tests, references, simulation internals and the final grade. During search, expose only the scalar or pass flag specified in the frozen policy. During the test wave, keep verification for sample selection independent of the hidden decision grader. If only a final grader exists, use an observable development verifier or disable adaptive verification for all affected arms. Repeated hidden-grade queries would consume the holdout.

For every harness change retain the diff and its SHA-256. Compare candidate edits against a narrow allowlist of policy parameters and generic prompts. Have the custodian check for task identifiers, task-specific rules, reference fragments, grader access, test weakening and changes to costs or egress. Record examined paths, reviewer, findings and resolution in the private audit even for rejected candidates.

## Decision

Report total native score divided by total dollars and native mean score within each domain. Keep first-submission success and success among the first k submissions separate. For domains without an official binary pass condition report native score at one and k; any binary proxy requires a frozen, labeled definition. Treat an admitted no-submission using the upstream scoring rule. An ungraded infrastructure failure remains visible with its cost and coverage implications.

Pair all arms by task, instance and seed. Use the same bootstrap sample of whole tasks across arms, resampling within predeclared strata, with all repetitions together. Use 10,000 resamples and seed 20261216. Recompute the ratio of totals in each draw, adding each arm's fixed search and selection cost once. Report point estimates and 95% intervals for arms and paired differences. Compare the searched arm against both vendor arms; require both paired lower bounds above zero for a vendor win, and report all controls. Render incomplete coverage, unequal budgets and unpriced attempts explicitly. Only a completed comparable measurement supports a null. Repeat with the next model revision on independent evidence.
