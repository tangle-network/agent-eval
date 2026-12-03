# Agent organization, accuracy and cost

On October p33 both solo attempts solved the exposed calibration problem. The four-peer run also solved it, with five participants including its convener. The first correct producing turn cost $0.72811040 and $1.40287520 for the solos and at least $2.69684000 for the team. The retained team price already puts the median at $1.40287520, so the registered rounding rule gives $1.50. Four of five team traces are complete. The exact three-price seal remains open. [Math calibration receipt](math-calibration.json)

The comparison moved to real-work training failures. The [prospective pricing registration](real-work-calibration/protocol.md) covers one fresh lone GLM-5.3 cell before a sample size or common coding budget is chosen. Its [verified seal](real-work-calibration/protocol.json) binds the private inputs by digest. The earlier [math comparison protocol](protocol.md) is suspended.

[Original registration](initial/protocol.md), [first amendment](amendments/01/protocol.md), [second amendment](amendments/02/protocol.md) and the [append-only journal](protocol-amendments.jsonl) preserve what was known at each decision. Verify the seals and schedule from the repository root.

```sh
pnpm exec tsx benchmarks/agent-organization/verify-registration.ts
```

Rebuild the schedule with `python3 prepare.py INPUTS OUTPUT` from this directory. INPUTS contains the pinned panel, reproduced runs.csv and private month-to-problem reference map described in the original protocol. OUTPUT is a private empty directory. The development draws consume zero sealed-test units.

The [historical receipt](historical-replay.json) records a byte-identical reproduction of all four upstream tables. The deterministic scoring fixtures are separate from decision outcomes. [Pinned historical methods and source data](https://github.com/lattimerbarrett/agent-management-science-results/tree/01d0d184fbe47448c908afdca060dee4e1374b6a/prover)

The [retrospective cap receipt](historical-cap.json) records 8 lone, 9 team and 7 full-system solves on the 23 original problems under the completed-attempt cutoff. It cannot recover an intermediate incumbent from a full run whose final cost exceeded the cutoff.
