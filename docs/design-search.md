# Design search

Use design search when the same executor and judge can compare several designs for a system. Define what a better outcome would mean on a named task population. A different organization can change whether the intended team actually forms, so measure formation alongside the outcome.

## The path

Review the proposed draw and resource budget with `planDesignSearch`. If the smallest useful difference might be ordinary execution noise, run the control against copies of itself on the intended lanes before spending on the search. Pin the dataset edition and the independent unit. Keep enough sealed units and budget for the registered finalist comparisons. [Planning and claims](./search-ledger.md#plan-before-spend)

Use selection results to decide which designs deserve more measurement. A random sample of dropped designs can tell you how often the screen eliminated a promising one. The evidence for shipping comes from the finalists' sealed contrasts. Report the estimate and its uncertainty when the comparison cannot resolve the practical threshold. [End-to-end example, including restart](../tests/campaign/design-search-end-to-end.integration.test.ts)

## Settings and defaults

Read the [preset](../src/campaign/presets/run-design-search.ts) for the accepted settings and the [ledger](./search-ledger.md) for the plan recorded for a particular run. Reuse that ledger when continuing an interrupted search.

## What it does not claim

Compare designs as assigned, including failed formations. Describe the subset that formed separately because formation is itself affected by assignment. Estimates for screened-out designs remain exploratory. A judge validated on planted cases has demonstrated accuracy on cases like those plants. Rerun the control when the lane, judge or served model changes. Generalize to the registered sampling frame only.
