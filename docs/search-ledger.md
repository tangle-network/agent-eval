# Search ledger

A selected prompt, profile, or patch is not a record of the search that produced it.
The search ledger is that record: a hash-chained event log of one search's nodes, edges, and cells, where every decision carries the evidence that justified it.
It is the search's only lineage record and its only resume checkpoint.

```text
search-ledger.jsonl          canonical JSONL, SHA-256 hash chain, trusted-head pin
  ├── blobs/<sha256>.json    surfaces, profiles, rationales, diffs, RunRecords
  ├── SearchState            the one projection: invariants and the read model
  └── SearchHistoryReceipt   bounded proof envelope for compareOptimizationMethods
```

## Terms

- **Node:** a content-addressed artifact, for example an AgentProfile or a prompt.
  `nodeId` is `searchNodeId(searchId, artifactDigest)`, so identical content in one search is one node.
- **Edge:** the proposal that derived a node from its parents.
  It records the operator, the proposer, the redacted rationale, and one parent-to-child diff per parent.
  `edgeId` is `searchEdgeId(searchId, childNodeId, proposalKey)`, where the proposal key names the proposal within the search, so a resumed search recognizes its own edges.
- **Cell:** one node on one task in one split at one repeat.
  `cellId` is `searchCellId(searchId, nodeId, taskId, split, rep)`.
  Each attempt at a cell has the run id `cellId:attempt`, the id its RunRecord carries.
- **Unit:** the claim's independent unit, usually the task's source.
  Repeats and sibling tasks of one unit average inside it before any statistic.
- **Splits:** `train` is the proposer's feedback, `selection` is private to the policy and allocator, and `test` is sealed for the claim.

A subscription attempt keeps its per-call charge at `usd: 0` and may record the seat work's
API-equivalent value in `accounting.cost.listPrice`. Its `basis` names the immutable price
schedules used. The search books that value against reservations and the dollar cap.
Older seat records carry no list-price measurement.

A lane can expose its provider's quota reset through `pausedUntil()` (epoch milliseconds).
An executor that encounters a dated capacity refusal throws `SearchLanePausedError` and
exposes that reset on reopening the lane. The kernel leaves the cell unsettled and continues
other available lanes. After reset it offers the same run ID for adoption before dispatch.
At the development deadline, an interrupted cell may already have incurred spend. The
kernel accepts a finished receipt through `adopt`, or cancels when the executor's
`workState` confirms that exact attempt never started. Otherwise the optional
`settleExpired(work)` hook can finalize existing accounting for that run ID and return
its durable terminal receipt. The hook must not dispatch new work. A missing receipt
or a retryable outcome leaves the cell and its hold open for later reconciliation.
Reserved claim cells retain their existing deadline exemption.

## Events

| Event | Records |
|---|---|
| `search-opened` | Subject, process, artifact kind, objective with judge and claim, the three splits with their tasks and units, policy, budget, containment, derivation, identity. First and once. |
| `operation-started`, `operation-recorded` | A non-cell spend, such as one proposer call, with its reservation and then its outcome and accounting. |
| `node-registered` | A node, its artifact digest and declared surfaces. |
| `edge-recorded` | Parents (primary first), operator (`seed`, `draft`, `improve`, `debug`, `merge`, `derive`), attribution, proposer, selection rule, rationale, diffs, label. |
| `cell-allocated` | A planned cell with its stage (`root`, `train`, `screen`, `rung`, `claim`, `external`), lane, and reservation. |
| `cell-settled` | One attempt: outcome, accounting, time, placement, identity, surface evidence, trace reference, and optionally its RunRecord blob. |
| `cell-cancelled` | A cell that will not run: `pruned`, `budget`, `deadline`, or `aborted`. |
| `node-decided` | `advanced {rung}`, `pruned`, `invalid`, `finalist`, `selected`, or `rejected`, with its rule, reason, and the estimate it used. May repeat; the latest wins. |
| `search-closed` | The stop reason and the claim: power, finalists, the selected node, and `ship`, `hold`, or `test-cannot-resolve`. Last and once. |

Edge attribution says how the parents are known and is never inferred from timing or order:

- `explicit`: the proposer that created the child emitted the edge.
- `correlated`: an importer joined an optimizer's own parent record by content digest, for example GEPA's `parentIndices`.
- `unknown`: no parent record exists, and the edge names no parent.

## Invariants

`SearchState` applies every entry and refuses one that breaks an invariant.
The same code runs in the producer's journal, the kernel, and the Intelligence verifier.

- **Order:** `search-opened` comes first; nothing follows `search-closed`. More work on a closed search is a derived search.
- **Graph:** a node exists before an edge or cell names it, and a cell's node already has an edge. On a node's first edge every parent was registered before the node and already has an edge, so the lineage is acyclic. A parent in another search appears only on a `derive` edge that matches `derivedFrom`.
- **Re-proposal:** identical content is a second edge into the existing node, counted as a re-proposal and never measured again. It may come from any node the search holds, including the node itself (a proposal that changed nothing) or a node registered after it (a revert). Such a parent is not lineage: it does not enter the node's `parents` or the parent's `children`, and ancestry follows an edge only through parents registered before the child.
- **Splits:** a task belongs to one split and one unit. With `heldOutUnits`, no test unit appears in train or selection. Stages match splits: `claim` cells run on test, `screen` and `rung` on selection.
- **Seal:** only the root (the first registered node) and nodes decided `finalist` run test cells. The root is never a finalist, at most `claimForm.maxFinalists` nodes are (3 when the header names none), and none is added once a claim cell exists.
- **Claim start:** once a node is decided `finalist`, the search only claims: no operation, node, edge or non-claim cell follows.
- **Parents:** a node decided `invalid` (by admission or by the divergence rule) never appears as a parent on a later edge.
- **Attempts:** attempts count from 1 without gaps. A `passed` or `failed` outcome is final; only a retryable `errored` outcome admits another attempt.
- **Budget:** at every `cell-allocated` and `operation-started` that holds a reservation, committed spend plus open reservations plus the unspent claim reserve plus the new reservation stays within `maxUsd`. A claim cell draws on the unspent claim reserve first, and a cell the reserve covers is admitted even when overspend elsewhere took committed spend past the cap. An event without a reservation is always admitted: the rule admits holds, and refusing to record work would leave a search that can never close. Spend above a reservation is recorded as overspend, never refused. An unknown cost counts as its proven floor. A cost of source `subscription` is known and carries no dollar figure: a seat bills nothing per call, so it counts as known with usd 0 in the spend books, while the procedure registry reports its cell's dollars as null with `costBasis: 'subscription'`, apart from a `free` measured zero and from an unknown cost.
- **Unknown tokens:** an attempt whose tokens are unknown says why in `cause`, and each cause is a different fact from zero. `not-recorded`: the attempt ran and the record that should hold its count holds none. `partial`: part of the attempt reported, and `lowerBound` carries that part; only a partial count has one. `not-measurable`: the harness or route reports no token counts. A ledger written before causes has none, and its cells read as unclassified. A cell adds a partial count to its sum, which is then a floor; the procedure registry reports `tokens` null, the floor as `tokensFloor`, and the cause and words as `tokensUnknown`.
- **Completion:** `search-closed` needs every allocated cell settled or cancelled, every started operation recorded, and every node with an edge and a terminal decision.
- **Claim:** the claim names every node decided `finalist`, estimates each against the root on test, and tests each at `1 - (1 - confidence) / k` for its k finalists. A `ship` claim needs a promoted finalist, held-out test units, a pinned judge, and every test unit scored by the root and the shipped finalist; any other claim keeps the root.

A ledger written under another schema tag, such as the retired `tangle.search-ledger.v1` candidate-slot format, is refused with the tag named.
It is never translated.

## Reading the state

`ledger.state()` and every append return a `SearchStateView`.
Its `header`, `head`, `audit`, `completion`, and `closed` are plain values.
Its node, edge, cell, unit-score, and lineage reads go to the live indexes, so taking a view costs the same at any search size.
A view is valid until the ledger applies its next entry; a later read throws instead of mixing two ledger positions.

```ts
const state = await ledger.state()
state.audit.cells // { allocated, settled, cancelled, open }
state.scoredCells(nodeId, 'selection') // [{ cellId, unitId, attempt, score }]
state.unitScores(nodeId, 'selection') // [{ unitId, sum, count, mean }]
state.lineage(record.search) // { depth, ordinal, rep, containingRunId } for mintRolloutRows
```

A unit's mean sums its cells in cellId order, so it depends on the set of cells and not on the order they settled in.

## Estimates

`estimateNode(state, nodeId, { against, split })` is the one statistic of a node.
It averages each node's scored cells inside their units, pairs the units both nodes scored, and runs `pairedDeltaTest` on the per-unit deltas.
Unscored cells (errored, cancelled or in flight) are absent, never zero.

| Pairs | `method` | Reported |
|---|---|---|
| 0 or 1 | `none` | nothing; the view shows "unknown (1 unit)" |
| 2 to 5 | `insufficient` | `delta` only |
| 6 to 19 | `descriptive` | `delta`, the bootstrap `interval` as spread, and `exactSignP` |
| 20 or more | `bootstrap` | `delta` and the decision-grade `interval` |

The thresholds are the library's own: `minimumPairsForPairedDeltaTest(0.95)` and `BOOTSTRAP_GATE_MIN_N`.
`units` counts the units the node scored; `pairs` counts the units both nodes scored.
`delta` is node minus `against` in the metric's units, so an improvement on a `minimize` objective is negative.
`exactSignP` is one-sided toward improvement in the objective's direction.
When every paired delta is equal, the estimate is `indeterminate`: its interval would have zero width, so it carries neither an interval nor a p-value.

`cellSetDigest` digests the contrast and exactly the cells read: id, unit, attempt and score, in cellId order.
Its first 32 bits seed the bootstrap, and `estimator` is `SEARCH_ESTIMATOR`, whose revision digests every parameter of the computation.
Equal cells therefore give equal bits in any process and in any row order.
A verifier that reads cells from its own store calls `estimateNodeFromCells` with them; `searchCellSetDigest` tells it whether a node's cells changed.

```ts
const estimate = estimateNode(state, childId, { against: parentId, split: 'selection' })
await recorder.decideNode({ nodeId: childId, decision, basis: estimate, rule, reason })
```

`searchPosterior(state, { split })` gives every node a normal posterior on its improvement over the root, for sampling parents.
Its mean is the node's mean per-unit improvement over the root, oriented so that larger is better in either direction.
Its variance is the search's pooled between-unit variance of those improvements divided by the node's shared units, so a node measured on one unit has a wide posterior, not none.
The root sits at exactly 0, and the pooled variance stays null until some node shares 2 units with the root.
Posterior numbers steer spend and claim nothing; a claim comes from the sealed test split.

### Reporting a node that was picked for its score

The best of N nodes by mean overstates its node: it was picked partly for its error.
Each posterior therefore also carries `shrunkenMean`, the mean partially pooled toward the node's peers, and `shrinkage`, the share of its deviation that pooling removed.
A node's deviation is its gain minus its peers' mean gain, unit by unit, over the units a peer also scored.
That removes the unit's difficulty and the root's error, which every peer shares and pooling cannot reduce.
The deviations go through `partialPooling` (`/statistics`): the between-node variance is estimated by the method of moments, and each deviation keeps the share of it that is not sampling error.
A deviation from the mean of m peers keeps 1 - 1/m of a gain's variance, so units few peers shared carry less error than units many did.
When the nodes differ by no more than their errors explain, every node is reported at its peers' mean; when they differ by much more, each keeps almost all of its own.
Under `asha` a later rung's peers are the nodes the screen kept, so a survivor is pooled toward survivors there; `tests/campaign/search-pooled-estimates.integration.test.ts` measures the error of the kept node's pooled and raw means under `uniform` and under `asha`.
The root and nodes decided invalid are outside the pool, and `pooling` is null when fewer than 2 nodes share a unit or their gains show no error.

`searchReportedEstimates(state)` is what a report states for each node, beside the raw mean.
A node that ran test cells is reported at its gain over the root on them (`retest`): no rank or promotion read those units.
The claim does read them to decide, so the node it shipped carries `retest.conditioned`: its test gain had to clear 0 and, among several finalists, was the largest on the same units.
For that node `conditioned.pooled` is its test gain partially pooled toward the other finalists' test gains, and `reported` is that value (`source: 'retest-pooled'`); with one finalist there is nothing to pool toward and the bias of the clearing step stays.
Any other node is reported at `shrunken`.
`source` says which one `reported` is.
`renderSearchSummary` prints the pooled difference beside each leading node's raw one.
`searchNodeStages(state, nodeId, split)` splits a node's scored units by the promotion that opened them, so a reader can separate the units a promotion read from the units it bought; a rank decision that confirms a rung a random promotion already opened opens no stage.

### The noise floor

A difference between two nodes means something only above the path's own noise.
`runNoiseFloor({ recorder, design, codec, executor })` (`/campaign`) measures that noise with an A/A search: one design runs as the root and as several copies through the kernel, on the executor, lanes and judge of the search it backs.
Each copy is its own node under its own digest, the allocator is `uniform`, and the root keeps the lead.
`noiseFloorOpening(opening, { replicates, reps, finalists, comparisonUnits, keepTrain })` derives the A/A header from the backed search's header: same subject, objective, judge, identity and selection tasks, with no test split and without the claim's `requiredFinalUnits`, so the units a claim is sealed on stay unseen and the A/A reserves none of them.
It carries over what the claim decides with in the expansion policy's name, `noise-floor-replicates(units=…,confidence=…,estimator=…)`: the backed test unit count, the confidence `1 - 0.05 / finalists`, and `continuous` when the claim cannot use the two-point estimator.
`replicates` defaults to 2 and may not be lower, because the root runs before every copy and is compared with none.
Train is dropped when the backed search ranks on selection, unless `keepTrain`; `maxCells` is the A/A's exact cell count.
The executor must run every copy: one that answers a repeated design from a cache measures no noise, and the record says so in `identicalCopies`.

`noiseFloor(state)` reads the A/A ledger into a `NoiseFloorRecord` at the settings its header carries, so reading the ledger again, or `agent-eval search show <ledger> --noise-floor`, gives the same record.
`--comparison-units=<n>` and `--confidence=<c>` read it at other settings.

| Field | What it is |
|---|---|
| `pairedDifference.variance` | per-unit variance of a difference between two runs, each run's own mean removed: twice the residual mean square of copies by units, with a percentile-bootstrap interval over units |
| `pairedDifference.betweenRuns` | variance of a whole-run offset between two runs (a lane, the order, a judge drift), from 3 or more copies, with an interval from the F distribution; null with 2 |
| `pairedDifference.meanDifference` | later minus earlier copy over the compared pairs, with an interval |
| `rootOffset` | the root minus the copies, per unit: the root ran first, so this is how far order moves a run |
| `falseWin.win` | how often `decidePairedPromotion`, called as the search claim calls it, promotes the later copy over the earlier one; nominal half of `1 - confidence` |
| `falseWin.eitherDirection` | how often either copy is promoted over the other; nominal `1 - confidence` |
| `falseWin.resampled` | the decision's one-sided false-win rate with units swapped between the copies at random (`signFlips` draws, default 500): exact for copies of one design, and precise from one run |
| `excess`, `shortfall` | per rate: `above` or `below` when its Wilson interval excludes the nominal rate, `not-above` or `not-below` when it excludes `resolveMultiple` (default 2) times or over it, null when this run cannot tell; `decidedToResolve` says how many decided comparisons can |
| `divergence` | copies the divergence rule decided invalid: false alarms between copies of one design, kept among the copies and counted |
| `claimRule`, `pipeline` | the claim revision the decision mirrors, and `decision-only`: the record runs the claim's paired decision, not its finalist ranking or test cells |
| `source` | the A/A search, its root and its ledger head: the triple a header's `derivedFrom` takes |

Copies are paired in registration order, and each pair is compared on consecutive blocks of `comparisonUnits` units.
A comparison the decision cannot make (too few units, an interval with no width) is undecided and outside every rate, which is null when nothing was decided.
`noiseFloorDifference(record, units)` gives the smallest mean difference over `units` units that is more than noise: `withinRun` from the per-unit noise alone, `estimate` with the between-run variance added, which does not shrink as units grow, and `upper` at both intervals' upper bounds, the figure a plan sizes a claim against.

## The agent's view

`renderSearchSummary(state, { split, limit? })` turns a `SearchStateView` into compact text: the leading nodes against the root with their estimates, the most recently discarded nodes with the measurement that discarded them, and a log of recent proposals — as AIDE's journal summary does.
`agent-eval search show <ledger>` verifies a ledger and prints this for a terminal, on the search's own ranking split (`selection` when the search declares one, else `train`); there is no local HTML renderer.

```ts
import { renderSearchSummary, searchProposerView } from '@tangle-network/agent-eval/campaign'

renderSearchSummary(state, { split: 'train' })
// search s1 — vb/coder — maximize composite
//   12 nodes · 34 settled cells (2 open) · $1.42 known
//   status: open
//
// Leading nodes (vs root, train split):
//   node_… (advanced rung 2): Δ=+0.0821 [0.0340, 0.1290] dashed, sign p=0.0156 (8 units)
// ...
```

`ProposeContext.train` (a `SearchProposerView`) and `ProposeContext.summary` (this text, always rendered on `split: 'train'`) are how `runOptimization`'s proposal step hands a proposer the search so far.
The train view captures a fixed position in the ledger so a proposal can read its evidence again after other cells settle.
`SearchProposerView.methodYield()` reports each named method's paired train improvement and its improvement per known dollar. The latter includes its share of the proposal cost and its train measurement cost. Free, subscription, and unpriced runs still supply quality evidence when their paired scores support it. A re-proposal of an existing artifact counts as a proposal without adding another measurement. A method receives a dollar-normalized weight only after the operator lens's minimum sample count; private selection and test measurements and their decisions never enter this view.
`searchProposerView(state)` has no parameter that can select another split: its `scoredCells`/`unitScores` always read `'train'`, so a proposer built on it cannot reach the sealed selection or test split even by mistake.
`ProposeContext.parents` carries every parent the policy chose, primary first, with its artifact — `currentSurface` is `parents[0].artifact`; a `merge` proposal needs every parent, and the built-in `incumbent`/`crowdedFrontierParent` policies always choose one.

## Lenses

A lens (`@tangle-network/agent-eval/search`, search-tree-design §12) is a pure function of a `SearchStateView`: it reads no other record type and does no I/O.
Each returns `{ data, signal }` — `data` is JSON a view or `agent-eval search show` renders, and `signal` is exactly one named, quantitative value a `SearchPolicy` can read, so what a person sees and what the climber uses come from the same computation.
No lens imputes a value below the design's honesty thresholds: an unknown cost or an unpaired sample stays excluded, reported as `insufficient` or `no measured children` rather than folded into a number.
Every sample a lens summarizes is staged by `estimateNode`'s own `searchEstimateMethod`: `none` below 2 (no mean; one observation is no estimate), `insufficient` below 6 (a mean, no interval), `descriptive` below 20 and `bootstrap` from 20, each interval naming its method and n.
Every order a lens reports, such as a cluster id, sorts by UTF-16 code unit, so a fixed ledger gives the same JSON on every host.

### All ten lenses, one page

`src/search/lenses/` holds ten lenses total; the table below is every one of them, the signal a `SearchPolicy` can read from it, and the one-line methodology it motivates (search-tree-design §12).
Five of the ten feed a shipped consumer today: four (`operatorYield`, `landscape`, `skillManifold`, `metaSearch`) into a `SearchPolicy` or allocator, one (`editCredit`) into agent-runtime SkillOpt rather than a `SearchPolicy`. `tree`, `front`, `taskMatrix`, `reportedEstimates` and `screenFalseDrop` expose their signal to `agent-eval search show`, Intelligence, discovery lab and VerticalBench with no built-in policy consumer yet — the design names their intended use, and the Wiring column says which are still only that.

| Lens | `search show` flag | Signal | Motivates | Wiring |
|---|---|---|---|---|
| `tree` | `--tree` | `tree.nodeCount` | the base page every other lens sits beside | none (base view) |
| `operatorYield` | `--operator-yield` | `operatorYield.weights` | operator choice as a bandit | **wired** — `incumbentWithOperatorBandit` draws its expansion operator from this once an operator has 6 measured outcomes |
| `front` | `--front` | `front.membership` | multi-objective selection: which nodes earn their cost, on score vs. known spend | not wired — a view signal today (Intelligence's frontier, cost-per-solved reporting) |
| `taskMatrix` | `--task-matrix` | `taskMatrix.specialistGain` | ship a portfolio and route by task family; conditional skills | not wired — no `SearchPolicy` reads it yet (recorded open issue on PR #866) |
| `editCredit` | `--edit-credit` | `reusableHunks` | extract reusable edits as inline skills; stop re-proposing dead ones | **wired to SkillOpt, not a `SearchPolicy`** — `data.skillCandidates` feeds agent-runtime `improve({ surface: 'skills' })` directly (PR #868) |
| `landscape` | `--landscape` | `plateau` | draft fresh from the root when the climb has plateaued | **wired, opt-in** — `draftOnPlateau(base)` wraps any policy (e.g. `draftOnPlateau(aide())`); off by default, no quality gain detected in simulation yet (PR #869) |
| `skillManifold` | `--skill-manifold` | `nextUnit` | adaptive testing: measure the cell that best separates the leaders next | **wired, opt-in** — `asha({ extend: nextUnitExtension(skillCalibration(lens)) })`; off by default, saved ~9 of ~600 cells per search with no quality loss in simulation (PR #869) |
| `reportedEstimates` | `--estimates` | `reportedEstimates.node` | report the node the search stands behind at an estimate that does not carry the winner's curse | not wired — a view signal; the estimates come from `searchReportedEstimates` |
| `screenFalseDrop` | `--screen` | `screenFalseDrop.rate` | size the first rung and the random-promotion share from how often the screen drops a node it should have kept | not wired — a view signal; it has a sample only when the search ran `asha({ randomPromotion })` |
| `metaSearch` | `--meta` | `metaSearch.bestPolicyConfiguration` | tune the climber itself: an outer search whose cells are inner searches, ranked by held-out lift per known dollar | **wired** — `runNestedSearch` scores each outer cell with this signal (PR #867) |

Every lens is a pure function of `SearchStateView` — no clock, no `Math.random`, no record type but the ledger's own (`editCredit` also reads content blobs, and the caller verifies them against their digest).
`agent-eval search show <ledger>` takes any combination of the first nine flags in one call; `--meta` takes one or more ledger paths in place of a single lens flag, because a meta-search score compares searches, not nodes within one.

**Verified on a real ledger** (`scripts/import-vb-climb.ts` import of `climb-gen1-20260924T151217Z`, a real VerticalBench GEPA climb — 2 nodes, 4 settled cells, every cell's cost unknown because that climb's observation log predates per-cell measurements):

```
$ agent-eval search show search-ledger.jsonl --tree --operator-yield --front --task-matrix --edit-credit --landscape --skill-manifold

tree: 2 nodes, 2 edges
seed → node_8b6e8e11c5a430aa900f210c8e5162d7 (rejected) $0.00 known + at least $0.00 over 2 unknown-cost cells
improve → node_9d74773e7ecfd982307a8285845e7fad (selected) $0.00 known + at least $0.00 over 2 unknown-cost cells

operator yield (selection split, gain per known $ of proposal + screen):
  improve: 1 proposals → 1 node (selected=1); yield: no measured children; 1 excluded
  seed: 1 proposals → 1 node (rejected=1); yield: no measured children; 1 excluded

front (selection split, axes: score, costPerCellUsd): 0 of 2 node(s) on the frontier, 2 excluded (one-unit 2)

task matrix (selection split, maximize): 2 node(s) × 1 unit(s), 1 node cluster(s), 1 unit cluster(s)
  cluster base-pay-usdc-checkout.selection.1 [...]: specialist gain insufficient (1 of 6 units)

edit credit — 10 genes from 1 of 1 lineage edges, 1 measurable steps (selection split, maximize)
  signal reusableHunks = null (insufficient: no gene has 6 selection units on clean steps (10 genes, 1 measurable steps))

Landscape (selection split, ...): placed 2 of 2 nodes by landmark MDS on 2 landmarks
  plateau: insufficient: 0 of 6 accepted nodes (screened, no dodged unit, 6 or more units shared with the root)

Skill manifold (selection split, loadings fitted here)
  intrinsic dimension: insufficient (0 nodes and 0 units qualify; a manifold needs 3 nodes and 6 units)

$ agent-eval search show climb-141516Z/search-ledger.jsonl climb-151217Z/search-ledger.jsonl --meta

meta-search: 2 searches (0 contained, 0 derived) in 1 objective, 2 configurations
metaSearch.bestPolicyConfiguration: unknown — no configuration of vb/coder · score (maximize) has a known lift per dollar: 2 unscored searches and 0 with only a spend floor
```

Every signal reports honestly rather than guessing: at 2 nodes and 1 shared unit, this real climb is below every lens's `insufficient`/`none` threshold, so `operatorYield`, `front`, `taskMatrix`, `editCredit`, `landscape` and `skillManifold` all say so instead of printing a number.
The objective key is `subject · metric (direction) · judge revision`. The transcript above was recorded before the revision was part of the key.
The two `--wired` behaviors above (`incumbentWithOperatorBandit`, `draftOnPlateau`, `nextUnitExtension`) fall back to their base policy's own behavior on exactly this "insufficient" case — the same code path a synthetic ledger with real signal values exercises, proved in each lens's own PR.


| Lens | Reports | Signal |
|---|---|---|
| `tree(state)` | a tidy tree of nodes and edges — the base view every other lens sits beside; a node with unknown-cost cells shows its known spend, its proven floor and how many cells are unknown, never a total | `tree.nodeCount` (drives no policy) |
| `operatorYield(state, { split? })` | each edge operator's proposals, re-proposals, outcome counts and yield: a node's gain over the root on the units it ran before any promotion (its first rung; every unit under `uniform`), divided by the known cost of producing and screening it. Every child runs its first rung whatever the screen later does with it, so an operator's yield is the mean over all its children, and an operator whose children score below the root keeps a negative weight. The cost is its even share of the proposal operation's cost over that operation's child edges, plus its cells allocated before its first decision (the first rung and the train feedback); cells of later rungs and the claim are the allocator's and the claim's choice, so they are not charged to the operator; a node counts once, under the operator of the edge that registered it, and a re-proposal adds a proposal but no outcome or sample; a node is excluded from yield when it was decided invalid, shares fewer than 2 of those units with the root, or its proposal or a screen cell has an unknown, unrecorded or zero cost | `operatorYield.weights`: an operator's yield mean once it has 6 or more yield-eligible nodes (`MIN_OUTCOMES_FOR_WEIGHT`), else `null` |
| `reportedEstimates(state, { split? })` | every node's raw mean improvement over the root, the same mean partially pooled toward its peers with its shrinkage, its gain on test units where it ran them, and the estimate to report; the selected node, the claim's finalists, and the best raw mean among the most-measured nodes | `reportedEstimates.node`: the selected node, else the best-measured node, with the estimate to state for it, or `null` |
| `screenFalseDrop(state)` | per rung, from recorded decisions: the nodes the rank advanced, the nodes the random-promotion share moved, the moved nodes the rank never advanced (the sample of what the screen dropped), drawn nodes a limit kept on the rung, and how many sampled nodes beat the kept nodes' median gain on the units the next rung adds, which the screen never read | `screenFalseDrop.rate`: false drops over sampled dropped nodes across rungs, with a bootstrap interval over kept and sampled nodes in `data`; `null` without a sample |
| `front(state, { split?, axes? })` | the Pareto frontier over per-unit mean score and known cost per attempted cell on the split (reusing `paretoFrontier`), with room for caller-declared extra axes; a node's total spend depends on how far the allocator measured it, so it is shown but is not an axis; a node decided invalid, scored on fewer than 2 units, with an unknown-cost cell on the split, or with a non-finite extra axis is excluded from every frontier pass, with the reason | `front.membership`: 1 for a node on the frontier, 0 otherwise (including an excluded node) |
| `taskMatrix(state, { split? })` | at most 200 nodes, evenly sampled in registration order when the ledger is larger, and their observed units; each axis is single-linkage clustered on the root-mean-square difference over shared scores, cutoff at the sample's own median pairwise distance; sampled results report `data.sampling` counts and the cap in `data.method` | `taskMatrix.specialistGain`: per unit cluster, the best sampled node's mean minus the mean of sampled node means, in the objective's direction, among nodes not decided invalid that scored every unit of the cluster; `null` with the reason, and omitted from the signal, below 2 such nodes or 6 units |

`agent-eval search show <ledger> [--tree] [--operator-yield] [--front] [--task-matrix] [--estimates] [--screen]` prints each lens's text form below the search summary, so an agent reading the CLI sees the same numbers Intelligence, discovery lab, VerticalBench and agent-runtime `improve()` would render from the same JSON.

The task matrix evaluates each node pair and each unit pair at most twice.
Its 200-node cap bounds node-distance calls to 39,800, under 1% of the 3,998,000 calls for 2,000 nodes.
It reuses the same `evenSample` helper as `landscape`; the matrix cells, unit clusters, and specialist gains all use those selected nodes.
Units observed only on omitted nodes are omitted too. The unit count itself is not capped.
For a larger ledger, `data.sampling` is `{ nodesClustered: 200, nodesTotal, cap: 200 }`, `data.method` states the cap and scope, and the text CLI prints how many nodes were clustered out of the total.
Ledgers with at most 200 nodes retain their complete output, including the original method text and absence of sampling metadata.
Within that node set, clustering preserves the median cutoff, missing-score rules, deterministic ordering, and specialist-gain eligibility.
Piped CLI output includes the complete JSON before the process exits.

Run the self-contained proof, optionally adding retained search ledgers:

```sh
pnpm build
pnpm exec tsx scripts/prove-task-matrix.mts
pnpm exec tsx scripts/prove-task-matrix.mts /path/to/search-ledger.jsonl
```

The proof compares piped CLI JSON with the library result and enforces the distance-call bound using V8 counters.
It reports ledger hashes, dimensions, complete output size, and elapsed library time.
Wall time is descriptive; the operation count is the performance guard.
On a retained 501-node, 24-unit scale ledger, node-distance calls fell from 44,650,773 to 250,500.
The complete 1,668,617-byte CLI output stayed identical.
This scale ledger is generated data; it does not establish research quality or a live deployment speedup.

`incumbentWithOperatorBandit({ seed, fixedWeights? })` (`/campaign`) is the one built-in policy that reads a lens signal: a hill climb, like `incumbent`, whose expansion operator is a weighted draw over `operatorYield`'s weights.
An operator without 6 measured outcomes yet draws on `fixedWeights` (uniform by default) instead of being starved until every operator clears the gate; a measured operator's weight is `fixedWeights[operator] + yield`, floored just above zero, because yield (dollars) and the fixed prior (an arbitrary share) are not on the same scale and a small positive yield should not draw less than an untested operator's default prior.

## Edit credit: which edits earned their score

`editCredit(state, { readArtifact })` (`@tangle-network/agent-eval/search`) treats the edits of a search as genes and follows them down its lineage.
It diffs each lineage parent and child line by line, with whitespace normalized, and cuts every changed run into paragraphs.
An added paragraph is an `insert` gene and a removed paragraph is a `delete` gene.
A gene's id hashes its kind, its location in the artifact and its normalized lines, so the same edit has the same id wherever a proposer makes it.
The lens computes these ids; the ledger records no hunk ids.
A node carries a gene when its content holds the paragraph (or, for a delete, lacks it), so carrying follows merges, re-proposals and reverts.
`readArtifact` returns a node's parsed artifact, and the caller verifies its bytes against the reference's digest.
A node whose artifact is unreadable, or a code surface whose patch is not in the ledger, has unknown content, and its steps yield no genes.

Credit pairs, on each clean lineage step, the side that carries the gene against the side that lacks it, on the units both scored.
A step is clean for a gene when every change on it belongs to one edit that introduced the gene, so a merge that also brings in other edits credits none of them.
Per unit, both sides average over the gene's clean steps, and `pairedDeltaTest` decides on the per-unit contrasts, staged like `NodeEstimate.method`: `none` below 2 units, `insufficient` below 6, `descriptive` below 20, `bootstrap` from 20.
The verdict is `pairedDeltaTest`'s own decision in each direction: `reusable`, `harmful`, `unresolved`, or `insufficient` below 6 units.
Genes with the same clean steps are linked: they have one credit, and they count as one edit.
Credit is not adjusted for the number of edits, because it steers what to reuse and test next and claims nothing.
`data.chance.expectedReusable` states how many reusable edits the verdict would call if no edit had an effect, so read the count against it.
A policy chooses a parent for its scores, so a parent is high by chance on the units it was chosen on.
On a step where the child gained a gene, that parent is the lacking side, and credit is biased toward `harmful`; where the child lost the gene, credit is biased toward `reusable`.
With no true effect, the generator below measured `harmful` on 4.3 % of measured edits under `uniform` (103 of 2,396, 40 searches) and 1.3 % under `asha` (31 of 2,412), and `reusable` on 0.8 % and 1.0 %.
Only the sealed test split is free of this bias, so a reusable edit still needs a held-out test before it ships.

Interactions compare a gene's step contrasts where another gene is present on both ends against where it is absent on both ends, in both directions.
The pairs with 6 or more units are tested with an exact two-sided sign test and flagged after a Holm correction; a flag is a reason for a factorial test, not a claim.
A flag says that a gene's credit depends on its context; the named partner can be a gene that travels with the true partner.

The signal `reusableHunks` counts the reusable edits, and `signal.top` names the first gene of each, best first; it is null until some gene has 6 units on clean steps.
`data.skillCandidates` turns each reusable insert edit into an inline skill resource with the `improve()` options that select it, for agent-runtime's SkillOpt (`surface: 'skills'`).
`agent-eval search show <ledger> --edit-credit [--json]` prints the lens, reading artifacts from the blobs the ledger names.
`scripts/synthetic-search-ledger.ts` writes a seeded search with planted edit effects through the real kernel and scores the lens against the planted truth.

## Record a search

`SearchRecorder` writes each fact the moment it exists.
Ids are deterministic and every write checks the ledger's state first, so a resumed search continues its ledger instead of conflicting with its own history.
Rationales and labels are redacted with the `share` profile before they are hashed; surfaces are stored as they ran.

```ts
import { openSearchLedger, SearchRecorder, surfaceNode } from '@tangle-network/agent-eval/campaign'

const ledger = openSearchLedger({ path: `${runDir}/search-ledger.jsonl`, searchId })
const recorder = await SearchRecorder.open({ ledger }, opening)
const root = await recorder.registerNode(surfaceNode(recorder, baseline))
await recorder.recordEdge({
  childNodeId: root.nodeId, parents: [], operator: 'seed', attribution: 'explicit',
  proposer: null, proposalKey: 'baseline', rationale: { unknown: 'the starting surface' }, diffs: [],
})
const cellId = await recorder.allocateCell({ nodeId: root.nodeId, taskId, split: 'selection', rep: 0, stage: 'root' })
await recorder.settleCell({ cellId, outcome, accounting, identity, runRecord })
```

`runOptimization` and `selfImprove` run on the kernel below and return the receipt on `searchHistory`.
The loop's scenarios are its proposer's feedback, so they are the train split; its promotions are budget decisions and it makes no claim.

`gepaOptimizationMethod({ searchLedger: { identity } })` records GEPA's search when it finishes, and `skillOptOptimizationMethod({ searchLedger: { identity } })` records SkillOpt's.
`importGepaPopulation` turns the population into nodes and `correlated` edges and reports collapsed duplicates.
`importExternalEvaluations` turns the callback's evaluations into `external` cells; a candidate GEPA evaluated but kept out of its population gets an `unknown` edge and is decided `pruned`.
The evaluation callback runs each request as a campaign and keeps a `CampaignCellMeasurement` of every campaign cell on the request's observation (`measurement`), never in the optimizer's response.
The importer records each distinct measured cell once, through `campaignCellSearchResult`, so an imported cell has the campaign cell's own outcome and dimensions, tokens, cost, model, duration, attempt and trace; every rep of a multi-rep evaluation is its own cell, and the search's `maxCells` is the evaluation limit times the reps.
A request the callback answered from an earlier request's cells is `reused` in the observation log and adds no cell; the import reports `measuredCells` and `reusedRequests`.
An evaluation refused after it measured, such as one whose evidence no excerpt fits `maxEvidenceChars`, keeps its cells on the refusal's `measurement`: the importer records them with their real tokens and cost and an `errored` outcome with code `evaluation-refused`, which keeps the measured metrics and is unscored because the optimizer received no score.
An evaluation whose campaign threw keeps the same way every cell that settled before the throw, with its real accounting, and each cell the throw interrupted, with code `campaign-threw`, unknown tokens and an unknown cost whose lower bound is the agent spend its receipts proved by then.
An observation log written before measurements were recorded, and a refusal that measured nothing, still record one cell per evaluation, with unknown tokens and cost.
A measurement logged before cells carried their trace imports as before, with an unknown trace that names the measuring attempt.
SkillOpt reports no parents, so every candidate it evaluated gets an `unknown` edge; its choice is `selected` and the others are `rejected`.
A composed GEPA recipe reports no population either, so its candidates are recorded the same way; every GEPA recipe writes a ledger.

## Run a search: the kernel

`runSearch` is the one loop every optimizer runs on.
It separates three decisions: where to expand (a `SearchPolicy`), where to spend rollouts (a `SearchAllocator`), and what to claim (the claim step on the sealed test split).
There is no generation barrier.
A lane that frees up takes the next allocated cell: claim cells first, then rung and root cells, then screens, then train cells.
The policy proposes when no cell waits, fewer than twice the lanes' capacity run, and the cap admits one proposal and its expected screens.

```ts
import { incumbent, runSearch, SearchRecorder, uniform } from '@tangle-network/agent-eval/campaign'

const policy = incumbent({ patience: 3 })
const allocation = uniform({ reps: 1 })
const recorder = await SearchRecorder.open({ ledger }, {
  ...opening,
  policy: { expansion: policy.name, allocation: allocation.name, seed },
})
const { state, leader, reason, claim } = await runSearch({
  recorder, root, codec, policy, allocation, proposer, executor, maxExpansions: 10,
})
```

For a sealed comparison, pass the registered count and the evaluator's scenario
records when opening the search. Keep the operator's final-evidence ledger on
shared durable storage across all searches, including searches over renamed
datasets. Each family with its own required count needs its own admission.

```ts
opening.objective.claim.requiredFinalUnits = requiredUnits
const recorder = await SearchRecorder.open({
  ledger,
  finalEvidence: {
    policy: { ledger: sharedFinalEvidence, requestId, evaluatorDigest, sourceDigestByScenarioId },
    finalScenarios,
    developmentScenarios,
  },
}, opening)
```

A planner can call `countUnusedFinalUnits({ ledger: sharedFinalEvidence,
sourceDigestByScenarioId }, claim, candidateScenarios)` from `/campaign` to
read the current count. A competing search may reserve units after that read.
Every new file-backed comparison or certification search with test tasks requires
the shared policy. When the claim omits `requiredFinalUnits`, admission uses
the number of distinct units in its fixed test roster. An explicit count requires
the policy even for an empty roster. Legacy search ledgers can still be read
and resumed under their original opening.
The recorder counts distinct independent units in this fixed roster, subtracts
prior reservations and development content, and refuses an undersupplied draw
before writing its opening. It reserves every admitted unit and records the
reservation hash in the search header. Opening the same search again requires
the same policy, ledger history and roster. The kernel automatically records
exposure before allocation. The existing `prepareSearchFinalEvidence` helper
also supports a separately bound callback on legacy searches.

The kernel calls `beforeClaim` after persisting the finalist plan and before any
test allocation or resumed dispatch. The helper records the baseline and finalist
artifact digests there. An interrupted search can replay that exact durable plan;
an already exposed request cannot start a fresh search, change its candidate roster,
or attach exposure retrospectively to test cells that already exist. A search that
closes without running test cells retains only its reservation. Custom callbacks
receive detached descriptors and must be idempotent for the same sealed claim.

The ports:

- **Executor:** `lanes()` declares pools of slots, each `hard` (it enforces `cellUsd` per cell) or `estimate` (it cannot); `place(cell)` picks a cell's lane; `run(work)` runs one attempt and returns its outcome, accounting and identity; `adopt(work)` returns an attempt an earlier process finished, or null.
  An environment fault is an `errored` outcome; a rejection stops the search.
  An executor that measures a cell with a one-cell `runCampaign` maps the campaign cell with `campaignCellSearchResult(cell, { execution, lane })`, as `runOptimization` does.
  Its metrics are `composite`, `judge.<judge>` for each judge and `dimension.<judge>.<dimension>` for each judge dimension; a failed judge contributes none and leaves the cell `errored`.
  Its `traceRef` is the one the cell carries: after an attempt's final flush, `runCampaign` asks the attempt's trace writer for `traceRef()` and records the answer as `CampaignCellResult.traceRef`.
  Dispatchers can attach a retained nested execution to that trace with `context.observeExecutionRun(runId)`. The existing trace ID still identifies the attempt's spans, and `execRunId` identifies the nested execution.
  The default writer answers with the W3C trace id of the attempt's run `<runAttemptId>/<cellId>/attempt-<n>` (the trace contract's `toW3CTraceId`), the spans it wrote to `<attempt>/trace/spans.jsonl`, each of which carries that id as `traceId`, and the spans opened but never ended as dropped.
  A `buildTraceWriter` that sends spans elsewhere implements `traceRef` with that store's id; a writer without it, such as a no-op writer, leaves the trace unknown with that reason.
  A cached cell keeps the trace of the attempt that measured it, and a cell cached before cells carried a trace stays unknown, naming its attempt.
- **Proposer:** `propose({ parents, operator, leader })` returns children with a label, a rationale and optional typed `attribution`, plus the operation's accounting.
  If a port runs several configured methods, it can attach `method: { kind, name, source }` to each child. The edge keeps that method and the kernel's operation ID; absent a method, it keeps the port's identity. Choose a distinct name for each method whose returns you want to track separately.
  Its output is stored as a `proposal` blob on `operation-recorded` before any child is registered.
  A proposer may also declare `intake(request)`: the artifacts the caller wrote before the search.
  The kernel asks once, after the root is registered and before it allocates any cell, and stores the output as an `intake` blob on an `intake-<n>` operation.
  Each child becomes a node with a `seed` edge: no parent, no proposer, and `intake-<n>:<position>` as its proposal key.
  The kernel orders the children itself, by a seeded permutation of their artifact digests, so the registration order does not depend on how the caller listed them.
  `intakeChildren` declares the most distinct children the intake returns: the kernel refuses a `maxNodes` that cannot hold them, a search with a test split refuses a cap that cannot screen them, and an intake that returns more is recorded failed and stops the search.
  `intakeReservationUsd` (default 0) is the intake's own price: the operation starts under that reservation, the cap must admit it, and the claim's first-round check counts it.
  The stored intake records how many children the intake returned and the digest of each one it dropped: a repeat, or the root returned again.
  When the codec declares `digest(artifact)`, a child whose stored digest differs from it is refused.
  `searchPoolProposer({ candidates, codec, followOn })` is the port for a fixed pool; it names each candidate by `codec.digest`, the same digest its node gets, its revision covers those digests, and `followOn` names a proposer that derives further children once the pool is screened.
- **Codec:** `node(recorder, artifact)` content-addresses an artifact, `diff` stores the parent-to-child diff, and `load` reads a node's artifact back.
- **Policy:** `expand(view)` returns parents and an operator, or null to wait; `leader(view)` names the node the search keeps.
  The view holds the policy split (selection, or train when a search has none) and no test cell: per-unit scores, paired estimates, every node's lineage, status and defect count (`nodes()`), and each node's posterior on its improvement over the root (`posterior`, from `searchPosterior`, computed once per ledger state).
  The kernel refuses an expansion without a parent or with a parent whose screen has not finished; an invalid node is never screened, so it is never a parent.
  Built-in policies default to a common quality rule: a node leads when it dodged no unit (no cell ran and ended unscored), scored every unit the leader scored, and beats the leader's mean on them.
  A node measured on fewer units than the leader, such as one an allocator has only screened, cannot take the lead on less evidence.
  A leader with no scored unit, such as a root whose every cell ended unscored, holds no evidence, and the first node that dodged no unit takes the lead from it.
  `incumbent({ patience, minImprovement })` is the hill climb: it expands the leader once every earlier child is screened.
  With `minImprovement`, a node takes the lead only when its mean beats the leader's by more than that margin, in the metric's units.
  `crowdedFrontierParent({ seed })` draws the parent from the Pareto frontier by a seeded crowded tournament.
  With `resources` and `selectResourceAdvance: true`, it can select a candidate that ties on every paired unit, improves at least one configured resource measure, and worsens none. The loop receipt verifies the selected surface against the closed ledger and records the paired resource measurements. Its cost receipt identifies any missing bill and retains the known subtotal. An independent gate decides release. See [parent and candidate selection](./campaign-proposers.md#choose-the-parent).
  `aide({ drafts, debugProbability, maxDebugDepth, stallAfter })` (defaults 5, 0.5, 3, 4) is AIDE's policy with three changes for noisy scores.
  It drafts whole alternatives from the root until `drafts` nodes were drafted.
  Then, with probability `debugProbability`, it debugs a buggy leaf whose chain holds fewer than `maxDebugDepth` debug edges; a node is buggy when at least half of its final cells outside the test split `failed`, and an `errored` cell never makes it buggy.
  Otherwise it improves a parent drawn by Thompson sampling from every screened node that is not buggy: the root at 0, every other node from a normal with its mean improvement over the root and the pooled between-unit variance divided by its shared units.
  Until some node shares 2 units with the root the variance is unknown and the draw is uniform.
  When the drawn parent's lineage (the nodes under its nearest draft, or under the root) has had `stallAfter` improve children in a row that did not raise its best posterior mean, the improve forks from the node with the best posterior mean instead.
  A fork's children restart the run of the lineage they join, so a stalled lineage that holds the global best forks once, not on every later expansion.
  `beam({ width })` expands the top `width` nodes by posterior mean, the member with the fewest children first; a member is the root, a node an allocator advanced, or a node that scored every unit the root scored.
  Each edge records the rule and evidence that chose its parent (`aide:draft`, `aide:debug`, `aide:thompson`, `aide:uniform-draw`, `aide:stall-fork`, `beam(width=k)`).
  Pair `incumbent` and `crowdedFrontierParent` with `uniform`, and `aide` and `beam` with `asha`: a hill climb expands only the leader, and under `asha` the root keeps the lead until a child finishes the top rung, while a posterior stays honest about a node measured only on the first rung.
- **Allocator:** `plan(state, nodeId, rung)` lists the cells a node needs through its rung; the kernel allocates the ones the ledger lacks.
  `advance(view)` names the nodes the evidence moves to a further rung, and `prune(view, keep)` names, at close, the nodes left waiting.
  The kernel records each `advanced` decision only once the cap admits its rung's cells, then allocates them.
  `uniform({ reps })` gives the root every train and selection task as `root` cells, and every other node every train task (`train`) and selection task (`screen`); it has one rung.
  `asha({ units, eta, trainUnits, reps })` is asynchronous successive halving over one permutation of the selection units, seeded by the search's seed.
  Rung k is the first `units × 2^k` units (default 6, 12, 24, ...), and the top rung is every unit.
  The root runs every unit first; a new node screens on rung 0 plus `trainUnits` (default 2) train units, which are the proposer's feedback and never rank.
  Every node at a rung runs the same units as its parent, the root and its siblings, so every contrast pairs.
  A node that finished rung k advances once it ranks in the top floor(n / eta) (default eta 3) of the n nodes that finished rung k, the root included, by mean over the rung's units.
  A node with an unscored unit ranks last and never advances.
  There is no barrier: a node outside the top waits, and at close it is decided `pruned` with its rank.
  These are rank decisions: they spend budget and claim nothing.
  `asha` is a screen: it ranks raw means on a few units with no interval, so it drops some nodes that are better than the ones it keeps, at a rate nothing controls. Validity lives in the claim, on units the screen never read.
  `asha({ randomPromotion })` (default 0, off) measures a share of each rung's finishers one rung further whatever their rank. A node's draw is fixed by the search seed, the node and the rung and is taken before its rank is read; a drawn node that finishes outside the top advances under the rule `random-promotion` (`SEARCH_RANDOM_PROMOTION_RULE`) without a rank on the next rung. If a later finisher moves it into the top, the rank advances it too, as a second `advanced` decision under the allocator's name; otherwise it is pruned at close. A rung ranks only the nodes the rank brought there, so the rank keeps the same nodes it would without the share, and the drawn nodes the rank never advanced are a random sample of the nodes the screen dropped. The `screenFalseDrop` lens reads them to say how often the screen dropped a node that, measured one rung further, beat the median node it kept.
  Without a selection split, `asha` ranks the train split, as the policy does.

**Budget.**
Every reservation passes the ledger's admission rule: committed spend plus open reservations plus the unspent claim reserve plus the new hold stays within `maxUsd`.
A claim cell draws on the reserve held since the start, so overspend on earlier cells cannot stop the claim.
The kernel checks `state.budget.headroomUsd` first and prices an expansion as one proposal plus `childrenPerProposal` screens.
A hard lane holds its maximum; an estimate lane holds 1.5 times the p99 of its settled cells once 20 settled, else its prior.
Spend above a hold is recorded as overspend, never refused.
Expansion stops at `maxNodes`, `maxExpansions`, the deadline, after `patience` expansions without a new leader, when the cap cannot admit one more expansion or overspend took the search past it, or when the proposer stops.
Allocated cells still run; at the deadline the ones not yet started are cancelled.
A node that finishes a rung is ranked at once, so rungs keep opening after expansion stops, until the deadline or the claim.
At close the allocator prunes the nodes left waiting on a rung, except the policy's leader.
A search without a test split closes with no claim: the leader is decided `selected` when it has a scored cell, and every other undecided node `rejected` with its estimate against the leader.
A search with a test split closes with its claim (below).

**Divergence.**
When a node's cells finish, the kernel compares it with its primary parent.
If its train mean rose on the train units they share while its selection interval against the parent (6 or more units, not indeterminate) lies wholly on the worse side, the node is decided `invalid` with rule `divergence` and the interval as its basis.
Train is what the proposer reads, so a gain there that selection contradicts is the signature of fitting the feedback instead of the task.
An invalid node is never a parent and never a finalist.
The check reads the screen once; a node an allocator advanced is not judged again on its rung cells, after a restart either.

**Resume.**
The ledger is the only checkpoint.
Running the kernel again on an open ledger replays it and continues.
An operation that started without a result is recorded `failed` with an unknown cost and a floor of 0, and the next proposal runs under a new operation id.
A recorded proposal whose children were not all registered is finished from its stored output.
An intake follows the same two rules, and it is never taken twice: a ledger with a recorded intake registers the children that record names, whatever pool the restarted caller passes.
A restarted proposer whose intake identity differs from the recorded one is refused, as is a first intake on a ledger that already allocated a cell; a changed pool is a derived search.
A cell the ledger shows unsettled is offered to `executor.adopt` before its first dispatch, so an attempt that finished before the restart is recorded once and not run again.
Aborting the `signal` pauses the search: in-flight cells are aborted, a scored result that still arrives is recorded, an attempt that ends in an error while the search stops stays unsettled (the error may be the interruption), and the ledger stays open.
One kernel runs a ledger file at a time on a host: a second one is refused by a pid lock beside the ledger, and a killed holder's lock is reclaimed.
A closed ledger returns its result; more work on a closed search is a new search.

A node an allocator advanced stays a possible parent while its rung cells run, after a restart too.
An `asha` search ranks a node when it finishes a rung, and `aide` and `beam` expand while other screens run.
A restart that changes the order cells finish in can therefore change a promotion or a parent.
The resumed ledger holds only decisions that its own evidence supports.
A hill climb under `uniform` waits for every screen, so its resumed search equals the uninterrupted one.

`scripts/search-sim.ts` runs the real kernel, ledger, policies and claim over a seeded synthetic objective, proposer and executor.
`kill-resume` SIGKILLs it at random ledger positions and compares the resumed search with an uninterrupted one.
`claims --searches 200 --null` runs 200 searches in which no node differs from the root and reports how often the claim ships, with Wilson and Clopper-Pearson intervals; `--plant-gain X` plants a real gain to measure how often the claim finds it.
`compare --seeds 200 --arms incumbent+uniform,aide+asha` runs one search per seed under each `policy+allocation` arm and reports the cells each allocated, the node each kept, how often it kept the planted node and how often it kept a node at least half the planted gain above the root (each with a Wilson interval), and the units each edge pairs on; every later arm is paired with the first by seed, with an exact sign test.
`--max-cells N` caps the cells a search allocates, so arms compare at equal cells.
`--pool-gap X` swaps the hill climb for a fixed pool with one planted best candidate; `--deep-gain X` plants a gain at depth `--deep-depth` (default 3) of one lineage, behind neutral path nodes (or a gradient with `--deep-ramp`), with every other edit a loss.
`--defect-rate X` makes a share of children fail every cell as a defect, which `aide` debugs.
Every simulated run re-derives each `advanced` and `pruned` decision from the ledger just before it.
It also rebuilds the policy's view from the ledger just before each proposal started and checks that the policy returns the recorded parents, operator and selection evidence.

### Open a search: `openKernelSearch`

`openKernelSearch` is the one path from a preset's options to an opened ledger.
Each part of the full path is an option that is off by default: `splits.selection` and `splits.test` are empty, every limit in `budget` is unset, and `reservedClaimUsd` is 0.
On a ledger with no header it first runs the kernel's start on a copy of the opening held in memory, with the root, codec, lanes and proposer sizing the caller passes as `preflight`: a search the kernel would refuse before its first cell (an unpinned judge, a reserve or cap that cannot cover the claim and one screening round, an intake that `maxNodes` cannot hold, a seed above 32 bits) is refused before the ledger is written or a sealed unit is reserved.
`heldOutUnits` is computed from the splits.
`records` binds JSON records to the header by digest and stores them with the search's blobs; the header names each by `urn:sha256:<digest>`, with no path, so a ledger moved with its blobs opens to the same header.

`runOptimization` opens through it.
Its `search` option exposes what it used to fix: `allocation` (default `uniform({ reps })`), `selectionScenarios` and `testScenarios` (default none) and `reservedClaimUsd` (default 0).
`search.finalEvidence` is the operator's shared final-evidence policy; the recorder reserves the test scenarios in it when the search opens, and refuses a new comparison or certification search with test scenarios that has none.
A caller that sets none of them gets the header it always got from this kernel revision.
With a selection split the proposer reads only the train cells the allocator planned for each candidate, and the leader and the parents follow the policy's ranking on selection; each generation record then says `promotedOn: 'selection'`, its candidates' `composite` and coverage describe those train cells, and `emitLoopProvenance`, whose record is a chain of train-composite promotions, refuses it.
The settled selection and test cells are returned as `heldOutCells` and counted in the run's cost.
With a test split the search closes with its claim, which `RunOptimizationResult.searchClaim` returns; a pool of more than 3 candidates is claimed on its top 3 by selection rank.
`runImprovementLoop` passes `search` through, refuses `testScenarios`, `reservedClaimUsd` and `finalEvidence` there (its holdout comparison is its one claim), refuses selection scenarios that are also holdout scenarios, and counts selection scenarios as development evidence for its claim.

**Kernel revision.** `SEARCH_KERNEL_SOURCE.revision` digests the kernel's definition, and the header records it.
A ledger opened under another revision is a different search and cannot be continued: since intake reservations entered the definition, a `runOptimization` run directory opened by an earlier release is refused with `a changed search is a derived search`.
Start such a run in a new run directory, or pass a new `searchLedger`.

### Run a pool of designs: `runDesignSearch`

A design is a program another package runs.
This package stores it, gives it a digest and measures it through a callback; it never reads what the design means.
`searchDesignCodec` registers a design under the existing `runtime-config` kind, in a blob whose role is `design`.
The node's digest is the canonical JSON of `spec`.
`factors` is an optional typed record of named features, stored with the node and outside its digest: the kernel never interprets it.

`runDesignSearch` turns every part of the kernel's path on for a control and a pool of designs; [design-search.md](design-search.md) gives its purpose, every setting with its default, and what its results do not claim:

```ts
import { openSearchLedger, runDesignSearch, verifySearchClaim } from '@tangle-network/agent-eval/campaign'

const result = await runDesignSearch({
  ledger: openSearchLedger({ path, searchId }),
  subject: 'team/structure',
  control,                       // SearchDesign: { spec, label, factors? }
  pool,                          // designs written before the search
  tasks: { dataset, tasks, units: { train: 0, selection: 12, test: 24 } },
  seed,
  objective: { metric, direction: 'maximize', judge, claim },
  identity: { agent, model },
  lanes,
  run: (work) => runTeam(work.artifact.spec, work.taskId),
  adopt: (work) => finishedAttempt(work.runId),
  budget: { maxUsd: 250 },
  finalEvidence: { ledger: sharedFinalEvidence, requestId: searchId, evaluatorDigest },
})
verifySearchClaim(result.state)  // { status: 'verified' }
```

- **Task draw.** `drawSearchTasks` shuffles the dataset's units from the seed and takes the test units first, then selection, then train; every task of a unit goes with its unit, and a draw larger than the dataset's open units is refused.
  `exclude` names units no split may take, and the record keeps the excluded units the dataset holds.
  A new `runDesignSearch` excludes every unit the shared final-evidence ledger holds for another search (`finalUnitsHeldElsewhere`), so a second search on the same dataset draws its test units from the rest; a resume takes the exclusions from its stored draw, so the splits do not move as the shared record grows.
  The header carries the draw before any cell exists: `identity.benchmark` is the dataset revision, `policy.seed` the seed, the splits the drawn tasks, and a `task-draw` record holds the dataset's tasks, the sizes and the drawn units.
  `verifySearchTaskDraw(header, record)` makes the draw again from the record and compares; the preset runs it on every open.
- **Pool intake.** Every pool design is registered through the proposer port's intake, in the kernel's seeded order, before any cell is allocated.
  A pool design that repeats the control or another design is refused.
- **Plan.** The search states its plan as it opens (`openSearchPlan`): the pool, and what a follow-on proposer may add, as the designs; the allocator; one tier on the lanes priced at the dearest lane's cell; a continuous outcome; the dataset's unused units; and the noise floor when `noiseFloor` is given. `plan` replaces any of these, and `plan: false` opens without one. `result.plan` holds the plan and its report against the closed ledger.
- **Noise floor.** `runDesignNoiseFloor(options, { ledger })` runs the control's A/A on the same draw, lanes and executor, from `kernelSearchOpening` through `noiseFloorOpening`, at the claim form's finalist count and the allocator's repeats; its record, passed as `noiseFloor`, sizes the plan's claim and flags a minimum effect under the floor.
- **Screen.** `asha(options.allocation)` screens on the selection split, with its `randomPromotion` share when one is set; `result.screen` is the `screenFalseDrop` lens.
  Train cells are a proposer's feedback and never enter a rank, so `trainUnits` defaults to 0 unless a follow-on `proposer` is given.
- **Claim.** The test units are run once, on the control and at most `objective.claimForm.maxFinalists` finalists (3 by default), and the search closes with the claim in the header's form: a pool larger than that is claimed only on its best by selection rank, never on every design against the control. Cells that grade planted items beside the real answer (`gradeWithPlants`) carry the judge's error into the claim.
- **Readings.** `result.estimates` is the `reportedEstimates` lens: a finalist at its test gain, any other design at its selection mean pooled toward its peers. With `organization`, each pool design's invariants ride on its intake's attribution record and `result.organization` is the `organizationLens`: per design, the score as assigned and as formed, the formation rate and the organization features.
- **Sealed units.** `finalEvidence` is the operator's shared final-evidence policy, described under [Run a search: the kernel](#run-a-search-the-kernel).
  The preset hands the recorder the drawn test tasks as the final roster and the train and selection tasks as development; each task is one scenario whose id is the task id and whose unit is written where the claim's `independentUnit` reads it, so that path may not start with `id` or `kind`.
  The recorder reserves the test units before it writes the opening, so a draw whose test units an earlier search reserved is refused, and a new comparison or certification search on a file ledger is refused without the policy.
- **Dollar cap.** `budget.maxUsd` is required, and `reservedClaimUsd` defaults to the claim's full need at the dearest lane's cell price (`searchClaimReserveUsd`).
  `maxNodes` defaults to the control plus the pool, so the search closes with reason `max-nodes` once the pool is measured; with a follow-on `proposer` it is unset.
- **Lane blocks.** `searchLaneBlocks` places every cell of one task unit on one lane, whichever node runs it, so no comparison between arms on a unit mixes two lanes.
  Units take the lanes' slots in a seeded order, a lane of capacity c offering c slots; a unit that already has cells in the ledger keeps their lane.
  `searchLaneBlockReport(state)` reads from a ledger which lanes each unit's cells were placed on.

**What a restart keeps.**
Calling `runDesignSearch` again with the same options on the same ledger continues the search; that includes the `finalEvidence` policy it was opened with.
A cell whose `cell-settled` event is in the ledger is replayed and never run again.
A cell that was allocated and not settled is offered to `adopt` before its first dispatch: when the executor still holds the result of that `runId`, the kernel records it without running the attempt.
An unsettled cell the executor holds no result for runs again under the same attempt number, so the preset's default `adopt`, which holds nothing, reruns every attempt that was in flight.
The kernel keeps no record of attempts between `cell-allocated` and `cell-settled`; retaining a finished attempt across a kill is the executor's part.
Under `asha` a restart that changes the order cells finish in can change which design is advanced; the claim is made from the test cells alone and verifies either way.

## Geometry lenses: `landscape` and `skillManifold`

A lens is a pure function of a `SearchStateView` from `@tangle-network/agent-eval/search`.
It returns `data` for a view and one `signal` that a policy or an allocator reads, so a person and the climber read the same number.
A geometry lens signal states its `method`, its sample `n`, and, when its value is null, the reason in `insufficient`.
A lens never imputes a score or a cost.

`landscape(state, embed?, options?)` places every node in two dimensions by landmark classical multidimensional scaling of a distance between profiles.
The default distance, `lineageEdits()`, counts the improve, debug and merge edges between two nodes.
A draft is written afresh, so the lineage distance leaves a draft's lineage unplaced; `surfaceTextEdits(read)` places it by line edits between the surface texts.
`vectorEmbedding(name, vector)` takes a caller's vectors, for example a model embedding of each profile.
A node's score is its improvement over the root on shared units, with the standard error that `searchPosterior` gives it.
The surface is ordinary kriging with each node's own noise; a grid cell is null where the nodes leave more than half the prior variance unexplained.
No surface is drawn unless distance predicts score: the fitted length scale must raise the log-likelihood by 1 or more over independent node scores.
Basins are peaks of the node scores on the 6-nearest-neighbour graph that stand above their saddle by z standard errors.
z is the Bonferroni normal quantile at 5% over the graph's local maxima, so a flat landscape of noisy nodes counts one basin at least 95% of the time.
The surface and the basins need 6 nodes that share 2 or more units with the root.
The signal `plateau` is the rise of the best improvement over the root across the last 6 accepted nodes, divided by that node's standard error.
An accepted node is screened, dodged no unit, and shares 6 or more units with the root.
`draftOnPlateau(base, { window, below })` wraps any policy: on every `window`-th expansion, when `plateau` is below `below` (default 1), it drafts from the root; otherwise `base` expands.
A draft pays off only when `base` expands drafts that trail its leader, as `aide` does; `incumbent` expands only its leader.
The trigger adds drafts to `aide`'s own; it does not replace them.
In `scripts/search-sim.ts plateau` (30 seeds, 24 expansions, root lineage capped at 0.62), `draftOnPlateau(aide({ drafts: 0 }))` kept 0.198 less true quality than `aide()` (95% paired bootstrap [−0.230, −0.163]; 25 of 30 seeds worse).
With the cap removed, the difference was not detectable (−0.012 [−0.049, +0.026]).

`skillManifold(state, k?, options?)` factors the node × unit matrix of per-unit means as `b_u + P_i · Q_u` on standardized scores.
Alternating ridge least squares reads only observed cells; a missing cell is masked, never filled.
Five-fold cross-validation over held-out cells picks the intrinsic dimension by the one-standard-error rule.
With fewer than 6 nodes and 6 units the dimension is insufficient, and `k: 'auto'` fits one descriptive axis.
The signal `nextUnit` names the unit whose next cell removes the largest expected share of the variance of the leaders' contrasts.
It needs 2 leaders with 6 or more modelled units and a cross-validated cell noise.
`skillCalibration(lens)` keeps the unit loadings of a fit whose cross-validation found an axis.
`asha({ extend: nextUnitExtension(calibration) })` fills each rung it opens with the units that best separate the leaders, read from the ledger at the decision that opened the rung.
The extension is off by default.

`agent-eval search show <ledger> --landscape --skill-manifold` prints both lenses as text; `--landscape` reads surface texts from `blobs/` beside the ledger and checks each digest.
`scripts/search-sim.ts plateau` compares `incumbent` with `draftOnPlateau(incumbent)` by seed, and `scripts/search-sim.ts adaptive` compares `asha` with the extension.

## Plan before spend

A search states what it will cost and what it can resolve before its first cell, and reports planned against realized when it closes.
`planSearch(input)` is seeded arithmetic over stated inputs; [`src/campaign/search-plan.ts`](../src/campaign/search-plan.ts) owns the rules, and `SEARCH_PLAN_RULE` digests them.

Inputs: the number of designs; the tiers (a cell size, its lane and its per-cell caps); each lane's measured rate (cells per day, and tokens, list dollars, percent of a seat window and box minutes per cell); `eta`; the units and tasks each rung adds; the test units; the repetitions; the attempts a cell is priced at; the claim's minimum effect; a noise record; infrastructure dollars per cell or per box minute, and the balance; the unused task units.
A rate is supplied, or read from an earlier ledger with `searchLaneRate(state, lane)`; the noise is supplied, or read with `searchPilotNoise(state)` from the split that search ranked on.

Outputs:

- **Rows.** The cells of the root, each rung, the random promotions, the train feedback and the claim, each priced in tokens, list dollars, seat percent, infrastructure dollars and days.
  A figure no lane measured and no cap prices is `null`, and `totals.unknownCells` counts the cells it leaves out: unknown, never zero.
  Days add up over the rows, because a rung follows the rung below it.
- **Three counts.** `asha` has no barrier: a design advances the moment it ranks in the top `1/eta` of the nodes that have finished its rung so far, the root among them, so the designs that advance differ from, and usually outnumber, those a rank taken once would let through.
  A row's `designs` and `cells` are the expected count, the mean of the seeded screens run under that rule, with the central 95% as `range`.
  `barrier` is the count a hand sizing uses, `floor((d + 1) / eta)` of the `d` designs of a rung once all of them have finished.
  `upper` holds no design back, which is the most the rule can allocate; a cell limit on the search (`budget.maxCells`) caps it.
  `totals` carries the expected figures with the same figures at `barrier` and `upper`.
- **Designs.** How many designs enter each rung, as a funnel, and how many the stated limits and the balance admit with rung 0 cells of their own.
- **The claim.** The power of the claim's own decision at the minimum effect for each finalist count, the smallest effect that reaches the target power, the units that must all agree, and the test units the minimum effect needs: `unitsForMinimumEffect` by the claim's own simulated power, beside `unitsByNormalApproximation`, which is a lower bound.
  `settings.sizingMaxUnits` bounds the counts that sizing simulates; it is unbounded by default, and a continuous claim sized at tens of thousands of units simulates for minutes.
  `claim.test` says what the claim will do: `run` when a finalist count reaches the target power (the claim tests the largest such count), and `test-cannot-resolve` when none does.
  The kernel then runs no test cell and closes with the root, so the plan counts no claim cell.
  A claim that runs tests only finalists that beat the root on the top rung, and none when no design does, so the claim row's expected count is the mean over the seeded screens; its `barrier` and `upper` counts are the root and every finalist the claim may test.
  `claim.underpowered` says what a claim does when no finalist count reaches the target power: `no-test` closes it `test-cannot-resolve` with no test cell; `estimate` is the kernel claim under `claimForm.onUnresolvable: 'estimate'`, planned as a test of 1 finalist whose effect is reported with an interval; `test-every` is a comparison run outside the kernel, planned at every finalist as an estimate.
  `SearchRecorder.open` sets it, and the finalist count, from the header's claim form.
  `claim.finalists` describes the claim and does not set it.
- **The screen.** The probability that the truly best design is measured on every unit, that it ranks within the claim's finalists, and that it goes to test, with each rung's share, and the probability that the claim runs its test at all (`testRuns`); simulated under the least favourable arrangement, where it leads every other design and the root by exactly the minimum effect.
  `settings.screenSimulations` sets the number of simulated screens (2000 by default); each probability carries its Monte Carlo error.

Flags and the settings that turn them into refusals (`SEARCH_PLAN_DEFAULTS` holds the defaults):

| Flag | Raised when | Refuses when |
| --- | --- | --- |
| `over-balance` | the upper infrastructure dollars exceed the stated balance | `refuseOverBalance`, on by default |
| `balance-unchecked` | a balance is stated and some cells have no infrastructure price | `refuseOverBalance`, on by default |
| `check-on-shared-host` | the per-cell check runs on a host other work shares | `refuseSharedCheckHost`, on by default |
| `cannot-resolve` | the planned finalist count does not reach the target power, or the claim cannot be made | `refuseUnresolvable` and no finalist count reaches it; off by default, which records what the claim will do |
| `under-noise-floor` | the plan reads a noise floor and the claim's minimum effect is under its difference at the test units | `refuseUnresolvable`, off by default |
| `contrasts-unplanned` | the claim form registers pairwise or top-k contrasts, which the plan does not size; the claim decides at its own power check which of them decide | never |
| `selection-on-unvalidated-tier` | a rung on a tier other than the claim's has no record that covers it | `refuseUnvalidatedSelection`, off by default |
| `unaffordable` | the expected totals exceed a stated limit on days, list dollars, seat percent, cells or nodes | `refuseUnaffordable`, off by default; never when only the upper totals exceed it |
| `limit-unchecked` | a limit is stated and some cells have no rate for it | `refuseUnaffordable`, off by default |
| `pool-shortfall` | the search needs more task units than are unused | `refusePoolShortfall`, off by default |
| `balance-unknown`, `unmetered`, `planning-only`, `noise-not-measured` | a figure cannot be checked or priced, the plan budgets what no allocator runs, or an earlier ledger gave no variance | never |

A limit refusal is a `SearchPlanRefusedError` (a `LimitExceededError`); a refusal of the design (`cannot-resolve`, `under-noise-floor`, `selection-on-unvalidated-tier`) is a `SearchPlanUnsoundError` (a `ValidationError`). Both carry the plan.

A tier validity record (`measureSearchTierValidity`) holds two measurements: the spread between two known-different designs on the tier, by the paired decision, at equal cost (their dollars per cell are known, and within `maxCostRatio` when that rule is set); and the rank agreement with the tier above over randomly promoted designs, by a sealed measure validity study whose direction a few calibration designs fix.
The claim's tier is the reference and needs no record.
A rung on any other tier needs a valid record of that tier whose rank agreement names the next tier of the plan and rests on at least `tierMinPromoted` promoted designs (30 by default); the flag says which condition failed.
Rungs on several tiers and stated per-rung counts of random promotions (`randomPromotions`) are planning only: no allocator assigns a rung to a cell size or promotes a stated number at random, so the designs a validity record needs are gathered by running them on both tiers by hand. The plan flags both as `planning-only`.
The `asha` random-promotion share is run, and planned: the plan reads it from the allocator's schedule and adds to each rung the share of the designs expected to finish outside the top below it.

`SearchRecorder.open({ ledger, plan }, opening)` makes the plan from the search itself: the rungs, `eta`, feedback, repetitions and random-promotion share from the allocator's `schedule(header)` (`plan.allocation` is the allocator the search runs, and must be the one the header names), the test units, minimum effect and seed from the header, the finalists and what an underpowered claim does from the header's claim form, and the limits on cells, nodes, list dollars and days from the header's budget.
`plan.noise` is stated, an earlier search's pilot variance (`{ fromLedger: state }`), or a noise floor (`{ fromNoiseFloor: record }`) of the design on the same path: `searchNoiseFloorNoise(record, testUnits)` takes its paired variance and the floor's difference at the test units (`noiseFloorDifference`: the `upper` figure, else `estimate`, else `withinRun`).
A tier's `lanes` names the lanes beside its rate's lane that run its cells at the same size, so a search blocked across several lanes reports no lane deviation.
It stores the plan as the `search-plan` artifact of `search-opened`.
A refused plan throws before the header is validated against other searches, before the sealed-unit reservation and before anything is appended, so it leaves the ledger and the final-evidence journal untouched; every flag goes to `plan.onWarning`.
A resumed search keeps the plan it opened with.
`SearchRecorder.close` stores `searchPlanReport(plan, state)` as the `search-plan-report` artifact of `search-closed`: planned and realized cells and designs per rung with the lanes they ran on, days, tokens, list dollars and infrastructure dollars, the claim as planned and as made, and every deviation in words.
A search that ranks on its train split has its train cells reported as rung cells; one with a selection split has them reported as feedback.
Realized infrastructure dollars are the ledger's recorded box minutes at the plan's `infrastructure.usdPerBoxMinute`, and `null` without that price. A ledger records no seat window, so the realized seat percent is `null`.
When the plan cannot be compared (its blob is gone, or it was made under another revision of the rule) the artifact records why, and the search still closes.
`storedSearchPlan(state, read)` and `storedSearchPlanReport(state, read)` read both back, and `agent-eval search show <ledger>` prints them after the summary.

`runOptimization` states a plan for every search it opens: the most designs it will propose (`populationSize × maxGenerations`), its allocator, one tier on its lane, and a continuous outcome.
`searchLedger.plan` adds rates, prices, a balance or settings, and `searchLedger.plan: false` opens without a plan.
The result carries the plan and its report as `searchPlan`.

## The claim

A search that declares a test split ends in its claim, made once, on test data no node was selected on.
`runSearch` refuses to start such a search without a selection split, a claim `minimumEffect`, and a pinned judge.
Under a cap it also refuses a `reservedClaimUsd` below `searchClaimReserveUsd({ testTasks, reps, cellUsd, finalists })`, the hold for the root and the header's finalist limit (3 when it names none) on every test task, or a cap that cannot also cover the root and one screening round.
Size the reserve at the hold the lane will take: an estimate lane holds 1.5 times the p99 of its settled cells once 20 settled.

When expansion stops, the kernel:

1. **Fixes the design.** `planSearchClaim` ranks the finalists: at most `claimForm.maxFinalists` non-root nodes (3 by default), not invalid, that scored every selection unit and beat the root's mean on them, best selection mean first.
   Under `asha` these are nodes that finished the top rung.
   It fixes the estimator (binary when every unit is one task at one repeat and every pre-test score is 0 or one value, else continuous).
   It checks power: `pairedPromotionPower` simulates the claim's own `decidePairedPromotion` call at a true improvement of `minimumEffect`, with the search's pooled between-unit selection variance, on the test units, at the Bonferroni confidence.
   It keeps the largest k whose test cells the unspent claim reserve and headroom cover and at which every registered contrast reaches power 0.8.
   The plan is stored as the `claim-plan` blob on the `claim` operation before any test cell exists.
2. **Seals the family.** Each planned finalist is decided `finalist` with its selection estimate against the root.
   From here the search only claims: no node advances to another rung.
3. **Runs the test together.** When provided, `beforeClaim` must complete before any test allocation or resumed dispatch. The root's and the finalists' test cells are allocated task by task and dispatched before anything else, so drift over a long search cannot bias the pairs. They run past the deadline, on the reserve held since the start.
4. **Decides.** `decideSearchClaim` tests each finalist against the root with `decidePairedPromotion` on per-unit test outcomes at confidence `1 - 0.05 / family`, requiring every deciding unit. The family is k when the header registers no other contrast.
   The promoted finalist with the largest improvement is `selected` and the claim is `ship`; otherwise the claim is `hold` and the root is kept.
   Every other open node is `rejected` with its selection estimate against the root.

When the reserve cannot cover one finalist, the claim closes as `test-cannot-resolve` and spends nothing on test cells.
When the power check fails (a continuous claim needs at least 20 test units to be decided at all), `claimForm.onUnresolvable` decides what happens, as [the claim's forms](#the-claims-forms) describe.
The claim records its rule (`SEARCH_CLAIM_RULE`, whose revision digests every parameter), the family-wise confidence, the power check, each finalist's test estimate and deciding interval, and its reason.
`verifySearchClaim(state)` makes the claim again from the closed ledger alone and compares it byte for byte: the power check, the finalists, each finalist's test estimate and interval, the selection, the decision and the reason.
It reads no blob, so a store that keeps digests only can run it.
The finalists are the nodes decided `finalist`, in decision order; whether the budget covered k finalists' test cells is read from the claim cells that ran.
It returns `verified`, `mismatch` with the differences, or `unknown` for a claim another rule revision made.
The projector checks the claim's structure (every finalist named, the Bonferroni confidence of each test and contrast, every registered contrast present, nothing promoted from an estimate, a ship's held-out units, pinned judge and judge error under its registered bound) but not its numbers, so a store keeps what `verifySearchClaim` derives, never the producer's claim as written.
`runSearch` runs it on every close and on every rerun of a closed ledger, throws on `mismatch`, and returns it as `SearchRunResult.claimVerification`.
`searchClaimDecision(state, nodeId)` returns the `PairedPromotionDecision` the claim made for one tested finalist, made again from the closed ledger: the root as control, the improvement as `delta`, at the finalist's Bonferroni confidence, with the claim's estimator, resamples and seed.
It throws unless the result reproduces the claim's recorded test for that finalist, and returns null for a node the claim did not test.
A consumer that promotes the selected finalist cites this decision with the claim, rather than deciding again from the same cells at another confidence or seed.
A judge change is a changed `search-opened` header, which `SearchRecorder.open` refuses; it starts a derived search instead of mixing verdicts.

<a id="claim-forms"></a>

### The claim's forms

`objective.claimForm` in the header names the claim's settings. Every field is optional, and a header without it makes the claim described above.
`resolveSearchClaimForm` is the one reading of it, for the claim, the kernel and replay.

| Setting | Default | What it does |
| --- | --- | --- |
| `maxFinalists` | 3 | Finalists the claim may test. Each adds a row of test cells to the reserve. |
| `contrasts.pairwise` | off | Tests every pair of finalists against each other in both directions and records the better node, or neither. |
| `contrasts.topK` | none | Tests the per-unit mean of the best `topK` finalists against the root as one set, when at least 2 finalists go to test. |
| `onUnresolvable` | `estimate`; `refuse` when the header reserves sealed final evidence | What a contrast that cannot reach power 0.8 becomes. An estimate would spend reserved final units on a claim that decides nothing, so a search with `finalEvidence` refuses unless the header says `estimate`. |
| `outcome` | `score` | What is read from each test unit. |
| `judgeError` | no bound | The judge error a shipped claim tolerates. |
| `grading` | none | The grading method of every test unit, and the methods that decide. |

**One family.** The plan fixes, before any test cell runs, which contrasts decide, and records it as `deciding: { finalists, pairwise, set }`: the best `finalists` against the root, every pair of finalists, and the set.
`searchClaimFamily` counts the decisions the 0.05 is divided among: one per deciding finalist against the root, two per pair of finalists when the pairs decide, one for the set when it decides. An estimate takes no share.
Every test and contrast is made at `1 - 0.05 / family`, and the claim records `family`.
A contrast beyond finalist against root is reported under `contrasts`; only a finalist's test against the root can ship a claim.
Each kind of contrast has its own power check, with the selection variance of the differences it tests, recorded under `contrastPower`: in the claim's family when it decides, and in that family with it added when it is an estimate. `searchClaimPower` is the one power function the plan uses.
A continuous decision needs both the paired bootstrap and the Student-t interval to clear 0; the recorded interval is the Student-t one.

**Estimates.** A registered pairwise or set contrast needs 2 finalists, so when 2 or more candidates exist the claim tests at least 2.
With either setting the claim first takes the largest covered k at which every registered contrast decides and reaches its power in that family.
With `onUnresolvable: 'estimate'` and no such k, it takes the covered design with the most deciding registered pairwise and set contrasts, then the most deciding finalists against the root, best first, then the fewest finalists, such that every deciding contrast reaches its power in the family of the deciding contrasts. Every other contrast is an estimate: the paired effect and its Student-t interval at the family's confidence, which promotes nothing.
With nothing that decides, the claim tests the fewest finalists, reports every contrast as an estimate, and is `hold` with `form: 'estimate'`, keeping the root.
With `onUnresolvable: 'refuse'` and no such k, the claim closes `test-cannot-resolve`, names the contrast that falls short, and spends nothing on test cells.

**Outcomes.**
`{ kind: 'repeated', minReps }` reads each unit's mean over at least `minReps` scored runs. Runs average inside the unit and the paired test resamples whole units, so repeats never count as independent units. `runSearch` refuses to start when the allocation gives a test unit fewer runs. A decision needs every run of every deciding unit scored; an estimate reads what was scored.
`{ kind: 'cost-to-first-correct', correctAt, meter, capPerCell, minimumEffect }` reads what a node spent on a unit's runs, in repeat then task order, up to its first correct answer. A run past `capPerCell` is cut at the cap without an answer, and a unit with no correct run is censored at its runs times `capPerCell`, a horizon every node shares, or at infinity without a cap; censoring at what a node spent would favour the node that fails cheaply. Nodes are compared by which reached a correct answer more cheaply on each unit; `delta` is the net share of units and `minimumEffect` is the share the test must resolve. Finalists are ranked the same way on selection, so a node as accurate as the root but cheaper goes to test. The claim records how many units each node left censored. [Statistics decisions](design/statistics-decisions.md) records why this test.
`meter: 'usd'` needs a known dollar cost on every attempt; `meter: 'tokens'` reads input, cached and output tokens. A unit with an unscored run or an unknown cost is not read, and a claim needs every deciding unit.

**Judge error.** A scored cell may record how its judge graded planted items as a `judgePlants` record on its outcome ([plants](plants.md)): the plant set's digest, the manifest's seal, and each plant's expected and observed verdict. `SearchCell.judgePlants` holds it.
The claim reads each node's scored test cells with `judgeErrorFromRecords` and records, for the root and every finalist, the false-acceptance and false-rejection rates, the plant sets graded, and exact intervals. The rule is the one that admits an evaluator: each distinct plant is one unit however many cells graded it, a plant the judge erred on in any grading is an error, and an ungraded plant counts as an error in the upper bound.
Under `judgeError: { maxFalseAcceptanceRate, maxFalseRejectionRate, confidence }` (joint confidence 0.95 by default, at least one bound required) a claim ships only when the root's and the selected finalist's judges each pass every bounded rate, its upper bound at or under the limit, and graded the same plant sets. A node with no plants is unmeasured, which blocks the ship. The projector refuses a ship that breaks the bound, whoever wrote the claim.

**Grading methods.** `grading.byUnit` names how each test unit's answer is graded, for example `exact`, `numeric` or `model`. The claim then reports, per method, each finalist against the root on those units as an estimate.
With `grading.primary`, the claim decides, and sizes its power, on the units whose method is listed; every test unit still runs.

`compareOptimizationMethods` keeps its own held-out comparison for black-box methods such as GEPA, which return one winner and never see the test split.
A method's search ledger closes before the comparison starts, so the comparison cannot add claim cells to it.

## A search of searches: `metaSearch` and nested searches

`metaSearch(searches, { objective? })` (`@tangle-network/agent-eval/search`) treats each search as one node.
Its genome is the configuration its ledger records: expansion policy, allocator, budget, proposer and the proposer's model.
A policy parameter equal to the search's own seed reads `seed=<search>`, so one configuration run on different seeds is one genome.
Its score is `metaSearchScore(state)`: the claim's held-out lift per known dollar of the whole search.
The lift is `estimateNode` of the shipped node, or on `hold` of the first finalist the claim fixed before test, against the root on the test split.
A search that is open, has no claim, cannot resolve its test, held with no finalist tested, pairs fewer than 2 test units, or has a claim its ledger contradicts is unscored with that reason, never 0.
A search with an unknown-cost cell has only a floor, so its lift per dollar is a bound that enters no estimate.

Searches form a forest by derivation (`derivedFrom`) and containment (`containment`).
Configurations group searches of one genome within one objective.
A configuration's estimate is the mean over its scored searches with a percentile bootstrap interval, staged like `NodeEstimate.method` by the number of searches; one scored search carries its own paired interval over its test units.
Every configuration reports how many of its searches were scored.
The signal `metaSearch.bestPolicyConfiguration` names the configuration with the largest estimate within one objective, with its interval, method, n and coverage; it is a point ranking, not a test.
`agent-eval search show <ledger> [<ledger> ...] --meta [--objective <key>] [--json]` prints the lens as text, or as JSON with `--json`.

`runNestedSearch` runs an outer search whose cells are inner searches, on the same kernel.
An outer node is a configuration (`runtime-config`), an outer task is a problem, and each outer cell runs one inner search of its node's configuration on its task's problem.
The inner search records the outer cell attempt as its `containment`, and its id is a digest of that attempt, so a rerun resumes the inner ledger instead of starting again.
The outer cell scores the closed inner search, costs what the inner search spent, and binds the inner head hash.
By default it uses `metaSearchScore` and requires `META_SEARCH_SCORE_SOURCE` in the outer ledger. Without a known lift per dollar, the cell settles `errored` and cannot lead.
To compare subscription or free campaigns, pass the same `resourceBudget` to all inner configurations and declare `nestedSearchResourceJudge(resourceBudget)` as the outer judge. The inner runner receives the allowance before dispatch. The outer scorer checks all recorded cell attempts and operations, including retries and assessment, and compares verified held-out lift. An optional token ceiling requires complete reported token usage. An overrun or missing required usage leaves the cell unscored.
With a test split the outer search claims once, on held-out problems, whether a configuration beats the root configuration.
`scripts/search-meta-sim.ts` runs one over simulator configurations with no model spend.

## Ship a search

A hosted store (Intelligence, or the reference receiver in `examples/hosted-ingest-server/`) receives a search through the [hosted ingest wire](./hosted-ingest-spec.md).
The shipper reads the ledger file, uploads the blobs each entry names, and posts the entries from the store's head.
A restarted shipper, a lost response, or a store that lost data continues from the store's head; a store that holds a different chain for the same search stops it with `SearchShipConflictError`.

```ts
import { shipSearchLedger, startSearchShipper } from '@tangle-network/agent-eval/hosted'

const shipper = startSearchShipper({ tenant, ledger: { path: ledger.path, searchId }, runKind: 'optimization' })
// ...the search appends to its ledger; the shipper tails it...
const shipped = await shipper.stop() // { head, localLines, batches, blobs: { uploaded, missing, ... } }
```

`selfImprove({ hostedTenant, searchLedger })` does this for its own ledger.
`agent-eval search ship <ledger> --run-kind optimization|eval` finishes or resumes a ship from a terminal.

## Receipts and `require-complete`

`createSearchHistoryReceipt({ producerId, runId, ledger })` reads the ledger's bytes, replays them, and binds the byte digest, the audit digest, and a bounded summary.
A receipt is complete exactly when the ledger holds `search-closed`, which the completion invariant admits only when nothing is outstanding.

```ts
const comparison = await compareOptimizationMethods({
  // ...methods, partitions, dispatch, judges, runDir
  searchHistoryPolicy: 'require-complete',
  searchHistoryVerification: 'ledger',
  storage,
})
```

Under `require-complete`, a missing, malformed, producer-mismatched, or open search refuses the final comparison before its first test dispatch.
`searchHistoryVerification: 'ledger'` also resolves the receipt's URI through `storage.read`, checks the bytes' SHA-256 and length, and replays them.
`verifySearchHistoryReceipt` checks the envelope alone; `assertSearchHistoryMatchesState` checks it against a replayed state.

A receipt does not prove that the optimizer searched well, that a node is correct or safe, or that a winner generalizes.
Those claims need the sealed test split, the claim's power check, and held-out evaluation.

## Files

- `src/campaign/search-ledger-types.ts`: the event and audit types.
- `src/campaign/search-ledger.ts`: schemas, canonical ordering, the codec, and `FileSearchLedger`.
- `src/campaign/search-state.ts`: `SearchState`, the invariants and read model, and the id functions.
- `src/campaign/estimate-node.ts`: `estimateNode`, `estimateNodeFromCells`, `searchPosterior`, `searchReportedEstimates` and `searchNodeStages`.
- `src/statistics/partial-pooling.ts`: `partialPooling`, the pooling `searchPosterior` shrinks with.
- `src/campaign/noise-floor.ts`: `noiseFloor`, `measureNoiseFloor`, `noiseFloorDifference` and the `NoiseFloorRecord`.
- `src/campaign/presets/run-noise-floor.ts`: `runNoiseFloor`, the A/A search, and `noiseFloorOpening`.
- `src/search/lenses/reported-estimates.ts` and `screen-false-drop.ts`: the `reportedEstimates` and `screenFalseDrop` lenses.
- `src/campaign/search-summary.ts`: `renderSearchSummary` and `searchProposerView`.
- `src/search/lenses/edit-credit.ts`: `editCredit` and `editCreditText`.
- `src/campaign/search-ledger-recording.ts`: `SearchRecorder` and the surface helpers.
- `src/campaign/search-kernel.ts`: `runSearch`, the executor, proposer and codec ports, `searchPolicyView` and `searchDivergence`.
- `src/campaign/search-claim.ts`: `planSearchClaim`, `decideSearchClaim`, `verifySearchClaim`, `searchClaimDecision` and `searchClaimReserveUsd`.
- `src/search/lenses/landscape.ts`, `plateau.ts` and `skill-manifold.ts`: the geometry lenses, the plateau score and the unit extension.
- `src/campaign/search-policy.ts`: `SearchPolicy`, `incumbent`, `incumbentWithOperatorBandit`, `crowdedFrontierParent`, `aide` and `beam`.
- `src/campaign/allocation.ts`: `SearchAllocator`, `uniform`, `asha` and `SEARCH_RANDOM_PROMOTION_RULE`.
- `src/campaign/presets/run-optimization.ts`: `runOptimization` as a search on the kernel.
- `src/campaign/gepa-search-import.ts`: the GEPA population and evaluation importers.
- `src/campaign/search-history-receipt.ts`: receipts and admission.
- `src/search/lenses/meta-search.ts`: `metaSearch`, `metaSearchScore`, `searchPolicyGenome` and `renderMetaSearchText`.
- `src/search/nested-search.ts`: `runNestedSearch` and `nestedSearchId`.
- `src/campaign/search-design.ts`: `searchConfigCodec`, the JSON config codec, and `searchDesignCodec`, the design codec built on it.
- `src/campaign/search-kernel-opening.ts`: `openKernelSearch` and its preflight.
- `src/campaign/search-task-draw.ts` and `src/campaign/presets/run-design-search.ts`: the task draw and `runDesignSearch`.
- `src/ledger-core/`: hashing, locking, durable appends, chain verification, and the trusted-head pin.
