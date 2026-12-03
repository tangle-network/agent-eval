# Search a pool of designs

This example searches four retrieval settings against a baseline with `runDesignSearch`.
A design is a program another package runs; this package stores it, digests it and measures it through the `run` callback.
The callback here scores each setting from a fixed quality plus a per-question spread, so no API key or model call is required.

## Run

From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm exec tsx examples/design-search/index.ts
```

It prints each design's final status, the claim's decision with the design it selected, the cells its plan expected against the cells that ran, the effect to report for the selected design, the result of making the claim again from the ledger, and the ledger's path.

## What the search does

- It draws 12 selection and 24 test questions from the 60 of the pinned dataset by the seed, and writes the draw into the ledger header before any cell runs.
- It states its plan (cells, dollars and the effect the claim can resolve) in the same header, and compares it with what ran when it closes.
- It registers the four pool designs through the proposer port's intake before any cell is allocated.
- `asha` screens every design on 6 selection questions and advances the better half to all 12.
- The 24 test questions run once, on the baseline and at most three finalists, and the search closes with a claim tested at a family-wise confidence.
- The test questions are reserved in the shared final-evidence ledger beside the search ledger, so a second search on the same dataset draws its test questions from the rest.

Everything the kernel would refuse before its first cell, such as a cap that cannot hold the claim and one screening round, is refused before the ledger is written or a question reserved.
Calling `runDesignSearch` again with the same options on the same ledger continues the search instead of starting another; the example opens a new directory each time it runs.

## Use your own designs

Replace `RetrievalSpec`, the pool and `run` in [index.ts](./index.ts) with the program your runner executes and a callback that runs it on one task.
For an installed package, import `runDesignSearch` and `openSearchLedger` from `@tangle-network/agent-eval/campaign` and `openFinalEvidenceLedger` from `@tangle-network/agent-eval/experiment`.
[docs/design-search.md](../../docs/design-search.md) lists every setting with its default, including the noise floor, the random-promotion share and the organization readings.
