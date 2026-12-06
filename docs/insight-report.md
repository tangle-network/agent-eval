# Read an InsightReport

`analyzeRuns()` summarizes captured `RunRecord` evidence and returns an `InsightReport`.
`selfImprove()` includes the same report in `result.insight`.
Analysis makes no model calls unless you supply an analyst that uses one.

```ts
import { analyzeRuns } from '@tangle-network/agent-eval/contract'
import type { RunRecord } from '@tangle-network/agent-eval'

export async function compareCapturedRuns(runs: RunRecord[]) {
  return analyzeRuns({
    runs,
    split: 'holdout',
    baselineCandidateId: 'baseline',
    candidateCandidateId: 'candidate',
    decisionThreshold: 0.02,
  })
}
```

Pass both candidate IDs to preserve comparison direction, including regressions.
Without both, the analyzer infers a baseline only when exactly two candidates exist; that cannot
establish whether a specific change regressed. Use `summarizeExecution({ runs })` for runtime
facts without task-quality labels. See the [offline example](../examples/analyze-existing-runs/),
[report types](../src/contract/insight-report.ts), and [analysis options](../src/contract/analyze-runs.ts).

## Match sections to evidence

| Section | Input and scope |
|---|---|
| `n` / `execution` | Validated runs; durations, tokens, models, errors, terminal outcomes. |
| `composite` / `perDimension` / `judges` | Finite scores for the selected split; recorded `outcome.judgeScores`. |
| `costQuality` / `lift` | Known costs and provenance; paired baseline/candidate rows. |
| `interRater` / `failureClasses` / `failureClusters` | Rater scores; non-success classes; analyst findings on failed runs. |
| `contamination` / `outcomeCorrelation` / `priorPeriodComparison` | Canaries in captured text; `outcomeSignal`; unpaired `baselineRuns`. |
| `release` / `recommendations` | Diagnostic rules on populated sections. |

Optional sections are absent when required inputs are unavailable; absence is not a pass.
`split: 'auto'` prefers holdout when any holdout score exists. `composite.n` can be smaller than `n`.

## Read execution and missing values

`execution` describes what ran.
A successful process can still produce an incorrect task result.
A child tool error can also occur in a run whose root outcome is `succeeded`.

`terminalOutcomes` reads `RunRecord.terminalOutcome`.
Missing terminal evidence counts as `unknown`.
`executionErrors` reads producer-reported error counts independently.
Its `fraction` uses `reportingRuns` as the denominator and becomes `null` when no run reports error telemetry.
The `byTerminalOutcome` table separates reported errors, reported zeroes, and unreported error telemetry for each terminal outcome.
It describes their co-occurrence; it does not establish recovery or causation.

Optional token categories and queue time carry their own distribution counts.
For any `ScalarDistribution`, `n: 0` means no finite measurement was available.
Its mean, percentiles, standard deviation, minimum, and maximum are then `null`, with an empty histogram.
A measured zero has a positive count and a value of zero.

Keep orchestration `aggregateUsage` separate from direct token usage.
An aggregate span can repeat usage already captured in model-call traces.
Adding both totals can count the same work twice.

## Lift, release, and investigation

Rows pair on `(experimentId, scenarioId, seed)`. Unpaired and unscored rows stay out of paired
statistics. Declare `independentUnitByScenarioId` for repeated tasks. Bootstrap floor is 20 pairs;
matching served-model snapshots (or explicit `modelTreatment`) are required for
`decisionEligible`. An eligible nonzero-width interval must exceed `decisionThreshold` (default
`0.02`). Bootstrap cannot repair selection bias, leaked finals, or a miscalibrated judge.

`recommendations` link findings via `evidencePath`; `ship` can coexist with a failed canary.
`release` thresholds are report heuristics—use the campaign gate for promotion
([concepts](./concepts.md#the-five-release-decisions), [held-out gate](../examples/held-out-gate/),
[evaluation integrity](./evaluation-integrity.md)). Lower-bound and uncaptured costs stay out of
Pareto totals; `lowerBound.floorUsd` is never a total.

Canaries search `metadata.output` then `metadata.text`; zero matches do not prove isolation without
output capture. Validate `outcomeCorrelation` on separate data; see [outcome validity](./outcome-validity.md).
Failure clusters: [custom analyst example](../examples/custom-trace-analyst/).
