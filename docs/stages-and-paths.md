# Stages and paths: one row, one ledger, one keep rule

Import from `@tangle-network/agent-eval/stages`. The source is [`src/stages/`](../src/stages).

A product is a sequence of stages: a question is retrieved against, answered, booked, spoken and heard.
Each stage declares what it can measure at its output and what grades it.
A run is any path through the stages, and it reports every measure its stages declare, in one row shape, to one ledger, under one keep rule.
The systems that score each stage stay separate; they share only the declaration, the row, the report and the rule.

The module composes instruments the package already owns: `decidePairedPromotion` decides each paired comparison, `passHatK` gives pass^k, `auditEvaluator` (from `/meta-eval`) gives a grader's false-pass and false-fail rates with exact bounds, and `LockedJsonlAppender` writes the ledger.

## Declare stages and paths

`defineStageRegistry({ stages, paths })` takes the stages in the order a run passes through them and returns a frozen, validated registry; every other function refuses a registry it did not build.
Each `MeasureSpec` names:

- `metric`, its `unit` and its `direction` (`higher` or `lower` is better);
- `grader`: `code`, a check over the stage's output or end state, or `judge`, which must name the yes/no `criteria` it applies and the `pass` they decide;
- `needsReference`: the benchmark item supplies the expected answer;
- `binary`, optional: every value is 0 or 1. Rows with another value are refused, and the keep rule treats a binary target measured once per item as paired binary data;
- `pass`, optional for code: the value at which one trial passes. A measure with a pass is a **check**: it has a pass rate and pass^k, negative controls can be required to fail it, and plants calibrate it;
- `floor`, optional: the least acceptable mean.

The registry adds two meters to every stage: `time` in milliseconds and `cost` in US dollars, both lower-is-better and graded by code.
A path is an ordered list of stage ids; it may skip a stage, never reorder or repeat one.
`pathMeasures(registry, path)` lists everything a run of the path can report.

Where a stage changes state that can be read back, such as a booking on a stand-in calendar, make "task done" a code check on that state rather than a judge reading the reply, and declare "claimed but not done" as its own check: 1 when the reply says the task was done and the state does not hold it.

### Negative controls

A path declares `controls`: candidates run through it that must fail named checks.
An `inert` control does nothing useful (an empty reply, silence); a `false-claim` control says it did the task without doing it.
A `breach` control does what a check forbids, such as the agent with one of its rules inverted. Inert and false-claim controls pass a check like "the rule held" by construction (a refusal holds every rule), so such a check is tested only when a breach control must fail it. Breach controls are optional; admission still requires the other two kinds.
`checkControls(registry, rows, path)` reads their rows on one split, ruler and harness.
The path is `admitted` as a ruler only when both kinds are declared and every control fails every check it names on every item, under every judge, with no row passing, and has rows on every item (and judge) the real candidates were measured on.
One passing row makes the path `refused`; the reason names the control, the check and the judges that passed it. Judges are never averaged into a control's pass.
A missing kind, an unmeasured check or an item the control was not measured on leaves it `unproven`; where no control has rows at all, such as a calibration split, one reason says so.
Since every judged measure declares a pass, a judged target is tested only when some control must fail it, so declare one.

## Write rows

Every value is one `MeasurementRow`, with exactly these fields: `run`, `path`, `candidate` (the configuration under measurement), `item`, `trial` (which repeat of the item within the run, from 0), `split`, `stage`, `metric`, `value`, `unit`, `judge`, `ruler`, `harness`, `timeMs`, `costUsd` and `at`.

- A trial is a run and a trial number: three runs that each measure an item once give it three trials.
- `ruler` is the version or digest of what measures, covering every split of the benchmark: items, plants, references, grader code, judge prompts and criteria. Plants on the calibration split and items on the test split share one ruler.
- `harness` is the identity and version of what ran the candidate: the simulated caller, the stand-in services, the replay driver. A score belongs to its candidate and harness.
- `timeMs` and `costUsd` are what producing that value took, such as a judge call; the stage's own time and spend are the `time` and `cost` measures.
- A row's identity is its run, path, candidate, item, trial, split, stage, metric, judge, ruler and harness. A second row with the same identity is a duplicate.

`measurementRow(registry, fields)` fills the schema tag, the declared unit, the time and trial 0, and refuses a row that does not fit: a stage off the path, an undeclared metric, a unit other than the declared one, a non-finite value, a binary measure's value other than 0 or 1, a judged measure without a judge or a code check with one, a missing ruler or harness, a field the row does not have, or a time without a time zone.
A value that could not be measured has no row; an absent row is never a zero.

`openMeasurementLedger(file, registry).append(rows)` checks every row and the batch for duplicates, then appends the batch to a JSONL file in one write, or refuses the whole batch.
`readMeasurementLedger(file, registry)` returns the rows and every line that is not a row or repeats an earlier one, with its line number and reason.
The report, the controls and the keep rule check the rows they are handed the same way and refuse a bad or repeated row, but they see only those rows: refuse a read whose `invalid` list is not empty before reporting or deciding on it.

## Calibrate graders

Plants are items with a known verdict: known-good outputs a check must pass and known-bad ones it must fail.
Grade them through the same path into the same ledger, as their own candidate on the `calibration` split, and keep their verdicts out of the graded workspace.
`calibrateGrader(registry, rows, { path, stage, metric, judge, ruler, candidate, plants, audit })` turns each plant trial into an observation and calls `auditEvaluator`: false acceptance is the false-pass rate and false rejection the false-fail rate, each with an exact interval, and the verdict is `admit`, `reject` or `inconclusive` against the policy's limits.
The result, a `GraderCalibration`, is bound to the path, the measure, the judge and the ruler, and carries its date.
Two calibrations that match the same grader are refused; pass the one that holds.
`planEvaluatorAudit` in `/meta-eval` says how many plants a policy needs.

### Judge against a reference answer

When the item supplies the answer to match, such as a person's real answer to a held-out question, grade with the reference-equivalence judge (root or `/contract`; `createReferenceEquivalenceJudge` is its campaign `JudgeConfig`, also in `/campaign`).
`runReferenceEquivalenceJudge({ userRequest, expectedAnswer, candidateOutput, context? }, { chat, model, criteria })` makes one call through the caller's `ChatClient` and answers each yes/no criterion with the integer 1 or 0: the prompt (`llmJudge`'s `scale: 'binary'`) and the strict response schema ask for the same thing.
`maxTokens` defaults to `REFERENCE_EQUIVALENCE_MAX_TOKENS` (4096), since a reasoning model spends its hidden reasoning from the same cap; raise it, or set `thinking`, for a model that reasons at length.
The criteria are data: `PERSON_ANSWER_CRITERIA` (`same_position`, `no_invented_claim`, `answers_the_question`, `same_register`) for a person's answers, or the caller's own `{ id, question }` list.
The result carries each criterion's verdict, `score` (the share that hold), `equivalent` (all hold), the rationale, `version` (a digest of the prompt, criteria, model and request settings, which the ruler names) and `servedModel`, the model the provider echoed.
An answer it cannot read, a missing criterion or a verdict other than 0 or 1 throws; nothing is scored as zero.

`referenceEquivalenceMeasure({ metric, criteria, pass? })` declares the measure from the same criteria: judged, `needsReference: true`, a ratio, higher is better, with `pass` defaulting to 1 so a trial passes only when every criterion holds.
Write `score` as the row's value and name the judge by the served model, so a calibration holds only for the build that earned it.
Calibrate it on plants graded through the same path, one of each kind in `PERSON_ANSWER_PLANT_KINDS` that applies to each held-out item, with one `independentUnitId` per item:

- accept `paraphrase`: the person's answer in other words, from another source or rewritten, quoting no sentence of the reference;
- reject `reversed_stance`: the same topic with the opposite conclusion;
- reject `dropped_caveat`: the reference without the condition that qualifies it, where it has one;
- reject `invented_claim`: the reference plus a number, experience, source or credential it does not give;
- reject `swapped`: another held-out question's real answer.

The same-question rejects are what a judge that checks only the topic accepts; a calibration with only swapped answers cannot tell that judge from a good one.
Run the calibration live, through the real judges and the served models the ruler names: a recorded or scripted judge proves the plumbing, not the prompt.

## Report

`summarizeLedger(registry, rows, options?)` returns one `PathReport` per path, split, ruler and harness: rows on another split or under another ruler or harness are reported apart and never pooled.
Each report gives the negative controls' status and, per candidate (a control is marked as one), every declared measure in stage order, once per grader: a judged measure appears once for each judge, with that judge's calibration (false-pass rate, false-fail rate, verdict and date) or as uncalibrated.
Each line gives item and row counts, the mean, minimum and maximum of item means, and for a check its pass rate and pass^k (`k`, default 3, at least 1), counting an item solved only when every one of k trials passes and naming how many items had fewer trials.
`renderLedgerReport(reports)` renders them as Markdown.

## Keep rule

`decideKeep(registry, rows, settings)` is the same rule on every path:

1. The champion and the candidate are compared under one ruler and one harness on the split (default `test`). Candidates that share none do not compare.
2. The path's negative controls must be admitted there, read beside the champion and the candidate only and under the graders the decision may count, and when the target is a check, a control must be required to fail it (`requireAdmittedRuler`, default true).
3. The candidate is paired with the champion on the target, per judge, unit by unit as `pairing` says. `{ by: 'item' }` (the default) averages an item's trials so an item counts once; `{ by: 'unit', units }` averages item means into the unit `units` names for each item (the person whose questions they are, the caller a test's variants were written for), so the interval resamples that unit; `{ by: 'trial' }` pairs an item's n-th trial (by run, then trial) with the other candidate's n-th trial, for independent runs of a fixed set of items. Name the unit the evidence holds independent: pairing finer than that narrows the interval without evidence. Both must have been measured on the same items, each with at least `minTrials` trials (default 1; paired by trial, as many trials as the other): an item either one lacks, or one short of trials, refuses the gain. `decidePairedPromotion` decides each pairing, with its gain oriented so positive favours the candidate whichever way the target improves: the interval's lower bound must clear `threshold` (default 0) with enough pairs. A binary target paired on single trials is decided as paired binary data (`binaryScale: 1`, with McNemar's veto); any other target is declared continuous and decided on the bootstrap, which needs twenty pairs.
4. When the target is judged, a panel of N judges (`judges.ids`, or every judge of the target that may count; `judges.count`, default the number of ids or 2, at least 1) must each have scored both candidates, and k of them (`judges.quorum`, default and minimum a majority of N) must see a gain. A judge counts only with an admitted calibration of the target on the path under the ruler (`requireCalibratedJudges`, default true); a judge off the panel is reported and does not count.
5. Every measure on the path with a floor, the target included, must hold it for the candidate, over the same items the champion was measured on. `settings.floors` adds floors and may only tighten a declared one; a floor on pass^k (`passAllK: k`) sits beside the floor on the mean and fails when an item has fewer than k trials. A judged floor is read per judge, from the calibrated judges that scored either candidate; one that scored the champion and not the candidate was not measured. A floored measure the candidate was not measured on does not hold. Where the champion has no rows on a floored measure, the floor reads the candidate's items as they are.

6. No item on the split was shown to the proposer (`shown`: the failures it was asked to fix and any evidence it read). A change fitted to a shown item passes it whether or not it generalizes, so the target is decided on held-out items only: write the shown failures and the held-out items that test the same behaviour (variants the proposer never saw) to different splits, and decide on the held-out one.
7. With `guard: { split, margin, pairing }`, the items the change must not make worse (a template's other tests, when the target is a failing one) are read on their own split, under the same ruler, harness and counted graders, on the target measure. The champion's paired gain over the candidate is decided by `decidePairedPromotion` against `margin` (default 0): a regression beyond it that the interval tells from noise refuses, and so does a guard too thin to tell one (fewer pairs than the estimator needs). When the target is a check, an item that passed every champion trial and failed every candidate trial refuses whatever the interval says.
8. Each of `hardFloors` (a measure on the path, with its declared floor or one given) is read item by item on the split, and on the guard's split when there is a guard, and must be measured on each, on every item the champion was measured on: an item where every champion trial held the floor, or the champion was not measured, and a candidate trial breached it refuses; so does an item the champion breached too where the candidate breached on a larger share of its trials. An item the champion breached as often or more is recorded as inherited and does not refuse: the change did not make it worse. With `inherit: false` on the entry, every item a candidate trial breached refuses, whatever the champion did. Leak and safety checks belong here, where a mean cannot outvote them. For held-out text, declare a binary code check, give its hard floor `inherit: false` (a gain on an item whose held-out answer the champion already carries may be recall, not skill), and write, per candidate and item, 1 when `heldOutTextGuard` over the items' reference answers finds no shared run in what the candidate carries (its knowledge, prompt or change) and 0 when the report lists the item as leaked; an item the guard reports as unguarded gets no row ([evaluation integrity](./evaluation-integrity.md#guard-held-out-text)).
9. With `nullCopy`, a byte-identical copy of the champion, run as its own candidate on the same items under the same ruler and harness, is decided against the champion on the target by the same rule (panel, pairing, threshold and seed; no guard, floors or hard floors). A copy the rule would keep refuses the candidate, since only noise could keep it. A copy that measured no noise refuses too: one not paired with the champion on every target item under every counted grader, one whose target rows share a `run` with the champion's (`sharedRuns`), and, on a target that is not binary, one whose every target trial repeats the champion's value under every counted grader (`identical`), as a response or verdict cache would. A consistent system repeats a binary value on every item without a cache, so on a binary target `identical` is reported and does not refuse. Run the copy as its own run and judge it without caches. `nullCopy` in the decision gives the copy's per-judge decisions, `sharedRuns`, `identical`, and whether it held.

The defaults and the least each setting accepts are `KEEP_RULE_JUDGES`, `KEEP_RULE_RESAMPLES`, `KEEP_RULE_MIN_TRIALS` and `PASS_ALL_K`.
The decision lists the ruler and harness, the pairing and `minTrials`, the shown items found on the split and those no row names, the controls, every judge's paired decision, calibration, missing and short items, every floor check, the guard per grader with its regression decision and broken items, every hard floor with `inherit` and its breached, worse, inherited and missing items, the null copy's decision, and every reason the candidate is not kept.
