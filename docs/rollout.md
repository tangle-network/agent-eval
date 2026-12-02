# Rollout: `tangle.rollout.v1`

`@tangle-network/agent-eval/rollout` is the single owner of the `tangle.rollout.v1` training-row serialization.
One JSONL line per agent invocation, with the full transcript inline, a single scalar reward, and fail-closed split labels.
No other package may write rollout rows; domain repos (e.g. the bench swe-arena backfill) construct lines from their own joins and serialize them exclusively through this module's `writeRolloutLedger` / `appendRolloutLines`.

## The hourglass: sources → waist → sinks

Many producers, one waist, many consumers.
Every invariant is enforced once, at the waist, so no sink can be reached by a path that skips it.

```
SOURCES                      WAIST                         SINKS
RunRecord × trace   ─┐                          ┌─→ SFT chat JSONL        (toSftRows)
opencode sqlite     ─┤                          ├─→ reward rows           (toRewardRows)
Claude/Codex jsonl   ─┼─→  tangle.rollout.v1 ────┼─→ Prime Intellect       (toVerifiersRolloutOutputs)
domain backfills    ─┤     (RolloutLine)        ├─→ OpenAI RFT            (toRftItems)
Harbor ATIF import  ─┘                          ├─→ DPO / GRPO / PRM       (rl exporters)
                                                ├─→ HF dataset release    (buildHfDataset)
                                                ├─→ Harbor ATIF export    (toHarborTrajectory)
                                                └─→ Tinker Datums         (toTinkerDatumRows)
```

A source's job is to produce a `RolloutLine` and nothing else.
A sink's job is to consume `MintedRolloutLine[]` and nothing else — no sink reads a `RunRecord` or a `TraceStore`, because that would be a second door into training data with no gate on it.

## Verified episodes as Harbor task directories

`writeHarborTask` consumes one `MintedRolloutLine`, its existing `CodeSurface`, and a
merge identity. It writes a runnable task directory, separate from the ATIF trajectory
interchange. The writer never runs Git, starts an environment, fetches a repository,
or executes a verifier. Execution stays with the caller. The caller must bound
`verify` execution and honor the optional abort signal; the writer does not create
another process or callback timeout mechanism.

The caller supplies a digest-pinned image, a Git bundle containing only the exact
base and its ancestors, task instructions, and three verifier scripts. The image
must already contain Git and the scripts' prerequisites, without the reference
answer. Its configured user must be able to clone into `/workspace/repo`; the
writer does not change that user or install dependencies. The Linux Dockerfile
copies the base-only bundle as read-only `0444`, so a nonroot configured user can
read it without owning it. `/tmp/base.bundle` remains in the image; the build does
not require removing a root-owned file from a sticky temporary directory.
The generated Dockerfile checks out the pinned base. Only this Dockerfile
and base bundle enter the agent's build context. No reference patch, candidate
checkout, episode transcript, or merge checkout is copied into that context.

Before `task.toml` becomes visible, a trusted `verify` callback inspects the staged
files and returns the existing `CompletionVerdict` for the supplied digest-bound
`taskId`. That identity includes the canonical episode hash, rollout/task identity,
base/head trees and commits, merged diff anchor, merge commit, and every generated
file's bytes. Five measured requirements must each be correct, satisfied, and
supported by receipts:

- `base-bundle`: actual bundle closure is the exact base/ancestors, with no answer
  objects, additional refs, or embedded reference material.
- `acceptance`: the provided acceptance command passed on this exact candidate.
- `production-delta`: the caller's production-line census observed a strict
  decrease against this base, with the production scope explicitly identified.
- `dangling-references`: the caller's actual reference checker observed none.
- `merge-followup`: the exact candidate was merged, this base is merge's first
  parent, and an explicitly closed followup interval was checked for fix-forward
  changes. A missing/open interval is unknown; a merge alone does not prove this.

The callback must bind its receipts to the actual file hashes and source identity,
not titles, inferred keywords, an unrelated pass, or a timestamp heuristic. Eval
checks the callback's contract and rechecks staged files; it cannot independently
certify caller claims or training-provider eligibility. Reward must already be 1,
completed and screened, without truncation or an error. Unknown evidence refuses
publication. Admission failures retain a diagnostic directory without `task.toml`.
An existing output path is never overwritten.

Harbor's [task format](https://docs.harborframework.com/tasks/overview) and
[configuration](https://docs.harborframework.com/tasks/configuration) own the layout.
The task contains `task.toml`, `instruction.md`, `environment/`, and `tests/`.
The generated `tests/test.sh` first writes reward 0, runs all three commands, and
writes reward 1 only after their conjunction passes. Harbor's normal paths are the
defaults; explicit project/tests/reward directory arguments allow the same script
to be exercised through an actual local process boundary. Failure or unknown
measurement must exit nonzero in caller scripts. The live technical reward does
not assert a new agent attempt has subsequently merged; later-merge/no-fix-forward
eligibility remains a separate, closed observation before that attempt is admitted
as another episode. Provider consent and split/release policy remain separate.

Load the emitted directory through `createHarborBenchmarkAdapter` from
`@tangle-network/agent-eval/benchmarks`, and execute it through the caller's existing
Harbor runner. A directory written, a loader pass, and a successful environment
run are distinct evidence levels. This writer does not turn metadata into a
passing execution or manufacture a set of eligible environments.

`MintedRolloutLine` is `RolloutLine` plus a nominal brand (a phantom `unique symbol`, absent at runtime, so the JSON is unchanged).
The distinction matters because `RolloutLine` is structural: any object literal of the right shape is one, so declaring `{reward: 0.95, realness_gated: true}` was enough to be accepted by every exporter that "only takes a line".
Three producers mint the brand, and nothing else can:

| producer | how the invariant is established |
| --- | --- |
| `mintRolloutRows` | applies the gate (`trainingReward`) and validates the line it built |
| `readRolloutLedger` | validates every line off disk, then normalizes `realness_gated` to an explicit boolean |
| `assertMinted` / `assertMintedLines` | the explicit escape hatch for a hand-built or reconstructed line — grep it to enumerate every such site |

Readers, analysis, the ledger writer and the Harbor interchange keep taking the plain `RolloutLine`.

Where each invariant lives:

| invariant | enforced at | mechanism |
| --- | --- | --- |
| realness gate (anti-Goodhart) | `validateRolloutLine` (runtime) + the `MintedRolloutLine` brand (compile time) | `reward > 0` together with `realness_gated: true` is an INVALID line: it cannot be written to a ledger, read from one, minted, or handed to an exporter. Mint forces the reward to 0; `toSftRows` additionally refuses gated lines |
| every guard applies every check | `src/rollout/gate-checks.ts` | `GATE_CHECKS` is the one list of gate checks, and each of the four entry points (`validateRolloutLine`, `assertMinted`, `assertRewardGate`, `assertGateReport`) declares a TOTAL `GatePolicy` over it. Adding a check makes every policy a type error until it is wired, an entry point that skips one must write the reason in `omittedBecause(...)`, and each check's `tripwire` is fed to every entry point that claims to enforce it. Four rounds of leaks were all the same defect — a guard composing its checks by hand |
| never-screened ≠ screened-clean | `assertMinted` + `RealnessLabels` on every emitted row | `realness_gated: false` is the screen's VERDICT, so a producer with no screen was claiming "we looked and nothing fired". `realness_screened` separates the claims (`true` ran / `false` declared absent / `null` not stated) and travels beside `realness_gated` on every exported row shape. `assertMinted` refuses a positive reward carrying `realness_screened: false`; supervision-journal rows stay writable and readable, only promotion into training is closed |
| a line-less artifact names ONE invocation | `admitUngatedByInvocation` | `PreferenceTriple` / `PrmTrainingTriple` / `StepReward` carry run ids, and many invocations share a `run_id`. References resolve against `rollout_id` first and fall back to `run_id` only when that run holds exactly one invocation; an ambiguous reference DROPS the item and announces the count, a missing one throws. Keying on `run_id` alone was last-wins, which made the gate depend on array order |
| no hand-rolled score derivation | `src/rollout/score-derivation-guard.ts`, asserted by `reward-invariant.test.ts` | an AST walk over `src/**` flags every READ of `outcome.holdoutScore` / `outcome.searchScore` outside a counted allowlist. It replaced a line regex that seven ordinary reformattings walked past |
| split fail-closed | `isSplitEligible` / `trainingAdmission` at training exporters | only `search` ships by default. `allowHeldOutTrainingData` explicitly includes holdout; `splitFilter` explicitly selects a named slice. DPO supplied triples go through the same policy. |
| unlabeled ≠ zero | schema | `outcome.reward: null` is a labeled gap; reward-row and SFT exporters drop null, they never coerce it to 0 |
| unmeasured ≠ zero, at the record door | mint | `mintRolloutRows` throws a `ValidationError` naming the run and EVERY field the line is built from that the record does not carry: `costProvenance`, `tokenUsage` (+ `.input` / `.output`), `outcome` (+ `.raw`), `terminalOutcome`, `scenarioId`. The first, third and fifth were OPTIONAL through 0.125, so a ledger written then is full of records the TYPE calls complete. Absent provenance used to mint `cost.usd: 0` — the documented uncaptured sentinel published as a measurement — and an absent `terminalOutcome` or `outcome.raw` still minted a claim about a run nobody observed. The door refuses rather than normalising, because `is_completed` has no null to fall back to and only the producer knows whether `costUsd: 0` meant free or unbilled. `unmintableReasons(record)` reports the same list without throwing |
| capture gap is a finding | mint and exporters | A missing trace, last-LLM-context projection, capped middle steps, a trace span whose parent is missing from the capture (`Trajectory.missingParents`), or incomplete provider attempt sets `provenance.gap`. Known lossy projections also set `provenance.lossy_projection: true`, which training sinks exclude. A gap line may still be reconstructed by a separate explicit source lookup. The canonical ledger keeps them for audit. |
| attempt identity stays intact | mint | `provenance.search` retains the exact search cell attempt. Optional `evidenceOf(runId)` accepts a run-bound receipt and preserves every provider attempt, native session ID, process ID, outcome, and missing reason in `provenance.attempts`. A mismatched run ID or absent requested receipt is refused. |
| native reader loss is visible | readers | Claude JSONL reports malformed lines in `gaps`; Codex retains source hashes, malformed/torn records and capture gaps in `integrity`. Unknown token fields remain `null`. OpenCode SQLite rejects malformed message or part JSON and leaves unavailable session usage as `null`. The raw source remains authoritative. |
| scrub | release pipeline | `scrubLines` applies the 9 deterministic rules to every string before publication |

## Runtime capture receipts

Runtime spawn journals accept historical `event` envelopes and atomic `events` envelopes.
`readRuntimeSupervisorRun()` and the direct `parseSupervisorTree()` analyzer expand each group in order.
Every group member must be an object with a non-empty event kind; a malformed group contributes no events.
The file reader throws on corruption, while the direct analyzer counts the whole group as one invalid input row.
Empty groups are valid no-ops; the direct analyzer counts them under `journalIgnoredRowsByKind.events`.
`journalRows` counts non-empty input lines, while event counters count each member of a valid group.
Grouped resource evidence names its member as `journal.rows[N].events[I]`.
Flat analyzer journals remain supported, and unknown usage flags are preserved.

`readRuntimeSupervisorRun()` reads output references in journal order.
It reads retained execution results and terminal outputs through the same projector.
It projects duplicate references to the same node and address once.
It verifies the result JSON against its recorded content address.
It projects both Provider leaf receipts and Sandbox receipt arrays through one capture type.
Array entries keep their source order.
Each receipt keeps its JSON pointer within the result, including malformed values.
Unknown receipt fields and attempt metadata remain unchanged.

Worker receipts appear in `WorkerLogSource.workspaceCaptures` and the report's `economics.perWorker` rows.
Director receipts appear in `SupervisorRunSources.rootWorkspaceCaptures` and the report's `rootWorkspaceCaptures`.
`supervisorRunRolloutLines()` retains both in the corresponding node's `provenance.workspace_captures`.
The rollout ledger preserves the same records.

Each entry records the result address, local blob path, source pointer, receipt, attempts, provider coverage claim, incomplete reason, and projection gap.
`null` marks unavailable evidence.
Malformed values remain in `receipt`, with an explicit gap.
Missing files and mismatched content addresses also produce gaps.
Eval does not fetch or verify the referenced workspace archive.
Runtime owns archive custody and verification.

The provider's `coverageComplete` claim does not make a journal summary a complete transcript.
Summary rows have `provenance.lossy_projection: true` and remain excluded from training exports.
The rollout ledger keeps them for inspection.

Attempt identity is the pair `(executionId, ordinal)`.
Ordinals start at one and are contiguous within each execution.
Retries share an execution ID; distinct executions can each have ordinal one.
Validation preserves source order and rejects duplicate pairs or missing ordinals.

## Module map

| concern | file | entry points |
| --- | --- | --- |
| schema + validation | `src/rollout/schema.ts` | `RolloutLine`, `validateRolloutLine`, `assertRolloutLine`, `isTrainableSplit` |
| the gate checks themselves | `src/rollout/gate-checks.ts` | `GATE_CHECK_IDS`, `GATE_CHECKS`, `GATE_POLICIES`, `gateErrors(subject, policy)` — the one list every entry point draws from. The subject is the LINE (`{outcome, steps}`), not the outcome alone: a per-step reward is training signal and lives outside `outcome`. `readReward` / `payloadIsPopulated` are the total readers every check narrows through, so a value the gate cannot classify is refused rather than read as clean |
| ledger file API | `src/rollout/ledger.ts` | `writeRolloutLedger`, `appendRolloutLines`, `admitRolloutBatch`, `readRolloutLedger`, `readRolloutJournal` |
| minting from records | `src/rollout/mint.ts` | `mintRolloutRows(records, traceStore)`: RunRecord joined to trace via shared `runId`. `unmintableReasons(record)`: the same door's refusals, reported without throwing |
| harness-store intake | `src/rollout/readers/` | `openOpencodeDb` + `readOpencodeSessionMessages` (opencode sqlite), `findClaudeTranscripts` + `readClaudeTranscript` (Claude Code project JSONL), `parseClaudeTranscript` (retained JSONL text), `readCodexRollout` / `parseCodexRollout` (resolved Codex native file / retained text) |
| interchange | `src/rollout/interchange/harbor.ts` | `toHarborTrajectory` / `toHarborTrajectories` / `fromHarborTrajectory` / `relabelImportedSplit` (Harbor ATIF-v1.7); all root-exported as well as on the `/rollout` subpath |
| exporters | `src/rollout/exporters.ts` | `toSftRows`, `toRewardRows`, `toVerifiersRolloutOutputs` (Prime Intellect), `toRftItems` (OpenAI RFT), `toJsonl` |
| Tinker sink | `src/rollout/tinker.ts` | `toTinkerDatumRows`: captured tokens/logprobs to existing Tinker Datum, no training loop |
| RL exporters | `src/rl/exporters.ts` | `toDpoRows`, `toGrpoRows`, `toSftRows`, `toPrmRows`; all training inputs are `MintedRolloutLine[]` or line-referenced artifacts with explicit line context |
| release pipeline | `src/rollout/release/` | `scrubLines` (9 deterministic rules), `buildDatasetCard`, `buildHfDataset`, CLI `agent-eval rollout-release … [--push org/name]` |

## Schema decision table

The schema reconciles two prior producers: agent-eval's RunRecord-joined rollout rows (PR #410) and the bench rollout-ledger (agent-runtime PR #591).
Rule applied: where fields conflicted, RunRecord-derived semantics won; the ledger's wire shape (snake_case, sectioned) is the serialization.

| field | from | decision |
| --- | --- | --- |
| `schema: "tangle.rollout.v1"` | ledger | wire key is `schema` (PR #410's `format` key retired) |
| `rollout_id` / `parent_rollout_id` | ledger | minted lines use `runId` as `rollout_id` (deterministic; a search run's id is `cellId:attempt`); multi-agent producers mint UUIDs and point workers at their supervisor; a nested search run points at the run of the cell that contains the search |
| `run_id` | both | `RunRecord.runId` |
| `experiment_id`, `candidate_id` | PR #410 | required keys; `null` means the producer did not record the value |
| `generation`, `candidate_index` | ledger | search coordinates: node depth (`0` = the search root) and node registration order; `null` = not a search run. Mint fills both from `searchLineage` for a record with `search` coordinates and refuses such a record without it |
| `role` | ledger | enum extended with `agent` for solo eval runs (mint default) |
| `task.split` | conflict | **RunRecord semantics win**: `search` is the trainable pool; `dev` and `holdout` follow `RunSplitTag`; `canary` is retained for release checks |
| `task.seed`, `task.rep` | ledger | seed from `RunRecord.seed`; rep from the search cell for a search run, 0 for other minted runs |
| `policy.*` | ledger | + `prompt_hash`, `config_hash`, `agent_profile_cell_id` from PR #410's RunRecord provenance; `license_class` (`open-weight-api`, `restricted`, `evaluation-only`, `human`; absent = inferred from model and harness by `licenseClassOf`) |
| `messages` | ledger | canonical OpenAI chat-with-tools incl. `reasoning_content`; minted lines inline the final llm span's conversation |
| `steps` | PR #410 | optional trace-span projections (llm/tool), one per captured span in containment order, absent on harness-store-derived lines; a minted step carries its source `spanId` and, below a root, `parentSpanId` (optional, so earlier lines still validate) |
| `outcome.reward` | conflict | **merged**: `number \| null`; `null` means no verdict exists (a labeled gap, never 0 — interchange imports and unverdicted ledger lines carry it); minting requires an explicit RunRecord task score and rejects execution-only records instead of labeling them 0; realness-gated scores are forced to 0 |
| `outcome.realness_gated` | PR #410 | required boolean; the anti-Goodhart gate travels into the data, the validator refuses it beside a positive reward, and SFT export refuses gated lines outright. `outcome.realness_screened` rides beside it (optional tri-state) so a screened-clean reward is distinguishable from a never-screened one |
| `outcome.reward_source` / `verdict` / `metrics` | ledger | unchanged; mint fills `metrics` from `RunRecord.outcome.raw` |
| `outcome.is_completed` / `is_truncated` / `error` | conflict | mint derives terminal fields from the required `RunRecord.terminalOutcome`; producers use the explicit `unknown` value when terminal evidence is unavailable |
| `cost.*` | ledger | superset of PR #410's costUsd/totalTokens; `cost.usd` is `null` unless `costProvenance.kind` is `observed` or `estimated`: an `uncaptured` cost is unknown and a `lower-bound` cost is only a floor (never a fake 0, never a floor read as a total) |
| `artifacts.*`, `provenance.*` | ledger | `provenance.capture` gains `mint` alongside `settle-time` / `backfill`; minted lines set `artifacts.transcript_ref` to `trace:<traceId>` from `RunRecord.traceRef` |
| gap discipline | ledger | records without trace spans become labeled gap lines (`messages: []`, `provenance.gap`) AND are listed in `missingTraces`; PR #410's silent skip retired |

## Export filters (fail-closed)

- SFT, reward rows, Verifiers, and RFT default to completed, non-truncated, error-free, ungated `search` runs with reward greater than `0`.
- `minimumQualityExclusive` can raise the quality floor.
- Held-out rows require `allowHeldOutTrainingData: true`.
- Every license class trains by default; `allowLicenseClasses` re-cuts an export to the named classes.
- SFT also requires a non-empty transcript.
- Reward rows require a non-empty user prompt.
- Verifiers requires both prompt and completion turns.
- RFT requires prompt turns before the first assistant turn.
- Verifiers / RFT additionally accept `gatedLines: 'zero-and-flag'` — the dataset release's declared disposition — which keeps realness-gated lines and honest failures in the output at their non-positive reward with the gate stated on the row (`info.realness_gated`, `reference.realness_gated`): the reward in those formats is a signed learning signal, and dropping the gamed population would bias the negatives toward honest failures while hiding the gaming from the buyer. The split policy is NOT relaxed by the disposition.
  Reward rows carry the same flag at `metadata.realness_gated`, and SFT rows carry it too even though it is always `false` there.
  Every one of those four shapes also carries `realness_screened` beside it (`RealnessLabels`): the verdict alone cannot say whether a screen ever ran, and a row stating one claim without the other is what let never-screened rewards read as clean.
- Harbor ATIF export: no filter, because the format carries no reward at all — it is an interchange/audit sink, never a training-data door. A realness-gated line is exported with the gate stated in `notes` and in `extra.tangle.outcome.realness_gated`.
- Release (`rollout-release`): trainable split only; proposer lines dropped unless `--include-proposers`; any line with a secret or private detail (`privacyHit`: provider keys including `sk-tan` and `sk-ant-oat01`, env secrets, bearer tokens, private keys, high-entropy strings, emails, phones, postal addresses, `--denylist` terms) dropped whole and counted by rule in `scrub-report.json`; every string value scrubbed by the 9 deterministic rules (idempotent, so a second pass counts zero); `--push` requires `huggingface-cli` + `HF_TOKEN` and never prints the token.
  The per-format gate disposition is stated once as data in `src/rollout/release/gate-report.ts` (`sft: exclude`, everything else `zero-and-flag`), the build measures the rows it is about to write against it, and it writes nothing at all if any config would ship a gated row above reward 0, any positive number that reward was derived from, or a positive reward whose producer declared no screen ran on it.
  Those refusals are not listed in that file: it iterates `GATE_CHECK_IDS` under `GATE_POLICIES.assertGateReport`, so a check added anywhere in the package reaches the last door before a public dataset by default.
- Property tests (`src/rollout/gate-properties.test.ts`) hold the whole exporter surface by GENERATION rather than by example: containment (no gated run's number reaches any exporter, through the minted door AND the raw object-literal door), order independence (leak 1 stated as a law — reordering the input changes no output), and idempotence (the gating transform and the Harbor round-trip). 1000 cases per property by default, `GATE_PROPERTY_RUNS` to raise it; the exporter registry there is a total map, so a new exporter with no probe does not compile.
  The dataset card does not assert anything about the gate — it renders the measured counts (`BuildSummary.gate`) and throws when they disagree with the lines it describes, so a README cannot drift from the data files beside it.

## Harbor ATIF-v1.7 interchange

[Agent Trajectory Interchange Format](https://www.harborframework.com/docs/agents/trajectory-format) (normative RFC: `harbor-framework/harbor`) is the portability format for agent trajectories.
It is both a source and a sink of the hourglass, and it sits below the waist in both directions: `toHarborTrajectory` reads `RolloutLine[]`, `fromHarborTrajectory` writes `RolloutLine[]`.

**ATIF models no reward, no judge verdict, and no task/split coordinates.**
Everything else follows from that one fact.

| our field | ATIF | note |
| --- | --- | --- |
| `rollout_id` | `trajectory_id` | required by the spec on every embedded subagent |
| `parent_rollout_id` | tree placement in `subagent_trajectories` | our flat edge becomes ATIF's embedding; import flattens it back |
| `run_id` | `session_id` | ATIF's session is RUN-scoped, and `run_id` is our run-scoped coordinate; every node of an episode carries it, and two roots of one run therefore group as one session |
| `policy.harness` / `harness_version` | `agent.name` / `agent.version` | ATIF requires both as strings; a null becomes `unknown` / `0.0.0` and is restored exactly from escrow, never guessed back |
| `policy.model` | `agent.model_name` + `step.model_name` | |
| `tool_defs` | `agent.tool_definitions` | byte-identical OpenAI function schema, zero transform |
| `messages[]` | `steps[]` | coalescing fold: ATIF has no `tool` source, so a tool result becomes an `observation.results[]` entry on the step that DECLARED its `tool_call_id` (RFC MUST rule 2), never on whichever step happened to precede it |
| `ChatMessage.is_copied_context` | `step.is_copied_context` | RFC rule 7: a turn copied in from another trajectory. Native field both ways; SFT retains conditioning and assigns copied assistant turns weight 0 |
| `ChatToolCall.function.arguments` (string) | `tool_calls[].arguments` (object) | the raw string is kept in the call's `extra` so a malformed argument blob round-trips verbatim instead of being normalized |
| `cost.usd` / `tokens_in` / `tokens_out` / `cache_read` | `final_metrics.total_*` | omitted, never 0, when not captured |
| `cost.tokens_reasoning` / `cache_write` / `wall_s` / `llm_call_count` | `final_metrics.extra.*` | no ATIF field; `reasoning_tokens` is the key the RFC's own example uses |
| `steps[]` (span projections) | `extra.tangle.spans` + `step.metrics` / `step.llm_call_count` | the whole span stays escrowed (ATIF steps are conversation turns, and folding spans in would double-count the run), but the four RL fields ALSO ride ATIF's native per-step channel — a field only our own reader can see is not an interchange field. Escrow wins on import; the native channel is what a foreign document is read through |
| `task.*`, `policy.*`, `artifacts.*`, `provenance.*`, `role`, ids | `extra.tangle.*` | namespaced escrow; a foreign reader ignores it, our round-trip is exact |
| `outcome.realness_gated` | `extra.tangle.outcome.realness_gated` + `notes` | stated in prose too, because a consumer that ignores `extra` would otherwise see a gamed trajectory with nothing marking it |
| `outcome.reward` / `reward_source` / `verdict` | — **dropped** | not escrowed either: a third party must not be able to mistake an agent-eval judge score for something ATIF sanctioned |

Import consequences, all deliberate:

- Every imported line is **unlabeled**: `reward`, `reward_source` and `verdict` are `null` and `provenance.gap` says `imported from Harbor ATIF; no verdict`. That is the existing "null reward is a labeled gap, never 0" rule — an imported trajectory becomes a training example only once a judge scores it.
- **Every** imported trajectory lands on **`holdout`**, whatever the document says. `extra.tangle` is namespaced, not authenticated: a hand-written or third-party file can set `task.split: 'search'` as easily as our exporter can, and honouring it made "this file says so" enough to reach a training export. Promoting an import to a trainable split is a separate, greppable act — `relabelImportedSplit(lines, split)` — so `grep relabelImportedSplit` enumerates every place foreign data was declared trainable. The claim itself is not destroyed; it stays readable in the source document.
- Round-tripping is **idempotent**: `provenance.gap` is composed as a de-duplicated ordered set (it used to accrete one copy of the import note per pass), and every imported `ChatMessage` is emitted with keys in the canonical schema order, so a ledger hashed on serialized bytes sees no diff on further passes. The first import may re-order a producer's keys — that is the canonicalization.
- We do not synthesize `observation.subagent_trajectory_ref` on export. Our ledger records which *invocation* spawned a worker, not which *step* did; attaching the ref to a guessed step would fabricate a causal claim. The edge lives in the child's escrowed `parent_rollout_id`.
- Multimodal `ContentPart[]` flattens to text (our chat content is `string | null`); image parts become a `[image <media_type> <path>]` marker rather than being dropped silently.
- A cycle in `parent_rollout_id` or `subagent_trajectories` throws instead of emitting zero documents or recursing forever.

### Fields adopted from ATIF

Four optional fields were added to our schema because ATIF carries real RL signal we were not capturing.
All are optional and never back-filled, so every ledger written before they existed still validates: absent means "not captured", which is a different claim from `0` or `[]`.

| field | on | why |
| --- | --- | --- |
| `logprobs` | `RolloutStep` | per-completion-token log probabilities — required for off-policy correction when the rollout came from a different policy than the one being trained |
| `completion_token_ids` | `RolloutStep` | exact completion tokenization; removes the ambiguity of re-tokenizing text at train time |
| `prompt_token_ids` | `RolloutStep` | exact prompt tokenization |
| `llm_call_count` | `RolloutStep` and `RolloutCostBlock` | inferences per span and per invocation; `0` means deterministic dispatch with no model call |
| `is_copied_context` | `ChatMessage` | SFT keeps copied turns as conditioning: copied assistant turns have `weight: 0` and authored ones `weight: 1`, and the row's `message_loss_mask` has one entry per message, 0 for every copied message. Removing copied turns can orphan tool results or change the task. A trainer that reads neither field is unsafe for copied-context rows. |

The per-step four (`logprobs`, `completion_token_ids`, `prompt_token_ids`, `llm_call_count`) are wired through the interchange in BOTH directions on ATIF's own `step.metrics` / `step.llm_call_count`, not only in our escrow.
Export matches the k-th `llm` span to the k-th agent step; import prefers the escrow when it exists and falls back to the native channel, which is the only thing a Harbor-native producer writes.
A step carrying none of the four produces no span — absent stays absent.

### Why there is no Letta converter

Letta's trajectory-v1 is a strict subset of what we need from ATIF for this purpose: no per-step or aggregate cost, no multi-agent/subagent structure, and no token-id or logprob channel.
A Letta sink would therefore carry strictly less than the ATIF one while adding a second format to keep correct against schema drift.
Do not add one without a concrete consumer that reads Letta and cannot read ATIF.

### Read retained Claude transcripts

Use `parseClaudeTranscript(raw, options)` from `@tangle-network/agent-eval/rollout` for JSONL already resolved from a retained artifact.
It returns the same messages, tool calls/results, usage and source gaps as `readClaudeTranscript(path, options)`.
Set `includeSidechain: true` when reading a native subagent transcript.
The caller retains the original bytes and verifies their artifact identity before parsing.
This parser does not read CAS, store another copy, redact content or establish capture completeness.

### Read retained Codex rollouts

`readCodexRollout(path, options)` and `parseCodexRollout(raw, source, options)` from
`@tangle-network/agent-eval/rollout` use the existing `harness-sessions` Codex
reader and chat projection. `source` is that reader's `SessionInputInit`: retain
the known native session ID and artifact label when reading an in-memory copy.
Both paths preserve source hashes, parse gaps, truncation, parent identity and
the SDK's inferred ending in `integrity` / `ending`. An inferred ending is not
independent proof that a task succeeded or that the capture is complete.

`usage` is the SDK's normalized session usage, whose cumulative counter wins
over per-response sums. Its `input` excludes `cached_input_tokens`; separately
reported cache counts and unknown channels pass through unchanged. No dollar
price is invented. Codex's
`turn_context` records a configured model, so `requestedModel` retains it while
`model` stays null unless the source establishes a provider/session response.
`modelSource` states that distinction.

Resolve recent sessions from their live stores and older artifacts through the
existing trace-archive session catalog and its `archive.py restore --path …
--target …` path into owner-approved scratch on `/mnt/traces`. The caller owns
that resolution and custody; these readers only accept a named file or text,
never crawl an archive or create another store. Keep original artifact identity
and review redaction before sharing. Feed the returned messages through the
existing rollout mint/ledger APIs; the reader supplies no reward, split,
training eligibility or permission to export Claude/Codex data for training.

## Tinker RL Datums

`toTinkerDatumRows` on `/rollout` consumes canonical minted lines and captured
`llm` steps. It emits Tinker's existing text-only `Datum` shape with exactly
`target_tokens`, `logprobs`, and `advantages`, shifted by one token and masked on
prompt positions. Its attribution envelope keeps rollout/run/task/step identity;
only `row.datum` belongs in the external SDK request.

Tinker owns sampling, forward/backward and optimizer updates. The caller supplies
an explicit advantage function and matching offline token decoder. Eval does not
fetch credentials, install Tinker, start environments, re-tokenize text, invent
sampling logprobs or train. Unknown reward is excluded; a completed honest zero
or negative reward is retained. Gated, lossy, errored and incomplete rows are
excluded. Search is eligible; held-out data requires the existing explicit
opt-in. Dev/canary do not enter this training sink.

Missing, empty or misaligned token data, multi-call steps, copied context without
a captured token mask, duplicate rollout IDs and model mismatch refuse the batch.
The existing scrub/share-safety owners check recorded text and decoded tokens.
Content requiring changes is refused: redacting text while transmitting its
original token IDs would leak the removed content and corrupt alignment.

The [scripted Harbor recipe](../examples/tinker-rollouts/) runs only through the
caller's admitted executor and existing Harbor adapter/verifier. Scripted actions
have no sampled model logprobs and produce no training Datums. Twenty metadata
candidates are not20 runnable environments; unavailable actual environments leave
the requested dry run blocked. The recipe and loopback proof are not a claim of
paid Tinker qualification or an executed20-environment campaign.

See Tinker's official [loss layout](https://tinker-docs.thinkingmachines.ai/tinker/losses/)
and [Datum API](https://tinker-docs.thinkingmachines.ai/tinker/api-reference/types/datum/).


## Training admission and conditioning

`trainingAdmission(line, purpose, options)` owns split and capture eligibility for
SFT (`imitation`), DPO/PRM/Tinker (`preference`), and offline GRPO/Verifiers/RFT (`reward`). Every mode
excludes known lossy capture, unfinished or truncated execution, missing reward,
and disallowed license classes. Imitation requires a clean positive result and a
new assistant target; preferences may compare completed honest failures; reward
training retains screened gaming at its cleared nonpositive reward. A claimed
positive score alongside an executor error is excluded in every mode. These are
format eligibility rules, not approval to run a trainer or an on-policy guarantee.

Verifiers and RFT's batch `gatedLines: 'zero-and-flag'` mode uses this same admission,
including release builds. It keeps eligible nonpositive examples without admitting incomplete,
unscored, truncated, unlicensed or unresolved native capture. Tinker also uses the common
attempt/native-capture checks, then applies its stricter error-free token/logprob requirements.
Both paths honor `allowLicenseClasses` and `onAdmission`. Single-row projection functions
remain format adapters; use the batch exporters to select a training population.

Pass `onAdmission` to observe each considered invocation and its exclusion reason.
`buildRlDataset` writes `admission.jsonl`, per-format unique-invocation counts and
reasons, and `sourceSha256` binding the entire canonical input. The digest hashes
the sorted canonical row digests, retaining per-row event order
while remaining independent of corpus order. Duplicate rollout IDs are refused
before accounting or export, so conflicting aliases cannot hide an exclusion. DPO considers the
invocations referenced by its supplied triples; other formats consider all input
lines. Eligible invocation counts differ from emitted row counts: DPO needs both
sides, GRPO needs at least two comparable completions, and an SFT adapter may apply
an additional caller filter. The source journal remains the owner of excluded
trajectories; the bundle does not make a second raw evidence store.

SFT retains the complete ordered conditioning, including copied user/tool turns
and assistant tool invocations. Copied assistant turns carry `weight: 0`; newly
authored assistant turns carry `weight: 1`. Every row also carries
`message_loss_mask`, one 0/1 per message decided by the same rule: 0 for a
copied message, 1 otherwise. Tool calls and results are validated
on this complete conversation, and `tools` carries canonical `tool_defs` on both
SFT exporter paths. `mintRolloutRows` accepts `toolDefsOf(runId)` for schemas
captured by the execution owner; missing declared schemas are refused, and no
schema is inferred from a tool name or arguments. Imitation admission refuses a
tool-calling conversation unless every called tool has a matching captured
parameter schema, including when the copied call itself has weight 0. Native
formats without tool schemas stay auditable and require a source-backed schema
join before SFT; the exporter never fills this gap with a placeholder. Native
intake projects a static inventory only when every assistant response names a
complete, identical recorded inventory. Later snapshots never supply earlier
responses, and changing inventories are not combined. `provenance.tool_definitions_gap`
preserves the reason a static imitation row cannot represent that conditioning.
Direct native intake also preserves parser gaps and truncation, so adding a
task label cannot turn partial capture into training evidence. Tokenization and loss-mask
application remain the trainer's responsibility.

Which shipped consumer reads which field:

- prime-rl SFT (`examples/fine-tune-with-prime-rl`) reads the `message_loss_mask`
  column by default (`data.columns.message_loss_mask`). It needs one boolean or 0/1
  per message; 0 removes that message from the loss and keeps it as context. A 1
  only keeps prime-rl's role mask, so authored system, user and tool turns stay
  untrained under its defaults. It does not read `weight`.
- PrimeIntellect `renderers` (`examples/publish-rl-dataset`): pass the row's
  list as `build_training_sample(..., message_loss_mask=row["message_loss_mask"])`;
  the same per-message rule applies. It does not read `weight`.
- `toTinkerDatumRows` does not consume SFT rows; it refuses any line with copied
  context because the line has no captured token mask.
- The `rollout-release` HF dataset ships both fields and names no trainer.

A trainer that reads neither `weight` nor `message_loss_mask` is unsafe for
copied-context rows: it imitates copied assistant turns as if this run wrote them.

GRPO and SFT gap lookups default to run identity for solo episodes. When a run
contains multiple invocations, use `lookupBy: 'rollout'` and resolve the exact
`rollout_id`; ambiguous run-only lookups are refused. GRPO retains rollout IDs
beside its run IDs. Equal flat prompt text is checked before preference/group
export; callers still select comparable task and policy populations.

## Attempt-bound Runtime projection

`runtimeRunRolloutLines(runDir, options)` accepts declared `suite`, `instanceId`
and `split` metadata. Use the benchmark's stable case identity and partition;
the reader does not infer a training partition from an outcome. Missing or
structured execution inputs are retained explicitly: object inputs stay complete
JSON instead of losing every field except `instruction` or `prompt`.

When the execution owner knows the root is a deterministic controller, pass
`rootTranscript: 'not-applicable'`. The reader still records missing worker
transcripts and checks for root execution evidence. Workspace and reward gaps
retain their own status.

Execution event streams are audit projections and remain lossy even when they
contain tool calls. A full native join uses `readNativeTranscript(request)`,
injected by the execution owner. Eval reads each content-addressed
`execution-evidence` wrapper, checks node/task/result, the enclosing spawn root or its declared `ownedTreeRoot`,
and `execution-bound` attempt identity, then asks the loader to verify the receipt, archive bytes,
exact native family and binding. Runtime's verified reader can implement this
callback without an Eval dependency on Runtime. No loader or an unavailable
receipt remains an explicit gap. A later missing attempt cannot be discharged by
an earlier complete one. A later verified receipt can repair an earlier explicitly
unavailable receipt only for the same execution index, root, attempt, task and
result identity. The original record and gap stay visible with `resolved_by`;
binding/integrity failures and conflicting snapshots are never repaired this way. Normalized native parse gaps, unfinished sessions and
missing child sessions also prevent a complete projection.

`provenance.native_captures` retains each attempt's source references and
verification result. Repeated cumulative snapshots replace the same native
session prefix only after proving conversation and parent/child identity continuity.
Shorter or conflicting snapshots leave the prior content intact, retain both source
references, and mark the projection lossy. Native child sessions become separate rows with parent links and
no invented task reward. The receipt establishes capture integrity, not task
success, policy licensing, tool definitions absent from the native format, or
provider response log probabilities. Those remain separate source contracts.

## Idempotent settlement admission

`admitRolloutBatch(directory, {key, sourceDigest, projection}, lines)` retains a
canonical journal batch and returns `{disposition, receipt}` with its digest and
rows path. Use a stable source snapshot identity and projection version, and a
stable capture timestamp. Repeating an identical key/content returns `existing`;
a different source, projection or content under that key is refused. The
existing ledger lock and atomic fsynced writer publish rows before their commit
receipt, so an interrupted identical admission can finish without duplicate
rows. Retained rows are verified before an existing receipt is acknowledged.
Only receipt-bearing batches are committed; incomplete staging is not a dataset
seal. The receipt binds rows and source/projection identity, and does not confer
training eligibility. Read retained rows with `readRolloutJournal`; mint or screen
then use the training exporters for algorithm-specific selection.


The maintained `Dataset` scenario collection is also available as a value export
from the package root, alongside its existing manifest/scenario types. Its
content-hashed partitions can reference these retained rollout batches; this
module does not introduce another scenario collection implementation.
