# Agent organization, accuracy and cost

The [current protocol](protocol.md) compares solo and four-peer organization on the original 23-problem development panel. An identical-arm pair precedes the comparison. Both arms receive the same aggregate token allowance in three independent repetitions. The cost projection uses list prices after settlement. Inference at equal realized dollars and a recommendation for an unseen population require later measurements.

The [registered rows](assignments.jsonl) contain only case identifiers, arm, sequence and seed. The [roster](roster.json) preserves all assigned problems and flags the genuine first-attempt lone misses and deterministic answer-key subset. A solver receives one question with no reference or source ID. The private grader uses the pinned objective.py comparison. A different-family grading audit and wrong-answer controls measure the external judge's errors separately.

The [original registration](initial/protocol.md) is retained as sealed. No original decision cells ran before the amendment. The [amendment journal](protocol-amendments.jsonl) preserves the timestamp, actor, prior definition and replacement digest. Verify the initial protocol and both amendments and the committed schedules from the repository root:

```sh
pnpm exec tsx benchmarks/agent-organization/verify-registration.ts
```

To regenerate the pilot assignment order, run `python3 prepare.py INPUTS OUTPUT` from this directory. INPUTS contains panel.json (each month’s problem list from the pinned upstream results/runs.json), the reproduced runs.csv and private keys.json (a month-to-problem-to-reference mapping from the pinned releases in the original protocol). OUTPUT must be an existing empty private directory. The schedule generation uses historical outcomes and key classes only. No prospective output feeds the draw.

The [historical receipt](historical-replay.json) records a byte-identical reproduction of all four upstream tables. The deterministic scoring fixtures are separate from decision outcomes. [Pinned historical methods and source data](https://github.com/lattimerbarrett/agent-management-science-results/tree/01d0d184fbe47448c908afdca060dee4e1374b6a/prover)

The [retrospective cap receipt](historical-cap.json) records 8 lone, 9 team and 7 full-system solves on the 23 original problems under the completed-attempt cutoff. It cannot recover an intermediate incumbent from a full run whose final cost exceeded the cutoff.
