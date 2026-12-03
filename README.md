# `@tangle-network/agent-eval`

Run agent evaluations, compare changes on the same cases, and decide whether a candidate has enough evidence to release.

[![npm](https://img.shields.io/npm/v/@tangle-network/agent-eval.svg)](https://www.npmjs.com/package/@tangle-network/agent-eval)
[![pypi](https://img.shields.io/pypi/v/agent-eval-rpc.svg)](https://pypi.org/project/agent-eval-rpc/)
[![license: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

Eval runs in your TypeScript process.
You supply agent execution, judges, and model transports.
It records outputs, failures, costs, and evidence for each comparison.

## Install

Use Node.js 20.19 or newer.
This release line requires Interface 5 and Core 0.12.
Eval 0.212 remains the release line for Interface 4 and Core 0.11.
Eval 0.211 remains the release line for Interface 3.

```sh
pnpm add @tangle-network/agent-eval
```

## Contents

- [Quickstart](#quickstart) — score a change offline
- [Choose a workflow](#choose-a-workflow) — which API for which job
- [Automated improvement](#make-automated-improvement-accountable) — the held-out gate
- [Configure model calls](#configure-model-calls) — transports and pricing
- [Public imports](#public-imports-and-evidence) — what you can rely on

## Quickstart

This complete example runs offline.
Save it as `eval.mts`.

```ts
import { defineAgentEval } from '@tangle-network/agent-eval/contract'

interface SupportCase {
  id: string
  kind: 'support'
}

const evalKit = defineAgentEval<SupportCase, string>({
  scenarios: [
    { id: 'refund', kind: 'support' },
    { id: 'shipping', kind: 'support' },
    { id: 'cancel', kind: 'support' },
  ],
  agent: async (prompt, scenario) =>
    String(prompt).includes('ticket') ? `Ticket ${scenario.id}: on it.` : 'On it.',
  judge: {
    name: 'ticket-id',
    dimensions: [{ key: 'present', description: 'The answer includes the ticket id' }],
    score: ({ artifact, scenario }) => {
      const present = artifact.includes(scenario.id) ? 1 : 0
      return { dimensions: { present }, composite: present, notes: '' }
    },
  },
  baselineSurface: 'Answer politely.',
  expectUsage: 'off',
})

const baseline = await evalKit.evaluate()
const candidate = await evalKit.evaluate({
  surface: 'Answer politely and cite the ticket id.',
})

console.log('baseline:', baseline.aggregates.byJudge['ticket-id']?.mean)
console.log('candidate:', candidate.aggregates.byJudge['ticket-id']?.mean)
```

Run it with a TypeScript runner:

```sh
pnpm add --save-dev tsx
pnpm exec tsx eval.mts
```

```text
baseline: 0
candidate: 1
```

The baseline scores `0`; the candidate scores `1` on all three cases.
These scores describe the three examples.
They do not establish a release decision or performance on new tasks.
For a release decision, including the cases where the evidence justifies no change, see the [held-out gate example](./examples/held-out-gate/).

A **case** is one task.
A **surface** is the prompt, skill, or configuration being changed.
A **judge** scores the agent's result.

`expectUsage: 'off'` applies because this example makes no paid calls.
Set `expectUsage: 'assert'` for paid agents so missing dispatch receipts become execution failures.
The [runnable example](./examples/evaluate-a-change/) uses the same evaluation.
The [existing-agent example](./examples/foreign-agent-quickstart/) shows how to connect your agent and record model usage.

## Choose a workflow

Pick the next maintained path from the [example index](./examples/README.md) or the [surface map](./docs/eval-surface-map.md) (`/contract`, `/campaign`, `/experiment`, `/meta-eval`, `/analyst`).
Trace analysts (RLM) live in the [`@tangle-network/agent-runtime` analysts guide](https://github.com/tangle-network/agent-runtime/blob/main/docs/analysts.md).

## Make automated improvement accountable

Use reusable evaluations for development feedback.
For a direct edit, compare the baseline and candidate on the same cases.
Add stronger controls when a result must support performance on new tasks or an adaptive release decision.

These controls check the evidence behind a result.
They do not establish that an optimizer beats a direct edit or simple search.
The host must enforce access isolation and author/auditor separation.
A digest records identity; it cannot prove secrecy or that a benchmark represents future users.

API, claim/final-evidence rules, and search-ledger receipts live in [evaluation integrity](./docs/evaluation-integrity.md) and the [search ledger](./docs/search-ledger.md).
Gate decisions and composition are in [concepts](./docs/concepts.md).
Prior measured self-improvement evidence is archived in the [historical evidence audit](./archive/2026-09-13-self-improvement-evidence-audit.md).

## Configure model calls

Pass a `ChatClient` to model judges, analysts, and adapters.
Eval obtains credentials from the values you supply; it does not search your environment.

```ts
import { createChatClient } from '@tangle-network/agent-eval/contract'

const chat = createChatClient({
  transport: 'openai-compatible',
  baseUrl: 'https://router.example/v1',
  apiKey: process.env.MY_ROUTER_KEY,
  defaultModel: process.env.EVAL_MODEL_ID,
})
```

Use your deployed model identifier and preserve the returned `servedModel` identity and cost receipt.
For an existing SDK, use `transport: 'custom'` with your `chat` callback and an explicit `maximumAttempts`.
Agent Runtime callers can bind `profileChatClient()` from `@tangle-network/agent-runtime/kernel`.
Eval has no dependency on Runtime.

Official GEPA, SkillOpt, and DSPy integrations use a Python bridge.
Their maintained installation instructions and execution contracts are in [campaign proposers](./docs/campaign-proposers.md).
The [Python client](./clients/python/README.md) and [wire protocol](./docs/wire-protocol.md) support other-language consumers.

## Public imports and evidence

Use `/contract` for a product integration, `/campaign` for execution controls, `/experiment` for registered decisions, and `/meta-eval` for evaluator checks.
Export names, specialist subpaths, and examples are listed in the [surface map](./docs/eval-surface-map.md).

Published measurements live in the [evidence registry](./evidence/README.md).
[The charter](./docs/charter.md) defines package ownership and the remaining research boundaries.

## Development

Read [AGENTS.md](./AGENTS.md) first: dependency boundaries, ledger canonicalization, and local conventions apply to every change.

```sh
pnpm install
pnpm build
pnpm typecheck
pnpm typecheck:examples
pnpm typecheck:scripts
pnpm lint
pnpm test
pnpm verify:package
```

Build before checking examples because they resolve the package's generated declarations.
The [Python development guide](./clients/python/README.md#development) gives the locked commands for each optimizer environment.

## License

MIT.
