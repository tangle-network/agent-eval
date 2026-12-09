# Verdicts and certifications

`DefaultVerdict` is the shared base type for validator results.
Campaign judges return `JudgeScore`, and release gates return `GateResult`; their fields and score scales differ.
See [release check results](./concepts.md#release-check-results) when interpreting a campaign decision.

In `DefaultVerdict`, `valid` reports whether the validator's pass criteria were met, and `score` is its aggregate in [0, 1].
Optional `scores` and `notes` carry dimensions and explanation.
Optional `certification` records the verification strategy, checker identity, assumptions, and evidence digest.
A certification can accompany a failed or incomplete check.

Certification is conditional for several producers:

- `verifyCompletion()` includes it when the supplied checker provides an attestation.
  Inspect requirement evidence to see which checks were assessed.
- `equivalenceVerdict()` includes it for a proved or refuted obligation with an evidence digest.
  A certified refutation has `valid: false`.
- `gradeRepairRow()` includes it only for a `measured` grade.
- `verifyFindings()` includes it only when at least one replay execution ran.
  Non-replayable findings remain in `counts` and are excluded from the score's denominator.
  A score of 1 can therefore coexist with `valid: false` when some findings were not replayable.

A model answer that ended on its output cap (`finishReason` `length`) is never read: every judge, verifier and analyst in this package fails it with `LlmTruncatedError` (the wire judge answers `judge_truncated`), keeping the billed receipt.
The slot is unmeasured, like any other judge failure, and stays apart from a measured zero.
`createLlmCorrectnessChecker` caps each call at `CORRECTNESS_CHECKER_MAX_TOKENS` (4096) by default, room for a reasoning model's thinking and the verdict; a cut-off answer leaves that requirement unmeasured without a retry at the same cap.

A tied dimension score supplies no ordering between candidates.
`llmJudge({ scoring })` controls how the dimension score is read:

| `scoring` | Measurement | Requirement |
|---|---|---|
| `{ method: 'sampled' }` (default) | The emitted grade | A valid grade response |
| `{ method: 'expectation', whenUnavailable }` | A probability-weighted grade from returned token alternatives | `scale: 'ten'` and provider log probabilities |

With `scale: 'ten'`, the model emits grades from 0 to 10; `llmJudge()` divides them by 10 before returning dimensions and composite.
Expectation scoring finds each grade's token, keeps valid integer alternatives, and renormalizes their returned probabilities before averaging.
Its distribution is limited to those returned alternatives.
Additional precision alone does not establish better calibration or ranking accuracy.

Each emitted grade must occupy one integer token for expectation scoring.
A split `10`, missing grade token, or unavailable log probabilities invokes `whenUnavailable`:

- `'fail'` throws; the campaign records a judge failure.
- `'sampled'` uses the emitted grades for that judge result.

`JudgeScore.scoringMethod` is present when `scoring` was explicitly configured and records the method used.
An expectation request that falls back reports `'sampled'`.
When `scoring` is omitted, sampled scoring is the default and this metadata field is absent.
`JudgeScore.distribution` is present only for expectation scoring and contains the normalized probabilities over returned integer alternatives.

`llmJudge({ reasoningEffort })` runs every scoring call at one effort and puts that effort in `judgeVersion`, so a calibration names the effort it ran at.
A judge that sets no effort keeps the version it had before the option existed.
The `ChatClient` must apply the effort (`appliesReasoningEffort`; the `openai-compatible` transport does).
Which rungs a model accepts is the provider's answer: a rejected rung, an effort contradicting `thinking`, and `none` answered with reasoning tokens each throw `LlmReasoningEffortError`, and the campaign records a judge failure rather than a score at the provider's default.
`ensembleJudge()` consumes the resulting composite through its usual interface.
