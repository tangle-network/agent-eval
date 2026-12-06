# What unconditional continuation rescues

The free-lunch study asked whether a failed trajectory can pass its held-out suite if the same scaffold continues from its recorded end state, without an analyst’s hint. Budgeted continuation rescued some rows in the registered sample. A zero-call control missed that possibility. An analyst must improve on what a continuation can do unaided, and a proposed gate must justify the extra work it spends. [Measured result and denominator](../evidence/records/tb-repair-free-lunch.json) · [Admission policy](./trace-repair-admission.md)

<a id="the-answer"></a>
<a id="what-a-rescue-looked-like"></a>
<a id="by-task-and-the-asymmetry-that-explains-it"></a>
<a id="by-exit-status"></a>
<a id="what-it-cost"></a>
<a id="threats"></a>

## What the number means

Use this result to calibrate a baseline and motivate a paired comparison. The estimate applies to the measured seat, offline policy and selected clean-exit rows. Network-dependent tasks lose options under that policy, and reconstructed assistant turns omit the reasoning behind the recorded commands. Few task clusters make a cluster interval unstable. The historical passes also reused a rollout index, so repeated action sequences do not count as independent evidence. Keep provider failures in the denominator and separate per-call costs from movement on a shared account. [Measurement record](../evidence/records/tb-repair-free-lunch.json) · [Rollout-index contract](../tests/trace-repair/continuation-rollout-base.test.ts)

## Reproducing

Use the runner’s `--plan` to inspect the denominator, then `--stop-points-only` to reconstruct the candidate states. For a measured pass, pin its model and distinct rollout index and retain the served-model evidence. [Runner](../scripts/tb-repair-freelunch.ts) · [Continuation policy](./trace-repair-continuation.md)

## The raw records stay local

Raw actions and observations can contain credentials from the task container. Keep the detailed artifacts in the custodian’s restricted store and publish aggregate results. The measurement record identifies the original artifact set. [Evidence record](../evidence/records/tb-repair-free-lunch.json)

## Run the measurement

```bash
# containers only, no model calls, no seat needed
npx tsx scripts/tb-repair-freelunch.ts --stop-points-only

# one uniform pass over every row, under the measurement seat
TBR_FL_ROLLOUTS=1 TBR_FL_ROLLOUT_BASE=0 TBR_FL_OUT=freelunch-pass1.json \
  npx tsx scripts/tb-repair-freelunch.ts
```
