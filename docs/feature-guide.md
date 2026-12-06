# Feature Guide

Evaluation measures whether a result met its requirements, whether another attempt is warranted,
and whether a change improved outcomes. Use this page to pick a primitive; the linked guides own
the contracts.

## Which Primitive Should I Use?

| Problem | Use | Why |
| --- | --- | --- |
| “Did this single answer/draft pass?” | Judge or rubric | Fast quality signal for one artifact. |
| “Does generated code work?” | `BuilderSession`, `MultiLayerVerifier` | Build, test, and runtime checks catch failures judges miss. |
| “Should the agent keep trying?” | `runAgentControlLoop` | Budgeted `observe -> validate -> decide -> act` runtime; see [control runtime](./control-runtime.md). |
| “The agent should propose, verify, review, and revise.” | `runProposeReview` | Iterative propose/verify/review loop. |
| “Human feedback should become reusable eval data.” | `FeedbackTrajectory` | Captures approvals, rejections, edits, choices, metrics, and policy blocks; see [feedback trajectories](./feedback-trajectories.md). |
| “I want Vercel-style eval folders agents can add quickly.” | `loadEvalFixtureScenarios`, `planEvalFixtureRun`, `runCampaign` | Folder-per-eval DX with campaign scoring. |
| “Can this action run, or does it need approval?” | `evaluateActionPolicy` | Generic preflight for side effects, budgets, and required evidence. |
| “I need train/dev/test/holdout examples.” | `Dataset` plus feedback trajectory conversion | Stable splits and contamination control. |
| “Which optimization procedure wins?” | `compareOptimizationMethods` | Shared train/selection cases, then separate final cases. |
| “Improve a multi-turn agent with candidates from my runtime.” | `runImprovementLoop` | Caller-generated candidates plus a separate release rule. |
| “Improve an agent over conversations with a simulated user.” | `multishotRollout` with `selfImprove` | See [multi-turn optimization](./multi-turn-optimization.md). |
| “Does this skill or instruction block earn its place?” | `runSkillEval` / `agent-eval skill-usage` | See [skill eval](./skill-eval.md). |
| “Find why a regression happened.” | bisector, traces, run records | Narrows changes and preserves evidence; see [diagnosis](./diagnosis.md). |
| “Expose evals to another language.” | Wire protocol and Python client | HTTP/RPC boundary for non-TypeScript apps. |

## Recommended product shape

```text
user intent
  -> product adapter observes typed state
  -> runAgentControlLoop decides the next driver action
  -> worker executes in the real product environment
  -> validators and judges grade the new state
  -> FeedbackTrajectory records user/environment/reviewer signal
  -> datasets and optimizers replay the same adapter
```

Keep production state, validators, actions, budgets, and stop policies in the evaluation path.
Put reusable loop mechanics, traces, budgets, splits, and converters in `agent-eval`.
Put product state readers, action executors, approval policy, credentials, and UI storage in the
downstream repo. Prefer deterministic checks before LLM judges; keep holdout out of optimization;
budget every loop; treat side effects as downstream policy.

Adoption order: wrap one real workflow in `runAgentControlLoop`, add objective validators, emit
traces and feedback trajectories, replay as train/dev/test/holdout, then optimize and promote only
when held-out trajectories and product telemetry both improve. See [experiment](./experiment.md)
and the [eval surface map](./eval-surface-map.md).

## Examples

- `examples/same-sandbox-harness`: one workdir for install/build/test plus evidence inspection.
- `examples/eval-fixtures-quickstart`: Vercel-style fixture folders with dry-run plan and campaign cache reuse.
- `examples/trajectory-optimization`: full-trajectory optimization with a holdout gate.
- `examples/benchmarks`: benchmark adapter contracts and reference wrappers.
- `examples/compare-optimization-methods`: method comparison on shared cases.
