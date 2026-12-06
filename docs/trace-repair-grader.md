<a id="the-headline"></a>

# The repair grader

TB-Repair measures whether replacing one recorded action at step `k` improves the held-out test pass rate over an unchanged control. Pair the difference per row. Keep every admitted row in the denominator, including declined and rejected interventions, which earn a paired difference of zero. [Grader](../src/trace-repair/grade.ts) · [Effect estimate](../src/trace-repair/delta-repair.ts) · [Analyst arms](./trace-repair-analyst-arms.md)

<a id="the-action-budget"></a>
<a id="admission"></a>
<a id="wiring"></a>

## The five tiers

Parsing, reproducing the recorded state and executing the proposed action establish whether a repair can be tested. Reproducing a failure alone earns no repair credit. An immediate test pass and a pass after continuation answer different questions. A change can unblock later work without solving the task at once. Match the recorded action’s expressive budget and use the published task image, pinned by digest, so a different environment cannot account for the result. [Action budget](../src/trace-repair/action-budget.ts) · [Image lock and verification](../benchmarks/trace-repair/tools/README.md) · [Verdict contract](./verdicts.md)

<a id="what-defeats-the-degenerate-answers"></a>

## Honest limits

The control continues from the recorded end. An intervention at an earlier step must redo the later work within the same budget. Carry this position asymmetry with the estimate. Admission also selects rows where the control failed. In that population the estimated difference equals the intervention pass rate. A historical zero-call control only rechecked the end state. [Admission](./trace-repair-admission.md) · [Control screening](../src/trace-repair/control-policy.ts)

Oracle certification repeats the suite on the published image and after the reference solution. Stability at those two states cannot rule out a timing-dependent verdict elsewhere. Separate harness timeouts from command-level failures before sampling, and treat a small-sample interval as descriptive until the estimator’s decision criterion holds. [Oracle certification](../src/trace-repair/oracle-determinism.ts) · [Paired estimator](../src/trace-repair/delta-repair.ts)
