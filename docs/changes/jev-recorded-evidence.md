# Recorded Jev evidence and live requests

The existing `/jev/protocol` entrypoint now exports `parseJevRecordedRequest` and its recorded request/question types. It reads historical Tangle observations containing null state or score levels without rewriting them. The same `parseJevResult` validates their answers, distributions, usage and original rubric. It does not certify the source of a saved record.

```ts
import {
  parseJevRecordedRequest,

No live validation is relaxed. The shared implementation has one question/result grammar and two explicit admission policies. New inference uses `parseJevRequest`; archive readers use `parseJevRecordedRequest`. Do not replace null with empty text in persisted evidence or hash a rewritten surrogate as the original request. Native JSON order, extension metadata and recorded decimal receipts remain caller-owned and unchanged.

```ts
import {
  parseJevRecordedRequest,
  parseJevRequest,
  parseJevResult,
} from '@tangle-network/agent-eval/jev/protocol'

const request = parseJevRecordedRequest(observation.request)
const result = parseJevResult(observation.result, request)
// Inspect or re-score result without model execution.

// Re-execution is different: it must meet today's provider contract.
const dispatchable = parseJevRequest(request) // rejects a legacy null state/score level
```
