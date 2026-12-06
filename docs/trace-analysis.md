# Trace Analysis

A trace analyst is a recursive research program that answers a question by choosing which trace data to inspect.
It is not a single prompt over a prebuilt trace dump.

Agent Eval separates five concerns:

| Part | Responsibility |
|---|---|
| Analyst definition | The question, investigation policy, allowed tools, and limits |
| Analysis engine | Runs the recursive investigation |
| Trace store | Provides bounded reads over OTLP traces |
| Finding | Records one structured claim with exact evidence |
| Analysis result | Returns the prose answer, findings, investigation steps, model calls, tool calls, and runtime |

Two engines ship, and an analyst definition runs on either without change.
`createChatTraceEngine` runs the research loop in Node over a caller-owned `ChatClient`.
`createDspyRlmTraceEngine` runs it in the official DSPy `RLM`, which brings a sandboxed Python interpreter.
Choose the Node engine unless the question needs the interpreter; it needs no Python install.
Agent Eval owns trace access, cancellation, cost accounting, and output validation in both.
The calling application owns model execution, credentials, retries, and provider policy in both.
When an investigation fails, `recordUsage` still receives the settled provider receipt. Its optional `activity` counts successful model completions and admitted trace-tool calls. A provider attempt can fail before producing a completion. An engine that supplies no measurement leaves activity unknown.

`createPublicBenchmarkDirectRunner()` is the direct-call baseline; it runs through the loopback model proxy against a caller-owned execution owner, so agent-eval issues no provider request.
They are not trace analysts.

## Install

The Node engine needs the TypeScript package alone:

```sh
pnpm add @tangle-network/agent-eval
```

The DSPy engine also needs the matching Python package:

```sh
python -m venv .venv
.venv/bin/pip install "agent-eval-rpc[dspy]"
```

The Python extra pins the tested stable DSPy and Deno versions.
The bridge uses DSPy's default restricted interpreter and probes its real DSPy
bundle before any model call. DSPy owns the pinned Pyodide runtime and startup
snapshots. The bridge retains the actual command's permission attestation and
hands the probed interpreter to the main RLM call. Nested code-executing modules
get fresh restricted interpreters, whose actual permissions are also recorded.
Every interpreter closes after its invocation, including failed invocations.
The controller explicitly uses DSPy's native LM engine and Chat Completions
through the caller-owned loopback proxy. Its selected Chat or tolerant adapter
remains explicit, so the upstream XML default does not silently change this
protocol. Upgrading DSPy changes RLM prompts and reasoning behavior; rerun
comparisons rather than reusing a prior engine's quality measurements.

## Build An Engine Without Python

`createChatTraceEngine` binds the transport the application already owns.
It offers the analyst's trace tools as native function calls, loops until the model answers with no tool call or a budget is spent, then takes one report turn that returns the answer and the findings.
Findings pass through the same decoder the DSPy engine uses, so both engines accept the same rows.

```ts
import {
  createChatClient,
  createChatTraceEngine,
} from '@tangle-network/agent-eval/analyst'

const engine = createChatTraceEngine({
  chat: createChatClient({
    transport: 'custom',
    // The application reaches the provider. Agent Eval never holds the key.
    chat: (request, options) => callMyProvider(request, options),
    defaultModel: 'deepseek-v4-flash',
    maximumAttempts: 3,
  }),
  pricing: {
    inputUsdPerMillion: 3,
    outputUsdPerMillion: 15,
  },
})
```

`maximumAttempts` states how many provider attempts one call can make.
A capped cost ledger reserves for all of them before the call runs, so an omitted value under-reserves.

Every call is metered on the shared cost ledger.
The result's `runtime.served_models` carries the model ids the provider echoed, because a gateway can accept one model id and answer from another on HTTP 200.
An analyst's `maxLlmCalls` must be at least 2, because this engine spends one call on the report turn.

## Answer One Question

This example uses the DSPy engine; substitute the engine above to drop Python.

```ts
import {
  createDspyRlmTraceEngine,
  type DspyRlmTraceEngineOptions,
} from '@tangle-network/agent-eval/analyst'
import {
  analyzeTraces,
} from '@tangle-network/agent-eval/traces'

type ModelOwner = Pick<
  DspyRlmTraceEngineOptions,
  'call' | 'callRef' | 'recordExecution'
>

export async function answerOneQuestion(modelOwner: ModelOwner) {
  const engine = createDspyRlmTraceEngine({
    ...modelOwner,
    model: 'deepseek-v4-flash',
    pricing: {
      inputUsdPerMillion: 3,
      outputUsdPerMillion: 15,
    },
    maxCostUsd: 0.50,
    runner: { command: '.venv/bin/python' },
  })

  const result = await analyzeTraces(
    { question: 'What first caused this run to fail?' },
    {
      source: 'run.otlp.jsonl',
      engine,
      toolGroup: 'singleTrace',
      limits: {
        maxIterations: 8,
        maxLlmCalls: 4,
        maxToolCalls: 32,
      },
    },
  )

  console.log(result.answer)
  console.log(result.findings)
  console.log(result.trajectory)
}
```

Omit `pricing` only when Agent Eval already recognizes the exact model or model family.
Unknown pricing fails before the first model call.

Agent Eval never receives the provider key.
The caller-supplied model owner runs the exact Runtime path and returns one typed outcome, measured usage receipt, and finite execution record per admitted request.
The Python process receives an authenticated loopback model endpoint with an ephemeral credential.
Each trace read also crosses an authenticated loopback callback and counts against `maxToolCalls`.

## Define A Reusable Analyst

An analyst definition contains no model, credentials, or execution state.
The same definition runs on either shipped engine, or on any other that implements `TraceAnalysisEngine`.

```ts
import {
  defineTraceAnalyst,
  runTraceAnalyst,
} from '@tangle-network/agent-eval/analyst'
import {
  OtlpFileTraceStore,
} from '@tangle-network/agent-eval/traces'

const repeatedFailure = defineTraceAnalyst({
  id: 'repeated-tool-failure',
  description: 'Finds the repeated tool failure with the largest impact.',
  area: 'tool-use',
  version: '1.0.0',
  question: 'Which repeated tool failure should we fix first?',
  instructions: [
    'Compare frequency and downstream impact.',
    'Cite the failing span and at least one affected downstream span.',
    'Return no finding when the traces do not support a repeated failure.',
  ].join('\n'),
  toolGroup: 'all',
  minimumEvidenceCitations: 2,
  limits: {
    maxIterations: 10,
    maxLlmCalls: 6,
    maxToolCalls: 40,
  },
})

const store = new OtlpFileTraceStore({ path: 'runs.otlp.jsonl' })
await store.ensureIndexed()

const result = await runTraceAnalyst({
  definition: repeatedFailure,
  engine,
  store,
  context: { runId: 'release-42' },
})
```

Keep product policy in the definition.
Keep model transport, recursion mechanics, secrets, and accounting in the engine.
Keep exact trace facts in deterministic tools or checks.

## Run The Built-In Set

The default registry always includes deterministic behavior checks.
It adds the five recursive analysts only when an engine is supplied:

- `failure-mode`
- `intent-divergence`
- `knowledge-gap`
- `knowledge-poisoning`
- `improvement`

Either engine satisfies this.
`agent-runtime`'s `analystsFromRegistry` refuses a registry that is missing one of the five, so a registry built with no engine cannot reach a supervised run.

```ts
import {
  buildDefaultAnalystRegistry,
} from '@tangle-network/agent-eval/analyst'

const registry = buildDefaultAnalystRegistry({ engine })
const run = await registry.run('release-42', { traceStore: store })

for (const finding of run.findings) {
  console.log(finding.analyst_id, finding.claim, finding.evidence_refs)
}
```

`run.per_analyst` records each analyst's status, latency, calls, tokens, and cost.
One analyst failure does not become an agent failure.

Pass `definitions` to replace the five built-ins.
Omit `engine` for deterministic-only analysis.

## Trace Tools

The engine receives only the tool group declared by the analyst:

| Group | Use |
|---|---|
| `singleTrace` | Inspect one known trajectory |
| `discoveryAndSearch` | Find relevant traces and spans across a dataset |
| `all` | Use every bounded trace operation |

The canonical operations are:

- `getDatasetOverview`
- `queryTraces`
- `countTraces`
- `viewTrace`
- `viewSpans` optionally takes `quote: { attribute, offset?, length? }` and returns citation objects you can pass directly into finding evidence. The offsets count Unicode code points in the selected string.
- `searchTrace`
- `searchSpan`

Use `buildTraceAnalysisToolDescriptors({ store })` to bind the same operations into another runtime.
Each descriptor includes its name, namespace, description, JSON input schema, and bounded handler.
Do not copy the schemas or reimplement the handlers in another adapter.

Custom stores implement `TraceAnalysisStore`.
`OtlpFileTraceStore`, `otlpTextToTraceAnalysisStore()`, and `toolSpansToTraceAnalysisStore()` provide common adapters.
`spanRecordsToTraceAnalysisStore(records, options)` accepts `readonly TraceAnalystSpan[]`
from `@tangle-network/agent-eval/traces` when a consumer already has canonical spans.
It snapshots and validates those records before returning the same indexed store,
without an OTLP conversion: opaque IDs, parent links, declared kinds, explicit
`duration_ms` (including zero), status, and JSON attributes remain caller evidence.
Empty input, invalid records, and duplicate span IDs within a trace fail with
`CaptureIntegrityError`; identical span IDs in different traces remain distinct.
The existing budget options and optional authorized `sourceReader` apply.
`raw_jsonl_bytes` and regex searches describe the canonical JSONL snapshot;
original artifact reads remain the separate `sourceReader` capability.
Store results are checked for missing fields, undeclared fields, inconsistent counts, invalid continuation flags, oversized responses, and unsafe search patterns.

### Original source fields

Supply `sourceReader` when constructing `OtlpFileTraceStore` or `otlpTextToTraceAnalysisStore` to enable `readSpanSource`.
Custom stores can implement the optional `TraceAnalysisStore.readSpanSource` method.
The canonical descriptors expose this operation only when the capability exists.
Both recursive engines and the existing deep-read tool groups use that descriptor.
Discovery-only groups do not receive it.

`ReadSpanSourceInput` contains `trace_id`, `span_id`, `attribute`, `offset`, `limit`, and optional `source_index`.
The source index defaults to zero and selects an ordered record when one attribute aggregates multiple records.
Offsets and limits count UTF-8 bytes in the selected source field, not characters or bytes in the normalized attribute.
`limit` cannot exceed `perAttributeSpanBudget`; the complete response must fit `perCallByteCeiling`.
These defaults are 16,384 and 150,000 bytes.

`ReadSpanSourceResult` explicitly reports `available` or `unavailable` and echoes the requested span, attribute, and effective source index.
An available result includes `text`, `offset`, `total_bytes`, and `next_offset`.
Its exclusive end is `offset + Buffer.byteLength(text, 'utf8')`.
`next_offset` equals that end when bytes remain, otherwise it is `null`.
An empty window is valid only at the end of a nonempty field.
Unavailable results carry a reason; missing records must never become successful empty results.

The source reference contains an opaque immutable `source_id`, lowercase `source_sha256` and `record_sha256` digests, a `field_locator`, and `value_encoding`.
The caller verifies those hashes against retained bytes and resolves the field locator in the original record.
`value_encoding` is `utf8-string` for a decoded string or `json` for a JSON serialization of the selected field.
The selected field must belong to the requested span attribute; returning a surrounding document can expose unrelated evidence.
The store validates reference shapes and scope; it cannot authenticate a caller's external storage.
Model inputs cannot supply file paths or storage identifiers.
The caller owns authorization, immutable record selection, and cancellation of source reads.
Providers must return exact UTF-8 text and report unavailable when a window cannot start at the requested byte boundary.
They can shorten the end to a character boundary, but continuation must make progress.

The binding checks trace and span existence before invoking the provider.
It rejects wrong-scope results, malformed windows, inconsistent continuation, unsafe integers, and oversized responses.
The same abort signal reaches existence checks and the provider.
These reads count against the existing tool-call budget.

`runTraceAnalyst` can validate an exact span-citation excerpt against source windows obtained during that invocation.
It retains a detached copy only after the canonical handler validates a successful result.
The excerpt must occur within one observed window for the same trace and span.
Engine-reported evidence, unread windows, sibling fields, and source-reference metadata do not authorize an excerpt.
The existing finding URI and schema remain unchanged.
Returned `runtime.source_reads` retains validated scope, byte-window, and source-reference metadata, without raw source text.
It also retains explicit unavailable outcomes.
Engine-supplied values cannot populate this field.

## Result Contract

Every recursive run returns:

| Field | Meaning |
|---|---|
| `answer` | Direct answer to the analyst question |
| `findings` | Valid cited claims accepted by the analyst policy |
| `trajectory` | DSPy RLM investigation steps |
| `modelCalls` | Successful provider completions used by the engine |
| `toolCalls` | Trace reads admitted for execution, including a read that later fails |
| `runtime` | Engine, package, sandbox identity, provider attempts, and successful completions |

The result's `answer` remains a string. A generic DSPy `SUBMIT` may supply that string directly, or supply a native dictionary/list containing finite JSON; the bridge serializes the latter as lossless JSON with Unicode preserved. Other native types are errors. Native findings arrays reach the shared findings codec without a Python-repr detour. The bridge never parses Python-literal text or adds a formatting call, and the caller's answer schema, finding schema, and citation checks apply unchanged.

Each finding requires exact `trace://` or `finding://` evidence.
Trace citations must resolve to an existing span.
When a citation includes an excerpt, the exact text must occur in that span or referenced finding.
Unknown, transformed, or fabricated identifiers are rejected.
An empty findings array means no submitted claim passed the evidence rules.
It does not prove the run was correct.

## Analyst Definitions

`AnalystDefinition` (`src/analyst/definition.ts`, exported from `@tangle-network/agent-eval/analyst`) is the declarative unit behind an analyst arm.
One definition value declares everything the arm can say to a model: the question, the task text, the `ReplyContract` row grammar, the `EvidenceProjection` (`inline` | `chunked` | `repl-variable` | `agent-tools`), a profile fragment (pinned model and reasoning-effort hints), the budget, and the repair-turn count.
`bindAnalyst(definition, transports)` compiles a definition plus a transport binding (`prime-bridge` or `model-owner`) into a runnable `AnalystBenchmarkRunner`.

The three benchmark arms are expressed this way:

| Arm | Definition builder | Projection | Repair turns |
|---|---|---|---|
| `direct` | `publicDirectAnalystDefinition(dataset, args)` | `chunked` (descending per-attribute byte caps) | 0 |
| `dspy-rlm` | `publicRlmAnalystDefinition(dataset, args)` | `repl-variable` (store bound as an engine REPL variable) | 1 (engine-internal typed repair) |
| `prime` | `primeCodeTraceAnalystDefinition(args)` | `inline` (serialized JSON with a capped refetch) | 0 or 1 |

`createPublicBenchmarkDirectRunner`, `createPublicBenchmarkRlmRunner`, and `createPrimeBenchmarkRunner` are thin shells over those builders, so no consumer changes.
The parity suite (`src/analyst/definition-parity.test.ts`) runs each compiled definition and its entry point over the same fixture rows with a fake transport and asserts byte-identical request bodies plus equal protocol digests.
A mismatch fails CI: expression loss between the declarative layer and the executing arm is caught by construction.
Do not loosen those assertions; report the construct that cannot be expressed and extend the definition slots instead.

`analystDefinitionProtocolSha256(definition)` digests the definition's protocol content; for an inline definition it equals the digest the prime arm records (`primeAnalystProtocolSha256()`).
`analystDefinitionAsymmetries(definitions)` compares arms on equal terms: it refuses a set whose definitions declare unequal repair turns (a retry is a second sample) and renders the declared differences — projection mode, reasoning effort, budget — beside each arm.
A definition a strategy cannot compile fails loud with `AnalystExpressivenessError` naming the construct.

`AnalystContext.probe` (`ExecutionProbe`) is the optional live-execution port: a runtime that owns a sandbox or checkout fills it so an analyst can run a bounded command against the run's produced state and read a typed outcome.
This package defines only the port; an absent probe means the analyst works from recorded evidence.

## Exact Runs

Call `AnalystRegistry.runExact()` when the caller, and not the registry, must own every execution choice.
The runnable minimum is [`examples/custom-trace-analyst`](../examples/custom-trace-analyst/).

The `analystIds` array is the execution order, and exact runs are serial.
A caller that needs recursive or concurrent scheduling composes exact runs through its own runtime rather than adding a second scheduler here.
Every option must be present, and `null` disables a channel on purpose, so a missing budget can never be read as an unlimited one.

An analyst reaches an exact run only when it declares `executionConfig`: canonical JSON for every behavior knob that `version` does not already bind.
The receipt stores a digest of it, so two runs that behaved differently cannot look identical.
`defineCustomAnalyst()` returns an exact-capable analyst when that field is present, and the built-in analysts already declare it.

Every other live component admitted to an exact run — the cost ledger, a registry hook, a registry chat client — carries an `ExactExecutionComponentIdentity`: a non-secret `id`, a `version`, and a canonical `config` object.
`snapshotExactExecutionComponentIdentity()` reduces each one to an `ExactExecutionComponentSnapshot`, which keeps `id` and `version` and replaces `config` with `config_digest`.
That is how a receipt names what ran without ever storing a credential.

Three rules govern what a finished exact run may claim.

1. Lifecycle hooks receive frozen snapshots. A hook observes the planned context; it cannot rewrite it.
2. Persisted results store configuration digests, never raw configuration. The plan records the exact equal or weighted allocation for every routed analyst, and archival validates each summary against that same plan.
3. Every receipt says whether it is `complete` or `failed`. A complete receipt must cover the whole plan. A failed receipt may cover only the prefix that ran.

Any failure after an exact run starts rejects with `ExactAnalystRunExecutionError`.
Its immutable failed receipt keeps the summaries, findings, usage, and cost that were already valid, so a late failure does not erase what was measured before it.

## Measure Analyst Quality

Measure the analyst on labeled traces before using its findings for automated changes.
At minimum, report issue recall, finding precision, exact evidence accuracy, trusted-negative false positives, repeat agreement, failures, calls, tokens, cost, and latency.

The certified reference for the shipping CodeTraceBench configuration lives in `benchmarks/trace-analysis/codetracebench-glm52-certified-20260801/` (pre-registered two-sealed-split protocol, all arms and paired CIs disclosed); cite numbers from there, never from spent dev splits.
Cross-run and pooled comparisons use `benchmarks/trace-analysis/tools/compare-analyst-runs.mjs`.

`runAnalystBenchmark()` compares any `AnalystBenchmarkRunner` implementations.
`agent-eval analyst-benchmark` runs the public AgentRx or CodeTraceBench adapters with:

1. an empty-finding baseline,
2. the scored analyst `--analyst` selects: the recursive DSPy RLM engine (`dspy-rlm`, default), the one-shot `direct` baseline, or the `prime` RLM coding agent behind an OpenAI-compatible cli-bridge (CodeTraceBench only; see [prime-analyst.md](./prime-analyst.md) for bridge prerequisites and the prime-vs-dspy reproduce commands).

```sh
agent-eval analyst-benchmark \
  --dataset codetracebench \
  --labels .artifacts/manifest.jsonl \
  --trace-dir .artifacts/traces \
  --artifact-dir .artifacts/results \
  --out .artifacts/analyst-run \
  --revision aa213b84ffb6690fc37ca15766d6ca174ec36d4d \
  --split verified \
  --model-owner-module ./dist/runtime-model-owner.mjs \
  --model deepseek-v4-flash \
  --python .venv/bin/python \
  --limit 20 \
  --seed 7 \
  --concurrency 1 \
  --max-cost-usd 5
```

The model-owner module exports `createModelExecutionOwner({ model, environment })` and returns `call`, `callRef`, `recordExecution`, plus exact pricing when the model is not in Agent Eval's catalog.
Runtime-backed products use that module to materialize one exact agent profile; the benchmark command never receives provider credentials or adds provider retries.

`--rlm-samples <k>` (CodeTraceBench, `dspy-rlm` only) runs the recursive engine `k` times per case and scores the step-level majority: a step survives when at least `ceil(k/2)` samples flag it, surviving steps reassemble into blocks, and the abstention fallback fires once, only when no step reaches the threshold.
Per-sample blocks, the full voting record, and per-sample cost land in the observation's runner metadata; `k` is recorded in the run identity and `result.json`.

`--instructions-file <path>` (`dspy-rlm` only) replaces the shipped recursive analyst instructions with the file's text — the certification path for optimizer-produced candidates.
The recorded protocol digest then binds the stock protocol digest to the override text's SHA-256, `result.json` records `instructionsOverrideSha256` under `inputs.execution`, and an unreadable or empty file fails the run before any model call.
With the flag absent the recorded digest is byte-identical to a stock run, so override runs and stock runs are never confusable.
The abstention fallback keeps the stock direct prompt either way.

The command writes every observation before producing `result.json` and `report.md`.
It can resume without repeating completed cases.
Dataset revisions, selected case IDs, input hashes, trace hashes, result artifacts, usage, errors, and comparison settings remain in the output.

Use fresh development cases while changing questions or instructions.
Report final quality only on an untouched holdout.
