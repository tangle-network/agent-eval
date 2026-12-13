# Rollout: `tangle.rollout.v1`

`@tangle-network/agent-eval/rollout` is the single owner of the `tangle.rollout.v1` training-row serialization.
One JSONL line per agent invocation, with the full transcript inline, a single scalar reward, and fail-closed split labels.
No other package may write rollout rows; domain repos (e.g. the bench swe-arena backfill) construct lines from their own joins and serialize them exclusively through this module's `writeRolloutLedger` / `appendRolloutLines`.

## The hourglass: sources → waist → sinks

Many producers, one waist, many consumers. Every invariant is enforced once at the waist so no sink is reached by a path that skips it. Sources produce a `RolloutLine`; sinks consume `MintedRolloutLine[]` only—no sink reads a `RunRecord` or `TraceStore`.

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

## Minted lines and invariants

`MintedRolloutLine` is `RolloutLine` plus a nominal brand. Only `mintRolloutRows`, `readRolloutLedger`, and `assertMinted` / `assertMintedLines` mint it. Readers and Harbor interchange keep plain `RolloutLine`.

Key invariants (enforced at the waist):

- Realness gate: `reward > 0` with `realness_gated: true` is invalid; mint forces reward 0; `toSftRows` refuses gated lines. `GATE_CHECKS` is the one list every entry point must cover via a total `GatePolicy`.
- `realness_screened` travels beside `realness_gated`; `assertMinted` refuses positive reward with `realness_screened: false`.
- Line-less artifacts resolve by `rollout_id` first; `run_id` fallback only when that run holds exactly one invocation (`admitUngatedByInvocation`).
- Score-derivation AST guard forbids reading `outcome.holdoutScore` / `outcome.searchScore` outside the allowlist.
- Split fail-closed: only `search` trains by default; unlabeled reward stays `null`, never coerced to 0; mint throws rather than inventing unmeasured cost/tokens/outcomes.
- Capture gaps and lossy projections stay on the ledger for audit and are excluded from training sinks. `scrubLines` applies nine deterministic rules before publication.

See [`src/rollout/gate-checks.ts`](../src/rollout/gate-checks.ts) and [`src/rollout/mint.ts`](../src/rollout/mint.ts).

## Export filters (fail-closed)

SFT, reward rows, Verifiers, and RFT default to completed, non-truncated, error-free, ungated `search` runs with reward greater than `0`. Raise the floor with `minimumQualityExclusive`. Held-out needs `allowHeldOutTrainingData: true`. `allowLicenseClasses` re-cuts license classes. SFT needs a non-empty transcript; reward rows need a user prompt; Verifiers needs prompt and completion; RFT needs prompt turns before the first assistant turn.

Verifiers / RFT may use `gatedLines: 'zero-and-flag'` so gated and honest failures stay at non-positive reward with `realness_gated` / `realness_screened` stated on the row. Harbor ATIF has no reward filter—it is interchange, not a training door. Release (`rollout-release`) trains the trainable split only, drops `privacyHit` lines, scrubs every string, and refuses to ship gated positive rewards via `assertGateReport`. Property tests cover containment, order independence, and idempotence (`src/rollout/gate-properties.test.ts`). See [`src/rollout/exporters.ts`](../src/rollout/exporters.ts) and [`src/rollout/release/`](../src/rollout/release/).

## Harbor ATIF-v1.7 interchange

[ATIF](https://www.harborframework.com/docs/agents/trajectory-format) is both a source and a sink. `toHarborTrajectory` / `fromHarborTrajectory` round-trip `RolloutLine[]`. ATIF models no reward, judge verdict, or task/split coordinates—those are dropped on export (not escrowed). Escrow lives under `extra.tangle.*`.

Import consequences: every imported line is unlabeled (`reward`/`verdict` null with a provenance gap); every import lands on `holdout` until `relabelImportedSplit(lines, split)`; round-trips are idempotent; subagent refs are not fabricated onto guessed steps; multimodal content flattens to text markers; parent cycles throw. Tests: [`src/rollout/interchange/harbor.test.ts`](../src/rollout/interchange/harbor.test.ts).

### Read retained Claude and Codex transcripts

`parseClaudeTranscript(raw, options)` matches `readClaudeTranscript(path, options)` for retained JSONL. Set `includeSidechain: true` for native subagent transcripts. The caller retains original bytes and verifies artifact identity; the parser does not read CAS, redact, or certify completeness.

`readCodexRollout` / `parseCodexRollout` preserve source hashes, parse gaps, truncation, parent identity, and ending in `integrity` / `ending`. An inferred ending is not task success. Usage keeps the SDK cumulative counter; no dollar price is invented. Feed messages through mint/ledger APIs—the readers supply no reward, split, or training eligibility.

## Tinker RL Datums

`toTinkerDatumRows` emits Tinker's text-only `Datum` with `target_tokens`, `logprobs`, and `advantages`, shifted and prompt-masked. Eval does not fetch credentials, install Tinker, re-tokenize, invent logprobs, or train. Excludes gated, lossy, errored, incomplete, and unknown-reward rows; held-out needs the existing opt-in. Misaligned tokens, multi-call steps, copied context without a token mask, duplicates, and model mismatch refuse the batch. Content that would need redaction while keeping original token IDs is refused. The [scripted Harbor recipe](../examples/tinker-rollouts/) is not paid Tinker qualification. See Tinker's [loss layout](https://tinker-docs.thinkingmachines.ai/tinker/losses/) and [Datum API](https://tinker-docs.thinkingmachines.ai/tinker/api-reference/types/datum/).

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

A nested driver's row sums its own meters in the journal tree it owns. Its
parent's copy of the inference and its settlement for delegated work contribute
to subtree accounting. A leaf uses its own settled spend. Each token and cache
counter requires a measurement on every contributing receipt. A bookkeeping
row with zero prompt tokens preserves known cache counts without supplying
a measurement of its own. USD requires a known price throughout.
The run report totals direct child settlements and transfers into the root tree.

A driver row with `cost.token_scope: 'invocation'` identifies its own token
counts for organization features. Older rows without that scope can leave a
nested supervisor's token share unknown.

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

`admitRolloutBatch(directory, {key, sourceDigest, projection}, lines)` retains a canonical journal batch and returns `{disposition, receipt}`. Identical key/content returns `existing`; a different source, projection, or content under that key is refused. Only receipt-bearing batches commit; the receipt binds rows and identity and does not confer training eligibility. Read with `readRolloutJournal`; mint or screen, then use training exporters. `Dataset` partitions may reference retained batches.
