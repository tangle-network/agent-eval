# Agent organization, accuracy and cost

The [current protocol](protocol.md) uses a common retrospective list-price dollar cap for solo and four-peer searches. Three exposed pilot observations on the same problem set that cap before the paired comparison begins. Two independently seeded solo assignments were submitted before the dollar amendment. The next pilot uses four peers on the first solo seed. The 23-problem paired roster retains three repeats per arm. This development study can estimate cost to the first correct candidate, selected-answer accuracy under the cap and within-arm noise.

[Original registration](initial/protocol.md), [first amendment](amendments/01/protocol.md), [second amendment](amendments/02/protocol.md) and the [append-only journal](protocol-amendments.jsonl) preserve what was known at each decision. Verify the seals and schedule from the repository root.

```sh
pnpm exec tsx benchmarks/agent-organization/verify-registration.ts
```

Rebuild the schedule with `python3 prepare.py INPUTS OUTPUT` from this directory. INPUTS contains the pinned panel, reproduced runs.csv and private month-to-problem reference map described in the original protocol. OUTPUT is a private empty directory. The development draws consume zero sealed-test units.

The [historical receipt](historical-replay.json) records a byte-identical reproduction of all four upstream tables. The deterministic scoring fixtures are separate from decision outcomes. [Pinned historical methods and source data](https://github.com/lattimerbarrett/agent-management-science-results/tree/01d0d184fbe47448c908afdca060dee4e1374b6a/prover)

The [retrospective cap receipt](historical-cap.json) records 8 lone, 9 team and 7 full-system solves on the 23 original problems under the completed-attempt cutoff. It cannot recover an intermediate incumbent from a full run whose final cost exceeded the cutoff.
