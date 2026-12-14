# Harness ablation of the shipping CodeTraceBench analyst prompt (pre-registered 2026-12-09)

Which parts of the shipping recursive analyst prompt pay for themselves?
This directory runs `runHarnessAblation` over that prompt on recorded real cases and reports, per component, `remove`, `keep` or `inconclusive` with the paired score and cost intervals.
Everything below is fixed before any case runs.

## Profile and components

The full profile is the certified analyst instructions: `publicBenchmarkRlmInstructions('codetracebench')`, sha256 `d3829fb8…` ([certified run](../codetracebench-glm52-certified-20260801/README.md)); `ablation.ts variants` refuses to write anything else.
Components are passages of the task prompt. The runner contract (tool use and the finding encoding) is never removed.

| Component | Kind | Passage removed |
| --- | --- | --- |
| `neighbor-check` | prompt-section | the line starting `Neighbor check:` |
| `completeness-check` | prompt-section | the line starting `Completeness check:` |
| `counterfactual-check` | prompt-section | the line starting `Counterfactual check:` |
| `width-check` | prompt-section | the line starting `Width check:` |
| `over-blocking-warning` | emphasis | the sentence `Over-blocking drastically hurts your precision.` |
| `verify-every-step` | emphasis | the sentence `Because of this, carefully verify every step between first_step and last_step.` |

Variants: the full prompt, each component removed alone, and all six removed (8 variants).

## Cases and execution

- Cases: the certified mini-SWE holdout-2 split, 32 trajectories (30 with incorrect-step labels), rebuilt from the public dataset `NJU-LINK/CodeTraceBench` at revision `aa213b84…`. `labels.py` takes the label rows verbatim from the pinned manifest and reports whether they hash to the certified labels digest `2db46579…`; every imported trace must match the sha256 the certified run recorded for it, or the run stops before any model call.
- Execution: the certified settings. `dspy-rlm` analyst on glm-5.2, 2 repetitions, seed 0, one recursive sample, 8192 output tokens, 20-minute case deadline, official scorer.
- The holdout-2 split is spent for performance claims about this configuration family. This run makes none: it compares variants of one prompt with each other on the same cases.

## Decision rule

- Score: per-case F1 under the official scorer. The independent unit is the task cluster (`clusterId`, as in the certified analysis; on holdout-2 every trajectory is its own cluster), and repetitions and trajectories are averaged within it. Label-empty cases have no F1 and are left out of both sides. A recorded analyst failure has no score; a failure under the removed variant blocks `remove`.
- Cost: the analyst's recorded dollars per case (`decideOn: 'usd'`). A case without a recorded cost is unknown, never zero.
- Margin: 0.05 per-case F1. A component is `remove` when removing it keeps the paired F1 interval above −0.05 and reliably lowers the cost; `keep` when removing it reliably lowers F1, or holds F1 and reliably raises the cost; otherwise `inconclusive`.
- Confidence: family 0.95 over the seven decisions, Bonferroni-split (0.9929 per decision).
- Every interval (F1, dollars, tokens) is reported, so a reader can apply another margin. Seconds are not decided: cells replay recorded runs, so the preset's wall clock is not the analyst's. Mean recorded latency per variant is reported instead.

## Run

In a sandbox with network access, from a checkout of the merged commit:

```bash
MODEL_OWNER_MODULE=<module exporting createModelExecutionOwner> \
ABLATION_OUT=<output directory> TOTAL_CAP_USD=100 \
benchmarks/trace-analysis/harness-ablation-20261209/run.sh
```

`run.sh` installs from the lockfiles, rebuilds and checks the inputs, runs the analyst once per variant (each capped at `TOTAL_CAP_USD` / 8; re-running resumes), then runs `ablation.ts decide`. Expected spend: the certified holdout-2 arm cost $7.96 per 64 case-runs, so about $64 for 8 variants.

Outputs in `ABLATION_OUT`: `runs/<variant>/result.json` (the analyst benchmark's own records), `ablation.json` (every decision with both intervals, per-variant spend and latency) and `ablation.md` (the table).
