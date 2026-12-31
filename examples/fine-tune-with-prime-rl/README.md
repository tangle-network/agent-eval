# Fine-tune a model on agent-eval data with Prime Intellect's `prime-rl`

End-to-end demo: take the run records from an agent-eval campaign, filter to
high-quality completions, project them into the SFT format `prime-rl` consumes,
and kick off a fine-tune run on a small open model.

This is the bridge from "we collected data while running our agents" to "we
have a fine-tuned model that's better at the task." It closes the loop the
auto-research thesis depends on.

## Honest scope

- **`prime-rl` is online async RL + SFT.** It supports GRPO/GSPO/OPO/RLOO/CISPO + SFT.
- **It does NOT support DPO or PRM trainers natively.** Online GRPO uses a live
  `verifiers.Environment`, not an offline `(prompt, completions[], rewards[])` JSONL.
- **The clean fit between agent-eval and prime-rl is SFT.** The other agent-eval
  exporters (`toDpoRows`, `toGrpoRows`, `toPrmRows`) target other trainers
  (HuggingFace TRL for DPO/PRM, custom verifiers env for offline GRPO).

This example covers the SFT path because that's what's runnable end-to-end
today. Other paths are listed under "Next steps."

## Architecture

```
agent-eval campaign
  → RunRecord[] (collected during your real eval sweeps)
  → filter to high-quality runs (rejection sampling SFT)
  → mintRolloutRows(records, traceStore)
  → MintedRolloutLine[]
  → toSftRowsWithLookups({ promptOf, completionOf, systemOf })
  → JSONL on disk
  → prime-rl SFT trainer
  → fine-tuned checkpoint
```

The fine-tuned checkpoint becomes the new baseline model for the *next*
agent-eval campaign. Loop closed.

## Running this demo

Requirements:

- 1 NVIDIA GPU (any model that can hold Qwen3-0.6B in memory; ~4GB VRAM)
- `uv` (Python package manager)
- `prime-rl` cloned + `uv sync --all-extras`

Steps:

```bash
# 1. From the agent-eval repository root:
pnpm tsx examples/fine-tune-with-prime-rl/export-sft.ts \
  --runs examples/fine-tune-with-prime-rl/synthetic-runs.jsonl \
  --out /tmp/prime-rl-demo/sft-data.jsonl \
  --min-score 0.7

# Output:
#   ✓ read 8 runs from examples/fine-tune-with-prime-rl/synthetic-runs.jsonl
#   ✓ filtered to 6 high-quality (score ≥ 0.7) runs
#   ✓ wrote 6 SFT rows to /tmp/prime-rl-demo/sft-data.jsonl
#   ✓ wrote prime-rl config to /tmp/prime-rl-demo/sft-data.prime-rl-sft.toml

# 2. Run prime-rl SFT (in a clone of prime-rl):
cd ~/code/prime-rl
uv run sft @ /tmp/prime-rl-demo/sft-data.prime-rl-sft.toml

# Output: a checkpoint at outputs/weights/step_<N>
```

Create the output directory first (`mkdir -p /tmp/prime-rl-demo`), or point `--out` anywhere else.

## What the example produces

`export-sft.ts` produces two artifacts:

1. **`sft-data.jsonl`**: one row per filtered run, in the messages-list format
   prime-rl's SFT trainer consumes:
   ```json
   {"messages": [{"role": "system", "content": "..."}, {"role": "user", "content": "..."}, {"role": "assistant", "content": "...", "weight": 1}], "message_loss_mask": [1, 1, 1], "tools": []}
   ```
   prime-rl reads `message_loss_mask` under its default column name, so the config needs no line for it.
   A 0 keeps a copied message as context and out of the loss. prime-rl ignores `weight`; without the mask it would imitate copied assistant turns.
2. **`sft-data.prime-rl-sft.toml`**: a 15-line config pointing at the JSONL file:
   ```toml
   max_steps = 100
   [model]
   name = "Qwen/Qwen3-0.6B"
   [data]
   name = "/abs/path/to/sft-data.jsonl"
   seq_len = 4096
   batch_size = 32
   [optim]
   lr = 2e-5
   ```

Only `search`-split rows export by default; the exporter is fail-closed, and the script stops on an empty export instead of writing a blank training file.

## Adapting for your real campaign

Replace `synthetic-runs.jsonl` with the `RunRecord` rows of a real `runCampaign`; `campaignToRunRecords` from `@tangle-network/agent-eval/rl` converts its result.
The script reads NDJSON and mints each scored record into the canonical rollout format before export.
Every record needs a `runId`, either `outcome.searchScore` or `outcome.holdoutScore`, and one of:

- top-level `prompt` + `completion` fields on the record, OR
- a custom `--prompt-key` and `--completion-key` flag naming other top-level
  fields, OR
- a custom lookup callback (read the source: this is a 5-line change).

`outcome.raw` is numeric-only by contract, so trajectory text never lives there.

Most consumers store prompt/completion text in their `TraceStore` or raw
event log, not on the `RunRecord` directly (which only carries hashes). For
those cases, use `iterateRawCalls(rawSink)` from
`@tangle-network/agent-eval/traces` to recover the text from the raw HTTP
event log and join it back to the run records by `runId`.

## Next steps (not in this demo)

- **DPO training:** mint rollout lines, derive preference triples with `extractPreferences`, then route them through
  `toDpoRows` from `@tangle-network/agent-eval/rl` to HuggingFace TRL's
  `DPOTrainer`. Different trainer, same data pipeline.
- **GRPO training:** wrap agent-eval's `StageVerifier` as a
  `verifiers.Environment` and let prime-rl's online GRPO call into it. Larger
  integration; out of scope for this example.
- **PRM training:** build step rewards with `extractStepRewards`, then route
  `prmTrainingPairs` through `toPrmRows` to a custom PRM trainer (HuggingFace TRL
  or in-house). Out of scope here. A step's `StepReward.contextDigest` covers what
  was observable when it started: the run's scenario id, the start of every
  earlier span, the end of every span that had already ended, and its own input.
  `prmTrainingPairs` groups steps by that digest, then by `actionDigest`, takes
  each action's mean reward, and emits one triple for two actions whose means
  differ by at least `minMargin`, represented by steps from two different runs.
  A step without a context digest (including any step of a run with no scenario
  id of its own) is counted in the result and never paired, so runs from
  unrelated tasks never form a pair. `toPrmRows` checks the realness gate of
  every run behind both means.

## Files

- `README.md`: this file.
- `export-sft.ts`: the export script.
- `synthetic-runs.jsonl`: example input data (`search`-split, current
  `RunRecord` shape); replace with your own campaign output.
