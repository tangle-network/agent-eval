# TB-Repair continuation policy

A continuation control measures what the recorded agent could still achieve with another opportunity to act. Use the recorded scaffold and command timeout. Pin the model, seed and step budget for the campaign. Isolate each rollout, keep the registered network policy, and cap repeated malformed actions. Extending a timeout or enabling a network changes what the agent can accomplish. A wall-clock cutoff also gives different workloads different numbers of opportunities. [Policy and runner](../src/trace-repair/continuation-policy.ts) · [Scaffold](../src/trace-repair/mini-swe-scaffold.ts)

<a id="what-runs"></a>

## Why the arms cannot drift apart

Apply the same policy to the intervention, unchanged-action and inert-action states. Pair the seeds by row and rollout index. Give a subsequent pass its own index. Record and compare policy digests before pooling outcomes. Equal sampling parameters can still produce different provider replies, so report that uncertainty. A zero-step run tests the existing state and cannot establish what a continuation could rescue. [Seed and symmetry checks](../src/trace-repair/continuation-policy.ts) · [Admission](./trace-repair-admission.md) · [Gated-stop study](./trace-repair-gated-stop.md)

<a id="exit-statuses"></a>
<a id="running-one"></a>

## What a rollout records

Keep the outcome and exit status when a model or environment fails. Report incomplete token or cost capture as unknown. A total over only the priced calls understates spend. The rollout digest excludes elapsed time so deterministic contents can be compared across runs. [Rollout records](../src/trace-repair/continuation-records.ts) · [Usage and cost accounting](../src/trace-repair/continuation-policy.ts)
