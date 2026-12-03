# Statistics: adoption decisions

`src/statistics/` owns estimators and intervals. Product callers own their decision rules.
The public API is `@tangle-network/agent-eval/statistics`; internal paths are unsupported.

## Evidence and dependencies

Keep statistics in-house with independent numerical oracles, rather than adding runtime dependencies.
`scripts/generate-statistics-oracle.py` generates `tests/fixtures/statistics-oracle.json`;
`tests/statistics-oracle.test.ts` checks the scipy and statsmodels reference values.
`tests/statistics-library-crosscheck.test.ts` checks untied exact null distributions against R through the development-only `lib-r-math.js`.
Historical audits and affected-version notices live in `CHANGELOG.md`.

## Small samples

Exact rank tests and sign tests own decisions where their attainable p-value permits one.
`mannWhitneyU` and `wilcoxonSignedRank` default to exact enumeration within their work limits,
then seeded Monte Carlo permutation. Explicit asymptotic requests within the exact-feasible
regime are refused. Read `method` and `pFloor` from the result; source owns the limits.

A percentile bootstrap below twenty independent clusters is descriptive spread, not a
promotion gate. `pairedBootstrap.gateEligible` exposes that restriction.
`pairedDeltaTest` uses the exact sign test for small samples and the bootstrap afterward.
`pairedPromotionPower` sizes the complete sealed decision by simulation; closed-form power
functions cannot account for its sufficiency gates, vetoes or repeated reads.

For paired records with several measured objectives, use `buildPairedObjectiveEvidence`
and `paretoPolicy` from the `/campaign` entry point. Pass the independent unit for each
scenario when several rows share one task. Named dimensions can carry measured latency
or token use. A required dimension with no paired measurements has insufficient evidence.
`buildEvidenceVector` also carries measured aggregate dollars for budget-aware policies.

## Clustered observations and time drift

`clusterBootstrap` redraws whole clusters with replacement, preserving each stratum's cluster
count. A cluster spanning strata is invalid. Its statistic can be a mean, percentile, share
or ratio; degenerate resamples are omitted and no finite draws leaves NaN bounds. `clusterBootstrapMean` delegates to this engine.
The mean wrapper keeps its data-derived seed; its bounds now use the shared interpolated
quantiles, so previously recorded endpoints may differ. One cluster carries no between-cluster
information even if its interval collapses.

`clusteredPairedContrast` tests a mean paired difference whose pairs share clusters. Its
interval is a leave-one-cluster-out jackknife with a t quantile on G-1 degrees of freedom; its
test of zero is a cluster sign-flip randomization (`clusterSignFlipTest`), whose level is exact
under a symmetric null. On clustered binary pairs at alpha 0.05/7 the t interval alone rejected
too often (0.0076 at 0.00714, 12,000 seeded cohorts), the sign-flip test did not (0.00475).
`clusteredBinaryMde` solves its planning variance equation as a quadratic with the design
effect 1 + (m-1)·ICC. No finite positive attainable solution gives null MDE and `detectable:false`.
`simulateClusteredBinaryContrast` measures false-positive rate and power for a supplied effect.
Without one, it searches within attainable success rates using common seeded draws and refuses
an unbracketed target. The selected endpoint meets the empirical search threshold; neither global
minimality nor true population power is certified. Its separate reporting cohort and standard
errors retain Monte Carlo uncertainty, including a reported power below the requested target.
Paired deltas must be finite; invalid evidence is refused before a p-value is computed.
If any required cluster deletion makes the statistic undefined, the jackknife keeps the
full-sample estimate but returns null bounds. It never discards that cluster and reports
artificially narrow uncertainty.

`placeboBand` takes same-cell history, a sealed cluster count and the exact credit estimator,
including winsorization and failure scoring. Hourly windows exclude sealed steps; fewer than
72 hours or 39 eligible boundaries yields `uncalibrated` with null bounds. It returns K, n,
boundaries and deltas; bounds invert as `[delta - q975, delta - q025]`.
The [recorded contract](../../tests/cluster-recorded.integration.test.ts) labels constructed replay; callers validate cadence, cell, coverage, clusters and estimator.

`independentRiskDifference(beforeSuccesses, beforeN, afterSuccesses, afterN, confidence)`
combines the existing Wilson limits with Newcombe's method 10 (no continuity correction).
It returns after-minus-before `delta`, `lower`, `upper`, confidence and both counted arms;
either empty arm gives a null delta and full difference support. This interval assumes
independent binomial observations; repeated attempts do not become independent trials.
Reference: [Newcombe (1998), method 10 and Table II](https://doi.org/10.1002/(SICI)1097-0258(19980430)17:8%3C873::AID-SIM779%3E3.0.CO;2-I).

## Censored costs and the claim's family

A cost to the first correct answer has no value on a unit where no run was correct: the run
spent something and stopped, and the true cost lies past it. A mean is not identified past the
cap, so a mean-based paired test either drops those units or reads the cap as the cost. Both
favour the arm that fails cheaply.

`censoredPairedContrast` orders each pair only where the data decide the order (Gehan's rule:
two observed values by size, an observed value before a censored one only when it is at or
below the stopping point, everything else unordered) and tests the ordered pairs with the exact
sign test, with Tango's score interval on the net share of pairs. We chose it over a
Kaplan-Meier difference, a restricted mean and a Cox model for three reasons. Its level is
exact whenever the arms are exchangeable within a pair, at any share of censored observations
and under any stopping rule that treats the arms alike, so it needs no model of the censoring.
It reads units, so paired units stay paired and repeats inside a unit stay inside it. And its
output is a paired binary contrast, which the one paired decision rule already decides, so the
search claim adds no second rule. The cost is power: a pair the cap leaves unordered carries
nothing, and the effect is a net share of units, not a ratio of costs.

The stopping rule must treat the arms alike. `costToFirstEvent` censors a unit with no correct
run at the horizon its runs could have spent, runs times the cap, and not at what it did spend.
Censored at its own spend, an arm that gives up early is censored before the other arm's
answers, so it loses none of those pairs while its own answers still win, and the test favours
the cheap failure. Without a cap the horizon is infinite and every answer orders before a
failure. The seeded checks are in `tests/campaign/search-claim-outcomes.integration.test.ts`,
which prints the rates: at 30, 45 and 60 percent censoring the contrast alone (40 pairs, 4,000
null cohorts each) and the whole claim (600 null searches each) ship no more often than 0.05;
a null where one arm fails cheaply and the other spends the cap stays at 0.05; and the claim
reaches the power its plan computed.

A repeated outcome reads the mean of a unit's scored runs as one observation, so the paired
test resamples units and never runs: runs of one unit share the unit's difficulty, and treating
them as independent would shrink every interval by the square root of the repeat count. A unit
with fewer scored runs than the registered count is not read, and a decision needs every run of
every deciding unit scored, so an arm cannot win by losing its hard runs.

The search claim divides its confidence with `bonferroniConfidence` over the contrasts that
decide: one per deciding finalist against the root, two per pair of finalists when the pairs
decide (either may be declared better), one for a top-k set when it decides. A contrast that
cannot reach its power is an estimate and takes no share, so registering a pairwise contrast
that the test split cannot resolve does not cost the finalists their power against the root.
The plan fixes which contrasts decide before any test cell runs, from selection data alone.
Holm would reject more, but the claim fixes each contrast's confidence before any test cell
runs and reports an interval at that confidence, which a step-down procedure cannot give. A
percentile bootstrap keeps at least 16 resamples beyond each end of its interval, so a larger
family draws more resamples instead of reading its bound from a handful of draws.

A continuous decision also needs the Student-t interval of the mean paired difference to clear
zero (`studentTVeto`). A percentile bootstrap of a mean is about the sample mean plus or minus
z standard errors, and the gap between z and t grows as each contrast's tail narrows: at 20
units and a family of 10 every contrast sits at confidence 0.995, where the bootstrap alone
rejects too often. An estimate reports the Student-t interval itself, which covers the mean at
its confidence for normal differences at any number of units, where a percentile bootstrap
covers about 90 in 100 at 8 units. The null and power checks for pairwise and set contrasts,
on continuous and pass-or-fail outcomes, are in
`tests/campaign/search-claim-contrasts.integration.test.ts`.

Judge error is read by the rule that admits an evaluator (`evaluatorErrorRate`): each distinct
plant is one independent unit however many cells graded it, a plant the judge erred on in any
grading is an error, an ungraded plant counts as an error in the upper bound, and a bounded
rate passes only when its exact upper bound is at or under the registered limit. Counting
gradings instead would let one plant graded in every cell pass any bound. A claim ships only
when the root's and the selected finalist's judges each pass every registered bound and graded
the same plant sets.

## The noise floor, the plan and the design search

The noise floor (`runNoiseFloor`) decides each comparison of two copies of one design through
the claim's own paired test, `searchClaimPairedTest`: the same estimator, the same resample
count at the same confidence (`searchClaimResamples`), and, on a continuous outcome, the same
Student-t veto. Its false-win rate is therefore the claim's false-win rate on that path, not
that of a looser test beside it; a test the claim changes changes the floor with it. A
continuous comparison needs at least 2 units, as the claim's does.

The plan sizes the claim with the floor's paired variance and compares the claim's minimum
effect with the floor's difference at the search's test units, using the figure with both
intervals at their upper bounds (`noiseFloorDifference`). The upper figure is the conservative
choice: a minimum effect only above the point estimate of the floor is not yet shown to be
above the path's noise. The flag `under-noise-floor` says so, and refuses only under
`refuseUnresolvable`, which is off by default.

The plan counts what the claim does when no finalist count reaches power from the header's
claim form. Under `onUnresolvable: 'estimate'` the claim tests one finalist and reports its
effect as an estimate, so the plan counts one; a comparison run outside the kernel, which tests
every finalist as an estimate, is planned as `test-every`. The `asha` random-promotion share is
planned as an expected count, the share of the designs expected to finish outside each rung's
top, because the draw is taken per node before its rank is read.

A design search reports two readings of each design that stay apart. The estimate to report is
a finalist's test gain, or another design's selection mean partially pooled toward its peers,
which removes the best-of-N overstatement of a raw mean. The organization reading is primary
as assigned, over every assigned cell: dropping the cells where a design did not form compares
the survivors of two different filters. The as-formed score describes the cells that formed
and never decides a comparison; the formation rate is reported beside the score as an outcome
of the design. `tests/campaign/design-search-end-to-end.integration.test.ts` checks both on
seeded designs whose true effects and formation are known.

## Association across many measures

`clusteredAssociation` tests whether a score predicts an outcome when rows share independent units:
AUC for a 0/1 outcome (null 0.5, through `rocAuc`) and Spearman for a continuous one (null 0, through `spearmanR`).
Its standard error is the standard deviation of the statistic over `clusterBootstrap` resamples of whole units,
and its p-value is a Wald test on Student-t with `units - 1` degrees of freedom, two-sided or `greater`.
The percentile interval from the same resamples is reported beside it.

Why a Wald test on the whole-unit standard error, not a bootstrap tail count:
a study that corrects across hundreds of measures needs p-values below `level / m`, and a bootstrap tail
count cannot go below `1 / resamples`. A row resample would understate the standard error whenever rows of
one unit share what makes that unit differ; the planted test in `tests/meta-eval/measure-validity.test.ts`
(24 units, a unit-level rank correlation near 0.25 and none in the population) admits under row resampling
and not under unit resampling. When every defined resample gives the same value, the standard error is zero
and the p-value falls back to `1 / (definedResamples + 1)` on the tested side of the null, or 1.

`scope: 'within-unit'` compares rows only inside each unit: AUC per unit weighted by its positive-negative
pairs, which is the Mann-Whitney count restricted to same-unit pairs, or Spearman per unit weighted by its row
pairs, with a score constant inside a unit counted as no association there. Units are summarized once and the
summaries are resampled, so a unit drawn twice stays two units. A pooled statistic can be carried entirely by
differences between units, such as larger repositories failing more; the within-unit statistic cannot.

`scope: 'stratified'` is the same statistic with a caller's `stratum` in place of the unit, such as a bin of
an exposure. Strata cross units, so a resample draws whole units and regroups their rows by stratum; a unit
drawn twice puts its rows in its strata twice, as any whole-unit resample does. For AUC it is the sum of the
Mann-Whitney counts inside strata over the sum of their comparable pairs, and the within-unit scope is its
special case with each unit its own stratum. `measureValidityStudy` uses it for an outcome's declared exposure: bins at
the exposure's quantiles before the cut, so a measure that predicts only because bigger changes have more to go
wrong is compared only with changes of about the same size. Quantile bins leave residual exposure inside each
bin; ten bins remove most of a monotone exposure effect, and a measure that tracks the exposure closely can keep
a small within-bin effect from that residue, which the report shows as an estimate near the null.

`measureValidityStudy` fixes each measure's direction before the cut, so its tests are one-sided in that
direction and Benjamini-Hochberg runs on those p-values. A two-sided test would admit a measure whose direction
reversed. The one-sided test has a known weakness: when the same units appear on both sides of the cut, a
coincidence among those units can choose the direction and then confirm it, raising the pooled error rate up to
twice the level. The within-unit test is immune to that, because unit-level coincidences cancel inside a unit,
and `predicts` requires it wherever it is tested; a pooled-only pass is labelled `predicts-pooled-only`. The
within-unit estimate is reported from two comparable units, but tested only from `minUnits`: with fewer units its
Student-t test has too few degrees of freedom to mean much, and a `predicts` pair resting on the pooled test alone
says so with `within-unit-untested`. The test inside exposure bins is a third family, one-sided in its own
direction fixed before the cut, and it counts toward `predicts` only in the direction the pooled test admitted.
Each second family holds every pair with a pooled p-value that has its statistic, whatever the pooled result, not
only the pairs the pooled test admitted: shrinking a family to the admitted pairs would condition it on the
first test and make its q-values smaller than the family warrants.
Movement agreement is the AUC of a movement's sign for the better outcome, which equals balanced accuracy and
stays 0.5 under no relation whatever the outcome's base rate; it is tested one-sided as its own family.
