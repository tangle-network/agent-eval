# Trace analysis

Start with the decision the trace must inform and the span or source field that could settle it. Use a deterministic query for an exact fact. Choose an analyst when the question requires following evidence across events. [Runnable analyst example](../examples/custom-trace-analyst/)

## Install

```sh
pnpm add @tangle-network/agent-eval
```

For the DSPy engine:

```sh
python -m venv .venv
.venv/bin/pip install "agent-eval-rpc[dspy]"
```

Choose the Node engine for a bounded investigation over the trace store. Choose the DSPy engine when the analysis needs a Python interpreter. Record the engine and dependency revision with quality measurements; a change in the reasoning loop can change the result.

## Build an engine without Python

Bind the model and transport supplied by the caller. Decide the spending limit and how failed attempts will appear in usage before dispatch. [Node example](../examples/custom-trace-analyst/index.ts)

## Answer one question

Ask for one checkable finding about an identified run. Retain the cited evidence and enough context for another reader to distinguish an observation from its proposed explanation. `askTraceQuestions` takes a list of such questions about one agent or a team, checks each answer with a second reader and returns one flat row for each. [Ask questions of a recorded run](./team-questions.md)

## Define a reusable analyst

Put the product decision, investigation question, permitted evidence and limits in its versioned definition. Keep credentials and accounting with the execution owner. A question that requires a missing field or capability should expose that gap. [Definition](../src/analyst/definition.ts)

## Run the built-in set

Choose analysts whose questions apply to this run. For a Runtime consumer, validate the resulting registry at its integration boundary. [Built-in and custom definitions](./prime-analyst.md)

## Trace tools

Give an adapter the shared [tool schemas and handlers](../src/trace-analyst/tools.ts). Choose the narrowest read that can answer the question.

### Original source fields

When a span contains a shortened value, request the original field by its locator. The source owner must authorize the requested field, bind the immutable record and source bytes to their digests, and respect cancellation. An unavailable field is an evidence gap. [Source boundary](../src/trace-analyst/store-boundary.ts) · [Source-read cases](../src/trace-analyst/source-read.test.ts)

## Result contract

Check that the cited event or source field supports the specific finding. A well-formed answer can still reach the wrong conclusion about the run.

## Analyst definitions

When two engines interpret a definition differently, identify the missing concept in the definition before changing the parity expectation. [Definition comparison](../src/analyst/definition-parity.test.ts)

## Exact runs

Link a conclusion to the run, analyst definition, execution identity and dataset split that produced it. Preserve failures when comparing engines.

## Measure analyst quality

Before using findings to change software automatically, measure missed issues, incorrect findings, exact evidence accuracy, false positives on trusted negatives, repeat agreement and failures. Compare these with calls, tokens, spend and elapsed time. Develop on fresh development cases, then report the untouched holdout. [Preregistered comparison and results](../benchmarks/trace-analysis/codetracebench-glm52-certified-20260801/) · [Comparison tool](../benchmarks/trace-analysis/tools/compare-analyst-runs.mjs)

## Run the analyst benchmark

The benchmark loads the assignment solver before timing or running a case. A standalone campaign judge loads it on its first labeled comparison. Importing the analyst API alone leaves the solver unloaded.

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
  --model deepseek/deepseek-v4.1-flash \
  --python .venv/bin/python \
  --limit 20 \
  --seed 7 \
  --concurrency 1 \
  --max-cost-usd 5
```
