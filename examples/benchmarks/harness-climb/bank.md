# Build the Frontier-CS development bank

Run the bridge on the private experiment host with access to the climb's archived receipts, its candidate claims and the sealed grid plans. Projection reads the dispatch adapter’s checkpoint directory from `BOARD_RESULTS_SUBDIR` (default `ledgers`); use `--results-subdir climb/ledgers` to select that private subtree explicitly. Use the runner to seal four otherwise identical search plans with distinct campaign IDs, each covering the complete frozen search roster once. The supplied run-directory order determines sample order for every task. Register this order before dispatch.

```sh
python3 bank.py freeze search --setup "$setup" --candidate "$candidate" \
  "$draw1" "$draw2" "$draw3" "$draw4" > search-registration.json
sha256sum search-registration.json
```

Checkpoint these exact registration bytes and their hash in the private ledger. For a public verifier, add its versioned executable or configuration digest using `--verifier-sha256`; omitting the option disables adaptive feedback. Each grid cell must be claimed with the registered candidate through [the dispatch adapter](ledger.py). Failed and interrupted cells stay in the cost ledger. Projection requires a complete admitted bank.

The experiment custodian supplies a separate JSON document. Its top-level `verifier` is the registered public verifier digest or null. Its `receipts` object is keyed by raw SHA-256 of the admitted receipt file. Each entry has exactly three fields.

| Field | Value |
| --- | --- |
| artifactDigest | Submitted candidate digest including the sha256 prefix |
| score | Independent public verifier score in [0,1], or null for an unavailable signal |
| additionalUsd | Measured per-sample costs outside list-priced model tokens, including public verification and sandbox charges under the registered accounting rule |

Collect the public verifier measurement from the candidate artifact independently of the private grade and preserve its originating evidence in the private ledger. The bridge checks the bindings and types. The custodian attests to the signal's source and metering. Unknown costs leave the projection pending. Reconcile costs for optimizer operations and failed attempts separately.

```sh
python3 bank.py project --registration search-registration.json \
  --registration-sha256 "$registered_hash" --results "$BOARD_RESULTS" \
  --supplements public-signals-and-costs.json \
  "$draw1" "$draw2" "$draw3" "$draw4" > search-bank.json
python3 policy.py search search-bank.json > nomination.json
```

On select, freeze the shortlisted challenger's maximum number of independent draws (two or four) using `bank.py freeze select` with `--search-registration` and `--search-registration-sha256` for the original search. Project this registration with fresh supplements and run `policy.py select select-bank.json nomination.json`. For a five-task operational rehearsal, use `freeze pilot` with one plan. That emits a pilot bank, which the search selector rejects. The bridge reads private decision grades only for admitted development tasks. Both registration and projection check the frozen domain roster before opening cell evidence.
