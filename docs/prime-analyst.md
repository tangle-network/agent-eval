# Prime Analyst Runner

The `prime` analyst runs an RLM coding agent as a trace analyst through an OpenAI-compatible cli-bridge.
It is the third scored arm of `agent-eval analyst-benchmark`, beside the recursive `dspy-rlm` engine and the one-shot `direct` baseline, and it exists so the prime-vs-dspy comparison is reproducible from this repository alone.
It speaks the CodeTraceBench failure-block contract only; `--analyst prime` with `--dataset agentrx` is rejected.

Implementation: `src/analyst/benchmark-runner-prime.ts` (`createPrimeBenchmarkRunner`) binds the CodeTraceBench block grammar to the shared protocol in `src/analyst/prime-protocol.ts` and `src/analyst/prime-bridge-transport.ts`.
The arm is declared as `primeCodeTraceAnalystDefinition()` and the creator is a thin shell over it; see the Analyst Definitions section in [trace-analysis.md](./trace-analysis.md).
Wiring: `--analyst prime` in `src/analyst/benchmark-command.ts`.

## What the runner does

Every runner of the benchmark gets the same label-free trajectory and final-verification spans.
For each case the prime runner:

1. Puts the full `viewTrace` projection into the prompt as JSON, because prime has no trace tools. A trace too large for that is read in chunks with a cap per attribute, and the case fails if it still does not fit.
2. Sends one message to `<bridge>/v1/chat/completions` with the task definition, the reply format, the trajectory and the final-verification spans.
3. Reads the reply's JSON object (`answer` and `blocks`), checks each block, and turns the accepted ones into one scored finding per step with `expandCodeTraceFailureBlocks`. A malformed reply gets one repair call, unless repair is turned off.

## Reproduce: prime vs dspy-rlm on the same rows

```sh
# Arm 1: prime through the cli-bridge (no model-owner module; the bridge owns execution)
agent-eval analyst-benchmark \
  --dataset codetracebench \
  --analyst prime \
  --bridge-url http://localhost:4181 \
  --labels .artifacts/manifest.jsonl \
  --trace-dir .artifacts/traces \
  --artifact-dir .artifacts/results \
  --out .artifacts/prime-run \
  --revision aa213b84ffb6690fc37ca15766d6ca174ec36d4d \
  --split verified \
  --model prime/zai/glm-5.3 \
  --timeout-ms 1200000 \
  --limit 20 \
  --seed 7 \
  --concurrency 1

# Arm 2: the recursive DSPy engine on the SAME rows (same labels/limit/seed)
agent-eval analyst-benchmark \
  --dataset codetracebench \
  --analyst dspy-rlm \
  --labels .artifacts/manifest.jsonl \
  --trace-dir .artifacts/traces \
  --artifact-dir .artifacts/results \
  --out .artifacts/dspy-run \
  --revision aa213b84ffb6690fc37ca15766d6ca174ec36d4d \
  --split verified \
  --model-owner-module ./dist/runtime-model-owner.mjs \
  --model opencode/zai-coding-plan/glm-5.3 \
  --python .venv/bin/python \
  --timeout-ms 1200000 \
  --limit 20 \
  --seed 7 \
  --concurrency 1
```

Each run's `result.json` holds the summary of its own arm.

## Protocol notes

- **One bounded repair turn.**
  A structurally malformed reply (no parseable JSON object, or no `blocks` array) gets exactly one stateless follow-up call carrying the malformed reply plus the output contract — never the trajectory — mirroring the dspy arm's typed-adapter repair so both arms face the same structured-output affordance.
  Still malformed after repair = failed observation with a typed error (`PrimeMalformedReplyError`), recorded exactly as a dspy-rlm failure is.
  Zero valid blocks from a well-formed reply is an honest null, not a failure.

- **Oversized traces fall back to chunked projection.**
  When the full `viewTrace` response is oversized, or the rendered JSON exceeds the 360k-char inline budget, the runner re-projects every span through chunked `viewSpans` at a 1200-byte per-attribute cap, in store order, and fails loud if any span drops or the result is still oversized.

- **Usage receipts.**
  Token counts are the bridge's exact reported counts; USD is a rate-based estimate from the model's catalog rates (for `prime/zai/glm-5.2`, the z.ai coding-plan list rates: 0.6/2.2 USD per million input/output tokens).
  A reply without usage stays uncaptured — never a silent zero — and a repair turn's usage merges into the case's receipt, poisoning each side independently so a measured count survives a missing partner.
  A reply that reports only one side lands in `AnalystUsageReceipt.partialTokens` with `tokens: null`, `cost` uncaptured, and the reported side priced into `knownCostUsd` as a lower bound: `RunTokenUsage` has no nullable side, so carrying a one-sided count in `tokens` would mean writing a zero nobody measured.
  When the bridge reports `estimated: true` — it derived the counts from character lengths because the backend CLI reported none — the receipt carries `tokensEstimated: true`, which is what separates a rate estimate over exact tokens from one over derived tokens.
