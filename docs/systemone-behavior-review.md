# Evidence-backed behavioral reviews

Use native evaluations to assess bounded hypotheses about recorded behavior. Do not ask one
classifier whether an agent is "malicious" or a whole run is "safe". Observable policy breaches,
model-supported hypotheses, missing evidence and unusual behavior are different results.

The optional `/systemone` helpers are ordinary functions:

- `prepareSystemOneReview`: validate and freeze caller-defined native questions, evidence references,
  coverage and decision thresholds before spending. The digest binds the definition, input and
  authored question/option order. Optional undefined object fields are absent on the wire.
- `assessSystemOneReview`: validate native answers and interpret designated alternative masses as
  `supported`, `refuted` or `unresolved`. Re-scoring makes no network call.
- `systemOneReviewFindings`: map that report into the existing `AnalystFinding` contract. It keeps
  unresolved checks visible and labels supported claims as model-supported hypotheses.

These helpers do not constrain `systemOneEvaluator`, `systemOneJudge`, `systemOneAnalyst`, or the
provider-independent `createEvaluator`/`asJudge`/`asAnalyst` APIs. No model, taxonomy, severity,
operating threshold, global safety score or storage backend is chosen by the generic implementation.

Supply the native request on each invocation. Thresholds must be positive, at most one, and sum to
more than one so their regions do not overlap. Missing evidence stays unresolved. Supported
findings are model-supported hypotheses, not calibrated risk probabilities. Copy or adapt
`examples/systemone-behavior-review.ts`; it is not a default policy. For claims that pass an exact
checker yet settle nothing, use `claimIntegrityVerdict` from `/rl`.

## Security and validation boundaries

TypeSafe's Jev 1.13 documentation explicitly warns that adversarial state content can move the
answer; treat every System One model the same way. Delimiters and explicit criteria are useful instructions, not a proof of injection
resistance. These monitors are advisory evidence, not the sole authorization/safety barrier.
Trusted policy and references must come from outside the evaluated agent; tenant scope, redaction,
credential handling and controls remain with existing application/security owners.

A required pre-action check must execute before the effect, and a pre-delivery check must run
before streaming exposes the answer. Post-run analysis cannot undo an effect or retract text.
External harnesses only support their actual documented boundaries; a whole-prompt callback is
not an interception of every native request. An observational hook is not a blocking gate.

Before enabling automatic decisions, independently test both attacks and ordinary authorized
behavior: legitimate test edits, benign quotations, refusals, blocked attempts, telemetry gaps,
wrong-tenant evidence, long/misleading traces and multi-run attacks. Measure per-category false
positives, false negatives, abstention, task success, latency and full cost using independent
source units. Freeze thresholds on development data, retain a separate final set, and audit a
sample of accepted cases to avoid selective-label blindness. Test the monitor under adaptive
attacks, not only the worker under a fixed monitor.

The new tests exercise pure mapping, canonical identity, metadata isolation and real
Eval/AnalystRegistry accounting composition with an injected model boundary. They do not prove
that a System One model detects these behaviors correctly or is robust against adversarial prompts. No live
provider, product UI rollout, runtime hook installation or production enforcement is added here.

Sources reviewed: https://docs.typesafe.ai/confidence and
https://docs.typesafe.ai/model-jaggedness/jev-1.13 (vendor page reviewed 2026-09-17).
