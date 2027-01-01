# Recorded System One evidence and live requests

The existing `/systemone/protocol` entrypoint now exports `parseSystemOneRecordedRequest` and its recorded request/question types. It reads historical Tangle observations containing null state or score levels without rewriting them. The same `parseSystemOneResult` validates their answers, distributions, usage and original rubric. It does not certify the source of a saved record.

```ts
import {
  parseSystemOneRecordedRequest,
  parseSystemOneRequest,
  parseSystemOneResult,
} from '@tangle-network/agent-eval/systemone/protocol'

const request = parseSystemOneRecordedRequest(observation.request)
const result = parseSystemOneResult(observation.result, request)
// Inspect or re-score result without model execution.

// Re-execution is different: it must meet today's provider contract.
const dispatchable = parseSystemOneRequest(request) // rejects a legacy null state/score level
```

No live validation is relaxed. The shared implementation has one question/result grammar and two explicit admission policies. New inference uses `parseSystemOneRequest`; archive readers use `parseSystemOneRecordedRequest`. Do not replace null with empty text in persisted evidence or hash a rewritten surrogate as the original request. Native JSON order, extension metadata and recorded decimal receipts remain caller-owned and unchanged.
