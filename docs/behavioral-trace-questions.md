# Behavioral trace questions

behavioralAnalyst optional traceQuestions; caller supplies model/evaluator ExactExecutionComponentIdentity/findings ledger/versioned window policy; refuses excess windows/bytes never silent sample/truncate; defaults in behavioral-trace-validation.ts and behavioral-trace-questions.ts.

Each window includes a nonempty bounded `events` list of `{ id, content, evidenceRefs }`.
IDs are unique within the window; `unresolved` is reserved. `content` is the sanitized event
text or JSON actually available to the judge. References must resolve retained immutable
source artifacts; the caller owns their retention and faithful extraction. The stored content
digest binds the supplied sanitized event, but does not certify an external artifact's availability.
The window byte cap covers these events as well as the rest of the window. `maxRequestBytes`
also bounds the canonical native body, including all questions and retained mapping, before
any dispatch. Neither cap truncates input.

Each window names a source trace in the analyzed store, a subject, source references,
immutable timestamps and capture limitations. The caller owns extracting and sanitizing
the actual source content and resolving the references; membership in the trace store
does not certify that an arbitrary supplied excerpt faithfully represents that trace.
Native capture gaps stay explicit. Root-stream attempt numbers do not establish turns.
Selection policy settings belong in `windowPolicy.config`, so changing extraction changes
calibration identity. Never include labels, rewards, expected outputs or test answers in
`state`; independent gold travels only to the calibration reader.

Ordered sourceMap digest in persisted decision definition; replay reconstructs support metadata; changing IDs/content/refs/order conflicts; versioned request invalidates old calibration.

Exact tool repetition from names/canonical args on distinct attempt IDs with eventIds; computed support/absence rules; duplicate capture deduped; conflicting payloads refused; no fabricated model identity/probabilities/receipt.

Findings journal replay with analysisId; conflicts on changed inputs; observation times from source window; concurrent unresolved cannot finalize; shared budget; replay reports zero new physical calls. Questions the budget does not cover come back with a null answer and `error: 'budget-exhausted'`; they are not retained, so a later run with budget answers them.

`calibrateBehavioralTraceQuestions` joins independent `{questionId, windowId, label, source}`
gold rows to the emitted findings. It returns all nine per-question rows with exact n,
source counts, missing/unsure labels, missing predictions, abstentions, confusion counts,
agreement and Cohen's kappa from the existing statistics owner. Its `disagreements` list
shows every wrong, unsure or missing prediction with the selected event IDs/unresolved and
complete scoped map; historical findings without captured support return null. It never
invents pointers for old decisions. Semantic question digests stay independent of the event-ID
set, so this reader aggregates multiple windows/maps. Generic decision-point `reliability()`
instead groups the exact definition, which includes the map and can yield one-map samples;
that output is not a cross-map probability calibration or threshold-tuning claim. Gold unsure/null labels
are exclusions, never No; missing predictions remain disagreements. Empty and degenerate
samples have null kappa. A missing prediction or one-class gold set cannot issue a routing
certificate. The minimum kappa is owned by `DECISION_POINT_MIN_KAPPA` on `/systemone`.

Each row also reads yes as the positive class: `precision` and `recall` from the confusion
matrix, `auc` as the rank statistic of the finding's `probabilities.yes` against gold (ties count
half; null when a class has no scored member) and `ci`, a 95 % percentile bootstrap of the AUC
over clusters, seeded, 2,000 resamples by default (`resamples`, `seed`). A cluster is the
finding's window subject, falling back to its trace and then the window, so windows of one
agent move together; `ci.clusters` says how many there were, and one cluster collapses the
interval to the point. `kappaCi` is the same bootstrap of κ. `eligibleAuc` is a second, named
line beside `eligible`: `DECISION_POINT_AUC_BAR` (auc ≥ 0.80, ci.low ≥ 0.70 and at least 10 gold
items of the positive class) on `/systemone`; `eligible` keeps the κ rule and callers choose which
line gates a color. The certificate carries `auc` and `ci`, so the decision definition digest
binds them.

Worked example, the dl-ui behavior windows of 2026-11-02: 508 windows over agent-node clusters
gave the deterministic rule an implementing AUC of 0.845 (0.780–0.905) and Jev 0.971
(0.94–0.99) per window; the rule reads as calibrated on that line and the interval is what
lets a run page color the class rather than the point alone.

`calibrateChoiceQuestion(gold, findings, { options?, resamples?, seed? })` applies the same
code to a Choice question over any option set: `gold` is `{ id, label }` (null or a label
outside the set is an exclusion), each finding is `{ id, cluster?, choice, probabilities }`,
and the result carries the multi-class κ with its interval plus one one-vs-rest row per option
whose `gold_n` is the items labeled with that option.

The evaluator identity covers transport, normalization, receipt interpretation, pricing and spending policy; it must change when those semantics change. It is captured once and bound in exact execution and calibration identities.

Certificates bind the exact question, option order, implementation version, evaluator identity, layer,
window policy, requested model and served model. Computed certificates bind the extractor
and policy with a null served model. Store their validation evidence in observation metadata;
`method.calibration` remains exclusive to judged findings. A label file is evidence only
for its declared scope: AgentRx root-cause categories are not labels for every question,
turn or agent, and an absent failure category is not a negative label.
