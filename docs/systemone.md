# System One evaluations: products, judges, and analysts

System One is a typed decision protocol: a request carries `state` and named questions (noul
yes/no, choice, or score rubric), and the answer is a probability for every allowed option.
TypeSafe published it with Jev; Cloudflare Workers AI (Clef, Clef-flash) and Perplexity's
Decisions API (pplx-decider) serve models on the same wire format. This package owns what a

```ts
import { systemOneEvaluator } from '@tangle-network/agent-eval/systemone'

const evaluate = systemOneEvaluator({
  evaluate: async (request, { signal, idempotencyKey }) => {
    const response = await fetch(`${routerOrigin}/v1/systemone`, {
      method: 'POST',
      signal,
      headers: {
        Authorization: `Bearer ${scopedRouterKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify(request),
    })
    if (!response.ok) throw new Error(`System One request failed: ${response.status}`)
    return response.json()
  },
  pricing: reviewedTokenPricing, // An estimate, not a provider-observed charge.
})

const result = await evaluate({
  model: selectedModel, // a native_evaluation id from Router's /v1/models
  state: { requirements, evidence },
  questions: {
    supported: { type: 'noul', instructions: 'Does the evidence support the claim?' },
    next: {
      type: 'choice',
      instructions: 'Choose the next step using the evidence',
      criteria: {
        inspect: 'Evidence is missing or contradictory',
        finish: 'The requirements are satisfied',
      },
    },
  },
}, { signal, costLedger })

result.value.answers.next.choice // 'inspect' | 'finish'
result.value.answers.next.probabilities.inspect // number
result.receipt // Existing CostLedger receipt, separate from native answers.
```

`prepareSystemOneDomainMatch` builds a frozen three-question classification for products that need
relevance, a caller-owned category, and an exact source segment. `assessSystemOneDomainMatch`
revalidates the retained answer and returns `match`, `no_match`, or `uncertain` without another
model call. It does not choose a domain taxonomy, threshold, credential, endpoint, or effect.

```ts
const prepared = prepareSystemOneDomainMatch({
  version: 'health-v1',
  model: selectedModel,
  intent: 'Find personal health correspondence, not general wellness marketing.',
  categories: { lab_result: 'A medical laboratory result', appointment: 'An appointment' },
  evidence: [{ id: 'email-1', text: emailText }],
  coverage: 'complete',
  thresholds: {
    matchAtLeast: 0.8,
    noMatchAtLeast: 0.8,
    categoryAtLeast: 0.7,
    sourceAtLeast: 0.7,
    minimumMargin: 0.2,
  },
})
const observation = await evaluate(prepared.request, { signal, idempotencyKey })
const decision = assessSystemOneDomainMatch(prepared, observation.value)
```

A positive match requires the match, category, and source questions to pass their thresholds and
margins. Missing evidence stays unresolved; partial evidence can support a match but cannot refute
one. The report retains native probabilities and an exact host-supplied evidence segment. Those
probabilities are not calibrated domain confidence, and a result never authorizes storage, hiding,
sending, deletion, or another effect. Re-assessing the same prepared input and retained answer is
an offline replay, not new inference.

The wire format is the same for every provider; how each reports its numbers is not. A
provider's raw result goes through `normalizeSystemOneResult(raw, request, profile)` and then
the strict `parseSystemOneResult`. The route owner supplies the profile.

| Recorded 2026-10-04 | Rounding | `confidence` as returned | Profile |
| --- | --- | --- | --- |
| TypeSafe `jev-1.13.0` | 2 decimals. Probabilities sum to 1; the score is not always their expectation (8.79 against 8.86). | `systemOneConfidence` (153 of 153 recorded answers within rounding) | `{ decimals: 2, confidence: 'canonical' }` |
| Cloudflare `clef`, `clef-flash` | 4 decimals, each probability rounded on its own. Wrapped in Workers AI's `{ result, success, errors, messages }`. | (Σp² − 1/n)/(1 − 1/n) | `{ decimals: 4, confidence: 'provider-defined' }` |

The recordings are `tests/fixtures/systemone/providers-2026-10-04.json`, checked by
`tests/systemone-providers.test.ts`. Without normalization, the strict parser refuses both
recorded TypeSafe score answers and both recorded Clef score answers.

- An answer that already passes the strict checks keeps its probabilities and score.
- An answer that fails them only within the declared rounding is repaired. A distribution whose
  sum is more than 1e-4 from 1 is divided by its sum. A score becomes the expectation of the
  distribution.
- Error beyond the rounding throws `SystemOneResponseError`; it is a provider defect. The
  bounds are n half-units for the sum and half a unit plus one unit per level index for the score.
- With `confidence: 'provider-defined'`, the provider's value moves to `provider_confidence` and
  `confidence` becomes `systemOneConfidence(probabilities)`, so every route reports the same
  function of its probabilities: TypeSafe's published formulas
  (https://docs.typesafe.ai/confidence).
- Noul answers never change. `noul` is the probability of yes for every provider.

`asJudge({ name, version, dimensions, evaluate, map, record? })` returns the existing
`JudgeConfig`. The evaluator receives `{ artifact, scenario }` and execution context.
`map(value, input)` returns the application's `JudgeScore` on its chosen scale.
`record(result, input)` can persist the full distribution and receipt before reduction.

`asAnalyst({ id, version, description, inputKind, cost, evaluate, map, record? })`
returns the existing `Analyst`. The evaluator receives the input, evaluation context,
and analyst context. `map(value, input, analystContext)` creates evidence-backed
findings. Use the existing `makeFinding` factory and real event/span/artifact references.
An empty finding list is valid; an inference failure is not a clean review.

`asAnalyst` and `systemOneAnalyst` accept optional `executionConfig` for the exact
registry path. Supply canonical JSON for effective transport identity and controls
not already bound by `version`. The factory detaches this declaration; the exact
registry records its digest. Omitting it still refuses exact execution before the
transport runs. This declaration supplies no observed model identity or usage.

The optional `systemOneJudge` and `systemOneAnalyst` conveniences accept static questions or a
question-producing function. State renderers may be async. Judge renderers receive
the evaluation context; analyst renderers and finding mappers receive the effective
cancellation/deadline signal. Rendering must honor that signal during external work.
Both conveniences accept a `record` callback for the complete observation.

For a numeric rubric, `systemOneJudge` defaults to `normalizedSystemOneScore`: equally spaced
score expectations on [0,1], noul values unchanged, and an optional weighted mean.
It emits no canned notes. Supply `map` for choice utilities, different scales, or
critical-failure policies. Dynamic questions and custom mappings require explicit
stable output `dimensions`; changing intermediate questions must not silently change
the metric being compared. Bump `version` when opaque renderers or mappings change.
Optional undefined fields from SDK builders hash like the JSON they send. Invalid
JSON evidence, including Map, Date, cycles, and non-finite numbers, is rejected rather
than silently changed before inference. Convert timestamps explicitly to strings.

Use the caller's existing `costLedger`, signal, run tags, and phase. A capped ledger
requires a genuine transport-enforced maximum charge, not a guessed cost ceiling.
One injected call represents one paid attempt; do not hide retries at multiple layers.
An idempotency header is correlation, not proof of upstream inference deduplication.
Router charges the inference. Eval records attribution and must not charge it again.

The shared analyst adapter uses an explicit `AnalystContext.costLedger` first. If
none is supplied, an explicit `budgetUsd` creates an account for that invocation.
Otherwise the evaluator keeps its configured ledger, including its cumulative cap
across direct calls, judges, and analysts. An absent analyst budget never creates a
fresh unlimited account that overrides the configured one. This precedence is the
same for System One and other classifiers. A per-analysis budget replaces the default
account; it is not an additional child limit. Pass the shared run ledger explicitly
when the whole run must conserve one authority. Only trusted host code should choose
or replace that authority.

`evaluate(request, { callId, costLedger, signal })` may supply the existing ledger's
physical paid-call identity. It reaches both `receipt.callId` and the transport's
`idempotencyKey`. Omit it for a newly allocated identity. Duplicate pending or settled
calls in the same ledger are refused before another dispatch; they do not return a
cached result. Preserve a retained observation for replay, and allocate a different
physical-attempt identity only when a retry is explicitly authorized. This adds no
cross-credential workflow recovery or provider-side deduplication guarantee.

Usage settles before answer validation and mapping. Failed parsing or mapping never
undoes paid work. Persisted observations remain available even if cancellation prevents
their reduction to a decision. Unknown costs are not measured zero. `record` is a
persistence seam, not an automatic cache: callers own storage, authorization, replay
identity, and resume policy.

A policy may drive a route only with independent labeled evidence: positive
`gold_n`, finite Cohen κ meeting `DECISION_POINT_MIN_KAPPA` (owned in
[`decision-point.ts`](../src/decision-point.ts)) and `evidenceRefs`.
`decisionQuestionDigest({ id, version, model, servedModel, name, question })` binds that
evidence to the authored question, option order and model. Changed served model
identity, absent/stale calibration, ties and below-threshold answers escalate.
κ measures label agreement; the joined outcome curve measures probability
reliability. Do not describe one as proof of the other.

Supply `ledger: openFindingsLedger({ path })` from `/analyst` and the existing
`SystemOneEvaluatorOptions` as `evaluator`. `decide` accepts `runId`,
`invocationId`, `layer`, `consumer`, `state`, `scope`, `at`, and `evidenceRefs`,
plus the existing evaluation context for cancellation, spending and receipts.
Inspect the typed `succeeded` result before reading its `value`.

An evaluator failure escalates the decision. The durable record distinguishes
`rate-limited`, `timeout`, `unparseable`, `cancelled`, and `evaluation-failed`.
A custom HTTP evaluator can attach the numeric `status` or `statusCode` to its
error and preserve that error as the `cause` when wrapping it. Reopening the
ledger and repeating the invocation returns the recorded outcome.

`servedModel` is what the transport says answered. The chat transport for a judge,
`chatSystemOneTransport`, answers `UNREPORTED_MODEL` when its client cannot say, and
your own transport can too. The record then has a null `servedModel`, which matches no
certificate, so the decision escalates. The record holds
no state text, only its digest, and the evaluator receives the state unredacted: call
`redact` first if the model must not see part of it.

The findings ledger is the sole persistence owner. Every invocation appends a
1.1.0 intent with a unique owner token before the model is called. Competing callers cannot both
infer. Completed calls record state/input/definition digests, the policy and
calibration identity, requested/served model, probabilities, recommendation and
receipt. Failed or cancelled evaluations record escalation with accounting when
available. A persistence failure returns a typed error and withholds action.
Exact `(point id, runId, invocationId)` replay reuses the original result, across
restart; changed inputs or definitions conflict. The input includes its original
`at`, so callers retain it. The journal's normal lock/dead-owner rules apply.

An intent without a result escalates every time, because its process may have paid
before it died. To evaluate it again under its own id, so later outcomes still join,
pass `decide(invocation, { resume: 'after-restart' })`. Each resume name evaluates at
most once, however many callers use it; if that attempt dies too, pass a new name.
The first result recorded is the decision. A later one is kept with its receipt as a
`decision-superseded` finding, and `reliability().attempts` counts every evaluation
reserved, since each may have been paid for. A recorded result, even a failed one,
replays and is never evaluated again; retry a failure under a new invocation id.

The cost ledger admits a call before its intent is reserved. A call it refuses reserves
and records nothing, so the same invocation or resume name can be used again:

- `budget-exhausted`: the call does not fit the budget. Ask again with a ledger that has budget.
- `unavailable`: with a persisted `costLedger`, a killed call is still pending there, and
  blocks all new paid work. The message names its call id. Look the call up with the
  provider, settle it with `costLedger.reconcile(callId, usage)`, and ask again. If the
  provider does not know the call, settle it at zero. A call you cancelled that is still
  running settles itself: the message says to wait for it. A message that names no call
  states what to change, such as a missing `maximumCharge` in a capped ledger; asking again
  without that change is refused again.

Cancelling a decision before its model call also records no result.

For batches, reuse one open ledger. It looks up a result and its reservation in
the same verified journal prefix. Only a full ledger read computes the Merkle
root. The journal validates decision records as it builds the immutable view.
A replay checks the journal and its trusted head again and returns independent
answer objects. Custom ledgers can supply `findFirst` or keep using `read`.
Their records are validated on every lookup.

A question can be any System One type. Its policy names what to do for every allowed
label, and `observe` takes the same labels:

| Type | Labels | `value` in the record | `forecastError.rule` in `reliability()` |
| --- | --- | --- | --- |
| `noul` | `true`, `false` | P(yes), from 0 to 1 | `brier` |
| `score` | `0` to the highest level | expected level | `ranked-probability` |
| `choice` | its options | none | `multiclass-brier` |

Decision records persist each answer and its probabilities, so an explicit
evidence-ID question uses the same ledger and replay path. They do not automatically
retain arbitrary native response extensions or convert a selected ID into an `EvidenceRef`.
The record's `reason` (for example, `uncalibrated`) is a computed policy reason, not a
model-authored rationale; the receipt records accounting. Each additional routing question
needs its own policy and calibration, and an uncalibrated routing question escalates the invocation.
An explicitly `recordOnly: true` policy captures an ancillary answer without routing authority:
all its options must use `action: 'record'`, and it cannot carry a calibration certificate,
which exists only to authorize a route.
Its answer has `reason: 'record-only'`; provider failures still escalate. This policy does
not bypass the calibration or thresholds of another question. Reliability lists these questions
in `recordOnlyQuestions` and excludes them from outcome completeness; a fully labeled decision
needs at least one answered routing question. Label one with `observe` and `reliability()`
measures it like any other.

Call `observe({ runId, invocationId, labels, at, evidenceRefs })` later to join
independently observed option labels to a decision. This is the answer's truth,
not whether a downstream workflow happened to succeed. Retain the original
observation timestamp for exact replay. Conflicting labels refuse append.
`reliability()` reads the same ledger and returns total decisions, labeled and
missing outcomes, and per-question sample counts, forecast error, empirical curves
and threshold accuracy. A curve needs two labels; otherwise it is `null`. It compares
a noul's or score's own number with what was observed, and a choice's P(chosen) with
whether it was right. Forecast error is 0 at best; compare it only between forecasts
of the same question. Threshold tables are
development evidence for an explicit policy revision and fresh confirmation,
not automatic tuning or activation. Failed calls remain in the denominator.

Decision findings retain their measured layer and scope. The existing `/analyst`
`promote` is the only owner for generalizing claims; it does not authorize
routing and does not lift event/turn findings directly into run-level claims.

The data model permits many-to-many associations. The only intentional
one-to-one rules are one primary measure per hypothesis (to prevent choosing
a winner after seeing outcomes), with any number of secondary measures, and
one implementation per code concept (to prevent divergent owners).

Decision-point construction validates the complete calibration object, including nonempty structured evidence references, before any inference. Malformed configuration throws; well-formed evidence below the calibration bar still escalates. `observe()` returns a typed `invalid` result for uncloneable, noncanonical or malformed observation data without appending an outcome. A provider identity with surrounding whitespace is rejected as a failed evaluation; its durable escalation replays and remains readable by reliability reporting.
