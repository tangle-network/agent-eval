# Multishot golden records

Use the published records when another conversation engine must reproduce the observable behavior of the reference engine. A discrepancy should identify which scenario changed and what the consumer would observe. [Scenario catalog](../src/multishot/golden/scenarios.ts) · [Record versions](../src/multishot/golden/records/index.ts)

## What a record holds

Inspect one [frozen record](../src/multishot/golden/records/v1.json) when deciding whether a field belongs to the contract. Preserve details that affect the user, a tool or a caller paying for the conversation.

## Use it

Run each applicable catalog scenario through the consumer’s own engine. Keep the scenario description beside the failing comparison so the maintainer can reproduce it. [Reference suite](../src/multishot/golden/golden.test.ts)

## Determinism rules

Script external participants and tool responses. Compare concurrent judge requests by content when their relative order has no observable consequence. Keep meaningful conversation order intact. [Comparison](../src/multishot/golden/compare.ts)

## Records are frozen

For an intentional behavior change, register a new version beside its predecessor and review the difference. Overwriting the expectation makes the regression look like the reference.

## The reference engine

Mint package records with the in-package conversation and matrix engines. A consumer can run the same comparison against its own wiring without making that wiring the contract.

## Regenerate

Give the [recorder](../scripts/record-multishot-golden.ts) the new version and the explicit module and export for each engine. Review the old and new records before changing the default in the [version index](../src/multishot/golden/records/index.ts).

## Adding a scenario

Choose a case where a plausible implementation difference matters to a caller. Keep a version available while a supported consumer relies on it. Retire it when a later contract covers its behavior and the last dependent consumer has moved.

## Record a new version

```bash
pnpm tsx scripts/record-multishot-golden.ts \
  --version v2 \
  --engine <module>#<export> \
  --matrix-engine <module>#<export>
```

Example with the GTM engines:

```bash
pnpm tsx scripts/record-multishot-golden.ts \
  --version v2 \
  --engine ../gtm-agent/eval/lib/multishot-graph.ts#runMultishotGraph \
  --matrix-engine ../gtm-agent/eval/lib/multishot-matrix-graph.ts#runMultishotMatrixGraph
```
