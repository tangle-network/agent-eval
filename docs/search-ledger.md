# Search ledger

Use the ledger to explain how a candidate earned its place and which evidence remains available for a final decision. Start from the proposed artifact and trace its measurements back to the comparison units. [Search design](design-search.md)

## Terms

Keep the artifact, the proposal that produced it and the measurement of it distinct. Two proposals can reach the same artifact. Repeating a measurement of one task does not add an independent task. [Record types](../src/campaign/search-ledger-types.ts)

## Events

Record why a parent and an edit were chosen while the decision is being made. A later reader can reconstruct the scores from the journal but rarely the alternatives the proposer considered. [Recording interface](../src/campaign/search-ledger-recording.ts)

## Invariants

Use the ledger’s own replay when accepting a producer’s history. Admitting a second interpretation of the same events makes local and hosted comparisons disagree. [State projection](../src/campaign/search-state.ts)

## Reading the state

Read settled cells beside failed, missing and outstanding work. Treat unmeasured cost as unknown. A search with fewer price observations can appear deceptively inexpensive.

## Estimates

Compare candidates on shared independent units. If the candidates saw different difficulties, their separate averages can reverse the apparent advantage. [Paired estimator](../src/campaign/estimate-node.ts)

### Reporting a node that was picked for its score

Separate the estimate used to select a candidate from the evidence used to report its advantage. Selection favors candidates with fortunate errors. Show the paired uncertainty and reserve untouched units for the final comparison. [Reporting estimates](../src/search/lenses/reported-estimates.ts)

### The noise floor

Repeat an unchanged design under the intended execution conditions before interpreting a small gain. A cost or quality difference inside ordinary run variation may not justify a new policy. [Noise-floor procedure](../src/campaign/presets/run-noise-floor.ts)

## The agent's view

Use the [search summary](../src/campaign/search-summary.ts) to choose the next comparison. Explain which uncertainty the next cell would reduce.

## Lenses

### All ten lenses, one page

Start with lineage when a proposal’s origin matters. Inspect the task matrix for specialization, the frontier for a cost tradeoff, and screening history for promising nodes that were discarded early. Low support limits the conclusion even when a chart renders. The [lens catalog](../src/search/lenses/index.ts) owns the available views. The [historical ledger readout](https://github.com/tangle-network/agent-eval/pull/866) preserves the imported climb and its unknown costs.

## Edit credit: which edits earned their score

Treat credit for an edit as a hypothesis. A parent selected for its score and an edit that travels with another edit can both distort attribution. Compare the proposed change on fresh held-out units. [Attribution implementation](../src/search/lenses/edit-credit.ts) · [Recorded null simulation](https://github.com/tangle-network/agent-eval/blob/ef813a80f6df8fe00b981c881ee13e384e964057/docs/search-ledger.md#edit-credit-which-edits-earned-their-score)

## Record a search

Identify the starting artifact, its origin and the reason it belongs in the comparison. Retain the content the ledger references. [Recorder](../src/campaign/search-ledger-recording.ts)

## Run a search: the kernel

### Open a search: `openKernelSearch`

Choose the parent-selection and allocation policies together. A policy that expands provisional candidates needs an allocator that can measure them. Give materially different policies distinct identities. [Opening a search](../src/campaign/search-kernel-opening.ts) · [Choosing the parent](./campaign-proposers.md#choose-the-parent)

### Run a pool of designs: `runDesignSearch`

Freeze the candidate pool, independent units, objective, evaluator and budget. Reserve final units across searches that can expose the same underlying material, including renamed datasets. Keep the reservation history where those searches can see it. [Pool entry point](../src/campaign/presets/run-design-search.ts) · [Final evidence](../src/campaign/final-evidence.ts)

## Geometry lenses: `landscape` and `skillManifold`

A plateau can motivate a fresh draft. A task that separates two leaders can be a better next measurement than another easy task. Test each policy change against the original allocator at equal resources. Simulation performance and generated-ledger operation counts answer different questions from production quality. [Paired simulation and results](https://github.com/tangle-network/agent-eval/pull/869) · [Task-matrix scaling proof](../scripts/prove-task-matrix.mts) · [Historical scale comparison](https://github.com/tangle-network/agent-eval/blob/ef813a80f6df8fe00b981c881ee13e384e964057/docs/search-ledger.md#all-ten-lenses-one-page)

## Plan before spend

Specify the improvement worth detecting and the independent units, repeats and resources available to detect it. A budget can fund the search and still leave too little evidence to choose a winner. [Search planner](../src/campaign/search-plan.ts) · [Statistical decisions](design/statistics-decisions.md)

## The claim

<a id="claim-forms"></a>

### The claim's forms

Choose the promotion question before revealing final scores. Report the recorded decision, including an inconclusive outcome, with the compared candidates and uncertainty. Changing the seed or threshold after viewing the result spends the same evidence twice. [Claim construction](../src/campaign/search-claim.ts) · [Planted comparisons](plants.md)

## A search of searches: `metaSearch` and nested searches

When comparing optimizers, use independent inner searches as observations. Compare held-out quality with the cost of obtaining it. A strong inner winner does not establish that the outer method will win again. [Nested search](../src/search/nested-search.ts)

## Ship a search

Bind the transmitted history and referenced content to the acknowledged head. Check what the receiver can reconstruct before citing the hosted copy. [Hosted ingest](./hosted-ingest-spec.md)

## Receipts and `require-complete`

A receipt supports a claim about which history arrived. Generalization requires the held-out comparison, its power and its eligibility decision. [History receipt](../src/campaign/search-history-receipt.ts)

## Files

The [event schema and journal](../src/campaign/search-ledger.ts), [state projection](../src/campaign/search-state.ts) and [search kernel](../src/campaign/search-kernel.ts) own the executable interfaces.

## Prove the task matrix

```sh
pnpm build
pnpm exec tsx scripts/prove-task-matrix.mts
pnpm exec tsx scripts/prove-task-matrix.mts /path/to/search-ledger.jsonl
```
