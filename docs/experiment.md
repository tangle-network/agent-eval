<a id="where-this-sits"></a>

# The experiment subpath

Use a sealed experiment when a result must answer a question under rules fixed before the evidence was available. Use a signed hypothesis for a single-metric registration. Published results belong in the [evidence registry](../evidence/README.md).

## What a seal enforces

A seal identifies one specification. Independent witnesses establish its timing and the source of its evidence. The host applies each required admission, power, budget and halt check before using the decision. Keep original bytes when amending a registration, with the reason and what the author had seen. [Experiment definitions](../src/experiment/define.ts)

<a id="what-is-composed-not-duplicated"></a>

## The objects

The [registered rule types](../src/experiment/ast/) describe which rows enter, which quantity is measured and what outcome changes the decision. Start with the [sealed experiment example](../examples/sealed-experiment/index.ts) for a complete paired design.

### Randomized served canary

Register eligibility, randomization, the independent cluster, maturity window, minimum lift and confirmatory family slot before the first eligible assignment. Have an independent authority witness the protocol and reserve the slot. Freeze the full assignment ledger at cutoff, then freeze checked outcomes, traces and settled billing at the registered observation time. The verifier must check those receipts against the independent authorities that produced them. [Canary decision](../src/experiment/randomized-canary.ts) · [Receipt join](../src/experiment/prospective-canary-join.ts)

Keep failures in their assigned arms. A checked failure and a missing outcome have different meanings. Separate memory across arms or assign the whole customer to one arm when shared state could carry treatment into control. Retain the subscription seat as billing evidence when it has no per-assignment dollar amount. Apply the registered cost and latency guardrails before release.

### Sealing and execution

Use the opened registration to apply the named rules. If the claim measures a paired change, prepare one difference per pair and seal its value field. A pooled pass rate answers another question. [Executable example](../examples/sealed-experiment/index.ts)

#### Canonical identities and migration

Retain older registrations and attestations with their original verifier and bytes. Create a new seal before collecting new evidence. Relabeling an old digest cannot prove pre-registration, and unverified metadata cannot establish the provenance of an old result.

### Power for the served canary

Plan with the actual assignment design, cluster sizes, expected baseline rate and within-cluster dependence. Estimate how often the full canary rule would pass at the minimum useful lift. A paired replay power curve describes a different design. [Served canary power](../src/experiment/randomized-canary-power.ts)

### Cluster-aware power refusal

Choose the minimum effect of interest before looking at the simulated curve. A larger effect that meets target power cannot rescue an underpowered design at the registered effect. Report the null model and assumptions about independent clusters. [Power planning](../src/experiment/power.ts) · [Statistical evidence](./statistical-evidence.md)

### The funnel

Reconcile every eligible row with an admitted row or declared exclusion. Keep secondary partitions visible separately so a change of denominator cannot change the primary result. [Admission funnel](../src/experiment/funnel.ts)

### Matched budgets

Check actual resource use when the claim promises a matched-budget comparison. If arms used different resources, keep that difference in the interpretation. [Budget comparison](../src/experiment/budget.ts)

## Acceptance: the three preregistrations

The [acceptance suite](../tests/experiment/preregistration-acceptance.test.ts) and its [recorded fixtures](../tests/experiment/recorded-fixtures.ts) preserve the killtest validity halt, free-lunch admission and budget decisions, and Terminal-Bench milestone selection and certification decision.

## Bind final measurements to execution evidence

Bind complete final measurements to their candidate, inputs, outputs, evaluator, environment and origin. Keep independently verified evidence distinguishable from a candidate's own report. [Campaign evidence](../src/experiment/campaign-evidence.ts) · [Evidence receipt](../src/experiment/evidence-receipt.ts)

### Empty binary evidence

Report the denominator alongside any binary estimate. With no observations, neither separation nor equivalence has been established.

### As-assigned and as-formed arm populations

Register the assignment roster independently of completed runs. Retain checked outcomes and costs for every assigned arm, including teams that failed to form. Report formation separately. A comparison confined to teams that formed describes selected survivors. Preserve missing observations as unknowns. [Paired-arm reader](../src/paired-arms.ts) · [Evaluation claims](./evaluation-integrity.md)
