# Evaluation And Improvement Model

Use these distinctions to decide who owns a proposed feature. In user-facing examples, name the concrete prompt, skill, task or agent.

## The Evaluation Unit

One execution on one case produces an artifact to judge. Repeating it can reveal execution variability. A claim about unseen tasks needs independently sampled tasks or families. [Statistics decisions](./statistics-decisions.md)

## The Value Being Changed

Choose the smallest candidate that represents the proposed change. Measure the complete product configuration when its components interact. The host supplies immutable state and decides when to activate it.

## Two Candidate Paths

### Complete Optimization Method

A method that chooses its own proposals, selects among them and decides when to stop should retain that search state. Compare its selected candidate against alternatives on the same final cases. [Complete-method example](../../examples/compare-optimization-methods/)

### Caller-Owned Candidate Generator

Use a proposer when product rules, a worker or a human supplies the edits and Eval should own selection. Putting a complete optimizer behind this interface divides responsibility for selection and cost. [Candidate generators](../campaign-proposers.md#write-a-custom-candidate-generator)

## Three Data Partitions

Train and selection results may guide a search. A selection case inspected during a revision has become development evidence. Keep the final cases with an independent owner, including files, caches, environment and scenario descriptions visible to the proposer. [Evidence exposure](../evaluation-integrity.md)

## Main APIs

Choose the entry point from the [workflow guide](../eval-surface-map.md) or the [optimizer guide](../campaign-proposers.md).

## Runtime Ownership

Give measurement to Eval, execution and activation to the host, and memory updates to the knowledge owner. A useful boundary test is whether the component can work from stored evidence once the agent has stopped. [Design rationale](../design.md)

## Resume And Parallel Work

Recover a run only when its evidence, execution and scoring identities still match. A surviving checkpoint alone cannot establish that the optimizer restored its state. Allocate separate directories to concurrent methods.

## Cost Accounting

Separate measured spend from known subtotals with gaps. An unobserved provider call may have cost money even if the ledger has no receipt for it. [Cost and resume rules](../campaign-proposers.md)

## Promotion

Treat development selection as the choice of candidate for a final comparison. Inspect the final gate's individual contributions before deciding whether to release it. [Release decisions](../concepts.md#the-five-release-decisions)
