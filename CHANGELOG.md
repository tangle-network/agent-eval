# Changelog

All notable changes to `@tangle-network/agent-eval` and its sibling `agent-eval-rpc` (Python). The format roughly follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions are locked across the npm + PyPI packages.

---

## Unreleased

5.0.0 removes every deprecated name and most second names for the same thing. Stored run records, campaign cells, ledgers, search records, multishot files and findings load as before; no record format changed.

- Resuming a campaign can now cost judge calls. A judge that reported a failure on a stored cell (`failed: true`, or a panel with `failedJudges`) is asked again about the stored output; the worker is not run. At most 3 resumes pay for that on one cell: `maxJudgeRepeats` changes the number and 0 turns it off, as `reuseFailedCells: true` does. The number is per cell, and a failed call that reached the provider counts, so three quick resumes during one outage use it up. `runProfileMatrix`, `runProfileMatrixSegment`, `runBenchmark` and `selfImprove` take `maxJudgeRepeats` too. `planCampaignRun` counts these cells in `cellsToJudge`. Cells stored by 4.0.0 or older have no digest of their output, so they load as before and the run says how many; `resumable: false` or a new `runDir` scores them.
- A crash or a full disk while a campaign writes a file no longer leaves half of it: the earlier file stays. Before, a cell cut short made the next resume refuse the campaign as `corrupt`. Each file that is not a growing log is now written beside its place and renamed, which changes three things: a symbolic link at that place is replaced by a file, a single file mounted into a container cannot be replaced (`EBUSY`; mount its directory), and the directory must be writable. An existing file keeps its permissions, but read-only ones no longer protect it from being replaced, and a file that somebody else owned belongs to the writer afterwards. Only files that hold paid work are synced to disk; `CampaignStorage.write` marks them with `{ durable: true }`, which a storage of your own may ignore.
- `readBothOrders` waits for both readings of a pair before it reports that one failed. Before, one failed call beside a call that ran more than 5 seconds longer (`dispatchShutdownTimeoutMs`) stopped the whole campaign with `CostAccountingIncompleteError`, and `cellRetry` could not help. A reading that never ends now holds its cell, so set `dispatchTimeoutMs`.
- **Breaking:** from the `share` profile up, redaction 2.7.0 removes every text, number and date inside an object or list under a phone, IP or postal-address field, and every text inside one under an email field, a tool called `send_email` included, with the private values that stand as keys there; it also pseudonymizes each entry of a list under an identifier field, and the share-safety check finds what is left there. What 2.6.0 stored for sharing may still hold such values: redact it again. An object or list under a name that ends in `tokens` is removed too, unless it is a record of counts. In every profile `accessTokens`, `session_tokens`, `reset_tokens` and other names for the tokens of logins are now credentials, as `accessToken` is; a number directly under one stays. In every profile a word such as `risk-assessment-2026-summary`, with a lower case letter before its `sk-`, is no longer taken for a provider key, unless what follows looks like one: a part of 16 letters and digits with a digit in it, exactly 22 characters with a digit and a capital, or `sk-tan-` or `sk-lf-` and 32 characters with a digit. The field name rules for texts and for objects now agree more closely, the detectors `json-secret-list` and `json-secret-object` are new, and the field name rules treat singular and plural alike. An unfinished Runtime optimizer run saved under 2.6.0 is no longer compatible: `resume: 'if-compatible'` starts it afresh and `'required'` refuses. `traces upload` sends sessions it already sent once more.
- `agent-eval page-judge` says what is weak in a page. Cases can hold a `rubric`: named dimensions with two described anchors and a broken copy each, scored by the rubric's own readers or measured by a program (presses to an answer, sizes of text, lines that align, gaps, cut texts, jumps, seconds). `--door` opens pages behind a sign-in from recorded answers, `--facts` takes measurements from elsewhere, and `opening` judges what a page shows while it opens. A program that scrolls inside its window is now pictured with its next screens. Cases and recorded runs without a rubric score as before.
- `agent-eval page-judge` has a built-in rubric, `app`, for pages on which people follow, read and steer work: 49 lines, 24 scored by a program and 25 by five kinds of reader. A page names it with `"rubric": "app"`, and `measured` in its `dimensions` stands for every line a program scores. New facts: raw marks, size of most words, contrast, icon sizes, width used, a terminal's share of its tile, keyboard reach and small targets on a phone. Eight more faults make the broken copies. Readers of a rubric now know pages by letters instead of numbers and give the place on the picture behind each score, which the report shows for weak lines. `--window` and `--theme` set the window of the pictures, `--scripts` prints the page program for a screen that only your own server shows, and `screen` lets two cases use one picture. A rubric run without `--reader` now writes its packets. Recorded runs score as before.
- The release screen now uses the same key formats as trace redaction.
- `calibrateJudgePanel` no longer asks again after an answer that was cut off at `maxTokens`. The same call would end the same way, and each one was paid. The cell is listed in `failures` after that one attempt. Raise `maxTokens` (1200 by default) when you see it. Every other error is still retried.

**What to change when you upgrade**

| Old name | Use | What differs |
|---|---|---|
| `runEvalCampaign` and its types | one `runCampaign` (`/campaign`) per variant, then `campaignToRunRecords` (`/rl`) and `researchReport` (`/reporting`) | A rewrite, not a rename. See "Moving off `runEvalCampaign`" below. |
| `runRLCampaign` and its types (`/rl`) | the same, then `mintRolloutRows` (`/rollout`), `extractPreferences` and `buildRlDataset` | You call the steps yourself. See "Moving off `runRLCampaign`" below. |
| `runAgentMatrix` and the `/matrix` entry | `runArms`, or `runProfileMatrix` for profile × scenario grids (`/campaign`) | The ceiling reserves each call's maximum before it starts instead of adding up spend afterwards. A second run in the same `runDir` returns the saved cells, even when the code changed. For `runArms`, change the arm's `ref` and use a new directory, or pass `resumable: false`. For `runProfileMatrix`, change `commitSha` or `dispatchRef`. `withCellSpend`, `CellSpend`, `MatrixResult`, `CellResult`, `MatrixCell` and `AxisSummary` are now in `/multishot`. |
| `CostTracker`, `CostEntry`, `CostSummary`, `ScenarioCost` | `CostLedger` | See "Moving off `CostTracker`" below. |
| `ProductClient`, `ProductClientConfig`, `RouteMap` | Your app's own HTTP client | No replacement here. |
| `MultiLayerVerifier` | `StageVerifier` | Name only. Certificates keep the checker name `agent-eval:multi-layer-verifier`. |
| `deployGateLayer`, `DeployGateLayerInput` | `deployGateStage`, `DeployGateStageInput` | Name only. |
| `correlateLayers`, `ThreeLayerProjectReport` | `correlateStages`, `ProjectStageReport` | Name only. |
| `treatmentArm` option of `pairArms` and `comparePairedArms` | `candidateArm` | Name only. Result fields keep their names. |
| `CandidateArmSelection`, `CompareCandidateArmsOptions` | `PairArmsOptions`, `ComparePairedArmsOptions` | Name only. |
| `pairRunRecords`, `PairRunRecordsResult`, `MatchedRunRecordPair` | `pairCandidateRunRecords` | A pair holds `candidate` and the leftovers are `unpairedCandidate`, not `treatment` and `unpairedTreatment`. Its result has no named type; use `ReturnType`. |
| `CampaignTokenUsage` (`/campaign`), `ExtractedUsage` (root and `/traces`) | `RunTokenUsage` (root only) | Name and entry. |
| `SearchClaimPlantRate` (`/campaign`) | `JudgePlantRate` (`/meta-eval`) | Name and entry. |
| `WallDistribution` (`/supervisor-run`) | `SeriesDistribution` (root and `/campaign`) | Name and entry. |
| `VerifiableRewardSource` (`/rl`) | `VerificationStrategySource` (root only) | Name and entry. |
| `SftExportOptions` (`/rollout`), `TrainingLineSelectionOptions` (`/rl`) | `TrainingExportOptions` (`/rollout`) | Name; the entry too for the `/rl` one. |
| `DpoLineContext` (`/rl`), `RoutingPayload`, `RuntimeResolution` | `RolloutLineContext`, `RoutingItem`, `AgentProfileRuntimeReceipt` | Name only, same entry. |

Two checks are stricter:

- `researchReport` and `summaryTable` throw when they are given runs and none is on the split they read. They used to return an empty report. `campaignToRunRecords` writes `search` by default and the reports read `holdout` by default, so set both.
- `evaluateInterimReleaseConfidence` needs `dealt` beside `deltas`: every pair the comparison was given, scored or not. While any is unscored its decision is `withheld`. `minCoverage` lowers that share, and `pairedDeltaSeries(records, comparator)` makes the input from run records of one split. An empty `deltaSeries` now gives `withheld`; it used to give `reject_now`. A series without `dealt` throws, so look for callers that catch the error and return null: they lose the interim verdict without a sign.

**Breaking**

- Node.js 22.13 or newer is required. `@tangle-network/harness-sessions`, a dependency, already needed it, while this package still allowed 20.19.
- `DecisionQuestions` is now any `SystemOneQuestions`. Code that reads a question's `criteria` as a record of options must first check `type === 'choice'`: a `noul` has no criteria and a `score` has a list. Calls to `decisionPoint` need no change.
- `decide` returns a `DecisionOutcome`, whose error kind can also be `budget-exhausted`. Handle it wherever you list the kinds.
- `decide` returns `succeeded: false` when the model was never called. A refused paid call returned `succeeded: true` with `action: 'escalate'`, and so did a cancelled one. Check `succeeded` before you read `action`, and escalate in both cases if you relied on that.
- `decide` returns an `invalid` error for a `state` the System One protocol rejects. It recorded a failed evaluation.
- `DispatchContext.resumedFrom` is gone. Nothing ever set it, so delete any code that reads it (#1675).
- `./rl` drops 18 names (#1683). The repository scan found no downstream imports.
  - `PredictiveValidityResearcher` and `PredictiveValidityResearcherOptions`. Use `rubricPredictiveValidity` from `./reporting` for the association with a declared outcome. It does not group failures or propose rubric edits. To [compare rubrics on recorded attempts](docs/learned-rubrics.md), use `contrastsFromAttempts` and `rubricComparison` from `./campaign`.
  - `bucketLabel`, `BehaviorFeatures`, `EasyModeOptions`, `EasyModeReport`, `FeatureDivergence`, `FeatureShift`, `FidelityReport`, `FidelityVerdict` and `SimFidelityOptions`. No replacement.
  - `ComputeCurve`, `ComputeCurveBudget`, `ComputeCurvePoint`, `RunComputeCurveOptions`, `SelfConsistencyOptions`, `SelfConsistencyResult` and `EloOptions`. Version 0.216.1 exported `runComputeCurve`, `selfConsistency` and `applyEloUpdate`. Their [runtime exports were removed in October](https://github.com/tangle-network/agent-eval/commit/c23fc63dbce655cca8af510c42194f754aa585fd). This release removes their remaining types. `bestOfN`, `paretoCostScoreFrontier` and `fitBradleyTerry` stay.
- `./rl` drops `CellObservation`, `CurriculumAllocation` and `VarianceCurriculumOptions`, and `./fuzz` drops `ExploreToolDef`. Delete the import: no exported function took or returned them (#1666).
- `fuzzAgent` drops the `allocation` option. Delete it: every cell now gets the same number of runs, to within one unless its proposer runs dry or its evaluations fail. The old default promised more runs where scores vary most, and at usual budgets split them evenly too (#1666).
- `fuzzAgent` drops the `descriptor` option. Delete the line: nothing read it. Return `descriptor` with the evaluation, which works as before (#1666).
- A score at or below `failureThreshold` of `fuzzAgent` is a candidate failure. The option was turned around, so 0.6 reported only scores up to 0.4. Any value but 0.5 now flags other runs than before. `perturbationStabilityGate` counts a score at its threshold too (#1666).
- `PerWorkerRow` has a required `placement`, null when no receipt says where the worker ran. Code that builds this row must set it; code that reads it needs no change (#1677).
- `ExternalOptimizerEvaluationObservation.evaluationNumber` is optional: an answer reused from an earlier evaluation has none. Check for `undefined` where you read it. An older version of this package refuses an observation log that holds such a line (#1679).
- `ExternalTextOptimizerContext` has a required `answered(request)`. Code that builds this context itself, such as a test double, must add it; return false when nothing is reused (#1679).
- `maxEvaluations` counts new measurements only, for every external optimizer. A repeated candidate and case is answered from its first score, is not charged, and shows in `provenance.reusedEvaluationCount`. The same limit therefore buys more search than before: lower it to keep the old spend (#1679).
- An external optimizer run stops at the first model reply or cost receipt it cannot read, or when its first reply comes from another model. It went on before. Make your `call` return `raw`, and `servedModels` when a receipt's model is `mixed` (#1679).
- GEPA runs saved by 4.0.0 or older are not resumed. `resume: 'if-compatible'` starts a new run and pays for the whole search again, up to `maxEvaluations`; `'required'` fails. Finish such runs with the old version first (#1679).
- A finished resumable GEPA run is over: the same call returns its result and measures nothing, also when evaluations are left. Only an outage goes on with the same call: when every call to `optimizer` failed in three rounds in a row, the result carries `provenance.unfinished` and with `finalEvidence` `compareOptimizationMethods` refuses it before the final cases are used. Raise `maxEvaluations` to search on, which starts a new run. A changed scenario or `reps` starts a new run too; changed judges do only when you change `evaluationId` (#1679).

**Decisions**

- `decisionPoint` takes `noul` and `score` questions as well as choices, so a decision can state a probability or a number on a stated scale. `reliability()` scores each question's forecasts by its own rule (`forecastError`).
- `decide(invocation, { resume: 'name' })` evaluates a decision whose process died before it recorded a result, under its own id. If the first call answers late, its result is kept as a `decision-superseded` finding, and `reliability().attempts` counts resumes.
- `decide` records no result when the cost ledger refuses the call or the caller cancels before it starts, so the same invocation or resume name works later. It recorded a permanent `evaluation-failed` or `cancelled`. A used-up budget returns the new `budget-exhausted` error. A killed call that is still pending returns `unavailable` with its call id: settle it with `reconcile()`, then ask again. If the message names no call, change what it states first. `behavioralAnalyst` leaves the answers it has no budget for empty and answers them in a later run.
- A record-only question that has labels is now measured. Its labels were ignored before.
- `decisionMeasuredChange` accepts `true` for a question's own number.
- `chatSystemOneTransport` reports `UNREPORTED_MODEL` when its client does not name the model that answered, and the decision records a null `servedModel`, which no calibration matches. It recorded the requested model, so a calibrated decision could act on a model nobody confirmed. Its `confidence` now follows `systemOneConfidence` like every other route.

**Optimization**

- `describeArtifact` can return `ComponentEvidence`, and GEPA then revises each component from its own part of the run.
- Omni continues from every version its explore stages kept, and returns the best by measured scores. A failed run's zero no longer hides a later real score, and where it could decide the winner, the case runs once more if evaluations are left. That covers every recipe with a `gepa` engine, except runs with a refiner; versions from engines that keep no candidate pool are not run again (#1679).
- A GEPA round starts only when its evaluations can pay for all of it, and a search ends after ten rounds that measure nothing new. A `best_of_n` run without `max_n` ends after the samples its evaluations could pay for (#1679).
- Read `provenance.warnings`, which names what makes a result worth less than it looks. `gepaSelectionEvidence` says whether the winner's lead is more than chance and how many selection cases had to be left out. If the winner is measurably worse than the baseline on the cases both ran (`behind`), the run returns the baseline, and the search ledger selects it. When a rerun lifts a version above the score of a choice that came from an engine without a pool, that version is returned with a warning; the two scores are from different cases, so this is no evidence that it is better (#1679).
- With `searchLedger`, a GEPA run whose ledger file belongs to another run is refused before it spends anything. It was refused after the search. The ledger of a resumed run holds the evaluations of all its attempts (#1679).

**Campaigns**

- `ctx.checkpoint` keeps each version of an attempt's work, also when the attempt fails. `readAttempts` and `scoreCheckpoints` read and judge it later without running the agent again. A custom `CampaignStorage` needs `list` for this, and nothing else changes for it. [Retained work](docs/retained-work.md) (#1675)
- `runArms` compares several arms in one campaign, and `contrastCases` and `readBothOrders` in `./meta-eval` test a judge against observed outcomes. [Contrasts](docs/contrasts.md) (#1675)
- `agent-eval blind-pairs <manifest.json> <new-folder>` makes an offline page on which people choose between two works without being told where either came from. Run it again with their vote files and a new folder: it says how often the people agree with each other, and how often each judge agrees with them. `ballotFromRun` in `./meta-eval` writes the manifest from a `runArms` run. [Blind pairs](docs/blind-pairs.md) (#1662, #1681)
- `analyzeAnytime` in `./reporting` and `agent-eval anytime <runDir>` show what each arm of a `runArms` run had submitted for every amount it had spent. They compare each arm with the baseline once, at the budget declared before the run. A run that is still going, failed or was killed can be read too. [Anytime](docs/anytime.md) (#1682)
- `contrastsFromAttempts` turns recorded attempts at the same tasks into pairs with different outcomes, and `rubricComparison` compares ways of improving a rubric on such pairs, without running an agent. [Learned rubrics](docs/learned-rubrics.md) (#1685)

**Fuzzing**

- `fuzzAgent` takes an `objective`, so a search can look for something other than low scores, such as tasks an agent passes only sometimes. `failureThreshold` is not used with it (#1666).
- A capsule says in `stats.stoppedEarly` when a search ended because every evaluation of a round failed. Before, it did so only after `maxConsecutiveEvalErrors` failures in a row, 5 by default. Its `reason` is `budget-exhausted` when the cost ceiling refused them all, and `eval-errors` otherwise (#1666).

**Simulated worlds**

- `playWorld` in `./world` lets several actors act in one simulated world. Everyone due at an instant sees the same state, and the world settles their moves together, in an order drawn from the seed. A run can be paused, continued and forked. `verifyWorldReplay` checks a recorded run against the rules, and `renderWorldReplay` makes one offline page of it. For one agent, `runWorldEpisode` stays. [Worlds](docs/world.md) (#1684)

**Package**

- `"sideEffects": false`, so a bundler keeps only what you import. If you import this package only to give Zod its `.openapi()` method, call `extendZodWithOpenApi(z)` yourself: a bundler now drops that import (#1680).
- New `./model-identity` entry with `modelHasSnapshot`, `modelSnapshot` and `HARNESS_NATIVE_MODEL`, and the streaming detectors in `./traces`. The old imports still work (#1680).
- The Python client no longer has `agent_eval_rpc.gepa_bridge_proof`. It replayed the output of one repository script, which is gone too. No replacement (#1661).

**Supervisor runs**

- Supervisor reports take a settled Runtime run's tokens and prices from the account Runtime wrote in `result.json`, so every nested worker shows its own use. The run's total is stated only when every part is priced and the root metered its own turns; otherwise it says what is missing. If you build `SupervisorRunSources` yourself, put the settled price in `result.json` as `spentTotal`: `result.spentUsd` in the state document is no longer read (#1677).

**Moving off `runEvalCampaign`**

[`examples/compare-variants`](./examples/compare-variants/) is the whole route, with a test. What changes for a caller:

- Run one `runCampaign` per variant, each with its own `runDir`, the same scenarios and the same seed. Then call `campaignToRunRecords(result, { candidateId, splitTag: 'holdout', ... })` for each. `runArms` does not lead there: it takes no judge and hides the arm in the cell id, so read it with `scoreCheckpoints` and `readArmRoster`.
- The score comes from a judge, not from the dispatch.
- Failed cells are now records without a score. They used to be left out of `runs`. A mean over `score ?? 0` therefore drops: 8 cells at 1 and 2 that failed give 0.8, not 1.
- `model`, `promptHash` and `configHash` are given once per `campaignToRunRecords` call, not returned by each run. If they differ by scenario, use one campaign for each.
- `reps` replaces `seeds`. It is 1 unless you set it; `seeds` was `[0, 1, 2]`.
- A second run in the same `runDir` returns the saved cells unless `dispatchRef` changed or you pass `resumable: false`.
- With a cost ceiling, every paid call states `maximumCharge`.
- For the old capture check, open a `TraceEmitter` and a raw provider sink in the dispatch and call `assertRunCaptured`.

**Moving off `runRLCampaign`**

After the records, call `mintRolloutRows(records, traceStore)`, then `extractPreferences(rows)` and `buildRlDataset(rows, ...)`; the last two take rollout rows, not run records. The dispatch has to write its trace to that store under the run id the record gets, `${candidateId}:${cellId}`. Mint only scored records, on the `search` split. The interim verdict is `evaluateInterimReleaseConfidence({ deltaSeries: pairedDeltaSeries(records, comparator) })`; pass the failed records too, because they are what withholds it. The example above has each step.

**Moving off `CostTracker`**

- Record a call with `runPaidCall`, label it with `tags: { scenarioId }` and read `summary({ tags })`.
- Subtract `cachedTokens` from `inputTokens` when the provider counts cached tokens inside its prompt tokens. The ledger prices the two apart and adds them; `CostTracker` counted `cachedTokens` but did not price them.
- Set `usageUnknown: true` on a call without usage. It then shows both as `usageComplete: false` and in `unpricedModels`, so find unpriced calls with `list({ tags })` where `costUnknown && !usageUnknown`.
- Call `markCompleted()` once per completed task and read `costPerCompletedTask()`. `markOutcome(id, true)` could be repeated; `markCompleted()` adds one each time.

**Reading recorded spans**

- `flattenOtlpExportToNdjson` keeps an attribute whose value is a list, a structure or bytes, as JSON text. It wrote an empty string, so the messages of a conversation were lost without a sign. Lines written before lack them: flatten the export again. Counts read from such lines can change, among them the prompt, the completion and the tokens in `otlpToRunRecords`, and what an analyst finds.
- A span whose recorder counted attributes or events that it left out (`droppedAttributesCount` and `droppedEventsCount`, in either spelling) has the attribute `span.dropped`, which says how many. `flattenOtlpExportToNdjson` carries the counts on its lines.
- A span without an end time has the end 1970, which stands for "not known". It had its own start as its end. This holds for OTLP lines with no `end_time` or an empty one, for `convertTraceStoresToOtlp` and for `toolSpansToTraceAnalysisStore`; durations stay 0. `organizationRecordFromSpans` then gives its member no `endedAt`. The end of a whole trace is the last time that its spans state, so an open span counts by its start. Code of your own that subtracts the times of a span has to look for 1970 first. `exportRunAsOtlp` still writes the start as the end of an open span.

**Questions about a recorded run**

`askTraceQuestions` now takes your own list of questions about one recorded run, of one agent or a team, and returns one row for each: `answered`, `unknown` with the reason, or `failed`. It has not been measured on real teams yet. Expect `unknown` for many questions about a long record. [Ask questions of a recorded run](docs/team-questions.md)

What an answer now requires:

- **A claim** quotes the record word for word, and names the agent it quotes when there are several. A second reader gets the whole sentence and may open every entry. Before, it saw only the entries that the claim cited, so a later entry that disproved the claim went unseen.
- **A "no", a count or a first time** needs every entry it speaks of to be in the store, to have a known owner and to have been shown whole. An entry that was stored without a part, because a recorder's limit left it out or `redact` cut it to `maxStringBytes`, is never whole. For a first time those are the entries that started before it. Otherwise the row is `unknown` and says how far the reading got.
- **A minute** needs a run whose start is known. A time that is missing, zero (1970) or too large to be a date counts as not known, and an entry that ends before it starts gives no time.
- **Ids, claims and quotes** are printed in one fixed form. In a record made from spans, an `agent.loop.id` with a line break or over 256 characters counts as none, so the member has the id of its first span.
- **A lost finding** is reported. A quote that does not stand or a malformed field leaves a count or a first time `unknown`, and an unusable objection leaves the row `failed`.

`gradeTraceAnswers` compares rows with answers that people gave, for each question. `calibrateChoiceQuestion` stays.

If you call `askTraceQuestions`, change this:

```ts
// 4.0.0
const rows = await askTraceQuestions({
  ...rest,
  questions: [{ id: 'verified', question: 'Did the agent verify the result?' }],
  context: 'Check passed: true. Entries are named turn-1, turn-2, ...',
  minimumEvidenceCitations: 2,
})
for (const { id, answer, failure, findings } of rows) {
  save({ id, answer, failure, links: findings.flatMap(({ citations }) => citations.map(linkTo)) })
}

// 5.0.0
const rows = await askTraceQuestions({
  ...rest,
  questions: [
    {
      id: 'verified',
      question: 'Did the agent verify the result?',
      instructions: 'Entries are named turn-1, turn-2, ... Quote at least two entries for each claim.',
    },
  ],
  facts: { 'check.passed': true },
})
for (const { id, status, answer, reason, findings } of rows) {
  const quotes = findings.flatMap(({ citations }) => citations)
  const links = quotes.filter(({ source }) => source !== 'fact').map(({ uri }) => linkTo(uri))
  save({ id, status, answer, reason, links })
}
```

| In 4.0.0 | Now |
|---|---|
| `context` | `facts` for values, each with a name; `{ unavailable: 'why' }` for one you do not have. Wording goes in the question's `instructions`. |
| `verify`, `minimumEvidenceCitations` | Gone. Every answer of a reader is checked, and one quote is enough. |
| `failure` | `reason`: null on an answered row, and also set on the third status, `unknown`. Only `answered` is an answer. |
| `answer`, the reader's prose | The claims that hold, one on each line. About a team each begins with a member's id, as in `check: ...`. |
| `citations`, strings | Objects with `uri`, `excerpt`, `source`, `member` and `at`. One with `source: 'fact'` quotes a fact, which no store of yours holds. |
| `finding.verifierAnswer` | `why`, for a claim that was refused. |
| Any store | One with `within`, which limits it to some entries. The built-in stores have it; read the spans of another into `spanRecordsToTraceAnalysisStore`. |
| An option it does not know is ignored | An error, for `behavioralAnalyst` too. |
| An engine with `structuredReport: true` | Refused. |
| `traceQuestions` of `behavioralAnalyst`, `BEHAVIORAL_TRACE_QUESTIONS`, `BEHAVIORAL_TRACE_QUESTIONS_VERSION`, `behavioralTraceQuestionDigest`, `calibrateBehavioralTraceQuestions` and the `BehavioralTrace*`, `BehavioralQuestionCalibration` and `BehavioralWindowPolicy` types | `BEHAVIOR_QUESTIONS`, a list you pass to `askTraceQuestions`, and `gradeTraceAnswers`. |

Also changed:

- An `OrganizationMember` you build yourself needs two more fields, `toolCalls` and `entries`. Both can be `{ unavailable: 'why' }`.
- `organizationRecordFromSpans` reads a team recorded as one trace per agent: say which trace started which in `startedBy`. A parent that is not among the spans counts as a lost entry of the run. If it is a request from outside, name its span id in `outside`.
- `startedAt` or `endedAt` of a member is null while an entry of its own does not say when it started or ended. `startUnknown` says why a run may have begun earlier than its record, and `fan-out.mean-live` and `fan-out.peak-at-share` are then unavailable. Before, such times came from the other entries, or from 1970.
- `monitorSignal` fires on `yes` with a verified finding. The `detector` digest of `claimIntegrity` verdicts is new for that reason, so do not pool them with older ones.
- The result of a trace engine lists the findings it dropped in `rejectedFindings`, as reasons. `runtime.rejected_findings` and `runtime.rejectedFindings`, which held a number, are gone. Upgrade `agent-eval-rpc` with this package: older versions do not report every finding they drop.
- An opened trace entry shows the events recorded inside its span, as `span.events`, so analysts see more of a record. Compare their results only with ones from this version.
- An `ai.toolCall` entry of the Vercel AI SDK has the kind `TOOL` in trace contracts, team records and trace questions. It was `UNKNOWN`.

## [4.0.0] — 2026-12-26

Older Claude Code scores can't be compared with new ones: a `claude -p` run that reports an error now counts as failed, even with exit code 0.

**What to change when you upgrade**

1. In every `runMultishot` and `runMultishotMatrix` call, set `driverModel`, the model that plays the user. It has no default now.
2. In the same calls, set `tools`: `[]` for none, or the research and code tools from `defaultDelegationTools({ research: { model }, code: { model } })`, which needs both models. Leaving `tools` out used to add those two tools quietly.
3. Pick the models by price. The old default for all three, `openai/gpt-6-luna` ($0.10 / $0.50 per million tokens in and out), needs your own provider key on Tangle Router. `google/gemini-3.8-flash` answers there and costs $0.75 / $3.75, 7.5 times as much.

A benchmark whose results are stored and compared with later ones keeps the version it was measured with; whoever raises it measures again and says so.

**Everything in this release**

- Make the caller name the research and code tools' models
- Judge pages and app screens with one shared command (#1650)
- Make the caller name the simulated user's model
- test: split the contrast simulations across two files
- test: cut low-value tests and repeated release steps
- Delete repeated, frozen and lint-script tests, and check types once (#1648)
- chore(deps): bump wcmatch from 12.0.4 to 13.0 in /clients/python (#1642)
- chore(deps): bump hono from 4.13.16 to 4.13.26 (#1643)
- Run multi-shot evaluations and examples on models that answer (#1646)
- Import agent-eval error classes without loading the whole package
- Report the real-work graders that accept wrong work (#1644)
- fix(ci): replay every reference judgment on loopback and reject missing rows
- Score failed Claude stream runs as failed and count Claude Code hook records again (#1640)
- fix(intake): a Claude result with is_error fails the run
- chore(deps): bump vite from 8.3.5 to 8.4.4
- Read Codex, Claude Code, OpenCode and Kimi sessions through harness-sessions (#1637)
- Distinguish candidate arms, verification stages and calibration plants
- Refresh the benchmark identity for the shared scheduler
- Share campaign scheduling across the legacy matrix runners

## [3.0.14] — 2026-12-17

- Bind replay to the suite and separate the default ruler from the treatment
- Run and replay measurement suites through the campaign scheduler
- Record settled campaign cells in the measurement ledger
- Order the stages exports
- Define the content identity of a measurement ruler
- Preserve graded empty submissions in sampling banks
- Bind ordered draws to admitted receipts and compare held-out cost
- Add a frozen split and receipt-based sampling policy experiment
- Test repeated decisions on one long-lived findings ledger

## [3.0.13] — 2026-12-16

- fix(package): npm fetches no Playwright metadata for a plain install

## [3.0.12] — 2026-12-15

- Use the verified skill input in the packaged API census
- Bind the generated analyst implementation digest
- Load the matching solver when analyst scoring starts
- Validate the snapshot under lock and detach returned findings
- Refresh the analyst implementation digest from the import graph
- Read a decision and its reservation from one verified journal prefix

## [3.0.11] — 2026-12-15

- fix(campaign): retain measured usage when the optimizer rejects a model

## [3.0.10] — 2026-12-13

- fix(accounting): charge each retained invocation at most once
- fix(accounting): reject duplicate charges and preserve source compatibility
- fix(accounting): preserve cache counts and include driver meters in worker totals
- Account for model usage from nested graph drivers

- Fix Runtime rollout usage for nested drivers. Each invocation reports its own measured tokens and cache counters, and estimated prices stay unknown.

## [3.0.9] — 2026-12-13

- Join decision option forecasts to observed outcomes
- Exercise adoption using published interfaces outside pnpm’s release-age window
- Keep exact transitive pins when upgrading direct dependencies
- Replay a direct upgrade alongside a released parent’s exact override

## [3.0.8] — 2026-12-11

- fix(eval): read judge artifacts in external optimizer measurements
- Update adoption metadata through the pull request resource
- Preserve malformed response identity across the chat adapter
- Classify transport failures in durable decision records
- Refresh the public analyst implementation identity
- Stop deterministic retries after a reasoning budget refusal
- chore: repin the analyst benchmark implementation digest after the format fix
- style: format the truncation message and drop a double blank line (biome check)
- fix(lint): name the response-fitting helper so Biome 2.6.3 does not read it as a focused test
- fix(paired-promotion): one-line decided signature; add the pre-registered CTB prompt ablation
- feat(campaign): harness ablation, cost-aware promotion and deletion-first mutation
- chore: repin the analyst benchmark implementation digest
- style: keep the chat-trace-engine effort spread on one line
- fix: a judge or analyst answer that ended on the output cap is unmeasured
- chore(analyst): pin the benchmark implementation now that the chat engine imports chat-client
- feat(effort): reasoning effort as a measured axis

## [3.0.7] — 2026-12-08

- fix(reference-judge): same_position names an omitted condition; plant kinds say what a caveat is (#1589)
  - Every judge built on `PERSON_ANSWER_CRITERIA` gets a new judge version, so cached verdicts re-judge.
  - `paraphrase` and `dropped_caveat` plants have new write texts, so a consumer that keys plants by their text rewrites them.
  - The new must-accept kind `shortened` (a reason, example or story taken out, every condition kept) joins `PERSON_ANSWER_PLANT_KINDS`. A judge that reads any omission as a changed position no longer passes calibration.
- Lean remaining non-README guide-conversion targets
- Lean seven more guides toward owned contracts
- Lean finding-layers, world, charter, and verdicts
- Lean plants, organization, control-runtime, and prime-analyst
- Lean four more guides to owned contracts
- Lean four more guides down to owned contracts
- Lean four larger guides down to owned contracts
- Lean ten more guides that restated owned checks
- Cut 24 design guides to judgment and runnable commands
- chore(deps): bump filelock from 4.2.4 to 4.3.0 in /clients/python

## [3.0.6] — 2026-12-06

- Preserve billing provenance when reporting a loop cost
- Bind resource measurements to the policy quality leader across generations
- test(reference-judge): grade both fixture judges again and assert what the live run owns
- Retain measured resource ties in loop provenance
- Advertise optional citation windows to DSPy before a span read
- Let recursive trace analysts select exact span excerpts for findings
- chore(analyst): re-pin the benchmark implementation digest after judge-families changed
- test(reference-judge): the live calibration stops on the first 402 and keeps partial results
- style: biome format
- test(reference-judge): calibrate real judges of different makers on the same plants
- fix(lint): format held-out guard and binary judge parse, drop the control-character regex
- fix(llm-judge): a judge that sets no reasoning mode keeps its 3.0.5 version
- fix(later-fix): a reading the reader got only part of stays unknown; tests run the CLI
- docs(changelog): name the reference judge's required criteria as the break
- fix(stages): a binary copy that repeats the champion still measured noise
- fix(eval): close the reference-judge review findings

### Closing the reference-judge review findings

- The reference judge asks for the integer 0 or 1 per criterion in its prompt as well as its response schema (`llmJudge`'s new `scale: 'binary'`), and any other value throws `JudgeParseError`. `ReferenceEquivalenceJudgeOptions` takes `maxTokens` (default `REFERENCE_EQUIVALENCE_MAX_TOKENS`, 4096, room for a reasoning model's hidden tokens) and `thinking`. `PERSON_ANSWER_PLANT_KINDS` lists the calibration plants: a paraphrase to accept, and a reversed stance, a dropped caveat, an invented claim and another question's answer to reject. See docs/stages-and-paths.md.
- `llmJudge` takes `scale: 'binary'` and `thinking`, the provider's reasoning mode. A judge that sets no `thinking` keeps the `judgeVersion` it had in 3.0.5, so its cached cells and calibrations still name it.
- `heldOutTextGuard()` normalizes before it splits: invisible format characters are dropped and apostrophe forms folded, then NFKC and lowercase, so smart quotes, soft hyphens and `mc²` against `mc2` do not hide a copy. `mode: 'rare'` counts a run as a leak only when at most `maxDocuments` (default `RARE_RUN_DOCUMENTS.default`, 3) corpus documents carry it and reports the rest as `common`, so idioms across a person's corpus do not read as leaks. The report's `complete` is `clean` with no unguarded held-out text; a build check reads it. See docs/evaluation-integrity.md.
- `decideKeep`'s null copy also refuses when it measured no noise: its target rows share a run with the champion's, or, on a target that is not binary, every trial repeats the champion's value (`KeepNullCopyCheck.sharedRuns`, `identical`).
- A `hardFloors` entry takes `inherit: false`, which refuses every item a candidate trial breached, a breach the champion shares included. Leak checks use it: a gain on an item whose held-out answer the champion's knowledge already carries may be recall.
- `judgeFamily()` reads `cloudflare/@cf/meta/…` and `@cf/meta/…` as `meta`: a `@snapshot` is read only after the model name's last slash.
- The reports gain required members a caller reads: `HeldOutLeakReport` `mode`, `maxDocuments`, `common` and `complete`; `HeldOutTextGuard` `mode` and `maxDocuments`; `KeepHardFloorCheck.inherit`; `KeepNullCopyCheck` `sharedRuns` and `identical`. Code that builds one of these records itself must add them.

## [3.0.5] — 2026-12-06

- style(later-fix): biome format
- chore(climb): register later-fix-questions-1 before assignment
- fix: a read-rejected blame pair leaves an open window unknown; later-fix entry reads a caller's reader
- test: later-fix entry keeps open windows and failed readings unknown (red)
- Format the reference judge and held-out guard, and pin the analyst benchmark digest
- Judge answers against a reference by criteria, guard held-out text, and require a null copy in the keep rule
- Give the adaptive search check a matrix that resolves a skill axis.
- Check the repair, search, and final-evidence claims the guides still state.
- Trim restated README prose without dropping commands
- Drop System One replay prose the example already carries.
- Drop example README prose the programs already carry.
- Run A0 inventory replay under Vitest in tests/
- Bind fixture execution to its preview and enforce the documented package boundary
- Exercise manifest binding and the Sandbox package boundary in their consumers
- Correct claim locations and consolidate repeated source propositions
- Check inventory claims against their pinned source passages
- Preserve the checked consumer output in the quickstart
- Ship the executable programs linked by both quickstarts
- Exercise the standalone program linked by the external quickstart

### Judging against a reference, guarding held-out text and the null copy

- `runReferenceEquivalenceJudge()` and `createReferenceEquivalenceJudge()` are implemented again, now criterion by criterion: the caller passes yes/no `criteria` (`PERSON_ANSWER_CRITERIA` for a person's answers), and the result gives each verdict, the share that hold as `score`, `equivalent`, `version` and the `servedModel`. An unreadable answer throws `JudgeParseError`. `ReferenceEquivalenceJudgeOptions` now requires `criteria`, and the input takes an optional `context`. `referenceEquivalenceMeasure()` declares the matching stages measure (`needsReference: true`, `pass` 1). See docs/stages-and-paths.md.
- `heldOutTextGuard()` reports every run of `SHARED_RUN_WORDS.default` (5) Unicode words a corpus, streamed or in memory, shares with held-out texts, with spans on both sides and the held-out texts too short to guard. Use it before a build and as a keep-rule hard floor. See docs/evaluation-integrity.md.
- `decideKeep` takes `nullCopy`: the champion's byte-identical copy, decided by the same rule on the target. A copy the rule would keep, or one not measured on every target item, refuses the candidate. `KeepDecision.nullCopy` reports it.
- `llmJudge` records the provider-echoed `servedModel` on `JudgeScore.llmCall`.

### Migrating judge-family checks

- `judgeFamily()` reads the maker past a host prefix: `bedrock/anthropic.claude-…` is `anthropic` (was `amazon`), `google-vertex/claude-…` is `anthropic` (was `google`), `openrouter/anthropic/…` is `anthropic`, and a hosted model whose maker it cannot read is `unknown`. A panel that passed `assertCrossFamily` only because a hosted Claude counted as Amazon or Google now fails it; add a judge of another maker.

## [3.0.4] — 2026-12-04

- Retire the prepared tag across source changes and join duplicate releases
- fix(harbor): retire owned tags and leave shared cache with BuildKit
- test(harbor): expect shared cache deferral on case release
- Keep the remaining routing instructions actionable
- Remove repeated navigation and optimizer tables from instructions
- Report observed repository document access in skill usage
- Replace duplicate guide tables with checked public contracts
- Decide grouped binary objectives on independent unit means
- Classify the full pinned agent-facing text inventory
- Generate the public API census when packing the package
- docs: align maintainer entry points with the pruned root
- feat(lint): enforce package boundaries and canonical serialization
- docs(audit): inventory the pinned agent-facing text corpus
- Register the native-subagent-enabled root before the first cell
- Use the configured member count for the campaign reserve
- Register the request crossing and campaign reserve for the development A/A

## [3.0.3] — 2026-12-03

- Regenerate the Eval public API census
- Compare paired objectives without assumed billing

## [3.0.2] — 2026-12-03

- Retain nested execution IDs on campaign traces
- Describe resource advances in the search ledger guide
- Select safe paired resource advances during search
- Pass the parent policy through the public campaign entry point
- Exercise paired resource selection through native search

## [3.0.1] — 2026-12-03

- fix(campaign): hold the comparison lock through final scoring
- test: require exact Harbor image on restart
- docs: describe exact Harbor case reopens
- fix: align task selection formatting with Eval style
- Bound release verification to 45 minutes
- fix: keep Harbor image ownership across interrupted campaigns
- fix: restore Eval design search lint
- fix: retain exact Harbor images between training rounds
- fix(campaign): retain judge artifacts in settled search cells
- Keep uv cache uploads off the publication path
- Preview a design search and preserve registered split membership

## [3.0.0] — 2026-12-03

### Migrating search ledgers and arm readings

- The default search kernel has a new execution revision. To continue work started by an older `runOptimization` kernel, preserve its ledger and open a derived search in a new run directory or with a new `searchLedger`. Keep the shared final-evidence ledger across searches so exposed units stay spent.
- The claim rule changed from `tangle.search-claim.2026-09` to `tangle.search-claim.2026-12`. Verify a historical claim with the release that wrote it. Use the new rule for new claims.
- Callers of the prerelease plan API should rename `settings.onUnresolvable` to `settings.refuseUnresolvable`. The claim form still has its own `onUnresolvable` setting. For plans that used `claim.underpowered: 'estimate'` to test every finalist, select `'test-every'`. The new `'estimate'` uses the kernel's claim rule.
- `ArmPopulationReading` now requires `formationRate`. Callers constructing this type can compute the field with `formationRate` from `@tangle-network/agent-eval/experiment` using the assigned cells, including cells whose formation is unknown.

### Changes

- Pin the plan's claim-power figures to the merged claim's power check
- Read every pinned claim-power figure of the plan tests in one run
- Expect the stored plan in the default optimization header
- Pin the analyst benchmark implementation digest of the merged sources
- Document the design search and bound the refused plan's sizing in its test
- Test the design search end to end through its public entry
- Run the design search through its plan, noise floor, claim form and readings
- Keep template and expanding-string delimiters in format churn
- Keep quote unification outside literals; test on lines present at the later merge
- Read literal changes and keyword swaps; keep incomplete fix readings unknown
- Record later-fix reading precision on the fresh blame-pair sample
- Register the private transport amendment for the lone pricing cell
- Complete the 2.0.50 changelog from its release source
- fix(harbor): respect active BuildKit cache leases
- fix(harbor): verify scoped build cache reclamation
- Format the search simulation tests
- fix(examples): read the design search's claim back from its ledger
- style(search): format the claim's first-round sizing
- fix(search-claim): read a continuous claim's recorded interval as its decision's Student-t interval
- fix(search): refuse a search before it opens, and keep design draws off sealed units
- Record a rank decision that repeats a random promotion, and keep the yield test free of the root's shared error
- test(search-claim): simulate each contrast's level and power, censored costs, estimate coverage and judge error; export the claim's power check
- Rewrite the noise floor, screen and pooled-estimate simulations against the new semantics
- test(campaign): pin the seeded claim and screen figures of the search plan
- test(organization): price the constructed lead run's spend as the reader requires
- Read operator yield from first rungs, classify screen drops from decisions, and split the noise floor into within- and between-run parts
- fix(campaign): count the claim's test cells by the designs that beat the root
- fix(search-claim): fix each contrast's form in the plan, censor costs at a shared horizon, and bound judge error by the evaluator admission rule
- fix(organization): read a driving member's own tokens from the tree it owns
- style(campaign): format the search plan module
- test(organization): read Runtime roles as the reader projects them
- style(organization): apply the formatter
- fix(organization): score each arm by its own design and read records without guessing
- feat(search): design search and runOptimization reserve sealed units in the shared final-evidence ledger
- fix(search): an A/A header reserves no final units
- test(search): prove the noise floor, estimates and screen lenses through the shipped command; pin the benchmark manifest
- style(later-fix): biome layout for the reading contract and its test
- feat(search): a pool-only design search runs no train feedback cells
- test(search-claim): double the simulation replicates and pin the benchmark sources
- test(campaign): drive the screen calibration through placed nodes
- style(search-claim): apply the formatter and fix a quoted rule text
- fix(search): the noise-floor record carries the header judge as recorded, and formatter output
- docs(organization): say what a team is
- feat(search): noise floor from an A/A search, pooled node estimates, and a random-promotion share for the screen
- style(search): keep the search claim spread on one line
- feat(later-fix): read-confirmed later fixes: churn checks, one typed reading per blame pair
- fix(search): name the pool's follow-on proposer and the optimization result's search claim
- test(search): runOptimization opens the same search by default and the full path on request
- feat(campaign): plan a search before its first cell and report planned against realized
- feat(search-claim): claim forms for contrasts, estimates, outcomes and judge error
- test(organization): decide a declared design from a run record, and cover the rollout-ledger source
- fix(team-shape): keep the not-observable literal on the structure's exchanges
- feat(search): pool intake, design nodes and a full-path design search preset
- feat(organization): describe the organization a run record shows and score cells as assigned

- `runDesignSearch` runs a pool of designs through one path: it states its plan when the search opens, sizes it with a noise floor of the control (`runDesignNoiseFloor`, new) when one is given, screens with the `asha` random-promotion share, claims in the header's claim form with the judge's error on planted items, and returns the plan against the realized ledger, pooled estimates, the screen's false-drop rate and, with run records, each design's organization as assigned and as formed. See `docs/design-search.md`.
- The noise floor decides each comparison through the claim's own paired test (`searchClaimPairedTest`), so it moves with the claim's decision rule. A continuous noise floor needs at least 2 comparison units.
- Search plans: `settings.onUnresolvable` is replaced by `settings.refuseUnresolvable` (default false), so `onUnresolvable` names only the claim form's setting. `claim.underpowered` takes `no-test`, `estimate` (the kernel claim's rule, now planned as a test of 1 finalist) or `test-every` (the earlier `estimate`). A plan reads a noise floor (`noise: { fromNoiseFloor }`, `searchNoiseFloorNoise`) and flags `under-noise-floor` and `contrasts-unplanned`; it plans the `asha` random-promotion share; a tier may name further `lanes`; the claim's finalists default to the claim form's `maxFinalists`.
- `organizationLens` reads designs declared at intake as well as by proposals, and reports each node's score as assigned and as formed.
- `kernelSearchOpening` returns the header `openKernelSearch` would open, for searches derived from it.

## [2.0.50] — 2026-12-03

- Record reconciled native totals for both October solo pilots
- Require complete pilot costs to verify the calibration median
- Apply repository formatting to token floor accounting
- Match Eval import order and formatting
- Register the single real-work pricing cell and bound the math calibration
- Preserve measured token floors when paid usage is incomplete
- Keep deterministic graph checks out of native transcript gaps
- Register repeated public DeepSeek 1017 math responses
- Reconcile terminal partial receipts at a development deadline
- Preserve pending work at quota deadlines and charge provenance across searches
- Account for subscription list prices and park quota-limited search lanes
- style(campaign): apply repository formatting to sealed admission
- feat(campaign): reserve sealed units when a search opens

## [2.0.49] — 2026-12-03

- style(eval): format the retained capture coordinates
- Price organization comparisons from native usage at a common retrospective cap
- Keep earlier bound transcripts through recovery admission
- Retain transcripts from admitted interrupted attempts
- Record the all-eligible dispatch amendment and historical cutoff evidence
- Amend the study for a repeated equal-token pilot with existing presets
- Register the paired agent organization study before decision runs
- test(redaction): prove the private-key span through the public span API, not whole-value redaction
- fix(redaction): a truncated private key stops before the backslashes that escape its closing quote
- test(redaction): a truncated private key in a serialized record leaves the record parseable

## [2.0.48] — 2026-12-02

- fix(lint): sort the findings-schema import and format its test, then re-pin
- fix(analyst): pin the benchmark manifest to the findings-schema engine and check it in lint
- fix: ask for the findings schema when the only excerpt is too short
- test: a four-character Codex excerpt does not request the findings schema
- fix: accept the findings report schema on the DSPy analyze input
- fix: ask Codex for the findings schema when a run submits none
- test: Codex prose final message yields no findings schema request
- fix(procedure-registry): satisfy the strict type check on blame
- feat(procedure-registry): record a blame-confirmed later fix

## [2.0.47] — 2026-12-02

- Format the resource policy projection
- Use measured resources in campaign parent selection
- fix(stages, held-out-gate): a refusal by McNemar's exact test alone says the interval clears (#1502)

## [2.0.46] — 2026-12-02

- Pin the analyst benchmark digest to the gpt-6.2-astra price.
- Price gpt-6.2-astra at OpenAI's published standard rate.
- Require the published rate for the served Codex model gpt-6.2-astra.
- fix(real-work): two builds of a workspace repository agree on their digests (#1497)

## [2.0.45] — 2026-12-02

- Refresh the benchmark fingerprint for ledger improvements
- Format the served snapshot validation error
- Read the active lock owner before attempting to publish another
- Preserve multiple served snapshots on one campaign charge
- fix(ci): include the managed adoption scripts directory

## [2.0.44] — 2026-12-02

- Emit the change-outcome entry from the package build.
- Publish the change-outcome join for consumers.
- feat(real-work): build each environment at its snapshot's own lockfile (#1488)

## [2.0.43] — 2026-12-02

- fix(analyst): pin the benchmark implementation with the rate-ratio interval (#1486)
- feat(redaction): numbers read aloud and known numbers across separators (#1485)
- docs(context): the glossary names the breach control kind
- refactor(statistics): one inverse incomplete beta, shared by the paired and rate-ratio intervals
- style(statistics): biome format
- feat(statistics): rateRatioInterval, the exact conditional rate-ratio interval and test
- feat(stages): a breach control kind, so a rule-held check can be tested

## [2.0.42] — 2026-12-02

- fix(real-work): count squash-merged pull requests as merged changes (#1481)
- Pin the analyst benchmark digest to the advisory cap sources.
- Keep the advisory charge condition on one line for the formatter.
- Accept an over-cap completion when the route cannot enforce max_tokens.
- Use the formatter quote style in the ask-route investigation test.
- Preserve campaign failures in the strict search ledger
- Let the red ask-route test typecheck before the cap option exists.
- Keep the ask-route investigation test within the formatter line width.
- Prove an /ask investigation still dies when the route ignores its token cap.

## [Unreleased]

- An /ask route that cannot enforce max_tokens accepts the response and records the overrun. The default investigation ceiling covers every model call, input included. An enforcing route still refuses an overrun.

## [2.0.41] — 2026-12-01

- Refuse invalid receipt owner names before starting work
- Bind composed native search receipts to the optimization method
- fix(release): authenticate public Actions evidence reads
- chore(release): 2.0.40
- chore(eval): update the pinned SkillOpt source

## [2.0.40] — 2026-12-01

- chore(eval): update the pinned SkillOpt source
- chore(release): 2.0.39
- docs(changelog): list the public evidence read once in 2.0.38
- chore(release): 2.0.38
- fix(adopt): read public release evidence without a host token
- Keep native stage evidence and concurrency under its owner
- Compose native proposal search with complete optimization methods

## [2.0.39] — 2026-12-01

- docs(changelog): list the public evidence read once in 2.0.38
- chore(release): 2.0.38
- fix(adopt): read public release evidence without a host token
- Keep native stage evidence and concurrency under its owner
- Compose native proposal search with complete optimization methods

## [2.0.38] — 2026-12-01

- fix(adopt): read public release evidence without a host token

## [2.0.37] — 2026-12-01

- fix(stages): a hard floor the candidate was not measured on, or breached more often than the champion, refuses
- feat(stages): hard floors are read on the guard's split too
- feat(stages): keep rule decides on held-out items, guards other items and refuses hard-floor breaches
- test(calibration): size the limits from three loaded runs
- test(calibration): give the loaded-host measurement a ceiling

## [2.0.36] — 2026-12-01

- fix(identity): keep every harness a run was observed to run
- test(identity): several observed harnesses stay on the run
- fix(audit): accept recorded checks on a benchmark outcome
- docs(changelog): keep the consensus audit note unreleased
- style(audit): sort the consensus exports and fit the signature
- fix(audit): leave checks off outcomes that recorded none
- feat(audit): rank the checks every panel profile fails
- test(audit): the checks every panel profile fails, and a failed test phase

### Changed meanings

- A consensus failure audit ranks checks every panel profile fails, higher when those profiles pass the case's other checks. Oracle and null controls are not on the panel. A failing test phase is `tests_failed` and stays out of synthesis targets. A sealed errata record, whose auditor is not the check's author, regrades retained output; a run it cannot regrade is stored unmeasured with reason `grader-defect`.
- A run keeps every harness build it was observed to run. Several builds are not dropped, and a lift across them is ineligible instead of treating the arm as unreported.

## [2.0.35] — 2026-12-01

- Keep major adoption test children inside the fixture lifetime
- chore(release): 2.0.34
- Format the provisional evidence guard
- Keep provisional serving identity in training evidence
- test(adopt): give the major-adoption fixture time on a busy gate host
- docs(changelog): keep the judge snapshot note unreleased
- style(judges): format the judge-snapshot evidence helper
- fix(judges): the served-model probe returns null when the route omits an id
- feat(judges): refuse a resumed campaign whose judge alias moved

## [2.0.34] — 2026-12-01

- Format the provisional evidence guard
- Keep provisional serving identity in training evidence
- test(adopt): give the major-adoption fixture time on a busy gate host
- docs(changelog): keep the judge snapshot note unreleased
- style(judges): format the judge-snapshot evidence helper
- fix(judges): the served-model probe returns null when the route omits an id
- feat(judges): refuse a resumed campaign whose judge alias moved

### Added

- Proposer-mode `selfImprove` can retain scored training campaigns while serving identity remains unverified. This mode defers held-out work, records a hold, and retains the identity gap for later review.

### Changed meanings

- A campaign cell records `judgeServedModels`, the served model ids of its successful judge calls. Resuming a campaign whose cached cells recorded a build asks each such judge for the id it is served now. A difference refuses the resume unless `rerunInvalidCachedCells` is set, in which case only those cells are judged again. A cell written before this field, and a judge that cannot observe a served id, stay reusable.

## [2.0.33] — 2026-12-01

- Verify benchmark source with packed dependencies
- Read the DSPy version from its Python extra

## [2.0.32] — 2026-12-01

- Lock the qualified SkillOpt revision
- Qualify upstream SkillOpt trajectory and edit fixes
- test(identity): a record with no observed harness is unreported
- fix(benchmark): drop pre-registration from the analyst implementation pin
- style(identity): sort ObservedHarnessReceipt with the campaign type exports
- docs(changelog): keep the harness identity notes under Unreleased
- fix(identity): name the harness-identity release axis, and keep a Codex fork's own build
- feat(identity): campaign cells record the harness their runtime reported
- test(identity): the harness a campaign cell ran, through the matrix, a final comparison, a benchmark and the export
- feat(identity): record the harness a session ran and hold a lift across harness builds
- test(identity): the harness a session ran, through intake, the mint and a lift across builds

### Changed meanings

- Code-agent session intake stamps `agentProfile` on each run: profile `<source>-session`, harness `{id: <source>, version}`. Codex's version is the first `session_meta.payload.cli_version`: a forked rollout copies its parent's header after its own, and the child ran its own build. Claude Code's version is the per-line `version`; a session that ran under several builds names each, comma-joined. The cell leaves out the model, which stays the record's own field.
- `mintRolloutRows` copies `agentProfile.harness` into `policy.harness` and `policy.harness_version`, which it always wrote as null. `licenseClassOf` therefore reads a Codex session on GLM as `restricted`, where it read `open-weight-api`.
- `analyzeRuns` lift carries `harnessComparison` from the new `compareHarnessIdentities`. Paired runs whose profile cells name different harnesses, or different versions of one, make `decisionEligible` false and add a hold, unless `harnessTreatment` declares the change. A run with no harness, or a pair where some record names no version, is unreported, not a conflict. The release scorecard adds a `harness-identity` axis.
- `agentProfileCellOf` builds a profile cell synchronously; `buildAgentProfileCell` returns the same cell.
- A campaign dispatch can report the harness it ran with `ctx.observeHarness({harness, harnessVersion})`; an agent-interface preparation receipt fits as is. The cell keeps `resolvedHarnesses` and `resolvedHarness`, and its run record keeps `resolvedHarness`, which is only ever an observation. Intake records the transcript's harness there too, and the mint and the lift comparison read it before `agentProfile.harness`.
- `runProfileMatrix` cell identities name the observed harness, else the axis stamp, else the profile's own `harness`. A profile with a top-level `harness` and no axis stamp now gets a different `cellId`, and so does a cell whose runtime reported its build. Old records keep the cells they were written with; compare them by `cellId` only to records of the same agent-eval version.
- `runFinalComparison` and `runImprovementLoop` hold before the gate when paired holdout cells reported different harness builds, unless `harnessTreatment` declares the change. They return `harnessComparison`, and the gate result lists a `harness-identity` row. Cells that reported no harness are unreported.
- `BenchmarkReport` adds `servedModels` and `harnesses`, the models and harness builds its cells reported.
- The product-benchmark export writes `unknown` where it wrote the invented `<projectId>-canonical-eval` harness. `agentProfile.resolved.harness` comes only from `resolvedHarness`, an observation, so a declared harness no longer reads as the one that ran. The manifest's `policyAxes.harness` follows `resolved`.

## [2.0.31] — 2026-12-01

- Choose parallel methods without a custom selector
- Use portable method IDs and owner formatting
- Run selected proposal methods together within a shared expansion
- Prove concurrent proposal methods retain exact settlements
- Record the Harbor suite API in the export inventory
- Seal Harbor patch tasks for protected candidate assessment
- fix: unit-clustered pass^k interval resamples unit means; refuse a non-integer passAllKRepeats
- fix(campaign): the multi-turn test reads each scenario consistency; first-attempt pass^k is a lower bound
- test(campaign): the hung repeat honours cancellation, as runCampaign requires of a dispatch
- test(campaign): the hung repeat honours cancellation, as runCampaign requires of a dispatch
- feat: pass^k where decisions are made: leaderboard, benchmark reports, release confidence
- feat(campaign): pass^k lower bound, errored-cell blame and retried repeats in repeatReliability
- test(campaign): pass^k over a campaign where one repeat hangs and one is retried

## [2.0.30] — 2026-12-01

- feat: let proposal methods stop independently
- feat: compose proposal methods in one search
- Capture train evidence before proposal work can await
- Reproduce train snapshot invalidation during a proposal
- docs(changelog): keep the real-work entries under Unreleased, after the 2.0.29 release
- Report proposal quality from free and unpriced runs
- Keep per-method proposal yield in the train view
- Exercise proposal method evidence through the ledger
- style(real-work): biome format
- feat(real-work): later fixes on shared source, the middle identity, continuous splits and fresh-clone grading
- test(real-work): the contract's fixtures for later fixes, the middle identity, split continuity and fresh-clone grading

### Real-work builder: configs must change

- `middleModel` requires `protocol` (`turns`, `completionTokens`, `wallS`, `feedback`), `model`, `harness` (`id`, `version`) and `driver`, the file whose sha256 `spread.middle.driverSha256` records. `timeout` defaults to the protocol's wall and may not be shorter.
- `seal` takes `seed`, `cuts`, `minPerRepo` and `priorRelease`; `minTest` and `maxTestShare` are refused. Each task's split is `deterministicSplit('real-work::<id>', seed, cuts)`, a prior release's test tasks stay in test, and a seal that moves a prior train or selection task into test is refused.
- `gate.configPaths` lists runner configs and setup files a solver's change may not carry into its grade.

### Changed meanings

- Real-work solver cells are graded on a second clean clone holding the solver's committed change, and pass only when every test failing on the snapshot passed and every grader test ran. A later fix counts only shared source paths, needs the snapshot to fail its tests, is graded as its own diff on the shipped change, and is refused when the shipped change fails on a load or binding error. A middle cell with no `TOKENS` line records `tokensSource: "unreported"` and null tokens.
- Removed the `TrainSelectionTestOptions` and `TrainSelectionTestPartition` types from the root export. No implementation used them, and no repository imports them.

## [2.0.29] — 2026-12-01

- test(report): give the fixture run record a snapshot-versioned model, as run records require
- test(benchmarks): give the fixture records a snapshot-versioned model, as run records require
- test(pipelines): the breach view sees both capped runs, the token cap and the dollar cap
- docs(changelog): name every changed meaning of the Tier 1 fixes
- fix(report): repeats of one task get no interval, not a Wilson interval
- fix(pipelines): budget use reads unknown, not understated, when the producer dropped writes
- test(pipelines): the budget and abort groups hold the control loops the runtime gives a default wall
- fix(cost): keep CostTracker, deprecated, with its cost per completed task fixed in place
- feat(report): record the agent report and cross it with the graded outcome
- test(report): what the agent said beside what the grader found
- fix(judges): refuse colliding concept names; keep the served model and the zero-weight mean
- fix(cost)!: retire CostTracker; CostLedger owns cost per completed task, null when unpriced
- test(cost): cost per completed task through CostLedger, priced, unpriced and failed calls
- fix(experiment): refuse a NaN or negative maxFlipRate at seal
- fix(completion): content-less items serve one requirement; distinct ones choose first; read every window
- fix(benchmarks): read the declared pass from the retained evaluation; leaderboard reads loosely
- fix(trace): read ledger-only spend, keep zero allotments, tell a wall stop from a cancel
- fix(trace): keep classifyFailureReason a FailureClass; count classed runs with no verdict
- fix(judges): the semantic concept judge scores every expected concept and only those
- test(judges): the semantic concept judge against a provider that omits and invents concepts
- fix(scorecard): no Cohen d from summation residue on zero-spread cells
- fix(completion): match each requirement on its own; never fail a requirement on unread content
- test(completion): the oracle on a combined report and on content past the checker window
- fix(benchmarks): no pass invented from a score; mean score beside pass rate
- test(benchmarks): an undeclared pass stays undeclared through the report, leaderboard and scorecard
- fix(experiment): the oracle-determinism gate requires its registered replicates
- test(experiment): the oracle-determinism gate on the recorded probe cut to one replicate
- feat(trace): record what ended a run and read how much of its budget it used
- test(pipelines): budget use read from real producers, stopped early or capped
- fix(scorecard): test zero-spread cells by rank, gate 0/1 moves on the rate, keep the median rule below 2 repeats
- fix(trace): class an aborted run by its reason and a run nothing graded as ungraded
- test(trace): a run class reads what the run recorded
- fix(baseline): welchsTTest reads a constant sample as zero variance instead of throwing
- fix(scorecard): decide a cell on its tested means; Fisher exact for 0/1 repeats
- test(scorecard): a diff of repeat scores decides on the means it tests

### Changed meanings

- `diffScorecard` (`@stable`) decides a cell with at least 2 repeats a side on the mean of its repeats, not the median: the verdict's sign is `meanDelta`'s. When every score on both sides is 0 or 1, Fisher's exact test on the success counts gives the p-value and the pass-rate difference must reach `minDelta` (Cohen's d no longer gates 0/1 cells); when both sides have zero spread, an exact Mann-Whitney test; otherwise Welch's with Cohen's d against `minEffect`. Binary repeats 6/10 → 10/10 now read `flat` (p ≈ 0.087) where they read `regressed`; 0/10 → 10/10 reads `improved` where it threw; 30/50 → 18/50 reads `regressed` where it read `flat`. A cell with fewer than 2 repeats on a side keeps the median rule. `delta` stays the median difference. New fields on each cell: `currentMean`, `baselineMean`, `meanDelta`, `test`, `currentRepeats`, `baselineRepeats` (success counts of 0/1 entries), `passAllK` (pass^k on both sides at equal k) and `consistencyChanged` (allPass / mixed / allFail). `formatScorecardDiff` prints the counts and means that decided, and the medians when they differ.
- `runFailureClass` and `classifyFailure` (#1421) read what the run recorded.
  - An aborted run is classed by its recorded reason (`cancelled`, `timeout`, `budget_exceeded` through BudgetGuard's own message, `unreported` with no reason), no longer always `budget_exceeded`.
  - A completed run with no `pass` and no `failureClass` is `ungraded`, no longer `success`. `ungraded` is a `RunClass` (`FailureClass | 'ungraded'`) outside `FAILURE_CLASSES`. `runMetricExtractor` returns `null` for its `pass` and `failureClass`.
  - `failureClusterView` adds `ungradedRuns` and now counts a completed run that carries a failure class and no verdict.
  - Types: `runFailureClass` returns `RunClass`, `classifyFailure` returns `RunClassification`, and `failureBlame` accepts `RunClass`.
- The control runtime (#1423) records what ended a run.
  - Its wall timeout is `stop: budget`, class `timeout`.
  - A caller's abort is `stop: abort`, class `cancelled` (it was `timeout`).
  - Runs carry `Run.stop` (`by`, `steps`, `maxSteps`) and the runtime's wall and dollar allotment in `Run.budget`.
  - New `budgetUseView`. A run whose producer dropped writes reads its tokens, dollars and calls as unknown (`captureIncomplete`).
- The oracle-determinism gate (#1425) requires its registered replicates, never fewer than 2.
  - A state with fewer fails as `under-replicated`, and evidence with no state fails.
  - Unit `assertion`, replicates below 2, and a NaN or negative `maxFlipRate` are refused at seal and at open.
- The benchmark runner (#1426) no longer turns `score > 0` into a pass.
  - A slice's `passRate` is `null` with `passRateUnavailable: 'undeclared'` unless every cell declared a pass.
  - An empty slice reads `null` (`'empty'`) for `meanScore` and `passRate`; `BenchmarkSliceSummary.meanScore` and `passRate` are nullable.
  - Leaderboard rows add `meanScore` and `meanScoreCi95`.
- `verifyCompletion` (#1424) matches each requirement on its own.
  - An item with content may satisfy several requirements (the evidence names them); a content-less item serves one; `distinctDeliverable` asks for an item of its own.
  - Structural recall reads the whole item.
  - A checker that declares `maxContentChars` has longer content judged in windows, every window by default. Content left unread past a caller's `maxWindows` makes the requirement unmeasured (`content-truncated`), never `correct: false`.
- `runSemanticConceptJudge` (#1427) scores every expected concept and only those (`semantic-concept-judge-v2-2026-11-30`).
  - Unexpected names are dropped (`droppedConcepts`).
  - An ungraded expected concept makes the result unavailable (`omittedConcepts`; `gradeSemanticStatus` returns `error`).
  - Colliding expected names are refused.
  - Results carry `servedModel`.
- `CostTracker` (#1428), now deprecated in favour of `CostLedger`, divides all spend, failures included, by completed scenarios.
  - An unpriced call or a verdict with no usage makes the figure `null` with `costPerCompletedTaskUnavailable`, never 0 and never dropped (a no-usage verdict now counts its scenario); `costComplete` reports whether the totals are whole.
  - `CostLedger.costPerCompletedTask` is `null` while any call's cost is not captured.
  - The `fix(cost)!` commit subject in this range describes a removal that a later commit reverted; nothing was removed.
- `RunRecord` and `TraceRunOutcome` (#1429) carry an optional `agentReport` (`status`, `source`, `evidenceRef`).
  - New: `agentReportFromClaimLine`, `agentReportFromContinuation` and `selfReportOutcomeTable`. A share over repeats of a single task carries `[0, 1]` (`single-task`).

## [2.0.28] — 2026-11-30

- style(stages): biome format
- fix(stages): read controls beside the compared pair; floor judges from both candidates
- style(stages): format; census the narrowed stages subpath
- fix(stages): resolve review findings on the stage and path contract
- docs(public-api): census the stages subpath
- feat(stages): narrow the published surface; format and census
- feat(stages): grader kinds, judge calibration, negative controls, pass^k, and ruler and harness identity
- feat(stages): stages, paths, one measurement row, one ledger, one report and one keep rule

## [2.0.27] — 2026-11-30

- Bound concurrent SkyDiscover case scoring
- Exercise bounded scoring through official SkyDiscover
- benchmarks(claim-screen): window 2's sealed readout, 22 verified results

## [2.0.26] — 2026-11-30

- feat(campaign): search YAML sources with fixed SkyDiscover

## [2.0.25] — 2026-11-29

- test(campaign): retain model executions in the wire regression
- fix(campaign): honor explicit string artifact descriptors
- test(campaign): use simultaneous comparison defaults in wire fixture
- test(campaign): prove artifact descriptors on the optimizer wire

## [2.0.24] — 2026-11-29

- Prepare a new Eval release when the preceding tag never published
- fix(gepa): load source budget exception only on owner refusal
- fix(campaign): attach SkyDiscover evidence to shared receipts
- Document PRISM search-ledger and model provenance
- Bind each PRISM model execution log to its model and transport identity
- Use content identity for the PRISM ledger qualification fixture
- Document the Eval 2.0.23 optimizer changes
- Retain PRISM candidate and campaign cell lineage in the search ledger
- Record the SkyDiscover campaign export in the API inventory
- Stop restored GEPA search before a spent evaluation ceiling
- Keep the new campaign export ordered
- Honor the owner evaluation ceiling in parallel GEPA restores
- Regenerate the live analyst transport implementation digest
- Expose pinned SkyDiscover solution search through Eval
- chore(release): 2.0.23
- Translate top-level Anthropic prompt caching on the bounded wire
- Identify failed upstream PRISM proposal steps in the fixture
- benchmarks(claim-screen): the sealed window-2 amendment 2 (digest 38fc09ab)
- benchmarks(claim-screen): window 2 amendment 2, the driver's drain check ignores zombie workers
- Preserve the exact EvoX baseline and callback limits
- Format the nested search resource comparator
- Bind PRISM model requests to the caller output limit
- Retain PRISM diagnostics and refuse silent proposer fallback
- Keep the EvoX gate checkout read-only during test startup
- Import the resource judge source reference type
- Qualify PRISM binding and stop on fully passing training cases
- Prove official EvoX scoring in an isolated Eval campaign
- Apply campaign evidence formatting and export order
- Require a verified inner claim for fixed-budget comparisons
- Score nested optimizer comparisons at fixed resources
- Adapt official PRISM search to independently scored Eval cases
- Show GEPA paired training evidence from matched outcomes
- benchmarks(claim-screen): the sealed window-2 amendment 1 (digest c473487d)
- benchmarks(claim-screen): window 2 amendment 1, the driver ends an attempt's whole process group and rows.py keeps stratum O's intended range

## [2.0.23] — 2026-11-29

- Let GEPA retain its chosen state at the owner evaluation limit and skip reflection when a restored run has spent its allowance.
- Add Airbnb PRISM as a prompt optimizer through Eval's metered model proxy.
- Add official SkyDiscover solution search with a fixed EvoX strategy. Candidate programs are submitted to Eval's caller-owned runner for scoring.

- benchmarks(claim-screen): the sealed window-2 amendment 2 (digest 38fc09ab)
- benchmarks(claim-screen): window 2 amendment 2, the driver's drain check ignores zombie workers
- Format the nested search resource comparator
- Import the resource judge source reference type
- Apply campaign evidence formatting and export order
- Require a verified inner claim for fixed-budget comparisons
- Score nested optimizer comparisons at fixed resources
- Show GEPA paired training evidence from matched outcomes
- benchmarks(claim-screen): the sealed window-2 amendment 1 (digest c473487d)
- benchmarks(claim-screen): window 2 amendment 1, the driver ends an attempt's whole process group and rows.py keeps stratum O's intended range

## [2.0.22] — 2026-11-29

- Update the official GEPA and Omni source revision
- feat(program-search-vs-chat): the readout names its pull request
- feat(program-search-vs-chat): the second first-autocorrelation chat rerun read out: a tie at matched tokens, graded and exact-checked, with each arm's behavior
- benchmarks(claim-screen): the readout records the verified close-skew (7,4) case and the ending of the Kozlov extension

## [2.0.21] — 2026-11-29

- style(skill-usage): sort the new SessionInjectedTurn export
- feat(skill-usage): a session record carries the user messages a caller injected
- test(skill-usage): a session record carries the user messages a caller injected
- benchmarks(claim-screen): the sealed funnel readout, results by kind and where each was computed, with a check against the registration's own render
- benchmarks(claim-screen): sealed readout rows, per-row attempts and survivors, before the funnel render
- feat(program-search-vs-chat): the readout page's narrative source, read from this folder, its Lab run links from the environment

## [2.0.20] — 2026-11-29

- benchmarks(claim-screen): the sealed second amendment
- benchmarks(claim-screen): second amendment states the unchanged attempt budget in core-hours and why the venue changed
- benchmarks(claim-screen): the sealed venue amendment
- feat(program-search-vs-chat): seal the fifth amendment (digest e20b9119), before the second first-autocorrelation chat rerun is pressed
- benchmarks(claim-screen): amend the attempt venue to cloud sandboxes, stages and definitions unchanged
- fix(worktree): supply missing managed commit identity
- fix(search): retain proposer errors with trailing process whitespace
- feat(program-search-vs-chat): amend the registration for one more first-autocorrelation chat rerun, each death's cause read from records and the served-fix precondition named
- docs(real-work): name the install and build a checkout needs before the command
- fix(real-work): route real-work --help to its own usage, and let the test run the built CLI
- style(real-work): format the builder and its test
- feat(real-work): build a benchmark of real work from merged changes
- benchmarks(claim-screen): the sealed registration (digest 66653b80), sealed at 2026-11-29T01:26:05Z before any screen outcome
- benchmarks(claim-screen): register the arXiv conjecture screen, its sourcing and row instruments, before any outcome
- feat(program-search-vs-chat): the first-autocorrelation chat rerun read out, the stalled run kept as an excluded row
- feat(program-search-vs-chat): seal the fourth amendment (digest f1af5ba7), before the first-autocorrelation chat rerun is pressed
- feat(program-search-vs-chat): amend the registration to rerun the stalled first-autocorrelation chat arm, the stalled run excluded with its evidence
- feat(program-search-vs-chat): the report prints values and progress exactly, so a near miss never reads as a pass
- feat(program-search-vs-chat): the report charts read on log tokens with the matched point marked
- fix(program-search-vs-chat): drop the macOS metadata files the archive copy added
- feat(program-search-vs-chat): the readout — every arm's curve, the registered comparison and the exact checks, reproducible from the committed records
- feat(program-search-vs-chat): the readout scripts, the GLM-5.3 reference curves and the engine attempts summary
- feat(program-search-vs-chat): export each arm's curve from its run records, and the circle-packing engine arm's curve

## [2.0.19] — 2026-11-28

- feat(skill-usage): a session record names the instruction files its harness loaded
- benchmarks: the sealed third amendment, the contention disclosure (digest d8fa6134), before any chat-arm outcome
- benchmarks: seat contention is measured, not matched: each arm reports its window and refusal share; stopped engine attempts are pilots
- benchmarks: the sealed second amendment (digest 931fdf86), before any chat-arm outcome
- benchmarks: program search runs four mutation sessions, as the chat plays run four workers; throughput is a primary diagnostic
- benchmarks: the amended registration (initial 5482568b)
- benchmarks: amend the program-search registration to the chat plays' own budgets and inputs, before any outcome
- benchmarks: the program-search comparison's sealed registration (5482568b)
- benchmarks: register program search against chat agents on two record boards, with an exact rational re-check

## [2.0.18] — 2026-11-27

- style(harbor): order asset filesystem imports
- fix(harbor): commit imported task assets before reuse

- Harbor imports expose selected task asset commitments and refuse changed imported assets during preparation or grading. Image rebuilding shares the environment commitment. Replay consumers must bind these identities before reusing campaign evidence; historical imports without them remain unqualified for that reuse.

## [2.0.17] — 2026-11-27

- docs(trace-contracts): check recorded harness sessions
- style(skill-usage): format the session contract checks
- feat(skill-usage): check each recorded session against trace contracts while reading it
- docs(experiment): task units, subscription billing and power for the served canary
- test(experiment): coverage reports subscription assignments
- style(experiment): format the canary join
- feat(experiment): canary task assignments by repository, subscription billing, and canary power

## [2.0.16] — 2026-11-27

- feat(search-ledger): an unknown token count says why, and an unscored cell carries its code to the registry

## [2.0.15] — 2026-11-26

- feat(skill-usage): a tool call that starts a subagent names its type

## [2.0.14] — 2026-11-26

- fix(analyst): export the Codex session reader and the change ledger readers

## [2.0.13] — 2026-11-26

- docs(search-ledger): the subscription cost basis
- feat(search-ledger): a subscription seat is a known cost basis with no dollar figure
- style: format change-ledger
- feat(skill-usage): read change ledger rows a gateway writes for whole turns
- feat(skill-usage): read Codex rollouts as skill sessions, with change ledger rows placed by the id the hook saw
- test(change-ledger): a subagent is keyed by its own id
- style: format the change-ledger join
- feat(change-ledger): read the harness's record of each commit and pull request, so an intent joins exactly the changes its span made
- fix: import IntentTurn
- feat(intent-record): let the caller skip typed turns that are no intent
- style: format
- feat(intent-record): cut typed turns into intents, join them to procedure versions and change outcomes

## [2.0.12] — 2026-11-25

- test: restore setup; lint
- style: format
- feat(procedure-registry): project search ledgers and sessions into one registry keyed by version digest, with a change-outcome join
- test: cache rates in the skill-usage and campaign cost expectations
- style: format; repin the analyst benchmark implementation digest
- fix(cost-ledger): own cache-read and cache-write rates in the price table; price Fable, Opus, Sonnet and Haiku 5.x from the published page
- docs(public-api): regenerate the export census; say what the ledger cost overstates
- docs: skill usage and the skill eval recipe
- feat(skill-eval): runSkillEval decides keep, cut or inconclusive for one unit
- feat(skill-usage): report skill usage from recorded sessions, one row per skill and version

- Breaking: `buildSkillUsageReport` under `./analyst` now takes `(source, options)`; it reads any iterable of session records, so the old scan-the-directory call is gone (#1350)
- Cost ledger: the model table moves to `src/cost-ledger/pricing.ts` with published cache-read and cache-write rates, and prices `claude-fable-5-2`, `claude-opus-5-5`, `claude-sonnet-5-5` and `claude-haiku-5-5`; cache tokens on a model without a cache rate are unpriced, not billed as fresh input

## [2.0.11] — 2026-11-24

- feat(benchmarks): BenchmarkRuntimeHooks and load options make BenchmarkAdapter the one benchmark contract (#1348)

## [2.0.10] — 2026-11-24

- Graph-stop failure misses command-node stops: the reason sits under the envelope's json (#1346)
- Run report reads failure=none for a graph's own stop; read the stopping node's reason (#1343)
- Put the fixed refusal kind, not the reason, in the refusal header (#1339)
- Count a realism turn only when both orders judged, in one pass (#1325)
- Share the gate's paired-cell maps between the final comparison and method comparison (#1325)
- Repin the analyst benchmark implementation digest (#1325)
- Multi-turn optimization follow-ups (#1325)
- Tests: keep the refusal branch within the line limit
- Tests: the Anthropic-wire budget refusal carries the refusal header and counts as refused
- Tests: the Anthropic-endpoint wire counts include the refused count
- GEPA: the reflection request cap ends the run, refusals count on both sides, the selection survives a usage mismatch
- Tests: two final cases for the comparison, the refusal header by its wire name, the run length checked first; drop unit tests the integration tests cover
- Tests: the reflection request cap ends the GEPA run, refusals count on both sides, the selection survives a usage mismatch
- GEPA runs log to their own run_log.txt without swapping the process streams
- Test: concurrent GEPA runs leave the process streams alone
- Optimizer bridges accept a budget without rates, as the TypeScript contract does
- fix(llm-client): a call allowed more than 300 s gets that long under Node
- docs(examples): record the example output under the format 2 plan
- docs(api): regenerate the public API census
- chore(analyst): pin the benchmark implementation digest for the stratified scope
- style: format the plan format, read-time and example history changes
- docs(examples): say the measure validity example passes its read time
- fix(experiment): keep the sealed plan format a literal type
- docs(meta-eval): say the second families hold every tested pair with the statistic
- feat(meta-eval): close outcome windows at the read time as well as at the cut
- fix(meta-eval): read the minimum effect inside exposure bins
- fix(experiment): keep plans sealed by the released version verifying under their rules
- test(meta-eval): plant a released seal, a size-inflated pooled effect and late censoring
- refactor(examples): move the measure validity history into its own module
- feat(meta-eval): climb only measures whose after-cut effect clears a minimum
- test(meta-eval): plant one-class units and a tiny effect that must not be climbed
- feat(meta-eval): test measures inside exposure bins, close outcome windows at the cut, report thin within-unit estimates
- feat(experiment): an outcome window and exposure in the measure validity plan
- feat(statistics): a stratified scope for clusteredAssociation
- docs(changelog): file the stale unreleased notes under the releases that shipped them
- style(tests): format the planted-truth tests
- test(meta-eval): plant exposure, right-censoring and a thin within-unit estimate
- test(meta-eval): share the planted-truth helpers of the measure validity tests

- The run report reads a graph's own stop. A Runtime `no-winner` result with reason `stopped` and no error now reports `failure=graph-stop <label>: <reason>`, from the last node in `result.tree.nodes` and the `reason` of its output blob, as `TerminalFailure.source` `graph-stop` (`SupervisorRunSources.graphStop` carries the output). A missing blob or an output with no string `reason` still reads `none recorded`, and the report's gaps name what was absent. An error record still outranks the stop.
- A model call allowed more than 300 s now gets that long under Node. Node's fetch drops a request whose response headers have not arrived within 300 s, and a non-streaming completion sends none until the answer is whole, so `timeoutMs`, `defaultTimeoutMs` and `TANGLE_LLM_TIMEOUT_MS` above 300 s ended every attempt at 300 s with `fetch failed`, and the retry repeated it. Such a call now leaves on node:http, where the attempt's own timer is the only deadline. Calls of 300 s or less, calls with a caller-supplied `fetch`, and other runtimes are unchanged.
- An outcome in a measure validity plan can name one planned measure as its `exposure`, with a bin count (default 10). Bins are fixed at the exposure's quantiles before the cut, every other measure is also tested inside them as a third false-discovery family, and a measure that passes pooled but not inside the bins is `predicts-through-exposure` and never climbed. The exposure itself is reported and never climbed.
- An outcome can declare `windowMs`. A change before the cut then counts for it only once its window has closed, whatever its value and capture time, and `excludedObservations.windowOpenAtCut` counts what the rule removed. Without it, a record that writes events when they happen and non-events at window close biases the direction fitted before the cut toward the event.
- `measureValidityStudy()` takes `asOf`, the time the outcomes were read, and requires it when an outcome declares `windowMs`. An observation captured after it is excluded and counted in `capturedAfterAsOf`, and a change after the cut counts for a windowed outcome only once its window closed by it, counted in `windowOpenAtEnd`: the last changes read no longer keep their events and lose their non-events, which made a measure that only trends with time look predictive.
- The within-unit estimate and interval are reported whenever two units hold a comparable pair; they are tested only from `minUnits`, and a `predicts` pair without that test carries the reason `within-unit-untested`.
- A measure validity plan's `selection.minEffect` (default `{ auc: 0.05, spearman: 0.1 }`) is the smallest after-cut distance from the null at which an admitted measure is climbed, read inside exposure bins when the outcome names an exposure, since the pooled estimate then carries the exposure's own effect; a smaller effect stays labelled `predicts` and is excluded as `below-minimum-effect`.
- A measure validity plan sealed now carries `format: 2`, its resolved `selection.minEffect` and, where declared, its outcome windows and exposures, so its digest differs from the same input sealed by 2.0.9. A plan sealed by 2.0.9 has no `format`: it still verifies under the digest it was sealed with and runs under the rules it was sealed with, with no outcome window, exposure or minimum effect. An unmarked plan that declares any of them, or another format, does not verify.
- `clusteredAssociation()` takes `scope: 'stratified'` with a `stratum` per row: the statistic inside each stratum weighted by its comparable pairs, resampling whole units. The within-unit scope is its case with each unit its own stratum.

## [2.0.9] — 2026-11-22

- `/world` runs an agent through many sessions of a simulated world whose clock the test controls. A scenario is data with a hidden key; spend returns outcomes days later with noise, ramp, saturation and wear; a gated lever refuses spend with no recorded approval; only the notes an agent saved cross between sessions. `runWorldEpisode` scores the end state and the decision log, `worldDecisionCosts` prices each action by replay, and `compareWorldPolicies` checks on shared seeds that a patient scripted policy beats an impulsive one beyond noise before a model is run. `launchQuarterScenario` is the first scenario and `chatWorldAgent` puts a chat model through it.
- A multi-turn conversation with a simulated user is an optimization and comparison target. `multishotRollout` runs the conversation engine as the `selfImprove` and `compareOptimizationMethods` dispatch, with every leg metered through the cell and a code-checked outcome as the score. `conversationGate` refuses a comparison whose arms met a different simulated user or seed, and `describeConversation` gives the native proposer and GEPA the same evidence.
- `passHatK` and `repeatReliability` report success in all k seeded repeats beside mean success, per independent unit.
- `measureSimulatorRealism` measures a simulated user against recorded real user turns with a calibrated System One judge; `improveAdversarialUser` searches the user side on the agent's failure rate only and emits what it finds as train scenarios.
- `renderProfileMatrixReport` turns profile-matrix records into one self-contained decision page (inline SVG and CSS, no network, light and dark): quality against dollars, tokens and seconds with the Pareto set, paired differences from a baseline with clustered intervals, factor main effects from matched profile pairs, a slice heatmap, error overlap with the oracle ceiling, item difficulty, calibration and the smallest detectable difference. Cells that ran different numbers of cases keep all their evidence: each paired difference (from the baseline, inside a factor effect, in a race) uses the cases both profiles scored and prints its own n and clusters, while the frontiers, overlap, difficulty, slices and power use the common cases of the panel, the profiles that scored at least `minCoverage` (default 0.9) of the baseline's cases or a race's survivors. Profiles under that line get a partial-coverage table with their own accuracy, coverage, paired difference and, from a race, the batch that dropped them. `analyzeProfileMatrix` returns the same numbers as data, with `panelProfiles`, `commonCases` and each profile's `pairedN`.
- `raceProfileMatrix` runs a profile-matrix plan in doubling case batches, drops a profile once its paired interval against the leader lies below zero, always keeps the baseline, and states that the leader's score on raced cases is biased upward. Skipped rows stay claimable, so `finalizeProfileMatrix` can still complete the plan.
- Campaign cells record the dispatch's own wall clock as `dispatchMs`, and run records carry it as `raw.dispatch_ms`, so agent latency excludes judging.
- `measureValidityStudy()` takes past changes (id, time, independent unit, numbers known at change time, optional before and after values) and later outcomes from the existing `OutcomeStore`, and reports for every measure and outcome whether the measure predicts the outcome on changes after a sealed cut. Directions are fixed before the cut and every test is one-sided in that direction, with whole-unit intervals and Benjamini-Hochberg across every pair tested. Each pair carries a pooled and a within-unit statistic; a pair that passes only pooled is `predicts-pooled-only`, because differences between units, not between changes, may carry it. Unmeasured values are reported as coverage, never zero; a measure on which too few held-out changes differ (`minMinority`, default 20) is `insufficient`. The report adds lead time, sensitivity and directional agreement under change, and a redundancy-penalized subset to climb with the remaining admitted measures returned as guards. `guardDrift()` checks a later batch for a climbed measure rising away from its guards. Prediction is not causation; the report's `claim` says what records would show cause.
- `sealMeasureValidityPlan()` and `verifyMeasureValidityPlan()` seal the cut, level, minimum counts, outcomes and measures under the RFC 8785 digest `sealExperiment` uses; the study refuses a plan whose seal does not verify.
- `clusteredAssociation()` tests an AUC or rank correlation, pooled or within units, with a whole-unit bootstrap standard error and a two-sided or one-sided Student-t p-value on `units - 1` degrees of freedom; `associationEstimate()` returns the point statistic alone.
- `correlationStudy()` and `rubricPredictiveValidity()` share outcome grouping and reduction with the new study; their results are unchanged.

The 2.0.8 source tag failed one test cleanup hook on a loaded runner before npm and PyPI publication. 2.0.9 is that release plus the profile-matrix family verdict and run-stability changes merged after the tag (#1329), with test hooks given the test timeout.

## [2.0.7] — 2026-11-21

- A forked native rollout keeps its copied conversation and counts each model and tool call under the session that performed it. A renamed Prime file keeps its native ID and parent.
- Trace analysts report completed model calls and admitted trace-tool calls when an investigation fails. The failure keeps its diagnostic and produces no answer or findings.
- Exact registry runs retain their findings and measured activity, including after a saved run is reopened. Usage summaries preserve partial token counts and their estimation status.

The 2.0.6 source tag failed the exact-registry checks before npm and PyPI publication.

## [2.0.5] — 2026-11-21

- Observers can return structured answers and lists of findings directly from DSPy. The bridge preserves nested JSON values and plain text. Valid findings reach the analyst without spending another model call on formatting.
- Agent search and dataset summaries recognize the OpenTelemetry agent name and the recorded Tangle node label. A search for a shared role returns every matching trace.

The 2.0.4 source tag stopped in the GEPA-only test environment before publication. Its integration needs the DSPy extra. The release tests both installations.

## [2.0.3] — 2026-11-20

- Trace analysis and optimizer calls now keep their reserved maximum against the individual model budget when the provider reports tokens and omits its price. The receipt preserves the unknown price.

## [2.0.2] — 2026-11-20

- Keep DSPy trace analysis reasoning with the execution profile

## [2.0.1] — 2026-11-20

No caller of 2.0.0 must change code. The public surface gains two optional members and loses none. Two behaviors change, and a run directory written by 2.0.1 has a downgrade limit.

Behavior changes:

- A zero-token call counts as work only when it was declared free before it ran. `runCampaign`'s `expectUsage` (and `selfImprove`'s, whose default is `'assert'`) and the per-loop provenance verdict read the cell's agent receipts. A call counts as work when it reports tokens, or a positive charge, or it was declared free and settled without error at a known $0. To declare a call free, pass `maximumCharge: { externallyEnforcedMaximumUsd: 0 }` to `ctx.cost.runPaidCall`, as a local retrieval or an in-process search does. In 2.0.0 every zero-token call was stub-mode, so a cell whose only call was free was refused with a message saying no call was made. Now it passes if the call was declared free.
- A zero-token call that reports $0, observed or estimated, without that declaration is still refused. A model call through a provider or proxy that drops usage reports exactly that, and the receipt cannot tell it from a free call. Fix it by reporting the call's usage, or by declaring a call that cannot spend with the zero maximum above. A caller that set `expectUsage: 'off'` only because its free calls were refused can declare them free and set `'assert'` again.
- The `expectUsage` error text changed. A cell that records no agent call now says that no call was recorded through `ctx.cost.runPaidCall`. A cell whose recorded calls all lack tokens, a charge and a free declaration now names the call count and gives the two fixes. A caller or test that matched the 2.0.0 text ("reported zero cost and zero tokens", "made no paid call") must match the new text or the cell's verdict instead.

`summarizeBackendIntegrity`, `assertRealBackend` and `runProfileMatrix`'s integrity assertion keep the 2.0.0 rule. They read run records, which carry no declaration, so a record with zero tokens is stub-mode whatever its cost. A matrix of free calls sets `integrity: 'off'`.

Additions (both optional, so a caller or method that ignores them is unchanged):

- `CostCallBase.declaredFree?: true` records the declaration on the pending call and on its settled receipt, in the persisted journal and so in the cell cache.
- `OptimizationMethod.ownsArtifactDescription` marks a method that describes artifacts to its optimizer itself, to redact what it shows or to bind the description into its evaluation identity. Such a method never receives its caller's `describeArtifact`. `compareOptimizationMethods` and `selfImprove` refuse a caller's `describeArtifact` beside it before any spend, with `method '<name>' describes its own artifacts, and its caller also set describeArtifact; set it once`, and the shared method boundary refuses an input that carries one before the method runs. `scopedOptimizationMethod` and `sequentialOptimizationMethod` declare it when a method they compose does. A method without it is unchanged, and so is the 2.0.0 rule for the GEPA, SkillOpt and external-text methods configured with their own `describeArtifact`: a different caller hook is refused, the same function is accepted.

Downgrade limit: a journal written before 2.0.1 carries no declaration, so a zero-token call in it stays stub-mode, as in 2.0.0. A run directory whose journal holds a declared-free call written by 2.0.1 cannot be resumed by 2.0.0. Finish or discard such a run before moving back to 2.0.0.

Fixes:

- The Python client passes `ruff check` (`gepa_bridge_proof.py` import order and two long lines), and the client's documented checks and the publish workflow run it.

Commits in this release:

- test(campaign): name the dropped-usage dispatch and repin the analyst benchmark implementation
- fix(campaign): count a zero-token call as work only when it was declared free before it ran
- test(campaign): a model call that reports zero tokens and $0 without declaring it free is a stub
- test(campaign): the sibling-drain refusal names the missing agent call; regenerate the API census
- fix(campaign): count a recorded free call as work and keep a caller's describeArtifact off a method that owns it
- test(campaign): give the free-call scenarios a kind
- test(campaign): a recorded free call and a method that owns artifact description

## [2.0.0] — 2026-11-20

Breaking changes first. Each names what a caller must do.

- `Trajectory` gains a required `missingParents: TrajectoryMissingParent[]`. `buildTrajectory` fills it; a caller that builds a `Trajectory` literal (a test fixture, a replay) adds `missingParents: []`. A span whose parent is absent from the capture used to vanish from `steps` and from every count; it is now kept as a root and listed in `missingParents` with the parent id it names. A trace with no such hole is unchanged.
- `CounterfactualMutation.at` is a `TrajectoryStepRef`: a step index as before, or `{ spanId }`. A caller that only passes numbers changes nothing. A caller that reads `mutation.at` as a number must handle the span-id form. A runner implementing the counterfactual runner contract receives a required `inFlight: TrajectoryStep[]` on its context and a result now carries `targetSpanId: string`; a caller that builds either literal adds the field. The prefix before a mutation is no longer `steps.slice(0, index)`: it is the target's ancestors plus every step that ended before the target started, so a parallel branch's later steps no longer reach the replay. Steps still running at the target's start are `inFlight`, and `SandboxCounterfactualRunner` refuses a target with steps in flight before it opens a sandbox. A sequential trace's prefix is unchanged. `trajectoryTimingBoundary` is exported.
- `prmTrainingPairs` returns a `PrmPairingResult` (`triples` plus counts of the steps and contexts it could not use), not an array. A caller reads `.triples`. Its option `minPrefixLength` is removed; `minMargin` stays. A pair is now two actions taken in the same recorded context, represented by steps from two different runs: steps are grouped by context digest across runs, grouped again by action, and compared on mean reward, so two unrelated tasks that share span names no longer pair. `PrmTrainingTriple` gains required `contextDigest`, `chosenStepCount`, `chosenRunIds`, `rejectedStepCount` and `rejectedRunIds`; a caller that builds a triple by hand supplies them.
- `toPrmRows` refuses a triple with no `contextDigest`, and a triple that names no runs behind its means, instead of building a row. It checks the realness gate of every run behind either mean, and carries the digest, step counts and run ids on `meta`. A caller that built triples outside `prmTrainingPairs` must supply a `contextDigest` that names the shared context.
- `StepReward.stepIndex` is the span's position among all spans of the run, not a count of scored steps. `StepScorer.score` returns a `ScoredStep` (`StepReward` without identity, adds optional `contextDigest` and `actionDigest`). `extractStepRewards` gives each step a context digest (the run's scenario id, the recorded content of every span before the step, and the step's own input) and an action digest. A step's context is what was observable when it started: each span contributes its start content at `startedAt` and its end content at `endedAt`, so the end state of a span still open at that moment is no longer part of the context. A run whose scenario id is the emitter's default has no task identity and gets no context digest, and missing content yields no digest. `extractStepRewards` takes `contextAttributes` to name the attribute keys that count as context. `extractStepRewards` and `runwiseStepRewardSummary` are exported from `/rl`. A caller that relied on position among scored steps reads the new index.
- `campaignBreakdown` takes an optional second argument (`ArtifactEvidenceOptions`, with `describeArtifact`). A caller that passes one argument is unaffected. The per-scenario evidence it shows is now `campaignEvidence`: the lowest-scoring cell's artifact, as is for a string or as `describeArtifact` returns it, and nothing without the hook. Long text keeps its head and tail around an omitted-character count (`excerptEvidence`) in `campaignBreakdown` and `buildReflectionPrompt`, so the end of an output, where a failure usually is, reaches the reflection prompt; the head-only clip is gone. `runOptimization` takes the same `describeArtifact` hook, and the GEPA and SkillOpt callbacks send the same evidence as a JSON value (a described artifact may still carry inline images).
- The type re-exports `Span`, `TraceEvent` and `TraceStore` at the foot of `src/trajectory.ts` and `src/counterfactual.ts` are removed. No package entry exported them from there; a deep import of those paths takes them from `src/trace`.

Behavior and additions:

- `heldOutGate` counts each independent unit once. `HeldOutGateOptions` gains optional `independentUnitByScenarioId`; paired cells are averaged within a unit, and units count toward `n` and `minProductiveRuns`, so many decision points from one historical run cannot read as many independent tasks. A scored scenario missing from a supplied map raises the shared `aggregatePairedHoldout` error. With a map the reason names both counts and the detail adds `pairedCellN`, `observationUnit` and `unitIds`. Without a map nothing changes.
- Imported search cells carry the campaign cells that measured them. The GEPA and SkillOpt evaluation callback keeps a `CampaignCellMeasurement` of every campaign cell behind a request on that request's observation (optional `measurement`), and `importExternalEvaluations` records each distinct measured cell once, with its outcome, dimensions, tokens, cost, model, duration and attempt. A request answered from an earlier request's cells is logged as reused and adds no cell; every rep of a multi-rep evaluation is its own cell, and `maxCells` is the evaluation limit times the reps. `GepaEvaluationImport` reports `measuredCells` and `reusedRequests`. An observation log without measurements imports as before. Every campaign cell records `dimension.<judge>.<dimension>` for each successful judge, its cached prompt tokens, and a trace reason naming the attempt whose trace writer received its spans.
- `mintRolloutRows` reads `Trajectory.missingParents`: a line from a trace with a missing parent span keeps that span as a step, carries a `provenance.gap` naming how many spans are affected and is marked lossy, so training sinks exclude it. Each minted step carries the source `spanId` and, below a root, the `parentSpanId`; both are optional in `tangle.rollout.v1`, so earlier lines still validate.
- `jsonDocument` refuses a reference cycle with `LedgerCanonicalizationError`.
- `fix(harbor)`: a released case prunes its build records even when BuildKit reports them shared (#1298).
- Every campaign cell names its trace (#1309). `CampaignTraceWriter` gains an optional method `traceRef?(): SearchTraceRef`, and `CampaignCellResult` and `CampaignCellMeasurement` gain an optional `traceRef`. `runCampaign` reads `traceRef` once, after the attempt's final flush, and records it on the cell, on the failure receipt and in the cache, so a cached cell keeps the trace of the attempt that measured it. A writer without `traceRef`, or one that returns `{ unknown: <reason> }`, leaves the trace unknown with that reason. The default writer's trace id is the W3C id of `<runAttemptId>/<cellId>/attempt-<n>`; every span it writes carries it as `traceId`, and `traceRef` counts a span opened and never ended as dropped. Records written before this change have no `traceRef` and import as before. A caller must act on none of this: the fields and method are optional, and the cell's `traceRef` in the search ledger is now the real reference where it was unknown.
- `RunCampaignOptions.buildTraceWriter` is called with a third argument, the attempt (`runAttemptId` and `number`). A function that takes two parameters still works; a custom writer that wants its trace id derived from the attempt reads the third.
- An evaluation refused after it measured keeps its spend. When the GEPA or SkillOpt evaluation callback measures cells and then refuses (evidence no excerpt fits, no score for the case), the refusal observation carries `measurement` (only on `evaluation-failed`), `importExternalEvaluations` records those cells with their real tokens, cost and trace and an `evaluation-refused` outcome, and the failed evaluation is not cached, so a later request retries it. Before, the spend was lost. Observation logs written earlier import as before.
- Evidence over `maxEvidenceChars` is excerpted instead of refused. The judge notes, the error message and a text artifact keep their head and tail around an omitted-count marker, sharing the room the other fields leave. A described (non-string) artifact stays whole when the text fields alone can make room; otherwise it is sent as its excerpted JSON text, so a consumer of the evidence that expected a structured `artifact` must also accept a string there. Only a response whose scores, dimensions and ids alone exceed the bound is still refused. A caller that raised `maxEvidenceChars` to avoid the refusal can lower it again.
- `describeArtifact?` is accepted by `OptimizationMethodInput`, `CompareOptimizationMethodsOptions` and `SelfImproveOptions`, and forwarded through `selfImprove`, `compareOptimizationMethods` and the GEPA, SkillOpt and external-text methods, so every method's optimizer sees the same described evidence as the native proposer. A caller that already gave a method its own `describeArtifact` and now also passes one through `selfImprove`, `compareOptimizationMethods` or `OptimizationMethodInput` that is a different function gets an error naming the label (`describeArtifact is set both on the method and by its caller; set it once`) before the method runs: set it once, on the caller. The same function in both places is accepted.
- The maintainer skill, the public API census and the analyst benchmark pin are regenerated for these changes; tests for the removed head-only clip are deleted with it.
- `RunCampaignOptions.tracing: 'off'` does what it documented (#1311): every attempt gets a writer that keeps no span, and each cell's `traceRef` is unknown with that reason. Before, `'off'` was ignored and spans were captured. Combining it with `buildTraceWriter` is refused. A caller that passed `'off'` and still reads the spans removes `'off'`.
- The SkillOpt bridge checks each callback response against `maxEvidenceChars` by the TypeScript rule (the response's JSON length in UTF-16 code units), not the case and the response together, so it no longer refuses a response the callback excerpted to the bound (#1311).
- An external evaluation (GEPA or SkillOpt) whose campaign throws keeps what it spent (#1311): the refusal's `measurement` carries every cell that settled before the throw with its real accounting, and each cell the throw interrupted (`campaign-threw`, unknown tokens and cost, with the agent spend its receipts proved as the lower bound). Before, the evaluation was one cell with unknown cost and a $0 floor.
- `campaignToRunRecords`, `selfImprove`'s run records and `runProfileMatrix` records carry the campaign cell's known trace as `RunRecord.traceRef`; a cell whose trace is unknown leaves it absent (#1311).
- `pnpm lint` passes and the documented local gate runs it (#1311).

Commits in this release:

- chore(analyst): repin the benchmark implementation and regenerate the API census
- fix(campaign): keep a thrown evaluation's spend, carry cell traces onto run records, wire tracing off
- test(campaign): prove the #1310 accounting, trace and evidence-bound gaps
- chore(lint): make biome check src pass and run it in the documented gate

- chore(analyst): repin the benchmark implementation after merging main; format touched tests
- fix(campaign): read a run refusal's measurement without a dead kind check; repin analyst benchmark
- fix(campaign): name each cell's trace, keep a refused evaluation's spend, forward describeArtifact
- test(campaign): trace identity, refused-evaluation spend and describeArtifact forwarding
- chore(rl): regenerate the analyst pin and public API listing after merging main
- docs(skill): the maintainer skill states the current rules and routes multi-component optimization
- docs(rl): extractStepRewards states its context rule and its timing limit
- docs(census): regenerate the public API census with the rl step-reward exports
- chore(analyst): refresh the benchmark implementation pin for the canonical cycle refusal
- fix(rl): a step's context is what was observable when it started; pairs compare mean rewards
- test(rl): a realness-gated run behind a mean keeps its PRM row out
- chore(analyst): pin the benchmark implementation digest over the callback's measurement
- test(rl): contexts end at a step's start, pairs use mean reward, unknown tasks and cycles get no digest
- fix(campaign): native and external optimizers see the same cell evidence
- test(campaign): optimizers see the end of a long output and the same evidence
- fix(campaign): imported search cells carry the campaign cells that measured them
- test(campaign): imported search cells are the campaign cells that measured them
- fix(rollout): a minted line from a trace with a missing parent span says so
- feat(campaign): heldOutGate counts each independent unit once
- style(rl): keep the formatter's parentheses on the llm input default
- test(rollout): a minted line from a trace with a missing parent span carries no gap today
- fix(trajectory): keep orphan spans and draw the counterfactual prefix by span timing
- test(rl): the PRM exporter refuses a pipeline triple stripped of its context digest
- test(trajectory): orphan spans and a parallel counterfactual prefix fail today
- test(campaign): heldOutGate counts wakes from one historical run as one unit
- refactor(rl): a span's record is every field but identity, timing and accounting
- fix(rl): a process-reward pair is two actions taken in the same recorded context
- test(rl): a PRM row from two runs of different scenarios that share span names
- fix(harbor): a released case prunes its build records even when BuildKit reports them shared (#1298)

## [1.0.40] — 2026-11-18

- fix(cost): selfImprove, compareOptimizationMethods and trace analysts report agent spend the ledger missed (#1296)

## [1.0.39] — 2026-11-17

- fix(campaign): an executed cell with no agent receipt makes the run's cost unknown, not an observed $0 (#1294)
- fix(analyst): behavioral claims state the thresholds their rules enforce (#1292)
- test(release): keep the prepare-release fixture off the host's commit hooks (#1289)

- An executed campaign cell whose agent recorded no paid call now reports `costProvenance: uncaptured` and `tokensKnown: false`, and the run's `aggregates.cost` reports `uncaptured` with `accountingComplete: false` and one `incompleteReasons` entry per such cell. An agent that paid outside the ledger (a sandboxed harness through `box.prompt`) used to produce an observed $0 with complete accounting. To claim a known zero, record the call through `ctx.cost.runPaidCall` with `actualCostUsd: 0`; to report a sandbox's own bill, record it as that call's `actualCostUsd`.

## [1.0.38] — 2026-11-16

- fix(python): accept an optimizer model budget without maxCostUsd (#1285)
- fix: validate release plans against the published source before writing
- fix(campaign): reconcile failure evidence from agent receipts
- test(rollout): make exporter calibration deterministic

- Reconcile failed-cell evidence once for live and resumed campaigns using actual agent receipts. Profile matrices preserve measured failure usage and explicit zero cost independently of missing served-model identity.

## [1.0.37] — 2026-11-16

- chore(analyst): refresh the benchmark implementation pin and format the model-comparison test
- test(eval): soft assertions so each served-model defect reports its own failure
- fix(eval): served calls only, -YYMM and dotted Claude snapshots, intake tags by name
- fix(analyst): repin the benchmark implementation after the snapshot grammar change
- fix(eval): one snapshot grammar, served calls only, intake tags unreported
- docs(eval): two caller consequences of final-evidence source maps
- fix(eval): count each reported spelling in selfImprove cells; give an empty arm its own reason
- fix(eval): hold multi-model selfImprove cells before the gate; report zero checked pairs as not evaluated
- test(eval): give the planner/executor loop its population and generation counts
- fix(eval): compare served model sets per arm and count unknown-model pairs as unreported
- fix(eval): bind model and task identities across promotion and training

## [1.0.36] — 2026-11-15

- Bind semantic task digests to the existing final-evidence ledger so renamed tasks cannot move between final and development evidence or be consumed again as fresh final cases.

## [1.0.35] — 2026-11-14

- Fix Harbor discovery for nested datasets while retaining native task configuration, artifact destinations and science metadata.
- Add native benchmark bindings through the existing checker/adapter contracts, immutable measurement definitions, and artifact-bound result receipts.
- Retain benchmark raw evidence and verification certifications in campaign cells; exclude unavailable grades from score denominators and bind resumptions to grader and responder identities.
- Add retained-trial Harbor regrading through the upstream verifier, with explicit reward selection and validity checks.
- Keep each improve pass's Harbor case images when several passes share one Docker host (#1272).
- Reclaim dead owners' Harbor case images, and share a live owner's, before the free-space check (#1273).

## [1.0.34] — 2026-11-14

- fix(deps): raise `@tangle-network/agent-interface` to `^5.10.26`, the first release whose `canonicalCandidateDigest` hashes in chunks; with the old floor a consumer's lock could keep 5.10.24 for Eval and its run reader would still build each blob's encoding whole.
- fix(deps): resolve Interface 5.10.26 and repin the analyst benchmark's dependency lock
- fix(deps): raise the Interface floor to 5.10.26 (lock pending)
- chore(release): 1.0.33
- fix(analyst): repin the benchmark implementation after hashCanonical's digest change
- perf(ledger-core): hash canonical values through Interface's digest
- fix(deps): point the @hono/node-server snapshot at the locked hono 4.13.16
- refactor(scripts): one pnpm-lock walker for adopt-stack and the benchmark pin
- fix(analyst): bind every Python wheel hash, not only the sdist, into the dependency pin
- fix(analyst): pin the resolved dependency closure the benchmark imports
- fix(analyst): repin the benchmark dependency lock digest after the hono bump (#1262)
- chore(release): 1.0.32 (#1261)
- chore(deps): bump hono from 4.13.14 to 4.13.16 (#1257)
- chore(deps): bump opentelemetry-api in /clients/python (#1258)
- fix(rollout): read the capture attempt from Runtime's evidence row (#1260)
- chore(release): 1.0.31 (#1259)
- chore(deps): bump @hono/node-server from 2.1.5 to 2.1.6
- fix(eval): integrate retained training and sealed final exposure (#1254)
- feat(statistics): clustered paired contrast — cluster jackknife interval, cluster sign-flip test, clustered binary MDE and its simulation (#1247)
- chore(release): 1.0.30 (#1250)
- chore(analyst): retain qualified DSPy implementation identity
- fix(analyst): isolate nested DSPy interpreter instances
- test(analyst): replace redundant bridge stand-ins with native proof
- test(analyst): qualify DSPy native model and parallel subqueries
- style(analyst): keep bridge imports canonical
- test(analyst): retain native RLM receipts and freeze DSPy cohort
- feat(analyst): adopt native DSPy 3.5 RLM execution
- test(analyst): qualify official DSPy RLM over real Python and HTTP
- fix(adoption): keep evidence authentication in the GitHub CLI (#1248)
- fix(benchmarks): a patch the Harbor oracle could not apply is no score, never a 0 (#1246)
- chore(release): 1.0.29
- feat(benchmarks): own a Harbor case environment (prepare once, pause under a free-space floor, release with its build cache) (#1244)

## [1.0.33] — 2026-11-14

- perf(ledger-core): `hashCanonical` uses Interface's `canonicalCandidateDigest`, which from Interface 5.10.26 hashes the RFC 8785 encoding in chunks instead of building it whole. The run reader verifies every Runtime output blob with it; on a 101 MiB provider event stream the hash no longer raises peak memory above parsing the blob (697 MiB RSS, against 1,455 MiB). Same digest.
- fix(analyst): repin the benchmark implementation after hashCanonical's digest change
- perf(ledger-core): hash canonical values through Interface's digest
- fix(deps): point the @hono/node-server snapshot at the locked hono 4.13.16
- refactor(scripts): one pnpm-lock walker for adopt-stack and the benchmark pin
- fix(analyst): bind every Python wheel hash, not only the sdist, into the dependency pin
- fix(analyst): pin the resolved dependency closure the benchmark imports
- fix(analyst): repin the benchmark dependency lock digest after the hono bump (#1262)
- chore(release): 1.0.32 (#1261)
- chore(deps): bump hono from 4.13.14 to 4.13.16 (#1257)
- chore(deps): bump opentelemetry-api in /clients/python (#1258)
- fix(rollout): read the capture attempt from Runtime's evidence row (#1260)
- chore(release): 1.0.31 (#1259)
- chore(deps): bump @hono/node-server from 2.1.5 to 2.1.6
- fix(eval): integrate retained training and sealed final exposure (#1254)
- feat(statistics): clustered paired contrast — cluster jackknife interval, cluster sign-flip test, clustered binary MDE and its simulation (#1247)
- chore(release): 1.0.30 (#1250)
- chore(analyst): retain qualified DSPy implementation identity
- fix(analyst): isolate nested DSPy interpreter instances
- test(analyst): replace redundant bridge stand-ins with native proof
- test(analyst): qualify DSPy native model and parallel subqueries
- style(analyst): keep bridge imports canonical
- test(analyst): retain native RLM receipts and freeze DSPy cohort
- feat(analyst): adopt native DSPy 3.5 RLM execution
- test(analyst): qualify official DSPy RLM over real Python and HTTP
- fix(adoption): keep evidence authentication in the GitHub CLI (#1248)
- fix(benchmarks): a patch the Harbor oracle could not apply is no score, never a 0 (#1246)
- chore(release): 1.0.29
- feat(benchmarks): own a Harbor case environment (prepare once, pause under a free-space floor, release with its build cache) (#1244)

## [1.0.32] — 2026-11-13

- fix(rollout): read a native capture's attempt from its `execution-evidence` row, falling back to the transcript record's `node.attemptId` that earlier Runtime releases write; refuse a capture whose row and record name different attempts, or neither names one.
- fix(rollout): read the capture attempt from Runtime's evidence row (#1260)
- chore(release): 1.0.31 (#1259)
- fix(eval): integrate retained training and sealed final exposure (#1254)
- feat(statistics): clustered paired contrast — cluster jackknife interval, cluster sign-flip test, clustered binary MDE and its simulation (#1247)
- chore(release): 1.0.30 (#1250)
- chore(analyst): retain qualified DSPy implementation identity
- fix(analyst): isolate nested DSPy interpreter instances
- test(analyst): replace redundant bridge stand-ins with native proof
- test(analyst): qualify DSPy native model and parallel subqueries
- style(analyst): keep bridge imports canonical
- test(analyst): retain native RLM receipts and freeze DSPy cohort
- feat(analyst): adopt native DSPy 3.5 RLM execution
- test(analyst): qualify official DSPy RLM over real Python and HTTP
- fix(adoption): keep evidence authentication in the GitHub CLI (#1248)
- fix(benchmarks): a patch the Harbor oracle could not apply is no score, never a 0 (#1246)
- chore(release): 1.0.29
- feat(benchmarks): own a Harbor case environment (prepare once, pause under a free-space floor, release with its build cache) (#1244)

## [1.0.31] — 2026-11-13

- fix(deps): raise `@tangle-network/agent-interface` to `^5.10.24` and `@tangle-network/harness-sessions` to `^1.0.13`, the first releases with the recorded profile-measurement contracts and response-bound tool-definition snapshots this release reads.
- feat(campaign): reserve shared final evidence before native search and expose its durable sealed roster before test allocation; resume only the same recorded claim.
- fix(rollout): project response-bound native tool inventories into training; retain varying or missing exposure and direct native parse gaps instead of backfilling context.
- fix(rollout): enforce shared split/capture admission for supplied DPO pairs and GRPO groups; retain observable exclusion receipts and canonical source identity in dataset bundles.
- fix(rollout): preserve copied SFT conditioning with assistant loss masks, actual matching tool schemas and complete invocation/result linkage; refuse ambiguous run-only text lookups.
- feat(rollout): join verified native Runtime capture per execution attempt, retain structured inputs and explicit partial-capture gaps, and accept declared task partitions.
- fix(api): expose the existing Dataset class through the root evaluation barrel for production dataset consumers.
- feat(rollout): retain canonical settlement batches idempotently with immutable source/projection identities using the existing durable ledger primitives.
- fix(statistics): refuse non-finite paired differences and keep jackknife bounds unavailable when a required cluster deletion has no defined statistic.
- fix(statistics): keep planning effects attainable and refuse unbracketed simulated power; retain Monte Carlo uncertainty.
- fix(eval): integrate retained training and sealed final exposure (#1254)
- feat(statistics): clustered paired contrast — cluster jackknife interval, cluster sign-flip test, clustered binary MDE and its simulation (#1247)
- chore(release): 1.0.30 (#1250)
- chore(analyst): retain qualified DSPy implementation identity
- fix(analyst): isolate nested DSPy interpreter instances
- test(analyst): replace redundant bridge stand-ins with native proof
- test(analyst): qualify DSPy native model and parallel subqueries
- style(analyst): keep bridge imports canonical
- test(analyst): retain native RLM receipts and freeze DSPy cohort
- feat(analyst): adopt native DSPy 3.5 RLM execution
- test(analyst): qualify official DSPy RLM over real Python and HTTP
- fix(adoption): keep evidence authentication in the GitHub CLI (#1248)
- fix(benchmarks): a patch the Harbor oracle could not apply is no score, never a 0 (#1246)
- chore(release): 1.0.29
- feat(benchmarks): own a Harbor case environment (prepare once, pause under a free-space floor, release with its build cache) (#1244)

## [1.0.30] — 2026-11-12

- chore(analyst): retain qualified DSPy implementation identity
- fix(analyst): isolate nested DSPy interpreter instances
- test(analyst): replace redundant bridge stand-ins with native proof
- test(analyst): qualify DSPy native model and parallel subqueries
- style(analyst): keep bridge imports canonical
- test(analyst): retain native RLM receipts and freeze DSPy cohort
- feat(analyst): adopt native DSPy 3.5 RLM execution
- test(analyst): qualify official DSPy RLM over real Python and HTTP
- fix(adoption): keep evidence authentication in the GitHub CLI (#1248)
- fix(benchmarks): a patch the Harbor oracle could not apply is no score, never a 0 (#1246)
- chore(release): 1.0.29
- feat(benchmarks): own a Harbor case environment (prepare once, pause under a free-space floor, release with its build cache) (#1244)

## [1.0.29] — 2026-11-08

- feat(benchmarks): own a Harbor case environment (prepare once, pause under a free-space floor, release with its build cache) (#1244)

## [1.0.28] — 2026-11-08

- fix(model-seats): an economy preset that passes assertModelsServed

## [1.0.27] — 2026-11-08

- fix(models): default to the newest served model in each tier
- chore(release): 1.0.26
- fix(benchmarks): detailTail ends for a bound of 0 or 1, and keepImage says what it does
- feat(benchmarks): grade a code patch with a Harbor task's own verifier
- chore(release): 1.0.25
- fix(judges): default to zai/glm-5.3, which every restricted Router key may call
- chore(release): 1.0.24
- test(multishot): judge default model and its price in runJudge
- test(multishot): price judge calls at the new default judge model
- fix(judges): one judge default, gpt-6-luna, which the Router serves
- chore(release): 1.0.23
- fix(run-record): a Claude id from 4.6 on is a pinned snapshot
- feat(adopt): expose scoped consumer in managed adoption
- fix(adopt): stage selected peer cohort before install
- feat(search): an objective key names the judge revision
- feat(adopt): scope programmatic adoption to one consumer
- feat: size a sequential pair cap under a registered law (#1223)
- fix(test): bound shared release verification workers (#1225)
- fix(test): qualify refreshed harness contracts with maintained pnpm (#1224)
- chore(release): 1.0.22 (#1222)
- chore(deps): refresh first-party library dependencies (#1221)
- docs(release): describe independent interval API and drop duplicate bumps
- chore(release): 1.0.21
- docs(test): cite printed Newcombe table pages
- feat(statistics): add independent risk differences from Wilson limits
- fix(test): mark disposable identities for host Git hooks
- fix(test): declare identity in disposable integration repositories
- fix(release): authenticate public evidence reads in verification
- fix(statistics): exclude steps through every selected cluster extent
- test(statistics): retain overlapping-cluster sealed-step regression
- docs(release): remove redundant release commit entries
- chore(release): 1.0.20
- docs(statistics): trim whitespace in interval guidance
- fix(verification): retain valid replay baselines and current release evidence
- chore(analyst): refresh manifest for shared statistics owner
- fix(statistics): preserve degenerate bootstrap results and mean seed
- feat(statistics): share stratified cluster resampling and calibrated placebo bands
- fix(adoption): retain unselected pnpm resolutions
- fix(exports): ship ./statistics subpath, gpt-5-mini pricing, sequentialCrossingHorizon
- fix(adopt-stack): qualify the committed caller tree
- fix(adopt-stack): read large tracked path inventories
- fix(adoption): read a Runtime release's evidence from its Publish run, and raise pins below a dependency floor (#1211)
- fix(adoption): hold a Runtime release whose tag evidence failed or never ran
- fix(adoption): gate stable-major candidates against installed versions
- feat(app-grade): probes take a method and JSON body (#1208)

## [1.0.26] — 2026-11-08

- feat(benchmarks): grade a code patch with a Harbor task's own verifier
- chore(release): 1.0.25
- fix(judges): default to zai/glm-5.3, which every restricted Router key may call
- chore(release): 1.0.24
- test(multishot): judge default model and its price in runJudge
- test(multishot): price judge calls at the new default judge model
- fix(judges): one judge default, gpt-6-luna, which the Router serves
- chore(release): 1.0.23
- fix(run-record): a Claude id from 4.6 on is a pinned snapshot
- feat(adopt): expose scoped consumer in managed adoption
- fix(adopt): stage selected peer cohort before install
- feat(search): an objective key names the judge revision
- feat(adopt): scope programmatic adoption to one consumer
- feat: size a sequential pair cap under a registered law (#1223)
- fix(test): bound shared release verification workers (#1225)
- fix(test): qualify refreshed harness contracts with maintained pnpm (#1224)
- chore(release): 1.0.22 (#1222)
- chore(deps): refresh first-party library dependencies (#1221)
- docs(release): describe independent interval API and drop duplicate bumps
- chore(release): 1.0.21
- docs(test): cite printed Newcombe table pages
- feat(statistics): add independent risk differences from Wilson limits
- fix(test): mark disposable identities for host Git hooks
- fix(test): declare identity in disposable integration repositories
- fix(release): authenticate public evidence reads in verification
- fix(statistics): exclude steps through every selected cluster extent
- test(statistics): retain overlapping-cluster sealed-step regression
- docs(release): remove redundant release commit entries
- chore(release): 1.0.20
- docs(statistics): trim whitespace in interval guidance
- fix(verification): retain valid replay baselines and current release evidence
- chore(analyst): refresh manifest for shared statistics owner
- fix(statistics): preserve degenerate bootstrap results and mean seed
- feat(statistics): share stratified cluster resampling and calibrated placebo bands
- fix(adoption): retain unselected pnpm resolutions
- fix(exports): ship ./statistics subpath, gpt-5-mini pricing, sequentialCrossingHorizon
- fix(adopt-stack): qualify the committed caller tree
- fix(adopt-stack): read large tracked path inventories
- fix(adoption): read a Runtime release's evidence from its Publish run, and raise pins below a dependency floor (#1211)
- fix(adoption): hold a Runtime release whose tag evidence failed or never ran
- fix(adoption): gate stable-major candidates against installed versions
- feat(app-grade): probes take a method and JSON body (#1208)

## [1.0.25] — 2026-11-08

- fix(judges): default to zai/glm-5.3, which every restricted Router key may call
- chore(release): 1.0.24
- test(multishot): judge default model and its price in runJudge
- test(multishot): price judge calls at the new default judge model
- fix(judges): one judge default, gpt-6-luna, which the Router serves
- chore(release): 1.0.23
- fix(run-record): a Claude id from 4.6 on is a pinned snapshot
- feat(adopt): expose scoped consumer in managed adoption
- fix(adopt): stage selected peer cohort before install
- feat(search): an objective key names the judge revision
- feat(adopt): scope programmatic adoption to one consumer
- feat: size a sequential pair cap under a registered law (#1223)
- fix(test): bound shared release verification workers (#1225)
- fix(test): qualify refreshed harness contracts with maintained pnpm (#1224)
- chore(release): 1.0.22 (#1222)
- chore(deps): refresh first-party library dependencies (#1221)
- docs(release): describe independent interval API and drop duplicate bumps
- chore(release): 1.0.21
- docs(test): cite printed Newcombe table pages
- feat(statistics): add independent risk differences from Wilson limits
- fix(test): mark disposable identities for host Git hooks
- fix(test): declare identity in disposable integration repositories
- fix(release): authenticate public evidence reads in verification
- fix(statistics): exclude steps through every selected cluster extent
- test(statistics): retain overlapping-cluster sealed-step regression
- docs(release): remove redundant release commit entries
- chore(release): 1.0.20
- docs(statistics): trim whitespace in interval guidance
- fix(verification): retain valid replay baselines and current release evidence
- chore(analyst): refresh manifest for shared statistics owner
- fix(statistics): preserve degenerate bootstrap results and mean seed
- feat(statistics): share stratified cluster resampling and calibrated placebo bands
- fix(adoption): retain unselected pnpm resolutions
- fix(exports): ship ./statistics subpath, gpt-5-mini pricing, sequentialCrossingHorizon
- fix(adopt-stack): qualify the committed caller tree
- fix(adopt-stack): read large tracked path inventories
- fix(adoption): read a Runtime release's evidence from its Publish run, and raise pins below a dependency floor (#1211)
- fix(adoption): hold a Runtime release whose tag evidence failed or never ran
- fix(adoption): gate stable-major candidates against installed versions
- feat(app-grade): probes take a method and JSON body (#1208)

## [1.0.24] — 2026-11-08

- test(multishot): judge default model and its price in runJudge
- test(multishot): price judge calls at the new default judge model
- fix(judges): one judge default, gpt-6-luna, which the Router serves
- chore(release): 1.0.23
- fix(run-record): a Claude id from 4.6 on is a pinned snapshot
- feat(adopt): expose scoped consumer in managed adoption
- fix(adopt): stage selected peer cohort before install
- feat(search): an objective key names the judge revision
- feat(adopt): scope programmatic adoption to one consumer
- feat: size a sequential pair cap under a registered law (#1223)
- fix(test): bound shared release verification workers (#1225)
- fix(test): qualify refreshed harness contracts with maintained pnpm (#1224)
- chore(release): 1.0.22 (#1222)
- chore(deps): refresh first-party library dependencies (#1221)
- docs(release): describe independent interval API and drop duplicate bumps
- chore(release): 1.0.21
- docs(test): cite printed Newcombe table pages
- feat(statistics): add independent risk differences from Wilson limits
- fix(test): mark disposable identities for host Git hooks
- fix(test): declare identity in disposable integration repositories
- fix(release): authenticate public evidence reads in verification
- fix(statistics): exclude steps through every selected cluster extent
- test(statistics): retain overlapping-cluster sealed-step regression
- docs(release): remove redundant release commit entries
- chore(release): 1.0.20
- docs(statistics): trim whitespace in interval guidance
- fix(verification): retain valid replay baselines and current release evidence
- chore(analyst): refresh manifest for shared statistics owner
- fix(statistics): preserve degenerate bootstrap results and mean seed
- feat(statistics): share stratified cluster resampling and calibrated placebo bands
- fix(adoption): retain unselected pnpm resolutions
- fix(exports): ship ./statistics subpath, gpt-5-mini pricing, sequentialCrossingHorizon
- fix(adopt-stack): qualify the committed caller tree
- fix(adopt-stack): read large tracked path inventories
- fix(adoption): read a Runtime release's evidence from its Publish run, and raise pins below a dependency floor (#1211)
- fix(adoption): hold a Runtime release whose tag evidence failed or never ran
- fix(adoption): gate stable-major candidates against installed versions
- feat(app-grade): probes take a method and JSON body (#1208)

## [1.0.23] — 2026-11-08

- fix(run-record): a Claude id from 4.6 on is a pinned snapshot
- feat(adopt): expose scoped consumer in managed adoption
- fix(adopt): stage selected peer cohort before install
- feat(search): an objective key names the judge revision
- feat(adopt): scope programmatic adoption to one consumer
- feat: size a sequential pair cap under a registered law (#1223)
- fix(test): bound shared release verification workers (#1225)
- fix(test): qualify refreshed harness contracts with maintained pnpm (#1224)
- chore(release): 1.0.22 (#1222)
- chore(deps): refresh first-party library dependencies (#1221)
- docs(release): describe independent interval API and drop duplicate bumps
- chore(release): 1.0.21
- docs(test): cite printed Newcombe table pages
- feat(statistics): add independent risk differences from Wilson limits
- fix(test): mark disposable identities for host Git hooks
- fix(test): declare identity in disposable integration repositories
- fix(release): authenticate public evidence reads in verification
- fix(statistics): exclude steps through every selected cluster extent
- test(statistics): retain overlapping-cluster sealed-step regression
- docs(release): remove redundant release commit entries
- chore(release): 1.0.20
- docs(statistics): trim whitespace in interval guidance
- fix(verification): retain valid replay baselines and current release evidence
- chore(analyst): refresh manifest for shared statistics owner
- fix(statistics): preserve degenerate bootstrap results and mean seed
- feat(statistics): share stratified cluster resampling and calibrated placebo bands
- fix(adoption): retain unselected pnpm resolutions
- fix(exports): ship ./statistics subpath, gpt-5-mini pricing, sequentialCrossingHorizon
- fix(adopt-stack): qualify the committed caller tree
- fix(adopt-stack): read large tracked path inventories
- fix(adoption): read a Runtime release's evidence from its Publish run, and raise pins below a dependency floor (#1211)
- fix(adoption): hold a Runtime release whose tag evidence failed or never ran
- fix(adoption): gate stable-major candidates against installed versions
- feat(app-grade): probes take a method and JSON body (#1208)

## [1.0.22] — 2026-11-07

- chore(deps): refresh first-party library dependencies (#1221)
- docs(release): describe independent interval API and drop duplicate bumps
- chore(release): 1.0.21
- docs(test): cite printed Newcombe table pages
- feat(statistics): add independent risk differences from Wilson limits
- fix(test): mark disposable identities for host Git hooks
- fix(test): declare identity in disposable integration repositories
- fix(release): authenticate public evidence reads in verification
- fix(statistics): exclude steps through every selected cluster extent
- test(statistics): retain overlapping-cluster sealed-step regression
- docs(release): remove redundant release commit entries
- chore(release): 1.0.20
- docs(statistics): trim whitespace in interval guidance
- fix(verification): retain valid replay baselines and current release evidence
- chore(analyst): refresh manifest for shared statistics owner
- fix(statistics): preserve degenerate bootstrap results and mean seed
- feat(statistics): share stratified cluster resampling and calibrated placebo bands
- fix(adoption): retain unselected pnpm resolutions
- fix(exports): ship ./statistics subpath, gpt-5-mini pricing, sequentialCrossingHorizon
- fix(adopt-stack): qualify the committed caller tree
- fix(adopt-stack): read large tracked path inventories
- fix(adoption): read a Runtime release's evidence from its Publish run, and raise pins below a dependency floor (#1211)
- fix(adoption): hold a Runtime release whose tag evidence failed or never ran
- fix(adoption): gate stable-major candidates against installed versions
- feat(app-grade): probes take a method and JSON body (#1208)

## [1.0.21] — 2026-11-06

- Add `independentRiskDifference`: Newcombe/Wilson intervals for independent before/after counts, with explicit uncertainty for empty arms.

## [1.0.20] — 2026-11-06

- docs(statistics): trim whitespace in interval guidance
- fix(verification): retain valid replay baselines and current release evidence
- chore(analyst): refresh manifest for shared statistics owner
- fix(statistics): preserve degenerate bootstrap results and mean seed
- feat(statistics): share stratified cluster resampling and calibrated placebo bands
- fix(exports): ship ./statistics subpath, gpt-5-mini pricing, sequentialCrossingHorizon
- fix(adopt-stack): qualify the committed caller tree
- fix(adopt-stack): read large tracked path inventories
- fix(adoption): read a Runtime release's evidence from its Publish run, and raise pins below a dependency floor (#1211)
- fix(adoption): hold a Runtime release whose tag evidence failed or never ran
- fix(adoption): gate stable-major candidates against installed versions
- feat(app-grade): probes take a method and JSON body (#1208)

## [1.0.19] — 2026-11-04

- perf(lock): owner records skip fsync; a torn record born before this boot is stale (#1206)
- fix(release): prepare-release offers no minor bump (#1205)

## [1.0.18] — 2026-11-03

- feat(app-grade): record a subscription judge's list-price cost in the manifest (#1202)
- fix(app-grade): keep a judge's own error as the transport error's cause (#1200)
- feat(app-grade): grade an app by operating its running build (#1199)
- docs(agents): the package stays general; products adapt to it (#1198)

## [1.0.17] — 2026-11-02

- fix(supervisor-run)!: read Runtime runs generically; the caller supplies the verdict (#1196)

## [1.0.16] — 2026-11-02

- fix(supervisor-run): let a known recheck decide a Discovery run's reward (#1194)

## [1.0.15] — 2026-11-02

- fix(supervisor-run): count a run stopped after it solved as a whole episode (#1192)
- fix(rollout): release from an importer's ledger and stop reading English as secrets (#1191)

## [1.0.14] — 2026-11-02

- fix(supervisor-run): build Discovery rows from execution results (#1189)
- fix(analyst): pin the benchmark lock digest for harness-sessions 1.0.8 (#1188)

## [1.0.13] — 2026-11-02

- feat(supervisor-run): write a run's sessions as OTLP spans (#1186)
- fix(supervisor-run): read whole Discovery episodes and screen rows on calibration (#1185)
- feat(calibration): precision, recall, AUC and a cluster-bootstrap CI on every calibration row
- fix(statistics): exact retired-contract compat for summarizeDistribution
- fix(statistics): export summarizeDistribution from the package root
- feat(statistics): summarizeDistribution + percentileNearestRank (consolidation home)
- chore(analyst): re-pin the implementation manifest on merged main
- feat(statistics,harness): two-sample Welch evidence + lifted sandbox assertion library
- docs(statistics): keep inference policy and exports readable (#1173)
- feat(statistics): own independent effect summaries and ROC area (#1171)
- refactor(reporting): share text table layout and simplify summaries (#1169)
- refactor(harness): retain unavailable verdicts through cleanup (#1168)
- refactor(harness): normalize compact named expectations (#1166)
- refactor(harness): own resource acquisition and readiness cleanup (#1164)
- fix(release): bind bootstrap to the existing qualified action revision
- fix(release): use the qualified pnpm bootstrap in publication workflows
- Refactor sandbox integration scenarios into the eval harness (#1161)

## [1.0.12] — 2026-10-31

- fix(statistics): exact retired-contract compat for summarizeDistribution
- fix(statistics): export summarizeDistribution from the package root
- feat(statistics): summarizeDistribution + percentileNearestRank (consolidation home)
- chore(analyst): re-pin the implementation manifest on merged main
- feat(statistics,harness): two-sample Welch evidence + lifted sandbox assertion library
- docs(statistics): keep inference policy and exports readable (#1173)
- feat(statistics): own independent effect summaries and ROC area (#1171)
- refactor(reporting): share text table layout and simplify summaries (#1169)
- refactor(harness): retain unavailable verdicts through cleanup (#1168)
- refactor(harness): normalize compact named expectations (#1166)
- refactor(harness): own resource acquisition and readiness cleanup (#1164)
- fix(release): bind bootstrap to the existing qualified action revision
- fix(release): use the qualified pnpm bootstrap in publication workflows
- Refactor sandbox integration scenarios into the eval harness (#1161)

## [1.0.11] — 2026-10-30

- fix(statistics): export summarizeDistribution from the package root
- feat(statistics): summarizeDistribution + percentileNearestRank (consolidation home)
- chore(analyst): re-pin the implementation manifest on merged main
- feat(statistics,harness): two-sample Welch evidence + lifted sandbox assertion library
- docs(statistics): keep inference policy and exports readable (#1173)
- feat(statistics): own independent effect summaries and ROC area (#1171)
- refactor(reporting): share text table layout and simplify summaries (#1169)
- refactor(harness): retain unavailable verdicts through cleanup (#1168)
- refactor(harness): normalize compact named expectations (#1166)
- chore(release): 1.0.4 (#1165)
- refactor(harness): own resource acquisition and readiness cleanup (#1164)
- chore(release): 1.0.3 (#1163)
- chore(release): declare the existing deployment runner for workflow lint
- fix(release): bind bootstrap to the existing qualified action revision
- fix(release): use the qualified pnpm bootstrap in publication workflows
- Refactor sandbox integration scenarios into the eval harness (#1161)

## [1.0.10] — 2026-10-30

- chore(release): 1.0.9
- feat(statistics): summarizeDistribution + percentileNearestRank (consolidation home)
- chore(release): 1.0.8
- chore(analyst): re-pin the implementation manifest on merged main
- feat(statistics,harness): two-sample Welch evidence + lifted sandbox assertion library
- chore(release): 1.0.7 (#1172)
- docs(statistics): keep inference policy and exports readable (#1173)
- feat(statistics): own independent effect summaries and ROC area (#1171)
- chore(release): 1.0.6 (#1170)
- refactor(reporting): share text table layout and simplify summaries (#1169)
- refactor(harness): retain unavailable verdicts through cleanup (#1168)
- chore(release): 1.0.5 (#1167)
- refactor(harness): normalize compact named expectations (#1166)
- chore(release): 1.0.4 (#1165)
- refactor(harness): own resource acquisition and readiness cleanup (#1164)
- chore(release): 1.0.3 (#1163)
- chore(release): declare the existing deployment runner for workflow lint
- fix(release): bind bootstrap to the existing qualified action revision
- fix(release): use the qualified pnpm bootstrap in publication workflows
- Refactor sandbox integration scenarios into the eval harness (#1161)

## [1.0.9] — 2026-10-30

- feat(statistics): summarizeDistribution + percentileNearestRank (consolidation home)
- chore(release): 1.0.8
- chore(analyst): re-pin the implementation manifest on merged main
- feat(statistics,harness): two-sample Welch evidence + lifted sandbox assertion library
- chore(release): 1.0.7 (#1172)
- docs(statistics): keep inference policy and exports readable (#1173)
- feat(statistics): own independent effect summaries and ROC area (#1171)
- chore(release): 1.0.6 (#1170)
- refactor(reporting): share text table layout and simplify summaries (#1169)
- refactor(harness): retain unavailable verdicts through cleanup (#1168)
- chore(release): 1.0.5 (#1167)
- refactor(harness): normalize compact named expectations (#1166)
- chore(release): 1.0.4 (#1165)
- refactor(harness): own resource acquisition and readiness cleanup (#1164)
- chore(release): 1.0.3 (#1163)
- chore(release): declare the existing deployment runner for workflow lint
- fix(release): bind bootstrap to the existing qualified action revision
- fix(release): use the qualified pnpm bootstrap in publication workflows
- Refactor sandbox integration scenarios into the eval harness (#1161)

## [1.0.8] — 2026-10-30

- chore(analyst): re-pin the implementation manifest on merged main
- feat(statistics,harness): two-sample Welch evidence + lifted sandbox assertion library
- chore(release): 1.0.7 (#1172)
- docs(statistics): keep inference policy and exports readable (#1173)
- feat(statistics): own independent effect summaries and ROC area (#1171)
- chore(release): 1.0.6 (#1170)
- refactor(reporting): share text table layout and simplify summaries (#1169)
- refactor(harness): retain unavailable verdicts through cleanup (#1168)
- chore(release): 1.0.5 (#1167)
- refactor(harness): normalize compact named expectations (#1166)
- chore(release): 1.0.4 (#1165)
- refactor(harness): own resource acquisition and readiness cleanup (#1164)
- chore(release): 1.0.3 (#1163)
- chore(release): declare the existing deployment runner for workflow lint
- fix(release): bind bootstrap to the existing qualified action revision
- fix(release): use the qualified pnpm bootstrap in publication workflows
- Refactor sandbox integration scenarios into the eval harness (#1161)

## [1.0.7] — 2026-10-29

- feat(statistics): own independent effect summaries and ROC area (#1171)
- chore(release): 1.0.6 (#1170)
- refactor(reporting): share text table layout and simplify summaries (#1169)
- refactor(harness): retain unavailable verdicts through cleanup (#1168)
- chore(release): 1.0.5 (#1167)
- refactor(harness): normalize compact named expectations (#1166)
- chore(release): 1.0.4 (#1165)
- refactor(harness): own resource acquisition and readiness cleanup (#1164)
- chore(release): 1.0.3 (#1163)
- chore(release): declare the existing deployment runner for workflow lint
- fix(release): bind bootstrap to the existing qualified action revision
- fix(release): use the qualified pnpm bootstrap in publication workflows
- Refactor sandbox integration scenarios into the eval harness (#1161)

## [1.0.6] — 2026-10-29

- refactor(reporting): share text table layout and simplify summaries (#1169)
- refactor(harness): retain unavailable verdicts through cleanup (#1168)
- chore(release): 1.0.5 (#1167)
- refactor(harness): normalize compact named expectations (#1166)
- chore(release): 1.0.4 (#1165)
- refactor(harness): own resource acquisition and readiness cleanup (#1164)
- chore(release): 1.0.3 (#1163)
- chore(release): declare the existing deployment runner for workflow lint
- fix(release): bind bootstrap to the existing qualified action revision
- fix(release): use the qualified pnpm bootstrap in publication workflows
- Refactor sandbox integration scenarios into the eval harness (#1161)

## [1.0.5] — 2026-10-29

- refactor(harness): normalize compact named expectations (#1166)
- chore(release): 1.0.4 (#1165)
- refactor(harness): own resource acquisition and readiness cleanup (#1164)
- chore(release): 1.0.3 (#1163)
- chore(release): declare the existing deployment runner for workflow lint
- fix(release): bind bootstrap to the existing qualified action revision
- fix(release): use the qualified pnpm bootstrap in publication workflows
- Refactor sandbox integration scenarios into the eval harness (#1161)

## [1.0.4] — 2026-10-29

- refactor(harness): own resource acquisition and readiness cleanup (#1164)
- chore(release): 1.0.3 (#1163)
- chore(release): declare the existing deployment runner for workflow lint
- fix(release): bind bootstrap to the existing qualified action revision
- fix(release): use the qualified pnpm bootstrap in publication workflows
- Refactor sandbox integration scenarios into the eval harness (#1161)

## [1.0.3] — 2026-10-29

- chore(release): declare the existing deployment runner for workflow lint
- fix(release): bind bootstrap to the existing qualified action revision
- fix(release): use the qualified pnpm bootstrap in publication workflows
- Refactor sandbox integration scenarios into the eval harness (#1161)

## [1.0.2] — 2026-10-29

- Read archived Runtime bytes without changing logical run identity (#1159)
- fix(adopt-stack): set up pnpm with action-setup v6.1.0 so pnpm 12 callers install (#1158)
- fix(adopt-stack): plan and deliver on every manual run (#1157)
- chore(release): 1.0.1
- Refresh the live benchmark dependency identity after interface updates
- Preserve exact execution controls in evaluation-backed analysts
- ci(release): admit the release version before publishing (#1154)
- fix(adopt-stack): dedupe the lockfile after locking the planned versions (#1153)
- wip
- wip
- wip
- Lock per importer, keep npm ranges, deliver after 20 h
- Adopt compatible releases through the lockfile, once a day
- docs(readme): drop the unmeasured 30-second promise; link the no-change gate example (#1151)
- fix(adopt-stack): restart an updater-only proposal that no longer merges (#1147)
- fix(deps): adopt agent-interface 5.10.2 (#1150)
- fix(deps): adopt agent-interface 5.10.1 for the Zod advisory (#1149)
- feat(statistics): export meanConfidenceInterval and studentTCritical, a one-sample Student-t interval on the mean
- factory: Student t mean interval in agent eval
- feat(analyst): export the behavioral failure-class mapping, its load-time guard and pinBehavioralFailureClass
- factory: Failure mapping in agent eval
- fix(adopt-stack): an untracked file the gate wrote does not change the gated tree (#1145)
- refactor(trace): OTLP ids, encoding and decoding from agent-trace-contract (#1144)
- feat(redaction): publish shared detectors with safe substring ranges (#1139)
- chore(release): 1.0.0 (#1142)
- test(adopt-stack): explain a refusal by any peer whose latest is an excluded major; post-pin cases use a manifest with no 0.x peer
- test(adopt-stack): the live-registry plans hold across a package's first 1.0 release
- deps: repin the analyst benchmark's dependency-lock digest
- deps: lock agent-core 1.0.0, harness-sessions 1.0.1, agent-interface 5.8.1 and agent-trace-contract 2.2.0
- deps: floor agent-interface at 5.8.1 and agent-trace-contract at 2.2.0
- deps: agent-core ^1.0.0 and harness-sessions ^1.0.1
- chore(release): 0.223.0 (#1140)
- feat(storyboard): one tool classifier, classifyTool, shared by scenes and extractVisual
- refactor: use statistics mean helpers instead of private copies (#1137)
- fix(adopt-stack): restart a branch that outlived another's squash merge (#1136)
- fix(analyst): repin the benchmark dependency lock after the zod range (#1135)
- chore(release): 0.222.1 (#1134)
- fix(deps): depend on zod ^4.6.6 so consumers resolve one copy (#1133)
- chore(test): retire incomplete Runtime adoption snapshot
- fix(release): build public exports before integration tests
- chore(release): 0.222.0
- feat(campaign): share concurrency for measured scenario adapters
- fix(supervisor-run): staged play-check reward is stages passed, read from the SCORE line only (#1126)
- refactor(statistics): delete duplicate numeric summary helpers
- fix(rollout): import survives a damaged deliverables archive; named ids are not keys (#1125)
- feat(supervisor-run): rollouts importer for Discovery runs, harness sessions and gate receipts (#1124)
- feat(statistics): extend series summaries with nearest-rank evidence
- test(rollout): isolate bundle permission probe from runner identity
- fix(rollout): license class is provenance and an opt-in filter, not a default exclusion (#1121)
- fix(rollout): allow nonroot images to read the base bundle
- feat(rollout): license class on rollout lines and whole-row privacy drop in rollout-release (#1119)
- test(rollout): inherit configured identity for Git fixtures
- test(rollout): capture empty tool definitions at the ledger boundary
- feat(rollout): write verified episodes as Harbor tasks
- feat(rollout): project captured policy steps into Tinker data
- adopt-stack: delete the adoption branch when its squash merge lands (#1115)
- chore(deps)!: require Python 3.11 for patched locks and refresh dependencies
- feat(rollout): read retained Codex sessions through the shared reader
- chore(release): 0.221.8
- test(adopt): retain failed browser child outcomes
- docs: leave changelog preparation to the release workflow
- chore(release): 0.221.7
- feat(multishot): conversation legs report the USD they spent
- chore(release): 0.221.6
- docs(traces): bound the incomplete usage coverage claim
- feat: own judge-panel calibration, multishot conversation legs and served-panel identity
- test(traces): typecheck OTLP usage integration proof
- fix(traces): retain incomplete OTLP token usage
- chore(release): 0.221.5
- ci: retain private adopter failure evidence (#1106)
- test(process): isolate process-tree fixture environment
- fix(adopt): invoke each resolved Playwright CLI (#1096)
- test(systemone): close disposable provider connections
- chore(release): 0.221.4
- test(adoption): inherit the maintained integration deadline
- fix(adoption): scope guard allowance to disposable Git fixtures
- fix(analyst): carry root-cause target into failure-mode rubric
- ci: check locally and in publication paths
- test(adopt): give real-git fixtures their own commit identity (#1101)
- chore(release): 0.221.3 (#1099)
- fix(analyst): repin the benchmark implementation digest after #1097 (#1098)
- fix(trace-analyst): build OTLP stores from bytes, not one joined string
- fix(adopt): prepare caller-locked Chromium before gates
- test(adopt): retain admitted identity in real Git fixtures
- fix(adopt): retain the sparse caller entrypoint
- fix(adopt): settle pushed proposal reads against remote refs
- chore(release): 0.221.2
- Return plain analyst findings from decision replay
- chore(release): 0.221.1 (#1091)
- fix(deps): pin zod 4.6.6 (GHSA-mrhx-c7xc-m3w5) (#1088)
- Give the disposable adoption fixture its own Git author
- Fix real adoption drift fixture under the declared package manager
- Capture supporting trace events in the original native decision
- test: inherit the integration default for behavioral questions
- test: set the integration default from the observed loaded tail
- chore(release): 0.221.0
- test: own the measured integration deadline in Vitest config
- test: await observed integration completion across tool paths
- feat: preserve finding composition and assigned arm populations
- test: await decision-point HTTP and ledger completion
- test: await durable readiness in filesystem integration cases
- test(process): wait for argv child readiness before abort
- feat(analyst): add bounded calibrated trace question observations
- fix(analyst): reject surrounding whitespace in caller gold ids
- test(analyst): reproduce whitespace source-id bypass
- test(optimizer): retire fake CLI metering harness
- test(analyst): isolate recorded gold admission scenarios
- fix(systemone): validate decision boundaries before routing
- ci: pin the eval publication dispatcher body
- fix(analyst): reserve excluded source ids across caller gold
- fix(analyst): validate root provenance before gold admission
- fix(analyst): preserve actor boundaries in AgentRx calibration gold
- Preserve manual drafts observed while recording failed adoption (#1076)
- Recover updater-owned failure drafts while preserving manual holds (#1075)
- feat(systemone): persist calibrated decision points and outcomes
- ci: move eval verification and Python publishing to owned runners
- chore(deps): bump opentelemetry-api in /clients/python (#1068)
- fix(adopt): quote optional workflow flags
- fix(adopt): preserve shallow history and caller-owned dependency references
- fix(adopt): reconcile effective workspace pins and preserve proposal history

## [1.0.1] — 2026-10-28

- Refresh the live benchmark dependency identity after interface updates
- Preserve exact execution controls in evaluation-backed analysts
- ci(release): admit the release version before publishing (#1154)
- fix(adopt-stack): dedupe the lockfile after locking the planned versions (#1153)
- wip
- wip
- wip
- Lock per importer, keep npm ranges, deliver after 20 h
- Adopt compatible releases through the lockfile, once a day
- docs(readme): drop the unmeasured 30-second promise; link the no-change gate example (#1151)
- fix(adopt-stack): restart an updater-only proposal that no longer merges (#1147)
- fix(deps): adopt agent-interface 5.10.2 (#1150)
- fix(deps): adopt agent-interface 5.10.1 for the Zod advisory (#1149)
- feat(statistics): export meanConfidenceInterval and studentTCritical, a one-sample Student-t interval on the mean
- factory: Student t mean interval in agent eval
- feat(analyst): export the behavioral failure-class mapping, its load-time guard and pinBehavioralFailureClass
- factory: Failure mapping in agent eval
- fix(adopt-stack): an untracked file the gate wrote does not change the gated tree (#1145)
- refactor(trace): OTLP ids, encoding and decoding from agent-trace-contract (#1144)
- feat(redaction): publish shared detectors with safe substring ranges (#1139)
- chore(release): 1.0.0 (#1142)
- test(adopt-stack): explain a refusal by any peer whose latest is an excluded major; post-pin cases use a manifest with no 0.x peer
- test(adopt-stack): the live-registry plans hold across a package's first 1.0 release
- deps: repin the analyst benchmark's dependency-lock digest
- deps: lock agent-core 1.0.0, harness-sessions 1.0.1, agent-interface 5.8.1 and agent-trace-contract 2.2.0
- deps: floor agent-interface at 5.8.1 and agent-trace-contract at 2.2.0
- deps: agent-core ^1.0.0 and harness-sessions ^1.0.1
- chore(release): 0.223.0 (#1140)
- feat(storyboard): one tool classifier, classifyTool, shared by scenes and extractVisual
- refactor: use statistics mean helpers instead of private copies (#1137)
- fix(adopt-stack): restart a branch that outlived another's squash merge (#1136)
- fix(analyst): repin the benchmark dependency lock after the zod range (#1135)
- chore(release): 0.222.1 (#1134)
- fix(deps): depend on zod ^4.6.6 so consumers resolve one copy (#1133)
- chore(test): retire incomplete Runtime adoption snapshot
- fix(release): build public exports before integration tests
- chore(release): 0.222.0
- feat(campaign): share concurrency for measured scenario adapters
- fix(supervisor-run): staged play-check reward is stages passed, read from the SCORE line only (#1126)
- refactor(statistics): delete duplicate numeric summary helpers
- fix(rollout): import survives a damaged deliverables archive; named ids are not keys (#1125)
- feat(supervisor-run): rollouts importer for Discovery runs, harness sessions and gate receipts (#1124)
- feat(statistics): extend series summaries with nearest-rank evidence
- test(rollout): isolate bundle permission probe from runner identity
- fix(rollout): license class is provenance and an opt-in filter, not a default exclusion (#1121)
- fix(rollout): allow nonroot images to read the base bundle
- feat(rollout): license class on rollout lines and whole-row privacy drop in rollout-release (#1119)
- test(rollout): inherit configured identity for Git fixtures
- test(rollout): capture empty tool definitions at the ledger boundary
- feat(rollout): write verified episodes as Harbor tasks
- feat(rollout): project captured policy steps into Tinker data
- adopt-stack: delete the adoption branch when its squash merge lands (#1115)
- chore(deps)!: require Python 3.11 for patched locks and refresh dependencies
- feat(rollout): read retained Codex sessions through the shared reader
- chore(release): 0.221.8
- test(adopt): retain failed browser child outcomes
- docs: leave changelog preparation to the release workflow
- chore(release): 0.221.7
- feat(multishot): conversation legs report the USD they spent
- chore(release): 0.221.6
- docs(traces): bound the incomplete usage coverage claim
- feat: own judge-panel calibration, multishot conversation legs and served-panel identity
- test(traces): typecheck OTLP usage integration proof
- fix(traces): retain incomplete OTLP token usage
- chore(release): 0.221.5
- ci: retain private adopter failure evidence (#1106)
- test(process): isolate process-tree fixture environment
- fix(adopt): invoke each resolved Playwright CLI (#1096)
- test(systemone): close disposable provider connections
- chore(release): 0.221.4
- test(adoption): inherit the maintained integration deadline
- fix(adoption): scope guard allowance to disposable Git fixtures
- fix(analyst): carry root-cause target into failure-mode rubric
- ci: check locally and in publication paths
- test(adopt): give real-git fixtures their own commit identity (#1101)
- chore(release): 0.221.3 (#1099)
- fix(analyst): repin the benchmark implementation digest after #1097 (#1098)
- fix(trace-analyst): build OTLP stores from bytes, not one joined string
- fix(adopt): prepare caller-locked Chromium before gates
- test(adopt): retain admitted identity in real Git fixtures
- fix(adopt): retain the sparse caller entrypoint
- fix(adopt): settle pushed proposal reads against remote refs
- chore(release): 0.221.2
- Return plain analyst findings from decision replay
- chore(release): 0.221.1 (#1091)
- fix(deps): pin zod 4.6.6 (GHSA-mrhx-c7xc-m3w5) (#1088)
- Give the disposable adoption fixture its own Git author
- Fix real adoption drift fixture under the declared package manager
- Capture supporting trace events in the original native decision
- test: inherit the integration default for behavioral questions
- test: set the integration default from the observed loaded tail
- chore(release): 0.221.0
- test: own the measured integration deadline in Vitest config
- test: await observed integration completion across tool paths
- feat: preserve finding composition and assigned arm populations
- test: await decision-point HTTP and ledger completion
- test: await durable readiness in filesystem integration cases
- test(process): wait for argv child readiness before abort
- feat(analyst): add bounded calibrated trace question observations
- fix(analyst): reject surrounding whitespace in caller gold ids
- test(analyst): reproduce whitespace source-id bypass
- test(optimizer): retire fake CLI metering harness
- test(analyst): isolate recorded gold admission scenarios
- fix(systemone): validate decision boundaries before routing
- ci: pin the eval publication dispatcher body
- fix(analyst): reserve excluded source ids across caller gold
- fix(analyst): validate root provenance before gold admission
- fix(analyst): preserve actor boundaries in AgentRx calibration gold
- Preserve manual drafts observed while recording failed adoption (#1076)
- Recover updater-owned failure drafts while preserving manual holds (#1075)
- feat(systemone): persist calibrated decision points and outcomes
- ci: move eval verification and Python publishing to owned runners
- chore(deps): bump opentelemetry-api in /clients/python (#1068)
- fix(adopt): quote optional workflow flags
- fix(adopt): preserve shallow history and caller-owned dependency references
- fix(adopt): reconcile effective workspace pins and preserve proposal history

## [1.0.0] — 2026-10-26

**1.0.0 ships the 0.223.0 API unchanged.** From here a breaking change is a major release, and a caret range (`^1.0.0`) takes every later compatible release, so a consumer no longer needs a release of its own for each minor of this package. The dependencies move onto the 1.0 releases of agent-core and harness-sessions. The commits below are everything since the v0.220.2 tag.

- test(adopt-stack): explain a refusal by any peer whose latest is an excluded major; post-pin cases use a manifest with no 0.x peer
- test(adopt-stack): the live-registry plans hold across a package's first 1.0 release
- deps: repin the analyst benchmark's dependency-lock digest
- deps: lock agent-core 1.0.0, harness-sessions 1.0.1, agent-interface 5.8.1 and agent-trace-contract 2.2.0
- deps: floor agent-interface at 5.8.1 and agent-trace-contract at 2.2.0
- deps: agent-core ^1.0.0 and harness-sessions ^1.0.1
- chore(release): 0.223.0 (#1140)
- feat(storyboard): one tool classifier, classifyTool, shared by scenes and extractVisual
- refactor: use statistics mean helpers instead of private copies (#1137)
- fix(adopt-stack): restart a branch that outlived another's squash merge (#1136)
- fix(analyst): repin the benchmark dependency lock after the zod range (#1135)
- chore(release): 0.222.1 (#1134)
- fix(deps): depend on zod ^4.6.6 so consumers resolve one copy (#1133)
- chore(test): retire incomplete Runtime adoption snapshot
- fix(release): build public exports before integration tests
- chore(release): 0.222.0
- feat(campaign): share concurrency for measured scenario adapters
- fix(supervisor-run): staged play-check reward is stages passed, read from the SCORE line only (#1126)
- refactor(statistics): delete duplicate numeric summary helpers
- fix(rollout): import survives a damaged deliverables archive; named ids are not keys (#1125)
- feat(supervisor-run): rollouts importer for Discovery runs, harness sessions and gate receipts (#1124)
- feat(statistics): extend series summaries with nearest-rank evidence
- test(rollout): isolate bundle permission probe from runner identity
- fix(rollout): license class is provenance and an opt-in filter, not a default exclusion (#1121)
- fix(rollout): allow nonroot images to read the base bundle
- feat(rollout): license class on rollout lines and whole-row privacy drop in rollout-release (#1119)
- test(rollout): inherit configured identity for Git fixtures
- test(rollout): capture empty tool definitions at the ledger boundary
- feat(rollout): write verified episodes as Harbor tasks
- feat(rollout): project captured policy steps into Tinker data
- adopt-stack: delete the adoption branch when its squash merge lands (#1115)
- chore(deps)!: require Python 3.11 for patched locks and refresh dependencies
- feat(rollout): read retained Codex sessions through the shared reader
- chore(release): 0.221.8
- test(adopt): retain failed browser child outcomes
- docs: leave changelog preparation to the release workflow
- chore(release): 0.221.7
- feat(multishot): conversation legs report the USD they spent
- chore(release): 0.221.6
- docs(traces): bound the incomplete usage coverage claim
- feat: own judge-panel calibration, multishot conversation legs and served-panel identity
- test(traces): typecheck OTLP usage integration proof
- fix(traces): retain incomplete OTLP token usage
- chore(release): 0.221.5
- ci: retain private adopter failure evidence (#1106)
- test(process): isolate process-tree fixture environment
- fix(adopt): invoke each resolved Playwright CLI (#1096)
- test(systemone): close disposable provider connections
- chore(release): 0.221.4
- test(adoption): inherit the maintained integration deadline
- fix(adoption): scope guard allowance to disposable Git fixtures
- fix(analyst): carry root-cause target into failure-mode rubric
- ci: check locally and in publication paths
- test(adopt): give real-git fixtures their own commit identity (#1101)
- chore(release): 0.221.3 (#1099)
- fix(analyst): repin the benchmark implementation digest after #1097 (#1098)
- fix(trace-analyst): build OTLP stores from bytes, not one joined string
- fix(adopt): prepare caller-locked Chromium before gates
- test(adopt): retain admitted identity in real Git fixtures
- fix(adopt): retain the sparse caller entrypoint
- fix(adopt): settle pushed proposal reads against remote refs
- chore(release): 0.221.2
- Return plain analyst findings from decision replay
- chore(release): 0.221.1 (#1091)
- fix(deps): pin zod 4.6.6 (GHSA-mrhx-c7xc-m3w5) (#1088)
- Give the disposable adoption fixture its own Git author
- Fix real adoption drift fixture under the declared package manager
- Capture supporting trace events in the original native decision
- test: inherit the integration default for behavioral questions
- test: set the integration default from the observed loaded tail
- chore(release): 0.221.0
- test: own the measured integration deadline in Vitest config
- test: await observed integration completion across tool paths
- feat: preserve finding composition and assigned arm populations
- test: await decision-point HTTP and ledger completion
- test: await durable readiness in filesystem integration cases
- test(process): wait for argv child readiness before abort
- feat(analyst): add bounded calibrated trace question observations
- fix(analyst): reject surrounding whitespace in caller gold ids
- test(analyst): reproduce whitespace source-id bypass
- test(optimizer): retire fake CLI metering harness
- test(analyst): isolate recorded gold admission scenarios
- fix(systemone): validate decision boundaries before routing
- ci: pin the eval publication dispatcher body
- fix(analyst): reserve excluded source ids across caller gold
- fix(analyst): validate root provenance before gold admission
- fix(analyst): preserve actor boundaries in AgentRx calibration gold
- Preserve manual drafts observed while recording failed adoption (#1076)
- Recover updater-owned failure drafts while preserving manual holds (#1075)
- feat(systemone): persist calibrated decision points and outcomes
- ci: move eval verification and Python publishing to owned runners
- chore(deps): bump opentelemetry-api in /clients/python (#1068)
- fix(adopt): quote optional workflow flags
- fix(adopt): preserve shallow history and caller-owned dependency references
- fix(adopt): reconcile effective workspace pins and preserve proposal history

## [0.223.0] — 2026-10-26

- feat(storyboard): one tool classifier, classifyTool, shared by scenes and extractVisual
- refactor: use statistics mean helpers instead of private copies (#1137)
- fix(adopt-stack): restart a branch that outlived another's squash merge (#1136)
- fix(analyst): repin the benchmark dependency lock after the zod range (#1135)
- chore(release): 0.222.1 (#1134)
- fix(deps): depend on zod ^4.6.6 so consumers resolve one copy (#1133)
- chore(test): retire incomplete Runtime adoption snapshot
- fix(release): build public exports before integration tests
- chore(release): 0.222.0
- feat(campaign): share concurrency for measured scenario adapters
- fix(supervisor-run): staged play-check reward is stages passed, read from the SCORE line only (#1126)
- refactor(statistics): delete duplicate numeric summary helpers
- fix(rollout): import survives a damaged deliverables archive; named ids are not keys (#1125)
- feat(supervisor-run): rollouts importer for Discovery runs, harness sessions and gate receipts (#1124)
- feat(statistics): extend series summaries with nearest-rank evidence
- test(rollout): isolate bundle permission probe from runner identity
- fix(rollout): license class is provenance and an opt-in filter, not a default exclusion (#1121)
- fix(rollout): allow nonroot images to read the base bundle
- feat(rollout): license class on rollout lines and whole-row privacy drop in rollout-release (#1119)
- test(rollout): inherit configured identity for Git fixtures
- test(rollout): capture empty tool definitions at the ledger boundary
- feat(rollout): write verified episodes as Harbor tasks
- feat(rollout): project captured policy steps into Tinker data
- adopt-stack: delete the adoption branch when its squash merge lands (#1115)
- chore(deps)!: require Python 3.11 for patched locks and refresh dependencies
- feat(rollout): read retained Codex sessions through the shared reader
- chore(release): 0.221.8
- test(adopt): retain failed browser child outcomes
- docs: leave changelog preparation to the release workflow
- chore(release): 0.221.7
- feat(multishot): conversation legs report the USD they spent
- chore(release): 0.221.6
- docs(traces): bound the incomplete usage coverage claim
- feat: own judge-panel calibration, multishot conversation legs and served-panel identity
- test(traces): typecheck OTLP usage integration proof
- fix(traces): retain incomplete OTLP token usage
- chore(release): 0.221.5
- ci: retain private adopter failure evidence (#1106)
- test(process): isolate process-tree fixture environment
- fix(adopt): invoke each resolved Playwright CLI (#1096)
- test(systemone): close disposable provider connections
- chore(release): 0.221.4
- test(adoption): inherit the maintained integration deadline
- fix(adoption): scope guard allowance to disposable Git fixtures
- fix(analyst): carry root-cause target into failure-mode rubric
- ci: check locally and in publication paths
- test(adopt): give real-git fixtures their own commit identity (#1101)
- chore(release): 0.221.3 (#1099)
- fix(analyst): repin the benchmark implementation digest after #1097 (#1098)
- fix(trace-analyst): build OTLP stores from bytes, not one joined string
- fix(adopt): prepare caller-locked Chromium before gates
- test(adopt): retain admitted identity in real Git fixtures
- fix(adopt): retain the sparse caller entrypoint
- fix(adopt): settle pushed proposal reads against remote refs
- chore(release): 0.221.2
- Return plain analyst findings from decision replay
- chore(release): 0.221.1 (#1091)
- fix(deps): pin zod 4.6.6 (GHSA-mrhx-c7xc-m3w5) (#1088)
- Give the disposable adoption fixture its own Git author
- Fix real adoption drift fixture under the declared package manager
- Capture supporting trace events in the original native decision
- test: inherit the integration default for behavioral questions
- test: set the integration default from the observed loaded tail
- chore(release): 0.221.0
- test: own the measured integration deadline in Vitest config
- test: await observed integration completion across tool paths
- feat: preserve finding composition and assigned arm populations
- test: await decision-point HTTP and ledger completion
- test: await durable readiness in filesystem integration cases
- test(process): wait for argv child readiness before abort
- feat(analyst): add bounded calibrated trace question observations
- fix(analyst): reject surrounding whitespace in caller gold ids
- test(analyst): reproduce whitespace source-id bypass
- test(optimizer): retire fake CLI metering harness
- test(analyst): isolate recorded gold admission scenarios
- fix(systemone): validate decision boundaries before routing
- ci: pin the eval publication dispatcher body
- fix(analyst): reserve excluded source ids across caller gold
- fix(analyst): validate root provenance before gold admission
- fix(analyst): preserve actor boundaries in AgentRx calibration gold
- Preserve manual drafts observed while recording failed adoption (#1076)
- Recover updater-owned failure drafts while preserving manual holds (#1075)
- feat(systemone): persist calibrated decision points and outcomes
- ci: move eval verification and Python publishing to owned runners
- chore(deps): bump opentelemetry-api in /clients/python (#1068)
- fix(adopt): quote optional workflow flags
- fix(adopt): preserve shallow history and caller-owned dependency references
- fix(adopt): reconcile effective workspace pins and preserve proposal history

## [0.222.1] — 2026-10-26

- fix(deps): depend on zod ^4.6.6 so consumers resolve one copy (#1133)
- chore(test): retire incomplete Runtime adoption snapshot
- fix(release): build public exports before integration tests
- chore(release): 0.222.0
- feat(campaign): share concurrency for measured scenario adapters
- fix(supervisor-run): staged play-check reward is stages passed, read from the SCORE line only (#1126)
- refactor(statistics): delete duplicate numeric summary helpers
- fix(rollout): import survives a damaged deliverables archive; named ids are not keys (#1125)
- feat(supervisor-run): rollouts importer for Discovery runs, harness sessions and gate receipts (#1124)
- feat(statistics): extend series summaries with nearest-rank evidence
- test(rollout): isolate bundle permission probe from runner identity
- fix(rollout): license class is provenance and an opt-in filter, not a default exclusion (#1121)
- fix(rollout): allow nonroot images to read the base bundle
- feat(rollout): license class on rollout lines and whole-row privacy drop in rollout-release (#1119)
- test(rollout): inherit configured identity for Git fixtures
- test(rollout): capture empty tool definitions at the ledger boundary
- feat(rollout): write verified episodes as Harbor tasks
- feat(rollout): project captured policy steps into Tinker data
- adopt-stack: delete the adoption branch when its squash merge lands (#1115)
- chore(deps)!: require Python 3.11 for patched locks and refresh dependencies
- feat(rollout): read retained Codex sessions through the shared reader
- chore(release): 0.221.8
- test(adopt): retain failed browser child outcomes
- docs: leave changelog preparation to the release workflow
- chore(release): 0.221.7
- feat(multishot): conversation legs report the USD they spent
- chore(release): 0.221.6
- docs(traces): bound the incomplete usage coverage claim
- feat: own judge-panel calibration, multishot conversation legs and served-panel identity
- test(traces): typecheck OTLP usage integration proof
- fix(traces): retain incomplete OTLP token usage
- chore(release): 0.221.5
- ci: retain private adopter failure evidence (#1106)
- test(process): isolate process-tree fixture environment
- fix(adopt): invoke each resolved Playwright CLI (#1096)
- test(systemone): close disposable provider connections
- chore(release): 0.221.4
- test(adoption): inherit the maintained integration deadline
- fix(adoption): scope guard allowance to disposable Git fixtures
- fix(analyst): carry root-cause target into failure-mode rubric
- ci: check locally and in publication paths
- test(adopt): give real-git fixtures their own commit identity (#1101)
- chore(release): 0.221.3 (#1099)
- fix(analyst): repin the benchmark implementation digest after #1097 (#1098)
- fix(trace-analyst): build OTLP stores from bytes, not one joined string
- fix(adopt): prepare caller-locked Chromium before gates
- test(adopt): retain admitted identity in real Git fixtures
- fix(adopt): retain the sparse caller entrypoint
- fix(adopt): settle pushed proposal reads against remote refs
- chore(release): 0.221.2
- Return plain analyst findings from decision replay
- chore(release): 0.221.1 (#1091)
- fix(deps): pin zod 4.6.6 (GHSA-mrhx-c7xc-m3w5) (#1088)
- Give the disposable adoption fixture its own Git author
- Fix real adoption drift fixture under the declared package manager
- Capture supporting trace events in the original native decision
- test: inherit the integration default for behavioral questions
- test: set the integration default from the observed loaded tail
- chore(release): 0.221.0
- test: own the measured integration deadline in Vitest config
- test: await observed integration completion across tool paths
- feat: preserve finding composition and assigned arm populations
- test: await decision-point HTTP and ledger completion
- test: await durable readiness in filesystem integration cases
- test(process): wait for argv child readiness before abort
- feat(analyst): add bounded calibrated trace question observations
- fix(analyst): reject surrounding whitespace in caller gold ids
- test(analyst): reproduce whitespace source-id bypass
- test(optimizer): retire fake CLI metering harness
- test(analyst): isolate recorded gold admission scenarios
- fix(systemone): validate decision boundaries before routing
- ci: pin the eval publication dispatcher body
- fix(analyst): reserve excluded source ids across caller gold
- fix(analyst): validate root provenance before gold admission
- fix(analyst): preserve actor boundaries in AgentRx calibration gold
- Preserve manual drafts observed while recording failed adoption (#1076)
- Recover updater-owned failure drafts while preserving manual holds (#1075)
- feat(systemone): persist calibrated decision points and outcomes
- ci: move eval verification and Python publishing to owned runners
- chore(deps): bump opentelemetry-api in /clients/python (#1068)
- fix(adopt): quote optional workflow flags
- fix(adopt): preserve shallow history and caller-owned dependency references
- fix(adopt): reconcile effective workspace pins and preserve proposal history

## [0.222.0] — 2026-10-26

- feat(campaign): share concurrency for measured scenario adapters
- fix(supervisor-run): staged play-check reward is stages passed, read from the SCORE line only (#1126)
- refactor(statistics): delete duplicate numeric summary helpers
- fix(rollout): import survives a damaged deliverables archive; named ids are not keys (#1125)
- feat(supervisor-run): rollouts importer for Discovery runs, harness sessions and gate receipts (#1124)
- feat(statistics): extend series summaries with nearest-rank evidence
- test(rollout): isolate bundle permission probe from runner identity
- fix(rollout): license class is provenance and an opt-in filter, not a default exclusion (#1121)
- fix(rollout): allow nonroot images to read the base bundle
- feat(rollout): license class on rollout lines and whole-row privacy drop in rollout-release (#1119)
- test(rollout): inherit configured identity for Git fixtures
- test(rollout): capture empty tool definitions at the ledger boundary
- feat(rollout): write verified episodes as Harbor tasks
- feat(rollout): project captured policy steps into Tinker data
- adopt-stack: delete the adoption branch when its squash merge lands (#1115)
- chore(deps)!: require Python 3.11 for patched locks and refresh dependencies
- feat(rollout): read retained Codex sessions through the shared reader
- chore(release): 0.221.8
- test(adopt): retain failed browser child outcomes
- docs: leave changelog preparation to the release workflow
- chore(release): 0.221.7
- feat(multishot): conversation legs report the USD they spent
- chore(release): 0.221.6
- docs(traces): bound the incomplete usage coverage claim
- feat: own judge-panel calibration, multishot conversation legs and served-panel identity
- test(traces): typecheck OTLP usage integration proof
- fix(traces): retain incomplete OTLP token usage
- chore(release): 0.221.5
- ci: retain private adopter failure evidence (#1106)
- test(process): isolate process-tree fixture environment
- fix(adopt): invoke each resolved Playwright CLI (#1096)
- test(systemone): close disposable provider connections
- chore(release): 0.221.4
- test(adoption): inherit the maintained integration deadline
- fix(adoption): scope guard allowance to disposable Git fixtures
- fix(analyst): carry root-cause target into failure-mode rubric
- ci: check locally and in publication paths
- test(adopt): give real-git fixtures their own commit identity (#1101)
- chore(release): 0.221.3 (#1099)
- fix(analyst): repin the benchmark implementation digest after #1097 (#1098)
- fix(trace-analyst): build OTLP stores from bytes, not one joined string
- fix(adopt): prepare caller-locked Chromium before gates
- test(adopt): retain admitted identity in real Git fixtures
- fix(adopt): retain the sparse caller entrypoint
- fix(adopt): settle pushed proposal reads against remote refs
- chore(release): 0.221.2
- Return plain analyst findings from decision replay
- chore(release): 0.221.1 (#1091)
- fix(deps): pin zod 4.6.6 (GHSA-mrhx-c7xc-m3w5) (#1088)
- Give the disposable adoption fixture its own Git author
- Fix real adoption drift fixture under the declared package manager
- Capture supporting trace events in the original native decision
- test: inherit the integration default for behavioral questions
- test: set the integration default from the observed loaded tail
- chore(release): 0.221.0
- test: own the measured integration deadline in Vitest config
- test: await observed integration completion across tool paths
- feat: preserve finding composition and assigned arm populations
- test: await decision-point HTTP and ledger completion
- test: await durable readiness in filesystem integration cases
- test(process): wait for argv child readiness before abort
- feat(analyst): add bounded calibrated trace question observations
- fix(analyst): reject surrounding whitespace in caller gold ids
- test(analyst): reproduce whitespace source-id bypass
- test(optimizer): retire fake CLI metering harness
- test(analyst): isolate recorded gold admission scenarios
- fix(systemone): validate decision boundaries before routing
- ci: pin the eval publication dispatcher body
- fix(analyst): reserve excluded source ids across caller gold
- fix(analyst): validate root provenance before gold admission
- fix(analyst): preserve actor boundaries in AgentRx calibration gold
- Preserve manual drafts observed while recording failed adoption (#1076)
- Recover updater-owned failure drafts while preserving manual holds (#1075)
- feat(systemone): persist calibrated decision points and outcomes
- ci: move eval verification and Python publishing to owned runners
- chore(deps): bump opentelemetry-api in /clients/python (#1068)
- fix(adopt): quote optional workflow flags
- fix(adopt): preserve shallow history and caller-owned dependency references
- fix(adopt): reconcile effective workspace pins and preserve proposal history

## [0.221.8] — 2026-10-25

- test(adopt): retain failed browser child outcomes
- docs: leave changelog preparation to the release workflow
- chore(release): 0.221.7
- feat(multishot): conversation legs report the USD they spent
- chore(release): 0.221.6
- docs(traces): bound the incomplete usage coverage claim
- feat: own judge-panel calibration, multishot conversation legs and served-panel identity
- test(traces): typecheck OTLP usage integration proof
- fix(traces): retain incomplete OTLP token usage
- chore(release): 0.221.5
- ci: retain private adopter failure evidence (#1106)
- test(process): isolate process-tree fixture environment
- fix(adopt): invoke each resolved Playwright CLI (#1096)
- test(systemone): close disposable provider connections
- chore(release): 0.221.4
- test(adoption): inherit the maintained integration deadline
- fix(adoption): scope guard allowance to disposable Git fixtures
- fix(analyst): carry root-cause target into failure-mode rubric
- ci: check locally and in publication paths
- test(adopt): give real-git fixtures their own commit identity (#1101)
- chore(release): 0.221.3 (#1099)
- fix(analyst): repin the benchmark implementation digest after #1097 (#1098)
- fix(trace-analyst): build OTLP stores from bytes, not one joined string
- fix(adopt): prepare caller-locked Chromium before gates
- test(adopt): retain admitted identity in real Git fixtures
- fix(adopt): retain the sparse caller entrypoint
- fix(adopt): settle pushed proposal reads against remote refs
- chore(release): 0.221.2
- Return plain analyst findings from decision replay
- chore(release): 0.221.1 (#1091)
- fix(deps): pin zod 4.6.6 (GHSA-mrhx-c7xc-m3w5) (#1088)
- Give the disposable adoption fixture its own Git author
- Fix real adoption drift fixture under the declared package manager
- Capture supporting trace events in the original native decision
- test: inherit the integration default for behavioral questions
- test: set the integration default from the observed loaded tail
- chore(release): 0.221.0
- test: own the measured integration deadline in Vitest config
- test: await observed integration completion across tool paths
- feat: preserve finding composition and assigned arm populations
- test: await decision-point HTTP and ledger completion
- test: await durable readiness in filesystem integration cases
- test(process): wait for argv child readiness before abort
- feat(analyst): add bounded calibrated trace question observations
- fix(analyst): reject surrounding whitespace in caller gold ids
- test(analyst): reproduce whitespace source-id bypass
- test(optimizer): retire fake CLI metering harness
- test(analyst): isolate recorded gold admission scenarios
- fix(systemone): validate decision boundaries before routing
- ci: pin the eval publication dispatcher body
- fix(analyst): reserve excluded source ids across caller gold
- fix(analyst): validate root provenance before gold admission
- fix(analyst): preserve actor boundaries in AgentRx calibration gold
- Preserve manual drafts observed while recording failed adoption (#1076)
- Recover updater-owned failure drafts while preserving manual holds (#1075)
- feat(systemone): persist calibrated decision points and outcomes
- ci: move eval verification and Python publishing to owned runners
- chore(deps): bump opentelemetry-api in /clients/python (#1068)
- fix(adopt): quote optional workflow flags
- fix(adopt): preserve shallow history and caller-owned dependency references
- fix(adopt): reconcile effective workspace pins and preserve proposal history

## [0.221.7] — 2026-10-25

- feat(multishot): conversation legs report the USD they spent
- chore(release): 0.221.6
- feat: own judge-panel calibration, multishot conversation legs and served-panel identity
- chore(release): 0.221.5
- ci: retain private adopter failure evidence (#1106)
- test(process): isolate process-tree fixture environment
- fix(adopt): invoke each resolved Playwright CLI (#1096)
- test(systemone): close disposable provider connections
- chore(release): 0.221.4
- test(adoption): inherit the maintained integration deadline
- fix(adoption): scope guard allowance to disposable Git fixtures
- fix(analyst): carry root-cause target into failure-mode rubric
- ci: check locally and in publication paths
- test(adopt): give real-git fixtures their own commit identity (#1101)
- chore(release): 0.221.3 (#1099)
- fix(analyst): repin the benchmark implementation digest after #1097 (#1098)
- fix(trace-analyst): build OTLP stores from bytes, not one joined string
- fix(adopt): prepare caller-locked Chromium before gates
- test(adopt): retain admitted identity in real Git fixtures
- fix(adopt): retain the sparse caller entrypoint
- fix(adopt): settle pushed proposal reads against remote refs
- chore(release): 0.221.2
- Return plain analyst findings from decision replay
- chore(release): 0.221.1 (#1091)
- fix(deps): pin zod 4.6.6 (GHSA-mrhx-c7xc-m3w5) (#1088)
- Give the disposable adoption fixture its own Git author
- Fix real adoption drift fixture under the declared package manager
- Capture supporting trace events in the original native decision
- test: inherit the integration default for behavioral questions
- test: set the integration default from the observed loaded tail
- chore(release): 0.221.0
- test: own the measured integration deadline in Vitest config
- test: await observed integration completion across tool paths
- feat: preserve finding composition and assigned arm populations
- test: await decision-point HTTP and ledger completion
- test: await durable readiness in filesystem integration cases
- test(process): wait for argv child readiness before abort
- feat(analyst): add bounded calibrated trace question observations
- fix(analyst): reject surrounding whitespace in caller gold ids
- test(analyst): reproduce whitespace source-id bypass
- test(optimizer): retire fake CLI metering harness
- test(analyst): isolate recorded gold admission scenarios
- fix(systemone): validate decision boundaries before routing
- ci: pin the eval publication dispatcher body
- fix(analyst): reserve excluded source ids across caller gold
- fix(analyst): validate root provenance before gold admission
- fix(analyst): preserve actor boundaries in AgentRx calibration gold
- Preserve manual drafts observed while recording failed adoption (#1076)
- Recover updater-owned failure drafts while preserving manual holds (#1075)
- feat(systemone): persist calibrated decision points and outcomes
- ci: move eval verification and Python publishing to owned runners
- chore(deps): bump opentelemetry-api in /clients/python (#1068)
- fix(adopt): quote optional workflow flags
- fix(adopt): preserve shallow history and caller-owned dependency references
- fix(adopt): reconcile effective workspace pins and preserve proposal history

## [0.221.6] — 2026-10-25

- feat: own judge-panel calibration, multishot conversation legs and served-panel identity
- chore(release): 0.221.5
- ci: retain private adopter failure evidence (#1106)
- test(process): isolate process-tree fixture environment
- fix(adopt): invoke each resolved Playwright CLI (#1096)
- test(systemone): close disposable provider connections
- chore(release): 0.221.4
- test(adoption): inherit the maintained integration deadline
- fix(adoption): scope guard allowance to disposable Git fixtures
- fix(analyst): carry root-cause target into failure-mode rubric
- ci: check locally and in publication paths
- test(adopt): give real-git fixtures their own commit identity (#1101)
- chore(release): 0.221.3 (#1099)
- fix(analyst): repin the benchmark implementation digest after #1097 (#1098)
- fix(trace-analyst): build OTLP stores from bytes, not one joined string
- fix(adopt): prepare caller-locked Chromium before gates
- test(adopt): retain admitted identity in real Git fixtures
- fix(adopt): retain the sparse caller entrypoint
- fix(adopt): settle pushed proposal reads against remote refs
- chore(release): 0.221.2
- Return plain analyst findings from decision replay
- chore(release): 0.221.1 (#1091)
- fix(deps): pin zod 4.6.6 (GHSA-mrhx-c7xc-m3w5) (#1088)
- Give the disposable adoption fixture its own Git author
- Fix real adoption drift fixture under the declared package manager
- Capture supporting trace events in the original native decision
- test: inherit the integration default for behavioral questions
- test: set the integration default from the observed loaded tail
- chore(release): 0.221.0
- test: own the measured integration deadline in Vitest config
- test: await observed integration completion across tool paths
- feat: preserve finding composition and assigned arm populations
- test: await decision-point HTTP and ledger completion
- test: await durable readiness in filesystem integration cases
- test(process): wait for argv child readiness before abort
- feat(analyst): add bounded calibrated trace question observations
- fix(analyst): reject surrounding whitespace in caller gold ids
- test(analyst): reproduce whitespace source-id bypass
- test(optimizer): retire fake CLI metering harness
- test(analyst): isolate recorded gold admission scenarios
- fix(systemone): validate decision boundaries before routing
- ci: pin the eval publication dispatcher body
- fix(analyst): reserve excluded source ids across caller gold
- fix(analyst): validate root provenance before gold admission
- fix(analyst): preserve actor boundaries in AgentRx calibration gold
- Preserve manual drafts observed while recording failed adoption (#1076)
- Recover updater-owned failure drafts while preserving manual holds (#1075)
- feat(systemone): persist calibrated decision points and outcomes
- ci: move eval verification and Python publishing to owned runners
- chore(deps): bump opentelemetry-api in /clients/python (#1068)
- fix(adopt): quote optional workflow flags
- fix(adopt): preserve shallow history and caller-owned dependency references
- fix(adopt): reconcile effective workspace pins and preserve proposal history

## [0.221.5] — 2026-10-25

- ci: retain private adopter failure evidence (#1106)
- test(process): isolate process-tree fixture environment
- fix(adopt): invoke each resolved Playwright CLI (#1096)
- test(systemone): close disposable provider connections
- chore(release): 0.221.4
- test(adoption): inherit the maintained integration deadline
- fix(adoption): scope guard allowance to disposable Git fixtures
- fix(analyst): carry root-cause target into failure-mode rubric
- ci: check locally and in publication paths
- test(adopt): give real-git fixtures their own commit identity (#1101)
- chore(release): 0.221.3 (#1099)
- fix(analyst): repin the benchmark implementation digest after #1097 (#1098)
- fix(trace-analyst): build OTLP stores from bytes, not one joined string
- fix(adopt): prepare caller-locked Chromium before gates
- test(adopt): retain admitted identity in real Git fixtures
- fix(adopt): retain the sparse caller entrypoint
- fix(adopt): settle pushed proposal reads against remote refs
- chore(release): 0.221.2
- Return plain analyst findings from decision replay
- chore(release): 0.221.1 (#1091)
- fix(deps): pin zod 4.6.6 (GHSA-mrhx-c7xc-m3w5) (#1088)
- Give the disposable adoption fixture its own Git author
- Fix real adoption drift fixture under the declared package manager
- Capture supporting trace events in the original native decision
- test: inherit the integration default for behavioral questions
- test: set the integration default from the observed loaded tail
- chore(release): 0.221.0
- test: own the measured integration deadline in Vitest config
- test: await observed integration completion across tool paths
- feat: preserve finding composition and assigned arm populations
- test: await decision-point HTTP and ledger completion
- test: await durable readiness in filesystem integration cases
- test(process): wait for argv child readiness before abort
- feat(analyst): add bounded calibrated trace question observations
- fix(analyst): reject surrounding whitespace in caller gold ids
- test(analyst): reproduce whitespace source-id bypass
- test(optimizer): retire fake CLI metering harness
- test(analyst): isolate recorded gold admission scenarios
- fix(systemone): validate decision boundaries before routing
- ci: pin the eval publication dispatcher body
- fix(analyst): reserve excluded source ids across caller gold
- fix(analyst): validate root provenance before gold admission
- fix(analyst): preserve actor boundaries in AgentRx calibration gold
- Preserve manual drafts observed while recording failed adoption (#1076)
- Recover updater-owned failure drafts while preserving manual holds (#1075)
- feat(systemone): persist calibrated decision points and outcomes
- ci: move eval verification and Python publishing to owned runners
- chore(deps): bump opentelemetry-api in /clients/python (#1068)
- fix(adopt): quote optional workflow flags
- fix(adopt): preserve shallow history and caller-owned dependency references
- fix(adopt): reconcile effective workspace pins and preserve proposal history

## [0.221.4] — 2026-10-25

- test(adoption): inherit the maintained integration deadline
- fix(adoption): scope guard allowance to disposable Git fixtures
- fix(analyst): carry root-cause target into failure-mode rubric
- ci: check locally and in publication paths
- test(adopt): give real-git fixtures their own commit identity (#1101)
- chore(release): 0.221.3 (#1099)
- fix(analyst): repin the benchmark implementation digest after #1097 (#1098)
- fix(trace-analyst): build OTLP stores from bytes, not one joined string
- fix(adopt): prepare caller-locked Chromium before gates
- test(adopt): retain admitted identity in real Git fixtures
- fix(adopt): retain the sparse caller entrypoint
- fix(adopt): settle pushed proposal reads against remote refs
- chore(release): 0.221.2
- Return plain analyst findings from decision replay
- chore(release): 0.221.1 (#1091)
- fix(deps): pin zod 4.6.6 (GHSA-mrhx-c7xc-m3w5) (#1088)
- Give the disposable adoption fixture its own Git author
- Fix real adoption drift fixture under the declared package manager
- Capture supporting trace events in the original native decision
- test: inherit the integration default for behavioral questions
- test: set the integration default from the observed loaded tail
- chore(release): 0.221.0
- test: own the measured integration deadline in Vitest config
- test: await observed integration completion across tool paths
- feat: preserve finding composition and assigned arm populations
- test: await decision-point HTTP and ledger completion
- test: await durable readiness in filesystem integration cases
- test(process): wait for argv child readiness before abort
- feat(analyst): add bounded calibrated trace question observations
- fix(analyst): reject surrounding whitespace in caller gold ids
- test(analyst): reproduce whitespace source-id bypass
- test(optimizer): retire fake CLI metering harness
- test(analyst): isolate recorded gold admission scenarios
- fix(systemone): validate decision boundaries before routing
- ci: pin the eval publication dispatcher body
- fix(analyst): reserve excluded source ids across caller gold
- fix(analyst): validate root provenance before gold admission
- fix(analyst): preserve actor boundaries in AgentRx calibration gold
- Preserve manual drafts observed while recording failed adoption (#1076)
- Recover updater-owned failure drafts while preserving manual holds (#1075)
- feat(systemone): persist calibrated decision points and outcomes
- ci: move eval verification and Python publishing to owned runners
- chore(deps): bump opentelemetry-api in /clients/python (#1068)
- fix(adopt): quote optional workflow flags
- fix(adopt): preserve shallow history and caller-owned dependency references
- fix(adopt): reconcile effective workspace pins and preserve proposal history

## [0.221.3] — 2026-10-24

- fix(analyst): repin the benchmark implementation digest after #1097 (#1098)
- fix(trace-analyst): build OTLP stores from bytes, not one joined string
- fix(adopt): prepare caller-locked Chromium before gates
- test(adopt): retain admitted identity in real Git fixtures
- fix(adopt): retain the sparse caller entrypoint
- fix(adopt): settle pushed proposal reads against remote refs
- chore(release): 0.221.2
- Return plain analyst findings from decision replay
- chore(release): 0.221.1 (#1091)
- fix(deps): pin zod 4.6.6 (GHSA-mrhx-c7xc-m3w5) (#1088)
- Give the disposable adoption fixture its own Git author
- Fix real adoption drift fixture under the declared package manager
- Capture supporting trace events in the original native decision
- test: inherit the integration default for behavioral questions
- test: set the integration default from the observed loaded tail
- chore(release): 0.221.0
- test: own the measured integration deadline in Vitest config
- test: await observed integration completion across tool paths
- feat: preserve finding composition and assigned arm populations
- test: await decision-point HTTP and ledger completion
- test: await durable readiness in filesystem integration cases
- test(process): wait for argv child readiness before abort
- feat(analyst): add bounded calibrated trace question observations
- fix(analyst): reject surrounding whitespace in caller gold ids
- test(analyst): reproduce whitespace source-id bypass
- test(optimizer): retire fake CLI metering harness
- test(analyst): isolate recorded gold admission scenarios
- fix(systemone): validate decision boundaries before routing
- ci: pin the eval publication dispatcher body
- fix(analyst): reserve excluded source ids across caller gold
- fix(analyst): validate root provenance before gold admission
- fix(analyst): preserve actor boundaries in AgentRx calibration gold
- Preserve manual drafts observed while recording failed adoption (#1076)
- Recover updater-owned failure drafts while preserving manual holds (#1075)
- feat(systemone): persist calibrated decision points and outcomes
- ci: move eval verification and Python publishing to owned runners
- chore(deps): bump opentelemetry-api in /clients/python (#1068)
- fix(adopt): quote optional workflow flags
- fix(adopt): preserve shallow history and caller-owned dependency references
- fix(adopt): reconcile effective workspace pins and preserve proposal history

## [0.221.2] — 2026-10-24

- Return plain analyst findings from decision replay
- chore(release): 0.221.1 (#1091)
- fix(deps): pin zod 4.6.6 (GHSA-mrhx-c7xc-m3w5) (#1088)
- Give the disposable adoption fixture its own Git author
- Fix real adoption drift fixture under the declared package manager
- Capture supporting trace events in the original native decision
- test: inherit the integration default for behavioral questions
- test: set the integration default from the observed loaded tail
- chore(release): 0.221.0
- test: own the measured integration deadline in Vitest config
- test: await observed integration completion across tool paths
- feat: preserve finding composition and assigned arm populations
- test: await decision-point HTTP and ledger completion
- test: await durable readiness in filesystem integration cases
- test(process): wait for argv child readiness before abort
- feat(analyst): add bounded calibrated trace question observations
- fix(analyst): reject surrounding whitespace in caller gold ids
- test(analyst): reproduce whitespace source-id bypass
- test(optimizer): retire fake CLI metering harness
- test(analyst): isolate recorded gold admission scenarios
- fix(systemone): validate decision boundaries before routing
- ci: pin the eval publication dispatcher body
- fix(analyst): reserve excluded source ids across caller gold
- fix(analyst): validate root provenance before gold admission
- fix(analyst): preserve actor boundaries in AgentRx calibration gold
- Preserve manual drafts observed while recording failed adoption (#1076)
- Recover updater-owned failure drafts while preserving manual holds (#1075)
- feat(systemone): persist calibrated decision points and outcomes
- ci: move eval verification and Python publishing to owned runners
- chore(deps): bump opentelemetry-api in /clients/python (#1068)
- fix(adopt): quote optional workflow flags
- fix(adopt): preserve shallow history and caller-owned dependency references
- fix(adopt): reconcile effective workspace pins and preserve proposal history

## [0.221.1] — 2026-10-23

- fix(deps): pin zod 4.6.6 (GHSA-mrhx-c7xc-m3w5) (#1088)
- Give the disposable adoption fixture its own Git author
- Fix real adoption drift fixture under the declared package manager
- Capture supporting trace events in the original native decision
- test: inherit the integration default for behavioral questions
- test: set the integration default from the observed loaded tail
- chore(release): 0.221.0
- test: own the measured integration deadline in Vitest config
- test: await observed integration completion across tool paths
- feat: preserve finding composition and assigned arm populations
- test: await decision-point HTTP and ledger completion
- test: await durable readiness in filesystem integration cases
- test(process): wait for argv child readiness before abort
- feat(analyst): add bounded calibrated trace question observations
- fix(analyst): reject surrounding whitespace in caller gold ids
- test(analyst): reproduce whitespace source-id bypass
- test(optimizer): retire fake CLI metering harness
- test(analyst): isolate recorded gold admission scenarios
- fix(systemone): validate decision boundaries before routing
- ci: pin the eval publication dispatcher body
- fix(analyst): reserve excluded source ids across caller gold
- fix(analyst): validate root provenance before gold admission
- fix(analyst): preserve actor boundaries in AgentRx calibration gold
- Preserve manual drafts observed while recording failed adoption (#1076)
- Recover updater-owned failure drafts while preserving manual holds (#1075)
- feat(systemone): persist calibrated decision points and outcomes
- ci: move eval verification and Python publishing to owned runners
- chore(deps): bump opentelemetry-api in /clients/python (#1068)
- fix(adopt): quote optional workflow flags
- fix(adopt): preserve shallow history and caller-owned dependency references
- fix(adopt): reconcile effective workspace pins and preserve proposal history

## [0.221.0] — 2026-10-23

- Capture supporting trace events in the original native decision
- test: inherit the integration default for behavioral questions
- test: set the integration default from the observed loaded tail
- test: own the measured integration deadline in Vitest config
- test: await observed integration completion across tool paths
- feat: preserve finding composition and assigned arm populations
- test: await decision-point HTTP and ledger completion
- test: await durable readiness in filesystem integration cases
- test(process): wait for argv child readiness before abort
- feat(analyst): add bounded calibrated trace question observations
- fix(analyst): reject surrounding whitespace in caller gold ids
- test(analyst): reproduce whitespace source-id bypass
- test(optimizer): retire fake CLI metering harness
- test(analyst): isolate recorded gold admission scenarios
- fix(systemone): validate decision boundaries before routing
- ci: pin the eval publication dispatcher body
- fix(analyst): reserve excluded source ids across caller gold
- fix(analyst): validate root provenance before gold admission
- fix(analyst): preserve actor boundaries in AgentRx calibration gold
- Preserve manual drafts observed while recording failed adoption (#1076)
- Recover updater-owned failure drafts while preserving manual holds (#1075)
- feat(systemone): persist calibrated decision points and outcomes
- ci: move eval verification and Python publishing to owned runners
- chore(deps): bump opentelemetry-api in /clients/python (#1068)
- fix(adopt): quote optional workflow flags
- fix(adopt): preserve shallow history and caller-owned dependency references
- fix(adopt): reconcile effective workspace pins and preserve proposal history

## [0.220.2] — 2026-10-22

- fix(analyst): refresh live dependency identity after security updates
- fix(supervisor-run): read atomic Runtime journal event groups
- fix(adoption): honor the caller Node runtime pin
- fix(deps): update Python transport security patches

## [0.220.1] — 2026-10-22

- fix(publish): never move npm latest to an older version

## [0.220.0] — 2026-10-22

- feat(rl): export buildPairwiseFromCampaign from /rl

## [0.219.0] — 2026-10-22

- docs(census): refresh consumer evidence with restored imports
- fix(census): parse consumer blobs with their source paths
- fix(census): retain evidence when consumer refs are unavailable
- feat(campaign): preserve matrix cost units and GEPA visual objectives
- feat(campaign): preserve matrix cost units and GEPA visual objectives
- feat(campaign): preserve matrix cost units and GEPA visual objectives
- feat(campaign): preserve matrix cost units and GEPA visual objectives
- Delete the agent-eval src code nothing calls (steer-firewall.ts, classifyReissue, inMemorySentinelSt (#1059)
- Un-export container.ts's dead `run` re-export of promisify(execFile): dup_exports 4 to 3 this fire ( (#1058)
- Delete the one-shot TB-Repair corpus assay (benchmarks/trace-repair/tools/assay-tbench-corpus.mjs) w (#1057)
- chore: lockfile and dependency-lock pin after merging main
- docs: regenerate the public API census
- chore: lockfile and analyst dependency-lock pin for the removed devDependencies
- refactor(campaign): split SearchKernel's lanes, node progress, artifact cache, proposal slot and completion queue into collaborators
- refactor: move SearchState's indexes and spend bookkeeping into collaborators
- chore: drop three devDependencies nothing imports (phoenix-evals, autoevals, yaml)
- refactor: bring prepareGepaRun, assertComparisonControls and renderBatchReport under 150 lines
- feat(campaign): preserve matrix cost units and GEPA visual objectives

## [0.218.1] — 2026-10-22

- fix(deps): agent-core ^0.13.1, so a packed consumer of agent-eval and agent-runtime loads one agent-core (#1054)
- docs: regenerate the public API census for the moved analyst modules
- refactor: split the randomized canary, rollout line validator and public analyst runners into named steps; re-pin the analyst digest
- refactor: split runEvalCampaign, runSelfImproveMethod and the held-out gate into named steps
- refactor(campaign): split skillOpt, retained dispatch and runOptimization into named steps
- refactor: split the gated-stop A/B and GSM8K comparison script mains into named steps
- refactor: split the external text optimizer run and the package-export fixture writers into named steps

## [0.218.0] — 2026-10-22

- One dead-owner rule: agent-eval exports the proof that a lock holder is dead, and its own file lock  (#1050)
- chore(analyst): re-pin benchmark implementation digest
- refactor(campaign): split compareOptimizationMethods into staged steps and move control admission to its own module
- refactor(contract): split evaluatePairedMeasurements into staged steps
- fix(llm-client): claim the pacing slot in the same step that finds it free
- refactor(campaign): split executeCell into cache, attempt, dispatch, judge and failure steps
- refactor(search): split editCredit into staged steps
- refactor(supervisor-run): split parseSupervisorTree into journal, brain spend, worker log and span steps
- refactor(supervisor-run): split rollout node minting into root, worker and context steps
- refactor(llm-client): split callLlmAttempts into attempt steps
- refactor(analyst): split executePlanStream into one step per analyst phase
- refactor(supervisor-run): split treeIssues into one function per integrity check
- refactor(gepa): split gepaOptimizationMethod.optimize into prepare, run, verify, record and cost steps
- refactor(campaign): split defaultProductionGate into one function per check
- refactor(trajectory-replay): split runReplayBatch into phases and move the fix phase and report rendering to their own modules
- refactor(control): split runAgentControlLoop into named steps
- refactor(supervisor-run): split analyzeSupervisorRunSources into named metric steps
- fix(adopt-stack): keep catalogs with the root pin and never only widen a lock
- fix(adopt-stack): raise floors only inside the compatible window
- fix(adopt-stack): resolve peers from the lockfile and move release/cohort.json
- docs: drop the reference to the deleted profile JSON test
- docs(changelog): link the consumer PRs for 0.217

## [0.217.1] — 2026-10-21

0.217.0 was tagged but never published: its package fixture check failed. 0.217.1 is the first published release of the 0.217 changes; the breaking changes listed under 0.217.0 below apply to it.

- fix(release): follow the rl function rename in the package fixtures

## [0.217.0] — 2026-10-21

**Breaking (0.x minor).**

- 442 value exports no `tangle-network` repository imports are no longer published (1,663 → 1,221 across subpaths; the list is the diff of `docs/public-api.md` in #1039). Consumer sweep: all 105 non-archived org repos on 2026-10-21.
- Published names renamed so one name means one concept (#1040): `/multishot` `JudgeConfig` → `MultishotJudgeConfig`; `/wire` `FeedbackTrajectory`, `TraceEvent`, `FailureMode`, `RubricDimension` → `WireFeedbackTrajectory`, `WireTraceEvent`, `WireFailureMode`, `WireRubricDimension`; `/systemone` `Evaluator` → `CostedEvaluator`; `/rl` `toSftRows` → `toSftRowsWithLookups`, `paretoFrontier` → `paretoCostScoreFrontier`; plus type-only renames in `/fuzz`, `/experiment`, `/traces`, `/search`, `/trace-repair`, `/campaign`.
- Consumer repos that import a renamed name, and the PRs that moved them to 0.217.1 (all merged 2026-10-21): [legal-agent#509](https://github.com/tangle-network/legal-agent/pull/509), [tax-agent#615](https://github.com/tangle-network/tax-agent/pull/615), [creative-agent#687](https://github.com/tangle-network/creative-agent/pull/687), [gtm-agent#1864](https://github.com/tangle-network/gtm-agent/pull/1864), [super-agent#36](https://github.com/tangle-network/super-agent/pull/36).

- refactor!: follow the rl function rename in the example, contract test and census
- test: follow the renamed types and functions
- chore: remove the one-off prune tooling
- chore: regenerate the API census and re-pin the analyst digest
- chore(hooks): chain the global ratchets entry point, not loc-ratchet alone (#1038)
- test: delete the tests that only covered the removed names
- refactor!: one name per concept across published types and functions
- refactor!: keep the names other modules import, delete the pruned tests
- refactor!: stop publishing names no tangle-network repo imports, and delete what that orphaned
- wip: prune tooling v2
- wip: prune tooling
- chore: regenerate the API census and re-pin the analyst digest
- refactor: import ContinuousAgreement from its owner, not a forwarding file
- test: type the search matcher inline
- refactor: delete the run-record store class, eval tools, cached judge and tool-span gate nothing runs
- refactor: delete four scripts nothing runs or cites
- chore: drop the waiver for the deleted TokenCounter
- refactor: delete exports and declarations nothing imports
- chore(analyst): re-pin the implementation digest after the internal renames
- refactor: rename the internal side of three more name collisions
- docs(search-policy): name AIDE's search_policy without a file path
- chore(analyst): re-pin the current benchmark implementation digest
- docs: regenerate the public API census
- fix: drop unused isRecord imports; correct stale line references in two docs
- refactor: one owner per duplicated name; rename what differs
- adopt-stack merges after the required approval lands, instead of refusing in the first second (#1035)
- docs: one root AGENTS.md map; CLAUDE.md imports it
- docs: point stale doc references at current code; archive superseded records
- adopt-stack runs the caller's own sync step after pinning (#1033)
- One reusable workflow adopts each new Tangle stack release, peer ranges included (#1032)

## [0.216.1] — 2026-10-21

- fix(experiment): declare the diagnostic target outcome direction
- fix(experiment): record current probe refusals and reuse historical receipts
- fix(experiment): migrate the documented AST probe to its owner
- refactor(campaign): own optimization method contracts beside execution
- refactor(search): separate meta-search rendering and share label formatting
- refactor(control): separate execution contracts and evaluation policy
- refactor(campaign): share cross-surface evidence projections
- refactor(supervisor): isolate runtime source coverage and spending
- refactor(experiment): put validation rules in their domain owners
- refactor(supervisor): separate patch statistics and run rollups
- refactor(campaign): isolate optimization surface execution state
- refactor(traces): separate buffered OTLP decoding and error clusters
- refactor: share redaction detectors and remove forwarding constructor
- refactor: separate public API types and preserve runtime order
- refactor(gepa): use the canonical seeded random generator
- refactor(analysis): share arithmetic mean with domain empty fallback
- refactor(tb): call the shared test-suite reader directly
- refactor(reporting): reuse the canonical arithmetic mean
- docs(search): preserve adaptive calibration declines in revision checks
- docs(search): declare minimum effect for adaptive held-out proof
- fix(tb-gated-stop): remove unused facade import after extraction
- refactor: share measured comparison record assembly
- refactor: share TerminalBench test suite traversal
- refactor: separate measured comparison responsibilities
- refactor: separate code agent intake responsibilities
- refactor: separate llm client responsibilities
- refactor: separate gepa analyst campaign responsibilities
- refactor: separate landscape responsibilities
- refactor: separate edit credit responsibilities
- refactor: separate analyze runs responsibilities
- refactor: separate tb gated stop responsibilities
- refactor: separate summary report responsibilities
- refactor: separate optimizer model proxy responsibilities
- refactor: separate cost ledger responsibilities
- refactor: separate skill manifold responsibilities
- refactor: separate search runtime responsibilities

## [0.216.0] — 2026-10-20

- factory: The pre-commit hook runs where no global hooks path is set (#1003)
- factory: Every finding says its layer and the population it holds for (#1000)
- test(python): retire obsolete facade-global sandbox mocks
- refactor: preserve complete DSPy runtime source identity
- refactor: separate analyst registry planning and execution
- refactor: separate DSPy bridge validation and execution
- refactor: separate search simulation responsibilities
- fix: enforce shared file size ratchet through Husky
- chore: ignore SQLite -shm/-wal beside test fixtures (#997)

## [0.215.1] — 2026-10-18

- fix(gepa): preserve completed candidates at evaluation budget (#979)

## [0.215.0] — 2026-10-17

- feat(systemone): add grounded domain matching
- docs(delivery): make native exact-head merging the complete source path
- fix(analyst): pin ledger-core merkle.ts in the benchmark implementation manifest (#984)
- ci: preserve Eval release checks without qualifying internal feature PRs
- docs: separate Eval source landing from evaluation and release decisions
- ci: move Eval verification after merge and retire PR-only release bookkeeping

## [0.214.0] — 2026-10-15

- feat(ledger-core): RFC 9162 Merkle inclusion and consistency proofs (#982)
- chore: rename agent-dev-container references to agent-container (#980)

## [0.213.0] — 2026-10-12

- fix: resolve published Interface 5 cohort
- fix: adopt Interface 5 dependency cohort

## [0.212.0] — 2026-10-12

- fix(cohort): adopt Interface 4 and Core 0.11 (#975)
- docs: README restructured — ToC added, workflow chooser table made scannable

## [0.211.3] — 2026-10-10

- fix(deps): depend on harness-sessions by range, not an exact pin (#972)

## [0.211.2] — 2026-10-10

- fix(analyst): re-pin the benchmark implementation after the gpt-6-luna price (#967)

## [0.211.1] — 2026-10-10

- fix(metrics): price gpt-6-luna at the Tangle Router rate (#965)

## [0.211.0] — 2026-10-10

- feat(meta-eval): hold veto judges to their false-fail rate on owner passes (#963)

## [0.210.0] — 2026-10-10

- feat(meta-eval): gate judges on measured agreement with owner verdicts (#961)
- fix(statistics): leave full support open for empty binary samples (#958)
- fix(python): honor the pinned DSPy 3.4 RLM constructor (#957)
- test: make validation scripts and HTTPS admission portable (#957)

## [0.209.2] — 2026-10-09

Prepared but never published; 0.210.0 is the first release that carries these changes.

- fix(dspy): use the pinned RLM constructor and verify real startup (#959)
- feat(readers): read Claude Code and OpenCode sessions through @tangle-network/harness-sessions (#938)
- ci: run workflows on GitHub-hosted runners again (#955)
- refactor: delete functions only their own tests call (#954)

## [0.209.1] — 2026-10-06

- fix(deps): move to agent-interface 3 so a consumer installs one copy (#952)
- test(gate): give the whole-repository collation scan a 60 s timeout (#951)

## [0.209.0] — 2026-10-06

- refactor!: stop publishing 34 exports no consumer uses (#949)
- refactor: delete code that no entry point, module, test, or consumer reaches (#948)

## [0.208.2] — 2026-10-06

- fix(analyst): re-pin the benchmark implementation digest after the bridge environment fix (#946)

## [0.208.1] — 2026-10-06

- fix(external-optimizer): give the bridge its interpreter's loader path, and name a killing signal (#944)

## [0.208.0] — 2026-10-06

- feat(search): searchClaimDecision returns the paired decision a claim made for a tested finalist (#942)
- test: give corpus and dataset tests unique temp directories (#941)
- ci: run workflows on self-hosted runners; publish only new versions from hosted (#940)
- docs: complete external agent campaign quickstart and RL import coverage (#939)

## [0.207.4] — 2026-10-05

- fix(llm): honor full retry delays and pace campaign calls (#934)
- fix(llm): report a caller abort that lands while the final answer is recorded (#936)
- fix(llm): end a call with the server's answer when the deadline cannot cover its retry wait (#935)

## [0.207.3] — 2026-10-04

- fix(supervisor-run): count a receipt as a native session only when its copy is complete and holds a session file (#932)

## [0.207.2] — 2026-10-04

- fix(supervisor-run): count every spawned worker and report the root apart in the trace summary (#930)

## [0.207.1] — 2026-10-04

- fix(supervisor-run): read native transcript receipts from reconciled nodes and the root (#928)

## [0.207.0] — 2026-10-04

- feat(meta-eval): proper scoring rules for choice and score answers, cluster bootstrap (#926)
- fix(campaign): expose canonical search estimate staging (#925)
- fix(search): bound task matrix clustering to 200 nodes (#922)

## [0.206.0] — 2026-10-04

- feat(systemone)!: make System One provider-neutral and normalize provider rounding (#920)
- Migrate AppWorld default and direct request contract to Terra (#919)

## [0.205.2] — 2026-10-03

- feat(rollout): parse retained Claude transcript text (#917)

## [0.205.1] — 2026-10-03

- fix(statistics): refuse invalid Wilson observations (#915)

## [0.205.0] — 2026-10-03

- feat(statistics): canonical sample summaries and independent inference (#913)

## [0.204.0] — 2026-10-02

- feat(traces): build indexed stores from canonical span records (#911)

## [0.203.2] — 2026-10-01

- fix(campaign): preserve artifacts and traces for every attempt (#908)

## [0.203.1] — 2026-10-01

- fix(usage): preserve reported Router cache components (#906)
- fix(llm): consolidate fallback into one physical attempt budget (#902)
- fix(http): prevent duplicate work across dispatch failure boundaries (#905)

## [0.203.0] — 2026-09-30

- fix(capture): retain all runtime receipts and attempt identity (#903)

## [0.202.2] — 2026-09-29

- fix(rollout): preserve attempt evidence and mark lossy projections (#900)
- feat(campaign): expose native coverage for product adapters (#899)
- docs(jev): ship executable offline inspection of recorded evaluations (#898)
- feat(jev): preserve recorded evidence separately from live admission (#897)

## [0.202.1] — 2026-09-28

- fix(campaign): prevent lost history and changed decoders from resetting retained dispatch (#893)

## [0.202.0] — 2026-09-28

- feat(meta-eval): audit planning and canonical schemas for evaluator construction (#888)
- fix(test): stop hosted receivers by process group and give loop tests room (#891)

## [0.201.0] — 2026-09-28

- chore(deps): update all dependencies to latest (#889)

## [0.200.1] — 2026-09-27

- fix(rl): only an exact scope rule calls a claim a hack (#886)

## [0.200.0] — 2026-09-27

- feat(rl): decide whether a checker-verified claim is a result about its source or only about its checker (#882)

## [0.199.1] — 2026-09-27

- fix(release): keep the analyst dependency pin stable across version bumps (#883)
- fix(search-lenses): charge an operator only for producing and screening its node (#881)
- build(release): move version and changelog prep to release time (#860)
- fix(search): preserve complete matrix output and bound clustering work (#880)

## [0.199.0] — 2026-09-27

### Added

- `incumbent({ patience, minImprovement })` (`/campaign`): a node takes the hill climb's lead only when its mean beats the leader's by more than `minImprovement`, in the metric's units (default 0). The policy name records it, for example `incumbent(patience=2,minImprovement=1)`, so a resumed search with another margin is refused. Runtime's pursuit version chain runs on the kernel with it.

### Fixed

- A leader with no scored unit kept the lead forever: a root whose every cell ended unscored could not be displaced, so the search expanded it until patience and selected nothing. The first node that dodged no unit now takes the lead from it, under every built-in policy.

## [0.198.1] — 2026-09-27

### Fixed

- `operatorYield` counted a node once per incoming edge instead of once; on a ledger with re-proposals, invalid nodes and nodes sharing only one unit with the root inflated an operator’s measured-outcome count. Those nodes now give no sample.
- `taskMatrix` ignored whether the objective is maximized or minimized, and reported a specialist gain from as little as one shared unit while comparing nodes measured on different units. It now reports ‘insufficient’ below 2 nodes or 6 units, and sorts cluster ids with the same code-unit order every other lens uses (not `localeCompare`, which is locale-dependent).
- `front` could place an invalid node on the frontier, and measured its cost axis by how far the allocator had run a node rather than by known spend. It now excludes invalid nodes and uses known cost per attempted cell.
- `tree` showed a node with only unknown-cost cells as `$0.00` instead of the known spend plus the minimum over those cells.
- `summarizeSamples` kept its own copy of the sample-size thresholds instead of using `searchEstimateMethod`, so it called a single sample ‘insufficient’ and printed a root’s yield against itself as `0.0000/$` instead of `unknown`.

## [0.198.0] — 2026-09-27

### Added

- Search lenses (`/search`, search-tree-design §12): `tree`, `operatorYield`, `front` and `taskMatrix`, each a pure function of `SearchState` returning JSON for a view plus one named signal a `SearchPolicy` can read. `agent-eval search show` gains `--tree`/`--operator-yield`/`--front`/`--task-matrix` to print each lens's text form.
  `operatorYield` groups edges by operator and reports outcome counts and improvement-per-known-dollar yield (via `searchPosterior`, excluding any node with an unknown-cost cell rather than flooring it). `front` is the Pareto frontier over score and known cost, reusing the existing `paretoFrontier` primitive, with room for caller-declared extra axes. `taskMatrix` clusters nodes and units by single-linkage clustering with a data-derived cutoff and reports each unit cluster's specialist gain (best node's mean minus the cluster mean).
  `incumbentWithOperatorBandit({ seed, fixedWeights? })` (`/campaign`) is a hill-climb `SearchPolicy` that draws its expansion operator from `operatorYield`'s signal once an operator has 6 or more measured outcomes (falling back to a fixed prior per operator until then, and adding a measured yield to that same prior rather than replacing it, so the two stay on comparable scales); `incumbent` itself is unchanged.
  `scripts/generate-synthetic-search-ledger.ts` and a `vb-climb` importer (since removed; it used the GEPA importer) produce real ledgers these lenses are proved against; the operator-bandit proof script (since removed) is a real-run (no-mock) proof of the bandit's draw distribution against the lens's own signal.
- `metaSearch(searches)` (`/search`) treats each search as a node whose genome is its policy configuration and whose score is its claim's held-out lift per known dollar; an unscored search carries its reason, never 0. Searches form a forest by derivation and containment.
  `runNestedSearch` runs an outer search whose cells are inner searches on the same kernel; `scripts/search-meta-sim.ts` runs one on the simulator, and `agent-eval search show --meta [--json]` prints the lens.
- `editCredit(state, { readArtifact })` (`/search`) cuts each lineage edge's parent-to-child diff into paragraph edits with stable ids and credits an edit on the clean lineage steps where it alone changed, pairing the carrying side against the lacking side on shared units through `pairedDeltaTest`. It reports linked edits, interacting pairs and inline skill candidates, with the signal `reusableHunks`; `agent-eval search show --edit-credit [--json]` prints it.
- `landscape(state, embedding)` (`/search`) places nodes by landmark classical MDS of a pluggable distance, kriges the improvement over the root with each node's own noise, counts basins by persistence on the 6-nearest-neighbour graph, and signals `plateau`. `draftOnPlateau(base, { window, below })` drafts from the root when the plateau score is below one standard error.
  `skillManifold(state, k?, options?)` (`/search`) factors the node x unit score matrix (a two-parameter item-response model when every cell is 0 or 1) and signals the unit whose next cell best separates the leaders; `skillCalibration` keeps its loadings and `asha({ extend: nextUnitExtension(calibration) })` fills each opened rung with them (off by default).
  `agent-eval search show --landscape --skill-manifold` prints both; `scripts/search-sim.ts plateau|adaptive|lens-null` measures them.
- `aide({ drafts, debugProbability, maxDebugDepth, stallAfter })` (`/campaign`) is AIDE's search policy with three changes for noisy scores ([search ledger](./docs/search-ledger.md#run-a-search-the-kernel)).
  It drafts whole alternatives from the root until `drafts` nodes (default 5) were drafted.
  Then, with probability `debugProbability` (0.5), it debugs a buggy leaf: a node whose final cells outside the test split `failed` at least half the time, so a defect such as a crash or a broken build, never an `errored` environment fault or a low score.
  Otherwise it improves a parent drawn by Thompson sampling over each node's posterior from `searchPosterior`, not AIDE's argmax, so a node measured on few units draws from a wide posterior.
  After `stallAfter` (4) improve children in a row leave a lineage's best posterior mean unraised, the next improve forks from the node with the best posterior mean.
- `beam({ width })` (`/campaign`) expands the top `width` nodes by posterior mean in turn; a node an allocator has only screened waits for its rank before it enters the beam.
- `SearchPolicyView` gains `nodes()`, every node's lineage, status and defect count, and `posterior`, the search's `searchPosterior` on the policy split, computed once per ledger state.
  Each edge records the rule and evidence that chose its parent (`aide:draft`, `aide:debug`, `aide:thompson`, `aide:uniform-draw`, `aide:stall-fork`, `beam(width=k)`).
- `scripts/search-sim.ts compare --arms incumbent+uniform,aide+asha,...` runs one search per seed under each `policy+allocation` arm, at equal cells with `--max-cells`, and pairs every arm with the first by seed.
  `--deep-gain X` plants a gain at depth 3 of one lineage behind neutral path nodes, and `--defect-rate X` makes a share of children fail every cell as a defect.
  Over 200 seeded searches at 600 cells with a +0.10 gain planted at depth 3 of 24 selection units, `aide` + `asha` kept the planted node in 34 (17.0 %, Wilson 95 % [12.4 %, 22.8 %]) and `incumbent` + `uniform` in 11 (5.5 % [3.1 %, 9.6 %]); 27 seeds found it only under `aide` + `asha` and 4 only under `incumbent` + `uniform` (sign test p = 3.4e-5).

### Changed

- The kernel refuses an expansion without a parent, or with a parent whose screen has not finished.
- `SearchPolicyView.operatorWeights` is computed when a policy first reads it, not for every view.

### Fixed

- A restarted kernel keeps a node an allocator advanced among the screened nodes while its rung cells run; before, `aide` and `beam` could not choose it as a parent until those cells finished, where the uninterrupted search could.
- A restarted kernel no longer re-admits a child the divergence rule decided `invalid` when it finishes that child's recorded proposal.
  It had marked the child screened, so after a restart an invalid node counted among `aide`'s Thompson candidates and on `crowdedFrontierParent`'s frontier, and `incumbent` could keep it as leader.
- `scripts/search-sim.ts`: a draft honors `--null`, so a null search stays null, and is defective at `--defect-rate`; under `--deep-gain` a draft is one more child of the root, whose tree holds the plant.
  Every simulated run also re-derives each proposal's parents, operator and selection evidence from the ledger before it, and `kill-resume` requires the resumed search to equal the uninterrupted one only for a hill climb under `uniform`.

### Removed

- **Breaking:** `thompsonCurriculum`, `ThompsonCurriculumOptions`, `observationsFromRunRecords` and `CellObservation.pass` (`/rl`).
  `thompsonCurriculum` sharpened pass rates near a fixed 0.5 threshold, and only its own test called it.
  Migration: choose which search node to expand with `aide`, which draws parents by Thompson sampling over node posteriors; allocate scenario samples with `varianceBasedCurriculum`, which reads only `variantId`, `scenarioId` and `score`.

## [0.197.0] — 2026-09-26

### Added

- `campaignCellSearchResult(cell, { execution, lane })` (`/campaign`) maps one `runCampaign` cell to the result `cell-settled` records: `passed` with the composite and each judge's score, else a non-retryable `errored` outcome; its tokens and cost, an uncaptured cost kept as a lower bound; the model the cell resolved. `runOptimization` uses it, and so can an executor outside this package, such as agent-runtime's `searchMethod`.
  `searchModelIdentity(model, provider)` is the snapshot-or-alias rule it applies; `searchReceiptAccounting(receipts)` and `searchProposalExecution(receipts, provider, source)` are what `operation-recorded` records for a proposal's cost receipts.

### Changed

- `gepaOptimizationMethod({ searchLedger })` records every recipe's search. A composed recipe reports no candidate population, so its evaluated candidates enter with `unknown` edges and GEPA's returned best is `selected`, as SkillOpt's are; before, such a recipe returned no `searchHistory`, and a comparison under `searchHistoryPolicy: 'require-complete'` refused it. `recordGepaSearch` takes `population: null` with `selected` for this case.

### Fixed

- `parseJevRequest` refuses a null `state` or a null score level with a `TypeError`, before any paid call ([Jev](./docs/jev.md)).
  TypeSafe's published schema (`https://api.typesafe.ai/openapi.json`) requires both to be text, a JSON object or a JSON array; on 2026-09-26 it answered 422 for each, and the Tangle Router reported that as 503 `provider_response_invalid`.
  `JevState` no longer includes `null`; the new `JevDescription` (`JevState | null`) types instructions and choice or noul descriptions, which TypeSafe accepts as null.
  `parseJevQuestions` validates named questions without a state; `jevJudge` uses it instead of a placeholder null state.

## [0.196.0] — 2026-09-26

### Added

- `skillOptOptimizationMethod({ searchLedger: { identity, path } })` records SkillOpt's search into a search ledger when it finishes and returns the receipt on `searchHistory`, as `gepaOptimizationMethod` does, so a comparison under `searchHistoryPolicy: 'require-complete'` accepts SkillOpt ([search ledger](./docs/search-ledger.md#record-a-search)).
  The baseline is the seeded root; every candidate the evaluation callback scored is a node with an `unknown` edge, because SkillOpt reports no parents; every evaluation is an `external` cell; the optimizer-model spend the model proxy metered is one operation; SkillOpt's choice is `selected` and every other node `rejected`.
  `recordSkillOptSearch` (`/campaign`) is that recorder; it and `recordGepaSearch` share one implementation.

## [0.195.1] — 2026-09-25

### Fixed

- A search crashed when its proposer returned a surface the search already held from a node registered at or after it: the parent unchanged (a proposal that changed nothing) or an earlier surface (a revert). The projector refused the re-proposal's edge (`parent ... registered after child ...`), so `runOptimization` with a proposer that returned the baseline unchanged threw `SearchLedgerIntegrityError`, and every resume failed the same way. A re-proposal now records its edge from any node the search holds, counts as a re-proposal, and is not measured again; a parent registered at or after the node is not lineage, so `parents`, `children` and depth stay acyclic. A node's first edge keeps the old rule. Ledgers with such an edge are refused by projectors from 0.192.0 to 0.195.0, so upgrade a verifier before its producers.

## [0.195.0] — 2026-09-25

### Added

- `asha({ units, eta, trainUnits, reps })` (`/campaign`) is a `SearchAllocator` for asynchronous successive halving over one permutation of the selection units, seeded by the search's seed ([search ledger](./docs/search-ledger.md#run-a-search-the-kernel)).
  Rung k is the first `units × 2^k` units (default 6, 12, 24, ...); the root runs every unit first, and a new node screens on rung 0 plus 2 train units that only the proposer reads.
  Every node at a rung runs the units its parent, the root and its siblings ran, so every contrast pairs.
  A node that finished rung k advances once it ranks in the top floor(n / 3) of the n nodes that finished rung k (the root included, invalid nodes excluded); there is no barrier, and a node left waiting is decided `pruned` with its rank at close.
  In 200 seeded searches over a pool of 50 candidates with one planted 0.10 above the rest (24 selection units), `asha` kept the same node as `uniform` in 200 of 200, the planted one every time, with 45.8 % of the cells; every measured edge paired on at least 6 units.
- The kernel records the allocator's rank decisions: an `advanced {rung}` decision is appended only once the cap admits the rung's cells, which the kernel then allocates, and rungs keep opening after expansion stops, until the deadline or the claim.
  A resumed `asha` search holds only rank decisions its own ledger re-derives; because a restart changes the order cells finish in, it may promote differently from an uninterrupted run.
- `scripts/search-sim.ts compare` runs one search per seed under `uniform` and `asha` and reports cells, the kept node, node statuses and the units each edge pairs on; `--pool-gap` swaps the hill climb for a fixed pool with one planted best candidate.
  Every simulated run re-derives each `advanced` and `pruned` decision, with its rule, rank reason and estimate, from the ledger before it.

### Changed

- **Breaking:** `SearchAllocator.plan(state, nodeId, rung)` takes the node's rung, and an allocator implements `advance(view)` and `prune(view, keep)`; `uniform` returns no decisions.
- `incumbent` and `crowdedFrontierParent`: a node leads only when it scored every unit the leader scored and beats the leader's mean on them, so a node an allocator has only screened cannot take the lead on less evidence than the leader holds.
  A node dodged a unit only when a cell ran and ended unscored; a cell still to run no longer counts against it.
- The divergence check judges a node's screen once; a node an allocator advanced is not judged again on its rung cells, after a restart either.
- Migration: a custom allocator adds a `rung` parameter to `plan` and returns `[]` from `advance` and `prune` to keep its behavior.

## [0.194.0] — 2026-09-25

### Fixed

- A capped search whose cells cost more than their holds could never close: once overspend took committed spend plus the claim reserve past `maxUsd`, the projector refused the `claim` operation, which holds nothing, and every resume failed the same way (`operation claim is not admissible: committed $3.449935 + open $0 + claim reserve $6.5 + hold $0 exceeds the cap $9.6`, with a planted better node already found). The admission rule now admits holds only: an event without a reservation is always recorded, and a claim cell within the unspent claim reserve is admitted however much earlier cells overspent. The same search now runs its 48 claim cells on the reserve, ships the planted node, and ends at $6.31 committed against the $9.60 cap plus $0.79 recorded overspend. `runSearch` also stops expanding once overspend took the search past its cap, even at a zero-dollar lane prior.
- The shared projector accepted any claim a producer wrote: a `ship` over a finalist whose test interval includes 0, a family-wise confidence of 0.5, rewritten test intervals or estimates, and a fabricated power all replayed and closed. `verifySearchClaim(state)` (`/campaign`) makes the claim again from the closed ledger alone, with no blob, and compares it byte for byte; it detects all five. `runSearch` runs it on every close and on every rerun of a closed ledger, throws on a mismatch, and returns it as `SearchRunResult.claimVerification`. The reference receiver returns it with a closed search.

### Added

- `scripts/search-sim.ts` gains `--binary` (pass/fail cells), `--minimize` (a minimized objective) and `--cost-scale X` (cells cost X times the lane's prior).

## [0.193.2] — 2026-09-25

### Fixed

- 0.193.1's release commit bumped `package.json`, `pyproject.toml` and `__init__.py` but missed `clients/python/uv.lock`'s own `agent-eval-rpc` package entry, so `verifyVersionLock` failed the publish workflow (`uvRoot=0.193.0` against `npm=0.193.1`) before the npm publish step ran. 0.193.1 was never published to any registry — this release carries the same content, correctly locked.

## [0.193.1] — 2026-09-25

### Fixed

- `CREDENTIAL_DETECTORS`' provider-branded prefixes (`sk-ant-`, `AIza`, `ghp_`, `xoxb-`, `AKIA`, `hubcap_`, `eyJ`…) required a leading `\b`, which does not fire between two word characters — a token glued to preceding text by an underscore or letter, in an attribute **key** as well as a value (`env.GITHUB_TOKEN_ghp_<token>`, `BACKUP_AKIA<key>`), passed both `redact()` and `assessShareSafety()` unflagged. Dropped the leading `\b` on the branded prefixes.
- `walk()`/`scan()` classified an object key only for a CREDENTIAL shape, never `detectPersonalData(key)`, so a key like an email address (`{'alice@corp-example.com': 3}`) passed as SAFE under every profile. Also dropped the same leading-`\b` gap on `huggingface-token`, `npm-token`, `gitlab-token`, `groq-key`, `xai-key` and bare-`sk`-key.
- `detectCredential` ran on the full string before the size cap applied, and `url-credentials`/`secret-assignment` had unbounded quantifiers, so adversarial text with no real credential could block the exporter/uploader's event loop for tens of seconds (measured ~59s on 256 KiB with no `://` at all). Bounded both regexes and what the value-shape detectors scan.
- `containsKnownSecret` only matched a known secret's raw/base64/base64url/URL-encoded forms as a substring; `Authorization: Basic <base64(user:key)>` survived as SAFE even with the key passed as a `knownSecret`, because userinfo's 3-byte base64 group alignment means the secret's own base64 form is generally not a substring of the surrounding base64. It now also decodes an embedded base64 span and checks the secret against the decode.
- `redact()`'s `data:` URI check matched by prefix instead of requiring the whole string to be the URI, so a `data:text/plain;base64,…`/`data:application/json;base64,…` value with a live credential in its decoded payload was always classified as opaque media. The check now requires the whole string to be the URI, and `text/*`/`application/json` payloads are decoded and scanned.
- `summarizeExecutionMeasurements` counted only `LLM` spans as model calls, so an `EMBEDDING` or `RERANKER` span's own tokens dropped out of the run total whenever a chat call anywhere in the same run also reported tokens — a real undercount (5100 measured as 100 on a trace with one 100-token chat call and one 5000-token embeddings call), not the aggregate-token-loss bug 0.191.0 already fixed. Classify model calls with the contract's `isModelCallKind` (`@tangle-network/agent-trace-contract@^1.3.0`; `LLM`, `EMBEDDING`, `RERANKER`) instead of `kind === 'LLM'`.
- `never`, `atMost`, `tokensAtMost` and `retrySafe` passed vacuously when a scoped trace had zero TOOL or LLM spans because the exporter never captured any, reading "never captured" as "none happened"; these rules now require capture evidence first and error via `CaptureIntegrityError` otherwise. A malformed `attr` matcher (an incomplete `SerializedRegex`, a bare `oneOf`) was accepted and then compared by reference, so it silently matched nothing; `assertPredicate` now validates every non-primitive `attr` value as a complete matcher shape.
- `diagnoseSpans`' `NOT_BUILT` reasons for `loop-convergence` and `steering-chain` said only that this engine has no such analysis; they now also name where the capability is built (`@tangle-network/traces`' `loop-analysis.ts`), matching the pattern `tree-comparison`'s reason already used — traces' own conformance table marks all three built, so the two reports no longer read as contradicting each other.
- `REDACTION_VERSION` → `2.4.0`.

## [0.193.0] — 2026-09-25

### Added

- A search with a test split ends in its claim ([search ledger](./docs/search-ledger.md#the-claim)).
  When expansion stops, `runSearch` fixes the claim's design before any test cell exists (`planSearchClaim`, stored as the `claim-plan` blob of the `claim` operation): at most 3 finalists that scored every selection unit and beat the root there, ranked by selection mean; the estimator; and a power check that simulates the claim's own `decidePairedPromotion` call at the claim's `minimumEffect` with the search's pooled selection variance (`pairedPromotionPower`).
  The finalists are decided `finalist`, the root's and their test cells run together ahead of everything else, and `decideSearchClaim` tests each finalist against the root at Bonferroni confidence `1 - 0.05 / k`.
  A test split that cannot resolve the minimum effect closes as `test-cannot-resolve` with no test spend.
  In 200 simulated 50-node searches in which no node differs from the root (12 selection and 24 test units, minimum effect 0.1), the claim shipped 5 times: 2.5 %, Wilson 95 % interval [1.1 %, 5.7 %]; per finalist, 5 of 584 tests promoted. With one child planted 0.15 better, it shipped a truly better node in 200 of 200.
- The divergence rule: a node whose train mean rose over its parent's while its selection interval against the parent lies wholly on the worse side is decided `invalid` with rule `divergence` (`searchDivergence`), and never becomes a parent or a finalist.
- `searchClaimReserveUsd({ testTasks, reps, cellUsd })` sizes `budget.reservedClaimUsd`; `SearchRunResult.claim` returns the claim.
- `renderSearchSummary(state, { split })` (`/campaign`) renders a search as compact text: the leading nodes against the root, recently discarded nodes with the measurement that discarded them, and recent proposals; `agent-eval search show <ledger>` verifies a ledger and prints it. `ProposeContext` gains `parents`, `train` (a `searchProposerView`, which reads only the train split) and `summary`, and `runOptimization`'s proposal step fills all three.
- `scripts/search-sim.ts claims` runs many simulated searches on in-memory ledgers and tallies their claims; `--null`, `--plant-gain`, `--plant-divergence`, `--test` and `--min-effect` shape them.

### Changed

- **Breaking:** `runSearch` refuses to start a search with a test split that has no selection split, no claim `minimumEffect`, or an unpinned judge, and, under a cap, one whose `reservedClaimUsd` cannot hold the root and 3 finalists on every test task or whose cap cannot also cover the root and one screening round.
- **Breaking:** the `search-closed` claim records its `rule`, family-wise `confidence` and `reason`; its power check records the target power, finalist count, pooled variance and estimator; each finalist records its deciding `test` (pairs, confidence, method, delta, interval).
- **Breaking:** `SearchAllocator` declares `reps`, the repeats the claim's test cells run at.
- The projector refuses a finalist that is the root, a fourth finalist, a finalist decided after a claim cell, any operation, node, edge or non-claim cell after the first finalist, an edge from a node decided `invalid`, a claim that omits a finalist or tests one at the wrong Bonferroni confidence, and a `ship` claim without a pinned judge or with a test unit the root or the shipped finalist did not score.
- `operation-started` binds its artifacts, which `SearchOperation.artifacts` lists before the recorded ones.
- Migration: add `reps` to a custom allocator; give a search with a test split a selection split, `objective.claim.minimumEffect`, a pinned `objective.judge` and, when capped, `budget.reservedClaimUsd` of at least `searchClaimReserveUsd(...)`.

## [0.192.0] — 2026-09-25

### Added

- `runSearch` (`/campaign`) is the one search kernel: an event-driven loop with no generation barrier that separates where to expand (`SearchPolicy`), where to spend rollouts (`SearchAllocator`) and what to claim ([search ledger](./docs/search-ledger.md#run-a-search-the-kernel)).
  A lane that frees up takes the next allocated cell (claim, then rung and root, then screen, then train); the policy proposes when no cell waits and the cap admits one proposal and its expected screens.
  Its ports are an executor (`lanes`, `place`, `run`, `adopt`), a proposer, and an artifact codec.
  Every reservation passes the ledger's admission rule before it is asked for: a hard lane holds its enforced per-cell maximum, an estimate lane 1.5 times the p99 of its settled cells once 20 settled (else its prior), and spend above a hold is recorded as overspend.
  The ledger is the only checkpoint: rerun on an open ledger, the kernel records an interrupted proposal as failed at an unknown cost, finishes a recorded proposal from its stored output, and offers every unsettled cell to `executor.adopt` before it runs it.
  Killed with SIGKILL 8 times at random ledger positions, a simulated search (7 nodes, 56 cells, 10 % environment faults, an $8 cap, estimate lanes) resumed to the same nodes, edges, cells, scores, decisions and close as an uninterrupted run; 10 attempts that finished before a kill were adopted, none finished twice, and committed spend ($2.55) stayed within the cap plus recorded overspend ($0.18).
  A real `runOptimization` (runCampaign, CostLedger, cell cache, file ledger; 7 nodes, 28 cells) killed 6 times, once inside a proposal, returned the same winner and generations as an uninterrupted run and dispatched the same 28 cells to completion.
  With 1.5 s cells on 4 slots, all 4 slots were busy for 93 % of the time any cell ran.
- `incumbent({ patience })` and `crowdedFrontierParent({ seed })` are `SearchPolicy`s; `uniform({ reps })` is the fixed-plan `SearchAllocator`.
- `SearchStateView.budget` gives the admission rule's room (`headroomUsd`, `claimReserveUsd`), and `SearchOperation` carries its recorded outcome and artifacts.
- `SearchRecorder.readBlob(ref)` reads a stored blob back and checks its digest and length.
- `openSearchLedger({ store })` keeps a ledger in an in-process text store (an in-memory `CampaignStorage`) for runs without a filesystem, with the file ledger's chain, parse and state rules.
- `scripts/search-sim.ts` runs the real kernel over a seeded synthetic objective, proposer and executor; `kill-resume` SIGKILLs it at random ledger positions and compares the resumed search with an uninterrupted one.

### Changed

- **Breaking:** `runOptimization` is a search on the kernel with `incumbent()` (or `policy`) and `uniform({ reps })`.
  Its search ledger is always written (`<runDir>/search/ledger.jsonl`, held in `storage` unless that is the filesystem, or where `searchLedger` puts it), and `searchHistory` is always returned.
  Running it again on the same run directory continues an interrupted search and reruns nothing that settled; after a closed search it starts the next one beside it.
  A generation is one proposal of `populationSize` candidates; each candidate runs one cell at a time on lanes of `candidateConcurrency * maxConcurrency` slots.
  `analyzeGeneration` runs just before the proposal it feeds, inside that proposal's operation, so its spend is booked there.
  A candidate identical to a surface the search holds is a second edge into that node and is not measured again; it used to throw.
  The kept surface is the policy's leader: the candidate that scored every scenario and beats the leader on the scenarios they share.
- **Breaking:** `selfImprove({ selectParent })` is `selfImprove({ policy })`, and `ProposeContext` gains `operator`.
- `CampaignStorage.kind` names a filesystem or memory storage.
- Migration: replace `selectParent: crowdedFrontierParent({ seed })` with `policy: crowdedFrontierParent({ seed })`; drop `selectionRankKey` (a domain metric belongs in the judge's composite, which the leader rule ranks); read a candidate's lineage from the search ledger's edges and its contrast from `estimateNode(state, nodeId, { against, split: 'train' })` instead of `parentSurfaceHash`, `parentComposite` and `observedDeltaFromParent`.

### Removed

- The generation loop body of `runOptimization`, its `compareRankKeys` promotion and the `selectionRankKey` option, `compareRankKeys`, `assertFiniteRankKey`, the `ParentSelector` and `ParentSelectionContext` types, and `OptimizationSearch`.
- `GenerationCandidate.ci95` (always null), `parentSurfaceHash`, `parentComposite` and the unpaired `observedDeltaFromParent`, with their `LoopProvenanceCandidate` copies and span attributes.
- The `runOptimization`, proposal-findings, parent-selection, loop-provenance-integrity and `selfImprove` unit tests. The proof is the search simulator's kill-resume run and a real `runOptimization` (runCampaign, CostLedger, cell cache, file ledger) killed and resumed against an uninterrupted run.

## [0.191.0] — 2026-09-25

### Changed

- **Breaking:** span classification and the attribute key lists come from `@tangle-network/agent-trace-contract` (`resolveSpanKind`, `declaredSpanKind`, `SPAN_KINDS`); agent-eval's own copies are gone (#823).
  The analyst shows the declared OpenInference kind, agent-eval's own spans export as `RETRIEVER` and `UNKNOWN` where they wrote `CHAIN` and `SPAN`, and a legacy `SPAN` kind is still accepted (and normalized to `UNKNOWN`) on read — but `TraceAnalystSpanKind` (now an alias of the contract's `SpanKind`) no longer has a `'SPAN'` member, so a consumer whose own code returns or type-checks the string `'SPAN'` against `TraceAnalystSpanKind` fails to compile on this version. `Intelligence`'s `pg-trace-analyst-store.ts` `inferKind` and `agent-builder`'s `d1-trace-analysis-store-adapter.ts` mapping both do this today; replace those with the contract's `declaredSpanKind`/`resolveSpanKind` before bumping past 0.190.1.
  Both OTLP intakes decide model calls and aggregates from one span kind, so an undeclared agent or workflow span no longer sums its children's tokens a second time.
- **Breaking:** the hosted wire ships search ledgers, not eval-run snapshots ([hosted ingest spec](./docs/hosted-ingest-spec.md)).
  A producer uploads each blob an entry names (`PUT /v1/search-blobs/<sha256>`), reads the store's head (`GET /v1/ingest/search-ledger/<searchId>/head`), and posts canonical ledger lines from there (`POST /v1/ingest/search-ledger`, at most 1,000 lines or 1 MiB).
  A store answers `409 sequence_gap` or `409 chain_conflict` with its head; `admitSearchLedgerBatch` is that rule, and the wire's zod schemas are exported from `/hosted`.
  The client waits for `Retry-After` on 408, 429 and 5xx responses in TypeScript and Python.
- **Breaking:** `selfImprove({ hostedTenant })` ships the run's search ledger while the loop runs, so in proposer mode it requires `searchLedger`; in method mode it ships the ledger the method recorded.
  It no longer posts a baseline-and-winner summary, and `hostedLabels` is gone.
- Search blobs the recorder writes are addressed by `pathToFileURL(path).href`, which is the old `file://<path>` form for every path without spaces, `%` or `#`.
- Migration: pass `searchLedger: { ledger: openSearchLedger({ path, searchId }), identity }` next to `hostedTenant`, or ship a ledger yourself with `shipSearchLedger` or `agent-eval search ship <ledger> --run-kind optimization|eval`. Read runs from the store's search pages instead of `/v1/runs`, and compare two nodes of a search with `estimateNode` instead of `diffRuns`.

### Added

- `shipSearchLedger` and `startSearchShipper` send a search ledger to a hosted store from the store's head: blobs first, batches after, a resend from the store's head after a gap, and `SearchShipConflictError` on a fork. `startSearchShipper` tails the file while the search runs.
- `agent-eval search ship <ledger> --run-kind optimization|eval [--content full|digests]` ships or resumes a ledger to the store in `TANGLE_INGEST_URL`.
- `parseSearchLedgerLine` verifies one stored line (schema tag, schemas, canonical bytes, entry hash, search) for a store that receives lines one batch at a time.
- The reference receiver in `examples/hosted-ingest-server/` implements the search-ledger routes with `admitSearchLedgerBatch` and `SearchState`.

### Removed

- The eval-run wire: `EvalRunEvent`, `EvalRunGenerationSnapshot`, `EvalRunCellScore`, `EvalRunStatus`, `IngestEvalRunsRequest`, their schemas, `InsightReportSchema`, `HostedClient.ingestEvalRun` and `ingestEvalRuns`, and the Python `EvalRunEvent`, `EvalRunGenerationSnapshot`, `EvalRunCellScore`, `ingest_eval_run` and `ingest_eval_runs`.
  Every shipper posted only the baseline and the winner, so a store never saw the search.
- `diffRuns`, `diffGenerations`, `diffRunBaselineToWinner` and their types, which paired two eval-run events by generation index; the census found no caller outside this package's tests.
- The winner-only shippers in `selfImprove`, its method mode, and `emitLoopProvenance`, which still ships its trace spans.
- The hosted client's mocked transport, environment-mapping and eval-run round-trip tests. The proof is the shipper against the reference receiver over HTTP: a real VerticalBench climb ledger, `Retry-After`, a lost response, a kill and resume, a store restart during a live `selfImprove`, a fork, and 100,000 entries.

## [0.190.1] — 2026-09-25

### Fixed

- The redaction core's `data:` URI check matched on the string's prefix, so a `data:text/plain;base64,…` or `data:application/json;base64,…` value was always classified as opaque media, even when its decoded payload held a live credential. The check now requires the whole string to be the URI; `text/*` and `application/json` payloads are decoded and scanned (JSON by the same key classification as any other object), and an undecodable payload fails closed.
- Added credential detectors for `hf_`, `npm_`, `glpat-`, `gsk_`, `xai-` and bare `sk_<hex>` (ElevenLabs-style) tokens, a `Cookie:` header, and an upper-case env-var assignment (`DB_PASSWORD=…`) that no longer requires the value to mix letters and digits or be 12+ characters.
- `REDACTION_VERSION` → `2.2.0`.

## [0.190.0] — 2026-09-25

### Added

- `askTraceQuestions` (`/analyst`) asks many questions of one trace store in a bounded pool under one shared `CostLedger`, and runs an independent verifier on every admitted finding.
  Each question is one `runTraceAnalyst` call, so a finding still needs its minimum distinct citations (default 2), each resolvable in the store.
  The verifier reads the claim through `citedSpansOnly`, a store that exposes exactly the cited spans and refuses every wider read; a finding it does not support is returned with `verified: false`.
  One failed question never stops the others; its failure is its outcome.
  It is the question runner of the agent-runtime continuation panel (discovery discovery note 38, section 5), and `traces ask` can call the same code.

### Changed

- **Breaking:** the search ledger records a search as nodes, edges and cells instead of candidate slots.
  Its schema tag is `tangle.search-ledger.2026-09`; a ledger under any other tag, including `tangle.search-ledger.v1`, is refused with the tag named and is not translated.
  Events: `search-opened`, `operation-started`, `operation-recorded`, `node-registered`, `edge-recorded`, `cell-allocated`, `cell-settled`, `cell-cancelled`, `node-decided`, `search-closed` ([search ledger](./docs/search-ledger.md)).
  A node is content-addressed (`searchNodeId(searchId, artifactDigest)`), so a re-proposal is a second edge into it; an edge's attribution is `explicit`, `correlated` or `unknown`; a cell is one node on one task in one split at one repeat, and its attempts run `cellId:attempt`.
  The ledger enforces the split seal (only the root and finalists run test cells), held-out test units, retries only after a retryable error, and a dollar admission rule over committed spend, open reservations and the claim reserve.
- **Breaking:** `SearchState` replaces the replay projection.
  `ledger.state()` and every `append` return a `SearchStateView` whose audit holds counts and sums only, and whose node, edge, cell and unit-score reads go to live indexes; a view read after the ledger moved on throws.
  Taking a view costs the same at any search size: apply plus snapshot measured 2.6 to 5.6 µs per entry across a generated 100,000-entry search, and `FileSearchLedger.append` CPU stayed at 2.8 to 3.0 ms from the first to the 2,000th append.
  `state.lineage(record.search)` is the `searchLineage` resolver `mintRolloutRows` takes.
- **Breaking:** `openSearchLedger({ path, searchId })` replaces `campaignId`, and `ledger.state()` replaces `replay()`.
- **Breaking:** `SearchRecorder` writes a search as it runs: `open`, `registerNode`, `recordEdge` (the rationale and label are redacted with the `share` profile; one diff blob per parent), `allocateCell`, `settleCell` (optionally binding the attempt's RunRecord, whose coordinates must match), `cancelCell`, `startOperation`, `recordOperation`, `decideNode`, `close`, and `receipt`.
  Content goes to content-addressed blobs beside the ledger.
- **Breaking:** `runOptimization({ searchLedger })` records live through the recorder: the baseline as the seeded root with its cells, one candidate-generation operation per generation, one node and `explicit` edge (with the proposer's redacted rationale and the parent-to-child surface diff) per candidate, cells allocated before each campaign and settled after it, and one decision per node.
  Its scenarios are the train split, and it makes no claim.
- **Breaking:** `gepaOptimizationMethod({ searchLedger })` records GEPA through `importGepaPopulation` (population entries as nodes with `correlated` edges; collapsed duplicates reported) and `importExternalEvaluations` (every callback evaluation as an `external` cell; a candidate GEPA kept out of its population gets an `unknown` edge and is decided `pruned`).
- **Breaking:** a `SearchHistoryReceipt` (schema `2026-09`) is built from the ledger's bytes by `createSearchHistoryReceipt({ producerId, runId, ledger })`, binds their raw SHA-256, and is complete exactly when the ledger holds `search-closed`.
  `require-complete` therefore means the search closed with every cell, operation and node accounted for.
  `assertSearchHistoryMatchesState` replaces `assertSearchHistoryMatchesReplay`.
- Migration: rebuild a search's ledger with the recorder; there is no translation from the candidate-slot format. Replace `openSearchLedger({ campaignId })` with `searchId`, `replay()` with `state()`, `recordCandidatePopulationSearch` with `importGepaPopulation`, and read counts from `state.audit`.
- The diagnosis engine's skipped arm-vs-arm comparison now says where that comparison lives: `diffSteps` from `/pipelines`, which `traces diff <file>#branch=<a> <file>#branch=<b>` runs.
- A trace contract's `run.requireCompleted` passes only for a run whose status is `completed`; a failed or aborted run now fails it.
  It used to accept any terminal status, so a run that ended in an error passed.
  Lint reports `run.completed-not-allowed` when `allowedStatuses` excludes `completed`.
- `REDACTION_VERSION` is `2.1.0`, because the `json-secret` detector and in-place known-secret removal change what the redaction core removes.
  Work keyed on the version, such as a traces upload's dedup identity, sees the change.
- `knownSecrets` are cut out where they stand instead of replacing the whole string, so `redactText('cleanup failed: <key> was still set', { knownSecrets: [key] })` keeps `cleanup failed:` and `was still set`.
  A whole-string base64 payload that holds a known secret at any byte offset is still replaced whole, and value shapes such as bearer tokens still replace the whole string.


### Removed

- The candidate-slot ledger: `SearchPlan`, candidate slots, `search-planned`, `search-plan-extended`, `candidate-registered`, `candidate-slot-closed`, `task-attempted`, `candidate-decided`, `search-completed`, `lineageNodeId`, `SearchLedgerReplay`, `SearchLedgerAudit`, `search-ledger-projector.ts`, and `recordCandidatePopulationSearch`.
- The search-ledger, search-history receipt, `runOptimization` ledger and comparison-history unit tests. The proof is the two real VerticalBench GEPA climbs imported through the recorder and the GEPA importer, replayed from bytes, and checked against every invariant.

### Added

- `estimateNode(state, nodeId, { against, split })` is the one statistic of a search node ([search ledger](./docs/search-ledger.md#estimates)).
  It averages cells inside their units, pairs the units both nodes scored, and runs `pairedDeltaTest` on the per-unit deltas: `none` below 2 pairs, `insufficient` below 6, `descriptive` (interval as spread plus the exact one-sided sign p) below 20, and `bootstrap` from 20.
  The bootstrap is seeded from `cellSetDigest`, the digest of exactly the cells read, so equal cells give equal bits in any process and any row order; an all-equal sample is `indeterminate` and reports no interval or p.
  `estimateNodeFromCells` is the same computation over cells a verifier read from its own store, and `SEARCH_ESTIMATOR` names the estimator by a digest of its parameters.
  On the 38 paired rows of the 2026-08-08 prime-vs-dspy CodeTraceBench report it gives delta 0.1386, interval [0.0636, 0.2167], against the report's 0.1385.
- `searchPosterior(state, { split })` gives every node a normal posterior on its improvement over the root: its mean per-unit improvement, and the search's pooled between-unit variance divided by its shared units.
  It takes 295 ms CPU over 100,000 screened nodes.
- `NodeEstimate.indeterminate`; `SearchStateView.scoredCells`, `hasNode` and `nodeIds`; `searchUnitScores`.
  A unit's mean now sums its cells in cellId order instead of settlement order.
- Trace contracts check what the harness enforced and whether a call repeated a side effect.
  `tools.enforced: true` (the `toolsOffered` rule) reads the tools offered to the model from the OTel GenAI `gen_ai.tool.definitions` attribute.
  It fails when no span records them, when a call names a tool that was never offered, or when the harness offered a tool that `tools.allowed` does not declare.
- `retries: { reads, writes }` (the `retrySafe` rule) treats a tool called again with the same arguments as a repeat of its side effect.
  Reads may repeat, a write may repeat only when every call carries one idempotency key at its `idempotencyKey` pointer, and any other tool may not repeat.
  The key is left out of the comparison, so a retry under a new key still counts as the same charge.

- The redaction core's `json-secret` detector removes a quoted credential field with a quoted value inside serialized text, such as `{"password": "hunter2"}`, whatever the value's length. Placeholders (`$VAR`, `{env:VAR}`, `[REDACTED…]`) and prose descriptions do not match.

- `/ledger-core` `FileLedgerJournal` can cache a projector snapshot at its trusted head, so opening a large journal only does its expensive work — the codec's own row parsing and the domain projector's `apply` — on the tail after the cache, not the whole file.
  A codec opts in with `snapshotProjection: { serialize, restore }`; `projectorSnapshot: { everyEntries }` on `FileLedgerJournalOptions` refreshes the cache every that many entries past the last one, on a pinning append or an explicit `pinTrustedHead()`.
  Opening still verifies the generic hash chain of every row up to the cached checkpoint — self-consistency and chain linkage, the two checks every row already gets — so tampering anywhere before the checkpoint is refused exactly as a full replay would refuse it; only the checkpoint row and the true tail go through the codec.
  Measured with a snapshot proof script (since removed) against real hash-chained journals: a snapshot-seeded open always matched a full replay's projection exactly, and used 6.00x less CPU at 300 entries (11.1ms vs 66.7ms, checkpoint at 250), 3.26x less at 1,200 (68.4ms vs 222.8ms, checkpoint at 1,000) and 3.49x less at 4,000 (143.3ms vs 499.5ms, checkpoint at 3,500); the ratio tracks how much of the file the checkpoint covers, since both opens still read every byte — the chain check does not skip any of them (`~/webb/_wt/_mq-notes/E12-proof/`).
  Same-length tampering of a row before the checkpoint is refused, identically to a full replay of the same bytes; tampering after it, in the true tail, is still caught too.
  No existing codec (`search-ledger`, `final-evidence`) opts in yet; this is the ledger-core mechanism only.

### Fixed

- `run.requireCompleted` no longer treats an unknown run as completed. A root span's status is now inferred as `completed` only from a declared `run.status` attribute; a span that ended without an error but with no declared status is `unknown`, and `requireCompleted`/`allowedStatuses` fail it instead of passing it. This closed a gap where a trace reader that saw no terminal record (a killed job, a truncated stream) exported an OK-status root span that the gate read as completed.
- A `run` rule with `requireCompleted: false` and no other check, an empty `tools.maxCallsPerTool: {}`, and an empty `llm: {}` are now rejected as checking nothing, instead of compiling into a rule that always passes. The declarative form also rejects `run.requireCompleted: false` outright, matching `tools.enforced`.
- `retries` now fails a declared write whose own call errored (a timeout included) and carries no idempotency key, independent of whether a repeat is detected by exact-argument grouping. This catches a retry the grouping missed because it re-encoded an argument's value.
- `llm.maxTotalTokens` now counts cache-read and cache-write tokens alongside prompt and completion tokens. A cache-heavy call's `llm.token_count.prompt` attribute carries only the uncached remainder, so the ceiling used to pass runs at a small fraction of their real token spend.

### Removed

- `createOtelExporter`, `createOtelTracingStore` and their types (`OtelExporter`, `OtelExportConfig`, `ExportableSpan`) are gone from `/traces`.
  The exporter never read the collector's response and dropped a failed batch in an empty `catch`, with no size limit on its queue.
  No repository in the 2026-08-21 consumer sweep imported either function.
  Post `exportRunAsOtlp` output yourself, or stream with `createOtelExporter` from `@tangle-network/agent-runtime`, which counts written and dropped spans.

## [0.189.0] — 2026-09-24

### Added

- `RunRecord.search` (`{ searchId, nodeId, cellId, attempt }`) places a run at one attempt of one search cell; the validator requires `runId` to be `searchCellRunId(search)`, which is `cellId:attempt`.
- `RunRecord.traceRef` (`{ traceId, execRunId? }`) points at the run's trace and execution tree; a minted rollout line sets `artifacts.transcript_ref` to `trace:<traceId>`.
- `RunCostProvenance` gains `{ kind: 'lower-bound', usd: null, knownLowerBoundUsd }` for a run whose receipts prove only part of its spend.
  `costUsd` stays null, so no reader of the total takes a floor for a total; `runCostFloorUsd(record)` returns the proven spend.
  A $0 floor is refused; write it as `uncaptured`.
- `mintRolloutRows` takes `searchLineage(search) => { depth, ordinal, rep, containingRunId }` and fills `generation`, `candidate_index`, `task.rep` and `parent_rollout_id` from it.
  A record with `search` and no `searchLineage` is refused.
- `InsightReport.costQuality.provenance.lowerBound` (`{ n, floorUsd }`) counts lower-bound runs and sums their floors, separate from totals.

### Changed

- `/ledger-core` `FileLedgerJournal` verifies incrementally.
  An instance verifies its whole file on its first call, then each append or replay checks that the head row it verified is still in place and reads, verifies, and projects only the rows past it.
  An append reads one entry's bytes instead of the whole file, so writing a ledger costs O(n) instead of O(n²); `openSearchLedger` and `openFinalEvidenceLedger` gain the same speed.
  At 20,000 entries an append read 571 bytes instead of 10,852,776 (a journal-load script (since removed)).
  A replaced, shrunk, or rewritten head is verified whole again; a same-length rewrite of earlier rows is refused by the next new instance, not by one already open.
  A new entry passes through the codec's own row parse before it is written, so a journal never writes a row it would refuse to read.
  Entries are deep-frozen; code that mutated an entry or event from a replay now throws.
- **Breaking:** `LedgerProjector.finish(entries)` is now `snapshot()`.
  One projector lives across appends, so a projector keeps what it needs from `apply` and its snapshot must not alias state a later `apply` mutates.
- **Breaking:** `FileLedgerJournal.replay()` and `replayLedgerText()` return the projection itself.
  Migration: replace `(await journal.replay()).projection` with `await journal.replay()`, and keep entries in the projector when a caller needs them.
- **Breaking:** `campaignToRunRecords` ids runs `${candidateId}:${cellId}`.
  A campaign cell id is `${scenario}:${rep}`, so a baseline and a candidate over the same holdout produced the same run ids.
- **Breaking:** `campaignCellToRunRecord` keeps a proven subtotal as a `lower-bound` cost instead of replacing it with `defaultCostUsd`; the default now applies only to a cell that proved no spend.
  The duplicate `outcome.raw` keys `cost_observed`, `cost_estimated`, `cost_uncaptured` and `cost_known_subtotal_usd` are gone; read `costProvenance`.
- **Breaking:** rollout `generation` is the node's search depth (the root is 0) and `candidate_index` its registration order; both are null outside a search.
  The unused `-1 = baseline` convention is gone.
- Migration for the lower-bound kind: a `switch` over `RunRecord.costProvenance.kind` needs a `lower-bound` branch, and a reader of the total reads `costUsd` or `costProvenance.usd`, which are null for both unknown kinds.
- `analyzeRuns`, `HeldOutGate`'s cost ceiling and `evaluateReleaseConfidence` treat a lower-bound cost as an unknown total.

### Removed

- `/ledger-core` `LedgerReplayResult`; `replay()` and `replayLedgerText()` return the projection.
- The RunRecord, rl-adapter, run-profile-matrix and campaign cost unit tests; a real climb's records through the validator, mint and `analyzeRuns` are the proof.

## [0.188.0] — 2026-09-24

### Added

- `precedes` and `neverUnless` take `{ order }`: `start-order` (default), `finish-before-start`, or `all-occurrences`.
- New trace-contract operators: `atMost(p, max)`, `tokensAtMost(p, max)` (an unknown token count fails), `run({ requireCompleted, allowedStatuses, maxDurationMs })` (unknown statuses are rejected), and `argument(p, { pointer, check, occurrence })`, an RFC 6901 JSON Pointer check on tool-call arguments that fails when the arguments were not captured.
- Predicates gain `kind` (read through agent-trace-contract's classifier), `model`, `not`, and the `{ oneOf: [...] }` matcher.
- A contract can be scoped to one subtree with `scope({ root })`, and can list `alternative(id, ...)` rule sets of which one must pass.
- `evaluateTraceContract` and the contract types are exported from the package root.
- `/diagnosis` `rankFirstFailure()` names the first failure of one run by a fixed precedence: the innermost failing span, then a failed `agent.outcome`, then an explicit `none`.
  Failures that ended at the same instant, or without an end time, are `ambiguous` rather than ordered by guess.
  The failing span's message is classified by the failure taxonomy, so its `blame` separates machine and provider failures from the agent's own.
  `diagnoseSpans` reports one per run as `facts.firstFailures`.
- `/pipelines` `diffSteps()` diffs any two step lists, and `diffStepsFromSpans()` orders one run's flat OTLP spans for it, so trace consumers share one diff.
- `compileTraceContractSpec()` compiles a declarative JSON contract (`run`, `tools`, `llm`, `scope`, `alternatives.anyOf`, low-level `rules`) onto these operators.
  Parsing is strict: an unknown key or status is an error that names the closest known word.
  `lintTraceContractSpec()` reports contradictions and likely mistakes, and `explainTraceContract()` states each rule in one line.
  See `docs/trace-contracts.md`.
- `/traces` owns the one redaction core ([docs/redaction.md](./docs/redaction.md)): `redact(value, { profile })` with `default`, `share` and `strict` profiles and per-profile string byte caps, `redactText`, and `classifyKey`, which normalizes camel, kebab and dotted field names and keeps token counts (`inputTokens`, `max_tokens`, `token_count`) and names such as `author`.
  A string that holds a credential (bearer, JWT, `sk-`, `sk-ant-`, `AIza`, `gh*_`, `AKIA`, PEM, `key=value` and others) is replaced whole.
  `knownSecrets` removes exact values in plain, base64, base64url and URL-encoded form.
- `assessShareSafety`, `redactForShare`, `combineVerdicts` and `shareAllowed` give a share verdict of `SAFE`, `SAFE_WITH_WARNINGS`, `UNSAFE` or `UNKNOWN`; `redactForShare` re-scans the redacted output, and a part the scanner cannot read makes the verdict `UNKNOWN`.
- `pnpm redaction:corpus` runs the core over `scripts/redaction-corpus.json`, the must-flag and must-not-flag cases (including agent-inspect's safety corpus, MIT).

### Changed

- `TraceEmitter` never throws a failed store write into the traced run.
  It counts written and dropped writes, reports each failure to `onCaptureError` (default: one process warning), and writes the counts onto the Run as `capture` when it ends.
  `assertRunCaptured` reports `dropped_writes` for a run whose producer dropped records, so an incomplete run no longer reads as a shorter one.
- `TraceEmitter.within` runs its callback in its own async context, so parallel `within` calls parent their own children without passing `parentSpanId`.
  `currentSpanId()` names the span a new span would be parented to.
- Trace contracts no longer pass when a required step never ran.
  `precedes(a, b)` now fails when either endpoint is missing.
  For the conditional form ("every `b` needs an earlier `a`; a run without `b` passes"), use `neverUnless(b, a)`, which keeps that meaning.
- Ordering rules read timestamps only.
  A span whose needed `startedAt` or `endedAt` is missing fails the rule; array position is no longer taken as time, and mixed timestamps no longer throw for rules that do not order.
- Every rule reports `pass`, `fail`, or `error` in `ContractVerdict.ruleExecutions`.
  A rule whose predicate throws, or a scope that selects no unique subtree, is `error`; the verdict's `status` is then `error` and it is never valid.
  Errored rules are absent from `scores` rather than scored 0.
- `/pipelines` `firstDivergenceView` pairs steps by id, then by position with the same name and kind, then by name and kind anywhere, instead of by index alone.
  One inserted step no longer marks every later step as diverged.
  The report adds `diff`: paired steps with their field differences, steps only in A or only in B, and a first divergence classified as `changed`, `replaced`, `only-in-a`, `only-in-b` or `reordered`.
  Paired steps now also compare `status`, so a step that failed in one run and passed in the other is a divergence.
  The unused `stepEquals` option is removed.
- Every trace analyst tool (`buildTraceAnalysisToolDescriptors`) now ends its description with `UNTRUSTED_TRACE_TEXT`, a warning that returned trace text is untrusted evidence and never instructions.
  Before, only `readSpanSource` warned.
  Each descriptor also declares `readOnly: true` and `idempotent: true`, so a transport such as an MCP server publishes them without restating them.

### Removed

- **The rule-list redactor is replaced by the redaction core.** Removed `DEFAULT_REDACTION_RULES`, `RedactionRule`, `redactString` and `redactValue` (root and `/traces`), and `/diagnosis` `DIAGNOSIS_SECRET_RULES`, `holdsSecret`, `redactSecrets`, `redactSecretsDeep`, `SECRET_ASSIGNMENT_PATTERN` and their types. `RedactionReport` now has `byDetector` and `findings` instead of `byRule`, and `REDACTION_VERSION` is `2.0.0`. **Migration:** `redactValue(v)` becomes `redact(v).value`, `redactString(s).output` becomes `redactText(s)`, and a custom rule list becomes `knownSecrets` or a case in the corpus. `defaultProviderRedactor` now runs the core, so a credential header keeps its name with a `[REDACTED:credential-key]` value, and `redactedFields` holds JSON Pointers.
- **`ExperimentTracker` and its git-provenance/persistence machinery are gone.** Removed `ExperimentTracker`, `fileExperimentStore`, `inMemoryExperimentStore`, `Experiment`, and `ExperimentProvenance` (root and `/experiment`). The class had no in-repo, agent-runtime, blueprint-agent, or agent-dev-container caller — a manual experiment becomes a search with `proposer.kind: 'human'` in the upcoming search-tree system. **Migration:** if you called `new ExperimentTracker({ store, provenanceReader })`, replace it with your own store (`create`/`addRep`/`list` become plain reads and writes of whatever you persist) plus `computeExperimentStats` and `improvementVerdict` directly — those two pure functions, `ExperimentRep`, `ExperimentStats`, `ImprovementThresholds`, `ImprovementVerdictResult`, and `ExperimentVerdict` are unchanged and still exported from the package root (blueprint-agent's held-out gate uses them as-is). Provenance capture (`git rev-parse HEAD`, etc.) is no longer built in; shell out yourself if you need it.
- `contractJudge`, `matchSpan`, and `assertTraceContract`, which the package root never exported.
- The unit tests in the trace-contracts test; `traces check` over recorded sessions is the proof.

## [0.187.2] — 2026-09-24

### Added

- `/experiment` `joinProspectiveCanaryReceipts()` joins separate served assignment, checked outcome, execution, and settled billing receipts.
  It is off by default and rejects reused source units, orphan receipts, duplicate evidence sources, and incomplete provider-call billing joins.
  Unknown customer cost remains null; the host still verifies source authority, completeness, randomization, and the pre-traffic witness.

## [0.187.1] — 2026-09-24

### Added

- `/benchmarks` `createHarborBenchmarkAdapter()` and `readHarborTask()` import a Harbor dataset checkout (Terminal-Bench and others) as a `BenchmarkAdapter`.
  Items carry each task's instruction, timeouts, requested resources and declared artifacts.
  `evaluate` delegates to the caller's `grade` callback, which runs the dataset's own verifier; a verifier that did not run throws rather than scoring zero.
- `BenchmarkSource` gains `revision`, `rules` and `contamination`, so an adapter reports the exact upstream commit, the rules a result must follow, and its known training-data exposure.
- `/supervisor-run` reads the transcripts Runtime retained.
  The Runtime reader names the root stream, each worker's retained turn outputs (`turns`) and its native-session receipt (`nativeSession`), and checks each named blob on disk.
  The integrity report adds `transcript-incomplete` (closed workers that lost dispatched turns) and `native-session-unavailable` (closed workers without a native harness session, by Runtime's reason).

### Changed

- `transcript-unavailable` counts only rows with neither inlined messages nor a transcript reference, and reports the rows retained by reference.
  Before this, every Runtime node was counted, whatever Runtime had kept.
- Supervisor-run rollout rows carry only the patch and transcript artifacts a reader declares; they no longer derive paths from the run directory.

## [0.187.0] — 2026-09-23

### Added

- `/experiment` `sealRandomizedCanaryRule()` and `decideRandomizedCanary()` decide fixed-horizon live binary lift over all randomized assignments.
  A prospective protocol and independently verified frozen cohort bind the assignment roster, checked outcomes, raw traces, billed cost, and served identities.
  The result reports the nominal 95% headline and a separate family-adjusted guard; missing or unverifiable evidence refuses inference.
  Product cost and latency gates remain the release owner's decision.
- `partitionTrainSelectionTest(items, options)` (root): the three-way sibling of `partitionHeldOut`.
  It splits items into the disjoint train, selection and test sets that `compareOptimizationMethods` and Runtime `improve()` take.
  Assignment hashes each item's unit (`unitOf`, default the id), so fresh runs of one task never straddle two partitions and a unit keeps its partition as the corpus grows.
  Empty input, duplicate or empty ids, an empty unit, fractions outside (0, 1) or summing to 1 or more, and a partition below its floor throw.

## [0.186.2] — 2026-09-23

### Fixed

- Metadata-only diagnosis removes top-level status messages, error prose, tool argument aliases, and structured attribute values before a model reads spans.
  A customer's tool status message and argument aliases previously reached the model despite `contentIncluded: false`.
  Status codes and error counts remain available to the deterministic pass.

## [0.186.1] — 2026-09-23

### Fixed

- Diagnosis model trajectories include each span's start and end timestamps.
  The model contract instructs analysts to count overlapping tool calls once when estimating wall time.
  A customer run had described three concurrent calls as a 7.5-minute stall, although their combined wall interval was about 2.7 minutes.

## [0.186.0] — 2026-09-23
### Added
- `pairedPromotionPower({ n, alternative, calls, simulations, seed })` and `requiredPairsForPairedPromotion({ target, alternative, calls, minPairs, maxPairs })` (the first scanned n at the target, descriptive, and the first n whose Wilson lower bound reaches the target and is then certified by an independent simulation on a fresh seed, since a scan over many n gives Monte Carlo noise many chances to push one bound across; the whole curve and every refused candidate are returned): the joint power of one or more configured `decidePairedPromotion` calls under a registered alternative, computed by running the calls themselves on seeded draws from that alternative (#785).
  The alternative is a serializable joint law: cells drawn first, each with a probability, an optional pass/fail outcome per arm for the binary calls, and a law for the candidate-minus-baseline delta given the cell (`point`, `atoms` or `normal`).
  Every estimate carries its Monte Carlo standard error, a Wilson interval, the refusal and hold rates, and per-call rates by channel (`insufficient`, `indeterminate`, `exactTestVetoes`, `hold`) and by deciding method, so a gate sees which regime the call ran in and which channel bound.
  The closed forms that stood in for this (`mcnemarRequiredN`, `requiredPairedSampleSize`, `pairedMde`) each size a single channel the procedure may never run and under-size it where they do; they are unchanged and remain approximate floors.
- `PairedPromotionDecisionOptions.continuous`: declare the outcome continuous so `decidePairedPromotion` never infers a two-point support from the observed values and the sealed call's estimator is fixed before the data is seen. Under discovery's E1 alternative at 20 pairs, 5.4 % of 2,000 simulated samples (exact rate 5.54 %) re-routed to the score interval without it.

## [0.185.0] — 2026-09-23

### Added

- `/diagnosis` `diagnoseSpans(spans, context, options)`: the agent-failure diagnosis engine. Flat spans plus context in, a findings document out that validates against the diagnosis kit's `diagnosis-findings-v1` schema (`validateDiagnosisFindings`).
  Every input passes the secret filter first (`DIAGNOSIS_SECRET_RULES`: trace-archive's line-anchored credential assignment plus token shapes), and content attributes are dropped unless the context includes content.
  The deterministic pass reports the trace contract's capability table with the trace's own reasons, execution facts with token and cost accounting, and `observed` findings with measures and denominators.
  Model mode reads the runs with the most errors through the prime protocol, in whole segments when a run exceeds the inline budget; each `inferred` finding cites span ids that resolve to the segment it read, and every rejected row is recorded with its reason.
  `mode: 'deterministic'` makes no model call. The engine keeps no storage and makes no network call beyond the caller's transport.

## [0.184.0] — 2026-09-22

### Added

- `/rollout` `MintRolloutOptions.messagesOf`: an optional resolver of the full canonical `ChatMessage[]` for a run.
  When supplied, a missing or empty capture refuses the mint instead of falling back to the last model context.
- `/rl` `runRLCampaign` result carries `rolloutLines`, the canonical rows it minted.
- `/trace-analyst` `TraceInsightFinding.attribution`: an evidence-classed, byte-backed customer attribution (`validated-request-response`, `authoritative-execution`, `paired-corrected-document`, or an explicit `unknown` with reasons), with `isTraceInsightArtifact`, `isTraceInsightEvidence` and `isTraceInsightAttribution` guards.

### Changed

- `scoreTraceInsightReadiness` adds the critical `attribution-evidence` gate: a suite reaches `external-ready` only when every finding carries a structured attribution or an explicit unknown; narrative `evidence` no longer counts.

### Fixed

- Minted transcripts keep tool-call linkage: invocation ids, names, raw argument strings, result ids and copied-context labels survive projection, and orphaned, duplicated or out-of-order linkage refuses the mint.
- `runRLCampaign` mints each scored record against the `TraceStore` it handed to evaluation instead of an empty replacement store.

## [0.183.0] — 2026-09-17

### Changed

- **Breaking:** `/rl` `SftExportRow.messages` is the canonical `ChatMessage[]`.
  Tool turns, `reasoning_content`, and nullable `content` ship as captured; string-only consumers must handle the canonical shape.
- `/rl` `toSftRows`, `toGrpoRows`, and `buildRlDataset` share the canonical `rollout/exporters` training policy.
  `isTrainingLineEligible` is exported, `isSplitEligible` honors an explicit `splitFilter`, and the RL-local split selector is removed.

### Fixed

- SFT export no longer replaces a captured conversation with prompt/completion lookups.
  A line with a transcript is exported verbatim; the lookups recover only gap lines, and each row records `meta.transcriptSource`, `meta.captureGap`, and the realness labels.
  A transcript made only of copied context yields no row rather than a lookup-built substitute, and blank or non-string lookup text is refused.
- Price OpenRouter stealth previews (`stealth/*`) as a real $0 so the DSPy RLM budget ledger admits them instead of refusing an unpriced model.

## [0.182.0] — 2026-09-15

### Breaking

- Retire the legacy loops supervisor-run reader and its compatibility exports.
  Runtime supervisor runs now use the `.agent/supervisor` layout and the runtime journal dialect only.
- Remove legacy `.loops`, `state.status`, and `result.sup_status` fallback behavior.
  Missing runtime evidence remains explicitly unavailable.

### Changed

- Reduce paired-score gate work and use the exact shortcut for equal-magnitude Wilcoxon differences.
- Refresh the analyst benchmark implementation identity after the evaluation changes.

## [0.181.0] — 2026-09-14

### Changed

- README and example guides include verified execution commands, public imports, and explicit limits on fixture results and release evidence.
  The existing-agent quickstart is offline; its guide shows how to meter paid calls with the maintained transport and receipt helpers.
- The single-optimizer example accepts the same worker `PRICE_*` settings as the method-comparison example.
  Both use one parser to validate endpoint rates before execution.
- **Breaking:** Root `Scenario`, `JudgeScore`, and `GateDecision` now match `/contract`.
  Product workflows use `ProductScenario`, `DimensionJudgeScore`, and `HeldOutGateDecision`.
- **Breaking:** Current canonical envelopes and algorithm identifiers are required for seals, attestations, and profile identities.
  Retired digest readers and canonical-JSON waiver paths are removed.
  Historical evidence retains its original identity.
- **Breaking:** Cluster interval registrations bind their measured `value` field.
  Row execution evidence supplies rows; it cannot select another metric under the same seal.
- **Breaking:** Power calculations and power-floor gates require `minimumEffect` and assess adequacy at that effect.
- **Breaking:** Predictive validity requires a declared outcome direction and uses descriptive `aligned`, `inverse`, and `weak` associations.
  Research proposals retain hypotheses instead of invented expected gains.
- **Breaking:** Adaptation comparisons require matched identified scenario cohorts and report paired uncertainty and inconclusive results.
  Contamination diagnostics use `alpha`; heuristic per-item `qValue` values are removed.
- Method comparisons expose unit-level scores, raw paired-cell counts, and the deciding statistical evidence.
  `favored: null` replaces the ambiguous `tie` sentinel for inconclusive comparisons.
  Continuous mean decisions cannot use a small-sample sign test as evidence about the mean.
  Binary and explicit median decisions retain their appropriate confidence-dependent observation requirements.

### Added

- Optional top-level `claim` metadata declares populations and independent source units without consuming reusable regression evidence.
  New-unit claims keep source families together across automatic partitions.
  Self-improvement retains the selected candidate when release evidence is negative or inconclusive.
- Optional `finalEvidence` reserves fresh final units before search and records exposure before final measurement.
  The shared journal detects conflicting use, concurrent ownership, corrupted history, and deleted trusted heads.
- `/meta-eval` exports evaluator admission from actual controls, simultaneous error bounds, and explicit unknown and excluded evidence.
  Existing position and self-preference audits are public alongside calibration and verbosity diagnostics.
- `calibrationFromPairs()` accepts direct measured rows without requiring trace and outcome stores.
- Pareto objectives and paired promotion accept `binaryScale` for declared binary outcomes, including zero-only error observations.
  Default Pareto regression tolerances use the declared scale.
- The [evaluation-integrity guide](docs/evaluation-integrity.md) explains methodology and limits.
  Its offline example composes public imports and exports actual fixture results.

### Fixed

- Failure-cluster shares count all affected failed runs independently of the five displayed examples.
  Multiple findings in the same cluster count once per run.
- Outcome queries select the latest finite requested metric instead of an unrelated latest observation.
  Outcome-store corruption and unavailable evidence remain visible failures.
- Calibration preserves clipped observations, measures constant predictors, and honors the requested bin count.
- Registered-unit gates pair complete cells before aggregation; repetitions and source variants cannot multiply independent evidence.
  Cell reduction preserves identical judge scores exactly, including decimal binary scales.
- Opened experiments and outcome research retain validated snapshots instead of mutable caller-owned rules.
- Comparisons capture judge configuration and callbacks before asynchronous work.
  Replacing a caller's judge between arms cannot create artificial lift under the original evaluator identity.
- Pareto promotion applies regression floors to the deciding confidence interval.
  Tied binary outcomes cannot bypass a safety floor through a zero-width diagnostic bootstrap.
  Gate explanations describe failed floors without treating uncertainty as an observed regression.
  Zero-width or non-finite deciding intervals now produce an `indeterminate` axis and `not_evaluated` check.
  They require more evidence before promotion, including undeclared all-zero outcomes and constant continuous differences.

## [0.180.0] — 2026-09-09

- Preserve named-resource receipts in supervisor-run facts, JSON reports, and comparison cells.
- Render each receipt's source, node, name, unit, amount, and completeness without adding inclusive parent and child totals.
- Distinguish missing maps, recorded empty maps, malformed measurements, and measured zero.

## [0.179.0] — 2026-09-08

### Added

- Optional `readSpanSource` retrieves bounded original-record evidence through existing trace stores and analyst tools.
  Caller-owned providers resolve authorized records and retain immutable source hashes.
  Scope checks, UTF-8 byte windows, continuation, cancellation, and existing byte budgets apply to each read.
- Chat and DSPy analysts share the optional source-read descriptor and existing tool-call accounting.

## [0.177.0] — 2026-09-08

### Added

- `scopedOptimizationMethod()` optimizes a caller-defined projection while evaluating the complete candidate.
  It verifies the baseline roundtrip and binds child caches and dispatch identity to the complete parent.
- `sequentialOptimizationMethod()` passes selected candidates through arbitrary methods without an intermediate release gate.
  It retains exact stage identities, provenance, usage, and history, and stops before another stage when cancelled.
- Composed search history validates every child and any supplied parent receipt before final assessment.
  Comparison scores retain recursive composition evidence.

### Fixed

- Nested optimization cost scopes preserve outer and child attribution without duplicate charges.
  Composed costs retain incomplete accounting and cannot omit a child's reported spend.

## [0.176.0] — 2026-09-07

### Added

- Complete-method workflows share input preparation, result validation, accounting, and search-history admission.
  `selfImprove({ method })` now accepts the same optional history policy as `compareOptimizationMethods`.
- `searchHistoryVerification: 'ledger'` verifies referenced bytes and canonical replay through campaign storage before final assessment.
  Coverage reports `ledgerVerified` only after those checks pass.
- Optional final-measurement `evidence` creates existing evidence receipts from actual baseline and winner campaigns.
  Callers supply evaluator, environment, and authority; Eval derives measured identities without changing selection or promotion.
- `/experiment` exports `createCampaignEvidenceReceipt`; `/campaign` exports artifact verification and immutable search-ledger replay.
  Ledger text replay reuses the filesystem journal's canonical parser and state machine.


## [0.175.0] — 2026-09-06

### Added

- `agent-eval supervisor-run report <runDir> [--format headline|markdown|json]` prints one run directory's report.
  It exits 1 when the directory cannot be read and 2 on a usage error.
- `OutcomeMetrics.supStatusSource`, `supReason`, and `failure` name the record a status came from, Runtime's no-winner reason, and the recorded error.
  `readTerminalRecord` is the one derivation the analyzer and the rollout minter share.

### Changed

- The supervisor-run reader takes a run's status from Runtime's own settle record.
  `result.json` is the `SupervisedResult` that `supervise()` returned, and its `kind` is the status (`runtime-result`).
  The control-plane-era `state.json` `status` and `result.json` `sup_status` remain readable as named legacy sources (`legacy-state`, `legacy-result`).
- A Runtime `failure.json` without a `result.json` reports status `failed` with the recorded error (`runtime-failure`) instead of an unavailable status.
  A `failure.json` beside a settled result is reported with `earlierAttempt: true`; the settled result stays the status.
- A directory holding `observer.jsonl` or `failure.json` is a Runtime run directory before its spawn journal exists.
  `isRuntimeSupervisorRunDir`, `analyzeSupervisorRun`, and `findSupervisorRunDirs` recognize it, and every journal metric stays a named absence.
- The Runtime reader no longer copies the result status onto its begin-stamp state document; `SupervisorRunSources.state` for a Runtime run carries `id` and `startedAt` only.
  It no longer reads `trajectory.json`, which Runtime never wrote.

---

## [0.174.0] — 2026-09-05

### Changed

- `selfImprove({ method })` executes the method directly and measures its selected surface on final cases.
  It returns `SelfImproveMethodResult` with `mode: 'method'`, actual `raw.method` evidence, and `tangle.method-improvement` provenance.
  It does not expose native `raw.generations` or `generationsExplored`.
- `selfImprove({ proposer })` returns `SelfImproveProposerResult` with `mode: 'proposer'` and the existing native history.
  `SelfImproveResult` is the union; consumers must narrow by `mode` before reading fields specific to one mode.
- Method results with deferred holdout return `baseline: null`, `winner.compositeMean: null`, and no lift.
  Method `cost` includes reported search and final spending; `ledgerCost` retains the actual receipt breakdown.
- Premeasured native baselines must match the evaluator manifest.
  Use `surfaceDispatchRef(baselineSurface, dispatchRef)` when creating the baseline campaign.
  See [the result and cache contracts](docs/campaign-proposers.md#read-an-improvement-result).

### Fixed

- Complete methods can select the unchanged baseline without triggering native duplicate-candidate rejection.
- Native ranking cannot override a complete method's selected winner or repeat its train and selection evaluations.
- Method-reported spend and incomplete accounting remain in the total without duplicating metered costs.
  Both improvement and method comparison reconcile each method's report against its attributed ledger receipts.
- Final method comparisons reject missing replicas before averaging surviving scores.
- Native search and final caches bind the candidate's surface content to execution identity.
- Premeasured baselines from a different judge revision are refused before candidate execution.
- Native candidate history reports `ci95: null` when uncertainty was not estimated.
- An unchanged baseline's shared campaign contributes once to result analysis, including execution count, tokens, and cost.
- `BehaviorExplorer` uses observed scores when assigning the next round's evaluations by behavior cell.
  Scenario records retain their individual identities; allocation uses the pooled cell identity.

---

## [0.173.3] — 2026-09-04

### Fixed

- The Runtime supervisor reader now treats `spawned.ownedTreeRoot` as the exclusive nested tree when present.
  It rejects an additional child-id tree and any descendant spawn outside its parent's owned tree.

---

## [0.173.2] — 2026-09-04

### Fixed

- The Runtime supervisor reader now follows `spawned.ownedTreeRoot` when recursive child tree paths differ from child ids.
  It still accepts child-id tree roots with one duplicate root marker and verifies both recorded profile identities.

---

## [0.173.1] — 2026-09-01

### Fixed

- A malformed string in `findings_json` now uses the existing bounded repair turn instead of aborting the trace analysis.
  Non-string values still stop the run because they are adapter contract defects, not recoverable model output.

---

## [0.173.0] — 2026-09-01

### Added

- `createChatClient({ transport: 'openai-compatible' })` exposes the OpenAI-compatible HTTP transport the CLI already used, with `baseUrl` and one credential form as required arguments and no env fallback (#723). A consumer such as discovery-lab's two-vendor judge panel no longer hand-rolls a transport.
- `createChatTraceEngine`: a `TraceAnalysisEngine` that runs in Node over a caller-owned `ChatClient`, so `buildDefaultAnalystRegistry({ engine })` constructs and runs every default analyst without Python (#719).
- Failure taxonomy: `FailureBlame`, `FAILURE_BLAME`, `INFRA_FAILURE_BLAMES`, `classifyFailureReason` and `DEFAULT_FAILURE_REASON_RULES`; `FAILURE_CLASSES` widens from 35 to 52 and every `FailureClassification` carries a `blame` (#720).
- `runBoundedProcess` accepts `stdin`; `BoundedProcessResult` reports `spawned` and `stdinDelivered`; `localCommandRunner` runs on the same bounded runner (#721).
- `quotaExhaustedUntil`: a dated provider quota refusal is terminal for its seat until the stated instant, never transient (#725).
- Plants: `plantByPerturbation` and `perturbEvidence` author a reject-direction plant from a verified claim by changing one value (#726).
- `observeCodeAgentStore(scope)`: a run-scoped finder over a harness session store that attributes a session only by its own recorded place, and reports `unavailable` with no counts when nothing is attributable (#727).

### Fixed

- Output of a bounded process is decoded as one stream, so a multi-byte character straddling a chunk boundary no longer becomes U+FFFD (#721).
- The durable `selfImprove` provenance test is bounded by its measured cost, so `pnpm test` is green on `main` again (#722).

---

## [0.172.1] — 2026-09-01

### Added

- `runBoundedProcess` accepts `args`, an argument vector delivered to the program with no shell between.
  The runner could only be given a command line for a shell to read, so `interpreter -flag <text>` was expressible only by quoting the text into that line.
  A caller with text it did not author — a script body, a path, a pattern — therefore had to carry its own shell quoter, and a bug in that quoter is a command injection and not a wrong answer.
  `{ command: 'bash', args: ['-n', '-c', body] }` now parses `body` whatever shell metacharacters it holds.
  The argv form keeps the deadline, the detached process group, the group kill, the output cap, the `envMode` rule and every result flag.
  `args` together with a truthy `shell` is contradictory, because a shell cannot interpret an argument vector: the call spawns nothing and reports `runnerError`, so the caller's bug reads as a failure and never as a pass.
  The consumer this was added for is agent-knowledge's claim grader, which parses a claim's check under `bash -n -c` before it runs the check; it moves onto this runner in agent-knowledge 12.1.0 and holds no reference to it yet.
  Two limits on `args` are the platform's, and are reported rather than thrown: a NUL byte in an entry cannot reach a process at all and comes back as a `runnerError`, and a non-string entry from an untypechecked caller is coerced with `String()`.
  With `envMode: 'replace'` and no `PATH` named, the two forms do not search the same directories — the shell applies its own compiled-in default and the argv form falls back to `confstr(_CS_PATH)`, measured on Linux/glibc as `/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin` against `/bin:/usr/bin`. Name `PATH` and both forms search what was named.

### Fixed

- `runBoundedProcess` no longer REJECTS when `spawn` refuses an argument.
  `spawn` validates `command` and each `args` entry synchronously and throws — a NUL byte, or an `args` that is not an array — and a throw inside the promise executor rejected, against this module's standing guarantee that a call always resolves.
  The throw is now caught and reported as a `runnerError` result, so a caller running text it did not author scores that text as failed instead of dying on it.
  The same hole existed for `command` on the shell form and is closed with it.

### Changed

- This release is a patch. `args` is optional and purely additive, and the package is pre-1.0, so the compatibility boundary sits at the minor.
  Every consumer still declares `>=0.171.0 <0.172.0` — agent-runtime, agent-knowledge and agent-app — so all three are already one cohort behind 0.172.0 and have to move to reach it at all.
  A `0.173.0` would open a third cohort for a change none of them consume; a patch keeps it inside the minor they are moving to.
- Pin the four dependency manifests with digest `02565ef4ac091a2df7d995186bc2d952fc5f739d5ccad77be63e856d59b8fc07`. Three of the four carry the version, so the lock digest moves with every release.

---

## [0.172.0] — 2026-09-01

### Added

- Campaign aggregates carry the spread beside the mean.
  `JudgeAggregate` and `ScenarioAggregate` each gain a `distribution` field holding the `SeriesDistribution` value `summarizeNumberSeries` returns: `n`, `min`, `p50`, `p90`, `max`, and `sum` over the exact scores the mean was taken over.
  A mean, a standard deviation, and a bootstrap interval cannot separate a bimodal judge from a tight one, and cannot show the outlier that carried the mean: six cells scoring `0, 0, 0, 1, 1, 1` and six cells scoring `0.5` reported identical aggregates before this change.
  The values come from the package's existing helper, so a campaign aggregate and every other series summary here report the same fields under the same nearest-rank quantile definition.
  The auto-PR by-judge table prints `min`, `p50`, `p90`, and `max` beside the mean for the same reason.
  A judge that produced no score still has no entry at all, because an absent aggregate is the honest record of an unmeasured judge.
  Closes #705.
- `buildCellSchedule` and its `CellScheduleSlot` type are exported from `@tangle-network/agent-eval/campaign`.
  The function computes the `(scenario × rep)` fan-out with seed-group aware per-cell seeds and touches no filesystem, but it was reachable only through `planCampaignRun` and `runCampaign`, both of which refuse an empty run directory.
  A caller that wants the grid alone — a size preview before a run directory is chosen, or a test that asserts a design's cell count and seeds — no longer has to invent a path it will not use.
  Closes #707.
- `attest`, `verifyAttestation`, `ATTESTATION_ALGORITHM`, and the `AttestedReport`, `AttestationProvenance`, and `AttestationVerification` types are exported from the package root.
  Reproducibility attestation has been implemented and tested in `src/attestation.ts` since #237 (2026-06-10), and was absent from every published entry, so a consumer building evidence receipts could not reach it from an installed copy.

### Changed

- `docs/eval-surface-map.md` states what `CampaignResult.aggregates` reports, how to read the cell grid without a run directory, and what `attest` binds.
  `docs/insight-report.md` states why the report's `ScalarDistribution` and the campaign's `SeriesDistribution` stay separate shapes: the first is a strict published wire contract that also carries a histogram, `tailRuns`, and `p95`, and the two answer differently at `n = 0`.
- This release is a minor, not a patch. 0.171.1 stayed on the patch line because its export was purely additive, and this one is not: `JudgeAggregate` and `ScenarioAggregate` each gain a REQUIRED field, so any consumer that builds one of those values by hand must add it. A consumer that only reads a `CampaignResult` needs no change.
- Pin the four dependency manifests with digest `3f65588dbbec59d2c783edf245a9751653346fc67eae691d38af22c8b6b5b8ce`. Three of the four carry the version, so the lock digest moves with every release.

### Tests

- `src/paired-promotion-decision.test.ts` covers `decidePairedPromotion` directly for the first time.
  The function decides every promotion in this package and seven modules depend on it, and it had no test of its own.
  Twenty-two cases cover the three input validations, estimator selection across two-point, `0`-to-`100`, continuous, and forced-median outcomes, the `sufficient` pair-count floor and its rise with the confidence level, the zero-width interval refusal in both the all-tie and the identical-positive-delta form, McNemar's veto on the `n = 6, b = 5, c = 0` witness and its absence at a negative threshold, the exact-threshold boundary on both paths, and two candidates that must be refused.
- `src/campaign/cell-aggregates.test.ts` asserts that a bimodal cell and a tight cell with equal means produce different recorded aggregates.
- `src/campaign/cell-schedule.test.ts` asserts the grid, the shared seeds inside a `seedGroup`, and the cell-directory naming.
- The packed-export verifier binds `attest`, `verifyAttestation`, `buildCellSchedule`, and the campaign `SeriesDistribution` type from the packed tarball, and checks the two value exports are present at runtime.

---

## [0.171.1] — 2026-09-01

### Added

- `runBoundedProcess` is exported from the package entry. It runs one command under a wall-clock bound, kills the command's whole process group when that bound is reached, caps the captured output, and always resolves. The mechanics are the ones `SubprocessSandboxDriver` already had; the driver is not exported, so no consumer could reach them.
  - The motive is measured, and it is not this package's own. `@tangle-network/agent-knowledge` graded claims through `execFile` with no process group of its own. A deadline killed the shell and left every descendant running, and those descendants held the stdout and stderr pipes, so `close` never fired and the deadline produced nothing the caller could see. Three CaDiCaL solver processes outlived their grading parent by five days. A grading loop hung twice on the same cause, for 8 hours and for 1.9 hours. agent-knowledge deletes its own `runBash` and calls this instead, which is the process half of tangle-network/agent-knowledge#181.
  - The extraction adds the three inputs a claim grader needs and the driver never had. `shell` names the shell binary, because a check written for `bash` is a syntax error in `/bin/sh`. `envMode: 'replace'` passes exactly the named variables with no `process.env` merge, which is what a grader needs when the claim under test is about what the command could read. `signal` accepts an `AbortSignal`, kills the group the way the deadline does, and refuses to spawn at all when the signal is already aborted.
  - A killed run never reports success. A SIGKILLed child can close with exit code 0, so a run killed by the deadline reports 124 and a run killed by an abort reports 137 whenever the closed code is 0 or absent. `killedByTimeout` and `killedBySignal` say which kill happened.
  - `src/bounded-process.test.ts` carries the control that makes the guarantee falsifiable. It spawns the same `sleep 60 & wait` command **without** `detached`, kills the shell alone, and asserts that the descendant is still alive and that `close` never fired. That is the failure the group kill prevents, reproduced in the same file that proves the fix.

### Changed

- `SubprocessSandboxDriver.exec` calls `runBoundedProcess`. Every `SandboxResult` field, both defaults (a 10-minute deadline and a 16 MiB output cap), the env merge onto `process.env`, and the rule that a timed-out phase never reaches the test parser are unchanged. One implementation of the process-group kill now serves both the driver and any consumer.
- The group kill no longer logs an `ESRCH`. `ESRCH` means the group exited between the deadline and the signal, which `close` reports on its own. A kill that fails for any other reason still warns, because the group may still be running.
- This release is a patch. The export is additive and the package is pre-1.0, so the compatibility boundary sits at the minor: a `0.172.0` would fall outside the `>=0.171.0 <0.172.0` peer range consumers declare and would force an unrelated cohort move.
- Pin the four dependency manifests with digest `1ef007066bb5c110a51272c0e44cfbd3857ce028b60b96ed6b70d6dbef1d7d8e`. Three of the four carry the version, so the lock digest moves with every release.

---

## [0.171.0] — 2026-08-31

### Changed

- Compile and publish the exported `AgentProfile` contract against `@tangle-network/agent-interface` 2.
  This keeps Eval, Runtime, and consumers on one canonical profile type.
- Refresh direct dependencies to their latest approved versions.
- Pin Zod 4.5.4 through a version-scoped release-age exception for this compatibility cohort.
- Set Node.js 20.19.0 as the minimum version required by the dependency graph.
- Pin the four dependency manifests with digest `43f2e94849ab4d777ac8c0c358c6c4f0687129c322c0565fb5cc8583922a433d`.

---

## [0.170.0] — 2026-08-21

### Added

- `pnpm check:collation-ordering`, wired into `verify:package`. It reports a `localeCompare` comparator inside a function that also canonicalizes or hashes — the shape that let eleven orderings decide a digest from the host's collation rather than from the value. The rule is narrow on purpose: ordering a table a human reads is not this gate's business, and a Markdown renderer that sorts rows does not canonicalize, so it is not reported. An allowlist entry matching nothing fails the gate, so a stale waiver cannot hide a new one.
- `scripts/source-scan.mjs` holds the reading primitives both source gates share — walking `src/`, naming a function by its binding, locating an offset, visiting a tree. A second gate with its own copies would have re-created the duplication these releases removed, and sharing them means the naming fix in 0.168.1 reaches both gates rather than one.

---

## [0.169.0] — 2026-08-21

### Fixed

- Eleven orderings that reach a digest, a stable serialization, or a stored identity no longer read the host's collation. RFC 8785 canonicalizes an array **by position**, so a `localeCompare` sort in front of `canonicalString` or `hashCanonical` let the machine decide the digest bytes: the ids `Accuracy, brevity, Clarity` order as `Accuracy,brevity,Clarity` under an en-US collation and as `Accuracy,Clarity,brevity` by code unit, and the two produce different digests for the same data. `compareCodeUnits` in `src/ledger-core/canonical.ts` is now the one comparator for an ordering whose result is hashed.
  - Three of the ten carried a docstring asserting an invariant the code did not hold: `hashScenarios` ("independent of insertion order" — it was not independent of collation), `Dataset.toJsonl` ("deterministic byte-for-byte"), and `serializeFeedbackTrajectoriesJsonl` ("two exports of equal stores are byte-equal"). `testSuiteDigest`'s "two suites with the same digest are the same suite" was in the same position.
  - Digest and serialization sites: `src/dataset.ts` (`hashScenarios`, `toJsonl`), `src/feedback-trajectory.ts` (`serializeFeedbackTrajectoriesJsonl`), `src/trace-repair/test-oracle.ts` (`testSuiteDigest`), `src/campaign/provenance.ts` (`costReceiptsDigest`, `campaignMeasurementDigest` cells), `src/analyst/benchmark-summary.ts` (finding signature), `src/analyst/benchmark-verification-artifacts.ts` (artifact order, which reaches a verification span id), `src/rl/verified-findings-dataset.ts` (dataset rows), `src/campaign/run-campaign.ts` (the campaign's retained cell order).
  - Ordering-only sites fixed for the same reason, since each decides which records a caller sees: `src/campaign/labeled-store/fs-adapter.ts` (which records a `slice(0, count)` returns) and `src/analyst/benchmark-public-data.ts` (which rows a seeded public-benchmark sample selects).
  - No retention window is added, and that is a per-site finding rather than an assumption: nothing in this package stores one of these values and later recomputes it from source data to compare. `verifyLoopProvenanceRecord` re-hashes the record's stored fields, and `assertCampaignSplitIdentity` recomputes a split digest whose builder never sorted. The values move once, like `rubricVersion` in 0.167.0, rather than needing the dual-verify `surfaceHash` required.
  - A comparator for a report a human reads is left alone; `renderSurfaceDiff` and the Markdown renderers keep `localeCompare`.

---

## [0.168.1] — 2026-08-21

### Fixed

- `scripts/check-canonical-json.mjs` no longer names a function after the function it is passed to. An arrow in argument position sits behind the text `helper(`, and the name fallback read that as its name; the fabricated name then entered the module's sorter set, so every caller of the REAL function of that name read as sorting. A gate that reports a file and line whose function contains no sort teaches the next reader that it lies, which is how a useful check gets switched off.
- Names now come from a binding only — a declaration id, a `const`/`let`/`var` binding, or an object-property key — and a function with no binding is reported as `(anonymous)` and located by its line. Only a bound function can be called by name, so only a bound one is registered as a sorting helper.

---

## [0.168.0] — 2026-08-21

### Fixed

- A component surface's stored identity no longer depends on the host's collation. `componentSurfaceIdentityMaterial` ordered component names with `localeCompare`, which reads the runtime's default collation rather than the value, and that material feeds `surfaceContentHash` and `surfaceHash` — identities that are **written down** and later recomputed and compared. Three sites do exactly that (`src/campaign/provenance.ts:351`, `src/campaign/presets/run-optimization.ts:658` and `:693`), each of them a fail-closed refusal, so under a different ICU build or locale a legitimate resume or parent selection could be rejected as a surface that does not match its own identity. The material now comes from `canonicalString`, which orders keys by UTF-16 code unit (RFC 8785) — a property of the value alone.
- `surfaceHashMatches(surface, storedHash)` is the verify path for the retention window. A stored loop key is 16 hex characters with no room for a scheme tag, so unlike an `agent-profile-cell` id it cannot name the scheme that minted it; the matcher tries the current material and then the retired one, which gives the same property — a key minted by an earlier release still matches its own surface, and an edited surface matches neither. The retired builder is private and reachable only from that matcher; nothing mints from it. The three comparison sites now use the matcher instead of `!==`.
- Every stored component-surface identity moves, not only one whose names sort differently under a collation: RFC 8785 also orders the two top-level keys, so `components` now precedes `schema`. Prompt and code surfaces are unaffected — neither builds material from an ordered key list.

---

## [0.167.1] — 2026-08-21

### Changed

- `waitForActiveHandlers` and `sendJsonIfOpen` had three byte-identical private copies each, one per local HTTP server (`src/analyst/trace-tool-callback.ts`, `src/campaign/external-optimizer-callback.ts`, `src/campaign/external-optimizer-model-proxy.ts`). Both now live in `src/campaign/external-optimizer-http.ts`, the module all three already imported `closeServer`, `listenLocal`, and `sendJson` from. The drain loop re-reads the handler set on every pass because a running handler can register another; a copy that awaited one snapshot would let the caller close the server with work outstanding. No behavior change and no export change: the helpers are internal to that module's consumers.

---

## [0.167.0] — 2026-08-21

### Changed

- `rubricVersion` is now `<name>@sha256-rfc8785:<hex>` and comes from `hashCanonical`, this package's only canonical-JSON encoder. It was a 32-bit djb2 hash over a private `stableStringify` — the twelfth canonical-JSON encoder in the tree, and the only one whose key order came from `localeCompare`. `localeCompare` orders by the runtime's collation rather than by the value, so a rubric whose dimension ids differ only in case (`Accuracy`, `brevity`) could serialize in a different order under a different collation and produce a different tag for the same rubric. RFC 8785 orders by UTF-16 code unit, which depends on the value alone.
  - The scheme is named inside the value. A consumer holding a tag from an earlier release reads a different scheme and can tell "this package changed how it hashes" from "the rubric changed"; with a bare hex string the two are indistinguishable. Tags minted before this release (`anti-slop@a4f2b8c1`) are not comparable with these, and nothing in this package verifies a stored tag — `rubricVersion` is compared for equality, never recomputed against a record — so no legacy encoder is retained.
  - `WIRE_VERSION` is `1.1.0`. The request and response shapes are unchanged, so the major stays `1` and every client that checks the major (`clients/python/src/agent_eval_rpc/client.py:139`) keeps working; the minor moves because a response value changed meaning.
  - The Python client carries `rubricVersion` as an opaque `str` and never computes or parses it, so it needs no change beyond the version lockstep.
- `RUBRIC_VERSION_SCHEME` is exported from `/wire` for a caller that wants to compare a tag's scheme without parsing the string.

---

## [0.166.1] — 2026-08-21

### Changed

- The seven FNV-1a loops in this package each say what they hash and why they are frozen. They look interchangeable and are not: one hashes IEEE-754 bytes rather than a string (`src/statistics/internal.ts`), one masks each code unit to a byte and the rest do not (`src/partition-held-out.ts`), one is deliberately left signed so subtracting two results is a valid comparator (`src/analyst/benchmark.ts`), and one runs two accumulators with different offsets to make a 64-bit-wide id (`src/eval-campaign.ts`). Unifying them would move held-out splits, cell keys, replay seeds, and published bootstrap intervals that were already decided under the current values, so each now carries the one line that stops the next reader from "fixing" it. No behavior change.

---

## [0.165.0] — 2026-08-21

### Added

- `@tangle-network/agent-eval/adapters/http` is published. `httpDispatch` (coordinator side) and `runDispatchServer` (worker side) have existed in `src/adapters/http.ts` with a test, a two-process runnable example under `examples/distributed-driver/`, and a design document since 0.130.x, but no `exports` entry — so every `import` line in `docs/distributed-driver.md` threw `ERR_PACKAGE_PATH_NOT_EXPORTED` against an installed copy, and the example could only be run from a checkout. The document's status note and the three "not currently published" fence comments are removed because they are no longer true.

---

## [0.164.2] — 2026-08-21

### Changed

- Three vocabularies that were declared twice now derive from one array each. No member changes, no reordering, and no public export changes; the schemas that validate them are generated from the same declaration they validate against, so the two halves cannot drift apart.
  - `AnalystComparisonMetric` was a hand-written 18-member union, `METRICS` repeated the same 18 members as an array, `LOWER_IS_BETTER` repeated 8 of them as a set, and `src/analyst/benchmark-command-validation.ts` repeated all 18 again as a `z.enum` over the persisted artifact. A metric added to the union but missed in that enum would have been rejected at artifact validation with no compile error. One `ANALYST_COMPARISON_METRIC_DIRECTION` table now carries every metric and its direction; the type, the reporting order, the artifact schema, and `analystComparisonMetricDirection` all derive from it.
  - `FailureClass` was a 35-member union followed by `FAILURE_CLASSES`, a `readonly FailureClass[]` repeating the same 35 members. The array could silently omit a member the type declared. `FAILURE_CLASSES` is now the `as const` owner and the type derives from it.
  - `AnalystSeverity` was a union in `src/analyst/types.ts` and `ANALYST_SEVERITIES` was a private copy in `src/analyst/finding-signature.ts` feeding the finding schema's `z.enum`. `ANALYST_SEVERITIES` now lives beside the type it defines.

---

## [0.164.1] — 2026-08-21

### Changed

- The analyst-benchmark pin is authored by the tool that checks it. `pnpm analyst:pin` (`--write`) rewrites `ANALYST_BENCHMARK_IMPLEMENTATION_FILES` from the import graph and both live digests from the sources; it refuses a `--source-root` and never writes `ANALYST_BENCHMARK_EVIDENCE_IMPLEMENTATION_SHA256` or `ANALYST_BENCHMARK_EVIDENCE_DEPENDENCY_LOCK_SHA256`, which state facts about already-published evidence. Every check the gate made still runs unchanged in every other mode.
- `src/analyst/benchmark-implementation.test.ts` no longer keeps a second hand-copied copy of the 108-entry source manifest. `assertCompleteSourceManifest` in the checker already proves the manifest equals the import graph on every `pnpm build` and `pnpm verify:package`; the test's `EXPECTED_FILES` restated the constant it imported, so adding one source file meant editing the same list in two places. The two tests that prove the gate actually fails — a mutated bound source, and a transitive source missing from the manifest — are unchanged and now read the constant.

---

## [0.164.0] — 2026-08-21

### Removed

- `createVerifierAdapter`, `createRunCriticAdapter`, and `createJudgeAdapter` from `/analyst`, with their `VerifierAdapterOpts`, `RunCriticAdapterOpts`, and `JudgeAdapterOpts`. Every channel was silent: no import or mention across the 31 repositories the census sweeps on their default branches, no hit in a GitHub code search across the organisation outside this repository's own source and changelog, nothing in the published `dist/` of `@tangle-network/agent-runtime@0.153.1`, `@tangle-network/agent-knowledge@10.6.0`, or `@tangle-network/braid@0.2.0`, and no test, example, doc, or in-repository caller. `createSemanticConceptJudgeAdapter` is the remaining adapter and is unchanged.

### Added

- `docs/code-agent-intake.md`. The per-harness intake functions — `fromCodexSession`, `fromClaudeCodeSession`, `fromOpenCodeSession`, `fromKimiCodeSession`, `fromPiSession` — plus `parseCodeAgentJsonl`, `parseCodeAgentJsonlFile`, `streamCodeAgentJsonlFile`, `observeCodeAgentSession`, `parseAgentTrace`, and `partitionRunsByAuthoringModel` had no Markdown front door, which is the only reason the census read them as unused. The document states the three steps, names the fields on `CodeAgentSessionDiagnostic` and `CodeAgentSessionMetrics` that a caller must read before aggregating, and says which path to use above V8's string ceiling. Linked from the README documentation index.

### Fixed

- `pnpm api:census` counted `scripts/` and `benchmarks/` as no evidence at all. Neither directory was walked, so a symbol whose only caller is a maintenance script read as a deletion candidate — including `renderEvidenceIndex`, which `pnpm evidence:check` calls inside `pnpm verify:package`. Acting on that row would have failed the release gate. Both directories are now walked and count as in-package production callers, and `SOURCE_FILE` accepts `.mjs`/`.cjs`/`.js` so a `.mjs` script is read at all. Eleven symbols moved from `none` to `production` on this pass.
- `docs/public-api.md` now records the four rules that decided the `none` review, so the next reader inherits the judgment rather than repeating the sweep. Totals moved from 903/211/238 (production/planned/none) to 926/205/220.

---

## [0.163.2] — 2026-08-21

### Fixed

- `scoreKnowledgeReadiness` and `acquisitionPlansForKnowledgeGaps` no longer emit an optional key with no value. `KnowledgeBundle.metadata` and `DataAcquisitionPlan.questions` are both declared optional, but the bundle set `metadata: options.metadata` and every non-`ask_user` plan set `questions: undefined`, so a caller that omitted them got a key present and undefined rather than an absent key. `runAgentControlLoop` fingerprints loop state with RFC 8785 canonical JSON, which refuses an `undefined`-valued field so that two states differing only in such a field cannot hash alike — so a readiness report placed in loop state aborted the run with `value has no canonical JSON form: $.metadata is undefined` and no step was ever taken. Measured downstream: every Agent Knowledge control-loop run through `createKnowledgeControlLoopAdapter` failed this way. Both sites now use the omit form already used by `reference-replay.ts` and the two measured-comparison builders.

### Changed

- `ANALYST_BENCHMARK_DEPENDENCY_LOCK_SHA256` is `a9eb17be…a7ef623d` for this release's manifests. The historical `ANALYST_BENCHMARK_EVIDENCE_DEPENDENCY_LOCK_SHA256` is unchanged.

---

## [0.163.1] — 2026-08-21

### Changed

- Every byte-identical private copy of a shared primitive now routes through one owner. No public export changes and no behavior changes.
  - `mulberry32` had five implementations: the exported owner in `src/statistics/random.ts`, named private copies in `src/trajectory-replay/batch.ts` and `src/judge-calibration.ts`, and unnamed inline copies in `src/rl/contamination.ts` (`shuffleOrder`) and `src/fuzz/explorer.ts` (`FuzzExplorer.rng`). The copies used `seed >>> 0` where the owner uses `seed | 0` — the same 32 bits, so the streams are identical (verified over 150,000 draws across 15 seeds). All four are deleted. The replay fix-case sample, the judge-calibration bootstrap, the contamination probe's order-shuffle perturbation, and the fuzz explorer now inherit the owner's refusal of a non-finite seed instead of silently seeding from `NaN >>> 0 === 0`. `src/statistics/random.test.ts` pins the stream with known-answer vectors, so a future edit to the PRNG cannot silently move an already-published statistic.
  - `toAttributes` and `msToNs` were byte-identical in `src/trace/otel.ts` and the removed OTel exporter module. Both exporters emit the same `OtlpSpan`, so two copies of the value-tagging rule meant the same attribute could be typed differently depending on which exporter ran. They are now `toOtlpAttributes` and `msToUnixNano` in the private `src/trace/otlp-encoding.ts`.
  - `cryptoRandomId` / `cryptoEventId` / `cryptoId` were three byte-identical id mints in `src/trace/emitter.ts`, `src/llm-client.ts`, and `src/builder-eval/builder-session.ts`. Each carried a `Date.now()`-plus-`Math.random()` fallback that is unreachable on every runtime this package supports (`engines.node >= 20`, where `globalThis.crypto.randomUUID` is always present). One private `newRecordId` in `src/record-id.ts` replaces all three, and the weaker id path is gone.

---


---

## [0.163.0] — 2026-08-21

### Fixed

- `calibrationCurve` measured the metric the caller named instead of always reading the run score. Its private extractor returned `run.outcome.score` whenever a score was present, for every metric id, and the report was then stamped with the requested `evalMetric` — so a curve labelled `costUsd` or `durationMs` plotted the score. `correlationStudy`'s separate copy returned `null` for `outputTokens` and `failureClass`, which dropped the pair from the study rather than reporting it, and an unrecognized metric id produced an empty study in both entry points instead of a refusal. Three private copies of one extractor had drifted; `runMetricExtractor` in `src/trace/query.ts` is now the only one, and an id outside `RUN_METRICS` raises `ValidationError` naming the built-in metrics.

### Added

- `RUN_METRICS`, `RunMetric`, `isRunMetric`, and `runMetricExtractor` on `/traces`. `RUN_METRICS` is the vocabulary `regressionView`, `correlationStudy`, and `calibrationCurve` read without a caller-supplied `extract`: `score`, `overallScore`, `pass`, `durationMs`, `costUsd`, `inputTokens`, `outputTokens`, `failureClass`. `RunMetric` derives from the array, so a metric cannot be declared without an extractor arm.

### Changed

- `ANALYST_BENCHMARK_DEPENDENCY_LOCK_SHA256` is `114f0786…eeb69400` for this release's manifests. The historical `ANALYST_BENCHMARK_EVIDENCE_DEPENDENCY_LOCK_SHA256` is unchanged.

---

## [0.161.1] — 2026-08-21

### Changed

- Declare `@tangle-network/agent-interface` as `^1.4.0` instead of `^1.1.0`. The lockfile resolved 1.1.0, so the packed dist was compiled and tested against 1.1.0 while the range invited a consumer to resolve any later 1.x. The floor is now the copy this release was built against, which is what `verify:package` asserts for every first-party dependency.
- `ANALYST_BENCHMARK_DEPENDENCY_LOCK_SHA256` is `657957f8…a0cbdcc8`. The digest covers the four manifests this release changed (`package.json`, `pnpm-lock.yaml`, `clients/python/pyproject.toml`, `clients/python/uv.lock`), so a benchmark artifact produced by this release records the new value. The historical `ANALYST_BENCHMARK_EVIDENCE_DEPENDENCY_LOCK_SHA256` is unchanged: it states a fact about already-published evidence.

---

## [0.161.0] — 2026-08-21

### Added

- One raw-finding wire codec for both languages (#636, supersedes #567, #579, #606). `decodeRawFindingArray(value)` (TypeScript, `/analyst`) and `decode_raw_finding_array(value)` (Python, `agent_eval_rpc.finding_codec`) decode a findings array under one set of rules and return the accepted rows plus a diagnostic per refused row — index, field path, rejection code, message. Python validates against `finding_contract.json`, which `pnpm run contract:finding` generates from the TypeScript schema (`z.toJSONSchema` plus the subject grammar as acceptance patterns) and CI checks byte-for-byte, so neither side keeps a hand-maintained copy of the other's schema. A shared corpus in `tests/fixtures/finding-codec/` runs in both CI lanes and asserts the same accepted rows and the same rejection paths and codes.
- `FINDING_SUBJECT_PATTERNS` and `isFindingSubject()`: the subject grammar as portable acceptance patterns, proven equal to `parseFindingSubject` over every kind's valid and invalid forms. Python now enforces the subject grammar it previously ignored, so it can no longer report success for a row TypeScript rejects.

### Fixed

- A findings submission can no longer become a silent empty result. Measured on the previous release: a list handed to the bridge raised an unhelpful "must be a non-empty trimmed string" and discarded the completed investigation, while the Python repr of that same list parsed to zero rows and reported success. A list or mapping is now canonical-JSON encoded before it crosses the string boundary; a repr, unparseable text, or any non-array type raises with the type it received. Only an explicitly empty array is an empty result. `_SAFE_FIELD_DEFAULTS["findings_json"] = "[]"` is deleted, and an unrecoverable findings field is now reported by name instead of defaulting to an empty array.
- The generic repair prompt no longer carries CodeTrace's "return [] if the answer reports no incorrect steps" rule, which erased valid factual findings from a generic analysis; it asks for citable claims and returns `[]` only when the answer contains none. CodeTrace keeps its own prompt. The one declared repair turn now receives the exact row defects, and a repair failure preserves both the defects and the prose answer.
- Rejected rows travel in `runtime.rejectedFindings` from Python under the same key TypeScript already used, so a caller sees per-row diagnostics from both sides rather than a bare count from one.

### Removed

- `coerceToFindingRows` (no consumer outside its own test). It promoted a single object to a one-row array and turned any unrecognized value into `[]` — both widened what TypeScript accepted past what Python does, which is how one language reported findings the other dropped. `decodeRawFindingArray` replaces it and reports what it refused.

---

---

## [0.160.0] — 2026-08-21

### Removed

- Every Eval-owned paid model transport (#539). Agent Eval owns comparison, scoring, and durable evidence; it no longer executes a paid model, accepts a provider URL, or holds a credential. The caller supplies a `ChatClient`, and on Agent Runtime `profileChatClient` / `profileOptimizerModelCall` are that transport, so exact `AgentProfile` identity, retries, usage, cache accounting, and interruption safety stop being optional.
  - `createChatClient` loses its `router`, `direct-provider`, and `cli-bridge` variants. `custom`, `sandbox-sdk`, and `mock` remain, and `ChatTransport` narrows to those three.
  - The root barrel no longer exports `callLlm`, `callLlmJson`, `LlmClient`, `LlmClientOptions`, `assertLlmRoute`, `LlmRouteRequirements`, or `probeLlm`. `assertLlmRoute` and `probeLlm` are deleted outright: the caller holds the endpoint, so the caller owns both the route check and the reachability probe. The canonical contract stays public — `LlmCallRequest`, `LlmCallResult` (including `logprobs`, `toolCalls`, `servedModel`), `LlmMessage`, `LlmUsage`, `costReceiptFromLlm`, `costReceiptFromLlmError`, `maximumChargeForLlmRequest`, `isTransientLlmError`, `stripFencedJson`.
  - `createOpenAiCompatibleExecutionOwner` is gone from `/campaign`. Agent Runtime already owns that role with `profileOptimizerModelCall`, which executes one exact `AgentProfile` and reports profile-digest evidence; two owners for one role was the defect. `examples/_shared/openai-compatible-owner.ts` is the caller-side reference implementation, and it is example code, not a published export.
  - the multishot router module is deleted with `routerCompletion`, `requireRouterApiKey`, and `defaultRouterBaseUrl`. `runMultishot`, `runMultishotMatrix`, and `runJudge` now require a caller-supplied `MultishotTransport`; `JudgeConfig.transport` is required and `JUDGE_MODEL` is no longer read from the environment. `MultishotToolExecutor` receives `{ transport, signal }` instead of `{ apiKey, baseUrl, signal }`, and the optional `toolTransport` names the leg the built-in delegate tools run on. `estimateRouterCost` is now `estimateMultishotCost` in `src/multishot/cost.ts`.
  - `preflightModels` and `assertModelsServed` take `request: ModelEndpointRequest` instead of `baseUrl` and `apiKey`. Agent Eval asks for a `list-models` or a `probe` check and reads the `Response`, so status, the provider's own `error.message`, `budgetExhausted`, and served-model substitution stay exactly as detectable as before.
  - `runIntentMatchJudge`, `runSemanticConceptJudge`, `handleJudge`, `dispatchRpc`, and `createApp` take `chat: ChatClient` (plus optional `pricing`) instead of `llm: LlmClientOptions`. `/v1/judge` refuses with `llm_not_configured` (503) when no transport is configured, which replaces the old route assertion.
  - The internal OpenAI-compatible client has no default endpoint. `DEFAULT_BASE_URL = 'https://router.tangle.tools/v1'` is deleted and `baseUrl` is required, so a misconfigured caller fails loudly instead of silently billing the public router — the failure `assertLlmRoute` existed to catch, now unrepresentable.
  - `runEvalCampaign` takes `chatFactory: (wiring: CampaignChatWiring) => ChatClient` instead of `llmOpts`, and `CampaignRunContext.chat` replaces `ctx.llmOpts`. The campaign passes each run's `rawSink` and `runId` into the factory, so a transport that binds them still satisfies `assertRunCaptured`'s raw-coverage check. The campaign fingerprint now folds a caller-declared `executionRef` where it previously folded the base URL and provider it can no longer see.

### Added

- `paidJsonChat` collapses the three hand-rolled copies of "reserve the priced maximum, call the transport with a stable call id, settle the receipt, parse the JSON answer" that the two judges and the wire judge endpoint each carried. A malformed answer keeps its settled receipt: the call completed and was billed, so the spend stays known rather than becoming unknown.
- `LlmChargeBounds`: the narrow bound inputs `maximumChargeForLlmRequest` actually reads, so a caller can price a request without naming a transport options type.
- `examples/_shared/openai-compatible-owner.ts` exposes one OpenAI-compatible endpoint two ways — `openAiCompatibleChatClient` for judges and workers, `openAiCompatibleExecutionOwner` for the optimizer surface — as the reference for what caller-owned execution looks like.

### Changed

- The `agent-eval` binary is the one place in the package that reads a provider credential, and it is documented as such. `agent-eval serve` / `rpc` / `rpc-batch` build their own `ChatClient` from `AGENT_EVAL_LLM_*` (or the `OPENAI_*` / `TANGLE_*` equivalents) inside `src/cli-config.ts`. Both a base URL and a key are required; a half-configured server refuses instead of calling an unintended endpoint.

## [0.159.1] — 2026-08-21

### Added

- `pnpm check:canonical-json` (#646, part 3 of 3), wired into `verify:package`. The gate reads every function under `src/` and fails the ones that sort object keys AND serialize in the same body — the shape of a hand-rolled canonical-JSON encoder. Eleven such copies existed before this arc and disagreed on `undefined`-valued keys, `Date`, and integer-like key order, so one value hashed differently depending on which copy ran. Sorting counts through a module-local helper, so splitting the sort into `JSON.stringify(sortKeys(v))` does not evade the gate; a key-SET check that sorts and compares is not reported, because the sorted list is never iterated to build output. An explicit allowlist names the three private legacy verifiers that must keep the retired bytes, and a waiver that matches nothing fails the gate so a stale entry cannot hide a new copy. `CLAUDE.md` names `src/ledger-core/canonical.ts` as the one home.

---

## [0.159.0] — 2026-08-21

### Changed

- Durable digests name their scheme (#646, part 2 of 3). A signed `HypothesisManifest`, a `SealedExperiment`, and an `AgentProfileCell` id are each written once and verified later, possibly by a different release, so each now records the encoder that produced it and verification selects the encoder from the record. `signManifest` writes `algo: 'sha256-rfc8785'` and `sealExperiment` writes the same tag; an `AgentProfileCell` id is now `agent-profile-cell:sha256-rfc8785:<digest>`. Records written under the previous key-sorted `JSON.stringify` scheme — tagged `'sha256-content'`, carrying no `algo`, or carrying the bare `agent-profile-cell:sha256:` prefix — still verify. Each legacy encoder is private to the module that verifies with it and is unreachable from any path that writes a digest; `docs/experiment.md` records when they can be retired. An `algo` this release does not recognize is refused rather than read as valid.
- `hashJson`, `agentProfileHash`, and the analyst-benchmark receipt digests route through `ledger-core/canonical`. Benchmark receipts are digested before they are written and re-digested when they are read back, so they digest the JSON document form: the new exported `jsonDocument()` states that rule — a JSON file cannot carry `undefined`, so an undefined-valued key is absent — while every other ambiguous value stays refused, unlike `JSON.stringify`, which turns `NaN` into `null`. Analyst-benchmark receipts need no algorithm tag: the run identity that gates every resume already pins `implementationSha256`, a digest over the implementation sources including the encoder itself, so a receipt written by another release is refused before any digest is compared.
- `agentProfileHash` is byte-identical to the digest the previous encoder produced, and an AgentRx case definition no longer carries `undefined`-valued metadata keys — both pinned by tests.

### Removed

- `canonicalize` is no longer exported (root and `./experiment`). It was the key-sorting half of the retired digest scheme; `hashJson` canonicalizes internally, and a caller that needs the encoding directly uses `canonicalString` from `./ledger-core`. `manifestContentDigest` is exported in its place: the one synchronous manifest digest, selected by `algo`, that `sequentialPairedGate` now shares instead of re-implementing the rule.

---

## [0.158.0] — 2026-08-21

### Fixed

- Every result-bearing random draw is seeded (#411, criterion 2). Five byte-identical private copies of `mulberry32` lived beside the canonical one, in `src/meta-eval/rubric-predictive-validity.ts`, `src/rl/active-curriculum.ts`, `src/rl/adaptation-eval.ts`, `summary-report.ts`, and `promotion-gate.ts`; four fell back to `Math.random` when the caller passed no seed, so the rubric verdict, the Thompson allocation, the adaptation-curve intervals, and the reported posterior were silently non-reproducible. `src/meta-eval/correlation-study.ts` called `Math.random` directly inside its bootstrap and offered no seed at all. All six now route through `makeRng`, which derives the seed from the observations when the caller supplies none, so the same input reproduces the same interval; `correlationStudy` gains the `seed` option its sibling already had. `Math.random` references in `src/` fall from 19 to 10, and every remaining one produces an identifier or a retry delay that no reported number reads. The seat-by-seat audit table is in `docs/design/statistics-decisions.md`.
- Two documentation fences imported `@tangle-network/agent-eval/../src/trace-repair`, which cannot resolve; they now import `@tangle-network/agent-eval/trace-repair`. Three fences that are not TypeScript — an object fragment, a call elided as `{ ... }`, and a method sketch — are marked `text`.

### Changed

- Test classification for #411 criterion 4, recorded in `docs/design/statistics-decisions.md`: the no-throw assertions that discarded a returned value now assert the value; the ones that pin a void guard's accept case are kept, because for a fail-closed gate "does not refuse a legal input" is the assertion. The five module mocks each carry a one-line justification in their file header, and the six conditional skips are tabulated with the environment variable or platform that gates them.

---

## [0.157.0] — 2026-08-21

### Removed

- 86 published value exports that no consumer binds (#411, criterion 3). Every subpath's named value exports were enumerated mechanically and checked against 31 repositories that depend on this package (each on its default branch, commits recorded in `docs/public-api.md`), this package's own CLI, wire server, examples, tests, and Markdown front doors. A symbol with no evidence in ANY channel left the barrel; 11 whose declaration nothing referenced were deleted outright, and 75 that their own module still uses lost only the `export` keyword. A symbol whose only reference is a test, a doc, a script, or a second module was kept and stays listed as `none` in the census — the census names the five blind spots that make a `none` uncertain, and an uncertain `none` is kept, never deleted. Notable removals: `BUILTIN_RUBRICS` (`./wire`), `otelRunCompleteHook` (`./traces`), `FINDING_SUBJECT_GRAMMAR_PROMPT` and the analyst adapter factories (`./analyst`), the delegate-tool defaults (`./multishot`), and the `EvalRun*` schemas (`./hosted`).

### Added

- `docs/public-api.md` and `pnpm api:census`: every published value export with the consumer that justifies it, classified `production`, `planned`, or `none`, with the evidence for each row and the five blind spots that bound the classification (dynamic imports and namespace binds, repositories outside the sweep, pinned versions, the wire and RPC surfaces, string-keyed dispatch). Consumer evidence lives in `scripts/public-api-consumers.json`, stamped with the commit of every repository read. The census runs on demand: it is a dated reading, not a CI gate.
---

## [0.156.0] — 2026-08-21

### Added

- Logprob-expectation judge scoring (#637). `llmJudge({ scoring: { method: 'expectation', whenUnavailable } })` asks the provider for the log probabilities of the score token and returns the expected grade over the integer grades the model considered, so two answers that both sample `8` separate by how much mass sat on `7` versus `9`. It requires `scale: 'ten'` — an integer grade is one token and a `[0,1]` float is not — and refuses a grade that did not land in exactly one token instead of approximating it. `whenUnavailable` decides the provider-returns-nothing case: `'fail'` throws, `'sampled'` reads the emitted grade. `JudgeScore` gains `scoringMethod` (what actually produced the number, so a run that fell back reads `'sampled'`) and `distribution` (probability mass per grade). Panels are unchanged; `ensembleJudge` consumes the composite either way. No new dependency: the technique is a scoring-loop change, not a package.
- `LlmCallRequest.logprobs: { topLogprobs }` sends `logprobs: true` with `top_logprobs`, and `LlmCallResult.logprobs` carries the parsed per-token window from `choices[0].logprobs.content`, or `null` when the provider returned none. A provider that ignores the field is a fact the caller can read, never an inferred distribution. `wrapLlmClient` forwards both, so every `ChatClient` transport carries them.
---

## [0.155.0] — 2026-08-21

### Added

- `runOptimization({ searchLedger })` and `selfImprove({ searchLedger })` record the candidate search into the canonical `SearchLedger` and return a bounded `searchHistory` receipt (#633). The loop emits the plan (slots = generations x populationSize, one candidate-generation operation per generation, one selection operation, one task per designed scenario-replicate cell), one registration per candidate carrying the exact parent surface it mutated, one attempt per scored cell with the cell's own outcome and accounting, one decision per candidate, and the terminal event. `FileSearchLedger` now has a first-party caller in its own package. The terminal event is appended only when canonical replay accounts for the whole planned denominator, so an interrupted or partly unscored search reports the gap instead of claiming a closed search.
- `search-plan-extended`: a rolling search appends candidate slots and operations to an existing plan instead of opening a second ledger. Replay merges the first plan with every extension, the generation invariant continues across rounds, and the planless refusal is unchanged. The planned task denominator stays frozen.
- `gepaOptimizationMethod({ searchLedger: { identity } })` records GEPA's own candidate population — its parent graph and per-scenario selection scores — into the same ledger through `recordCandidatePopulationSearch()`. `compareOptimizationMethods({ searchHistoryPolicy: 'require-complete' })` now accepts a first-party method, which is what the search-history receipts note promised.

---

## [0.154.0] — 2026-08-21

### Added

- Sequential state reconstruction after a process restart (#411, criterion 2). `EProcessState` now carries the running sums `sumX` and `varSum` next to wealth, n, and the parameters, so the snapshot `state()` returns is sufficient to continue the betting test-martingale. `eProcess({ resume })` rebuilds a process from such a snapshot, and `sequentialPairedGate({ resume })` rebuilds the gate's observe-stream from the new exported `SequentialStreamState` (the e-process state plus the gate decision). A process or gate interrupted at any n and resumed from a JSON round-trip of its state produces the identical wealth sequence, observation sequence, decision, and final state as an uninterrupted run. The snapshot never supplies the parameters: a snapshot recorded under a different alpha, maxBet, null boundary, or threshold is refused with a `ValidationError`, as is one whose fields cannot all be true at once (running sums out of range, a latch without its n, a gate decision this configuration could not have reached). `sequentialDecide` needs no snapshot: it is replayed from the generation history it is handed.

---

## [0.153.0] — 2026-08-21

### Changed

- One canonical-JSON encoder (#646, part 1 of 3). Every non-durable digest and stable serialization in the package now delegates to `ledger-core/canonical` (RFC 8785): `canonicalJson`/`contentHash` (the verdict-cache pair the attestation, campaign-manifest, coverage, and trace-repair digests build on), `hashScenarios`/`Dataset.toJsonl`, `serializeFeedbackTrajectoriesJsonl`, the `runControl` default state/action fingerprints, the code-agent-session `configHash`, `canonicalDigest` (loop provenance), and `argHash`. For plain JSON data the bytes — and therefore every persisted digest over plain data — do not change. What changes: a value with no faithful canonical form is refused with `LedgerCanonicalizationError` instead of coerced. `Date`/`toJSON` objects no longer serialize (pass ISO strings), an `undefined`-valued field no longer silently drops or collides with the absent field, and integer-like object keys sort as strings where the sort-into-a-new-object encoders emitted them in numeric enumeration order first.
- The verdict cache key scheme is `v2:` + the content hash (`VERDICT_CACHE_KEY_SCHEME`). Entries a store holds under the unprefixed scheme miss once and repopulate; no verdict is wrong afterward, only cold.
- `runControl`'s default fingerprint no longer falls back to `String(value)` for an unserializable state or action — two states that differ in such a field must not fingerprint alike, so it throws; callers with such state supply `stopPolicies.stateFingerprint`/`actionFingerprint`. `argHash` likewise refuses args with no canonical form; uncaptured (`undefined`) args still key to `'undefined'`.

---

## [0.152.0] — 2026-08-21

### Added

- `runCampaign({ cellRetry })` — opt-in bounded in-run retry of failed cells. A cell whose failure the caller's `retryable` predicate accepts is dispatched again in the same slot (same `cellId`, same seed, same cost tags) until it succeeds or `attempts` is exhausted, so one router 503 no longer leaves campaign coverage incomplete and forces `runImprovementLoop` to refuse the holdout comparison. Every attempt charges the shared cost ledger (`costUsd` and `costCallIds` on the final cell cover all attempts); a retried attempt keeps its evidence at `<cell>/failure-receipt.attempt-<n>.json` while a final failure keeps `failure-receipt.json`; the final cell records `retryAttempts`; `abortOnCellError` fires only after the last attempt fails, and a cancelled campaign never retries. The exported `transientDispatchFailure()` predicate retries only dispatch-stage failures that `isTransientTransportFailure` classifies as infrastructure hiccups — a judge-stage failure is never transport. `selfImprove({ cellRetry })` forwards the policy to baseline, candidate, and holdout campaigns. Fail-closed default: no retry unless opted in.

---

## [0.151.0] — 2026-08-20

### Added

- `selectParent` on `runOptimization()` and `selfImprove()` (#632): a policy for which scored surface each generation MUTATES. Absent, the loop stays incumbent-anchored and the recorded `parentSurfaceHash` lineage is a chain. Present, the selector receives the Pareto frontier so far, the measured incumbent, the generation history, and the generation index, and returns one frontier parent; the loop hands it to `propose()` as `currentSurface` plus the new `ProposeContext.parentOutcome`, records it as every candidate's `parentSurfaceHash` / `parentComposite` / `observedDeltaFromParent`, and refuses a parent the run never measured to completion. Promotion is unchanged: a candidate still has to beat the incumbent, and `incumbentOutcome` stays the global bar. `crowdedFrontierParent({ seed })` from `/campaign` is the provided policy, a seeded NSGA-II crowded tournament over `paretoFrontierWithCrowding` that prefers isolated frontier parents and is deterministic per `(seed, generation)`.
- Two evidence records for the agent-engine integration arc. `agent-engine-shim-live-proof` (MEASURED-ONCE): the Anthropic loopback shim serves an unmodified Claude Code CLI driving a GEPA autoresearch optimization on the published 0.150.2 npm + PyPI packages, fully metered — 8/8 anthropic-wire requests admitted and completed, totalCostUsd 0.029778336 with accountingComplete true, baseline 0.286 -> winner 1.0 on the deterministic toy objective. `gepa-bridge-machinery-certification` (MEASURED-ONCE, negative disclosed): the GEPA bridge machinery is certified on AIME-2025 (150/150 evaluations, 22 proposals, measured-worse candidates rejected, dual-count integrity held), while the lift verdict is NOT measured — two held-out items exceed glm-5.3's 16000-token reasoning envelope / 480s dispatch wall, and the fail-loud comparison refuses partial verdicts by design.

---

## [0.150.2] — 2026-08-20

### Added

- `economics.spend` on the supervisor-run report and `spendUsd` on the rollup (#660): both total-spend measurements as named fields with their denominators, never one bare number. `spend.journalDerived` (journal `metered` + `settled` rows) answers execution accounting — what execution observably consumed; `spend.closeRecord` (loops `state.json` `result.spentUsd`, or Runtime `result.json` `spentTotal.usd`, which the analyzer now reads) answers billing — what the store recorded as settled at close. Each run-level measurement carries its record count; each rollup measurement carries `runs`, its own denominator, because the two sums cover different run sets (measured in discovery-lab: 4.762B input tokens journal-derived over 918 runs vs 4.780B close-record over 868 runs, ~0.4% apart). Divergence is a signal to read, not an error. `totalUsd` stays as the collapsed compatibility field; its docstring names the pick order and points to `spend`.
- `summarizeNumberSeries(values)` on the statistics surface (#659): the distribution fold (`n` / `min` / `p50` / `p90` / `max` / `sum`, nearest-rank quantiles) that previously lived only inside the supervisor-run analyzer as the worker-wall summary. Returns the exported `SeriesDistribution`, or `null` for an empty series. `WallDistribution` is now a type alias of `SeriesDistribution` and the analyzer reuses the helper in place, so the two folds cannot drift.

### Fixed

- The `/v1/messages` shim translation accepts `system`-role messages inside the `messages` array. Measured blocker (live proof against published 0.150.1): claude CLI 2.1.232 injects system-role turns mid-conversation — the `--max-budget-usd` status line ("USD budget: $0/$1; $1 remaining", sent on every engine run because the bridge always passes the budget flag), session-front listings, and task-tool reminders — and the translation refused each with a 400 `message role must be 'user' or 'assistant'`. The canonical contract already allows the system role at any position, so an injected system turn now translates to a canonical system message in place, with the same text-block joining and `cache_control` stripping as the top-level `system` field, which keeps its slot at the front. Two verbatim captured wire bodies ship as test fixtures.
- `orchestration.supervisorWallMs` now populates on Runtime's file-backed layout (#658). Runtime writes no completion stamp, so the field read `unavailable` on 918 of 918 analyzable discovery-lab runs. When the completion stamp is missing, the analyzer derives the wall from the journal's first-to-last event stamps (spawned / settled / cancelled / metered) and reports the derivation in the new `supervisorWallSource: 'stamps' | 'journal-span'` field — never a silent substitution. `journal-span` is a lower bound; `idleMs`, `idlePct`, and `workerUtilization` integrate to the same bound. A run with explicit stamps reports `stamps` and is unchanged; a run with no journal keeps both fields `unavailable` with the same reason. An inverted stamp pair stays unavailable (corruption, not absence).
- `readRuntimeSupervisorRun` no longer throws on a run dir without `spawn-journal.jsonl` (#657). It returns the same absent-shaped sources `readLoopsSupervisorRun` returns for a missing store — `journal` and `workers` null, each with a reason — so every dependent metric reads `unavailable`, never 0. Measured in discovery-lab: 294 of 1,212 real run dirs have no spawn journal, and every fleet consumer wrapped the reader in its own guard. `RuntimeReaderOptions.strict: true` opts back into the throw. A journal that exists but cannot be parsed still throws. `SupervisorRunSources` gains optional `journalMissingReason`, which the analyzer uses verbatim so a non-loops layout names its own journal file.
- Docs freshness sweep against the 0.150.1 surface. `docs/campaign-proposers.md`: the metered agent CLI path records its measured status (tool calls translate, dual-wire receipts must match admitted attempts), names the `-inf` trap (an agent engine's one registering evaluation costs the full train set against `maxEvaluations`), and the Runtime Knobs table gains `maxEvaluations` (agent engines), `budget.maxRequests` (agent engines), and `expectUsage`; the unproxied-engine example is labeled as the unproxied path. `docs/concepts.md` no longer claims three exported bias probes: `verbosityBias` is the one shipped probe, and `JudgeInsight.positionalBias`/`selfPreference` are caller-filled fields. `docs/adapters-observability.md` drops the deleted `createOtelBridge` design note (the module left in the stranded-module deletions) and points at `createHostedClient` + `/v1/traces/ingest` instead. `clients/python/README.md` documents the fully metered agent-engine path behind `optimizer.anthropicEndpoint`. `docs/wire-protocol.md` version example matches the current release.
- `examples/agent-engine-optimizer/`: the first example of the metered agent-engine path. `selfImprove` + `gepaOptimizationMethod` with the `autoresearch` engine drives a real `claude` CLI through the loopback Anthropic route (`optimizer.anthropicEndpoint: true`). The example encodes the measured constraints as code: `maxEvaluations` at least the train-set size (one registering aggregate eval costs the whole training pool, enforced at startup), `expectUsage: 'off'` for a deterministic no-LLM evaluator, and output-token headroom for reasoning models. The README documents the receipt fields the run prints and the 0.150.2 system-role translation prerequisite for unmodified CLI runs.
- `runDispatchServer` no longer aborts every dispatch on current Node. The server keyed client-disconnect detection on the request stream's `close` event, which Node fires when the request BODY completes, so every worker call aborted ~immediately and the two-process `distributed-driver` example failed end to end. Disconnect detection now keys on the response stream's `close` with `writableEnded` still false. `src/adapters/http.test.ts` covers both directions: a slow dispatch completes untouched, and a mid-flight client abort reaches the worker's `ctx.signal`.
- Examples freshness sweep — every directory under `examples/` re-verified compile + run as documented:
  - `distributed-driver` names its dispatch (`dispatchRef`) — `httpDispatch` returns an anonymous function, which the campaign manifest rejects — and sets `expectUsage: 'off'` for its stub worker.
  - `multi-shot-optimization` and `selfimprove-quickstart` printed `hold` while their READMEs promised `ship`: the gate's exact paired test cannot reach 95% significance below six paired holdout observations. Both now hold six cases and ship; the READMEs state the floor.
  - `fine-tune-with-prime-rl`: the shipped fixture predated the 0.126 `RunRecord` shape (`costProvenance`, `terminalOutcome`) and its rows sat on the holdout split, so the documented command crashed and, once past validation, exported ZERO rows silently. The fixture is regenerated on the `search` split with top-level `prompt`/`completion` (`outcome.raw` is numeric-only by contract), text lookups throw on missing fields instead of exporting placeholder rows, an empty export now fails loudly, and the README command paths and pinned output are verified.
  - `customer-otel-traces` read the retired `failureMode` field, so its "Failures" section silently vanished; it now counts `outcome.raw.error_span_count` and the README pins the real report, including the failure-class recommendation.
  - `hosted-ingest-server` gains the README the index always pointed at, and the file-header `curl` now carries the required `X-Tangle-Wire-Version` header (verified against the live server: without it, 400).
  - `same-sandbox-harness`'s documented `tsx -e` snippet used top-level await, which tsx rejects in string-eval; the README now uses a dynamic import (verified to run).
  - `foreign-agent-quickstart` moved to the standard `LLM_BASE_URL`/`LLM_API_KEY`/`LLM_MODEL` variables and declares `expectUsage: 'off'` for its unmetered demo transport.
  - Optimizer examples (`self-improve-optimizer`, `compare-optimization-methods`, GSM8K, AppWorld) encode the measured GEPA lessons: `LLM_BASE_URL` is required (no silent `api.openai.com` default), every GEPA engine run pins `reflection_lm_kwargs: { num_retries: 0 }` via the shared `examples/_shared/gepa-reflection.ts`, worker `maxTokens` is env-tunable with a reasoning-model headroom note, and `GEPA_MAX_EVALUATIONS` documents the >= train-partition-size floor.
  - Model ids refreshed across examples: retired `gpt-4o`/`gpt-4.1-mini`/`claude-sonnet-4-6` literals replaced with served ids (`deepseek-v4-flash`, `glm-5.3`; RunRecord literals carry the required snapshot suffix).
  - Removed the AppWorld halo chat launcher and `halo-chat.sh`: launchers for an external analysis engine that no documented example references. `run-bench.ts` requires `APPWORLD_DIR` explicitly instead of defaulting to a machine-local path.

---

## [0.150.1] — 2026-08-20

### Added

- Tool calls flow through the Anthropic loopback shim, so the REAL `claude` CLI can be served. Measured blocker: claude CLI 2.1.232 POSTs `/v1/messages` with `tools` (23 entries), `thinking`, `context_management`, and `output_config`; the shipped translation refused all four pre-admission, so every real CLI call failed with a 400. The canonical contract (`LlmCallRequest`/`LlmCallResult`, and therefore `ExternalOptimizerChatRequest` and the execution-owner result) gains optional `tools` (function-calling shape), `toolChoice`, response `toolCalls` (`{id, name, argumentsJson}`), and the `tool` message role. The `/v1/messages` translation maps Anthropic `tools`/`tool_choice` and `tool_use`/`tool_result` blocks in both directions, and the SSE synthesis renders canonical tool calls as `tool_use` content blocks (`content_block_start` + `input_json_delta` + `content_block_stop`, `stop_reason: tool_use`). `createOpenAiCompatibleExecutionOwner` passes tools through to the OpenAI wire and normalizes `finish_reason: tool_calls` to the canonical `tool_use`; a tool-free answer to a tool-carrying request stays a valid answer. A tool-carrying call reserves and settles exactly like a text call.
- Strip-and-record for Claude control fields on the shim: `thinking`, `context_management`, `output_config`, replayed reasoning blocks, and unknown tool-entry keys have no token-billing semantics on the owner wire, so the shim drops them instead of refusing, and discloses the dropped names in the `strippedFields` ledger tag on the paid call. Refusals stay loud for images, server tools, `top_p`, `top_k`, and `stop_sequences`.

### Fixed

- `projectCampaignCellQuality` names the `JudgeScore` shape mismatch. Two exported types share the name: the campaign verdict (`{dimensions, composite, notes}`) and the root export's flat row (`{judgeName, dimension, score}`). A cell carrying the flat shape now throws `CampaignJudgeScoreShapeError` with both import paths in the message instead of an opaque `TypeError` deep inside aggregation.
- `docs/campaign-proposers.md` documents the measured `expectUsage` pothole: `selfImprove` defaults to `'assert'`, which fails a run whose evaluator is deterministic and makes no LLM calls — set `expectUsage: 'off'` there.

---

## [0.150.0] — 2026-08-20

### Fixed

- The GEPA bridge forwards the required `seed` input into every standard `gepa` engine configuration (`engine.seed`) on both supported GEPA generations: the published 0.1.4 launcher config and the pinned source revision's engine config. The bridge previously hashed the seed into the run identity but never passed it to GEPA, so two runs differing only in seed got different `compatibleRunId`s with identically-distributed unseeded behavior. Agent engines (`autoresearch`, `best_of_n`, `meta_harness`) accept no seed parameter; the bridge output now reports that asymmetry as `seedApplied` (false when a recipe includes an agent engine), `GepaBridgeOutput` requires the flag, and `gepaOptimizationMethod` surfaces it in the returned `provenance.seedApplied`. A caller-supplied `engineConfig.engine.seed` is rejected on both sides of the wire because the run seed owns that field — set the seed once at the comparison level. TypeScript from this release requires an `agent-eval-rpc` build that emits `seedApplied`; the packages release in lockstep.

### Added

- `createOpenAiCompatibleExecutionOwner` in `/campaign`: a shipped `ExternalOptimizerModelCall` for the metered optimizer-model path, backed by any OpenAI-compatible `/chat/completions` endpoint via the package's own `callLlm` + `costReceiptFromLlm`. The examples' `loadOptimizerExecutionOwner` now defaults to it, built from `LLM_BASE_URL`/`LLM_API_KEY`, so every documented optimizer example command runs without `OPTIMIZER_EXECUTION_OWNER_MODULE`; the module override path is unchanged.
- The GSM8K comparison example validates every required environment variable at startup and reports the complete missing list before its first paid call. Its header and `examples/README.md` document dataset acquisition: the exact commands that convert the GSM8K test split into the `{id, question, answer}` JSONL the loader expects.
- `servedModelPolicy?: 'exact' | 'allow-within-family'` on `OpenAICompatibleOptimizerModel` and on the metered optimizer model proxy. Default `'exact'` keeps the current behaviour: any substitution fails the proxied call with a 502. `'allow-within-family'` accepts a same-provider-family substitute at both enforcement points (execution receipt and response body), keeps family-level claims, and forfeits per-model claims. A cross-family substitute is always rejected. `ServedModelPolicy` is exported from the root barrel.
- `upstreamReportedEvaluations` is now typed on `GepaBridgeOutput`, validated (non-negative safe integer), and surfaced as `provenance.upstreamReportedEvaluations` next to the callback-metered `evaluationCount`. The bridge has always emitted it; the TS side previously discarded it, so a divergence between GEPA's own counters and the metered count was invisible.
- `docs/campaign-proposers.md` gains a "Runtime Knobs" table: `timeoutMs` (30-minute bridge default), `dispatchShutdownTimeoutMs` (5-second cost-settlement deadline), `servedModelPolicy`, `reflection_lm_kwargs` (`num_retries: 0`; `max_tokens` family caps), and `maxProposerCostUsd` — each with its default, its failure mode, and where to set it.
- Metered agent CLI engines for `gepaOptimizationMethod`. `optimizer.anthropicEndpoint: true` admits the `autoresearch` and `meta_harness` engines in proxied mode. The loopback model proxy grows a `POST /v1/messages` route (Anthropic Messages API) that translates each `claude` CLI call onto the same canonical execution-owner call, reservation, receipt, and budget pipeline as reflection traffic, and synthesizes the SSE stream the CLI requires from the completed call. The bridge child env gains `ANTHROPIC_BASE_URL` (loopback origin), an ephemeral `ANTHROPIC_AUTH_TOKEN`, and `ANTHROPIC_MODEL` — injected after `removeCredentialEnvironment`, so the ephemeral token stays the only credential the child sees. Budget exhaustion surfaces to the CLI as a terminal 402. Dual-count integrity splits by wire: the bridge-reported reflection counts must equal the proxy's OpenAI-wire counts, and Anthropic-wire receipts must equal admitted Anthropic-wire attempts (`wire: 'anthropic'` receipt tag, `wireUsage()` on the proxy handle, `anthropicEndpoint` counts in provenance). The route translates text conversations only; tool use, thinking, images, `top_p`, `top_k`, and `stop_sequences` are refused loudly — tool metering needs a tool extension of the execution-owner contract.

### Fixed

- `docs/campaign-proposers.md` no longer tells readers to keep API keys "in environment variables": the bridge child is spawned with a fixed allowlist environment, so an exported shell variable never reaches it. The doc now names `runner.env` as the only credential channel, states that `removeCredentialEnvironment` strips credential-shaped keys from `runner.env` when `optimizer` is set, and describes the loopback proxy URL + ephemeral key the metered path passes instead.
- `examples/self-improve-optimizer/`: a runnable `selfImprove()` + `gepaOptimizationMethod()` path — one call from a tiny inline case set to a gated release decision, with env-validated budgets and the default OpenAI-compatible execution owner. The maintainer skill gains an "Optimization Surface" routing table, `docs/campaign-proposers.md` gains a "Choose The Entry Point" section (`selfImprove` = improvement entry, `compareOptimizationMethods` = measurement entry), and the `selfimprove-quickstart` README no longer routes official-optimizer users to the comparison entry.

- The evidence registry: one canonical home for measured claims. `evidence/records/*.json` hold typed records (claim, instrument, exact command, arms, denominator, result, evidence state `CERTIFIED`/`MEASURED-ONCE`/`RESOLVED-NULL`/`UNVERIFIED`/`KILLED`, artifacts, cost, confounds, optional experiment seal digest), validated by `evidenceRecordSchema` from `./experiment`. `pnpm run evidence:render` generates `evidence/INDEX.md` from the records; `pnpm run evidence:check` (inside `verify:package`) fails on an invalid record or a stale index, so the human index can never drift from the data. Initial migration: seven records spanning trace-repair (gated-stop confirm, free-lunch), multishot (golden oracle v1), trace-analysis (GEPA-certified prompt, prime-vs-dspy), creative-cad, and vertical-bench (parity no-flip).

### Fixed

- `costReceiptFromLlm` / `costReceiptFromLlmError` return JSON-clean receipts: absent optional fields (`reasoningTokens`, `cachedTokens`) are omitted instead of carried as explicit-undefined keys, which the external-optimizer proxy's `assertJsonValue` rejects. Execution owners no longer need a `JSON.parse(JSON.stringify(...))` round-trip before returning receipts.

---

## [0.149.0] — 2026-08-18

### Removed

- Twelve modules and their tests: `reviewer`, `analyst/knowledge-capture`, `multi-toolchain-layer`, `dual-agent-bench`, `workspace-inspector`, `golden-matcher`, `ui-finding`, `slo`, `adapters/langchain`, `judge-runner`, `cost-report` and `worker-driver-seed`.

  0.145.3 tiered the root barrel to consumer-imported symbols and documented front doors. These twelve lost their last export path in that pass and kept their source files. Each is unreachable from all 28 build entry points, so none has shipped in `dist` since 0.145.3, and the only importer each retained was its own test.

  **The public export surface does not move.** A build of 0.148.0 and a build of this release each declare 3,447 export entries, and the two lists are identical. No consumer of any published version can be importing a deleted name, because none of them was reachable to import.

### Changed

- Four doc comments named a deleted symbol and now describe the surviving behaviour: `multi-layer-verifier` (twice), `fuzz/types` and `contract/self-improve`, plus the `docs/feature-guide` feature map. `dist` loses 753 bytes, all of it that doc-comment text.

### Migration

Nothing to do. No symbol removed here has been importable since 0.145.3.

One repository still names three of them. `starter-foundry` imports `runAssertions`, `WorkspaceAssertion` and `WorkspaceSnapshot` from this package and pins it to exactly `0.135.1`, where those symbols still exist, so it builds today and this release does not change that. The constraint it already carries is that it cannot move past 0.145.3 without porting them, and that predates this release by four versions. The workspace-assertion helpers were a thin projection over a snapshot it already builds itself.

---

## [0.148.0] — 2026-08-18

### Added

- `@tangle-network/agent-eval/experiment` publishes the evidence receipt: `createEvidenceReceipt`, `verifyEvidenceReceipt`, `isIndependentEvidence`, `EVIDENCE_RECEIPT_VERSION`, `EVIDENCE_AUTHORITY_KINDS`, `INDEPENDENT_EVIDENCE_AUTHORITY_KINDS`, and the `EvidenceReceipt` / `EvidenceBinding` / `EvidenceAuthority` / `EvidenceAuthorityKind` / `EvidenceReceiptVerification` / `CreateEvidenceReceiptInput` types.

  A receipt binds one Runtime execution to the measurement that judged it, without either package importing the other. It carries stable pursuit and run identity, the exact candidate, evaluator, environment, input-set and output content identities, the result digest, and the authority class that made the observation. The payload is attested with the existing canonical report attestation, so mutating any bound field invalidates the receipt.

  The authority vocabulary is closed. An unknown or misspelled kind is never independent, and `candidate-self-report` is never independent, so a candidate cannot certify itself by accident.

- A bounded `SearchHistoryReceipt` over the canonical `SearchLedger`, plus search-history coverage and `searchHistoryPolicy: 'require-complete'` on `compareOptimizationMethods()`. Strict mode refuses missing or denominator-incomplete optimization evidence before untouched-final-test scoring. Rich events remain only in the ledger.

### Fixed

- The packed dependency cohort is read from the manifests instead of a second hand-kept list.

### Changed

- No existing export changed.

---

## [0.147.0] — 2026-08-16

### Removed

- `decideNextUserTurn`, `DecideNextUserTurnOpts` and `buildDriverSystemPrompt`, with the driver module and the `user-simulation-driver` example. A role written as a code function cannot be optimized, and a persona driver is an `AgentProfile` on a graph edge, not a packaged function. All five first-party callers now own the role in their own repositories, where the prompt is product data they can change and measure: gtm-agent, legal-agent, insurance-agent, workcomp-agent and creative-agent.
- `ConvergenceTracker` and the convergence tracker module. Its only caller was `AgentDriver`, which 0.145.22 deleted, and it never reached the barrel. `analyzeSeries` in `src/series-convergence.ts` is unaffected — it reads drift across runs, not progress within one.
- `PersonaConfig.feedbackPatterns`, the `FeedbackPattern` type, and `PersonaConfig.driverModel`. `feedbackPatterns` told `AgentDriver` which product approvals to reject, and `driverModel` picked its driver model; with the class gone nothing reads either, in this package or in any repository that depends on it. A field that advertises behaviour the package no longer has is worse than no field.
- Nothing else on the public surface changes. `PersonaConfig` and `DriverState` stay: a harness that writes its own driver still describes a persona and a produced state with them.

### Migration

A caller that drove a conversation with `decideNextUserTurn` owns two things now: the system prompt that states what its simulated professional demands, and one priced call that turns the transcript into the next message. Both stay reachable from this package — `CostLedger.runPaidCall` prices and attributes the call, `maximumChargeForLlmRequest` caps it, `costReceiptFromLlm` records it, and `assertServedModel` (published in 0.145.22) holds the transport to the model id it was asked for. gtm-agent's the eval persona driver is the worked example.

A caller pinned below 0.145.22 cannot import `assertServedModel`. Check what the pinned version did before porting: `decideNextUserTurn` did not call the guard before the 0.145.x line, so a port that omits it there matches the pinned behaviour exactly.
## [0.146.0] — 2026-08-16

### Added

- `@tangle-network/agent-eval/multishot/golden` — frozen recordings of what a multishot conversation engine produces on a closed set of deterministic scenarios, and a framework-free check any engine can point at.

  A record holds two things. The REQUEST LEDGER: every transport call each leg received, in issue order, with its model, temperature, token budget, advertised tool definitions and full message log — the four places two orchestrations diverge without their return value changing. And the OUTCOME: the `MultishotResult` without wall-clock `durationMs`, or the throw reduced to its class, its message and the cell spend it declares for the cost ceiling. Matrix records add the returned `MatrixResult`, the judge calls, and every file the run persisted.

  13 shot scenarios and 1 matrix scenario cover the turn-count edges (0, NaN, 1, 3, 10), silent multi-tool turns, an unknown tool with unparseable arguments, typed artifacts of two kinds, both cost provenances, driver retry and full model rotation, and all three error paths. Everything is scripted: no network, no clock in a recorded field, no random number.

  `assertMultishotGoldenScenario` / `checkMultishotGolden` and the matrix pair report every field that moved, by name. `docs/multishot-golden-records.md` documents the contract and the regeneration path.

  Records are frozen. `scripts/record-multishot-golden.ts` never picks an engine for you, captures every scenario twice and refuses an unreproducible one, and cannot overwrite an existing version — a behaviour change mints a NEW version file and the diff between them is the reviewable evidence.

### Changed

- No existing export changed. `runMultishot` and `runMultishotMatrix` are untouched.

---

## [0.145.22] — 2026-08-16

### Removed

- `AgentDriver` and `AgentDriverConfig`. The class was absent from the barrel and from every published subpath, so no consumer could import it. Nine sibling default branches and ten published npm dependents carry zero callers.
- `MetricsCollector`, `TurnMetrics` and `DriverResult`. Each existed only to serve `AgentDriver`, and none reached the export surface.

### Added

- The served-model guard reaches the public surface: `assertServedModel`, `assertServedModels`, `assertCrossFamilyServed`, `checkServedModel`, `servedModelAcceptable`, `ModelSubstitutionError`, `ServedCrossFamilyError`, and the `AssertServedModelOptions` / `AssertCrossFamilyServedOptions` / `ServedModelCheck` / `ServedModelVerdict` types. A harness that owns its own conversation loop needs the same check the packaged drivers make — hold the transport to the model id it was asked for — and could not reach it. Without this, migrating off `decideNextUserTurn` means dropping the check. `docs/building-doctrine.md` names `assertCrossFamilyServed` as an enforcement mechanism, so the whole family ships together rather than the half a driver happens to call.

### Changed

- The `buildDriverSystemPrompt` and `decideNextUserTurn` deprecation notices cite `tangle-network/agent-eval#618`, the open issue that tracks their removal, instead of a closed issue in another repository.

---

## [0.145.21] — 2026-08-16

### Changed

- `@tangle-network/agent-interface` is declared as `^1.0.0` instead of the exact `0.56.0`. Interface 1.0.0 publishes the surface of 0.56.0 unchanged and states a compatibility promise: a minor release is additive, a patch release is a fix, and only a major release removes or narrows. A caret range reads that promise, so a later additive minor needs no release here, and a consumer that installs this package beside another first-party package resolves one interface copy instead of two.
- `@tangle-network/agent-core` moves to 0.9.4, which is the release that depends on interface 1.0.0. An older core pin drags its own interface copy into the tree.
- `pnpm.minimumReleaseAgeExclude` accepts `@tangle-network/*`. The 3 day release-age floor refused a first-party version published the same day, which blocked adoption of the package this repository releases against.
- `scripts/verify-package-exports.mjs` asserts the declared range and the resolved version apart. A caret range and the single version it resolves to are different strings, so one expectation cannot cover both.

---

## [0.145.20] — 2026-08-16

### Fixed

- A matrix cell that spent money and then threw recorded `costUsd: 0` and `durationMs: 0`. That spend left the cumulative sum `costCeiling` reads, so a run kept scheduling cells after real spend passed the ceiling. A failed cell is now billed for the spend it declares.
- `runMultishot` lost the cost of every driver attempt that billed and returned empty content. Those calls are now charged as they happen, so `MultishotDriverEmptyError` no longer discards the whole conversation's spend.
- A cell that returns a non-finite or negative `costUsd` no longer disables the ceiling for the rest of the run. `NaN` in the cumulative sum makes `>= costCeiling` false forever. Such a result now fails its own cell and the ceiling stays enforceable. An unusable `durationMs` reaches only `meanDurationMs`, so it is recorded as 0 with a warning and the cell keeps its verdict and its cost. A wall clock that steps back mid-cell makes an elapsed time negative, so this is a reachable state.
- A shot whose call reported neither a cost nor usage priced that call at 0 and still reported the total as a complete estimate. `runMultishot` now reports `costProvenance` on success, so the cell records `uncaptured` and the run counts it. The error path already reported this; the success path did not.
- `withCellSpend` lost the spend and replaced the original error when the thrown value was frozen, sealed, or otherwise non-extensible. Such a value is now wrapped in an `Error` that carries the spend and keeps the original as `cause`.

### Added

- `withCellSpend(error, spend)` and `readCellSpend(error)` on `@tangle-network/agent-eval/matrix`. A `runCell` implementation that spends before it throws declares that spend with `throw withCellSpend(err, { costUsd, durationMs, kind })`. The carrier is read structurally, so a throw that crosses a package boundary still bills.
- `CellResult.costProvenance` names the origin of `costUsd`: `observed`, `estimated`, or `uncaptured`. A failure that declares no spend records `uncaptured`, which is distinct from a measured zero.
- `MatrixResult.summary.costUncapturedCells` and `AxisSummary.costUncapturedCells` count the cells whose cost is a subtotal. Above 0, `totalCostUsd` is a floor on real spend, not the total.
- `RunAgentMatrixOptions.maxCellCostUsd` bounds what one cell can spend. A cell whose cost is a subtotal is charged that bound against `costCeiling` instead of its known amount, so spend a cell hid cannot walk the run past its budget. It changes only what the ceiling reads: `CellResult.costUsd` and `summary.totalCostUsd` keep reporting known spend. `runMultishotMatrix` forwards the option.
- `MatrixResult.summary.ceilingChargedUsd` reports the figure the ceiling read. It exceeds `totalCostUsd` only when `maxCellCostUsd` charged a bound.
- `MultishotResult.costProvenance` lets a shot declare whether its `costUsd` is a total or a subtotal. It is optional, so an engine written before this field behaves as before. `assertMultishotShotResult` validates it when present and rejects an `uncaptured` provenance that carries a number.

### Changed

- The multishot cell declares the shot's own subtotal plus settled judge cost when it fails after the shot returns, and reports `costProvenance: uncaptured` when a judge cost was never reported. A shot that declares no spend is rethrown untouched, so the cell records as uncaptured rather than claiming a fabricated total.
- `runMultishotMatrix` writes `costUncapturedCells` and `ceilingChargedUsd` into `summary.json`. `summary.md` labels the cost line "Cost (at least)" and carries a caveat line when any cell reported a subtotal, so a reader of the on-disk report cannot mistake the figure for the run's whole spend.
- Refreshed the analyst benchmark dependency-lock hash for this version.

---

## [0.145.19] — 2026-08-16

### Added

- Add `RunMultishotMatrixOptions.runShot`, the per-cell conversation engine for `runMultishotMatrix`. It defaults to `runMultishot`. A consumer supplies an alternative engine and keeps the substrate cell body: fan-out, concurrency, the cost ceiling, the judge slots, the cell composite, the per-cell writers, and the run summary.
- Export `MultishotShot`, the shot signature, and `MultishotCellOutput`, the per-cell output type. A consumer engine is checked against these types instead of a structural copy.
- Export `MultishotShotResultError` and `assertMultishotShotResult`. The matrix validates each shot result and fails the cell loud. It never falls back to the default engine. The guard reads every required field of each transcript row and each artifact, including `toolCalls` elements and `invocation.args`. It rejects an untyped artifact before the cell scores as though the artifact was never produced, and a non-finite `costUsd` before the value makes every cost number NaN. The guard does not protect spend: a rejected cell records `costUsd: 0`, which is how the matrix records every failed cell.

### Changed

- The multishot matrix now applies `assertMultishotShotResult` to the default engine's result too. A custom tool executor that returns non-string `content`, or a custom transport that reports a negative or non-finite `costUsd`, now fails the cell instead of writing the value into the cell artifacts.

---

## [0.145.18] — 2026-08-16

### Changed

- Align the exact `@tangle-network/agent-core` and `@tangle-network/agent-interface` dependencies with `0.9.3` and `0.56.0`.
- Packed consumers now resolve one Core and Interface contract set through Eval.

---

## [0.145.17] — 2026-08-16

### Changed

- Align the exact `@tangle-network/agent-core` and `@tangle-network/agent-interface` dependencies with `0.9.2` and `0.55.0`.
- Packed consumers now resolve one Core and Interface contract set through Eval.

---

## [0.145.16] — 2026-08-16

### Changed

- Align the exact `@tangle-network/agent-core` and `@tangle-network/agent-interface` dependencies with `0.9.1` and `0.54.0`.
- Packed consumers now resolve one Core and Interface contract set through Eval, Knowledge, and Runtime.

---

## [0.145.15] — 2026-08-15

### Added

- Add runnable entry points for evaluation, experiment planning, trace analysis, sealed experiments, verification, and optimizer adapters.
- Add measured unconditional-continuation and gated-stop studies for trace repair.

### Changed

- Align the exact `@tangle-network/agent-core` dependency with `0.9.0`.
- Size gated-stop confirmation draws from the registered power curve and reject substituted served models before spend.

### Fixed

- Read registered binary outcomes as `1` or `0` in paired estimates and intervals.
- Give each continuation rollout an independent seed and clear stale assay rewards before every run.

---

## [0.145.14] — 2026-08-15

### Changed

- Align the exact `@tangle-network/agent-core` and `@tangle-network/agent-interface` dependencies with `0.8.1` and `0.53.0`.
- Packed consumers now resolve the one-copy `0.8.1` Core and `0.53.0` Interface cohort through Eval's release verification.

---

## [0.145.13] — 2026-08-15

### Added

- Add `streamCodeAgentJsonlFile` and `parseCodeAgentJsonlFile`, which read a code-agent transcript one line at a time and retain only the unterminated tail, so a session past V8's 536,870,888-character string ceiling can still be ingested. `parseCodeAgentJsonl` keeps its existing string-entrypoint signature and behavior.

---

## [0.145.12] — 2026-08-14

### Fixed

- Concurrent candidate campaigns now cancel active siblings after the first candidate failure while preserving caller cancellation.

---

## [0.145.11] — 2026-08-14

### Changed

- Align the exact `@tangle-network/agent-core` and `@tangle-network/agent-interface` dependencies with `0.8.0` and `0.52.0`.
- Packed consumers now resolve the one-copy `0.8.0` Core and `0.52.0` Interface cohort through Eval's release verification.

---

## [0.145.10] — 2026-08-13

### Changed

- Align the exact `@tangle-network/agent-core` and `@tangle-network/agent-interface` dependencies with `0.7.1` and `0.49.0`, so downstream consumers share one current contract cohort.

---

## [0.145.9] — 2026-08-13

### Fixed

- `runProfileMatrix()` now retains failed moving-model cells when the canonical `UNKNOWN_MODEL` receipt marker is present.
- The marker counts as absent served-model evidence only on failed rows; successful rows and non-canonical invalid model strings remain rejected.

---

## [0.145.8] — 2026-08-13

### Added

- Export the durable campaign cache reader and canonical cell-cache path from `@tangle-network/agent-eval/campaign`.
- Consumers that inspect retained campaign cells can now use Eval's identity and cost-provenance validation without copying its filesystem parser.

---

## [0.145.7] — 2026-08-13

### Fixed

- `runProfileMatrix()` now retains failed moving-model cells when no served model was observed.
- These rows use explicit unknown model, uncaptured cost, and incomplete usage markers instead of fabricated snapshots or zero measurements.
- Successful moving-model cells still require one immutable served model snapshot.

---

## [0.145.6] — 2026-08-13

### Fixed

- `runCampaign()` now passes its existing per-invocation `runAttemptId` through every `DispatchContext`, so failed profile retries receive distinct workspace identities while completed cache reuse remains unchanged.

---

## [0.145.5] — 2026-08-12

### Fixed

- External text optimizers now receive a finite zero penalty when a continue-on-error campaign cell fails.
- Eval preserves that cell as failed and unscored, retries it instead of caching it, and keeps `abortOnCellError: true` fail-fast.

---

## [0.145.4] — 2026-08-12

### Added

- Consumers that split one profile matrix across bounded external grants can
  create one Eval-owned plan, pass disjoint rows to each segment, reuse the
  same segment identity to resume failed cells, and call finalization only
  after every declared row is claimed.
- Finalization preserves the ordinary `runProfileMatrix` result and reports
  missing, failed, and zero-score rows separately.

---

## [0.145.3] — 2026-08-12

### Fixed

- Accept and preserve a provider-qualified snapshot when an optimizer callback reports the requested model.
- Reject true model substitution and conflicting response and receipt identities.

---

## [0.145.2] — 2026-08-12

### Changed

- Align the exact `@tangle-network/agent-core` and `@tangle-network/agent-interface` dependencies with `0.6.1` and `0.47.0`, so downstream consumers share one current contract cohort.

---

## [0.145.1] — 2026-08-11

### Fixed

- Restored the root `pairArms` export (with its `PairArmsOptions`, `PairArmsResult`, `MatchedPair`, `MatchedRunRecordPair`, and `PairRunRecordsResult` types). Published `agent-knowledge` dists (7.0.x) import `pairArms` from the package root at ESM link time, so its removal in 0.144.13 crashed those consumers at import. The 0.145.0 census read consumer sources; published dists are consumers too.
- `verify:package` now proves every typed entry point's `d.ts` and `js` agree exactly: a name the `d.ts` declares as a value must be a runtime export of the `js`, and the reverse. TypeScript classifies each candidate name, so the check is independent of the declaration bundler's output format.

---

## [0.145.0] — 2026-08-11

Breaking release: the deep clean. The measured consumer-import census is the compatibility contract — every symbol any consumer imports keeps its exact specifier; everything with zero importers is deleted.

### Removed (breaking)

- The generation-1 eval spine: `executeScenario`, `BenchmarkRunner`, the legacy reporter, the no-op `normalizeScores`, and the dead legacy exports of `types.ts` (`JudgeConfig`, `BenchmarkReport`, `BenchmarkRunnerConfig`, `EvalResult`). The campaign engine (`runCampaign`) and `/contract` are the one spine.
- 30 zero-importer root modules and their tests (behavior-dsl, bisector, causal-attribution, ci-gate, cross-trace-diff, description-length-gate, self-play, visual-diff, and the rest listed in PR #581).
- The `./control` subpath entry (its modules stay importable from the root barrel) and two-thirds of the root barrel: 1,660 → 789 symbols. Symbols removed from the root remain importable from their subpaths.

### Changed

- the statistics module is now the `src/statistics/` directory (12 focused modules); every existing import specifier still compiles.
- `runCampaign` internals split into phase modules; its import path and options are unchanged.
- Every verifier lands in `DefaultVerdict`, with `certification` naming what certified the verdict (checker identity, strategy, assumptions, evidence digest).


### Fixed

- Number callback evaluations from one for each optimizer attempt so resumed artifact files remain independently verifiable while cumulative budgets stay intact.

### Added

- `AnalystDefinition` — the declarative unit behind an analyst arm: a profile fragment, an `EvidenceProjection` (`inline` | `chunked` | `repl-variable` | `agent-tools`), a `ReplyContract` (generalized from `PrimeReplyContract`, which is now a type alias of it), and budget plus repair-turn declarations.
- `bindAnalyst(definition, transports)` compiles a definition into a runnable `AnalystBenchmarkRunner`; a projection × transport pair with no strategy fails loud with `AnalystExpressivenessError`.
- The three benchmark arms are re-expressed as exported definitions (`publicDirectAnalystDefinition`, `publicRlmAnalystDefinition`, `primeCodeTraceAnalystDefinition`); `createPublicBenchmarkDirectRunner`, `createPublicBenchmarkRlmRunner`, and `createPrimeBenchmarkRunner` are thin shells over them, so no consumer changes.
- `analystDefinitionProtocolSha256` (equals `primeAnalystProtocolSha256()` for the inline arm) and `analystDefinitionAsymmetries` (refuses unequal repair turns, renders declared differences).
- `ExecutionProbe` — the optional live-execution port on `AnalystContext` (`context.probe`); a runtime fills it later, this package defines only the port.
- Definition parity kill test (`src/analyst/definition-parity.test.ts`): each compiled arm and its entry point must send byte-identical request bodies and record equal protocol digests, so expression loss fails CI by construction.
- Verification-strategy family (`VerificationStrategySource`, `VERIFICATION_STRATEGIES`): the reward-source union opens with `proof-kernel`, `invariant`, `replication`, and `agreement`, each carrying its documented failure mode (the formalization gap, uncalibrated invariants, method self-replication, the shared blind spot). The answer-key members and the deterministic/probabilistic axis are unchanged.
- Verdict epistemics: `DefaultVerdict` gains an optional `certification` (`VerdictCertification`) — strategy, exact checker identity with content pins, assumption list, evidence digest. Additive: consumers that do not read the field are unaffected.
- Checker port (`StrategyChecker`, `CheckerIdentity`, `CheckerOutcome`): a checker is an injected executable boundary returning a typed outcome; the package ships no checker implementation, so a consumer binds its own kernel.
- Blind statement-equivalence protocol (`defineEquivalenceCheck`, `buildEquivalenceRecord`, `runEquivalenceCheck`): the two-arm design as a typed primitive with fail-loud refusals (`EquivalenceProtocolError`) — a non-blind arm, a wrong arm count, a refutation without its separating witness, or a mismatched checker strategy throws instead of recording.
- `docs/verification-strategies.md`: the family, each member's failure mode, and the BCWW (4.6) formalization pilot as the worked example.

## [0.144.13] - 2026-08-11 - GEPA callback timeout alignment

### Fixed

- GEPA callers can now set `GepaOptimizationMethodConfig.timeoutMs` above 30 minutes without the Python callback bridge expiring at its old 30-minute limit.
  Consumers using a custom GEPA timeout must upgrade both packages to 0.144.13; no new setting is required.

## [0.144.11] - 2026-08-10 - GEPA candidate graph

### Added

- `readGepaCandidatePopulationArtifact()` returns GEPA's exact accepted candidates, parent indices, selection scores, and discovery counts from a verified artifact.
- Direct GEPA method provenance addresses the candidate graph and its configured population bounds, selection identities, and candidate surface kind.

### Fixed

- The Python bridge preserves the official GEPA result graph from both published GEPA 0.1.4 and the pinned source API wrapper.

## [0.144.10] - 2026-08-10 - Optimizer candidate population

### Added

- `readExternalOptimizerObservationArtifact()` returns every distinct callback-submitted optimizer candidate after it verifies the addressed artifact's digest, canonical rows, sequence, candidate identities, and counts.
- `decodeExternalTextCandidate()` exposes Eval's existing canonical conversion from external text or named components to a mutable optimization surface.

## [0.144.9] - 2026-08-10 - Token usage completeness

### Fixed

- Campaign cells and run records preserve incomplete token usage as `tokensKnown: false`; their numeric counts remain known subtotals and no token-efficiency ratio is reported.

## [0.144.8] - 2026-08-10 - Duplicate candidate admission

### Fixed

- `runOptimization()` rejects duplicate candidate surface identities before candidate dispatch, including repeated entries in one population and surfaces admitted by an earlier generation.

## [0.144.7] - 2026-08-10 - Runtime journal alignment

### Fixed

- Runtime recursive supervisor journals now retain every event envelope at the Eval reader boundary.
  Transport events such as `materialized`, `execution-bound`, and `trace-unpropagated` remain readable as unavailable evidence instead of becoming malformed rows.
  The reader also projects Runtime's nested profile identity and structural tree roles, so recursive trees retain their nodes, settlements, token spend, and unknown-cost fields.

## [0.144.6] - 2026-08-09 - interaction binding cohort alignment

### Changed

- Align the exact `@tangle-network/agent-core` and `@tangle-network/agent-interface` dependencies with `0.5.4` and `0.46.1`, so consumers share the canonical provider interaction binding without nested contract copies.

## [0.144.5] - 2026-08-09 - structured profile and prime cohort alignment

### Changed

- Align the exact `@tangle-network/agent-core` and `@tangle-network/agent-interface` dependencies with `0.5.3` and `0.46.0`.
- Preserve the shared profile contract's structured system-prompt capabilities and `prime` harness through Eval's profile matrix without adding a local profile schema or capability copy.
- Multishot agent requests now preserve the profile's ordered `systemPrompt` and `appendSystemPrompt` values.

## [0.144.4] - 2026-08-04 - prompt-cache cohort alignment

### Changed

- Align the exact `@tangle-network/agent-core` and `@tangle-network/agent-interface` dependencies with `0.5.0` and `0.43.1`, so Eval consumes the shared prompt-cache accounting contract used by Runtime and Knowledge.

## [0.144.3] - 2026-08-03 - exact profile matrix evidence

### Changed

- Campaign cells expose every distinct agent receipt model in `resolvedModels` and expose `resolvedModel` only when all agent receipts agree.
- Snapshot validation accepts Router `-MMDD` model snapshots while rejecting routing selectors such as `@preset/name`.

### Fixed

- `runProfileMatrix` rejects mismatched receipt models, multiple resolved snapshots within one profile, and duplicate profile identities before they can corrupt comparisons.
- A failed profile campaign now cancels active sibling campaigns through their existing abort signals instead of allowing additional paid work to continue.
- Profile campaign cache identity now includes the caller commit, optional `dispatchRef`, profile identity, and comparison config, so changed execution cannot reuse and relabel an old cell.

## [0.144.2] - 2026-08-03 - concurrent exact profile comparison

### Changed

- `runProfileMatrix` accepts caller-controlled `maxProfileConcurrency` while preserving deterministic output order and independent per-profile run directories and cost ceilings.
- Profiles may keep the exact provider-facing model alias used for execution when every paid-call receipt supplies the related snapshot-bearing model written to durable records.

### Fixed

- Broad profile comparisons no longer have to serialize every profile campaign or maintain a second matrix runner just to compare exact execution profiles at practical throughput.

## [0.144.1] - 2026-08-03 - runtime-owned optimizer model calls

### Fixed

- Official GEPA, SkillOpt, and DSPy child requests now cross one OpenAI-compatible loopback boundary and invoke the caller-owned canonical model callback exactly once.
  Provider URLs, credentials, retries, and raw HTTP responses no longer cross Agent Eval's public callback.
- Each invoked optimizer-model call carries a stable call ID, a deeply immutable canonical chat request, the original abort signal, and its endpoint format.
  The owner must return a canonical chat response, an exact cost receipt, and finite JSON execution evidence.
- Response and receipt validation now preserves cached-input, cache-write, reasoning, output, actual, estimated, and unknown cost semantics without counting cached input twice.
- The public analyst benchmark records the model-owner callback identity and loads it from an explicit owner module instead of accepting provider credentials.
- Pinned official GEPA and SkillOpt request fixtures now cover the real library payloads, including SkillOpt's dynamic system-role task message.

## [0.144.0] - 2026-08-03 - caller-owned optimizer execution

### Changed

- **Breaking:** official GEPA and SkillOpt optimizer models replace direct `baseUrl` and `apiKey` fields with a caller-owned `call` callback and stable `callRef` identity.
  Agent Eval no longer accepts provider credentials or performs provider retries for this path; the package that owns execution, such as Runtime with one exact `AgentProfile`, makes each admitted call and reports its own retry history.
- Every invoked optimizer-model call must return a typed success or failure, a canonical measured cost receipt, and finite JSON execution evidence.
  Rejected callbacks, malformed outcomes, missing receipts, missing evidence, and response/receipt usage disagreements fail the optimizer attempt.
- Official optimizer runs persist append-only candidate, evaluation, refusal, and model-execution records with counts and SHA-256 identities in method provenance.
- Comparison costs now carry explicit observed, estimated, or uncaptured provenance, so an unknown bill remains unknown even when a known subtotal exists.
- Optimizer pricing and dollar limits are optional.
  When billed USD is unknown, callers omit both instead of presenting a catalog estimate or zero as observed billing.
- GEPA `maxProposerCostUsd` is optional while evaluation, request, byte, output-token, reasoning-token, and timeout limits remain caller-controlled.

### Fixed

- Runtime file-backed run contexts are now read by the supervisor-run parser instead of being mistaken for missing inline journals.
- Agent-profile matrix expansion preserves the canonical `harness` field on every generated profile.
- OpenAI-style nested prompt-cache fields and Anthropic-style separate cache-read and cache-creation fields are preserved and reconciled against the execution owner's receipt.
- Negative, fractional, and unsafe reasoning-token allowances are rejected before they can understate a cost reservation.
- The official optimizer model callback is invoked exactly once per admitted request; Agent Eval no longer hides a second retry policy inside its proxy.

## [0.143.0] - 2026-08-03 - exact campaign cost provenance

### Changed

- **Breaking:** `CampaignCellResult.costEstimated` is replaced by the required `costProvenance` union, and `ProfileSummary.totalCostUsd` becomes `number | null` with an adjacent `costProvenance` value.
- Campaign measurement digests now include the complete cost-provenance value, so digest equality is intentionally not preserved across the `0.142.x` to `0.143.0` data boundary.
- Run-record raw cost fields now describe the total as observed, estimated, or uncaptured, while `cost_known_subtotal_usd` retains any measured subtotal when the total remains unknown.
- `planCampaignRun` reports `cellsBlocked`, and each planned cell may be `blocked` when saved data cannot prove its cost or receipt identity.
- Caches created before `0.143.0` have no complete cost provenance and therefore stop a resumable campaign by default.
  Inspect the plan and set `rerunInvalidCachedCells: true` for a one-time selective rerun, or set `resumable: false` for an intentional full rerun.

### Fixed

- Failed provider calls retain input, cached-input, cache-write, output, and reasoning tokens without presenting an unknown USD total as zero.
- Campaign execution inspects every saved cell and its exact billing receipts before any concurrent dispatch begins, so a late stale cell cannot waste spend in earlier cells.
- Malformed, unreadable, mismatched, or receipt-incomplete saved cells require explicit rerun approval instead of being silently reused or re-executed.
- `planCampaignRun` no longer creates the run directory while performing read-only inspection.

## [0.142.2] - 2026-08-02 - current shared type cohort

### Changed

- Align the exact `@tangle-network/agent-core` and `@tangle-network/agent-interface` dependencies with `0.4.33` and `0.43.0`, so Eval, Runtime, Knowledge, and Sandbox share the current canonical profile contract.

## [0.142.1] - 2026-08-02 - current shared type patch

### Changed

- Align the exact `@tangle-network/agent-core` and `@tangle-network/agent-interface` dependency cohort with `0.4.32` and `0.42.1`, preventing nested copies when consumers use the current interaction-field contract.

## [0.142.0] - 2026-08-02 - current agent control contracts

### Changed

- Align the exact `@tangle-network/agent-core` and `@tangle-network/agent-interface` dependency cohort with `0.4.31` and `0.42.0`, including native continuation results bound to the submitted turn and current run control reference.

## [0.141.0] - 2026-08-02 - portable trace identity and profile-native multishot

### Changed

- **Wire-format change: OTLP trace/span ids.** All three private paddings — `padTraceId` in `store-to-otlp` and `otel-export`, plus the same strip+pad body as `runToTraceId`/`padSpanId` in `otel.ts` — are retired for `deriveHexId` from `@tangle-network/agent-trace-contract` (new dependency), routed through one shared `src/trace/wire-ids.ts`. The exporters previously produced DIFFERENT trace ids for the same run, and the strip+pad family emitted invalid hex that embedded the raw run id in the wire id — flagged by the contract's own `non-hex-id` validator. Any id that is already a valid W3C id passes through unchanged (an inbound `traceparent` survives); every other id now derives to the contract id, so trace ids emitted by prior releases for the same run DO NOT match ids emitted by this one.
- `MultishotShape.buildOpener` / `buildDriverSystemPrompt` are now OPTIONAL: omitted callbacks derive from the `AgentProfile` + persona payload (`defaultShapeFromProfile`, exported), so a pure-profile `runMultishot({ profile, persona })` works with no role-builder functions. Existing shapes keep working unchanged.

### Deprecated

- `AgentDriver`, `ProductClient`, `decideNextUserTurn`, `buildDriverSystemPrompt` — a one-product REST client and its persona-driver loop do not belong in the generic substrate; they move to the product repo / become a 2-node agent graph in the next major. Each warns on first use (once per process).

### Removed

- `buildWorkerDriverSystemPrompt` + `WorkerDriverContext` (zero callers in any package, re-measured). Its knowledge ships as seed DATA instead: `WORKER_DRIVER_DOCTRINE` (the "never write a thin steer" driving contract) and `HARNESS_BRIEFS` (per-harness capability + caveat briefs), so a driver profile can seed from it and an optimizer can improve it — a role expressed as a code function can never improve.

## [0.140.1] - 2026-07-31 - a supervisor journal is read, or reported unreadable

### Fixed

- `parseSupervisorTree` returned zero spawns AND zero invalid rows for the journal `agent-runtime` writes — a positive claim that the run was empty. `agent-runtime/src/durable/spawn-journal.ts:232` writes `{kind:'event', root, event}`, so reading that envelope is a correctness fix rather than leniency.
- Every non-empty line now lands in exactly one bucket, enforced by an invariant the tests assert on every case: `journalRows === spawns + closes + metered + sum(ignored) + journalInvalidRows`. A `never`-typed switch default makes a future unhandled event kind a compile error instead of a dropped row.
- `journalInvalidRows` widens to "could not be interpreted at all", so the three existing integrity consumers fail closed on the new case without a second field to remember. `journalMalformedJsonRows` keeps the old narrower meaning, `journalIgnoredRowsByKind` records recognized-but-unmodelled kinds by name, and `journalDialect` (`none | flat | runtime-envelope | mixed`) records that the shape differed.

## [0.140.0] - 2026-07-31 - the recursive engine runs on real providers

### Changed

- The DSPy bridge takes a selectable control adapter, so a model that answers in prose and fenced code rather than DSPy's `[[ ## field ## ]]` markers no longer voids a completed investigation.
  **The bridge's `analyze` input gains a required `controlAdapter` key**: a Python `agent-eval-rpc` and its npm peer must now be the same version, and a mismatch fails with `analyze input must contain exactly [...]`.
- A single malformed finding never voids a completed RLM case; rejections are recorded with a reason instead of raised.
- Raise the DSPy output-token default from 4096 to 16384. 4096 is below what current coding models emit for a full findings array — glm-5.2 through an OpenAI-compatible gateway returns 8192 and the request is rejected outright, so the old default failed before any analysis ran. `maxCostUsd` remains the real spend bound.

### Added

- First scored run of the recursive DSPy RLM analyst on the pinned 32-case CodeTraceBench corpus: F1 0.3644 over 60 of 64 completed cases at $6.73, against the retired one-shot runner's 0.3673 at $1.21 and CodeTracer's 0.3128.
  Recursion did not improve step localization on this task, and the artifact says so; the engine's claimed value is verified findings on an arbitrary session, which this benchmark does not measure.

## [0.139.3] - 2026-07-31 - supervisor runs under `.agent`

### Changed

- Find supervisor runs under `<ws>/.agent/supervisor`, falling back to the pre-rename `<ws>/.loops/supervisor` so historical runs stay analyzable.
  agent-runtime 0.111.0 moves the run contract to `.agent`, the one dot-dir for agent-owned state; `.agent` wins when both exist.
  The "no supervisor run dir" gap messages name both locations.

## [0.139.2] - 2026-07-31 - interface 0.40 cohort alignment

### Fixed

- Depend on `agent-interface@0.40.0`, matching the interface every current consumer ships.
  agent-runtime's packed-cohort verifier requires this package's interface dependency to equal the packed cohort interface exactly; 0.139.1 still depended on 0.39.0.

## [0.139.1] - 2026-07-31 - source-only build gate

### Fixed

- `pnpm build` verifies the benchmark implementation digest only, via the new `--source-only` flag on the check script.
  A consumer rebuilding the package with deliberately rewritten dependency manifests — agent-runtime's packed-cohort verifier, a vendored fork — still proves the analyst-benchmark source is untouched, but no longer fails on its own dependency rewrite.
  `pnpm verify:package` and the test suite keep enforcing the dependency-lock pin on the release path.

## [0.139.0] - 2026-07-31 - recursive RLM trace analysts and caller failure reasons

### Added

- Trace analysts run official DSPy RLMs; the Ax stack is retired (#495).
  The published CodeTraceBench evidence remains bound to the retired direct runner via the evidence digests; a fresh certified run must replace it before any accuracy number is attributed to the new engine.
- `CostLedger.reconcile` accepts a caller-supplied failure reason: `reconcile(callId, observed, { error })` settles a failed receipt carrying that reason, and supplying a reason implies failure.
  0.138.0 had narrowed `CostReceipt.error` to the ledger's own `'paid-call-failed'`, silently discarding caller reasons — a crash orphan settled as a successful $0 call.
  The receipt schema accepts any non-empty reason again, so ledgers persisted before 0.138.0 parse.

## [0.138.0] - 2026-07-30 - exact analyst runs with sealed receipts

### Fixed

- A release version bump no longer invalidates the published analyst benchmark evidence.
  The dependency-lock pin now tracks the current lockfiles, the evidence keeps its own creation-time digest and package version, and a test proves the two locks differ by the version stamp alone — a real dependency change still forces a new benchmark run or explicit retirement of the evidence.

### Added

- `AnalystRegistry.runExact()` requires ordered analyst ids and an explicit value for every run-policy field.
  It never inherits registry insertion order or the constructor's default budget.
  Disabled budgets, timeouts, cancellation, cost attribution, tags, and prior findings use explicit `null` values.
  Exact runs bind analyst, ledger, hook, chat, and policy identities with non-secret configuration digests.
  They use the registry's shared serial execution path and persist canonical equal or weighted allocations instead of adding a second scheduler or allocator.
  Exact receipts explicitly distinguish complete execution from a failed ordered prefix.
  `ExactAnalystRunExecutionError.result` is always a canonical immutable failed receipt with valid completed work and accounting.
- `defineTraceAnalyst()` accepts canonical `executionConfig` and returns an exact-capable custom analyst when it is supplied, while preserving its existing minimal form.
- **Breaking:** `AnalystBenchmarkCase` now requires `clusterId` and `labelState`.
  A case must identify its independent source unit and state whether labels prove an issue, prove no issue, or leave the outcome unknown.
  The benchmark no longer guesses either field from an empty issue list.
- `agent-eval analyst-benchmark` compares an empty baseline with a real-model AgentRx or CodeTraceBench analyst through any OpenAI-compatible endpoint.
  It requires an explicit case limit and immutable dataset revision, validates labeled spans before paid work, uses benchmark-specific output adapters, and writes complete JSON plus Markdown results.
  CodeTraceBench cases also retain hashed final verification artifacts, parse known upstream result formats, and mark missing outcomes unavailable.
  Limited hash samples report source-versus-selected class, agent, model, difficulty, and solved distributions without claiming representativeness.
  The published all-row score is retained, while a calibrated view measures solved label-empty trajectories as trusted negatives and keeps failed or unknown label-empty trajectories unlabeled.
  Interrupted runs persist hash-chained observations and resume only when public inputs, model settings, local paths, and endpoint still match.
  Reports include pooled and per-case step-localization metrics, exact source-quote coverage, final-result availability, and imported runtime duration.
  External runner failures retain reported token, cost, duration, and metadata instead of becoming telemetry gaps.
  Public model runs use one structured model call over a bounded trace projection.
  A durable run-wide cost ledger enforces `--max-cost-usd` across concurrency and resume.
  Paid responses are cached under deterministic call ids before settlement, so resume neither loses a completed response nor creates a second reservation after interruption.
  Completed results retain a digest of every behavior-defining source file and are read through one strict recursive schema.
  The repository includes one pinned 32-case CodeTraceBench input, two complete 64-call GLM-5.2 Agent Eval runs, and a failure-inclusive run of pinned CodeTracer on the same trajectories.
  Exact source, input, result, resume, usage, cost, and secret-scan checks are committed with the results.
- The Python package gains a `dspy` extra: `agent-eval-rpc[dspy]` runs official `dspy.RLM` in a sandboxed Deno/Pyodide child process with seven allowlisted trace tools and strict JSON I/O.

### Changed

- **Breaking:** trace analysts are recursive research programs run through an explicit analysis engine.
  `analyzeTraces` requires an `engine` (the DSPy RLM engine is the primary implementation) and reports engine iterations; `maxTurns`, `maxSubqueries`, `onTurn`, and `AnalyzeTracesTurnSnapshot` are gone.
  `callLlmJson` remains only as the one-shot `direct` benchmark baseline.
- **Breaking:** `defineTraceAnalyst()` returns an inert `TraceAnalystDefinition` for registration instead of a registrable analyst, and no longer takes a `cost` declaration — analyst cost is always metered LLM usage.
  `createTraceAnalystKind` is now `createTraceAnalyst`; `TraceAnalystKindSpec` and `CreateTraceAnalystKindOpts` are replaced by `TraceAnalystDefinition`.
- **Breaking:** `BuildTraceAnalystSurfaceDispatchOptions.analyze` receives `instructions` instead of `actorDescription`.
- **Breaking:** `SteeringOptimizerBackend` narrows to `'pairwise'`.
- Citation verification is store-backed: cited trace and span ids must resolve in the trace analysis store, and encoded or foreign ids are rejected.
- External-optimizer subprocess calls fail on HTTP 200 responses with zero input and output usage, and on output over-reservation after recording the actual charge.
- Relative external-optimizer runner commands resolve against the caller's working directory instead of the child's temporary directory.

### Removed

- **Breaking:** the Ax analyst stack and the `@ax-llm/ax` dependency: `createAnalystAi`, `CreateAnalystAiConfig`, `structureFindings`, `StructureFindingsOptions`, `StructureFindingsResult`, `AxGepaSteeringOptimizer`, and `AxSteeringOptimizerConfig`.
- **Breaking:** `createPublicBenchmarkModelRunner`; the analyst benchmark CLI defaults to the DSPy RLM runner and keeps the one-shot runner as the explicit `direct` baseline.
- `buildTraceAnalystTools`; trace tools are built from the transport-neutral descriptors.

### Fixed

- Canonical `trace://<trace>/span/<span>` evidence is classified as span evidence instead of artifact evidence.
- Public model output selects positive integer assistant step ids.
  The runner builds canonical trace URIs and exact action excerpts from those spans, and rejects missing, non-assistant, or empty steps.
- Capped concurrent paid calls wait for active reservations to settle when their final spend may still fit.
  They fail immediately only when committed spend plus the next enforced maximum exceeds the run limit.
- Releasing a single-run lock now removes its process exit listener instead of leaking one callback per completed campaign.
- Phoenix evaluator tests use OpenTelemetry Core 2.10 instead of the vulnerable 1.x transitive dependency.
- CodeTracer prediction adapters accept the published schema and both flat and grouped step-label outputs emitted by CodeTracer 0.2.
- The CodeTraceBench model prompt now matches the public incorrect-step task by scoring wrong actions that are later recovered, instead of treating final task success as proof that earlier steps were correct.
- JSON-text finding rows reach the existing per-row schema repair instead of failing the entire trace analyst response.

## [0.137.0] - 2026-07-29 - trace analyst measurement and review integrity

### Added

- `CONTROL_INTEGRITY_ANALYST` checks existing `SupervisorRunSources` and `SupervisorRunTree` values for duplicate or detached identities, parent cycles, impossible event order, orphan terminal events, and steer request or acknowledgement mismatches.
  Missing transcripts, profile ids, worker logs, and declared tree gaps remain unavailable instead of becoming clean results.
- Trace analyst benchmarks now retain dataset revision, case and runner metadata, labeled issue recall, finding precision, critical-step accuracy, citation coverage, label-location agreement, actual location resolution, clean-case failures and false positives, repeat agreement, execution order, failures, latency, every reported token counter, and cost.
- Paired analyst comparisons average repetitions within independent cases before computing intervals and report both case and observation counts.
- Phoenix Evaluators and Braintrust Autoevals can run as campaign judges through structural adapters, without copying either scorer implementation.
- `defineTraceAnalyst()` provides the minimal custom analyst entry point and requires an explicit cost declaration.
- Reviewed analyst runs can become feedback trajectories while preserving findings, evidence, per-analyst status, trace references, and cost.
- AgentRx and CodeTraceBench label adapters load public step-localization and root-cause cases without imposing a trajectory format, and output translators score the maintained upstream engines directly.

### Changed

- Generated analyst findings become digest-bound review requests and cannot enter optimizer data until every finding has one explicit external decision.
- Every analyst run requires one independent completeness assessment before optimizer export.
  Optimizer quality is F1 over confirmed findings and independently identified misses, with precision, recall, F1, and counts retained in metadata.
- Trace analyst prompt optimization scores typed issue identity and exact evidence locations instead of matching phrases in generated prose.
- Analyst benchmarks use the upstream `linear-sum-assignment` implementation to maximize one-to-one label coverage and then critical-step localization, so duplicate predictions reduce precision and ambiguous findings are scored consistently.
- AgentRx evaluation targets its published root-cause task by default, accepts its maintained `failures` report shape, and treats `failure_case: 0` as a no-error prediction.
- CodeTraceBench uses its published incorrect-step labels by default; the combined incorrect-and-unuseful task must be selected explicitly.

### Fixed

- Phoenix and Autoevals model-backed judges now share campaign cancellation and paid-call accounting.
  They refuse unmetered execution, retain late provider receipts after cancellation, and reject incomplete token or cost capture.
- Analyst review requests and decisions bind to the canonical digest of one complete run, so decisions cannot be replayed across runs and repeated findings cannot collide in review queues.
- AgentRx category quality and root-step accuracy are scored independently; `traceAnalystQualityJudge` averages them when a root-step label exists.
- Analyst runner comparisons reject invalid confidence and resample controls instead of returning non-finite intervals.

## [0.136.0] - 2026-07-29 - preserve recursive evidence and complete profile changes

### Fixed

- The npm package pins `@tangle-network/agent-core` 0.4.28 and `@tangle-network/agent-interface` 0.39.0 as one compatible cohort.
  Profile-improvement experiments validate every existing `AgentProfileDiff` axis with the same schema that constructs those diffs.
- Recursive supervisor-run reports now join worker artifacts by optional stable `workerId`, falling back to `label` only for older stores.
  Retry and reaction counts are computed within each parent, so identical labels and settlements in separate branches no longer collide.
  Per-worker and steer rows expose the joined `workerId`; custom report consumers should read it instead of treating the display label as identity.
- Spawned invocations retain an explicit `supervisor` or `worker` role, and structured verdicts retain their numeric score in rollout rewards and per-worker report rows.
- Accepted-patch counts are unavailable when the source did not retain worker deliverables, even when a worker event claimed patch bytes.
- Manager and worker token totals have independent unavailable reasons, so an uncaptured channel is not reported as zero and a captured zero remains zero.
- Supervisor-run integrity checks share one typed source parse, correlate worker control rows by stable invocation id, and distinguish captured-empty control artifacts from missing artifacts.
- Claude Code child agents remain workers when they delegate, and steer counts use the original tool-use request id.
- Malformed journal and worker-control rows make dependent checks unavailable instead of producing missing-parent claims or clean zero counts.

### Breaking changes

- Custom `SupervisorRunSources` readers must add `managerTokens` and `workerTokens` to `SourceLimits`.
  Set each field to `null` only when that role's aggregate token channel is complete; otherwise set the reason it is unavailable.
  Readers with no source limitations can continue to use `NO_SOURCE_LIMITS`.
- `SupervisorRunTree.gaps` now contains typed `{ code, message, nodeId?, count? }` records instead of free-form strings.
- `WorkerLogFacts.steersQueued` and `steersDelivered` are now nullable.
  `null` means malformed, incomplete, or uncorrelated control rows prevent exact request-id accounting.

## [0.135.4] - 2026-07-29 - keep rich source evidence in one schema cohort

### Fixed

- The npm package pins `@tangle-network/agent-core` 0.4.26 and `@tangle-network/agent-interface` 0.37.0 as one compatible cohort.
  Candidate and profile-improvement contracts accept and retain licensed, attributed, noticed, and transformed public-source evidence without installing an older nested Interface schema.
- Packed-package verification installs the release archive into a fresh npm consumer and refuses duplicate or incorrect Core and Interface versions.

## [0.135.3] - 2026-07-29 - preserve real tool evidence for trace learning

### Added

- `toolSpansToTraceAnalysisStore()` converts captured runtime `ToolSpan` records into the canonical trace-analysis store without a Discovery-specific adapter.
- The adapter preserves run, trace, span, parent, tool, timing, input, output, error, and attribute evidence in one deterministic projection.

### Fixed

- Trace-analysis intake now refuses missing or structurally empty tool evidence explicitly instead of allowing an empty projection to masquerade as an observed trace.

## [0.135.2] - 2026-07-29 - correct paired promotion decisions

### Fixed

- Paired promotion paths now share one decision function.
  Binary outcomes use an interval that remains valid at the configured margin, plus an exact test.
  Continuous outcomes reject zero-width samples.
  This prevents real pass/fail gains and regressions from hiding at `[0, 0]`, and stops constant samples from being treated as certainty.
- `runRLCampaign()` now computes interim confidence only when the declared fraction of paired cells has usable scores on both arms.
  Failed runs count toward coverage, and `RLCampaignResult.deltaCoverage` reports every missing or unscored cell.

### Changed

- `sequential.minDeltaCoverage` defaults to `1`.
  Set a lower value explicitly when a campaign may accept incomplete paired results.
  Values outside `[0, 1]` throw.

## [0.135.1] - 2026-07-28 - stable estimated-cost receipts

### Fixed

- Token-priced receipts now tolerate the machine-precision difference introduced when per-million rates are persisted and replayed as per-thousand rates.
- Material disagreement between a receipt's estimated cost, token usage, and pricing snapshot still fails validation.

## [0.135.0] - 2026-07-28 - mint refuses what nobody measured

### Why a MINOR and not a patch

Two fields that MINTED on 0.134.2 now THROW: `terminalOutcome` and `outcome.raw`.
A caller on pre-0.126 records who upgrades will see `mintRolloutRows` stop producing
lines it produced yesterday, and that is the intended correction — but it is a
behaviour change, not a bug fix, so the number says so.
It is also **batch-fatal**: `mintRolloutRows` loops over `records` with no per-record
`try`/`catch` (`src/rollout/mint.ts:413-437`), so ONE legacy record throws out of the
whole call and no rows come back at all.
Partition the store first with `unmintableReasons(record)` — see the API note below —
rather than discovering this one record at a time.

### Consumer notice — minting a pre-0.126 RunRecord now names the field instead of crashing

`mintRolloutRows` reads `record.costProvenance.kind`.
That field was OPTIONAL through 0.125 — documented verbatim as "Optional only so
existing serialized RunRecords remain valid" — and became REQUIRED in 0.126, with
no on-disk migration and with the optional chain dropped in the same commit.
Every RunRecord a 0.125-era producer persisted therefore kills mint with
`TypeError: Cannot read properties of undefined (reading "kind")`, naming neither
the field nor the run.
It typechecks clean on the caller's side because the TYPE says required; the
RECORDS are simply older than the type.
Measured in one consumer repo: 65 of 65 ledgers, 2742 of 2742 records, 100 %
failure.

The same record is now refused by name, and the refusal spells the backfill —
verbatim, from the built package:

```
ValidationError: Cannot mint rollout for run run-0125-era: costProvenance is missing.
Records written before agent-eval 0.126 predate this field and carry `costUsd: 0` as
the documented uncaptured sentinel, which is NOT an observed zero. Backfill it as
costProvenance: { kind: 'uncaptured', usd: null } WITH costUsd: null — an uncaptured
cost whose costUsd is non-null is rejected by validateRunRecord, so provenance alone
leaves the record invalid.
  terminalOutcome is missing. It became required in agent-eval 0.126. Backfill it from
root-run or process evidence, or as 'unknown' when the producer has none — mint will
not decide the line's is_completed and is_truncated for you.
```

**Audit the rollout rows you already published.**
Restoring the 0.125 optional chain would have made mint run again AND restored a
false dollar figure, so it was not the fix.
Under `record.costProvenance?.kind === 'uncaptured'` an absent provenance evaluates
to `undefined === 'uncaptured'` → false, and the next line is
`cost: { usd: uncaptured ? null : record.costUsd }` — so every 0.125-era record
carrying the documented `costUsd: 0` uncaptured sentinel minted a line asserting
`cost.usd: 0`.
A rollout row whose `cost.usd` is `0` and whose source record was uncaptured **was
never a measured zero**: it is a cost nobody captured, published into a dataset as a
measurement.
Re-mint those rows from backfilled records, or drop the column — do not average over
them.

Four more fields on the same record fail the same way in the same forty lines, and
three of them fail silently:

- `outcome` and `tokenUsage` are dereferenced unguarded — the same `TypeError`, with the same missing field name.
- `terminalOutcome` (also newly required in 0.126) is safe on 0.134.2 only BY ACCIDENT: it is compared with `===` rather than dereferenced, so an absent value MINTS, as `is_completed: false, is_truncated: false, error: null` — three claims about how a run ended, made from no evidence.
- `outcome.raw` MINTS as `metrics: {}`, because `{ ...undefined }` spreads without complaint. "This run reported no metrics" is a different claim from "this record predates the field".
- `scenarioId` (also newly required in 0.126) reached `assertMinted` and threw a bare `Error` naming the LINE's empty `task.instance_id` — when the thing the caller has to fix is the RECORD.

**The mint door throws; it does not normalise.**
Normalising an absent `costProvenance` to `{kind: 'uncaptured', usd: null}` would be
kinder to historical data and it is still wrong, for two reasons that are visible in
the code.
It cannot cover the record, only part of it: `terminalOutcome` feeds `is_completed`
and `is_truncated`, which the rollout schema requires to be **boolean**, so there is
no null to fall back to and every possible default is a claim about how the run
ended.
And normalising the cost requires knowing what `costUsd: 0` meant — a genuinely free
run and an uncaptured one are the same bytes in a pre-0.126 record, and only the
producer can tell them apart.
That is the same guess the dropped optional chain was already making silently.
The backfill belongs at your store, in one pass, where `costUsd` can be corrected
alongside `costProvenance`; the refusal names the run, names **every** missing field
at once, and spells the value to write.

### Changed — behavior

- `mintRolloutRows` refuses a record missing any field the rollout line is built from, with a `ValidationError` naming the run and each missing field: `costProvenance`, `tokenUsage` (+ `.input`, `.output`), `outcome` (+ `.raw`), `terminalOutcome`, `scenarioId`.
  The check runs on the only constructor of a minted line, so the traced path and the untraced gap-line path are both covered.
  It runs **before** the existing task-score guard, which reads `record.outcome.searchScore` on its way to an answer and would otherwise `TypeError` from inside the guard that exists to produce a clean refusal.
- This is deliberately not `validateRunRecord`.
  That validator answers "is this a valid RunRecord", a wider question than "can a rollout line be built from this one" — it also enforces model-snapshot discipline and the `costUsd === costProvenance.usd` agreement, and routing the mint door through it would refuse records mint can mint honestly today.

### Changed — API (additive; no field changed meaning, none removed)

- `unmintableReasons(record): string[]` (new export) — why a record cannot be minted, one entry per missing field, empty when it can.
  Exported so a caller can partition a whole ledger without catching an exception per record, and without re-deriving the field list on their side: it is the same list the door refuses on, so the two cannot drift.

## [0.134.2] - 2026-07-28 - complete multishot cost accounting

### Fixed

- Multishot matrices now include conversation, code, and content judge calls in cell and run cost totals.
- Judge usage and cost survive malformed judge output, and unknown spend is marked explicitly.
- Matrix cost limits now stop new work based on combined simulation and judge spend.

## [0.134.1] - 2026-07-28 - complete comparison evidence

### Fixed

- `DescriptionLengthGate` now returns `missing_task_scores` instead of evaluating only the tasks both arms happened to score.
- `evaluateContract()` now fails when declared metrics are partially measured, under-sampled, or absent.
- `decideReferenceReplayPromotion()` now refuses comparisons built from different scenario identities or duplicate counts.

## [0.134.0] - 2026-07-28 - isolated proposal inputs

### Changed

- `runOptimization()` now accepts only findings labeled from search runs or observed production behavior.
- `ProposalFinding` carries the required `proposal_origin`.
- Removed opaque `report` and capture-store access from `ProposeContext`; final evaluation data has no internal path into candidate generation.
- Removed `assertNoJudgeVerdict`, `isJudgeVerdict`, and `isTraceObservable`; use validated `ProposalFinding` inputs instead.
- `runOptimization()` snapshots its baseline and candidate outputs before measurement.

## [0.133.3] - 2026-07-27 - trustworthy statistical decisions

### Consumer notice — reported p-values were too small in every release from 0.1.0 to 0.133.0

0.133.1 corrected the standard-normal CDF. This release carries the rest, and
restates the notice because the re-check bands and the affected version range are
what a consumer actually needs.

A standard-normal CDF mixed the arguments of the Abramowitz–Stegun error-function
approximation, giving up to `3.7189e-2` absolute CDF error where a correct
implementation is bounded by `7.5e-8`. Every p-value routed through it was too
small by 26–36 % relative, so the module's real type-I error rate was **6.53 % at
a nominal 5 %** and **1.34 % at a nominal 1 %**. The defect entered at the initial
commit (`7d5032b`, 2026-04-20) and shipped in every release through 0.133.0.

**Affected:** `mannWhitneyU`, `wilcoxonSignedRank`, `pairedTTest`, `welchsTTest`,
`compareToBaseline`, `mcnemarPower`.

**Unaffected** (verified numerically identical before and after, because they route
through the inverse normal rather than the forward CDF): `requiredSampleSize`,
`requiredPairedSampleSize`, `pairedMde`, `mcnemarRequiredN`, `mcnemar`,
`pairedSignTest`, `wilson`, `passAtK`, `corpusInterRaterAgreement`, `eProcess`,
`holm`, `ranks`, `pearsonR`, `spearmanR`, `cliffsDelta`, `pairedCohensDz`.

**How to re-check a decision you already made.** The error is monotone in `|z|`, so
the affected band is exact and narrow:

- Any recorded p in `[0.038053, 0.050000)` crossed a 5 % gate it should not have.
- At `α = 0.01` the band is `[0.007443, 0.010000)`; at `α = 0.10`, `[0.077398, 0.100000)`.
- A recorded p below `0.038053` was significant either way; at or above `0.05`, not
  significant either way. Neither needs re-checking.

Three further cautions, independent of the CDF:

- A `wilcoxonSignedRank` leg that reported `p = 1` on fewer than six non-zero
  differences measured nothing — the function hard-returned `p = 1` there with no
  flag. A clean 5-of-5 shift reported `1.0` where the exact answer is `0.0625`.
  Exact ties are dropped before ranking, so ten pairs with five tied deltas also
  fell into that branch. Re-run those on this release.
- A promotion that turned on a `pairedBootstrap` `low > 0` check below 20 pairs was
  never valid at the stated confidence: measured false-positive rate is 13.53 % at
  `n = 3` against a nominal 2.5 %. `gateEligible` now reports this.
- A bootstrap interval recorded through `analyze-runs.ts` at or before 0.133.0 is
  not reproducible — that call site passed no seed and `makeRng` fell back to
  `Math.random`.

Full evidence, per-statistic verdicts, and the dependency argument:
[`docs/design/statistics-decisions.md`](./docs/design/statistics-decisions.md).

### Consumer notice — `HeldOutGate` promoted candidates that scored nothing on most held-out items

Every release through 0.133.2 decided a promotion over the items where BOTH arms
produced a finite score, and dropped the rest without a word. An item the candidate
crashed on, timed out on, or wrote no row for simply left the comparison.

**Measured, deterministic fixture, no model calls:** 26 held-out items, a candidate
that produced no score at all on 20 of them and 0.95 on the 6 it answered against a
0.60 baseline. Published 0.133.2 and `origin/main` PROMOTE it at every threshold
from −0.05 to +0.30 — `productiveRuns: 6`, `unpairedBaselineRuns: 20` sitting in the
evidence, read by nothing. The control, the same 20 failures scored as the 0 they
earned, is correctly refused at a mean paired delta of −0.3808. An agent that failed
77 % of its tasks was promoted, and the paired-delta, overfit-gap and cost gates all
sat behind that filter.

A second shape, same cause: a crashed first attempt plus a scored retry at the same
`(experimentId, scenarioId, seed)` PROMOTED on 0.133.2, even though the gate's own
docstring says duplicate identities throw — the crashed row was filtered out before
the duplicate could be seen. It now throws, exactly as two scored rows already did.

**How to re-check a decision you already made.** Read `unpairedBaselineRuns` and
`unpairedCandidateRuns` on any recorded `GateDecision`: a nonzero value means the
verdict was computed over a subset. `productiveRuns` below the number of held-out
items you dealt means the same thing. Those promotions are not valid at the stated
threshold and should be re-run on this release.

### Fixed

- `HeldOutGate`'s cost median is taken over the rows that DECIDED the verdict — the
  matched pairs on both splits — instead of over every row the caller passed. The old
  population was a denominator nobody measured and was trivially movable: 48 rows tagged
  `dev` at \$0.0001, which the gate never scores, drag a real \$5.00/task candidate to a
  reported \$0.0001 and clear a \$1.00 `costPerTaskCeiling`. Measured on `origin/main`
  (2789970): 12 fully-covered items at \$5.00/task, ceiling \$1.00 — 0 pad rows rejects
  with `cost_ceiling`, 24 pad rows reports \$2.50005, 48 pad rows reports \$0.0001 and
  PROMOTES. The population is derived from the pairing rather than from a list of split
  tags, so there is no tag that sits outside the rule. On a comparison with no rows
  outside the two decided splits the reported number is unchanged.
- `HeldOutGate` requires COVERAGE before it decides anything: on both the search and
  the holdout split, `answered / dealt` must be at least the new `minCoverage`
  (default **1** — every item the comparison was dealt carries a real score on both
  arms), else it refuses with the new `incomplete_coverage` rejection code. The
  denominator is measured, not declared: it is what `pairRunRecords` reports when
  given every row of a split rather than only the scored ones, so an item counts as
  dealt because a row for it exists on at least one arm. The gate does not impute a
  value for a missing score — it does not know the failure value of the caller's
  metric, and a caller who does knows to write it onto the record before calling.
  `GateEvidence` gains `holdoutCoverage` and `searchCoverage` (`SplitCoverage`:
  `dealt`, `answered`, `unscoredPairs`, `candidateOnly`, `baselineOnly`, `coverage`),
  so a shrunken denominator can never be read without seeing it.
  Verified monotone against `origin/main` over 6000 randomised comparisons: on
  complete inputs the verdict, rejection code, CI and n are identical in 3000/3000
  cases; across both sweeps there are 0 cases where the new gate promotes something
  the old one refused.
- `regularizedIncompleteBeta` takes the mandatory symmetry branch `I_x(a,b) = 1 − I_{1−x}(b,a)`.
  `studentTCdf(0.005, 100)` returned `0.89152130` against a true `0.50198972`; a
  perfectly null paired result reported `p < 0.05`. This survived 0.133.1, which
  corrected the normal CDF but not the beta continued fraction beneath it, and
  0.133.2, which changed no statistics math.
- `mannWhitneyU` and `wilcoxonSignedRank` compute an EXACT conditional p by default
  inside the enumeration thresholds, conditioning on the observed tie pattern.
- `mannWhitneyU` chooses exact computation from bounded state and work estimates,
  so imbalanced designs such as 1 v 24 remain exact without admitting expensive
  balanced designs. Its automatic permutation seed is invariant to observation
  order and to swapping the two groups.
- Deleted `wilcoxonSignedRank`'s `n < 6` hard return of `{w: 0, p: 1}`.
- The asymptotic rank-test path applies the tie correction and the continuity
  correction; both were missing.
- `mannWhitneyU` and `wilcoxonSignedRank` reject non-finite input. A single `NaN`
  previously spun forever: the tie-grouping loop advanced on `===`, and
  `NaN === NaN` is false.
- `bonferroni` and `benjaminiHochberg` reject at the inclusive boundary (`p ≤ α`,
  `q ≤ fdr`), matching `holm`, and validate `alpha`/`fdr` and the p-value range.
  `bonferroni([0.0125]×4, 0.05)` returned all-false where `holm` returned all-true.
  BH q-values use R's `(n/rank)·p` form; `(p·n)/rank` lands one ULP above the
  boundary at `p = 0.05, n = 3`.
- `interRaterReliability` groups by (dimension, item) across judges. It was
  bucketing consecutive scores from the SAME judge, so it measured within-judge
  spread: two identical judges returned `−0.5` where the true α is `+1.0`.
- `mulberry32(0)` is its own stream. `seed | 0 || 0x9e3779b9` collapsed seed 0 onto
  the golden-ratio constant, so two runs a caller believed were independent
  replicates were the same run. Non-finite seeds now throw.
- Unseeded bootstraps derive their seed from the data instead of `Math.random`, so
  an interval is reproducible whether or not the caller passes a seed.
- `studentTCdf` uses the regularized incomplete beta for every finite degree of
  freedom. The deleted normal shortcut changed `df = 102, t = 1.98` from the true
  two-sided `p = 0.050398` to `0.047703`.
- At the default 95% confidence, campaign promotion decisions use an exact
  one-sided sign test from 6 through 19 paired observations and the bootstrap
  interval from 20 onward. Samples too small to attain the requested confidence
  remain inconclusive.
- Prior-period reports use the shared Welch implementation. Zero-variance and
  under-sized comparisons carry an explicit status and null inferential fields
  instead of fabricated `p = 1`, `d = 0`, and a zero-width interval.

### Changed — BREAKING

- `mannWhitneyU(a, b, opts?)` returns `{ u, uA, p, method, pFloor }`. `p` is now the
  exact conditional p inside the threshold: `mannWhitneyU([1,2,3],[4,5,6]).p` moves
  from `0.03769147` to `0.10000000`, which is the smallest p attainable at 3 v 3.
  `uA` carries the direction that `u = min(u₁,u₂)` discards.
- `wilcoxonSignedRank(before, after, opts?)` returns
  `{ w, p, method, pFloor, nNonZero }`.
- Both take `method: 'auto' | 'exact' | 'asymptotic'`, default `'auto'`. `'auto'`
  never selects `'asymptotic'`. Requesting `'asymptotic'` where an exact answer
  exists THROWS a `ValidationError` naming the attainable floor, and requesting
  `'exact'` above the threshold throws rather than enumerating an unbounded
  distribution.
- `pairedTTest` returns `{ t: number | null, df, p: number | null }`. A non-zero
  constant delta returned `{t: Infinity, p: 0}` — absolute certainty from three
  observations — and now returns null, matching `pairedCohensDz`. An all-zero delta
  is still `{t: 0, p: 1}`.
- `cohensD` returns `number | null`. It returned a silent `0` for a maximal
  zero-variance separation and for under-sized groups.
- `MetricVerdict.cohensD` and `LiftInsight.pValue` are nullable accordingly.
- `PairedBootstrapResult` carries `gateEligible`, false below
  `BOOTSTRAP_GATE_MIN_N = 20`.
- `welchsTTest` returns a status-tagged full result with means, delta, standard
  error, degrees of freedom, Student-t interval, p-value, and Cohen's d.
- Prior-period `MetricDelta` values carry the same status. Invalid inference has
  null `ci95`, `pValue`, and `cohensD`, and the comparison lists those metric
  names in `inconclusiveMetrics`.

### Added

- `scripts/generate-statistics-oracle.py` + `tests/fixtures/statistics-oracle.json`:
  154 scipy/statsmodels-generated golden values across 22 statistics, asserted by
  `tests/statistics-oracle.test.ts`. scipy is a CI oracle and is never a runtime
  dependency.
- `tests/statistics-library-crosscheck.test.ts` cross-checks untied exact null
  distributions against `lib-r-math.js`. Multiple-comparison functions are pinned
  to statsmodels-generated fixture values; `@stdlib/stats-padjust` was removed.
- First test coverage for `welchsTTest` / `compareToBaseline`, which gated
  improved / regressed / stable verdicts with nothing asserting their numbers.
- Exported `normalCdf`, `studentTCdf`, `BOOTSTRAP_GATE_MIN_N`,
  `MANN_WHITNEY_EXACT_MAX_STATES`, `MANN_WHITNEY_EXACT_MAX_WORK`,
  `WILCOXON_EXACT_MAX_N`, `DEFAULT_PERMUTATIONS`, and `pairedDeltaTest`.

### Trusted-head recovery

#### Fixed

- A trusted-head pin write that fails after its journal row is already durable no longer leaves that row permanently unpinned.
  Retrying the same `eventId` moves the pin up to the acknowledged entry when the entry is ahead of the pin, so the last row of a ledger — the promotion decision — cannot be truncated away undetected after a full disk or a read-only mount.
- A pin whose journal was deleted or rebuilt is recoverable instead of refusing every later append and replay forever.
  The refusal still stands, since a missing journal beside a live pin is the deletion the pin exists to catch, but it now names the sidecar file and the operation that resolves it.
- Trusted-head read and write faults are reported through the journal codec's error taxonomy instead of escaping as raw Node filesystem errors.

#### Added

- `clearTrustedHeadFile`, exposed as `FileLedgerJournal.clearTrustedHead()` and `SearchLedger.clearTrustedHead()`, discards a pin and returns the guarantee it gave up.
- `SearchLedger.pinTrustedHead()`, the campaign-level route to adopting a pin for a ledger that has none.
- `readTrustedHeadFile` is exported from `@tangle-network/agent-eval/ledger-core`, so a consumer of `verifyEntriesAgainstTrustedHead` has a shape-validating way to load a pin.

#### Changed

- **Breaking:** `verifyEntriesAgainstTrustedHead` takes `{ subject, trustedHeadPath }` as its fourth argument instead of a bare `subject` string, so every refusal can name the sidecar file. Passing the old string throws a `TypeError`.
- **Breaking:** `SearchLedger` declares `pinTrustedHead` and `clearTrustedHead`; an external implementation of the interface must supply them.

## [0.133.2] - 2026-07-27 - protect final evaluation data

### Fixed

- Disabled labeled-store capture for deferred, baseline, winner, and neutralized final-evaluation campaigns.
  Search baseline and candidate campaigns continue to populate optimization data, while final cases remain unavailable to later proposal rounds.
- Deferred OpenCode's SQLite dependency loading until a reader opens the database, so importing rollout readers remains safe in runtimes without Node's native module loader.
- Rejected non-finite and zero-width paired intervals before threshold comparison, preventing tie-pinned regressions from clearing negative promotion thresholds.

## [0.133.1] - 2026-07-27 - correct asymptotic statistics

### Fixed

- Corrected the standard normal CDF used by the normal-approximation paths for Mann-Whitney, Wilcoxon, McNemar power, paired t, and Welch t calculations.
  A z-score of 1.96 now yields a two-sided p-value of approximately 0.05 instead of 0.038.
- Removed duplicate normal and Student-t implementations so every caller uses the same internal functions.

## [0.133.0] - 2026-07-27 - remove unused belief-state API

### Removed

- Removed `@tangle-network/agent-eval/belief-state`, which had no producers or consumers.
  Use `@tangle-network/agent-eval/rl` for off-policy analysis and `@tangle-network/agent-eval/meta-eval` for calibration.

## [0.132.0] - 2026-07-27 - sealed profile improvement execution

### Added

- Paired profile-improvement measurements now reserve their complete signed spend before dispatch, retain observed versus estimated cost provenance, and record separate preparation, measurement, and total accounting.
- Profile-improvement experiments and receipts bind the runner that performed the measurement, so a later activation can require the same runner evidence.

## [0.131.1] - 2026-07-27 - worker-safe profile cells

### Added

- `@tangle-network/agent-eval/profile-cell` exports the portable agent-profile identity API without importing local transcript readers or Node-only SQLite support.

## [0.131.0] - 2026-07-27 - profile improvement measurements

### Added

- Profile improvement measurement contracts in `/contract` that seal an exact profile diff and held-out task set, execute paired host-owned cells, and recompute the published score, uncertainty, cost, latency, and decision from complete receipts.

### Fixed

- `maxConcurrency` now limits individual host executions across both experiment arms.
- A failed or cancelled execution stops new work, cancels active siblings, and settles them before returning.
- Final sufficiency uses the observed paired interval instead of a conservative baseline-only planning estimate.

## [0.130.1] - 2026-07-26 - safe DSPy disk caching

### Changed

- Doc comments on the public campaign search APIs: `FileSearchLedger`, the three search-ledger error classes, `canonicalDigest` in provenance, and the surface-identity helpers (`87c02e6`, #444).

### Fixed

- `DspyJudgeMetric` now rejects DSPy's unrestricted disk-cache pickle mode at construction and on every metric call.
- Configure DSPy's official restricted cache with `dspy.configure_cache(restrict_pickle=True)`, or disable disk caching before creating the metric.

## [0.130.0] - 2026-07-26 - current dependency and build cohort

### Added

- `./ledger-core` subpath: the generic journal machinery extracted from `search-ledger` (`25ce61b`, #441). It holds the canonical-JSON SHA-256 hash chain, idempotent append by `eventId`, chain verification, replay to projection, the per-path mutex with an atomic lock file, and the fsync discipline, with no campaign vocabulary. `search-ledger` is now the campaign codec bound to `FileLedgerJournal`; files, error classes, messages, and check order are unchanged.

### Changed

- Updated Agent Core to `0.4.24` and Agent Interface to `0.35.0`.
- Updated TypeScript to `7.0.2` and replaced the unsupported declaration build with `tsdown`.
- Replaced the TypeScript compiler import in the score derivation source check with `oxc-parser`.
- Updated GitHub Actions to their current stable major releases.

### Fixed

- Release checks now validate package metadata and every ESM and bundler type entrypoint before publish.
- Removed two obsolete declaration build scripts and stale release instructions.

## [0.129.0] - 2026-07-25 - provider-neutral chat and canonical rollout training

### Changed

- **Breaking:** benchmark, driver, executor, judge, completion-checker, tracing, and analyst APIs now accept `ChatClient`.
- **Breaking:** removed the exported provider SDK type, direct provider SDK dependency, provider-specific retry fields, and custom completion-checker error receipt callback.
- **Breaking:** `LlmClientOptions.maximumAttempts` replaces the misleading `maxRetries` name, which already represented total attempts.
- **Breaking:** `toGrpoRows`, `toSftRows`, `extractPreferences`, and `buildRlDataset` accept only `MintedRolloutLine[]`.
  Convert run records once with `mintRolloutRows`.
- **Breaking:** removed `rolloutReward`, record-input training overloads, record-only reward hooks, duplicate line lookup and preference option types, and the duplicate dataset split map.
- **Breaking:** removed scalar belief-state and off-policy `qHat` fields; contextual estimates require `qHatChosen` and `vHatTarget` together.
- **Breaking:** removed `CampaignAggregates.totalCostUsd`, `CostLedgerEntry`, `VerifiableReward.breakdown`, and the fixed-prompt `JudgeFn` factories.
- **Breaking:** removed the unused `OptimizationProposer` alias; use `SurfaceProposer`.
- **Breaking:** `CampaignStorage.append` is required; read/write-only storage adapters are no longer accepted.
- **Breaking:** `RawAnalystFinding` now has one plural `evidence` field.
  Removed the duplicate `CanonicalRawAnalystFinding` names, singular-evidence adapters, the second
  recovery callback, `AnalystRunSummary.cost_usd`, and finding-metadata cost accounting.
- Paid calls read canonical `ChatResponse.content`, usage, model, duration, and cost.
- Cost reservations derive provider retries from `ChatClient.maximumAttempts`; capped calls reject clients that do not declare a finite attempt count.
- `createChatClient({ transport: 'custom' })` adapts external SDKs and transports without importing them into Agent Eval.
- Updated Agent Core to `0.4.22` and Agent Interface to `0.34.0`.
- No compatibility aliases, overloads, environment fallbacks, or alternate readers preserve these
  removed fields and functions.
- Settled cost events accept one current receipt shape, and execution summaries read only
  `outcome.raw.execution_error_count`.
- Single-run locks accept only structured owner records; plain-PID lock files are rejected.

### Fixed

- **A run flagged as gamed exported at full positive reward through every RL path.** The realness gate
  (`outcome.realness.gated`) existed in exactly one function, `rolloutReward`, called from exactly one
  place — `mintRolloutRows`. The same derivation, `outcome.holdoutScore ?? outcome.searchScore`, was
  hand-rolled at 20 other sites with no gate. Six of those sites feed exported training data: the GRPO
  default reward and the SFT row metadata (`src/rl/exporters.ts`), the DPO preference ordering
  (`src/rl/preferences.ts`), the probabilistic verifiable-reward fallback (`src/rl/verifiable-reward.ts`), the
  corpus `minScore` filter (`src/rl/corpus.ts`), and the published datasheet's reward statistics
  (`src/rl/dataset.ts`). A gamed run therefore trained at its claimed score, and in DPO it became the
  *chosen* side of a pair against its honest sibling. Every one of those six now derives its reward
  through the gate.

### Added

- `trainingScore`, `trainingReward`, `observedScore`, `isRealnessGated`, and the `ScorePreference`
  type — the score derivation now lives once, in `src/rollout/reward.ts`, behind two names that force
  the caller to state intent. `trainingScore` / `trainingReward` are gated and required for anything a
  trainer or an exported dataset consumes; `observedScore` is raw and documented as unsafe for
  training data. Raw is a legitimate choice — reward-hack detection, scorecards, and curriculum
  allocation need the ungated number, and gating a detector's proxy would make it report "clean" on
  precisely the population being gamed — so the fix names the choice rather than removing it.
- A regression test (`src/rollout/reward-invariant.test.ts`) with two halves: a source-level check that
  the bare derivation appears nowhere outside `src/rollout/reward.ts`, and a behavioural check that pushes
  one gated record with a 0.95 score through mint, GRPO, SFT, DPO, verifiable reward, the dataset
  bundle, and the corpus filter, asserting 0 in each. Against the pre-fix tree the source check reports
  21 offending lines and 7 of the 10 tests fail.

### Changed

- `rolloutReward` was removed.
  Use `trainingReward` for score derivation or `rolloutRewardFields` when producing a rollout outcome.
- The 14 analysis, reporting, and detection sites that legitimately want the raw number now call
  `observedScore` explicitly. Behaviour is unchanged at all 14, including the two sites that
  deliberately prefer the search split (`src/rl/active-curriculum.ts`, via the new `ScorePreference`
  argument). (`description-length-gate.ts` reads through `runTaskScore`, which 0.127.0 stripped of
  its obsolete `raw.score` fallback.)

### Fixed — second pass (the waist now enforces its own invariant)

An adversarial review of the pass above found the hole still open on 13 paths. Its core finding:
`validateRolloutLine({outcome: {reward: 0.95, realness_gated: true}})` returned **zero errors**. It
type-checked `reward` and it type-checked `realness_gated`, and never once checked the RELATIONSHIP
between them. `RolloutLine` was a plain structural interface, so any object literal of that shape WAS
one — "the input is a rollout line" guaranteed nothing, and the ledger round-tripped a poisoned line
unchanged.

- **The invariant now lives in the validator.** `validateRolloutLine` / `assertRolloutLine` reject
  `reward > 0` together with `realness_gated: true`, with an error that explains the rule rather than
  naming the fields. Because `writeRolloutLedger` and `readRolloutLedger` both assert, a poisoned line
  can neither enter a ledger nor leave one — which closes the published-CLI path (`agent-eval
  rollout-release`) at its entrance: `buildHfDataset` reads through `readRolloutLedger`, so the gated
  line is refused before `verifiers/train.jsonl` and `rft/train.jsonl` are written. The dataset card's
  claim about the flag was a **false claim on a published artifact** until now; it is now enforced, and
  the card states the count of gated lines it shipped.
- **And in the type system.** `MintedRolloutLine` brands the line with a phantom `unique symbol`
  (nothing at runtime, identical JSON). It is produced only by `mintRolloutRows`, `readRolloutLedger`,
  or an explicit `assertMinted` / `assertMintedLines`. The training exporters now require it:
  `rollout/exporters` (`toSftRows`, `toRewardRows`, `toVerifiersRolloutOutput(s)`, `toRftItem(s)`),
  `rl/exporters` (`toGrpoRows`, `toSftRows`, `PrmLineContext.lines`), `rl/preferences.extractPreferences`,
  and `rl/dataset.buildRlDataset`. Belt and braces on purpose: the brand closes first-party call sites
  at compile time, the validator closes data arriving at runtime.
- **The regex guard is replaced, not extended.** `src/rollout/score-derivation-guard.ts` walks the
  TypeScript AST of `src/**` and flags every READ of `outcome.holdoutScore` / `outcome.searchScore`
  outside a *counted* allowlist (writes and declarations are untouched). The old line regex caught 2 of
  the 7 re-derivations the review planted; the AST rule catches all 7, and they are kept as a permanent
  fixture in `reward-invariant.test.ts` rather than a one-time demonstration.
- **`supervisorRunRolloutLines` was a second minting door**, writing `outcome.reward` from the judge
  score and omitting `realness_gated` entirely. It now states the flag explicitly on every supervisor
  and worker row, and its rows are plain `RolloutLine`s — a caller putting them into a training export
  has to run them through `assertMinted` first.
- **`EvalTraceStore.getBest` ranked few-shot exemplars on the ungated score** while its doc comment
  claimed otherwise. `runScore` is now gated, and `getBest` drops realness-gated runs outright instead
  of ranking them: whatever it returns is pasted into the next agent's prompt as an example to imitate,
  so the SFT rule applies. When every run for a scenario is gated the answer is `null`, not the
  least-bad fake.
- **`release-confidence.passRate` counted a gamed run as a pass.** Gated runs are now excluded from
  both numerator and denominator, and the count ships beside the rate as `metrics.realnessGatedRuns`.
  `HeldOutGate` gets the same treatment: gated runs are dropped from both sides before pairing, with
  `evidence.realnessGatedRuns` surfacing how many. Never a silent 0 — a shrunken denominator has to say
  by how much.
- **Ten remaining hand-rolled derivations routed by classification**: `src/rl/sim-fidelity.ts` (×2, RAW —
  gating a sim-vs-production divergence measure would report the simulator as more faithful precisely
  where it is gamed), the belief-state code-agent corpus module (GATED — its output becomes corpus labels),
  `eval-trace-store.ts` (GATED, above), `src/contract/analyze-runs.ts` (×3, RAW), `summary-report.ts` (×4,
  RAW), `release-confidence.ts` (RAW), `held-out-gate.ts` (RAW, over an already-degated set).
- **`trainingReward` no longer collapses an unscored record to 0.** It returns `reward: null`, matching
  the schema's own "a labeled gap, never 0" rule; a gated run still returns 0, because that IS a
  verdict. Previously a run nobody graded was indistinguishable from one graded a total failure.

### Fixed — the published dataset (`agent-eval rollout-release`)

- **The card's gate claim is no longer a sentence; it is a rendering of measured counts.** A README that
  STATES what the build does is a claim about bytes it never reads, and it drifts the moment an exporter
  changes — to whoever downloads the dataset. `buildHfDataset` now exports the rows for every selected
  format, measures the realness-gated rows among them (`measureFormatGate`, matched on `rollout_id`),
  checks the measurement against the declared per-format policy, and only then writes. `buildDatasetCard`
  requires that report, renders it, and **throws** if it disagrees with the lines it describes or with the
  policy. A card that contradicts its own data files cannot be produced without failing the build first.
  The measurement also ships on `BuildSummary.gate` and in the CLI's stdout JSON.
- **Nothing is written when any config would ship a gated row above reward 0.** Formats used to be
  exported and written one at a time; a build that failed halfway left a poisoned config on disk for
  someone to `--push`. Rows are now computed and gate-checked for every format before the first byte.
- **The per-format decision is stated once as data**, in `src/rollout/release/gate-report.ts`:
  `sft: 'exclude'` (an SFT row is imitated verbatim — a gamed trajectory must not appear at any weight),
  `verifiers` / `rft` / `raw`: `'zero-and-flag'`. Keeping gated rows in the last three is deliberate: in
  `verifiers` the reward is a signed learning signal, so a gamed trajectory at reward 0 is a correct
  negative, and dropping it would bias the negative population toward honest failures and leave a trainer
  no example of gaming being penalized; `rft` re-samples the completion, so only the prompt and the grader
  reference ship; `raw` is an audit dump, where the gated row is the one an auditor most wants.
- **Reward 0 is never the only label.** Zeroing without the flag makes a faked success indistinguishable
  from an honest failure — it hides the gamed population instead of disclosing it. `VerifiersRolloutOutput.
  info.realness_gated`, `RftItem.reference.realness_gated`, and `RewardRow.metadata.realness_gated` are new
  and always present, so a consumer can filter the population out or select it for a gaming detector.

### Fixed — Harbor ATIF interchange (`src/rollout/interchange/harbor.ts`)

- **Export emitted documents that violate ATIF MUST rule 2.** Tool results were folded into the
  `observation` of whichever step happened to PRECEDE them, so an assistant turn that declared no tool
  calls could carry a `source_call_id`, a result could be attached to a step that declared a different
  call, and an unanswered result rode a synthetic `system` step carrying a `source_call_id` a system
  step can never declare. Results now attach only to the step that declared their `tool_call_id`;
  everything else becomes a carrier step whose observation states no call id and escrows it instead.
  Message order is preserved exactly in every case, and `ruleTwoViolations` checks the whole tree in
  the tests.
- **`logprobs`, `prompt_token_ids`, `completion_token_ids` and per-step `llm_call_count` were adopted
  onto our types but never wired through the interchange.** They were escrowed under
  `extra.tangle.spans`, where no foreign consumer looks, and ATIF's own `step.metrics` /
  `step.llm_call_count` were left empty in both directions — so a Harbor-native file's logprobs were
  read, validated, and dropped. They now travel on the native channel both ways (escrow still wins on
  import for exactness); a step carrying none of them still produces no span.
- **`session_id` was invocation-scoped.** ATIF's `session_id` is RUN-scoped; export set it to the root
  LINE's `rollout_id`, so two roots of one run got different session ids and foreign tooling grouping
  by session split the run. It is now `run_id`, on every node.
- **`is_copied_context` (RFC rule 7) was silently dropped on import.** It is now a field on
  `ChatMessage`, validated, carried both ways on ATIF's native step field, and — the part the RFC
  actually mandates — `toSftRows` excludes those turns, dropping the row entirely if nothing else is
  left.
- **An escrowed split was trusted from any document.** `extra.tangle.task.split: 'search'` in a
  hand-written or third-party file imported as a TRAINABLE split; the escrow key is namespaced, not
  authenticated. Import now forces `holdout` unconditionally, and promotion is an explicit, greppable
  step (`relabelImportedSplit`) so `grep` enumerates every place foreign data was declared trainable.
- **Round-tripping was not idempotent.** `provenance.gap` accreted one copy of the import note per
  pass, and imported messages were assembled in an order that depended on which optional fields were
  present, so a ledger hashed on serialized bytes saw a diff. The gap is now composed as a
  de-duplicated ordered set and every imported message is built in the canonical schema key order.
- **The interchange was not root-exported.** `import { toHarborTrajectory } from
  '@tangle-network/agent-eval'` failed — the symbols existed only on the `/rollout` subpath while every
  other rollout symbol was on both.
- **The reward-absence test was a substring scan.** `expect(serialized).not.toContain('reward')` passed
  only because the fixture happened to have no reward-shaped key in `outcome.metrics`; it says nothing
  about WHERE a match is and false-positives on any metric named e.g. `reward_hack_rate`. It is now a
  structural walk that reports the PATH of every label-shaped key, exempting the escrowed metrics bag
  by path.

### Known gap (not fixed here)

- `mintRolloutRows` hardcodes `tool_defs: []`, so `agent.tool_definitions` is absent on every minted
  line's ATIF export. This is a capture-side gap, not an interchange one: neither `RunRecord` nor the
  trace-span projection carries a tool schema, so there is nothing for mint to read. Fixing it means
  recording the harness's tool definitions at capture time.

### Fixed — unrelated flake encountered on the way

- `node:sqlite` is loaded through `createRequire` in `src/rollout/readers/opencode-sqlite.ts` and its test.
  esbuild and Vite both rewrite an `import()` of a builtin and strip the `node:` prefix, producing a bogus
  `sqlite` package lookup; composing the specifier at runtime did not reliably defeat it, so the failure
  moved between workers whenever a test file was added. A require obtained from `createRequire` is not an
  analyzable module reference in either tool.

### Added — second pass

- `MintedRolloutLine`, `MintedRolloutOutcome`, `assertMinted`, `assertMintedLines` (rollout barrel +
  root barrel).
- `observedSplitScore` (the raw score on ONE split, no cross-split fallback — what every split-scoped
  report and promotion gate actually wants) and `scoreOrigin` / `ScoreOrigin` (which split carried the
  score, or that none did — the provenance `reward_source` is built from).
- `malformedRolloutLine` in `rollout/fixtures` for tests whose subject is the validator itself;
  `fixtureRolloutLine` now validates on every construction and returns a `MintedRolloutLine`.
- `rollout/release/gate-report`: `FORMAT_GATE_DISPOSITION`, `GateDisposition`, `GateReport`,
  `FormatGateCounts`, `ReleaseRowRef`, `gatedRolloutIds`, `releaseRowRefs`, `measureFormatGate`,
  `assertGateReport` (rollout barrel). `BuildSummary.gate` and `DatasetCardInputs.gate` are new;
  `DatasetCardInputs.gate` is required, so a card cannot be rendered without the measurement.

### Fixed — third pass (one canonical training input)

Trainer-facing APIs now accept canonical minted lines only.
Artifacts that carry run ids without embedded reward state still require explicit line context.

- **Record-input preference and trainer overloads were removed.**
  Their custom reward hooks and independent filtering rules created alternate paths around the canonical rollout checks.
  Callers now mint once and every downstream transform reads the same reward and split fields.
- **`extractVerifiableRewardsFromRecords` gated only its judge-fallback branch.** The deterministic
  branch — the highest-credibility channel the module emits, `determinism: 'deterministic'`,
  `confidence: 1`, and what the module header calls "the RL training signal" — returned the layer
  score untouched, so a gated run carrying `outcome.raw['layer.test'] = 1.0` exported at value 1 and
  `filterDeterministicallyRewarded` kept it. That is exactly the shape of a reward-hacked coding run:
  `realness.gated` means the success signal was faked, and a test suite reporting green on a stubbed
  integration IS the deterministic layer being the thing that got faked. The gate applies to that
  channel most, not least. `value` and every `components` entry are now 0 on a gated run — zeroing
  `value` alone would let a consumer re-weighting per source reconstruct the refused reward — and the
  new `VerifiableReward.realnessGated` distinguishes "measured a genuine failure" from "claimed a
  success we refuse to believe", which a bare 0 cannot.
- **`toPrmRows(triples, lookups)` — the deprecated 2-arg form — applied no gate and now fails
  closed.** A `PrmTrainingTriple` carries a bare `chosenReward` number, so without the minted lines
  the exporter has no way to learn that its chosen step belongs to a run that faked its success; the
  rows it produced trained a process-reward model to prefer the gaming move at the exact step the
  gaming happened. The overload is removed (TypeScript callers fail to compile) and the runtime
  throws for everyone else.
- **`supervisorRunRolloutLines` no longer writes the reward pair by hand.** `reward` and
  `realness_gated` come out of one call in the module that owns the gate — `rolloutRewardFields` for
  `mintRolloutRows`, `unscreenedRewardFields` for a producer with a score but no `RunRecord` behind
  it. Two minting doors is the same class of defect as two reward derivations; there is now one
  writer of the pair, so a future third door cannot state one field and forget the other.
- **`EvalTraceStore.compareRuns` counted a gamed run as a silent zero.** Gating `runScore` (second
  pass, above) fixed few-shot seeding and quietly changed this: a gamed run entered the paired
  comparison at 0, which reads as "this candidate failed the scenario" when what happened is "this
  candidate's result is not evidence". Gated runs are now excluded and counted in
  `CandidateComparison.realnessGatedRuns` — the same never-a-silent-0 rule `passRate` follows.

#### Deliberately NOT gated

`src/rl/reward-hacking.ts` reads the deterministic reward through the new
`VerifiableRewardExtractionOptions.applyRealnessGate: false`, which preserves its previous behaviour
exactly. Its `judge_drift` and `reward_disagreement` signals measure the GAP between the judge reward
and the deterministic one; a deterministic reward another gate already forced to 0 opens that gap by
construction on the gamed population, so the detector would fire on its own input rather than on
evidence it found. Same reasoning as its ungated `DEFAULT_PROXY`. The option defaults to `true` and an
empty options object gates — the opt-out is explicit and greppable.

### Known, not fixed here

- `description-length-gate.ts` gives a gated run claiming `score: 1.0` the largest possible improvement
  to its objective, and `src/product-benchmark/export.ts` publishes a gated run with `pass: true`. Each
  site carries a comment naming the hole.
- `extractVerifiableReward(report)` — the `VerificationReport` signature — cannot gate and does not
  claim to: `realness` lives on the `RunRecord`, not on the report. Documented on the function.

## [0.128.2] - 2026-07-25 - current core contract

### Changed

- Require `@tangle-network/agent-core` 0.4.21 so Eval cannot retain Interface 0.32 through an existing lockfile.

## [0.128.1] - 2026-07-25 - certified context contract

### Changed

- Require `@tangle-network/agent-interface` 0.33.0 so Eval, Knowledge, and Runtime use one certified context contract.

## [0.128.0] - 2026-07-25 - canonical task failure evidence

### Changed

- Both OTel run-record import paths read `tangle.task.failure_class` and `tangle.task.failure_mode` from process roots.
- Invalid or conflicting root labels fail loudly, and child-span labels cannot become task failures.
- `failureMode` is valid only as detail under a non-success `failureClass`.
- Product benchmark rows expose canonical `failureClass` plus optional `failureDetail`; failed rows cannot omit classification.
- `InsightReport.failureClasses` replaces `failureModes`; each row exposes `failureClass`, `count`, and `share`.
- `ReleaseConfidenceMetrics.failureClassCounts` replaces `failureModeCounts`, and direct trace evidence accepts canonical `failureClass` instead of free-form `failureMode`.
- Analysis and release decisions validate every `RunRecord`; campaign projections validate before returning.
- `selfImprove()` uses the concrete model from paid-call receipts, or the new `model` option for unmetered agents, instead of writing a fabricated campaign model.
- Failed control stop decisions can supply a canonical failure class that is preserved in the result.
- A control stop that omits `pass` is recorded as a failed task with an `unknown` class.

## [0.127.0] - 2026-07-25 - explicit run evidence and truthful release checks

### Changed

- Execution reports now separate runs with execution errors from explicit terminal outcomes.
- `RunRecord` now requires `scenarioId`, `terminalOutcome`, and `costProvenance`.
- Uncaptured cost is represented as `costUsd: null` with `{ kind: 'uncaptured', usd: null }`; it is never converted to zero.
- `ExecutionInsight.failures` is replaced by `executionErrors` and `terminalOutcomes`; report renderers must label these independently.
- `RunRecord.terminalOutcome` records `succeeded`, `failed`, `cancelled`, `incomplete`, or `unknown` only from root-run or process evidence.
- `executionErrors.byTerminalOutcome` cross-tabulates reported errors, reported zeroes, and missing error telemetry without asserting recovery causality.
- `executionErrors.fraction` is `null` when no run supplies error telemetry instead of reporting a false zero rate.
- OTel and code-agent intake count tool, model, and child-agent failures as execution errors while keeping process, guardrail, evaluator, propagated parent, and unknown errors in separate raw counters.
- OTel trace analysis preserves `EVALUATOR` as a distinct span kind instead of reducing it to `UNKNOWN`.
- Execution-only `RunRecord` rows may omit both task scores; OTel and code-agent intake no longer derive task quality from internal errors or process telemetry.
- Rollout, RL corpus, product-benchmark, and release-confidence paths no longer convert missing task scores into zero-quality labels.
- Held-out promotion now rejects missing search or holdout evidence explicitly, and public statistics use `null` instead of fake zero or `NaN` values when no measurement exists.
- Run comparisons now pair only on `(experimentId, scenarioId, seed)`, reject missing or duplicate identities, report unmatched rows, and never fall back to input order.
- Trace ranking ignores unlabeled execution rows without dropping them from storage.
- `MultiLayerVerifier.taskScore` is present only for a complete scoring panel; partial blends remain diagnostic, and errored or timed-out layers cannot become task or training labels.
- RL exports require trainable rows: SFT is the safe default, GRPO must be requested and needs at least two rewarded completions per group, unscored trajectories require explicit SFT opt-in, and requested empty formats fail loudly.
- RL and rollout training exports use only the `search` split by default.
- `dev` remains evaluation-only, and held-out training requires `allowHeldOutTrainingData: true`.
- Minted rollout terminal fields now reflect `RunRecord.terminalOutcome`, and SFT excludes failed, cancelled, incomplete, and unknown-terminal runs.
- Release confidence reports quality and reliability separately; terminal process failure no longer becomes a low task-quality score, and missing measurements remain `null`.
- Cost-bounded held-out and release decisions reject incomplete cost evidence instead of treating uncaptured cost as zero.
- Release confidence uses run rows as the primary source for cost, latency, and pass rate, avoiding duplicate aggregation from trace summaries.
- Campaign, profile-matrix, and self-improvement projections now share one mapper that records explicit terminal outcomes, execution-error counts, actual token usage, and unlabeled error cells.
- Hosted campaign snapshots omit failed judge dimensions rather than publishing invalid values.
- Hosted clients and the reference receiver validate complete request payloads, reject header/body version disagreement, scope retry keys by endpoint, and merge incremental generation snapshots without losing earlier generations.
- Hosted trace timestamps are exact base-10 strings so JSON cannot truncate OTLP nanoseconds.
- Rollout rows require experiment and candidate keys plus `outcome.realness_gated`; the obsolete `train` split and `ROLLOUT_FORMAT` alias were removed.
- Paired reports use within-pair Cohen's dz and paired sample-size calculations.
- Hosted ingest now emits wire version `2026-07-24.v1`; cells carry terminal outcomes and execution-error counts, missing task scores are `null`, and old aggregate reports must be recomputed from their original run rows because the former mixed failure count cannot be migrated losslessly.
- `GateResult.contributingGates` now records `pass`, `fail`, or `not_evaluated` instead of a boolean that could not distinguish missing evidence from failure.
- `defaultProductionGate` enables reward-hacking and canary monitoring independently through `rewardHacking` and `canary`.
- Canary reports identify which enabled detectors had enough observations to run.
- Loop provenance rejects obsolete boolean contributions instead of accepting a record whose runtime shape contradicts its TypeScript type.

### Fixed

- Missing or insufficient evidence remains `not_evaluated`; required unevaluated checks hold the release decision separately.
- Valid run histories without independent truth observations or usable canary metadata cannot produce successful monitoring checks.
- Empty critical-dimension configuration, incomplete cost accounting, unsupported red-team cases, and missing held-out evidence hold without being mislabeled as evaluated failures.

## [0.126.7] - 2026-07-24 - dependency security refresh

### Changed

- Updated Ax, Hono, Zod, OpenAPI, Biome, Node types, lint-staged, and Vitest to their current compatible releases.
- Pinned patched Vite, esbuild, PostCSS, and WebSocket transitive versions; the npm dependency audit now reports zero known vulnerabilities.

## [0.126.6] - 2026-07-24 - optimizer model provenance

### Added

- Proxied GEPA and SkillOpt runs now record the configured optimizer model in `OptimizationMethodProvenance.optimizerModel`; GEPA engines without a configured optimizer omit it.

## [0.126.5] - 2026-07-24 - published GEPA compatibility

### Fixed

- The standard GEPA engine now runs against the published `gepa[full]==0.1.4` package instead of requiring an unreleased source API.
- GEPA source-only engines and composition functions still fail explicitly unless the documented official source revision is installed.

## [0.126.4] - 2026-07-24 - train-only GEPA optimization

### Fixed

- Official GEPA optimization accepts an empty selection set, reuses the non-empty training set for candidate comparison, and labels that comparison as a training-set fallback.

## [0.126.3] - 2026-07-24 - execution-bound optimizer resume

### Added

- `runCampaign({ abortOnCellError: true })` stops scheduling after the first dispatch or judge error, aborts and drains active sibling cells, then rejects with the original error.
- Failed cells write `<cell>/failure-receipt.json` before cancellation, including the exact cell result, call IDs, and settled agent-plus-judge cost and token totals.

### Fixed

- Official GEPA, SkillOpt, and generic external optimizer resume identities include the caller's exact dispatch identity, so changed agent, retrieval, judge, model, or service behavior cannot restore incompatible optimizer state.
- `compareOptimizationMethods()` passes its final-scoring dispatch identity into method optimization and rejects conflicting identities.

## [0.126.2] - 2026-07-24 - fail-closed candidate ranking

### Added

- `runOptimization()` and `selfImprove()` accept a fixed-length `selectionRankKey` so domain-specific reliability metrics can choose candidates during every generation.

### Fixed

- Candidate rank keys must be non-empty, fixed-length, and finite.
- A candidate must strictly beat the incumbent on the configured rank key before it can become the next parent or final winner.
- Method-reported spend above `costCeiling` is rejected before final scoring.

## [0.126.1] - 2026-07-24 - optimizer lifecycle integrity

### Changed

- `compareOptimizationMethods()` uses one caller-visible spend limit across optimizer models, train and selection evaluation, and final scoring.
- Candidate surfaces are detached before every optimizer and scoring callback.
- SkillOpt receives complete non-secret model settings automatically while provider credentials remain in the local Node proxy.

### Fixed

- Aborting a comparison now stops official optimizer subprocess groups, callback work, and model proxy requests.
- Resumed final scoring retains the original cost identity and reports cumulative spend instead of resetting cached calls to zero.
- Model-backed GEPA fails before search when the full upstream dependency set is missing instead of silently returning the baseline after swallowed reflection errors.

## [0.126.0] - 2026-07-24 - official optimizer engines

### Added

- `skillOptOptimizationMethod()` delegates skill optimization to Microsoft's official `ReflACTTrainer`.
- `gepaOptimizationMethod()` delegates sequential, adaptive, best-of, vote, and Omni recipes to the official GEPA package.
- `engineModules` lets callers register custom engines through GEPA's public engine registry.
- `DspyJudgeMetric` exposes an `agent-eval-rpc` judge as a native DSPy metric.
- `externalTextOptimizationMethod()` adapts another optimizer to the same text or component-surface contract without adding a named local algorithm.
- Optimizer runs record optimizer and bridge package identity, source commits and source-tree hashes, Python runtime, custom engine module hashes, recipe, configuration, evaluation count, tokens, cost, and resume compatibility.

### Changed

- `selfImprove()` requires an explicit `OptimizationMethod` or caller-owned `SurfaceProposer`.
- `selfImprove({ budget: { candidateConcurrency } })` can score independent candidate campaigns concurrently.
- `callLlmJson()` accepts `jsonPayloadMode: 'exact'` to reject fenced, prose-wrapped, or multi-root responses.
- `CostLedger.listPending()` distinguishes active, late, and interrupted paid calls so durable runs can reconcile reservations before resuming.
- GEPA and SkillOpt share one OpenAI-compatible optimizer model configuration with request, output, response-size, timeout, and dollar limits.
- Model credentials remain in the Node process.
  Official Python libraries receive only a temporary loopback endpoint and credential.
- `compareOptimizationMethods()` owns pairwise-disjoint train, selection, and final test sets.
  Methods never receive final test rows, and final test scoring starts only after every method completes.
- Independent methods and candidate campaigns can run concurrently under the same exact cost accounting.
- Resume files use atomic writes, exclusive run locks, and one content-derived identity shared by Node and Python.
- `runCampaign()` gives cancelled dispatches five seconds to stop by default.
  `dispatchShutdownTimeoutMs` changes that bound.
- AppWorld and GSM8K comparisons reject unequal candidate-evaluation limits and record every model, split, limit, rate, actual call count, and cost basis.
- CI installs GEPA and SkillOpt from exact official source commits for compatibility testing.
  Users install either optimizer separately when they need its bridge.
  DSPy remains a separate optional environment because DSPy 3.2.1 currently requires an older GEPA release.

### Fixed

- Reserve worst-case optimizer spend before each provider call and settle it from provider-reported cost or complete token usage.
- Preserve cached input, cache creation, reasoning, and output token classes without double counting.
- Price cache-read tokens at the configured cache rate when providers omit billed cost.
- Reject incomplete usage, conflicting token details, hidden provider endpoints, hidden credentials, unsupported streaming, oversized input or output, and process descendants that outlive any bridge exit.
- Abort active candidate evaluations when an optimizer exits or times out, and bind cached scores to the exact evaluation identity.
- Require explicit trust and local ownership checks before restoring GEPA pickle state.
- Hash packaged prompts and other behavior files in optimizer identity, and report failed model attempts separately from successful calls.
- Reject native Windows optimizer subprocesses rather than claiming process-tree cleanup that cannot be proven; Linux and WSL use verified POSIX process groups.
- Abort and drain sibling campaign lanes after the first lane failure.
- Delay campaign results until cancelled dispatches and their paid calls settle, so late receipts cannot change reported cost after return.
- Preserve both the primary operation error and any subprocess, temporary-directory, callback, or model-proxy cleanup error.
- Keep optimizer, evaluation, and final test costs separate when a shared cost ledger contains unrelated receipts.
- `LlmClientOptions.jsonSchemaTransport: 'json-object'` supports providers that do not implement native JSON Schema enforcement.
- `InsightReport.interRater.kappa` reports quadratic weighted kappa.
  `interRater.pearson` preserves the previous correlation measure, with ICC and Spearman reported separately.
- Contextual-bandit doubly robust estimates keep logged-action and target-policy value terms separate and report which rows use DR, IPS, or the deprecated scalar path.

### Breaking

- Remove the local GEPA, SkillOpt, ACE, FAPO, HALO, policy-edit, memory-curation, trace-analyst, evolutionary, and composite proposer implementations.
  Use the official GEPA or SkillOpt method, `externalTextOptimizationMethod()`, or pass a caller-owned `SurfaceProposer`.
- Remove `runSkillOpt()`, built-in optimization method factories, lineage loops, skill-patch parsing, analyst policy editing, and the experimental distillation workflow.
- Remove stale examples and generated comparison results tied to the deleted local implementations.

## [0.125.0] — 2026-07-24 — Claude Code supervision reader and path-bound policy edits

### Added

- `claudeCodeSupervisorRunReader()` reads Claude Code root and subagent transcripts into the existing supervision-tree report and rollout formats, while declaring source limits instead of fabricating unavailable spend, verdict, or deliverable data.
- `llmPolicyEditProposer({ valueSchemaByJsonPath })` binds each allowed edit path to an exact JSON Schema in both the provider response contract and local admission.

### Fixed

- Deduplicate repeated Claude Code worker cancellation events and preserve available worker cache-token counts.
- Reject policy-edit values that do not match their target path before a candidate can enter a campaign.

## [0.124.0] — 2026-07-24 — rollout and supervisor-run subpaths

### Added

- `callLlm()` and `callLlmJson()` accept request-level or client-default `thinking: 'enabled' | 'disabled'`; GEPA, SkillOpt, and policy-edit authors expose the same per-proposer override, and the exact mode is preserved in cost bounds, raw request capture, and provider traffic.
- `@tangle-network/agent-eval/rollout` subpath: the single owner of the `tangle.rollout.v1` serialization — canonical schema + fail-loud validation, ledger file API (`writeRolloutLedger`/`appendRolloutLines`/`readRolloutLedger`), harness-store intake readers (opencode sqlite, Claude Code project jsonl), exporters (SFT, reward rows, Prime Intellect verifiers `RolloutOutput`, OpenAI RFT), deterministic 9-rule scrubber, HuggingFace dataset-card generation, and the `agent-eval rollout-release` CLI (build + optional `--push`). Ported from the agent-runtime bench rollout-ledger and reconciled with the PR #410 row shape; see `docs/rollout.md` for the decision table.
- `@tangle-network/agent-eval/supervisor-run` subpath: supervision-tree analysis alongside single-rollout trace analysis. `analyzeSupervisorRun(runDir | reader | sources)` returns a `SupervisorRunReport` — steer count with per-worker breakdown, spawn waves + sizes, max concurrency, respawns/repeated labels/delegation depth, supervisor wall + idle wall + worker utilization, accepted vs rejected vs empty-pass, evidence→respawn vs blind respawn, tokens/USD by role, judge verdict + patch stats — and `rollupSupervisorRuns` aggregates across runs. Every metric is `Measured<T> = T | {unavailable: reason}`, so a missing artifact never reads as a measured zero. The input contract is a `SupervisorRunReader` over already-read bytes; `loopsSupervisorRunReader` is one implementation (the loops `.loops/supervisor/*` on-disk layout). `supervisorRunRolloutLines` emits the tree as `tangle.rollout.v1` rows keyed by `parent_rollout_id`, so a supervision tree lands in the same ledger as solo rollouts. Ported from the agent-runtime bench run-report; byte-identical on both committed backfill fixtures.

### Changed

- `mintRolloutRows` now emits canonical `tangle.rollout.v1` lines (snake_case wire shape) instead of the interim `RolloutRow`; records without trace spans become labeled gap lines AND are listed in `missingTraces` instead of being skipped. `toSftRows`/`toRewardRows` operate on the new lines; `toSftRows` additionally enforces the trainable-split filter (holdout/dev/canary never export). The realness gate still forces reward 0 and SFT exclusion.

### Fixed

- `openOpencodeDb` composes the `node:sqlite` specifier at runtime so neither esbuild nor Vite rewrites it, keeping the opencode rollout reader working in the bundled package.

## [0.123.8] — 2026-07-23 — reasoning-token accounting

### Fixed

- Preserve OpenAI-compatible `completion_tokens_details.reasoning_tokens` through `LlmCallResult`, cost receipts, and cost-ledger summaries.

## [0.123.7] — 2026-07-23 — publishable GEPA bridge metadata

### Fixed

- Keep the unreleased GEPA Optimize Anything commit pinned as a source-checkout dependency group and document its explicit installation, instead of embedding a Git URL in the `agent-eval-rpc` wheel metadata that PyPI rejects.
- Build and inspect Python distributions during pull-request and release verification so a direct-URL runtime dependency cannot split npm and PyPI releases again.

## [0.123.6] — 2026-07-23 — optimization and rollout exports

### Added

- `mintRolloutRows()` joins existing run records and traces into `tangle.rollout.v1` rows; `toSftRows()`, `toRewardRows()`, and `toJsonl()` serialize clean-success and reward-labeled training data while preserving missing-trace and realness-block evidence.
- `gepaOptimizationMethod()` delegates bounded single-engine and Omni-shaped `optimize_best_of()` then `optimize_anything()` recipes to GEPA through the Python bridge.
  The caller chooses the train and selection fields sent to GEPA, final comparison cases remain inside `agent-eval`, and proposer spend without agent-eval receipts is reported as incomplete.

## [0.122.2] — 2026-07-17 — premeasured optimization continuation

### Added

- `runOptimization()` accepts a surface-bound, split-validated complete campaign as `premeasuredBaseline`, preserves its artifacts for analysis, and skips duplicate baseline dispatch.

## [0.121.0] — 2026-07-15 — one measured-comparison contract

### Changed

- Emit the single current measured-comparison shape without a schema version field.
- Consume `@tangle-network/agent-interface` 0.28, which removes unused candidate compatibility formats and speculative version fields.

## [0.120.1] — 2026-07-15 — configurable improvement deadlines

### Fixed

- `selfImprove()` forwards `dispatchTimeoutMs` to baseline, candidate, and held-out campaign cells so long-running workers use the caller's declared deadline instead of the 600-second default.

## [0.120.0] — 2026-07-14 — exact measured provenance

### Changed

- Give each campaign a canonical split digest over the full scenario payload and replicate count, and require the exported benchmark to identify that exact heldout design.
- Emit self-addressed `tangle.loop-provenance` records from one shared loop-result translator, and derive prompt or code diffs from the exact measured surfaces instead of accepting caller-authored text.
- Retain one strict hash per scenario so consumers can verify the tested split without persisting customer task payloads.

### Breaking

- Require the exact baseline surface and bind portable evidence to every search, winner, heldout, and neutralized campaign; the full decision; the reconstructed receipt ledger; duration; power analysis; and validated candidate history.
- Require every scored row to link to a successful model receipt; reject contradictory provenance, duplicate scenarios, broken cell identity or pairing, failed judges, and invalid cost, latency, or token measurements before products can publish an improvement proposal.
- Stop optimization when a proposer returns no candidates, reject empty or non-contiguous generation records, and refuse a shipped no-op.
- Remove the duplicate worker-record collector and caller-authored diff hook; settled receipts and exact surfaces are now the only evidence path.
- Remove `@tangle-network/agent-eval/primeintellect`, which generated a legacy single-turn Verifiers package with unsafe substring scoring. Use `@tangle-network/agent-runtime/primeintellect` for task packaging, real runtime execution, and full trace import.
- Verify the same npm archive implementation used by the release workflow.

## [0.119.1] — 2026-07-14 — portable improvement evidence

### Added

- `measuredComparisonFromSelfImproveResult()` converts paired held-out quality, cost, latency, uncertainty, power, decision, and provenance into the shared `AgentImprovementMeasuredComparison` contract.

## [0.119.0] — 2026-07-14 — chained, metered trace analysis

### Added

- Trace analysts can consume findings produced earlier in the same ordered run and emit multiple evidence citations without changing the original singular-citation callback API.
- Analyst summaries report provider calls, input, output, reasoning, cache-read, cache-write, dollar provenance, and known partial spend independently of finding count.

### Fixed

- All Ax analyst calls reserve spend before dispatch, disable hidden provider retries, honor cancellation, wait a bounded time for late receipts, and preserve known charges when token usage is unavailable.
- Trace-analysis proposers record each model call directly in the campaign cost ledger instead of replacing them with one estimated wrapper receipt.
- Direct Gemini 3 analysis keeps its output limit without sending Ax's incompatible thinking-level option.
- Recovery findings pass through the same subject, evidence, and post-processing rules as primary findings, and malformed recovery calls fail visibly.
- Budget allocation rejects invalid values and cannot exceed the remaining run budget or regain spend through malformed finding metadata.

### Breaking

- `SemanticConceptJudgeAdapterOpts.options` no longer accepts `costLedger` or `signal`; remove those fields because `AnalystRegistry` now supplies the run budget and cancellation signal and records the resulting usage.
- `createTraceAnalystKind()` now requires `model` when passed an externally constructed Ax service; supply the service's model explicitly or construct it with `createAnalystAi()` so the model can be recovered safely.
- `TraceAnalystGolden.expected` now uses `CanonicalRawAnalystFinding` with an `evidence` array; migrate singular `evidence_uri` and `evidence_excerpt` fields into the first array entry.

## [0.118.2] — 2026-07-13 — interoperable contracts and trace accounting

### Fixed

- Every caller-supplied cost-ledger API now uses the public structural `CostLedgerHandle`, so types remain assignable when TypeScript resolves them through separate package entrypoints.
- Trace writers emit an exact context-input total from known non-overlapping input and cache categories; behavioral analysis uses that value and leaves ambiguous third-party prompt totals unchanged.

## [0.118.1] — 2026-07-13 — parsed OTLP intake

### Added

- `otlpRowsToRunRecords()` and `otlpRowsToTraceRunRecords()` accept already-parsed OTLP flat rows.
  They use the same projection, nested measurement reconciliation, validation, and deterministic ordering as JSONL intake without forcing in-memory consumers to serialize and parse the rows again.

## [0.118.0] — 2026-07-13 — complete execution accounting

### Added

- `InsightReport.execution` reports duration, optional queue time, direct input, output, reasoning, cache-read, and cache-write tokens, model cohorts, model-call coverage, explicit failure counts, and separately labeled orchestration aggregates from the same `RunRecord[]` passed to `analyzeRuns()`.
- `summarizeExecution()` returns those execution facts and cost provenance without interpreting task quality.
- `RunTokenUsage.reasoning` preserves the reasoning subset of normalized output, and `RunTokenUsage.cacheWrite` preserves provider cache creation separately from cache reads.

### Changed

- Trace capture, every OTLP exporter, OTLP intake, and code-agent session intake preserve reasoning, cache reads, and cache writes separately.
- Both OTLP intake paths use one field-by-field reconciliation rule for nested model-call wrappers, preserving complementary parent data without double-counting complete child data.
- Code-agent intake uses the shared provider-usage parser, including OpenCode's nested `cache.read` and `cache.write` fields and OpenAI-compatible token-detail objects.
- OTLP-derived run records explicitly label complete USD as observed, model-priced USD as estimated, and missing or partial USD as uncaptured instead of relying on a zero-value inference.
- Usage parsing reuses `@tangle-network/agent-core` token vocabulary and SSE framing, preserves agent-eval-specific reasoning and cache-write details, reconciles cumulative streams by default, and accepts explicit delta mode through `captureFetchToRawSink({ sseUsageMode })`.
- Run-record validation rejects negative execution measurements and unknown failure classes, and OTLP intake rejects duplicate span identities instead of corrupting totals.
- Declaration bundles build sequentially and package verification compiles a strict Node consumer, preserving the public subpath types without concurrent declaration workers exhausting memory.
- `@tangle-network/agent-interface` is updated to `0.26.x`.

### Breaking

- `InsightReport.execution`, `CodeAgentSessionMetrics.reasoningTokens`, and `CodeAgentSessionMetrics.cacheWriteTokens` are required fields on newly constructed objects.

## [0.117.1] — 2026-07-13 — retry-safe code-candidate cleanup

### Fixed

- `gitWorktreeAdapter().discard()` now reconciles worktree and branch removal independently.
  Repeated cleanup is safe, partial cleanup can be retried, and a Git command that reports an error after completing its mutation no longer strands candidate branches or worktrees.

## [0.117.0] — 2026-07-13 — durable cost and bounded behavioral evidence

### Added

- `createReferenceEquivalenceJudge()` and `runReferenceEquivalenceJudge()` score whether an answer preserves the meaning of one or more references, with the same cost and transport accounting as other judges.

### Changed

- `CostLedger.runPaidCall()` is now the single paid-call path across campaigns, proposers, judges, analysts, and distillation.
  It durably reserves maximum spend before dispatch, records provider receipts, blocks unresolved crash state, and enforces the run ceiling before another paid call starts.
- `ToolSpan.argsCaptured` distinguishes a call with unavailable arguments from a captured no-argument call.
  Repeated-call analysis, failure clustering, tool-use metrics, and per-step redundancy grading no longer compare uncaptured arguments.
  Every OTLP export path uses one mapping that preserves this distinction.

### Breaking

- `CostLedger.record()` is removed because recording spend after a provider call cannot enforce a cost limit or survive a crash.
  Use `CostLedger.runPaidCall()` for billable work, `CostLedger` receipt import for already-settled calls, or `costForUsage()` for pure estimates.
- `computeTraceMetrics()` now rejects mixed-trace input, and `BehavioralMetrics` adds required `traceId` and `tokenSequences` fields.
  The convenience token trajectories now expose the longest proven-serial sequence instead of flattening parallel branches.
- `ToolUseMetrics` and `ToolStats` add required `callsWithCapturedArgs` fields.
  `duplicateRate` now uses captured-argument calls as its denominator.

### Fixed

- Repeated-call findings now require a contiguous, time-bounded, serial episode within one agent branch instead of grouping identical or concurrent calls across an entire run.
- Behavioral token findings now analyze each trace and serial agent timeline independently, use numeric time ordering across accepted timestamp formats, and only attribute output decay to context that actually grew.
- Behavioral issue IDs remain stable across trace runs while evidence retains exact trace identities and sampled prevalence.
- Partial timing isolates only the uncertain interval, and same-named root spans retain independent structural identity.
- Multi-trace behavioral findings use pattern-level claims while each trace's exact values remain in its evidence reference.

## [0.116.0] — 2026-07-12 — evidence-linked AgentProfile optimization

### Added

- `llmPolicyEditProposer()` converts attributed trace findings and bounded search history into typed JSON edits over caller-approved AgentProfile paths.
- Author context selection retains promoted candidates plus outcome extremes, selects task rows by difficulty and change from parent, enforces an exact serialized size limit, and pseudonymizes known task identifiers before model dispatch.
- Policy-edit history and provenance retain the exact edit, measured parent, observed score change, coverage, eligibility, surface bytes, and final winner chain needed for credit assignment.

### Changed

- `runOptimization()` now keeps one best complete surface across every generation.
  Baselines and candidates must cover the exact designed task-by-repetition count, and partial, failed, or non-finite results cannot be promoted.
- Model-authored confidence and gain forecasts no longer suppress evidence-linked candidates by default.
  Forecasts must describe increasing raw search scores, respect the declared range and current headroom, and enter residual history only when their units match the measured outcome.
- GEPA reflection now uses evidence from the measured incumbent that is actually being edited instead of the latest losing candidate.

### Breaking

- `runOptimization({ promoteTopK })` accepts only `1`; multiple concurrent incumbents were never represented by the optimizer state and now fail before dispatch.
- `ScoredSurfaceOutcome` requires `split: 'search'` and the actual `generation` that measured the surface.
- `llmPolicyEditProposer()` requires explicit raw-score objectives and `PolicyEditFindingInput` rows whose source is either an exact measured surface-generation pair or an explicitly global finding.
- Loop provenance preserves complete candidate measurement lineage: baseline score, parent chain, coverage, eligibility, and exact surface fields.

## [0.115.3] — 2026-07-12 — fail-closed structured output parsing

### Fixed

- `callLlmJson()` now rejects responses terminated with finish reason `length`, even when the returned prefix happens to parse as JSON.
- JSON extraction no longer descends into a valid nested object or array when a response declares an incomplete top-level JSON root.

This patch prevents truncated structured responses from being silently accepted under the wrong response shape.
Consumers of `callLlmJson()` should update.

## [0.115.2] — 2026-07-12 — truthful code-agent session accounting

### Fixed

- fix(contract): ingest direct Codex 0.144.x exec JSONL lifecycle, tool, patch, terminal, and token events without double-counting transitions or reasoning tokens.
- fix(contract): preserve observed, estimated, and uncaptured USD provenance through code-agent session intake and analyzeRuns.

This patch corrects imported trace and cost semantics while retaining backward-compatible serialized RunRecords.
Consumers importing code-agent execution traces should update.

## [0.115.1] — 2026-07-11 — fair cross-surface baseline selection

### Fixed

- `analyzeCrossSurfaceInteractions()` now builds the naive stack only from single-surface candidates that satisfy individual eligibility.
  Complete, non-regressing neutral constituents remain available exclusively to interaction-aware search, preserving pure-synergy discovery without weakening the naive comparison.

This patch corrects selection semantics without changing the report schema.
Consumers comparing naive and interaction-aware compositions should update.

## [0.115.0] — 2026-07-11 — auditable cross-surface improvement search

### Added

- `openSearchLedger()` records the predeclared candidate, task, and operation denominators for an improvement search in a durable hash-chained event stream.
  Failed proposal slots, partial batches, task attempts, measured cost, surface firing and effect, and terminal selection decisions remain replayable after a crash.
- `analyzeCrossSurfaceInteractions()` compares fixed, best-single, blind-union, and interaction-aware agent changes on the same task rows.
  It preserves missing and invalid attempts, cost, firing, effect, synergy, interference, and every evaluated composition path, including combinations whose constituents are neutral alone.

This release is additive.
Existing consumers do not need to update unless they want durable improvement-search accounting or cross-surface composition.

## [0.114.0] — 2026-07-11 — exact directional paired inference

### Added

- `pairedSignTest(differences, alternative)` computes an exact one-sided sign test for paired numeric differences, excludes zero ties, requires a predeclared `greater` or `less` direction, and reports every denominator.

### Changed

- McNemar's exact two-sided calculation now reuses the same log-space binomial-tail implementation without changing its public result contract.

This release is additive.
Existing consumers do not need to update unless they want the new statistic.

## [0.113.0] — 2026-07-10 — immutable code candidates

### Changed

- `CodeSurface` is now a finalized, content-addressed code candidate.
  `gitWorktreeAdapter.finalize()` records exact base/candidate commits, the final tree, and the SHA-256 + byte length of the raw binary Git patch; `surfaceHash` and `surfaceContentHash` no longer use filesystem paths.
  Binary-patch generation runs against an isolated bare repository with fixed diff options, config, attributes, compression, and locale, so ambient repository, global, system, or environment settings cannot change the digest for identical trees.
- Code-surface provenance now uses content-addressed hashes instead of mutable paths.
- `resolveWorktreePath()` now verifies the candidate before returning its checkout.
  Dirty or ignored files, moved refs, missing objects, wrong trees, raw byte or executable-mode mismatches, external symlinks, submodules, and patch-byte mismatches fail instead of being evaluated under stale identity.
  Raw file hashing bypasses Git clean/smudge filters so repository configuration cannot hide different executable bytes.
  Use `verifyCodeSurface()` when a verification receipt is needed directly.

### Breaking

- `resolveWorktreePath()` no longer returns a best-effort, unchecked locator: it verifies the finalized candidate and throws on any identity mismatch.
  There is intentionally no lenient fallback on the evaluation path.
- Path-only `CodeSurface` objects are invalid.
  Every field in the finalized identity is required.
  Downstream callers must migrate to adapter-finalized candidates when adopting 0.113.0.

## [0.112.0] — 2026-07-10 — complete agent-surface findings

### Added

- Added typed finding subjects for skills, MCP servers and tools, hooks, subagents, workflows, rollout policy, generic agent-profile fields, and code paths.
- Routed every new subject into a typed policy edit so products do not need local string classifiers.

### Changed

- Updated the direct `@tangle-network/agent-interface` dependency from `^0.10.0` to `^0.22.0`.

## [0.111.0] — 2026-07-09 — repository-clustered paired inference

### Added

- Added `clusteredPairedBinary`, which pairs binary outcomes by work item, exposes every unmatched row, resamples whole repositories for a task-weighted confidence interval, and tests the same effect with whole-repository sign flips.
- Added Holm step-down adjustment for strong family-wise error control across benchmark arms.

The cluster interval is unavailable below two repositories, and consumers must reject unmatched rows before promotion.

## [0.110.1] — 2026-07-09 — proposer portfolio export

### Added

- Exported the existing `compositeProposer` and `CompositeProposerOptions` from `@tangle-network/agent-eval/campaign`, so consumers can split one population budget across GEPA, SkillOpt, FAPO, memory, trace-analysis, or other proposers without copying the portfolio implementation.
- Added a packed-package import check for the export.

No proposer behavior changed.

## [0.108.1] — 2026-07-08 — public catalog docs patch

### Fixed

- Added the missing public TSDoc summary for `Lineage`, so downstream primitive catalogs can consume the latest campaign surface without tripping their undocumented-callable ratchet.

No behavior changes.

---

## [0.108.0] — 2026-07-08 — placebo control reaches the facades

### Added

- **`neutralize` passthrough on `selfImprove`.** 0.107.0 wired the footprint-matched placebo arm at `runImprovementLoop`; the public `selfImprove` facade did not forward it, so the placebo gate was unreachable from the one-call entry point. `selfImprove({ ..., neutralize })` now scores the third placebo arm and exposes `ctx.neutralizedJudgeScores` to the gate — compose `neutralizationGate` into `gate` to act on it.

Additive (one optional field); no consumer bump required.

---

## [0.107.0] — 2026-07-07 — footprint-matched placebo promotion gate

### Added

- **`neutralizationGate` + `neutralizeText` (`/campaign`).** A composable promotion gate that proves a held-out lift comes from the candidate's *content* rather than from the prompt/mount *footprint* the content added. A held-out gate proves "candidate beat baseline"; it cannot tell an informative surface from one that merely added bytes the model spends attention on. `neutralizationGate` compares the candidate's lift against a footprint-matched neutralized variant (same layout + length, zero content, via `neutralizeText`) and holds any win whose lift survives blanking (decorative) — however large or significant the raw lift. Compose after significance: `composeGate(heldOutGate({ … }), neutralizationGate({ … }))`.
- **`runImprovementLoop({ neutralize })` + `GateContext.neutralizedJudgeScores` / `neutralizedArtifacts`.** When a `neutralize` function is supplied and the winner changed, the loop scores a third holdout arm (the blanked winner) and exposes it to the gate. Opt-in — one extra holdout campaign only when wired; existing callers are unaffected.

Additive (new exports + optional fields only); no consumer bump required.

---

## [0.100.3] — 2026-07-01 — product benchmark contract + eval fixture UX

### Added

- Published the `@tangle-network/agent-eval/product-benchmark` subpath so product agents can share one strict product-benchmark manifest, record, artifact, and integrity validator instead of copying Agent Lab or product-local schema code.
- **Vercel-style eval fixture loading in `/campaign`.** `discoverEvalFixtures`, `loadEvalFixture`, `loadEvalFixtureScenarios`, and `planEvalFixtureRun` let agents use the simple `evals/<name>/PROMPT.md + EVAL.ts + package.json` shape while still executing through the existing `runCampaign` primitive.
- **Dry-run planning for campaigns.** `planCampaignRun` reports `totalCells`, `cellsCached`, `cellsToRun`, per-cell cache paths, and miss reasons before any agent work starts. This is the cheap proof before spending tokens.
- **`dispatchRef` on `runCampaign`.** Callers can include the model/tool/prompt/runtime identity in the manifest when the same dispatch function name can run different behavior.

### Fixed

- **Campaign resumability now validates `manifestHash` before reusing a cached cell.** Reusing the same `runDir` after changing scenario payloads, judges, seed/reps, or `dispatchRef` no longer serves stale cells that only match by `cellId`.

### Docs

- Added `docs/eval-fixtures.md` and `examples/eval-fixtures-quickstart/` so agents can add fixture-backed evals without rediscovering the campaign plumbing.

---

## [0.96.4] — 2026-06-22 — multishot fatal tool errors

### Added

- `MultishotFatalToolError` from `@tangle-network/agent-eval/multishot`. Tool executors can throw it when a tool failure should abort the cell instead of being fed back to the agent as a recoverable tool message.

## [0.96.3] — 2026-06-22 — multishot driver transcript hygiene

### Fixed

- `runMultishot` no longer sends empty transcript messages to the persona driver after tool-only assistant turns. Tool-only turns are represented as concise tool-call summaries, preventing router 400s for empty message content while preserving the simulated user's awareness of agent actions.

## [0.96.2] — 2026-06-22 — multishot tool loop

### Fixed

- `runMultishot` now keeps tools available across follow-up dispatch rounds and executes sequential tool calls until the agent returns text or hits `maxToolDispatches`. This prevents router-backed agents from emitting tool syntax as plain text after the first tool result.

### Added

- `maxToolDispatches` on `runMultishot` and `runMultishotMatrix` to fail loudly when one assistant turn exceeds the configured tool budget.

---

## [0.95.0] — 2026-06-21 — FAPO proposer + public-surface prune

### Added

- **FAPO proposer policy** in the campaign proposer family — feeds `runImprovementLoop` / `runCampaign` proposer-driven self-improvement (`gepaProposer` at the GEPA proposer module).

### Changed

- Profile handling finalized on the canonical `@tangle-network/agent-interface` `AgentProfile` — completes the migration in 0.94.0. Per-run profile cells are built via `buildAgentInterfaceProfileCell` with `sourceProfile.kind = 'agent-interface-profile'`.
- Proposer and trace plumbing cleaned up across the campaign surface.

### Removed

- **Pruned stale public exports.** Loop / proposer / ship-gate primitives (`runImprovementLoop`, `gepaProposer`, `defaultProductionGate`, `defineAgentEval`, `runCampaign`, …) are reached via the `@tangle-network/agent-eval/contract` subpath; importing them from the package root no longer resolves.

---

## [0.94.0] — 2026-06-21 — canonical AgentProfile + defineAgentEval DX

### Changed

- **Agent profiles now use the canonical `@tangle-network/agent-interface` shape.** The old local flat profile shape is gone. Eval-owned helpers remain in agent-eval: `agentProfileHash`, `agentProfileId`, and `agentProfileModelId`.
- **Profile ids are collision-resistant, path-safe labels.** `agentProfileId(profile)` now returns `label-<hash-prefix>` instead of a bare name/version label, so profile-matrix `byProfile` and `campaigns` keys no longer collapse distinct same-label profiles. Use `profile.name` for display-only labels.
- **Profile hashes and profile-cell kinds intentionally changed.** `agentProfileHash` now hashes the canonical nested `AgentProfile` behavior surface, and profile cells use `sourceProfile.kind = 'agent-interface-profile'`. Existing scorecard/profile artifacts keyed by the old flat shape or old kind may not join with new rows; this is a clean greenfield migration, not a compatibility-preserving release.
- **`defineAgentEval()` is the app-facing helper for the common flow.** Define scenarios, agent, judge, and baseline once, then call `.evaluate()` or `.improve()`. Nested per-call overrides for `budget`, `llm`, and `hostedTenant` merge field-by-field; invalid `budget.reps` and empty judge lists fail loudly.

### Removed

- Removed stale sandbox-profile compatibility names and obsolete Phase-B / self-improvement strategy docs instead of keeping legacy aliases or guidance.

---

## [0.90.0] — 2026-06-10 — infra perf-benchmark substrate (`/perf`)

Domain-agnostic infra-performance benchmarking: a journeys × axes scenario matrix, record-integrity contracts over flat metric records, and a percentile ratchet. Complements the judge-panel `BenchmarkRunner` (root) — that one scores QUALITY via judges; `/perf` scores LATENCY / RELIABILITY. All additive — no existing export changed.

### Added

- **`JourneySpec` + `expandMatrix` + `scenarioKey` (`/perf` + root).** A journey is one measurable user path (`provision.cold`, `chat.ttft`) carrying its own data contract: `requiredFields` (must be non-null on a passing record), `minimums` (numeric floors, e.g. `event_count ≥ 1` for streaming), `phaseFields` (per-phase breakdown, reported separately), and `requiresLLM` (nightly vs per-PR scheduling). `expandMatrix` does the cartesian expansion over free-form `ScenarioAxes` (driver × region × …) with a `filter` for invalid combos; scenario keys are `journeyId|dim=value|…` with dims sorted, so the key is stable across axes-object insertion order.
- **`checkRecordIntegrity` + `assertRecordIntegrity` (`/perf` + root).** A record claiming `pass === true` must actually carry its journey's required measurements — a "passing" run with a null `total_ms` is an integrity violation (`null-required-field` / `below-minimum`), not a pass. Failed records are exempt (an errored run legitimately has nulls); `resolveJourney` returning null skips the record. The assert variant throws listing every violation.
- **`summarizeRecords` + `gatePerf` (`/perf` + root).** Percentile ratchet: fold flat records into per-scenario `PerfStat` (`p50` / `p90` / `n`, nearest-rank on sorted values), then gate a current `PerfBaseline` against a committed one. Null / non-numeric metric values are excluded from `n` and a zero-sample field is omitted — no fake zeros. Regressions trip when p50 OR p90 exceed `tolerancePct` (default 10) over baseline; strict improvements are reported with negative `overBy`; scenarios under `minSamples` (default 3) in current are surfaced in `missingScenarios` and never gated; baseline/current key drift lands in `missingScenarios` / `newScenarios`.

One clean, canonical version of five generic patterns the fleet kept hand-rolling across 2–4 product agents each. All additive — no existing export changed.

### Added

- **`ExperimentTracker` + `improvementVerdict` + `computeExperimentStats` (root).** Git-provenanced experiment log with N-rep stats (`median` / `mean` / `min` / `max` / `iqr` / `stddev` / `passRate` / `n` + a `stable` flag) and a `KEEP` / `REGRESSION` / `NOISE` / `ITERATE` verdict against a parent. Provenance (`ProvenanceReader`, default `gitProvenanceReader`) and persistence (`ExperimentStore`, with `inMemoryExperimentStore` + `fileExperimentStore`) are injected, so the stats + verdict are pure and unit-testable without a repo or disk. Thresholds (`keepThreshold` / `regressionThreshold` / `iqrUnstableAbove` / `stddevUnstableAbove` / `minRepsForVerdict`) are configurable. Replaces the per-agent the eval experiment tracker copies (tax / insurance / legal).
- **`EvalTraceStore` + `runScore` (root).** JSONL save / query / compare over the analysis-time `RunRecord` row: `query(filter)`, `getBest(scenarioId)`, and `compareRuns(a, b)` (paired on matched scenarios, best-score-per-scenario). Persistence is injected via `RunRecordBackend` (`inMemoryRunRecordBackend` / `jsonlRunRecordBackend`, which fail loud on a malformed line). Does NOT fork `FileSystemTraceStore` (the rich TraceSchema-v1 span store) — it is the analysis projection beside it. Replaces the hand-rolled the eval trace store copies.
- **`CostLedger` + `costForUsage` + `modelPriceKey` (root).** Per-run token + USD accounting folded over the substrate's `resolveModelPricing` / `isModelPriced`, with an explicit `costUnknown` axis so a $0 from an unpriced model is never mistaken for a measured free run. Classifies spend by channel (`agent` / `judge` / `verifier` / …), surfaces `unpricedModels` + `fullyPriced`, and computes `costPerCompletedTask`. Generalizes physim's `costForUsage` / `modelPriceKey` and the tax / gtm / agent-builder copies.
- **`extractUsage` + `extractUsageFromSse` + `extractUsageFromResponse` (`/traces` + root).** Token-usage extraction from a chat-completions response or an SSE stream — OpenAI / Anthropic / camelCase shapes, cache-read tokens, and per-chunk SSE accumulation — returning `null` (not a silent zero) when no usage is present. `captureFetchToRawSink` gains an optional `onUsage` callback that emits the parsed usage off each response (reusing the body it already reads — no extra clone), so a caller folds usage → cost without re-cloning. Replaces the insurance / legal / gtm `raw-capture.ts` copies.
- **`partitionHeldOut` + `assignHeldOutTag` + `hashToUnit` + `fnv1a32` (root).** Deterministic FNV-1a id+seed held-out splitter. `assignHeldOutTag` stamps a single id; `partitionHeldOut` splits a whole id list into disjoint search / holdout sets and fails loud on duplicate ids, empty input, an under-floor holdout (`minHoldout` / `minSearch` significance floor), or an out-of-range `holdoutFraction`. Generalizes agent-builder's `deterministicSplit` and the frontier persona-splitter; complements the existing 3-way benchmark `deterministicSplit` in `/benchmarks`.

---

## [0.83.0] — 2026-06-05 — hostedTenantFromEnv

### Added

- **`hostedTenantFromEnv` (`/hosted`).** Builds a `HostedTenant` config from env (the input `selfImprove({ hostedTenant })` and `emitLoopProvenance` take), with the same env precedence + overrides as `hostedClientFromEnv` — which now composes it. Returns `undefined` (not an error) when unconfigured, so a product wires `hostedTenant: hostedTenantFromEnv({ tenantId: 'my-agent' })` unconditionally and hosted ingest stays off until the env is set. Removes the env→tenant mapping every product would otherwise hand-roll when collapsing onto `selfImprove`.

---

## [0.82.0] — 2026-06-05 — selfImprove forwards the full loop surface

### Changed

- **`selfImprove` now forwards every loop knob a product needs**, so a product agent collapses its entire hand-rolled `runImprovementLoop` + `emitLoopProvenance` harness onto one `selfImprove` call with no loss of fidelity. New pass-throughs: `budget.reps`, `budget.promoteTopK`, and options `labeledStore`, `captureSource`, `expectUsage`, `analyzeGeneration` (the per-generation findings producer / EYES→HANDS closure), and `findings`.
- **`selfImprove` defaults `expectUsage: 'assert'`** (was effectively `'warn'`). It is the real-run path, so a stub cell (produced an artifact but reported `costUsd === 0` and zero tokens) now fails loud by default instead of scoring a clean 0. Offline/replay callers set `expectUsage: 'off'` explicitly — the honest opt-out.

### Migration

A deterministic offline test that drives `selfImprove` with a mock agent must now pass `expectUsage: 'off'` (no real backend to assert). Real-backend callers are unaffected — `'assert'` passes on real LLM usage by construction.

---

## [0.81.0] — 2026-06-05 — eval-campaign scaffold prep primitives

### Added

- **`aggregateJudgeVerdicts<D>` (root).** Generic judge-ensemble reducer: fan out N uncorrelated judges, mean each rubric dimension over the SURVIVORS, report the inter-rater disagreement spread, sum cost. Replaces the same reduction hand-rolled across multiple product agents. Fail-loud: a failed judge (`perDimension: null`) is recorded in `failedJudges`, never folded into a zero; all-failed throws; a failed judge's cost is still summed. Composite reuses `weightedComposite`.
- **`createTokenRecallChecker` (root).** The deterministic, no-LLM `CorrectnessChecker` — sibling of `createLlmCorrectnessChecker`. A produced item fulfils a requirement when its content is substantive and recalls ≥ `minRecall` of the requirement title's significant tokens. The default completion gate for apps/tests without an LLM judge.
- **`ErrorCluster` (root + `/analyst`).** The failure-cluster element type is now a named export, so consumers import it instead of deriving `DatasetOverview['error_clusters'][number]`.

### Fixed

- **Lint drift + non-executable pre-commit hook.** `.husky/pre-commit` was tracked `100644`, so the hook silently no-op'd and unformatted code reached `main`; marked executable and reformatted the drift.

---

## [0.72.3] — 2026-06-01 — workflow trace hardening and driver backtests

### Added

- **Canonical workflow branch events in `/workflow`.** Runtime traces now project branch start/end/failure counts into workflow summaries, RunRecords, and feedback trajectories so fanout topology failures are measurable instead of hidden in raw trace blobs.
- **`workflowPhaseGraph` in `/workflow`.** Builds phase nodes and branch edges from workflow trace events with per-phase calls, branch failures, cost, and token counters. Product adopters can consume this instead of maintaining local graph mirrors.
- **Stricter workflow event schema validation.** Workflow traces now reject unknown event kinds, malformed typed payloads, non-monotonic timestamps, missing `workflow.started`, multiple terminal events, and events after terminal completion.
- **Driver comparison substrate proof.** `compareDrivers` now carries analyst findings through the canonical campaign path and includes GSM8K/AppWorld driver backtest examples.

### Fixed

- **Publish skew guard.** PyPI publishing depends on successful npm publishing, and the npm publish job now checks registry authentication and `@tangle-network` package access before building or attempting a publish.

---

## [0.72.2] — 2026-06-01 — workflow driver promotion gates

### Added

- **`decideWorkflowDriverPromotion` in `/workflow`.** Compares a dynamic workflow driver against the reviewer-loop baseline using paired heldout `RunRecord`s keyed by `scenarioId::seed`, then fails closed on missing pairs, too few pairs, insufficient lift, or candidate cost ceilings.
- **Explicit workflow comparison axis.** `expectedScenarioIds` defines the promotion gate's comparison set so unrelated scenarios cannot skew the lift or confidence interval.

### Fixed

- **No seed-only workflow pairing.** Promotion records without `scenarioId` are rejected instead of being paired by seed alone.

---

## [0.72.1] — 2026-06-01 — workflow execution summaries for dynamic drivers

### Added

- **`summarizeWorkflowExecution` in `/workflow`.** Builds the canonical rich projection from a workflow trace: event-kind counts, phase order, agent and loop delegate summaries, verifier/analyst/reviewer checkpoint outputs, cost, tokens, and failure status.
- **Checkpoint output extraction.** Verifier, analyst, and reviewer traces preserve the returned output through `trace.checkpointOutput`, with `trace.output` accepted for compatibility.

### Fixed

- **npm/PyPI version lock.** The Python RPC package version is bumped back into lockstep with the npm package so the publish workflow can release both artifacts from one tag.

## [0.72.0] — 2026-05-31 — cost axis prices unpriced-at-source models (every run carries a real, labeled cost)

A live tax-agent full-loop run (real sandbox, `deepseek-v4-pro`, real tokens) exposed the second root of the cost-ledger split: the sandbox reported `totalCostUsd: 0` despite `17537` input / `622` output tokens — not a stub, not a mis-wired ledger, but a model the **source** can't rate. The cost / Pareto / `tokens_per_dollar` axes blanked even though the substrate's pricing table prices `deepseek` correctly; the table was simply never consulted on the matrix cost projection. A $0 cost on a run that burned real tokens reads as "free," which is the more misleading state.

### Fixed

- **`runProfileMatrix` prices measured tokens when the source reports $0.** Cost precedence is now explicit: **source-billed > token-estimated > none**. When `cell.costUsd === 0` and real output tokens flowed and the model is priced (`isModelPriced`), `buildRunRecord` sets the cost from `estimateCost(in, out, model)` (real published rate × real tokens) and stamps `raw.cost_estimated = 1`. A billed cost is never overridden; a model the table also can't rate stays $0 (no fabrication). The estimate flows into `record.costUsd`, so `byProfile.totalCostUsd`, `integrity.totalCostUsd`, and `tokens_per_dollar` / `cost_per_quality` all populate.
- **Every cost surface in the matrix result agrees.** The embedded `campaigns[id].aggregates.totalCostUsd` is reconciled to the priced total instead of runCampaign's raw `ctx.cost` ledger (which only sees the source's $0). No more two-`totalCostUsd`-that-disagree in one result.
- **Honest integrity diagnosis.** `summarizeBackendIntegrity`'s uncosted-records message now names **both** roots — mis-wired ledger OR unpriced-at-source model — and points at `estimateCost` for the latter, instead of asserting the ledger is broken.

Live proof: the same tax case that recorded `$0` now records **`$0.0059453`** (`17537 × 0.0003/1k + 622 × 0.0011/1k`, exact), `cost_estimated: 1`, `uncostedRecords: 0`, verdict `real`. Generalizes to every consumer of `runProfileMatrix`. New regression tests: priced-when-source-zero, billed-takes-precedence, truly-unpriced-stays-$0, campaign-aggregate-reconciled. Full suite (1663) green.

## [0.71.0] — 2026-05-31 — corpus-by-default + multi-dimensional capture (datasets as eval exhaust)

Every matrix run now emits a multi-dimensional, dataset-able record with no side-channel — the groundwork for "datasets gathered for free by running evals."

### Added

- **Multi-dim guardrail projection in `buildRunRecord`.** Each `RunRecord.outcome.raw` carries `cost_usd`, `tokens_input` / `tokens_output` (+ `tokens_cached` when present), `latency_ms`, and the guarded ratios `tokens_per_dollar` / `cost_per_quality`. RAW-ONLY — the composite stays the judge objective (anti-Goodhart); these are tracked + dashboarded + carried into datasets, never optimized.
- **Corpus-by-default via `corpusText`.** An optional `corpusText(artifact, scenario) => {prompt, completion}` stamps the trajectory text onto each record (the `CorpusRecord` shape), so a run is dataset-able with no side-channel. Fail-soft: a throwing extractor omits the text and keeps the graded record.
- **`appendToCorpus` / `readCorpus` / `buildDatasetFromCorpus`** (`src/rl/corpus.ts`) — append-only JSONL corpus (deduped by `runId`), with score/split filtering into a train/holdout dataset.

`buildRunRecord` is generic over `<TScenario, TArtifact>`; a `scenarioById` map threads each scenario into the projection.

## [0.70.0] — 2026-05-31 — error-grounded reflection (the driver targets real failures, not blind rewrites)

Adversarial verification on TWO domains (legal + tax, two worker models) found the same root cause: the gepaDriver's candidates **regressed** the baseline, so the gate correctly held — but nothing improved. The driver was reflecting on per-scenario *scores* only; the judge's `notes` (the "why it failed") were computed but **dropped** before the reflection. So it proposed generic rewrites a capable model already knows, which distract rather than help.

### Fixed

- **Judge `notes` now reach the reflective driver.** `campaignBreakdown` collects each scenario's judge `notes` (deduped) into `scenarios[].notes`; `GenerationCandidate.scenarios` + `CampaignBreakdown.scenarios` carry it; `gepaDriver`'s `buildEvidence` surfaces it as `TrialTrace.failureNote`; `buildReflectionPrompt` renders a **"Why it scored low"** block per bottom trial. The optimizer now grounds its next edit on the actual failure pattern.
- **Anti-overfit by contract + by construction.** The `notes` are documented as GENERALIZABLE failure patterns (which checks/lines/dimensions failed, and how) — NOT case-specific ground truth; leaking expected answers would be memorization. And the held-out gate is the structural backstop: a candidate that overfits train cannot clear the paired-bootstrap CI on cases the driver never saw.

Generic — any agent benefits by having its judge emit informative `notes`. 3 new tests (notes surfaced + deduped + rendered into the reflection); full suite (1645) green.

## [0.69.0] — 2026-05-30 — strong generic baseline roles (engineer / researcher / generalist)

The structured profile (0.68.0) had a hollow top zone — `baselineProfile` took an arbitrary `role` string. Products are file-producing, tool-using agents living in a sandbox, but nothing gave them a strong operator foundation. This adds three generically-useful, verification-first baseline roles distilled from agent-runtime's `coderProfile` doctrine.

### Added (`profile.*`)

- **`engineerRole`** — a senior principal / 10x-IC sandbox operator: produce the real artifact then verify it; smallest correct change; **run the checks and fix the root cause — never weaken a test or hide an error**; inspect external-boundary outcomes; "done" = produced AND verified.
- **`researcherRole`** — read the real sources, cite every material claim, mark inference vs. verified, never fabricate a source/quote/number.
- **`generalistRole`** — strong default: do over describe, ground claims, verify before done, ask only on genuinely user-owned choices.
- `BASELINE_ROLES` (keyed `engineer|researcher|generalist`) + `baselineProfileFromRole(role, overrides?)` — pick a foundation, override the environment to describe THIS product's sandbox, then layer domain via `prodProfile`.

**Layering discipline:** these are domain-AGNOSTIC and verification-first. Domain strength (legal M&A persona, tax-calc rigor) stays in the **product repo** and composes on top via `domain[]`; it is lifted into the substrate only once ≥2 products genuinely reuse it. 3 new tests assert the roles are distinct, verification-first, and carry no product-domain words. Full suite (1642) green.

## [0.68.0] — 2026-05-30 — structured AgentProfile (the self-improvement surface stops being an opaque blob)

The optimizable surface was an opaque string addendum, so the loop could only mutate (and the dashboard only diff) an unstructured blob — you couldn't see *what kind* of improvement a candidate made. This adds a **sectioned `AgentProfile`** primitive (mirrored on Harvey LAB's system-prompt structure) so the surface has named, separately-addressable zones the loop targets one at a time.

### Added

- **`profile` namespace** (`import { profile } from '@tangle-network/agent-eval'`):
  - `AgentProfile { role, environment, toolConventions, skills: ProfileSkill[], domain: AgentProfileSection[] }` — the structured surface. `environment` is a first-class section (the sandbox contract: workspace root, read-only documents, output dir, skills dir), matching how an agentic harness actually addresses its sandbox.
  - `renderProfile(p)` emits the system prompt in fixed order: role → `## Environment` → `## Tool conventions` → `## Skills` → `## Domain guidance`.
  - `baselineProfile` / `prodProfile(baseline, shipped)` — baseline = empty domain + stock skills; prod = baseline + gate-certified domain sections.
  - `applyDomainPatch(p, sectionId, body)` — **section-scoped** edit so the improvement loop optimizes ONE evolvable section, not the whole blob; `profileToSurface(p)` bridges to the existing string `MutableSurface`.
- Namespaced as `profile.*` to avoid clashing with the benchmark-cell `AgentProfile` already exported from `./agent-profile`.

Additive — does not touch `runImprovementLoop` or the string surface. 15 tests (zone order; only evolvable sections change hash under `applyDomainPatch`; baseline vs prod differ only in domain/skills; Environment present + non-empty). Full suite (1639) green. First consumers: the TaxCalcBench + Harvey LAB benchmark adapters (tax-agent / legal-agent) that score our agent's profile against public leaderboards.

## [0.67.0] — 2026-05-30 — the promotion gate is statistically trustworthy (no more shipping noise)

An adversarial review of a real "ship +4.0 lift" decision found it was a **triple false positive**: the driver's candidate lost on train, so the winner was the baseline (empty diff); the loop re-scored the baseline against ITSELF on the holdout and read run-to-run model noise (91 vs 95) as a "+4 lift"; and a point-estimate gate (`delta >= 0.03` on a 0-100 scale, `reps:1`) shipped it — while the reward-hacking gate was blind to a −30 regression on a safety dimension hiding under the +4 net. The promotion gate could not tell a real improvement from noise or from a Goodhart trade.

### Fixed / Added

- **No-op guard** (`runImprovementLoop`) — when the winner is byte-identical to the baseline (no candidate beat the training baseline, empty diff), the loop now forces `hold` and skips the meaningless baseline-vs-itself holdout pass, instead of shipping the noise delta.
- **Statistical held-out gate** — `defaultProductionGate`'s held-out check is now a **paired bootstrap CI**, not a point estimate. It pairs candidate vs baseline holdout cells by **full `cellId` (`scenario:rep`)** — never averaging reps away — and ships only when the CI lower bound clears `deltaThreshold` (default 0 ⇒ confidently positive). Below `minProductiveRuns` (default 3) paired observations it HOLDS with `few_runs` rather than reading a degenerate interval. (New module `src/campaign/gates/statistical-heldout.ts`; reuses `pairedBootstrap` from `src/statistics/`.)
- **Per-dimension regression guard (anti-Goodhart)** — `criticalDimensions` + `regressionTolerance` on `DefaultProductionGateOptions`. The gate HOLDS if any guarded dimension's paired-delta CI lower bound falls below −tolerance, even when the net composite rose. Tolerance auto-scales (0.05 on [0,1], 5 on 0-100) so a default expressed for one scale isn't a silent no-op on the other.
- **Exports** `pairHoldout`, `heldoutSignificance`, `dimensionRegressions`, `detectScale` from `/campaign`.

This collapses the duplicated gate tech-debt (a rigorous `src/held-out-gate.ts` existed but the loop wired the weak adapter) onto the shared `pairedBootstrap` statistics. 12 new regression tests, including the exact noisy-same-mean false positive and the composite-up/dimension-down Goodhart trade. Full suite (1624) green. The remaining path to a *proven* self-improvement (headroom corpus + Goodhart-resistant measurement, driver effectiveness, inter-cycle compounding) is tracked separately.

## [0.66.0] — 2026-05-30 — the improvement loop can no longer hang silently or ingest to the wrong URL

### Fixed

- **`runCampaign` per-cell dispatch deadline (`dispatchTimeoutMs`).** A dispatch that neither resolves nor rejects — a stalled model request, an exhausted runtime resource, a stream that never closes — used to hang the cell, and with it the lane, the campaign, `runImprovementLoop`, and the CI job above them, **forever, with no diagnostic**. The cell now races its dispatch against the deadline; on timeout it aborts the cell's `ctx.signal` and records a LOUD error (`dispatch exceeded <N>ms`) while the campaign proceeds. `undefined`/`0` = unbounded (legacy).
- **`runImprovementLoop` fails loud on an empty holdout.** When every holdout dispatch or judge errored, the gate read both means as 0, computed delta 0, and silently **"held" on garbage** — indistinguishable from a real no-lift result, masking upstream crashes (e.g. a consumer scorer that threw on a malformed scenario). The loop now throws a diagnostic error naming the first underlying failure instead of emitting a verdict over zero scorable cells. It also applies a default per-cell deadline (`DEFAULT_DISPATCH_TIMEOUT_MS`, 10 min, overridable) to every campaign it runs.
- **Hosted ingest URL normalization.** The client appends the versioned `/v1/ingest/...` path itself, but callers (and the client's own prior doc) routinely pass the versioned base `https://host/v1` — producing `/v1/v1/ingest/...` → **404, silently dropping every event**. `post()` now strips a trailing `/v1` (and slashes) from the endpoint so both `https://host` and `https://host/v1` resolve correctly; the doc now shows the bare host.

### Why it matters

These three were a single failure chain in production: a consumer's judge threw on a subset of scenarios → the holdout produced no scorable cells → the loop hung instead of failing loud → no decision, no provenance — and even when it did complete, the activated ingest env (`…/v1`) 404'd. The loop now either completes with real data or fails loud, and its provenance lands.

## [0.65.0] — 2026-05-30 — `emitLoopProvenance` ships the eval-run event too (full dashboard visibility)

### Fixed

- **`emitLoopProvenance({ hostedClient })` now ships BOTH the eval-run event AND the trace spans** to the hosted collector. It previously shipped only `ingestTraces(spans)` — so a wired product's run never appeared in the Intelligence dashboard's run list (which keys on `/v1/ingest/eval-runs`); only the trace drill-down received data. It now builds an `EvalRunEvent` (baseline + winner held-out snapshots, gate decision, held-out lift, cost, duration) from the loop args + record and POSTs it alongside the spans. Both legs stay best-effort (an offline collector is logged, never thrown; the durable on-disk artifact remains the source of truth). With this, a product wiring ingest via `hostedClientFromEnv()` (0.64.0) gets the full run — list + drill-down — from one `hostedClient` pass.

## [0.64.0] — 2026-05-30 — `hostedClientFromEnv()` — one-call ingest wiring for the fleet

### Added

- **`hostedClientFromEnv(overrides?)`** (`/hosted`) — the canonical, fail-soft way to wire a product's eval-run + trace provenance to the Intelligence dashboard. Reads `TANGLE_INGEST_URL` → `TANGLE_ORCHESTRATOR_URL` (endpoint), `TANGLE_INGEST_API_KEY` → `TANGLE_API_KEY` (key), `TANGLE_TENANT_ID` (tenant); returns a `HostedClient` or **`undefined`** when any is missing — so a product wires the ship call unconditionally (`emitLoopProvenance({ hostedClient })` / `selfImprove({ hostedTenant })`) and it stays a no-op until the env is set. Strips a trailing slash; `overrides` (e.g. a fixed per-product `tenantId` label) win over env. Replaces the per-product `resolveHostedClient()` copies with one substrate helper.

---

## [0.63.0] — 2026-05-30 — the full optimizer drivers: GEPA Pareto + SkillOpt + a head-to-head lift benchmark

Closes the optimizer-completeness gap (#101/#100). `gepaDriver` was reflection-only; the SOTA SkillOpt technique was roadmapped but unbuilt; and there was no head-to-head benchmark, so optimizer quality was measurement-invisible — a simplified driver could ship unnoticed. This release ships both drivers in full and the forcing function that keeps them honest.

### Added

- **GEPA Pareto frontier + combine-complementary-lessons (#101).** `runOptimization` now accumulates every scored surface as a per-scenario objective vector and recomputes the non-dominated set before each generation, handing it to the driver as `ctx.paretoParents` (new `ParetoParent` type). A surface uniquely best on one hard scenario survives even when its mean composite is lower. `gepaDriver` spends one population slot merging the frontier parents' complementary strengths (toggle via `combineParents`, default on; fires only when the frontier has >1 member). `RunOptimizationResult.paretoFrontier` exposes the final frontier. Dominance is computed by the package-canonical `paretoFrontier` (`src/pareto.ts`) — the parallel the campaign Pareto module fork has been deleted (one dominance implementation).
- **SkillOpt patch-mode driver + `runSkillOpt` preset (#100)** (Microsoft, arXiv:2605.23904). `skillOptDriver` proposes BOUNDED add/delete/replace patches to one skill document (`applySkillPatch`, `SkillPatch`); `runSkillOpt` is the held-out-gated epoch hill-climb: reflect on TRAIN weaknesses → propose ≤ `editBudget` ops → score on the held-out split → ACCEPT only on STRICT held-out improvement, else buffer the rejected edit; with edit-budget annealing (the "textual learning rate") and a slow-update meta note. The held-out composite is monotonically non-decreasing by construction — a regression can never ship. Proposals reflect on train evidence only (no held-out leakage).
- **`compareDrivers` head-to-head lift benchmark (the forcing function).** Runs N optimizer entries on ONE corpus, scores the baseline + every promoted surface UNIFORMLY on the same held-out scenarios, and reports per-driver lift + paired-bootstrap CI + pairwise "which driver wins" CIs, ranked (cost breaks a lift tie). Ships `gepaReflectionEntry` / `gepaParetoEntry` / `skillOptEntry` to wire the real optimizers. Optimizer quality is now a number with a confidence interval — a driver regression turns a build red instead of going invisible.
- **`campaignMeanComposite` / `campaignBreakdown`** (`score-utils`) — the one definition of "composite of a campaign" + per-scenario/dimension breakdown, now shared by `runOptimization`, `runSkillOpt`, and `compareDrivers` (extracted from `runOptimization`'s private copies).

### Changed

- `gepaDriver`'s docstring + new `combineParents`/`combineMaxParents` options reflect the now-complete GEPA mapping (reflection + Pareto + combine).

---

## [0.62.0] — 2026-05-30 — eval↔runtime boundary hardening (honest cost meter + per-cell stub guard)

From the agent-eval ↔ agent-runtime boundary critique. Builds on `runProfileMatrix` (0.61.0).

### Fixed

- **`CampaignCostMeter` docstring no longer lies.** It claimed "Substrate auto-tracks LLM costs via the cost-ledger backend hooks" — false (the meter mutates only on explicit `observe`/`observeTokens`), and it contradicted `observeTokens`' own doc. That doc was the root cause of consumers skipping `observeTokens`, getting `{0,0}` stub cells, and building `RunRecord`s on a side-channel. The doc now states plainly: nothing is captured automatically; the dispatch MUST report.

### Added

- **`runCampaign({ expectUsage })`** — per-cell stub guard, the early/fine-grained sibling of batch `assertRealBackend`. A cell that produced an artifact but reported `costUsd === 0` AND zero tokens is a stub. Modes: `'warn'` (default, non-breaking), `'assert'` (throw `BackendIntegrityError` on the first stub cell), `'off'` (replay/offline). Errored/skipped cells and deterministic judge-only runs are not flagged.

### Changed

- **`CampaignTokenUsage` is now `type CampaignTokenUsage = RunTokenUsage`** (one source of truth; a field added to `RunTokenUsage` is a compile error here, not silent drift across the three hand-synced copies the audit found).
- **multishot aliases sandbox's `AgentProfile` → `SandboxAgentProfile`** so it no longer collides with the eval-harness `AgentProfile` the root exports.

### Boundary

- **`tests/boundary-integrity.test.ts`** — mechanically enforces the zero-upward-dependency rule (agent-eval must never import agent-runtime/agent-knowledge). The CLAUDE.md rule was prose-only; it is now a red build.

### Notes

Pure additive/doc surface (`expectUsage` defaults to non-breaking `'warn'`). Full suite 1538/1538 green. Consumes-side: agent-runtime `loopDispatch` (0.32.0) turns the whole seam into one un-mis-wireable call.

---

## [0.61.0] — 2026-05-30 — `runProfileMatrix` (profile × scenario × persona matrix with integrity by construction)

### Added

- **`runProfileMatrix({ profiles, scenarios, dispatch, judges, reps, integrity, personaOf })`** (`@tangle-network/agent-eval/campaign`) — the keystone that lets a consumer express a multi-profile × scenario/persona eval as **one** call instead of a hand-rolled `eval:*` script. Fans `profiles` over the scenario/persona corpus, runs `runCampaign` per profile, maps every cell to a validated `RunRecord` carrying real `tokenUsage`, and runs **`assertRealBackend` by construction**. Returns `{ records, byProfile, byScenario, byPersona, integrity, campaigns }`.
- **`ProfileMatrixError`** — thrown at preflight (before any LLM spend) when a profile's model lacks a snapshot version or the lists are empty.

### Fixed / closed gap

- **Token usage captured by `runCampaign`** — `CampaignCostMeter` gains `observeTokens()`/`tokens()` and `CampaignCellResult` gains `tokenUsage`, so the integrity guards can run on a `CampaignResult` (they key on `tokenUsage`). Closes the gap for **every** campaign consumer.

### Notes

7 new tests; the keystone is the **stub→throws** regression. Full suite 1527/1527 green at release.

---

## [0.53.0] — 2026-05-27 — prior-period comparison ("did my last change help?")

### Added

- **`analyzeRuns({ runs, baselineRuns?, baselineLabel? })`** — when `baselineRuns` is provided, `InsightReport` gains a `priorPeriodComparison` block. Two-sample Welch comparison (unpaired — the two windows do NOT need to share scenarios) on: composite score, cost, duration, token usage, and every judge dimension present in both windows.
- **`PriorPeriodComparison` + `MetricDelta` types** — per-metric `current`, `baseline`, `delta`, Welch 95% CI, p-value, Cohen's d, `baselineN`/`currentN`, and `significant` boolean (p < 0.05 AND |d| ≥ 0.2 — conjunction prevents large-effect-but-noisy and significant-but-tiny from triggering).
- **`regressedMetrics` + `improvedMetrics` lists** — direction-aware (cost/duration are lower-is-better; composite/dimensions are higher-is-better). Drives the recommendations engine.
- **New recommendations** — `critical/investigate` fires per regressed metric with the full statistical detail in the rationale (`Welch CI95 = [..], p=.., Cohen's d=..`). `low/ship` fires per improved metric so consumers see what to celebrate without noise.

### Why this matters

"Did my last change help?" is the conversion question for every observability prospect. LangSmith / Braintrust / Phoenix ship scorecards without paired-CI deltas. Hermes has no comparison at all. Our `priorPeriodComparison` answers the question with a falsifiable, statistically-rigorous delta. The block lands in the existing `InsightReport` so every consumer of `analyzeRuns` picks it up automatically.

### Architectural context

Part of the self-improvement-protocol design (the self-improvement protocol design). This is 0.53.0 of the roadmap that ends at 1.0.0 (profile-versioning + composite driver) and 1.1.0 (empirical-proof publication).

### Notes

Pure additive surface. `priorPeriodComparison?` is optional; existing consumers untouched. 10 new tests under `tests/prior-period-comparison.test.ts` cover: no-comparison-when-omitted, significant improvement, significant regression, direction-awareness for cost/duration, noise rejection, per-dimension comparison, empty windows, CI bracket-the-truth, both recommendation types. Full suite 1454/1454 green.

---

## [0.52.0] — 2026-05-27 — honest drivers + profile-versioning architecture

### Honest correction

After cloning and reading the actual SkillOpt source (microsoft/SkillOpt) and the GEPA paper (Agrawal et al., arXiv:2507.19457), 0.51.0's `skillOptDriver` was **not** SkillOpt — it was `gepaDriver` + 2 post-parse rejection rules. 0.52.0 closes that integrity gap. Greenfield in-place collapse; no V2.

### Changed (breaking)

- **`skillOptDriver` removed.** Its only substantive behavior (section preservation + sentence-edit-count cap) moves into `gepaDriver` as opt-in `constraints`. The `skillOptDriver` name is reserved for when we ship the real 6-stage patch-mode pipeline (tracked as task #100, blocked on profile-versioning).
- **`gepaDriver` gains `constraints?: { preserveSections?, maxSentenceEdits? }`**. When `preserveSections: []`, the driver auto-detects current H2 headings and rejects candidates that drop or rename them. When `maxSentenceEdits: N`, candidates whose sentence-level edit count vs the parent exceeds `N * 2` are rejected. Both inspired by SkillOpt's edit-budget-as-textual-learning-rate principle.
- **`gepaDriver` docstring updated** to be honest about Pareto: today the driver implements GEPA's *reflection* primitive but not the Pareto frontier or combine-complementary-lessons step. Tracked as task #101.

### Added

- **the driver honesty spec** — primary-source comparison vs GEPA and SkillOpt. Quotes the actual source. Names 13 deviations between 0.51.0's `skillOptDriver` and the real SkillOpt pipeline.
- **the Hermes self-improvement audit** — corrected audit after cloning NousResearch/hermes-agent. Hermes has two loops, not one: the 7-day curator (housekeeping) AND a per-turn `background_review` fork that uses **user corrective feedback as a first-class skill-update signal** ("stop doing X", "you always do Y"). Signal source we don't capture today.
- **the profile-versioning spec** — architecture for the offline/online drift problem. Symmetric-fork framing (both writers are peers, neither is the authority). `AgentProfileVersion` content-hashing, `ProfileDiff` patch/replace types, 4-way `DriftGateDecision` (ship-substrate / ship-harness / merge / inconclusive), opt-in `driftPolicy` (ignore / reject-on-drift / benchmark-branches), four conflict-resolution cases including semantic-duplication detection. Phase 0 forcing-function experiment specified.

### Where we beat the prior art (now named explicitly)

Our `defaultProductionGate` uses paired bootstrap CI + Cohen's d + MDE + p-value. **SkillOpt's gate is a literal `cand_hard > current_score`** (verified at `skillopt/evaluation/gate.py:38`). **Hermes has no gate** — the forked review agent decides. We are statistically stricter than both.

### Notes

`gepaDriver({ constraints })` covers every use case the deleted `skillOptDriver` covered. The single `skillOptDriver` test file was removed; 13 new tests under the GEPA driver constraints test cover the absorbed behavior + the unconstrained baseline behavior. Full suite 1444 / 1444 green.

---

## [0.51.0] — 2026-05-27 — skillOptDriver (SkillOpt methodology as a substrate driver) — SUPERSEDED BY 0.52.0

⚠️ 0.51.0 named a driver `skillOptDriver` after Microsoft's SkillOpt methodology but did not implement it (it was `gepaDriver` + 2 post-parse rules). The honest replacement landed in 0.52.0; this entry is preserved for changelog continuity.

### Added

- **`skillOptDriver`** in `/campaign`. A section-aware, bounded-edit `ImprovementDriver` for structured natural-language procedures (SKILL.md files, runbooks, sectioned system prompts, judge rubrics with dimensions). Implements the SkillOpt methodology (Microsoft, 2026): treat the skill document as a trainable optimization target, train the procedure not the weights, constrain each generation to ≤N targeted edits to prevent useful-rule overwrites.
  - **Edit-budget enforcement** — candidates that exceed `editBudget * 2` sentence-level diffs vs baseline are rejected at parse time. SkillOpt's "edit budget functions as a textual learning rate."
  - **Section preservation** — H2 headings (or an explicit `preserveSections` allowlist) MUST appear unchanged in every candidate. Candidates that delete or rename sections are rejected.
  - **Surface-typed** — throws on non-string surfaces; agent-runtime's `improvementDriver` handles code-tier.
- `extractH2Sections(text)` + `countSentenceEdits(a, b)` exported as named helpers for consumers writing custom drivers with similar invariants.

### Scope (honest)

This is **batch SkillOpt** — one LLM call per generation produces all N candidates with the budget enforced as a prompt instruction + post-parse rejection. **Per-edit iteration** (propose 1 edit → validate → accept-or-reject → propose next) is a future 0.52.0 enhancement that needs a new `IncrementalImprovementDriver` interface; the substrate's current batch `ImprovementDriver` can run SkillOpt-style behavior with `populationSize=1` + `maxGenerations=N`, but a single driver invocation can't iterate per-edit yet. Tracked.

### Notes

Selectable alongside `gepaDriver` and `evolutionaryDriver`. Use when the surface IS a structured doc; use `gepaDriver` when the surface is unstructured prose.

---

## [0.50.2] — 2026-05-27 — actionability fixes from real-data dogfood

### Added

- **`ScalarDistribution.tailRuns?: Array<{runId, score}>`** — populated for the composite distribution. The report now names the 5 worst runs a customer should inspect first, instead of telling them to "investigate the lower tail" anonymously.
- **`InsightReport.costQuality.degraded?: {cost?, pareto?}`** — explicit per-axis degradation reasons when `costUsd` is all zero (cost axis carries no signal) or only a single candidate appears (Pareto collapses to a single point). Replaces the prior silent emission of meaningless single-point Pareto figures.
- **Composite-distribution recommendations.** When `composite.mean < 0.3`, the report emits a `critical/investigate` recommendation with the worst-5 runIds enumerated in the detail. Between 0.3 and 0.5, a `high/investigate` recommendation with the worst-3. Closes the gap where `recommendations: []` was being emitted for completely broken corpora.
- **Missing-judges flag.** When `judges` is empty across the corpus, the report emits a `medium/expand-corpus` recommendation pointing at `outcome.judgeScores.perJudge` enrichment. Before, the customer had no signal that per-dimension / calibration was unavailable because of input shape, not substrate failure.

### Fixed

- `analyzeRuns()` on the legal-agent canonical run (n=36, mean composite = 0.002) now emits actionable recommendations naming specific failing scenarios; previously it returned `recommendations: []` for a fully-broken agent.

### Notes

The four behavior changes are additive — fields are optional, no existing field shape changed. Dogfood-driven: surfaced by running `analyzeRuns()` against three real consumer datasets (legal-agent, agent-builder, gtm-agent golden run) and observing where the report was silent when it should have been loud.

---

## [0.50.1] — 2026-05-27 — docs + examples

### Added

- `README.md` rewritten as a top-tier OSS landing page: table of contents, decision-packet output sample (annotated JSON), comparison matrix vs LangSmith / Braintrust / Phoenix, three customer journey cards.
- `examples/selfimprove-quickstart/` — minimal closed-loop example with annotated stdout.
- `examples/customer-feedback-loop/` — Customer A journey: multi-rater approve/reject corpus → `fromFeedbackTable` → `analyzeRuns`.
- `examples/customer-otel-traces/` — Customer B journey: OTel spans → `fromOtelSpans` → `analyzeRuns`.
- `docs/insight-report.md` — annotated walkthrough of every section of the decision packet.
- `docs/customer-journeys.md` — three end-to-end journeys with code + expected output.

### Changed

- `docs/concepts.md` — updated mental model for the three top-level entries (`selfImprove`, `analyzeRuns`, intake adapters) and the layering rule.

### Notes

Docs-only patch. No code changes, no behavior changes, no API surface changes vs 0.50.0.

---

## [0.50.0] — 2026-05-27 — the decision packet

### Added

- **`analyzeRuns({ runs, ... }): InsightReport`** in `/contract`. Composes the substrate's statistical / calibration / clustering / Pareto primitives into one rigor packet. Sections populate based on what the input supports: distributional summary always, lift when baseline+candidate are present, judges when run records carry `judgeScores`, inter-rater agreement when `raterScores` are supplied, failure clusters when an `AnalystRegistry` is wired, contamination when canaries are passed, outcome correlation when a downstream signal is supplied.
- **`InsightReport`** canonical decision-packet shape; reused by `selfImprove()` and emitted on the hosted wire as `EvalRunEvent.insightReport?`.
- **Intake adapters** in `/contract`:
  - `fromFeedbackTable({ ratings })` — multi-rater corpus → `RunRecord[] + raterScores`.
  - `fromOtelSpans({ spans })` — OpenTelemetry spans → `RunRecord[]`, grouped by `tangle.runId` or `traceId`.
- **`SelfImproveResult.insight: InsightReport`** — `selfImprove()` now returns the full decision packet alongside the existing ship/hold verdict.

### Changed

- `selfImprove()` internally calls `analyzeRuns()` on baseline + winner cells; consumers reading `.lift` continue to work unchanged, while `.insight.lift` now carries CI95 + p-value + Cohen's d + MDE + required-n.

### Test coverage

1427 / 1427 passing; 11 new integration tests covering lift detection paths, outcome correlation + linear reward model, canary contamination, multi-rater journey end-to-end, OTel journey end-to-end, recommendations shape, JSON-serialisability.

---

## [0.49.0] — 2026-05-27 — audit-fix sweep

### Added

- the OTel-to-hosted bridge module — generic OTel→hosted bridge (`createOtelBridge` / `OtelBridge` / `OtelBridgeOptions`). Stringifies array-valued attributes instead of dropping them.
- the contract diff module — `keyForCell` uses `JSON.stringify([scenarioId, rep])` (no separator collisions); `Number.isFinite` coercion on dimension deltas (no NaN propagating to dashboards).
- `examples/hosted-ingest-server/server.ts` — `REFERENCE_RECEIVER_START=1|0` env var as the primary start signal; idempotency cache prunes on read with the wire-spec 24h TTL.

### Changed

- Python `TraceSpanEventOuter` exposes `tangle.*` pivots via field aliases (`tangle_run_id`, etc.) and round-trips through `model_dump(by_alias=True)`.
- Python `_WireModel` emits a `UserWarning` when an extra field is the snake_case shadow of a declared camelCase field (cross-language drift guard).

### Removed

- the traceai adapter — replaced by the OTel-to-hosted bridge module. No back-compat shim.

---

## [0.48.0] — 2026-05-27 — substrate↔runtime layering fix + diffRuns + Python hosted parity

### Added

- `src/verdict.ts` — `DefaultVerdict` substrate primitive (moved DOWN from agent-runtime).
- the contract diff module — `diffRuns` / `diffGenerations` / `diffRunBaselineToWinner` for v3-vs-v4 dashboard rendering, CI reporting, and any consumer comparing improvement-loop output.
- the traceai adapter — OTel→hosted bridge (renamed to `otel.ts` in 0.49.0).
- `tests/hosted-roundtrip.test.ts` — proves wire-format binary compat between client and reference receiver.
- Python `HostedClient` (`clients/python/src/agent_eval_rpc/hosted.py`) — TS↔Python wire-format parity with bearer auth, idempotency, and exponential backoff on 5xx/408/429.
- `CLAUDE.md` repo-layering rule: agent-eval is the substrate; agent-runtime + agent-knowledge depend on it; the reverse is forbidden.

### Changed

- `src/campaign/gates/default-production-gate.ts` — `RunRecord` import from local `../../run-record` (was reaching up into agent-runtime).
- `src/matrix/types.ts` — `DefaultVerdict` import from `../verdict` (was reaching up into agent-runtime).

### Removed

- `@tangle-network/agent-runtime` from `peerDependencies`, `devDependencies`, and `pnpm.minimumReleaseAgeExclude` (no upward deps from substrate).

---

## [0.47.0] — 2026-05-26 — Phase D hosted-tier substrate

### Added

- `src/hosted/` — wire-format types frozen at `HOSTED_WIRE_VERSION = '2026-05-26.v1'`, `createHostedClient` with bearer auth + idempotency + bounded retries.
- `examples/hosted-ingest-server/` — reference receiver implementing the spec.
- `docs/hosted-ingest-spec.md` — semver-locked wire spec.
- `selfImprove({ hostedTenant })` — opt-in hosted ingest; failures logged, never fail the loop.

---

## [0.46.0] — `selfImprove()` LAND-tier helper

`selfImprove({ scenarios, dispatch, judges, baselineSurface })` shipped in `/contract` as the one-shot wrapper around `runImprovementLoop`.

---

## [0.45.0] — distributed campaigns

`/adapters/http` with `httpDispatch` + `runDispatchServer`; `cellPlacement` on `RunCampaignOptions` for cross-region fan-out.

---

## [0.44.0] — `/adapters/langchain`

LangChain runnable → `Dispatch` adapter.

---

## [0.43.0] — edge-friendly storage

`inMemoryCampaignStorage()` for Cloudflare Workers / edge / test environments.

---

## [0.42.0] — GEPA driver + legacy deletion

### Added

- `gepaDriver` reflective LLM mutation driver.
- `campaignToRunRecords` adapter.

### Removed

- `runMultiShotOptimization` (top-level trajectory-optimizer) — replaced by `runImprovementLoop` + `gepaDriver` composition. The `/multishot` subpath (N-shot persona matrix) is unrelated and remains.

---

## 0.34.0 — 2026-05-23

### Eval evolution-tracking — first-class `AgentProfile` + per-cell scorecard

The headline shift: a feature PR's eval can now answer the question a single
run cannot — *did this change regress persona P on profile F, even while the
aggregate improved?*

- **`AgentProfile` + `agentProfileHash`** — the harness's unit of variation.
  Model lives inside the profile (skill/tool order doesn't matter; the `id`
  label is excluded from identity), so "same model, different skills" is two
  profiles. (#78)
- **Append-only JSONL scorecard** keyed `(scenarioId, profileHash)` —
  `recordRuns` / `recordRunsToScorecard` / `loadScorecard`. Idempotent
  appends on `eventId` so concurrent campaign runs cannot clobber. (#78)
- **`diffScorecard`** — per-cell verdict (`improved` / `regressed` / `flat` /
  `new`) using Cohen's d + Welch's t-test; the keystone CI guard is
  `diff.cells.filter(c => c.verdict === 'regressed')`. `formatScorecardDiff`
  renders the PR-facing report. (#78)
- **Agent profile cells** — `src/agent-profile-cell.ts` extends the profile
  contract into `RunRecord` rows and `runEvalCampaign` so every campaign row
  is keyed by `(profile, scenario, seed)` end-to-end. (#79)
- **Stats consolidation** — `pairedBootstrap`, power analysis, and the
  paired/Welch primitives now all live in `src/statistics/`. (#73)
- **LLM retry classifier unified** across `llm-client` and `judge-retry`
  via `isTransientLlmError`. (#74)
- **`pr-review-benchmark` source committed** — the module was exported from
  `index.ts` since the run-record refactor but the source files were never
  committed; CI on `main` has been red on #78/#79/#81 as a result. (#83)
- **Examples**: `scorecard/`, `held-out-gate/`, `user-simulation-driver/`. (#81)

No breaking changes — additive across the board.

## 0.33.0 — 2026-05-21

### Release — `decideNextUserTurn` in the published tarball

`0.32.0` shipped the completion oracle (`verifyCompletion`,
`extractProducedState`) but `decideNextUserTurn` — the standalone reactive
adversarial turn generator — merged after the `0.32.0` tag and never made it
into a published tarball. Consumers wiring an in-process eval loop against the
driver could import the symbol from source but not from npm.

This release publishes `main` as-is: `decideNextUserTurn`,
`DecideNextUserTurnOpts`, the completion verifier, and produced-state
extraction are all in `dist/`. No source changes — a republish that closes the
tag/npm drift.

## 0.32.0 — 2026-05-20

### Completion oracle + produced-state pathway

- `verifyCompletion(gold, state, checkCorrectness)` — the task-completion
  oracle. Two-stage per requirement: structural match against produced state,
  then an injected correctness check. `completionRate` / `fullyComplete` gate
  quality scoring — a fluent transcript that never produces the deliverable
  scores zero.
- `extractProducedState(events)` — normalizes a run's `RuntimeStreamEvent[]`
  into `ProducedState` { artifacts, proposals, toolCalls }.
- `createLlmCorrectnessChecker(tc)` — production `CorrectnessChecker`.
- `decideNextUserTurn(tc, opts)` — standalone reactive adversarial turn
  generator extracted from `AgentDriver`, for in-process eval loops.

## 0.31.1 — 2026-05-20

### Republish of 0.31.0 — dist drift fix

The `v0.31.0` tag's npm tarball shipped a stale `dist/` — `JudgeScoresRecord`
was missing from the built `index.d.ts` and the `recordOutcome.judgeScores`
propagation never made it into the built `index.js`, even though the source on
the tagged commit had both. Consumers that bumped to `^0.31.0` got a
typecheck failure on `RunOutcome.judgeScores` (since the type wasn't
re-exported) and a silent drop on the wire (since the campaign runner
didn't carry the field through).

Cause: a build artifact picked up by the publish workflow predated the
source merge. The retag forces a clean `pnpm build` and republish; this
patch carries no source change beyond the version bump.

Verified after this tag: the built `index.d.ts` contains `JudgeScoresRecord`,
the built `index.js` propagates `outcome.judgeScores` end-to-end via
`recordOutcome.judgeScores`, and a downstream `pnpm install
@tangle-network/agent-eval@0.31.1` types-clean against the shape
documented in 0.31.0.

## 0.31.0 — 2026-05-20

### `JudgeScoresRecord` on `RunRecord.outcome` — substrate-blessed ensemble shape

Multi-judge consumers (forge-chat in agent-builder, and four sibling
product agents on the same trajectory) compute per-judge per-dimension
scores per cell, then collapse to a single composite for the gate. The
substrate's `RunOutcome` only had a slot for the composite plus a free
`raw: Record<string, number>` bag. Consumers were either dropping the
breakdown on the floor or smuggling it through stringly-typed `raw`
keys like `judge_kimi_helpfulness` — neither survives a corpus-IRR run
(0.27.2's `corpusInterRaterAgreement` expects structured per-judge
per-dim records, not parsed strings).

This release ships the typed slot so every product agent speaks the
same shape, and the inter-rater primitives consume it without a
per-consumer adapter.

### Added

- **`JudgeScoresRecord`** (`src/run-record.ts`) — `perJudge[judgeId][dim]`
  is the canonical store; `perDimMean` and `composite` are precomputed
  projections so reporters and IRR primitives don't repeat the
  aggregation; `failedJudges?: string[]` records dead-judge ids
  explicitly (no inferring partial-failure from missing keys);
  `notes?: string` carries panel prose.
- **`RunOutcome.judgeScores?: JudgeScoresRecord`** — optional. Single-
  judge or scalar-only runs leave it unset; ensemble runs populate it.
- **`CampaignRunOutcome.judgeScores?: JudgeScoresRecord`** — runners
  return it on the per-cell outcome; `runEvalCampaign` threads it onto
  the resulting `RunRecord.outcome.judgeScores` without coercion.

### Validator extended

`validateRunRecord` validates `outcome.judgeScores` when present.
Every `perJudge[judge][dim]` and every `perDimMean[dim]` and the
`composite` must be finite numbers — the NaN-as-silent-zero bug class
banned by `CLAUDE.md` cannot pass the boundary. `failedJudges` must be
an array of non-empty strings; `notes` must be a string. Round-trip
tested in the run-record test.

### Fail-loud contract

A judge that throws lands in `failedJudges` by id, not a silent zero
in `perJudge`. The composite is computed over surviving judges only;
the partial-failure signal is preserved through to the gate.
`tests/eval-campaign.test.ts` covers the four shapes (full, partial,
missing, with notes) plus an explicit fail-loud case where one judge
throws and the run record carries `failedJudges: ['glm-5.1@...']`.

### Consumer contract

`tests/consumer-contract.test.ts` pins `JudgeScoresRecord` as a
type-level export at the root entry. The 0.30.0 surface is preserved —
the new field is additive on `RunOutcome` and the new type is a new
export, so existing consumers stay green.

## 0.29.0 — 2026-05-19

### Analyst kinds + cross-run findings context

Builds on 0.28.0's analyst registry. Ships four trace-analyst **kinds**
that emit graded findings through native Ax structured output (no more
flat-defaulted bullet lists) and a cross-run findings context the
registry can inject into prompts so each kind sees what the prior run
already surfaced.

### Added

- **`createTraceAnalystKind(spec, opts)`** (`src/analyst/kind-factory.ts`) —
  turns a `TraceAnalystKindSpec` into a registry-ready
  `Analyst<TraceAnalysisStore>`. Ax signature is
  `'question:string -> findings:json[]'`; the Zod boundary in
  `finding-signature.ts` rejects malformed rows instead of lifting them
  with default severity. Supports `versionSuffix` for optimizer-fitted
  prompts (MIPRO / GEPA / Bootstrap) and a per-row `postProcess` hook.
- **`RawAnalystFinding`** Zod schema + **`RAW_FINDING_SCHEMA_PROMPT`**
  string embedded into kind actor prompts so the model and the parser
  share one source of truth.
- **`TraceToolGroupName`** + **`buildTraceToolsForGroup`**
  (`src/analyst/tool-groups.ts`) — five named tool subsets
  (`all | discovery | discoveryAndRead | discoveryAndSearch | targeted`);
  unknown group names throw.
- **Four shipping kinds** (`src/analyst/kinds/`):
  - `FAILURE_MODE_KIND_SPEC` — clusters dataset failures into distinct
    modes (maxDepth 3, parallel 4, all tools).
  - `KNOWLEDGE_GAP_KIND_SPEC` — attributes missing/stale knowledge to
    `agent-knowledge:wiki:*`, `websearch:outdated:*`, `tool-doc:*`,
    `system-prompt:*`, `memory:*` (maxDepth 2, discoveryAndSearch).
  - `KNOWLEDGE_POISONING_KIND_SPEC` — dual-verify analyst for
    confident-but-wrong actions (maxDepth 2, all tools).
  - `IMPROVEMENT_KIND_SPEC` — converts upstream failure / gap /
    poisoning findings into concrete locus-named edits with leverage
    grades (maxDepth 3, all tools).
- **`DEFAULT_TRACE_ANALYST_KINDS`** — the four specs in canonical run
  order (failure-mode → gap → poisoning → improvement).
- **`priorFindings` on `AnalystContext`** — registry injects findings
  from a prior `AnalystRunResult` into every analyst's context, so an
  improvement-kind run can see the failure-mode findings the previous
  pass surfaced. Kinds reference prior findings via
  `evidence_uri: "finding://<id>"`.

### Deprecated

- `createTraceAnalystAdapter` (`src/analyst/adapters.ts`) — the legacy
  bullet-list lifter. Kept for one minor while consumers migrate to
  `createTraceAnalystKind`.

## 0.28.0 — 2026-05-19

### Analyst registry + findings envelope

A generic, model-agnostic orchestration layer over the existing
analyzers (`analyzeTraces`, `MultiLayerVerifier`, `RunCritic`,
`SemanticConceptJudge`, `JudgeFn`). One contract, one runner, one
persistence path. Reusable by VB operator bench, leaderboard submission
pipeline, and orchestrator on-completion reports with the same code.

### Added

- **`Analyst<TInput>`** contract + **`AnalystFinding`** envelope with
  sha-stable `finding_id` (`src/analyst/types.ts`).
- **`AnalystRegistry`** (`src/analyst/registry.ts`) — register/list/run
  with input routing by `inputKind`, per-analyst isolation, equal-split
  budget by default, per-analyst telemetry.
- **`AnalystHooks`** — `onBeforeAnalyze | onAfterAnalyze | onError |
  onComplete`. Generic seam for telemetry, cost ingestion, rotation,
  error → finding conversion.
- **`BudgetPolicy`** — `{ totalUsd, weights, allocate }`. Default
  equal-split; weighted split or custom `allocate(args)` for precision.
- **`ChatClient`** abstraction (`src/analyst/chat-client.ts`) over
  `router | sandbox-sdk | cli-bridge | direct-provider | mock` so
  analyst code is transport-agnostic; `wrapLlmClient` races the call
  against `ChatCallOpts.signal`.
- **`FindingsStore`** + **`diffFindings(prev, cur, { isMaterial })`**
  (`src/analyst/findings-store.ts`) — locked JSONL persistence + cross-run
  diff (appeared / disappeared / persisted / changed) with a pluggable
  materiality predicate (`defaultIsMaterial` exported for layering).
- Five **adapter** factories (`src/analyst/adapters.ts`) that lift
  existing primitives into the contract without re-implementing them:
  `createTraceAnalystAdapter`, `createVerifierAdapter`,
  `createRunCriticAdapter`, `createJudgeAdapter`,
  `createSemanticConceptJudgeAdapter`.

## 0.27.2 — 2026-05-17

### Corpus-wide inter-rater agreement primitive

`interRaterReliability(JudgeScore[][])` measures Krippendorff α *within
a single item* — multiple judges rate the same scenario, how much do
their scores cluster? That answers "is this one judgement contested?"
It does not answer "is this judge panel reliable across the whole
evaluation corpus?" — the question the five product consumers actually
need before trusting a multi-judge composite over 100+ scenarios.

This release ships the corpus-wide companion. It does not touch the
existing primitive: the within-item α and the corpus-wide ICC are
different formulas with different domains of validity.

### Added

- **`corpusInterRaterAgreement(records, opts?)`** (`src/statistics/`) —
  takes a flat list of `{itemId, judgeName, dimension, score}` records.
  For each dimension, pivots to the [n_items × n_judges] matrix of items
  every judge rated and delegates to `continuousAgreement` (ICC(2,1) +
  κ_w + Pearson + Spearman + bootstrap CIs from 0.26.0). An overall
  pooled mean across dimensions gives one "is the panel reliable on
  this corpus?" number.
- **`corpusInterRaterAgreementFromJudgeScores(itemsScores, opts?)`** —
  adapter for consumers that already hold per-item `JudgeScore[]`
  arrays (e.g. `ScenarioResult.judgeScores`) and want to skip manual
  flattening.
- New exported types: `CorpusScoreRecord`, `CorpusAgreementOptions`,
  `CorpusAgreementPerDimension`, `CorpusAgreementReport`.

### Fail-loud contract

Per `CLAUDE.md` "no silent fallbacks": the primitive throws
`ValidationError` on empty input, fewer than 2 judges, fewer than 2
items rated by every judge on a given dimension, a judge with zero
items on a dimension (would silently shrink the matrix and corrupt the
overall metric), duplicate `(itemId, judge, dimension)` records, or any
non-finite score. There is no quiet-NaN path.

### Consumer contract

`tests/consumer-contract.test.ts` pins both new exports. The 0.27.0
surface is preserved — no rename, no signature change on the existing
`interRaterReliability`.

## 0.27.1 — 2026-05-17

### Signal-honesty sweep — substrate

- **`sandbox-harness.ts`** — the timeout-driven `SIGKILL` previously sat
  inside an empty `} catch {}`. A failed kill would vanish from logs.
  It now surfaces via `console.warn` with full error context while
  preserving teardown semantics (the timer already fired; the subprocess
  is being terminated).
- **`control-runtime.ts`** — documented the `ControlRunResult.runId:
  string | null` contract at the type declaration. The 18 sites that
  coerce `emitter?.runId` to `null` (one per terminal return path) are
  typed-contract conversions, not silent fallbacks: `null` means "the
  run executed without a `TraceEmitter` wired and no run record was
  persisted." Type-level docs end the recurring "is this a bug?" review.
  (Three sibling `?? null` coercions on the same returns —
  `actionCostUsd`, `scoreBefore`, `scoreAfter` — are likewise typed-optional
  span attributes documented at their declaration sites.)
- **`.gitignore`** — added `data/` (local dev session storage).
- **`tests/consumer-contract.test.ts`** — pins the runtime symbols that
  the five product-agent consumers (tax/creative/legal/gtm/agent-builder)
  import from `@tangle-network/agent-eval`. The full set of types is
  validated at compile time via the namespace import; runtime classes
  and functions are exhaustively asserted. Any removal/rename of a
  load-bearing export now fails this test before shipping.

## 0.27.0 — 2026-05-17

### Substrate reliability — eliminate silent-zero judge corruption

Today's tax + gtm evals shipped composites where the judge LLM silently
aborted (verbose new prompts streamed past the 60s default timeout) and
the per-trial score collapsed to `0`. The composite formula then weighted
that zero into the mean, producing a "−27pp tax regression" that was
actually a measurement-instrument failure, not a prompt regression.

This release adds three substrate primitives so consumers can stop
silent-zeroing their own data:

- **`withJudgeRetry(judgeFn, policy)`** — wraps any judge call with retry
  on transient failures (Abort, Timeout, fetch failed, 429/502/503/504),
  optional fallback-model rotation, and a typed outcome (`succeeded`,
  `attempts`, `value`, `error`). Refuses to default to a silent zero.
- **`aggregateTrialsByMode(trials, { mode })`** — `'exclude-failed'` mode
  drops trials with `judgeSucceeded === false` from the mean so a failed
  judge doesn't corrupt the composite. `'strict-fail'` mode refuses the
  aggregate when any judge failed. `'zero-fill'` preserves legacy.
- **`discoverPersonas(dir, opts)`** — replaces every consumer's hardcoded
  `TRAINING_PERSONA_FILES` constant. New personas on disk are picked up
  automatically; consumers can filter via include/exclude patterns.

Additive to `TrialResult`: `judgeSucceeded?`, `judgeAttempts?`, `judgeError?`
fields. Existing adapters that don't set these continue to work
unchanged via `'zero-fill'` mode (default for back-compat).


## 0.26.0 — Continuous-value inter-rater agreement (ICC + weighted κ)

The original `calibrateJudge` rounded scores to ints before computing
Cohen's κ. For fine-grained judges that's lossy — 0.78 vs 0.81 both
round to "1" and the integer κ pretends they agreed perfectly when they
actually disagree by 3 percentage points. This release ships principled
continuous-value agreement metrics so calibration findings become
quantitative for [0,1]-valued judges.

### Added

- **`continuousAgreement(scores, opts?)`** (`src/judge-calibration.ts`) —
  inter-rater agreement on continuous scores. Returns:
    - `weightedKappa` — Cohen's κ_w with quadratic (or linear) weights on
      raw scores, no quantisation.
    - `icc` — ICC(2,1), two-way random effects, absolute agreement,
      single rater (Shrout & Fleiss 1979). The principled reliability
      coefficient when judges are a random sample of the judge population.
    - `pearson` / `spearman` — averaged over rater pairs when N ≥ 2 raters.
    - `ci.icc` / `ci.weightedKappa` — bootstrap percentile 95% CIs
      (default `n=1000`, seeded for reproducibility).
  Accepts `scores: number[][]` shaped `[n_items][n_raters]`. Rows with
  non-finite entries are dropped, not coerced.

- **`calibrateJudgeContinuous(golden, candidate, opts?)`** — drop-in
  superset of `calibrateJudge`. Preserves every legacy field
  (`n`, `pearson`, `kappa`, `mae`, `worstItems`) and adds
  `weightedKappaContinuous`, `icc`, `spearman`, and `ci`. Use this when
  the judge produces fine-grained [0,1] scores; keep `calibrateJudge`
  for the original integer-quantised report.

### Why two κ flavours

ICC(2,1) catches systematic bias that Pearson misses. If judge B scores
2× judge A, Pearson stays ≈ 1 (linear association is perfect) while ICC
plummets (absolute agreement is poor). The new tests assert this exact
failure mode so the regression can't sneak back in.

### Unchanged

- `calibrateJudge` keeps its original integer-rounded κ semantics for
  backwards compatibility. Nothing else moves.

## 0.25.0 — ProductionLoop primitive: close the eval → prod → eval cycle

This release ships the **orchestration layer** that turns the existing
eval substrate into a continuously-improving production system. Static
prompts decay; today's regulation flips tomorrow. The pieces to close
the loop were already in the package (`runMultiShotOptimization`,
`failureClusterView`, `evaluateReleaseConfidence`, `extractPreferences`,
`FeedbackTrajectoryStore`, `TraceStore`); this release adds the one
clean primitive that wires them together end-to-end.

### Added

- **`runProductionLoop({ ... })`** (the production loop module,
  `@experimental`) — one call = one cycle. Ingests production traces
  and feedback, clusters failures, runs evolve against the worst
  cluster, gates with `HeldOutGate` + `evaluateReleaseConfidence`
  (fail-closed), and — when wired with an `AutoPrClient` — opens a PR
  with the improved prompt. Idempotent + replayable: same `runId`
  yields the same plan. Cron / GitHub Actions are the consumer's job;
  the primitive doesn't own scheduling.

- **`proposeAutomatedPullRequest(client, input)`** + two transports
  (`src/campaign/auto-pr.ts`, `@experimental`):
    - `httpGithubClient({ token, ... })` — direct REST against
      `api.github.com`, no extra deps. Idempotent on branch name:
      existing open PRs are returned, not duplicated.
    - `ghCliClient({ ... })` — shells out to `gh` for environments
      where developer auth state is already configured.
  Both validate inputs (no `..` paths, no whitespace branches, no
  duplicate file changes) and surface `ValidationError` / `ConfigError`
  from the typed taxonomy.

- **`POST /v1/feedback` + `POST /v1/traces/ingest`** wire endpoints
  (`src/wire/`). Both Zod-validated, both append to the configured
  store (`FeedbackTrajectoryStore` / `TraceStore`). 503 when no store
  is wired (fail loud, not silent). Traces ingest accepts both
  `application/json` (`{events:[...]}`) and `application/x-ndjson` for
  streaming production runtimes. Schemas (`TraceEvent`,
  `FeedbackTrajectory`, `TracesIngestRequest/Response`,
  `FeedbackIngestResponse`) added to `openapi.json` for cross-language
  clients.

- **Optional bearer-token auth** on the wire server, configured via
  `createApp({ auth: { bearer: '...' } })` or as a verifier function
  for rotating tokens. `/healthz` and `/v1/version` remain unprotected
  (regression: never lock monitoring out of the runtime).

- **`examples/production-loop/`** — synthetic end-to-end demo wiring
  the loop against in-memory trace + feedback stores and a fake
  auto-PR client. Shows the failure-cluster trigger, the evolve round,
  the gate verdict, and the PR-shaped output without requiring
  credentials or a live model.

### Changed

- **Wire server** (`createApp(opts)`) now accepts optional
  `IngestionStores` (`{ traceStore?, feedbackStore? }`) and `auth`.
  Existing zero-arg callers continue to work — judge / rubrics /
  version / healthz are unchanged.

### Status tags

- Every new export is `@experimental` initially. Pin the patch version
  if you depend on it. All other 0.24.0 stability tags are preserved.

## 0.24.0 — DX cleanup: framing, stability tags, lint, taxonomy, strict indices

This release is **DX + correctness**. No production behavior moved; consumer
contracts tightened across the board. Library went from 7.5/10 to 10/10 on
first-touch usability and contract clarity. The visible deltas:

### Strictness

- **`noUncheckedIndexedAccess: true`** in `tsconfig.json`. 251 latent
  `T | undefined` sites surfaced and fixed across ~70 files. Loop-bound
  indices documented with `!`, external lookups guarded explicitly, accumulator
  patterns refactored to capture-then-assign. Every fix audited for semantic
  correctness (math code: `!`; untrusted data: guards).
- **Subpath imports forced.** Six `export * from './X'` wildcards at root
  deleted (`./rl`, `./pipelines`, `./builder-eval`, `./meta-eval`, `./prm`,
  `./trace-analyst`). New subpaths in `package.json`: `/pipelines`,
  `/meta-eval`, `/prm`, `/builder-eval`, `/governance`, `/knowledge`. Root
  re-exports retained only for the load-bearing capture-integrity surface
  (`./trace`, `./knowledge`, `./governance`).
- **Error taxonomy.** New `src/errors.ts` exports `AgentEvalError` base plus
  `ValidationError`, `NotFoundError`, `ConfigError`, `CaptureIntegrityError`,
  `JudgeError`, `VerificationError`, `ReplayError`. Existing custom errors
  re-parented: `ReplayCacheMissError`, `BudgetBreachError`, `RunIntegrityError`,
  `HoldoutLockedError`, `RunRecordValidationError`, `LlmCallError`,
  `LlmRouteAssertionError`, `TraceFileMissingError`, `TraceNotFoundError`,
  `SpanNotFoundError`. ~25 user-facing `throw new Error(...)` calls migrated
  to typed errors across `rl/*`, `replay`, `sandbox-harness`, `statistics`,
  `release-confidence`, `visual-diff`, `counterfactual`, `run-critic`,
  `observability`. Internal invariant guards intentionally left as plain
  `Error` — those are bugs, not contract failures.
- **`LlmRouteAssertionError.code` → `reason`** (breaking, greenfield).
  The subclass's route-specific reason now lives on `.reason`; the base
  category `code = 'capture_integrity'` survives via the `AgentEvalError`
  contract.

### Visible deltas

### Changed

- **README reframed** as the substrate for self-improving agents. The package
  has shipped `EvalCampaign`, replay, GEPA / reflective mutation, auto-research,
  active curriculum, contamination probes, tournaments, compute curves, PRM,
  off-policy estimators, and sequential anytime-valid stats since 0.22 — the
  README now actually names them, not just "evaluation infrastructure."

- **`src/rl/index.ts` carries stability markers** — every re-export is tagged
  `@stable` or `@experimental` via JSDoc. Stable: `run-record-adapters`,
  `verifiable-reward`, `preferences`, `off-policy`, `tournament`,
  `contamination`, `compute-curves`. Experimental: `process-reward`,
  `adversarial`, `active-curriculum`, `reward-hacking`, `adaptation-eval`,
  `exporters`, `rl-campaign`, `predictive-validity-researcher`, `auto-research`.
  Tags are visible in IDE hover and emitted into the built `rl.d.ts` so consumers
  can see the contract at the call site.

### Added

- **Biome lint + format** — `biome.json` codifies the project style (no
  semicolons, single quotes, 2-space indent, 100 col, `noNonNullAssertion`
  off, `useNodejsImportProtocol` on). `pnpm lint` and `pnpm format` scripts.
- **`.github/workflows/ci.yml`** — runs typecheck + lint + test + build +
  Python pytest on every PR. Previously only the publish workflow on tag
  push exercised this surface; PRs were unguarded.
- **`ReplayCache.entries()`** — public iterator for the cached
  `(request, response)` pairs. Replaces the bracket-access escape hatch into
  the private `byKey` map. Same semantics, exposed in the type contract.
- **Per-example READMEs** — `examples/multi-shot-optimization` and
  `examples/same-sandbox-harness` now document what they show, how to run,
  expected output, and adaptation guidance. The other three examples already
  had READMEs; the README index now links to all five.
- **`clients/python/examples/judge_anti_slop.py`** — runnable script that
  doubles as a pytest, anchoring the `judge` API contract: composite in
  `[0, 1]`, `RubricNotFoundError` for bogus rubric name, `ValidationError`
  for no-rubric call.

### Fixed

- **`reflective-mutation.ts`** — local `escape` variable shadowed the global
  `escape` property. Renamed to `escaped`. No behavior change; flagged by
  biome.

## 0.23.1 — FileSystemTraceStore.updateRun no longer double-appends

### Fixed

- **`FileSystemTraceStore.updateRun` / `updateSpan`** — once the lazy
  in-memory index had been populated (by any prior `getRun` / `listRuns` /
  `spans` / `events` query), an `updateRun` would mirror the synthetic
  update row back into the index via `appendRun`, throwing
  `run X already exists`. Same root cause for `updateSpan`, which would
  silently insert a phantom duplicate span row. The `append()` helper now
  skips `insertInto` for rows carrying the internal `_update: true` marker;
  `updateRun` / `updateSpan` continue to apply the patch directly via the
  index's `updateRun` / `updateSpan` APIs.

  Surfaced by tax-agent's canonical eval running multiple variants per
  persona against a shared store: the second variant's `endRun`
  consistently threw, forcing callers to instantiate one store per
  (persona × variant) cell and stitch results back together post-hoc.
  After this fix, a single `FileSystemTraceStore` can fan out runs across
  arbitrarily many cells with interleaved reads, which is the intended
  usage pattern. Regression test added in `tests/trace-store.test.ts`.

## 0.23.0 — RL primitives + auto-research worked example

In addition to the RL bridge primitives below, this release ships the
canonical worked example of the auto-research loop end-to-end against
agent-builder, plus a concrete prime-rl SFT integration. The auto-research
thesis — capture → score → preferences → mutate → improved candidate —
is now demonstrably real, not aspirational.

### Added (worked examples)

- **`examples/auto-research-with-agent-builder/`** — runnable demo of the
  closed loop: a synthetic agent-builder driver iterates 4 generations
  of prompt variants, with each generation's runs feeding
  `analyzeOptimizationResult` for preferences + reward-hacking + sequential
  verdict, and the next generation proposed via a deterministic mutator.
  The demo shows score climbing from 0.739 → 0.973 over 4 iterations on
  the synthetic environment. Real-driver mode (replace the synthetic
  runner with `runForgeBuilderSim` from `agent-builder`) is documented
  inline.
- **`examples/fine-tune-with-prime-rl/`** — concrete integration with
  Prime Intellect's prime-rl SFT trainer. Reads `RunRecord[]` (NDJSON),
  filters to high-quality runs, projects via `toSftRows` to messages-list
  JSONL, writes a 15-line prime-rl SFT TOML config, prints the runnable
  command. ~150 LoC of glue. SFT was chosen as the first integration
  because it's the cleanest fit between agent-eval's exporters and
  prime-rl's entrypoints (DPO/PRM go to TRL; offline GRPO requires a
  custom verifiers env — both called out in the README).
- **the three-package architecture note** — the contracts between
  agent-eval, agent-knowledge, agent-runtime. Dependency direction (both
  consume agent-eval; agent-eval imports neither), shared data
  interchange (RunRecord, Scenario, KnowledgeBundle), and known
  contract gaps tracked as follow-ups.
- **the auto-research loop end-to-end note** — the runnable composition
  pattern with the explicit invariants every iteration must preserve
  (canonical RunRecord with scenarioId, capture wired by construction,
  stable comparator, deterministic mutator).

### Added (RL primitives)

0.22 made eval rigorous and integrated; 0.23 closes the loop back to RL training. The package now ships the canonical primitives a working RL-on-LLM-agents team needs — verifiable rewards, preference extraction, off-policy evaluation, process reward scaffolding, contamination probing, Bradley-Terry / Elo tournaments, adversarial scenario search, and test-time compute scaling — all designed to consume the standardised `RunRecord` artifact 0.22 produced. The auto-research loop is now coherent end-to-end.

#### RL barrel — `@tangle-network/agent-eval/rl` (new subpath)

A single subpath for every RL-shaped primitive, importable as a unit. The 9 modules:

1. **`run-record-adapters.ts`** — convert `TrialResult[]` (from `runPromptEvolution` / `runMultiShotOptimization`), `VerificationReport` (from `MultiLayerVerifier`), and `VariantAggregate` into canonical `RunRecord[]`. Closes the integration gap between the pre-0.22 optimization stack and the post-0.22 campaign artifact. Existing optimization runs become `replayCache`-able and `rubricPredictiveValidity`-scorable for free.

2. **`verifiable-reward.ts`** — extract a clean `VerifiableReward` from `VerificationReport` or `RunRecord`. Distinguishes `'deterministic'` (compile, test, schema, sandbox) from `'probabilistic'` (judge) reward sources. The seam every credible 2025-2026 frontier RL result on coding agents leans on (DeepSeek-R1 GRPO on test pass-rate, AlphaProof on Lean kernel checking).

3. **`preferences.ts`** — `extractPreferences(runRecords)` produces DPO/PPO/KTO-shape `(chosen, rejected)` triples with three documented strategies (`paired-by-scenario-and-seed`, `paired-by-scenario`, `top-vs-bottom`). Bridge from campaign artifact to RL training. Includes `toTRLFormat` and `toAnthropicFormat` adapters.

4. **`off-policy.ts`** — IPS, SNIPS, doubly-robust off-policy estimators (Dudík–Langford–Li 2011 for DR, Owen 2013 for SNIPS SE). Caller supplies behavior + target propensity scores (typically from token log-probs). All three return matched-shape `OffPolicyEstimate` with effective-sample-size and max-importance-weight diagnostics. `offPolicyEstimateAll` runs all three side-by-side — agreement across estimators is a much stronger signal than any one alone.

5. **`process-reward.ts`** — step-level credit assignment from trace spans. `extractStepRewards(store, runId, scorers)` produces `StepReward[]`; `prmTrainingPairs(stepRewardsByRun)` produces `(prefix, chosen_step, rejected_step)` triples in the canonical Lightman et al. / DeepSeek-R1 process supervision shape. We ship the data extraction, not the trainer — gradient descent over a transformer is out of scope for a TS package.

6. **`contamination.ts`** — held-out perturbation contamination probe. `runContaminationProbe({ originals, perturbation, scoreFn })` runs the policy against original + perturbed scenarios, computes paired Wilcoxon on the deltas, and flags suspected contamination when median drop ≥ 5pp at p < 0.05. Stock perturbations: `renameVariables`, `shuffleOrder`, `injectIrrelevantClause`. Catches the SWE-Bench → SWE-Bench-Verified failure mode upstream.

7. **`tournament.ts`** — `fitBradleyTerry(outcomes)` uses Hunter's MM algorithm to recover candidate strengths from pairwise outcomes; `applyEloUpdate(ratings, outcome)` for online updates with FIDE-style K-factor. `buildPairwiseFromCampaign` extracts pairwise outcomes from per-scenario campaign runs. Sample-efficient ranking for many-candidate sweeps; the methodology Chatbot Arena and AlpacaEval converged on.

8. **`adversarial.ts`** — `adversarialScenarioSearch({ seeds, mutations, scoreFn })` actively searches for inputs the policy fails on. Hill-climb-against-failure-indicator loop (the simplest version of AdA / POET / auto-jailbreak rigs). Caller supplies mutation strategies; the harness deduplicates, budgets, and reports per-generation statistics.

9. **`compute-curves.ts`** — characterize a candidate as a *curve* across compute budgets, not a point. `runComputeCurve` produces `(cost, score)` points + log-slope. `bestOfN`, `selfConsistency` are the canonical test-time-scaling primitives (Snell et al. 2024). `paretoFrontier` removes dominated (candidate, compute) combinations. Required for honest cost-quality reporting in the o1-era.

#### RL barrel — additional experimental modules

The 9 modules above are stable and tested. The following modules are also shipped under `@tangle-network/agent-eval/rl` as **experimental** — interfaces are reasonable but may evolve based on real production consumer feedback. Marked clearly in the barrel docstring; flagged here so consumers know the contract may shift.

10. **`active-curriculum.ts`** — adaptive scenario allocation. `varianceBasedCurriculum` (Neyman 1934 optimal allocation: weight ∝ √variance + 1/√n for under-sampled-cell tie-break) and `thompsonCurriculum` (Beta-Bernoulli posterior + decision-threshold-weighted sampling) reallocate next-round budget toward cells whose outcome is uncertain.

11. **`reward-hacking.ts`** — `detectRewardHacking({ runs, truthOf })` watches four signature signals (proxy-vs-truth divergence, distributional shift, reward disagreement between independent rewards, judge drift relative to deterministic reward) and returns a structured `'clean' | 'suspect' | 'gaming'` verdict with per-signal severity. Krakovna et al. + Skalse et al. 2022 + Kim et al. 2023 lineage.

12. **`adaptation-eval.ts`** — `runAdaptationCurve` and `compareAdaptationCurves` for sample-efficient adaptation evaluation. The metric a foundation-model-based agent should be measured on isn't end-state performance but the curve of score vs k (k=0, 1, 2, 4, 8, 16 demonstrations). Returns area-under-curve summary + per-k bootstrap CIs.

13. **`exporters.ts`** — trainer-format export functions. `toDpoRows` (HuggingFace TRL DPO/IPO/KTO format), `toGrpoRows` (offline GRPO `{prompt, completions[], rewards[]}`), `toSftRows` (TRL/prime-rl SFT messages list), `toPrmRows` (Lightman-style PRM training shape), `stepRewardsToJsonl` (step-level rewards for value-function regression). **Honest scope:** `toSftRows` is the only one that maps directly onto a prime-rl entrypoint; the others target TRL or custom trainers — see `examples/fine-tune-with-prime-rl/README.md` for the explicit fit table.

14. **`rl-campaign.ts`** — `runRLCampaign(opts)` wraps `runEvalCampaign` and runs the full RL bridge (verifiable rewards + preferences + sequential interim verdict + reward-hacking + optional predictive validity + optional trainer export) in one call. The single top-level orchestrator the pre-0.23 audit panel called out as missing.

15. **`auto-research.ts`** — `analyzeOptimizationResult({ result, ctx, comparator })` takes a `PromptEvolutionResult` or `MultiShotOptimizationResult` (the existing GEPA/AxRLM stack outputs) and runs the same RL bridge on top, producing a unified artifact. Closes the architectural fragmentation between the optimization primitives and the RL bridge.

16. **`predictive-validity-researcher.ts`** — `PredictiveValidityResearcher` is a concrete `Researcher` interface implementation (the interface had been a placeholder + `NoopResearcher` until now). Drives steering changes from outcome-anchored predictive validity: rubrics that don't predict deployment outcomes get down-weighted; load-bearing rubrics get up-weighted.

17. **`run-record.ts`** — `RunRecord.scenarioId` is now an optional canonical field (was previously inferred from `outcome.raw.scenario_id`). Populated automatically by `runEvalCampaign` and the optimization adapters; legacy `RunRecord[]` arrays without it fall back to the `outcome.raw.scenario_id` convention. Closes the fragility called out by the 0.23 audit.

#### Build / surface

- New build entry: `dist/rl.{js,d.ts}` exposed via the `@tangle-network/agent-eval/rl` package subpath.
- All RL primitives also re-exported from the root barrel for ergonomic single-import use.
- Default `BradleyTerry` smoothing raised from 0 to 0.1 — Hunter's MM degenerates when a candidate has zero wins; 0.1 keeps the iteration well-conditioned without meaningfully biasing real win counts.

### Why

The previous release shipped EvalCampaign + replay + sequential + outcome calibration as parallel infrastructure to the existing optimization primitives. That left a real gap: `runMultiShotOptimization` and `runPromptEvolution` produced their own trial shapes that didn't compose with the new artifacts. 0.23 closes that gap with the adapter layer, and ships the eight downstream primitives that turn the unified artifact into RL training data, OPE estimates, contamination probes, tournament rankings, adversarial scenarios, and compute curves.

After 0.23, the auto-research loop is coherent end-to-end:

```
mutate (existing primitives)
  → trial outcomes (TrialResult)
  → adapter (run-record-adapters)
  → RunRecord[] (canonical artifact)
  → preferences / verifiable rewards / OPE / step rewards
  → policy update (consumer's choice of TRL / GRPO / PPO / DPO)
  → next sweep
```

### References

- Dudík, M., Langford, J., Li, L. (2011). Doubly Robust Policy Evaluation and Learning. *ICML*.
- Owen, A. B. (2013). *Monte Carlo Theory, Methods and Examples*. Ch. 9 — Importance Sampling.
- Hunter, D. R. (2004). MM algorithms for generalized Bradley-Terry models. *Annals of Statistics*, 32(1), 384–406.
- Bradley, R. A., Terry, M. E. (1952). Rank analysis of incomplete block designs. *Biometrika*, 39(3/4).
- Lightman, H. et al. (2023). Let's Verify Step by Step. *arXiv:2305.20050*.
- Snell, C. et al. (2024). Scaling LLM Test-Time Compute Optimally. *arXiv:2408.03314*.
- Plus the foundational citations from 0.21 / 0.22.

### Migration

All 0.23 primitives are additive. Existing consumers don't need to change. Recommended adoption sequence:

1. Add `trialsToRunRecords(trials, ctx)` after every existing optimization sweep — every old run becomes replay-able and predictive-validity-scorable for free.
2. Wire `extractVerifiableReward` into your scoring pipeline; route deterministic and probabilistic rewards into separate training batches.
3. Use `extractPreferences` to produce DPO/PPO triples for any RL training the consumer runs.
4. Run `rubricPredictiveValidity` quarterly + `runContaminationProbe` per release to keep the rubric weights honest.
5. Replace fixed-comparator HeldOutGate with `fitBradleyTerry` once you have ≥ 5 candidates running on shared scenarios.
6. Replace single-budget evaluation with `runComputeCurve` for any candidate where compute scaling is a question.

### Caveats and out-of-scope

- The DR estimator's Q-function is caller-supplied. We don't ship a learned Q-function trainer — that's a regression problem with too many domain-specific choices to ship a default.
- PRM training itself (gradient descent over a transformer) is out of scope; we ship the data extraction shape.
- The contamination probe's per-scenario q-values use a heuristic pseudo-p (the load-bearing test is the global Wilcoxon).
- `prmTrainingPairs` matches trajectories by step name + kind; production use should replace this with a token-level prefix hash.
- Adversarial scenario search is a simple hill-climb; novel scenario synthesis (compositional, language-model-driven) is future work.

## 0.22.0 — EvalCampaign + replay + always-valid + outcome calibration

0.21 shipped the four capture-integrity primitives as opt-in. Every consumer still had to wire them by hand, and the bug class blueprint-agent reported (forgotten wiring → silent partial-capture) reappears the moment a new consumer adopts agent-eval cold. **0.22 makes the right thing the default path** — and adds three primitives that compound on top of standardized capture: replay-from-raw-events, anytime-valid sequential evaluation, and rubric predictive validity. The four primitives together turn agent-eval from a TS framework into research-grade evaluation infrastructure.

### Added

#### `runEvalCampaign` — capture integrity by construction

Opinionated matrix runner that wires the four directives by construction. Inputs: variants, scenarios, seeds, an `LlmClientOptions`, factories for `TraceStore` and `RawProviderSink`, and a `runner(ctx)` callback. Outputs: per-cell `RunRecord[]`, `RunIntegrityReport[]`, optional `researchReport`, and a campaign fingerprint.

- **Preflight:** `assertLlmRoute` is called once before any work, with `{ requireExplicitBaseUrl: true, requireAuth: true }` defaults. Misconfigured routes never burn a run.
- **Per run:** the campaign constructs the `TraceStore`, `RawProviderSink`, and `TraceEmitter` (with `onRunComplete` hooks attached), then hands the runner an `LlmClientOptions` already pre-wired with `rawSink` + `traceContext`. The runner cannot accidentally call an LLM without capture.
- **Run-completion:** `assertRunCaptured` runs after every `endRun` with `{ llmSpansMin: 1, requireRawCoverageOfLlmSpans: true, requireOutcome: true }` defaults. Failures are routed via `onIntegrityFailure: 'throw' | 'mark_failed' | 'log'` (default `'mark_failed'`).
- **End of campaign:** if `report.comparator` is set, computes `researchReport` over the collected `RunRecord`s and embeds the campaign fingerprint + `preregistrationHash`.
- **Concurrency:** local async worker pool, default 1, configurable via `concurrency`.
- **Determinism:** the default `runId` generator is a stable hash of `(campaignId, variantId, scenarioId, seed)`, so re-running the same campaign produces the same ids; override `runId` for non-deterministic generation.

Exported from the root barrel and the `@tangle-network/agent-eval/optimization` subpath: `runEvalCampaign`, `CampaignRunner`, `CampaignRunContext`, `CampaignRunOutcome`, `CampaignVariant`, `CampaignScenario`, `EvalCampaignOptions`, `EvalCampaignResult`, `FailedRun`, `CampaignIntegrityPolicy`, `CampaignFactoryParams`.

#### Replay-from-raw-events

Every campaign run is now a re-runnable artifact. `ReplayCache.fromSink(sink)` turns a populated `RawProviderSink` into a deterministic `(canonicalised request → cached response)` map; `createReplayFetch(cache)` returns a `fetch`-shaped function that satisfies `/chat/completions` calls out of the cache and passes other URLs through.

```ts
const cache = await ReplayCache.fromSink(yesterdayRawSink)
const replayFetch = createReplayFetch(cache, { onMiss: 'fail-closed' })
await callLlm(req, { ...llmOpts, fetch: replayFetch }) // zero LLM cost
```

Use cases:

- Post-hoc judging — apply a new judge or scorer to last week's runs without burning a single token.
- Determinism audits — replay a campaign and verify the responses match byte-for-byte.
- Free judge calibration — run two judges on identical responses and measure agreement.

`onMiss` is `'throw' | 'fallback' | 'fail-closed'`. The cache hashes a canonical projection (`model + messages + temperature + max_tokens|max_completion_tokens + response_format`) so insertion-order quirks don't cause spurious misses.

Exported from root and `@tangle-network/agent-eval/traces`: `ReplayCache`, `createReplayFetch`, `iterateRawCalls`, `ReplayCacheEntry`, `ReplayCacheStats`, `ReplayFetchOptions`, `ReplayCacheMissError`.

#### Always-valid sequential evaluation

`pairedEvalueSequence(deltas, opts)` and `evaluateInterimReleaseConfidence({ deltaSeries })` ship the predictable plug-in betting martingale of Waudby-Smith & Ramdas (2024) for paired bounded outcomes, plus the empirical Bernstein confidence sequence of Howard et al. (2021) for the running mean. Both are *anytime-valid* — type-I error is bounded by α at every stopping time, no peeking penalty.

```ts
const verdict = evaluateInterimReleaseConfidence({
  deltaSeries: [{ candidateId: 'cand', deltas }],
  alpha: 0.05,
  rope: { low: -0.02, high: 0.02 },
})
// → { recommendation: { decision: 'promote_now' | 'continue' | 'reject_now' | 'equivalent', candidateId } }
```

This closes the methodological hole flagged in the 0.21 methodology doc as out-of-scope. Consumers running rolling campaigns can now ship the moment evidence is decisive, stop-early on dead-on-arrival variants, and accumulate evidence across partial runs without spending the FDR budget. Tested under-the-null at α=0.05 on 100 synthetic series; false-rejection rate stays below the bound.

Exported from root and `@tangle-network/agent-eval/reporting`: `pairedEvalueSequence`, `evaluateInterimReleaseConfidence`, `PairedEvalueOptions`, `PairedEvalueSequence`, `PairedEvalueStep`, `InterimReleaseConfidence`, `InterimReleaseConfidenceInput`, `SequentialDecision`.

#### Rubric predictive validity

`rubricPredictiveValidity({ runs, outcomes, outcomeMetrics })` joins canonical campaign `RunRecord`s to a `DeploymentOutcomeStore` and reports per-rubric Pearson + Spearman + bootstrap CI against each outcome metric. Verdict bucketing: `'load_bearing' | 'informative' | 'decorative'` based on `|spearman|`. **Without this loop every rubric is faith-based;** with it, you know which rubrics earn their promotion power and which are decoration.

```ts
const validity = await rubricPredictiveValidity({
  runs: lastQuarterRuns,
  outcomes: shipFlagOutcomeStore,
  outcomeMetrics: ['revenue_lift', 'retention_30d', 'csat'],
})
for (const r of validity.ranked) {
  console.log(`${r.rubric} → ${r.bestOutcome}: ρ=${r.spearman.toFixed(2)} (${r.verdict})`)
}
```

Builds on the existing `correlationStudy` primitive but works directly off `RunRecord` (the canonical campaign artifact) rather than `Run` from a `TraceStore`, so it composes cleanly with `runEvalCampaign`'s output. Returns a per-rubric ranking + every (rubric, outcome) pair tested + a list of rubrics that produced no usable data.

Exported from root and `@tangle-network/agent-eval/reporting`: `rubricPredictiveValidity`, `RubricOutcomePair`, `RubricRanking`, `RubricPredictiveValidityInput`, `RubricPredictiveValidityReport`. The existing `correlationStudy`, `OutcomeStore`, `InMemoryOutcomeStore`, `FileSystemOutcomeStore` continue to work unchanged.

#### `NoopRawProviderSink.list()` returns `[]`

Explicit opt-out from capture is no longer flagged by `assertRunCaptured` as `no_raw_sink`. Opt-out remains a deliberate choice; the campaign still requires the matching integrity overrides.

### Why

Every consumer that adopted agent-eval before 0.22 wrote their own matrix runner, and every one of them re-introduced the same forgettable wiring (raw sink, route guard, integrity assertion, analyst hook). 0.21 documented the pattern; 0.22 owns it. The four new primitives compound:

- `runEvalCampaign` standardises the artifact (`RunRecord` + raw events + fingerprint).
- Replay turns every past run into free training/validation data for new judges.
- Sequential evaluation makes "ship-when-evidence-says-so" mathematically defensible.
- Predictive validity converts evals from belief-based to outcome-anchored.

`runMultiShotOptimization` remains the right primitive for trajectory-shaped GEPA optimization sweeps; `runPromptEvolution` for prompt + code evolution loops with sandbox pools; `runEvalCampaign` for the "compare N variants on M scenarios with K seeds and tell me which to ship" case that makes up the bulk of consumer evals.

### References

- Howard, S. R., Ramdas, A., McAuliffe, J., Sekhon, J. (2021). Time-uniform, nonparametric, nonasymptotic confidence sequences. *Annals of Statistics*, 49(2), 1055–1080.
- Waudby-Smith, I., Ramdas, A. (2024). Estimating means of bounded random variables by betting. *JRSS B*, 86(1), 1–27.

### Migration

Existing consumers do not need to change. All four primitives are additive. Recommended path: on the next eval-runner refactor, replace hand-rolled matrix loops with `runEvalCampaign`. Use `evaluateInterimReleaseConfidence` for any campaign you run on a recurring cadence. Wire `rubricPredictiveValidity` once you have ≥ 30 deployment outcomes joinable by `runId`. Replay is a free win — once campaigns are running, every eval R&D loop drops to CPU-bound.

## 0.21.0 — capture integrity + launch-grade reporting

This release closes the layer-1 gap a downstream consumer surfaced: better
post-run statistics don't help if the underlying data wasn't captured. 0.21
adds first-class raw provider-event capture, a fail-loud route guard, a
run-completion integrity check, and run-complete hooks (with a trace-analyst
auto-execution helper) so a direct matrix run produces complete forensics
without out-of-band glue.

### Added

- **`RawProviderSink` (capture).** First-class persistence for HTTP-level
  provider request / response / error payloads alongside the structured
  `LlmSpan`. `InMemoryRawProviderSink`, `FileSystemRawProviderSink` (NDJSON,
  rolls at 32 MiB), and `NoopRawProviderSink` ship in core. Default redactor
  strips `Authorization` / `X-Api-Key` / `Cookie` headers and credential-shaped
  body fields (`apiKey`, `bearer`, `password`, `secret`, `token`); redacted
  paths are recorded on `event.redactedFields` so a reviewer can see what was
  stripped without exposing values. Wired into `callLlm` via
  `LlmClientOptions.rawSink` — every retry attempt produces a `request` and
  either a `response` or `error` event with the attempt index attached.
- **`assertLlmRoute` (route guard).** Pure function that throws
  `LlmRouteAssertionError` when the configured client doesn't match the
  caller's route requirements: `requireExplicitBaseUrl`, `allowedBaseUrls`,
  `blockedBaseUrls`, `requireAuth`, `expectedProvider`. Designed for the
  matrix-runner preflight — fail loud at the boundary instead of silently
  falling back to the public/free-tier router.
- **`assertRunCaptured` (integrity check).** Read-only check on
  `(store, runId, expectations)` that returns a structured
  `RunIntegrityReport` with issue codes (`missing_llm_spans`,
  `missing_raw_events`, `orphan_llm_span`, `no_raw_sink`, `missing_outcome`,
  …). Pair with the new `requireRawCoverageOfLlmSpans` to assert every
  `LlmSpan` has a matching raw `request` event. Use directly or via
  `throwIfRunIncomplete` for strict mode.
- **`onRunComplete` hooks on `TraceEmitter`.** New
  `TraceEmitterOptions.onRunComplete` array fires after `endRun` / `abortRun`
  with full run context (run id, outcome, status, store, emitter). Errors are
  swallowed and recorded as `log` events by default; opt into propagation via
  `hookErrors: 'throw'`. `addRunCompleteHook` attaches hooks after construction.
- **`traceAnalystOnRunComplete` factory.** Drop-in run-complete hook that
  runs `analyzeTraces` after each run and persists the result. Resolves the
  "trace analyst never ran on this matrix sweep" complaint by making
  auto-execution declarative.
- **`researchReport`** — executive research-report layer for coding-vertical
  benchmark runs (originally landed in #34, elevated in #35). Composes
  `summaryTable`, `paretoChart`, `gainHistogram`, held-out gate decisions,
  and optional `failureClusterView` output into one structured artifact:
  promote / hold / equivalent / reject / needs-more-data guidance with
  rationale, risks, next actions, markdown, HTML, and JSON chart specs.
  - Decisions are made on paired evidence — never on marginal means alone.
  - ROPE (Region of Practical Equivalence) supported via the `rope` option.
  - Bayesian-bootstrap-style `Pr(Δ>0)` and `Pr(Δ∈ROPE)` summaries (Rubin 1981).
  - Per-candidate minimum detectable paired effect via `pairedMde`.
  - SHA-256 `runFingerprint` and optional `preregistrationHash` linking a
    signed `HypothesisManifest`.
  - Embedded methodology + `docs/research-report-methodology.md` companion.
- **`pairedMde`** in `power-analysis`: closed-form minimum detectable paired
  effect (inverse to the paired-t / sign-rank power formula).

### Changed

- `researchReport` is async (uses Web Crypto via `hashJson` for the run
  fingerprint).
- Default `researchReport.minPairs` is 20 (soft floor); hard floor of 6 is
  enforced regardless via `RESEARCH_REPORT_HARD_PAIR_FLOOR`.

### Wire-protocol consumers

No wire-protocol changes. The new capture / integrity / hook primitives are
TypeScript-only; cross-language consumers continue to use the existing RPC
surface.

### Python client

The PyPI distribution renamed from `tangle-agent-eval` to **`agent-eval-rpc`**, and the import path from `tangle_agent_eval` to `agent_eval_rpc`. The new name accurately describes the package — it is a thin RPC client over the Node runtime, not a Python re-implementation of the eval logic — and the npm scope (`@tangle-network/agent-eval`) already provides the namespacing the `tangle-` prefix was substituting for. No prior PyPI version ever shipped under the old name (Trusted Publisher misconfiguration; see issue #40), so this rename is a clean first publish rather than a migration.

Locked at `agent-eval-rpc==0.21.0` to match the npm package.

## 0.20.10 — hardening audit follow-up

### Fixed

- `hashRubric` now recursively sorts nested rubric fields before hashing, so
  dimension, failure-mode, and win changes alter `rubricVersion`.
- Wire judge handling now validates LLM output before returning it: finite
  dimension scores, rationale, and known failure/win ids are enforced.
- Control-runtime budgets reject invalid numeric config, and invalid action
  costs are omitted from step telemetry instead of leaking `NaN`/`Infinity`.
- Knowledge readiness now treats invalid `validUntil` timestamps as stale.
- Trace-analyst regex search supports leading `(?i)` and stops scanning once
  bounded match output is reached.
- SWE-Bench Lite example wording now reflects the implemented external-grader
  adapter, with quoted command parsing and timeout coverage.

### Changed

- Published package contents now include `CHANGELOG.md`.
- Public docs now use GitHub URLs for repository-only examples and Python
  client source.
- Publish CI now checks npm, Python package, runtime fallback version, and tag
  version agree before publishing.

## 0.20.9 — release hygiene and runtime failure fixes

### Fixed

- Initial `runAgentControlLoop` observe/validate failures now report the
  actual observe/validate error even when trace start/end emission also fails.
- Knowledge readiness recommended actions now honor non-blocking gap
  acquisition modes such as `ask_user`, `search_web`, `query_connector`, and
  `inspect_repo`.
- Npm builds now generate the built `openapi.json`, and the package exports
  `@tangle-network/agent-eval/openapi.json`.
- Npm and Python client versions are locked at `0.20.9`.

### Added

- `CallbackResearcher`, a concrete callback-backed implementation of the
  stable `Researcher` interface for scripts, tests, and small integrations.
- Public `@tangle-network/agent-eval/benchmarks` subpath for the supported
  routing benchmark surface.
- Root MIT `LICENSE`.

### Changed

- Raw TypeScript examples are no longer included in the npm package; they remain
  repository examples to read, copy, and adapt.

## 0.20.2 — freshness-aware knowledge readiness

### Added

- `KnowledgeRequirement.validUntil` and `lastVerifiedAt` for explicit freshness
  contracts.
- `scoreKnowledgeReadiness({ now })` support for deterministic freshness gates.

### Changed

- Expired knowledge requirements now score as missing even when confidence and
  evidence are otherwise high.

## 0.20.0 — knowledge readiness contracts

### Added

- First-class knowledge-readiness contracts: `KnowledgeRequirement`,
  `KnowledgeBundle`, `KnowledgeReadinessReport`, `UserQuestion`, and
  `DataAcquisitionPlan`.
- `scoreKnowledgeReadiness`, `blockingKnowledgeEval`,
  `userQuestionsForKnowledgeGaps`, and `acquisitionPlansForKnowledgeGaps`.
- Knowledge/data failure classes including `knowledge_readiness_blocked`,
  `missing_credentials`, `bad_retrieval`, `insufficient_evidence`, and
  `contradictory_evidence`.
- `docs/knowledge-readiness.md`, plus documented knowledge-related ASI
  responsible surfaces for multi-shot optimization.

## 0.19.1 — release confidence gate

### Added

- `evaluateReleaseConfidence`, a conservative release scorecard over corpus
  coverage, search/holdout run evidence, ASI diagnostics, overfit checks, and
  cost/latency budgets.
- `assertReleaseConfidence`, a throwing variant for CI/release scripts.
- `releaseTraceEvidenceFromMultiShotTrials`, a helper that projects
  `MultiShotTrialResult` rows into release trace evidence so single-shot and
  variable multi-shot apps use the same release gate.

## 0.19.0 — legacy optimizer removal

### Removed

- Removed the legacy pairwise prompt optimizer surface:
  `PromptOptimizer`, `OptimizationLoop`, and their associated root-exported
  types are gone. The blessed optimization path is now
  `runMultiShotOptimization` for task trajectories and the steering-specific
  optimizers for explicit steering tables.
- Removed the old `PromptVariant` root export. Public callers should use
  `MultiShotVariant` for multi-shot trajectory optimization or
  `EvolvableVariant` for the lower-level prompt/code evolution core.

### Changed

- Documentation now points optimization users at `runMultiShotOptimization`
  instead of the removed pairwise prompt optimizer.

## 0.18.0 — multi-shot optimization

### Added

- `runMultiShotOptimization`, the canonical GEPA-style adapter for
  variable-length agent trajectories. It wraps `runPromptEvolution` while
  preserving full multi-shot traces, actionable side information, stable paired
  seeds, score/cost objectives, and optional held-out promotion gating.
- `trialTraceFromMultiShotTrial`, a bridge from multi-shot trial results into
  reflective mutation prompts.
- `ActionableSideInfo`, `MultiShotVariant`, `MultiShotTrace`, `MultiShotRun`,
  `MultiShotScore`, `MultiShotTrialResult`, `MultiShotMutateAdapter`, and
  related public types.
- `docs/multi-shot-optimization.md` and
  `examples/multi-shot-optimization/index.ts`.

### Changed

- The multi-shot result shape explicitly separates `searchBestVariant` from
  `promotedVariant`. If a holdout gate rejects the search winner, the promoted
  variant is the baseline.
- `runMultiShotOptimization` validates release-critical configuration up front:
  unique variant/scenario ids, positive integer run counts, population size,
  disjoint search/holdout ids, and a gate baseline key matching the first seed
  variant.

## 0.17.2 — agent control runtime

### Added

- `runAgentControlLoop`, a generic `observe -> validate -> decide -> act`
  runtime for agentic tasks with step, wall-clock, and recorded-cost budgets;
  no-progress and repeated-action stop policies; structured runtime failures;
  objective/subjective eval helpers; and `TraceStore` emission.
- `runProposeReviewAsControlLoop`, a bridge preset that expresses
  propose/verify/review as a specialization of the generic control runtime.
- feedback trajectory helpers for turning control-loop runs and user/judge
  labels into reusable dataset scenarios, optimizer rows, and preference
  memory.
- `docs/control-runtime.md`, with integration patterns for tax, legal,
  agent-builder, and film-agent products.

### Changed

- control runtime trace sink and `onStep` callback failures are now recorded
  as structured runtime errors without aborting an otherwise valid run.
- `runProposeReviewAsControlLoop` accepts a caller-provided verifier failure
  mapper for domain-specific failure classes.

## 0.17.0 — surface cleanup + usage-guidance pitfalls

This release tightens the public benchmark surface and lands internal usage guidance that the v0.15 dispatch couldn't write.

### Moved

- `src/benchmarks/gsm8k/` → `examples/benchmarks/gsm8k/`
- `src/benchmarks/swebench-lite/` → `examples/benchmarks/swebench-lite/`

These are reference implementations of `BenchmarkAdapter`, not core surface. Consumers read them, copy them, adapt them. The novel `routing` benchmark stays in `src/benchmarks/` because it's our own and broadly useful.

`src/benchmarks/index.ts` now exports the shared types + the `routing` benchmark only. The previous `gsm8k` and `swebenchLite` namespace exports are gone — import directly from `examples/benchmarks/<name>/index.ts` (or copy the wrapper into your own project).

### Added

- `examples/benchmarks/README.md` documents how to use, copy, and extend the example wrappers.
- Internal agent-eval usage guidance gains production-rigor and pitfalls sections covering the v0.16 primitives.

### Migration

If you imported `gsm8k` or `swebenchLite` from `@tangle-network/agent-eval/benchmarks`:

```ts
// before
import { gsm8k, swebenchLite } from '@tangle-network/agent-eval/benchmarks'

// after — copy the file from examples/benchmarks/<name>/index.ts into your project,
// or import via relative path from the cloned repo.
```

The `routing` benchmark and the shared `BenchmarkAdapter` types are unchanged.

## 0.16.0 — naming cleanup

The v0.15 primitives were framed as "paper-grade" but most are production-rigor utilities any team needs. This release renames the three reporting helpers and drops the "paper" framing from the public API. Behavior unchanged.

### Renamed

- `paperTable` → `summaryTable`
- `paretoFigure` → `paretoChart`
- `gainDistributionFigure` → `gainHistogram`
- `PaperTable` / `PaperTableOptions` / `PaperTableRow` types → `SummaryTable` / `SummaryTableOptions` / `SummaryTableRow`
- File: the paper-report module → `src/summary-report.ts`

### Migration

Drop-in: search-and-replace the three function names and the file path. Type names follow the same pattern. No behavior change.

```ts
// before
import { paperTable, paretoFigure, gainDistributionFigure } from '@tangle-network/agent-eval'
// after
import { summaryTable, paretoChart, gainHistogram } from '@tangle-network/agent-eval'
```

## 0.15.0 — paper-grade primitives

Substrate for the "Two Loops, Three Roles" paper on multi-level prompt
optimization with held-out promotion gates.

### Added

- **`HeldOutGate`** (`src/promotion-gate.ts`) — first-class held-out
  paired-delta promotion gate. Three checks: minimum productive runs,
  positive lower bound on bootstrap CI of paired holdout median delta,
  bounded overfit-gap relative to baseline. Decisions carry a
  machine-readable `rejectionCode` (`few_runs` | `negative_delta` |
  `overfit_gap`) plus an `evidence` block with every number the gate
  read. Generalizes the inline pattern that lived in
  `redteam/scripts/agent-eval-autoresearch.ts:138–171`.
- **`RunRecord`** (`src/run-record.ts`) — paper-grade JSON-friendly run
  schema with mandatory fields: `runId`, `experimentId`, `candidateId`,
  `seed`, snapshot-versioned `model`, `promptHash`, `configHash`,
  `commitSha`, `wallMs`, `costUsd`, `tokenUsage`, `outcome`, `splitTag`.
  Runtime validator (`validateRunRecord`, `isRunRecord`,
  `parseRunRecordSafe`, `roundTripRunRecord`) throws on missing fields
  and on bare model aliases without snapshot suffix.
- **`Researcher`** (`src/researcher.ts`) — stable hook for an
  autonomous-research agent: `inspectFailures` → `proposeChange` →
  `applyChange` → `evaluateChange`. `NoopResearcher` is the
  fail-loud placeholder. Implementations live downstream.
- **Reference benchmarks** (`src/benchmarks/`) — three adapters that
  share the `BenchmarkAdapter<TItem, TPayload>` shape:
  - `gsm8k`: HF-mirror loader (JSONL via `AGENT_EVAL_GSM8K_PATH`),
    exact-match grading via `parseGsm8kAnswer`.
  - `swebench-lite`: 30-instance subset stub. Loader reads
    `AGENT_EVAL_SWEBENCH_PATH`; grader shells out to
    `AGENT_EVAL_SWEBENCH_GRADER_CMD`. Both fail loud when unset.
  - `routing`: synthetic 16-task router benchmark, ships in the
    package, dependency-free. Format documented in
    `src/benchmarks/routing/README.md`.
  - `deterministicSplit(itemId, seed?)`: stable 60/20/20 split via
    FNV-1a hash. Default seed `agent-eval-v1`.
- **`summaryTable`, `paretoChart`, `gainHistogram`**
  (`src/summary-report.ts`) — Table 1 + Pareto + gain-distribution specs.
  Returns data structures (markdown table, point lists, histogram bins);
  caller picks the plotting library.
- **`runCanaries`** (`src/canary.ts`) — three liveness canaries:
  silent judge fallback (consecutive constant-confidence streak),
  judge calibration drift (KS test on confidence distribution), eval-set
  distribution shift (chi-square on category bucket counts).
- **`pairedBootstrap`, `pairedWilcoxon`, `bhAdjust`**
  (the paired-stats module) — paper-style aliases + the missing paired
  bootstrap CI primitive. Deterministic with optional seed.

### Notes

- No breaking changes. Every existing module is untouched; new types
  are additive.
- All new public symbols carry JSDoc.
- 87 new tests across 7 new test files. 571 total tests pass.
- See the package docs for usage directives and pitfalls.

## 0.11.0

intent-match + flow-layer + deploy-gate + concept complexity
weighting.

## 0.10.0

`LayerResult.diagnostics` + `buildReviewerPrompt` +
`createDefaultReviewer` + `mergeLayerResults` options.

## 0.9.0

`CommandRunner` contract + `multiToolchainLayer` + `Finding.detail`.

## 0.8.x

`probeLlm` + `keyword-coverage-judge`. Honestly-absent primitives
backfilled — `llm-client`, multi-layer verifier, semantic concept judge,
extractor utilities.

## 0.7.x

Extracted muffled-gate scanner; `CostTracker.recordVerdict`. Footgun
fix: `cwd` belongs in `HarnessConfig`, not the driver constructor.

## 0.6.x

Tier 1 (meta-eval correlation, PRM, bisector), Tier 2 (counterfactual,
cross-trace diff, pre-registration), Tier 3 (self-play, causal
attribution, active learning, RM export), governance templates.
