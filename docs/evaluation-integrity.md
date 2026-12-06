# Evaluation claims and automated improvement

Use reusable evaluations to guide development and select candidates.
Declare stronger evidence requirements when a result must support a broader claim.
`selfImprove()` returns its selected surface and measured lift even when its release gate remains inconclusive.

The package separates three questions:

| Question | Evidence | Public entry |
| --- | --- | --- |
| Did this change help on these cases? | Paired scores, failures, cost, and case coverage. | `defineAgentEval()` or `selfImprove()` from `/contract`. |
| Does the improvement extend to new tasks? | Representative independent tasks and an appropriate comparison; a useful effect when making an improvement decision. | Optional `claim` on campaign comparisons; registered rules from `/experiment`. |
| Can fresh final evidence support this adaptive decision? | A frozen comparison, retained access boundaries, and a durable exposure record. | Optional `finalEvidence` on the same comparison. |

These controls reuse the existing execution path, paired estimators, sealed experiments, and locked journal.
They do not add another optimizer or agent runner.

## Declare the comparison without consuming data

```ts
import { defineEvaluationClaim } from '@tangle-network/agent-eval/experiment'

const claim = defineEvaluationClaim({
  use: 'comparison',
  population: {
    id: 'support-incidents',
    description: 'Support incidents from the deployed product',
  },
  samplingFrame: 'A random sample of incidents from the declared collection window',
  independentUnit: 'source.incidentId',
  generalization: 'new-units',
  minimumEffect: 0.05,
})
```

Pass `claim` to `selfImprove()`, `runImprovementLoop()`, or `compareOptimizationMethods()`.
It remains independent of final-evidence storage.
`minimumEffect` is optional because development reports and absolute-rate measurements need not test an improvement threshold.
When omitted, the default `selfImprove()` gate uses a 0.05 gain threshold; method comparison uses 0.
Custom gates choose their own thresholds.

`independentUnit` names a field path in each scenario or evidence row.
Variants from one incident must carry the same source identity.
For new-unit claims, automatic `selfImprove()` partitions keep those variants together.
Fixed-roster claims retain source units in reports without requiring disjoint sources between development partitions.
Explicit partitions for new-unit claims must not share source units between development and final evaluation.

The default self-improvement gate averages paired cells within registered units.
Method comparison first averages repetitions within each scenario, then averages scenarios within each source unit.
It weights source units equally.
Results retain `scenarioScores`, `unitScores`, `units`, and `pairedCellN` so callers can inspect each denominator.
Custom improvement gates receive raw cell scores and scenarios.
Pass the claim into your gate's configuration and apply its grouping and decision rules there.

`fixed-roster` describes the specified cases.
Repeated executions can measure execution variability on that roster.
They do not establish task diversity or performance on unseen users.
Claim metadata records the intended scope; it does not authenticate sampling or turn an exploratory result into certification.

## Interpret small and inconclusive results

Prompt and code comparisons require matched served model snapshots for every paired cell.
`selfImprove()` and `runImprovementLoop()` enforce this before calling even a custom release gate,
including the optional neutralized arm. The result and persisted gate contributions of a run that
completes retain `modelComparison`; a conflicting pair holds promotion without removing its
measurements.
The agent's committed model receipts take precedence over a declared `model` fallback.
A cell where one arm reports a model and the other reports none is held; a declared `model` fills
the empty arm, which is then compared like a receipt, and it can hide a model change in a cell that
bypassed the paid-call path.
A declared `model` fills cells without receipts and is a declaration, not evidence.
Lower-level deterministic campaigns with no model calls report unmeasured model identity;
`selfImprove()` requires a pinned receipt or fallback for every cell.
A `runImprovementLoop()` cell may call several models: under the matched policy both arms must
serve the same set of pinned snapshots, and a declared treatment requires exactly one served
snapshot per arm, however many spellings name it. Only served calls count: a failed call's receipt
names the requested id or `unknown`, so a timed-out call followed by a served retry is evidence of
the retry's model alone, and a cell whose calls all failed reports no model.
`selfImprove()` records one reported model id per cell: a cell that calls several models, or one
model under two spellings, holds promotion before the gate. In a baseline or winner cell the call
then fails with a `SelfImproveRunError` whose cause is a `ValidationError` naming the cell; in a
neutralized cell the hold is the only effect.
For a graph with several worker models, set `allowMixedServedModels: true`. Every compared arm
then needs a reported roster, and the same pinned snapshots must serve both arms. Eval retains the
full roster with its original usage and cost. A declared `modelTreatment` still names one snapshot
per arm.

When changing the model is part of the experiment, declare
`modelTreatment: { baseline: 'model@build-a', candidate: 'model@build-b' }`
before search. Each arm must report that exact build. This measures the combined treatment;
it does not isolate the effect of a prompt or code change. `analyzeRuns()` accepts the same
policy with explicit `baselineCandidateId` and `candidateCandidateId`, and otherwise makes
lift descriptive when served snapshots differ. A pair in which either run records the unknown
model marker (a failed run that never observed a served model) counts as unreported and does not
make the comparison ineligible. An intake tag stands in for a snapshot the session never recorded
(`@observed-local`, `@otlp`, `unknown@unknown`): a pair whose runs name one model counts as
unreported, a pair whose runs name different models served different snapshots, and a declared
treatment reads a tagged run as an arm with no reported model. Lift over tagged runs is descriptive
when no pair is checked. When no pair is checked, the release scorecard reports the
served-model identity as not evaluated. Declaring a policy during later analysis
does not establish that it was registered before data collection.

`modelHasSnapshot()` is the one snapshot grammar every check reads: a routing tier (`:free`,
`:batch`) may follow a snapshot, a Bedrock revision (`-v1:0`) and a `-YYMM` release
(`devstral-2512`) pin, and an impossible date, a token ending in `.` or `-`, or surrounding
whitespace does not. Campaign receipts are trimmed before the check.
Routing prefixes and equivalent date spelling may differ. Two different pinned snapshots
are distinct even when they share a model family. `checkServedModel()` still accepts a floating
requested alias resolved to a concrete build; an explicitly pinned request cannot resolve to
a different build or an unpinned alias.

There is no universal task count that proves an improvement.
The effect, outcome type, dependence, confidence level, and decision procedure determine what the evidence supports.

Paired binary decisions use the shared score interval.
At nonnegative gain thresholds, the exact discordance check can also veto promotion.
Negative thresholds ask whether a regression stays within a tolerance and do not use that veto.
A sufficiently large binary gain can pass with fewer than 20 independent pairs.
Continuous mean decisions require the existing bootstrap path's 20-pair eligibility threshold.
That implementation threshold does not establish adequate power or guarantee interval coverage for every distribution.
The smaller-sample sign test answers a different question about directional or median change.

Method rankings describe observed lift.
`favored: null` means the evidence does not establish a favored method; it does not establish equivalence.
Each score and pairwise contrast retains its full `decision`, including the estimator, threshold, minimum, and sufficiency.
An inconclusive gate leaves the selected candidate available for further development or a narrower evaluation.

For a design that matches its outcome model, `clusteredPower()` simulates power at the declared `minimumEffect`.
A registered `power-floor` gate checks a supplied power curve against its minimum effect and target power.
These optional design checks do not run automatically when you pass a `claim`.
High power at a much larger effect cannot substitute for power at the improvement that matters.

## Opt into fresh final evidence

```ts
import { openFinalEvidenceLedger } from '@tangle-network/agent-eval/experiment'

const finalEvidence = {
  ledger: openFinalEvidenceLedger({ path: '.agent-eval/final-evidence.jsonl' }),
  requestId: 'support-comparison-2026-09-13',
  evaluatorDigest, // Content identity of the actual evaluator and its configuration.
}

// Pass both claim and finalEvidence to the existing comparison entrypoint.
```

Ordinary regression and development evaluations remain reusable.
Supply this policy when freshness is part of the evidence supporting a particular final comparison.
It requires a comparison or certification claim and measured final execution.

Comparison entrypoints capture judge configuration and callbacks before search or final exposure.
The host must keep callback receiver and closed-over state stable throughout the comparison.

The campaign reserves source units before candidate search.
It records exposure before dispatching the baseline, selected candidates, or an optional neutralized control.
Failed or interrupted final execution still consumes that evidence.
An already exposed request cannot start another final measurement.

The ledger permits exact retries of reservation and exposure writes.
Campaign entrypoints refuse a replayed exposure so competing workers cannot each start a new measurement.
Read retained campaign artifacts after exposure; a fresh request ID does not restore freshness.

Source unit identities are unique across the shared ledger, including across population labels.
The ledger also rejects the same dataset digest under another request.
Use one persistent ledger for related decisions and preserve stable source identities.
Opening another empty ledger or inventing new lineage identities cannot establish independent evidence.

When display ids and unit labels can change, also bind semantic source identity with
`withFinalEvidenceSources(finalEvidence, sourceDigestByScenarioId)` from `/campaign` or `/contract`.
The map must cover every development and final scenario; additional entries are development
sources. Hash the immutable task inputs and relevant workspace bytes, excluding rollout ids,
display names and unit labels. The helper captures the map before asynchronous work.
Reusing one task under different independent units or across final/development roles is refused.
Every entry whose id is not a final scenario is recorded as development evidence, and a later
request cannot use that source as final evidence, so pass this run's scenarios, not the whole corpus.
The reservation stores the distinct non-final digests, so a retry of the same `requestId` with a
different set (an entry added, removed or rehashed) conflicts with the recorded reservation and
cannot resume.

The existing ledger atomically reserves `sourceDigests` and `developmentSourceDigests` with the
unit and dataset identities. Across requests, a previous final source cannot become either final
or development evidence; a previous development source cannot become final evidence. Repeated
development use remains permitted. Source-aware reservations cannot mix with legacy history
whose semantic source identities are unknown. Such a conflict needs provenance reconciliation;
creating a fresh ledger does not prove freshness.

`FinalEvidenceLedger` returns typed outcomes.
Inspect `succeeded` before reading `value`.
Failures distinguish conflicting use, invalid input, and unavailable or damaged storage.
Campaign errors preserve these categories through `FinalEvidenceError.kind`.

The filesystem implementation uses the existing hash-chained journal, process locks, durable writes, and required trusted head.
Preserve both the journal and its `.head` file.
The head detects truncation while it remains trusted.
An actor who can replace both files can replace the recorded history.

The host owns answer-file permissions, model context, credentials, and author/evaluator separation.
The ledger records exposure; it cannot prove that earlier undisclosed access never occurred.

## Seal the rule and measured field

Attach the same `claim` to `defineExperiment()` before calling `sealExperiment()`.
Cluster intervals register both the source unit and measured field:

```ts
const interval = {
  kind: 'cluster-bootstrap' as const,
  clusterBy: 'source.incidentId',
  value: 'pairedDelta',
  resamples: 2000,
  seed: 7,
  level: 0.95,
  method: 'percentile' as const,
}

// Register interval in the experiment's intervals map before sealing.
// Then execute registered.interval('lift', { kind: 'rows', rows }).
```

For new-unit claims, each cluster interval's `clusterBy` must equal `claim.independentUnit`.
Registered binomial intervals require one unique `unitId` per trial for new-unit claims.
Opened seals capture validated rules before asynchronous execution.
Caller mutation cannot change the opened experiment's rules.

Only current canonical digest schemes can execute.
Retain historical artifacts with their original identities; re-register current work under the supported format.
See [registered experiments](./experiment.md) for the complete rule language.

## Guard held-out text

A held-out answer is held out only while its words stay out of everything a candidate is built from or carries: the training corpus, the knowledge base, the prompt, a proposed change.
`heldOutTextGuard(heldOut, { words?, exempt?, mode?, maxDocuments? })` from the root banks every run of `words` consecutive words (default `SHARED_RUN_WORDS.default`, 5) of each held-out `{ id, text }`.
`scan({ id, text })` returns every run one text shares; `scanCorpus(corpus)` takes an array, any iterable or an async stream of corpus texts and returns `{ runs, common, leaked, contaminated, unguarded, scanned, clean, complete }`.
Each run names its words and its span on both sides: the text id, the offsets into the text as written, and the index of its first word.
Text is normalized before it is split: invisible format characters (soft hyphens, zero-width spaces, word joiners) are dropped, curly and modifier apostrophes become `'`, and each character is NFKC-normalized and lowercased. Case, smart quotes, invisible characters, compatibility forms (`mc²` and `mc2`), spacing and punctuation do not hide a copy. Words are then Unicode word segments in any script, and text without spaces is split by dictionary.

Two modes decide which shared runs are leaks:

- `exact` (the default): every shared run. Use it over text that should share nothing with the held-out answers: a knowledge base built for one candidate, a prompt, a proposed change.
- `rare`: a run leaks only when at most `maxDocuments` corpus documents carry it (default `RARE_RUN_DOCUMENTS.default`, 3); a run in more is common wording and is listed in `common` with its document count. Use it over a person's corpus, where five-word idioms recur across hundreds of documents and would mark most answers as leaked, while a copied answer sits in a few. A copied answer also carries runs no idiom does, so it still leaks. Deduplicate the corpus by content first: an answer copied into more than `maxDocuments` documents reads as common.

`scan` applies no mode, since one text cannot say how common a run is; scan a set of texts with `scanCorpus`.

Run it before a build, over the corpus the build reads, and refuse the build unless the report is `complete`: `clean` (no leaking run) with no `unguarded` held-out text.
Run it per candidate over what the candidate carries and write the result as a hard floor of the keep rule with `inherit: false` ([stages and paths](./stages-and-paths.md#keep-rule)), where no mean can outvote one leaked item and a leak the champion carries too still refuses.
`exempt` names texts whose runs are not leaks wherever they occur, such as the questions the held-out answers reply to.
A held-out text with no run to guard (fewer words than `words`, or only exempt runs) is listed in `unguarded`; it was not checked, `clean` says nothing about it, and `complete` is false.

The guard finds copied text, not paraphrase.
Canaries (`checkCanaries`) find a planted token in an output, `assertNoHiddenLeak` finds a grading-only value inside an agent's context, and the split rules above keep one source on one side.

## Audit an evaluator's errors

Use `auditEvaluator()` from `/meta-eval` when admitting a new checker or model judge.
Provide actual judgments of independently verified good and bad controls.
Each observation names its source unit, evidence reference, expected decision, observed decision, and development exposure.
This audit is separate from `selfImprove()`; the caller decides whether to require admission before search or release.

The audit measures false acceptance and false rejection separately.
A source unit fails a class when any variant in that class is misjudged.
Repeated variants increase case coverage without increasing the independent-unit count.
If a source appeared during evaluator development, every supplied variant from that source is excluded from fresh audit evidence.

The audit uses exact binomial bounds and adjusts the two intervals for simultaneous confidence.
Unknown judgments remain visible and contribute their most adverse possible outcomes to each upper bound.
Admission is possible when both worst-case upper bounds meet policy.
If unresolved outcomes affect the measured error rate, that rate is `null`.
An always-accept checker fails false acceptance; an always-reject checker fails false rejection.

Reports retain inputs, source coverage, exclusions, unknowns, limits, and content digests.
The declared audit authority must differ from the evaluator author.
Different identifiers alone do not prove independence; the host must enforce and record separation.
Audit cases must represent the stated population and a consistent control-generation procedure.
Changing the number or kind of variants changes the meaning of an any-variant error rate.

`auditEvaluator()` measures supplied judgments.
It does not execute models or automatically approve a deployment.
For outcome associations and direct score calibration, use [the outcome-validity tools](./outcome-validity.md).

## Test whether self-improvement is useful

These integrity checks establish execution and measurement behavior.
They do not establish that a particular optimizer improves agents across domains.
The [historical evidence audit](../archive/2026-09-13-self-improvement-evidence-audit.md) records prior gains, nulls, regressions, and their limits.

For a benefit experiment, define the user behavior and useful effect before search.
Compare the starting agent, a direct edit or simple search baseline, and the proposed improvement method at equal actual resources.
Give every method the same allowed preparation, feedback, tools, and candidate surface.
Retain all attempts, costs, failures, selected candidates, and final comparisons.

Before interpreting a null result, verify that candidate generation executed and the evaluator distinguishes plausible improvements from regressions.
Measure improvement under the conditions where the method claims an advantage.
Use fresh tasks when the conclusion concerns unseen tasks.
Treat a result on a fixed product workflow as evidence for that workflow.
Repeat across distinct domains before making a broad claim.

The [offline example](../examples/evaluation-integrity/) exercises these public APIs and exports its report without paid calls.
It verifies the integration with deterministic fixtures; it is not an optimizer-benefit study.

## Source and design rationale

The book motivates the distinctions; the API and policies are project design choices.

| Source | Applied idea |
| --- | --- |
| [Chapter 4: purposes of holdout](https://mlbenchmarks.org/04-holdout-method.html#whats-the-holdout-method-for) | Development feedback, selection, and capability measurement require different evidence. |
| [Chapter 3: detecting differences](https://mlbenchmarks.org/03-detecting-differences.html#comparing-similar-models) | Pair comparisons and evaluate precision against the actual effect and independent observations. |
| [Chapter 5: test-set reuse](https://mlbenchmarks.org/05-test-set-reuse.html) | Preserve development feedback while tracking adaptive final-data exposure. |
| [Chapter 11: confounded evaluations](https://mlbenchmarks.org/11-evaluating-language-models.html#confounded-evaluations) | Give methods comparable preparation before judging their adaptation potential. |
| [Chapter 14: judge agreement](https://mlbenchmarks.org/14-evaluation-frontier.html#agreement-alone-is-not-enough) | Measure consequential evaluator errors; agreement alone does not establish correct rankings. |

The [complete review](./design/mlbenchmarks-book-review.md) records all available chapters, repository evidence, and remaining research questions.
