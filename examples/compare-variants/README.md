# Compare variants

Run one campaign for each variant, then read the records as a report, an interim verdict and training preferences. This is the replacement for `runEvalCampaign` and `runRLCampaign`.

```sh
pnpm exec vitest run examples/compare-variants
```

[`compare-variants.ts`](./compare-variants.ts) has the three steps. The test runs them offline with a scripted agent.

- **One `runCampaign` per variant.** Give each its own `runDir`, the same scenarios and seed, and a judge. Records pair by experiment, scenario and seed.
- **One split.** `campaignToRunRecords` writes `search` unless you set `splitTag`, and `researchReport` reads `holdout` unless you set `split`. If no record is on the split it reads, it throws.
- **Failed cells.** A failed cell is a record without a score. Leave it out of a mean or count it on purpose; `score ?? 0` quietly lowers the mean. `pairedDeltaSeries` counts it as a pair that was dealt, and the interim verdict is `withheld`.
- **Training rows.** `mintRolloutRows` joins a record to its trace by run id, so the dispatch writes its trace under `${candidateId}:${cellId}`.
- **Running again.** The same `runDir` and `dispatchRef` return the saved cells. Put everything that changes the agent into `dispatchRef`, or pass `resumable: false`. If you save traces, use a new trace directory whenever cells run again: a second attempt has the same run id, and one training row would mix both.
