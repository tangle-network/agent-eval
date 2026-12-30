# Composing agent-eval with your observability stack

`@tangle-network/agent-eval` records runs and spans in a `TraceStore` and writes them as OTLP/JSON:
`exportRunAsOtlp(store, runId)` and `convertTraceStoresToOtlp` from `@tangle-network/agent-eval/traces`.
To stream while a run executes, use `createOtelExporter` from `@tangle-network/agent-runtime`.
If you already instrument with any OTel-native tool, the two compose at the protocol layer—no agent-eval-specific adapter required.

## TL;DR: one collector, two independent emitters

1. Set up an OTel collector endpoint every side exports to.
2. Point your observability tool's tracer provider at that endpoint.
3. Post agent-eval's OTLP export to the same `/v1/traces`, or stream with `createOtelExporter` (`OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_HEADERS`). Neither needs an `@opentelemetry/*` dependency.
4. Filter and fan-out at the collector.

The tool shows what the agent did; the substrate shows what the campaign/judge decided. See [`src/trace/otel.ts`](../src/trace/otel.ts) and [`examples/customer-otel-traces`](../examples/customer-otel-traces/).

## Wiring pattern (reference)

```ts
import { exportRunAsOtlp } from '@tangle-network/agent-eval/traces'
const body = await exportRunAsOtlp(store, runId)
const res = await fetch('http://localhost:4318/v1/traces', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})
if (!res.ok) throw new Error(`collector refused the trace: HTTP ${res.status}`)
```

Check the response: a refused batch is a lost trace, not an empty one.
For hosted ingest of finished spans, map to `TraceEvent` rows via `createHostedClient` or `/v1/traces/ingest`
([wire-protocol](./wire-protocol.md)). `fromOtelSpans` converts collector output into `RunRecord[]` for `analyzeRuns()`.

## What this does NOT install

No new dependencies, peer deps, or `@opentelemetry/*` in the agent-eval manifest. You bring the observability stack.

## Supervisor-run resource receipts and transcript coverage

The `/supervisor-run` reader takes a settled run's tokens and price from the account Runtime wrote in `result.json` (`spentTotal`, `spentSplit`, `ownSpent`, `spendGaps`). It folds `spawn-journal.jsonl` only for a run with no such account, or a channel the account leaves open ([settled-account tests](../tests/supervisor-run/runtime-settled-account.integration.test.ts)). `economics.perWorker[].placement` says where each worker ran.

The `/supervisor-run` reader preserves named-resource measurements in `economics.resourceRecords`.
A false `known` flag means a recorded subtotal, not complete usage. Missing maps, empty maps, and invalid fields stay distinct from measured zero; child usage is not an additive total. The reporter reads evidence—it does not enforce budgets ([named-resources tests](../src/supervisor-run/named-resources.test.ts)).

Transcript integrity ([integrity-transcript.ts](../src/supervisor-run/integrity-transcript.ts)):

- `transcript-unavailable`: no inlined messages and no transcript reference.
- `transcript-incomplete`: closed workers that dispatched more turns than they retained.
- `native-session-unavailable`: closed workers without a native session, grouped by reason.

A live worker is not counted incomplete. Rows carry only declared artifacts; the reader never derives a path from the run directory.
