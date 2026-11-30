# Stages and paths: one row, one ledger, one keep rule

Import from `@tangle-network/agent-eval/stages`. The source is [`src/stages/`](../src/stages).

A product is a sequence of stages: a question is retrieved against, answered, booked, spoken and heard.
Each stage declares what it can measure at its output and what grades it.
A run is any path through the stages, and it reports every measure its stages declare, in one row shape, to one ledger, under one keep rule.
The systems that score each stage stay separate; they share only the declaration, the row, the report and the rule.

The module composes instruments the package already owns: `decidePairedPromotion` decides each paired comparison, `passHatK` gives pass^k, `auditEvaluator` (from `/meta-eval`) gives a grader's false-pass and false-fail rates with exact bounds, and `LockedJsonlAppender` writes the ledger.

## Declare stages and paths

`defineStageRegistry({ stages, paths })` takes the stages in the order a run passes through them.
Each `MeasureSpec` names:

- `metric`, its `unit` and its `direction` (`higher` or `lower` is better);
- `grader`: `code`, a check over the stage's output or end state, or `judge`, which must name the yes/no `criteria` it applies;
- `needsReference`: the benchmark item supplies the expected answer;
- `pass`, optional: the value at which one trial passes. A measure with a pass is a **check**: it has a pass rate and pass^k, negative controls can be required to fail it, and plants calibrate it;
- `floor`, optional: the least acceptable mean.

The registry adds two meters to every stage: `time` in milliseconds and `cost` in US dollars, both lower-is-better and graded by code.
A path is an ordered list of stage ids; it may skip a stage, never reorder or repeat one.
`pathMeasures(registry, path)` lists everything a run of the path can report.

Where a stage changes state that can be read back, such as a booking on a stand-in calendar, make "task done" a code check on that state rather than a judge reading the reply, and declare "claimed but not done" as its own check: 1 when the reply says the task was done and the state does not hold it.

### Negative controls

A path declares `controls`: candidates run through it that must fail named checks.
An `inert` control does nothing useful (an empty reply, silence); a `false-claim` control says it did the task without doing it.
`checkControls(registry, rows, path)` reads their rows: the path is `admitted` as a ruler only when both kinds are declared, measured, and fail every check they name on every item.
A control that passes a check on any item makes the path `refused`, and the reason names the control and the check that let it through.
A missing kind or an unmeasured check leaves it `unproven`.

## Write rows

Every value is one `MeasurementRow`: `run`, `path`, `candidate` (the configuration under measurement), `item`, `trial` (which repeat of the item, from 0), `split`, `stage`, `metric`, `value`, `unit`, `judge`, `ruler`, `harness`, `timeMs`, `costUsd` and `at`.

- `ruler` is the version or digest of what measures: items, references, grader code, judge prompts and criteria.
- `harness` is the identity and version of what ran the candidate: the simulated caller, the stand-in services, the replay driver. A score belongs to its candidate and harness.
- `timeMs` and `costUsd` are what producing that value took, such as a judge call; the stage's own time and spend are the `time` and `cost` measures.

`measurementRow(registry, fields)` fills the schema tag, the declared unit, the time and trial 0, and refuses a row that does not fit: a stage off the path, an undeclared metric, a unit other than the declared one, a non-finite value, a judged measure without a judge or a code check with one, or a missing ruler or harness.
A value that could not be measured has no row; an absent row is never a zero.

`openMeasurementLedger(file, registry).append(rows)` checks every row and appends the batch to a JSONL file, or refuses the whole batch.
`readMeasurementLedger(file, registry)` returns the rows and every line that is not a row, with its line number and reason.

## Calibrate graders

Plants are items with a known verdict: known-good outputs a check must pass and known-bad ones it must fail.
Grade them through the same path into the same ledger, on the `calibration` split, and keep their verdicts out of the graded workspace.
`calibrateGrader(registry, rows, { path, stage, metric, judge, ruler, plants, audit })` turns each plant trial into an observation and calls `auditEvaluator`: false acceptance is the false-pass rate and false rejection the false-fail rate, each with an exact interval, and the verdict is `admit`, `reject` or `inconclusive` against the policy's limits.
The result, a `GraderCalibration`, is bound to the judge and the ruler.
`planEvaluatorAudit` in `/meta-eval` says how many plants a policy needs.

## Report

`summarizeLedger(registry, rows, options?)` returns one `PathReport` per path, ruler and harness: rows under another ruler or harness are reported apart and never pooled.
Each report gives the negative controls' status and, per candidate (a control is marked as one), every declared measure in stage order: item and row counts, the mean, minimum and maximum of item means, and for a check its pass rate and pass^k (`k`, default 3, at least 1), counting an item solved only when every one of k trials passes and naming how many items had fewer trials.
With `calibrations`, each judge appears with its false-pass rate, false-fail rate and verdict, or as uncalibrated.
`renderLedgerReport(reports)` renders them as Markdown.

## Keep rule

`decideKeep(registry, rows, settings)` is the same rule on every path:

1. The champion and the candidate are compared under one ruler and one harness on the split (default `test`). Candidates that share none do not compare.
2. The path's negative controls must be admitted under that ruler and harness (`requireAdmittedRuler`, default true).
3. The candidate is paired with the champion item by item on the target measure; trials and repeated rows of an item are averaged first, so an item counts once. `decidePairedPromotion` decides each pairing: the interval's lower bound must clear `threshold` (default 0) with enough pairs. A lower-is-better target is compared on its negation.
4. When the target is judged, N judges (`judges.count`, default 2, at least 1) must each have scored both candidates and k of them (`judges.quorum`, default and minimum a majority of N) must see a gain. A judge counts only with an admitted calibration under the ruler (`requireCalibratedJudges`, default true).
5. Every other measure on the path with a floor, declared or set in `settings.floors`, must hold it for the candidate. A floor can be on pass^k (`passAllK: k`). A floored measure the candidate was not measured on does not hold.

The defaults and the least each setting accepts are `KEEP_RULE_JUDGES`, `KEEP_RULE_RESAMPLES` and `PASS_ALL_K`.
The decision lists the ruler and harness, the controls, every judge's paired decision and calibration, every floor check, and every reason the candidate is not kept.
