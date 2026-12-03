# Design search

`runDesignSearch` (`@tangle-network/agent-eval/campaign`) answers one question: which of the designs written for one agent system beats the design it runs today, by how much, and how far to trust the answer.
A design is a program another package runs (a single agent, a team, a staged system, any configuration); this package stores it, gives it a digest and measures it through the caller's executor.
It never reads what a design means.

The search runs on one ledger, which is its only checkpoint: calling again with the same options continues an interrupted search, and every verdict and reading below can be made again from the ledger and its blobs alone.
The kernel and its ledger are described in [search-ledger.md](search-ledger.md); this page covers the preset that runs them end to end.


Use `planDesignSearch(options)` to review the current plan without reserving
final evidence or dispatching a cell. It uses the same planning inputs and
refusal rules as `runDesignSearch`. The run checks availability again when it
opens. For a dataset partitioned by its owner, supply `tasks.pinnedUnits`
with the exact unit IDs for train, selection and test. A repeated, excluded
or unavailable unit refuses the draw. A resumed search checks the supplied
membership against the original ledger.

## The path

1. **A/A first (optional).** `runDesignNoiseFloor(searchOptions, { ledger })` runs the control against copies of itself on the search's lanes, executor and judge, on the train and selection units the search will draw.
   It reserves no sealed unit and runs no test unit.
   Its `record` is a `NoiseFloorRecord`: the per-unit variance of a difference between two runs of one design, and the smallest difference over the search's test units that is more than that noise (`noiseFloorDifference`).
2. **Open with a plan.** `runDesignSearch` draws the tasks, registers the control and every pool design before the first cell, and states its plan (`openSearchPlan`): cells per rung, dollars, days, the chance the best design survives the screen, and the effect the claim can resolve.
   Given `noiseFloor`, the plan sizes the claim with the A/A's paired variance and flags `under-noise-floor` when the claim's minimum effect is under the floor.
   The plan is stored in the header; a plan a setting refuses throws before the ledger is written or a sealed unit reserved.
3. **Screen.** `asha` ranks designs on the selection split and measures further the ones that rank.
   Its `randomPromotion` share measures a random sample of the designs it dropped one rung further, so how often the screen drops a design it should have kept can be read afterwards.
4. **Claim.** The sealed test split runs once, on the control and the best finalists by screen rank, and the search closes with the claim in the form the header registers (`objective.claimForm`): each finalist against the control, optional pairwise and top-k contrasts, an estimate when a contrast cannot reach power, the outcome read per unit, and the judge's error measured on planted items graded beside the real answers.
5. **Report.** The result carries the plan against the realized ledger, each design's estimate partially pooled toward its peers beside its raw mean, the screen's false-drop rate, and, with run records, each design's organization: its score as assigned and as formed and its formation rate.

Call chain: `runDesignSearch` → `openKernelSearch` (preflight, then `SearchRecorder.open` → `openSearchPlan`) → `runSearch` (intake through `searchPoolProposer`, `asha`, `decideSearchClaim`) → `SearchRecorder.close` (`searchPlanReport`) → `reportedEstimates`, `screenFalseDrop`, `organizationLens`.
`runDesignNoiseFloor` → `kernelSearchOpening` → `noiseFloorOpening` → `SearchRecorder.open` → `runNoiseFloor` → `noiseFloor`.

```ts
import { openSearchLedger, runDesignNoiseFloor, runDesignSearch } from '@tangle-network/agent-eval/campaign'

const options = {
  ledger: openSearchLedger({ path, searchId }),
  subject: 'agent/organization',
  control,                     // SearchDesign: { spec, label, factors? }
  pool,                        // designs written before the search
  tasks: { dataset, tasks, units: { train: 0, selection: 12, test: 24 } },
  seed,
  objective: { metric, direction: 'maximize', judge, claim, claimForm },
  finalEvidence,               // the operator's shared sealed-unit record
  identity, lanes, run, adopt,
  budget: { maxUsd: 250 },
  allocation: { randomPromotion: 0.25 },
  organization: { invariants: (design) => declared(design), record: runRecord },
}
const { record } = await runDesignNoiseFloor(options, { ledger: openSearchLedger({ path: aaPath, searchId: `${searchId}-a-a` }) })
const result = await runDesignSearch({ ...options, noiseFloor: record })
```

`tests/campaign/design-search-end-to-end.integration.test.ts` runs this path on three designs with known true effects, kills the search in its own process mid-run, restarts it, and reads every result again from the ledger.

## Settings and defaults

Every limit is unset or off unless the table says otherwise; `budget.maxUsd` is required because it protects money.

| Setting | Default | What it does |
| --- | --- | --- |
| `budget.maxUsd` | required | Dollar cap of the whole search, claim included. |
| `budget.reservedClaimUsd` | control and `claimForm.maxFinalists` finalists on every test task at the dearest lane's cell price | Held under the cap for the claim's cells. |
| `budget.maxNodes` | the control and the pool; unset with a follow-on `proposer` | The search closes `max-nodes` once the pool is measured. |
| `budget.maxCells`, `deadline`, `maxConcurrency` | unset | Further limits; the lanes' capacities bound concurrency. |
| `allocation` | `asha()` with `trainUnits` 0 without a follow-on proposer | The screen's rungs, `eta` and repeats. |
| `allocation.randomPromotion` | 0 (off) | Share of each rung's finishers outside the top measured one rung further; recorded in the allocator's name. |
| `objective.claimForm.maxFinalists` | 3 | Finalists the claim may test; the plan and the claim reserve size at it. |
| `objective.claimForm.contrasts` | none | Pairwise and top-k contrasts beyond each finalist against the control; the plan flags them `contrasts-unplanned`. |
| `objective.claimForm.onUnresolvable` | `refuse` when `finalEvidence` is given, else `estimate` | What a contrast that cannot reach power becomes. |
| `objective.claimForm.judgeError` | no bound | Largest false-acceptance and false-rejection rates of the judge on planted items; a claim ships only when the control's and the winner's judges pass. |
| `objective.claimForm.outcome`, `grading` | `score`; every unit decides | How a unit is read, and by which grading method. |
| `plan` | on, filled from the search | `Partial<SearchPlanRequest>` replaces what the preset fills in; `false` opens without a plan. |
| `plan.settings.refuseUnresolvable` | false | Refuse a plan whose claim cannot resolve its minimum effect, or whose minimum effect is under the noise floor. |
| `noiseFloor` | none | A `NoiseFloorRecord` the plan sizes the claim with. |
| `organization` | not read | Invariants per design and the run record per cell; the result's `organization` is null without it. |
| `organization.formationConfidence` | 0.95 (`DEFAULT_FORMATION_CONFIDENCE`) | Level of each formation-rate interval. |
| `proposer`, `maxExpansions` | none; unset | A follow-on proposer that derives designs once the pool is screened. |
| `maxAttempts` | 3 | Attempts per cell for retryable environment errors. |
| `runDesignNoiseFloor`: `replicates` | 2 | Copies of the control beside it. |
| `runDesignNoiseFloor`: `keepTrain` | false | Run the train split in the A/A too. |

The plan's own settings (`SEARCH_PLAN_DEFAULTS`) and flags are listed under [Plan before spend](search-ledger.md#plan-before-spend); the claim's forms under [The claim's forms](search-ledger.md#the-claims-forms).

## What it does not claim

- **Only the finalists are compared on sealed units.** A design the screen dropped is never claimed better or worse than the control; its reported estimate is its selection mean pooled toward its peers, which corrects the best-of-N overstatement and is still not a test.
- **The screen is no evidence.** `asha` decides who gets more measurement. The false-drop rate is read only from the designs the random share drew; with a share of 0 it is null, not 0.
- **As assigned decides.** Every comparison rests on every assigned cell, whatever organization formed in it. The as-formed reading describes the cells that formed and never compares arms; a formation rate is an outcome of the design beside its score.
- **The noise floor is one path.** It holds for the control on these lanes, this executor and this judge, at the time it ran. A changed lane, judge or model needs a new A/A. A record whose copies scored exactly alike measured no noise and the plan falls back to what it assumes.
- **The judge bound covers planted items.** Plants measure the judge on items whose verdict is known; they bound its error on items like them, not on every answer.
- **A plan is arithmetic over stated inputs.** Rates the lanes have not measured are unknown, never zero; the report states every place the run departed from the plan.
- **The population is the dataset edition.** The claim generalizes to new units of the pinned edition under its sampling frame, not to other datasets or task mixes.
