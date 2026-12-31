# Statistics: adoption decisions

Choose the independent unit and the quantity to estimate before choosing a test. Product callers decide what effect would change their decision. The public estimators live in [statistics](../../src/statistics/index.ts).

## Evidence and dependencies

Maintain the estimators in-house and cross-check them against independent implementations. Use the [reference fixture generator](../../scripts/generate-statistics-oracle.py), [oracle comparisons](../../tests/statistics-oracle.test.ts) and [independent rank-test comparisons](../../tests/statistics-library-crosscheck.test.ts) to trace numerical disagreements. Consult the [changelog](../../CHANGELOG.md) when interpreting older measurements.

## Small samples

Check which p-values the design can attain. Few discordant pairs can leave even a unanimous direction inconclusive. For continuous differences, decide whether the question concerns the mean or the direction of change. A sign test answers the latter. Size the actual promotion rule, including vetoes, against a useful effect. [Paired tests](../../src/statistics/paired-tests.test.ts)

## Clustered observations and time drift

Repeated observations of one task share its difficulty. Resample whole independent clusters and preserve strata. The cluster bootstrap passes the statistic a fresh array for each resample, with rows in their original order within each selected cluster. A collapsed interval from one cluster supplies no evidence about variation across clusters. For clustered paired comparisons, the sign-flip test assumes a symmetric null. The historical comparison with the jackknife interval motivated this choice; its published rates lack a retained simulation receipt. [Paired contrast](../../src/statistics/clustered-paired.ts) · [Historical calibration note](https://github.com/tangle-network/agent-eval/blob/ef813a80f6df8fe00b981c881ee13e384e964057/docs/design/statistics-decisions.md#L41-L50)

To use past variation as a placebo band, establish that the preceding history came from the same cell, at the sealed cadence and cluster coverage, with the same credit estimator, caps and failure scoring. A replay on constructed windows exercises the calculation. The host must establish those conditions on the real observations. [Recorded replay](../../tests/cluster-recorded.integration.test.ts)

## Censored costs and the claim's family

A failed unit identifies a lower bound on cost to first success. Charging its small observed spend as a successful completion rewards early failure. Give paired arms the same opportunity to finish. Use pairs whose order is knowable and report the net share of units won. This sacrifices power on unordered pairs in return for a comparison that needs no model for unobserved completion costs. [Censored contrast](../../src/statistics/censored-paired.ts) · [Seeded null and power experiments](../../tests/campaign/search-claim-outcomes.integration.test.ts)

Allocate confidence across the comparisons that can decide the claim before seeing test results. Fixing each interval’s confidence lets a reader interpret it independently of the other realized effects. Keep repeat runs within their source unit. [Contrast calibration](../../tests/campaign/search-claim-contrasts.integration.test.ts)

## The noise floor, the plan and the design search

Run two copies of the same design through the decision rule the search will use. Compare the minimum useful effect with the upper uncertainty bound on that path’s noise. Report final test gains separately from selection estimates. A design that rarely forms may look good on the few cells where it does. Keep every assignment in its primary comparison and report formation rate alongside it. [Noise-floor checks](../../tests/campaign/noise-floor.integration.test.ts) · [Design-search evidence](../../tests/campaign/design-search-end-to-end.integration.test.ts)

## Association across many measures

Specify the expected direction before looking at held-out outcomes. A pooled association can reflect which repositories are difficult. Ask whether the score distinguishes outcomes within one unit and at comparable exposure. Report residual confounding and how many units supply that comparison. Correct across the full eligible family, including measures that missed the pooled threshold. [Measure validity example](../../examples/measure-validity/) · [Exposure checks](../../tests/meta-eval/measure-validity-exposure.test.ts)
