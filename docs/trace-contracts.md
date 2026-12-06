# Trace contracts

Write a contract when a recorded event can decide whether a run followed a procedure. Identify which trace source can witness the event. A session transcript and a run ledger may answer different questions. [Contract builder](../src/trace-contracts/builder.ts) · [Specification](../src/trace-contracts/spec.ts)

## Write a contract

Choose the smallest observable obligation that distinguishes success from the failure you care about. For a bounded workflow, decide separately whether completion, tool use, ordering or a resource ceiling matters. Check that the exporter actually captured each required kind of evidence.

## Check what the harness enforced

To claim that a tool was unavailable, inspect the tools offered to the agent as well as the calls it made. An idle agent can make an unrestricted harness appear compliant. Preserve the original comparison when citing the historical connector observation. [Recorded account](https://github.com/tangle-network/agent-eval/blob/ef813a80f6df8fe00b981c881ee13e384e964057/docs/trace-contracts.md#check-what-the-harness-enforced)

## Check that a retry cannot apply twice

A timeout leaves the result of a write uncertain. Distinguish a repeatable read from a payment or other write that needs stable idempotency evidence across attempts. [Rule implementation](../src/trace-contracts/rules.ts)

## Check recorded harness sessions

Use session evidence for questions about the agent’s observed actions. Obtain completion status or end time from a source that records it when either is part of the contract. [Session adapter](../src/trace-contracts/harness-session.ts)

## Rule semantics

Decide whether the action must occur or whether a prerequisite applies only if it occurs. An absent action can satisfy the second condition. Investigate a missing span, timestamp or counter before interpreting a result based on absence. [Evaluator](../src/trace-contracts/evaluate.ts)

## Gate CI on a contract

Keep the contract, input trace identity and machine-readable report together. Distinguish a failed procedure from an unreadable trace or invalid specification in the CI result. Use the CLI owner’s current command and exit table. [Traces check](https://github.com/tangle-network/traces/blob/main/docs/check.md)

## Check a recorded trace

```sh
traces check spans.otlp.jsonl --contract refund-desk.contract.json --junit contract.xml
```
