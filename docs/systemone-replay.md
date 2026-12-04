# Inspect recorded System One evidence without new inference

The historical decoder from #897 is already the protocol owner. This example
uses that implementation; it adds no parser, SDK, ledger, database or replay
policy.

From a repository checkout with dependencies installed:

```sh
pnpm exec tsx examples/systemone-replay.ts request.json response.json
```

Historical null state and null score levels remain readable through
`parseSystemOneRecordedRequest`. They are still invalid for new paid calls through
`parseSystemOneRequest`. Do not cast a historical request to the live type, or change
its stored rubric just to satisfy today's admission schema.

The successful response may contain private trace evidence; select an appropriate
terminal or output destination and retain its existing access controls.

The same helper is importable from the example:

```ts
import { inspectSystemOneFiles } from './examples/systemone-replay'

const observation = await inspectSystemOneFiles('request.json', 'response.json')
// Apply an application-owned deterministic mapping to the retained answers.
```

Decoding does not authenticate the source, prove a model produced the result,
validate customer wallet settlement, authorize external actions, or grant
permission to issue another inference request. It also does not establish
served-model alias policy. Those decisions remain with the existing execution,
identity, billing and evidence owners. A different mapping may be evaluated
without paying for inference again; changed execution behavior needs its own
independent outcome check.

Run the normal example typecheck and existing recorded-protocol compatibility
suite before merge. The original implementation bundle recorded successful
execution against an archived fixture in a restored dependency tree; that is
not a replacement for current-head CI or live model-quality evidence.
