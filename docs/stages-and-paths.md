# Stages and paths: one row, one ledger, one keep rule

Import from `@tangle-network/agent-eval/stages`. The source is [`src/stages/`](../src/stages).

A product is a sequence of stages: a question is retrieved against, answered, spoken, carried and heard.
Each stage declares what it can measure at its output.
A run is any path through the stages, and it reports every measure its stages declare, in one row shape, to one ledger, under one keep rule.
The systems that score each stage stay separate; they share only the declaration, the row and the rule.

## Declare stages and paths

`defineStageRegistry({ stages, paths })` takes the stages in the order a run passes through them.
Each `MeasureSpec` names a `metric`, its `unit`, its `direction` (`higher` or `lower` is better), whether it `needsReference` (the benchmark item supplies the expected answer) and whether it `needsJudge` (a judge produces the value), and optionally a `floor`, the least acceptable value.
The registry adds two meters to every stage: `time` in milliseconds and `cost` in US dollars, both lower-is-better.
A path is an ordered list of stage ids; it may skip a stage, never reorder or repeat one.
`pathMeasures(registry, path)` lists everything a run of the path can report.

## Write rows

Every value is one `MeasurementRow`: `run`, `path`, `candidate` (the configuration under measurement), `item`, `split`, `stage`, `metric`, `value`, `unit`, `judge`, `timeMs`, `costUsd` and `at`.
`timeMs` and `costUsd` are what producing that value took, such as a judge call; the stage's own time and spend are the `time` and `cost` measures.
`measurementRow(registry, fields)` fills the schema tag, the declared unit and the time, and refuses a row that does not fit: a stage off the path, an undeclared metric, a unit other than the declared one, a non-finite value, a judged measure without a judge or an unjudged one with a judge.
A value that could not be measured has no row; an absent row is never a zero.

`openMeasurementLedger(file, registry).append(rows)` checks every row and appends the batch to a JSONL file, or refuses the whole batch.
`readMeasurementLedger(file, registry)` returns the rows and every line that is not a row, with its line number and reason.

## Report

`summarizeLedger(registry, rows, filter?)` returns one `PathReport` per path: every declared measure in stage order with its item count, row count, judges, and the mean, minimum and maximum of its item means, and the declared measures no row measured.
`renderLedgerReport(reports)` renders them as Markdown tables.

## Keep rule

`decideKeep(registry, rows, settings)` is the same rule on every path:

1. On the split (default `test`), the candidate is paired with the champion item by item on the target measure. Repeated rows of one item are averaged first, so an item counts once.
2. `decidePairedPromotion` decides each pairing: the interval's lower bound must clear `threshold` (default 0) with enough pairs for the estimator. A lower-is-better target is compared on its negation.
3. When the target needs a judge, each of N judges (`judges.count`, default 2, at least 1) must have scored both candidates, and at least k of them (`judges.quorum`, default and minimum a majority of N) must see a gain.
4. Every other measure on the path with a floor, declared or set in `settings.floors`, must hold it for the candidate. A floored measure the candidate was not measured on does not hold.

The decision lists every judge's paired decision, every floor check and every reason the candidate is not kept.
