# researchReport: methodology

Methodological brief for `researchReport` (`src/summary-report.ts`, also via `@tangle-network/agent-eval/reporting`).
Each option below names the corresponding code so the doc and implementation stay aligned.

## Inputs

- `runs: RunRecord[]` with `runId`, `candidateId`, `seed`, `experimentId`, `splitTag`, and a scored `outcome`.
- `comparator: string`: null reference, selected before data inspection; pin with `preregistrationHash`.
- `split: 'search' | 'holdout'` (default `holdout`). Search decisions are descriptive only.
- `rope: { low, high }`: domain-owned Region of Practical Equivalence; no default.
- `minPairs` (soft floor, default 20) and `RESEARCH_REPORT_HARD_PAIR_FLOOR` (6).
- `fdr` (default 0.05), `confidence` (default 0.95), `mdePower` (default 0.8).

## Pairing

Pairs join on `(experimentId, scenarioId, seed)` via `pairCandidateRunRecords` in `src/paired-arms.ts`.
Missing or duplicate identities are rejected. Wrong-split or non-finite scores are excluded before pairing.

## Decision rule

In order: first match wins:

1. `comparator` itself → `hold` (baseline).
2. No comparator → `hold` if on the cost/quality Pareto frontier, else
   `needs_more_data`. The verdict is descriptive, not causal.
3. Held-out gate verdict ≠ `promote` → `reject`. The gate is *necessary but
   not sufficient*; even a `promote` gate must clear the paired test below.
4. Paired N < `RESEARCH_REPORT_HARD_PAIR_FLOOR` → `needs_more_data` with a
   "below hard floor" reason. Bootstrap CIs degenerate at this size.
5. `split: 'search'` → `hold`.
   Search results guide optimization but cannot authorize a release.
6. ROPE configured AND paired-delta CI ⊂ ROPE → `equivalent`.
7. Paired-delta CI upper bound < 0 → `reject` (CI excludes a non-negative
   effect). Note: this uses **paired delta only**: not the marginal mean.
8. Paired N < `minPairs` (soft floor) → `needs_more_data` with the MDE at
   current N attached so the verdict is actionable.
9. BH-adjusted q ≤ `fdr` AND CI lower bound > 0 → `promote`. The BH q-value
   controls FDR across all candidates in the same sweep; the bootstrap CI
   provides an effect-size guarantee independent of the test.
10. Otherwise → `hold`.

## Statistical primitives

| Quantity | Function | Source |
|---|---|---|
| Marginal CI | `confidenceInterval` | `src/statistics/descriptive.ts` |
| Paired Cohen's dz | `pairedCohensDz` | `src/statistics/effect-sizes.ts` |
| Wilcoxon signed-rank | `wilcoxonSignedRank` | `src/statistics/rank-tests.ts` |
| BH-FDR q-values | `benjaminiHochberg` | `src/statistics/multiplicity.ts` |
| Paired bootstrap CI | `pairedBootstrap` | `src/statistics/paired-tests.ts` |
| Minimum detectable effect | `pairedMde` | `src/statistics/power-and-mde.ts` |

Bayesian-bootstrap Pr(Δ>0) / Pr(Δ∈ROPE) summarize the **mean** delta; the frequentist bootstrap CI uses the **median**. Below `BOOTSTRAP_GATE_MIN_N = 20`, the CI is descriptive (`gateEligible: false`). See [`design/statistics-decisions.md`](./design/statistics-decisions.md).

## Provenance and limits

Every report carries `runFingerprint` (SHA-256 over sorted `(runId, candidateId, splitTag)` plus comparator/split)
and optional `preregistrationHash`. Reports without preregistration carry a post-hoc warning—treat as descriptive only.

Do not apply when paired N is below the hard floor, the comparator was chosen post-hoc, mid-run judge/rubric/infra
shift broke exchangeability, scenarios leak across runs, or cost distributions make the marginal CI misleading.
The report throws when it is given runs and none is on the split it reads (`holdout` unless you set `split`).
For interim looks use `pairedEvalueSequence`, or `evaluateInterimReleaseConfidence` with `pairedDeltaSeries`. Its verdict is `withheld` until every dealt pair is scored on both sides, or the share you set in `minCoverage`; `researchReport` remains the single-look summary.
