# External agent quickstart

Run a campaign and an improvement loop in your own Node.js process. Use this example when you want to own dispatch, scoring and the decision to promote a change. The default run is offline.

## Install

Save [eval.mts](./examples/eval.mts) in an empty directory. Install the package and run the example there.

```sh
npm init -y
npm install @tangle-network/agent-eval
npm install --save-dev tsx
npx tsx eval.mts
```

## Run a campaign and an improvement loop

The candidate fixes both holdout cases in the example. Two cases are too few to justify a release. Inspect the gate decision as well as the score.

## Connect a real agent

Replace `existingAgent()` with your production SDK call, graph invocation, service, or local model.
Keep the adaptation in `dispatchWithSurface`: translate the surface and scenario into the agent's input,
forward cancellation, and return the artifact your judge scores.
Do not pass hidden answer keys or grading instructions into the agent request.
Keep execution failures as thrown errors rather than successful empty strings or task-score zeroes.

For the included OpenAI-compatible adapter, explicitly configure your endpoint, credentials,
a currently deployed model id, and its current per-million-token rates. For OpenAI directly,
the base URL is `https://api.openai.com/v1`. Then opt in:

```sh
# Set LLM_BASE_URL, LLM_API_KEY, LLM_MODEL,
# LLM_INPUT_USD_PER_MILLION and LLM_OUTPUT_USD_PER_MILLION in your shell.
npx tsx eval.mts --openai
```

This mode makes paid calls. It does not fall back to the fixture when a provider fails.
The maintained transport reports model identity, usage, retries, and failure receipts;
`ctx.cost.runPaidCall()` reserves for bounded output and the declared maximum attempts before dispatch.
Unknown usage is not invented, and `expectUsage: 'assert'` rejects missing dispatch evidence.
Set rates for your actual endpoint; local estimates are not provider invoices. Add cache-read/write
rates to `pricing` when applicable. Increase `maxTokens` and the explicit budget together when your model needs more output headroom.

For an existing multi-call agent, meter every paid call at the point where its receipt is available.
Do not set `expectUsage: 'off'` merely to make an uninstrumented paid agent appear to work.
For semantic scoring, use `llmJudge()` from `/contract` with a separate `ChatClient`;
see [judge verdicts](./verdicts.md). Judge failures must remain failures, not low task scores.

## Keep the useful boundaries

The same production execution function should serve your application and evaluation.
Candidate generation may use training cases, but final comparisons need separate cases;
real deployments also need representative data, calibrated judges, sufficient independent observations,
and an explicit approval policy. The tiny fixture is not release evidence.

`inMemoryCampaignStorage()` keeps campaign data in this process, and `InMemoryOutcomeStore` does the same
for downstream observations. Use `fsCampaignStorage()` and `FileSystemOutcomeStore` from the public barrels
when evidence must survive a restart. With durable campaign storage, include model, prompt, tools, and
configuration revisions in `dispatchRef` so different execution behavior cannot reuse a stale cache.

For real deployment feedback, use the actual production `RunRecord.runId` in `DeploymentOutcome.runId`
and record independently observed metrics. Do not relabel an evaluation score as a deployment outcome.
See [outcome validity](./outcome-validity.md), [campaign controls](./eval-surface-map.md), and
[evaluation integrity](./evaluation-integrity.md) for the next stage.
