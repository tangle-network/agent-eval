# Real-work benchmark builder

`src/real-work/` builds a benchmark of real work from git history. A task starts at the code just before a merged change, holds back the tests that change added or changed, and is graded by them. Every candidate merge in the window becomes a task or carries the reason it was rejected.

```sh
agent-eval real-work build real-work.config.json
```

From an agent-eval checkout, after `pnpm install --frozen-lockfile` and `pnpm build`, the same command is `node dist/cli.js real-work build real-work.config.json`; it runs on Node 22 and later. `build` runs every stage. `census`, `build-env`, `grade`, `laterfix`, `timecut`, `seal` and `report` run the incomplete stages up to that one. Progress persists in `<outDir>/.work/state.json` and is checkpointed after every candidate, so a stopped build resumes; `gradeBatchSize` bounds how many buildable candidates one invocation grades. The schema in [`src/real-work/config.ts`](../src/real-work/config.ts) owns every config field and default.

The builder records its own commit in the manifest: HEAD of the agent-eval checkout running it. An installed package is not a checkout, so it needs `builderCommit` in the config, and a `builderCommit` that disagrees with the checkout is refused.

## Stages

| Stage | What it does | Module |
| --- | --- | --- |
| census | Every first-parent merge on each default branch in the window is a candidate. The repository is cached as a bare clone and fetched again on every census. | [`git-history.ts`](../src/real-work/git-history.ts) |
| build-env | The repository's build runs twice, in two clean checkouts of the snapshot, from the frozen lockfile. | [`environment.ts`](../src/real-work/environment.ts) |
| grade | Red and green receipts, three runs each, with the grader mounted read-only. | [`receipts.ts`](../src/real-work/receipts.ts), [`grader.ts`](../src/real-work/grader.ts) |
| laterfix | A later merge that fixes the change becomes its hidden grader. | [`later-fix.ts`](../src/real-work/later-fix.ts) |
| timecut | The solver's repository is cut at the snapshot and canaries are planted and probed. | [`time-cut.ts`](../src/real-work/time-cut.ts) |
| solve | Oracle, null and middle-model cells, each graded on a fresh clone holding the solver's change. | [`solvers.ts`](../src/real-work/solvers.ts), [`harness.ts`](../src/real-work/harness.ts) |
| retrieval | The notes-only control, graded the same way; a task it solves is dropped. | [`solvers.ts`](../src/real-work/solvers.ts) |
| probe | With `graderProbe` in the config, whether each grader accepts wrong work. | [`grader-probe.ts`](../src/real-work/grader-probe.ts) |
| audit | Red and green rerun on a sample, recorded under the configured auditor. | [`pipeline.ts`](../src/real-work/pipeline.ts) |
| seal | Train, selection and test splits by task id, continuous with the prior release, and the test-set digest. | [`seal.ts`](../src/real-work/seal.ts) |
| report | The delivered pages. | [`report.ts`](../src/real-work/report.ts) |

## Rejection reasons

Before any environment is built, a candidate is `no-tests` when it touches no test path, `too-large` when it adds more than `maxAddedLines` lines or touches more than `maxFiles` files, and `generated-only` when every non-test file it touches is under a `generatedOnly` path. A repository without a gate makes its candidates `no-gate`.

Each environment installs from the lockfile frozen at the candidate's own snapshot, so one repository's tasks may span lockfile eras; the task page records `lockfile`, `lockfileAt` (the snapshot) and `lockfileSha256`. A candidate is `env-unbuildable` when its snapshot has no lockfile, when the repository declares no build command, when either build fails, when the two builds disagree on a digest, or when the environment fails to install before a graded run.

Grading rejects a candidate as `no-tests` when the merged change's run reports no test, `tests-flaky` when the three runs of a receipt disagree, the snapshot's run fails without naming a failing test, or a test failing red does not pass green, `already-passes` when the snapshot passes, `generated-only` when the change touches only test files, `merged-fails` when the merged change does not pass, and `duplicate` when its merged commit is already a task. The retrieval stage moves a task it solves to `answer-in-notes`.

## Grader and receipts

A test path is a file under a `test`, `tests`, `__tests__`, `spec`, `acceptance` or `fixtures` directory, or a file named `*.test.*`, `*.spec.*`, `*_test.*` or `test_*.py`. The grader is the repository's gate restricted to the change's test paths: appended as arguments (`gate.mode: "argv"`), passed in `TEST_FILES` (`"env"`), or not restricted (`"none"`). The gate runs exactly as configured, through no shell. `runner` selects the parser for its output: `jest`, `vitest` (whose JSON report is read from `--outputFile`, added when the gate names none), `tap`, `cargo`, `pytest` or `go`. Output the parser cannot read reports no tests.

A receipt is one verdict repeated three times. Each run resets the checkout (`clean -fdx`, `checkout --force`, `reset --hard`), installs the environment, mounts the grader read-only and runs the gate. Red applies nothing; green applies the merged commit. Before the gate runs, the vitest report path is deleted, so only a report this run wrote is read. The verdict is the first failing run's, and `runs` keeps every run so disagreement is visible. `receiptDigest` is the canonical digest ([`ledger-core/canonical.ts`](../src/ledger-core/canonical.ts)) of the receipt without that field, so a reader recomputes it from the JSON. `host` names the configured host kind (`local` by default) and id (this machine's hostname by default), and a fresh `runId` per receipt.

## Later fixes

A later fix is a merge on the default branch within seven days after the change and before `builtAt`, touching a source file the change touched, with test files the change does not hold back. A source path is neither a test path nor a doc (`docs/`, `doc/`, `README*`, `*.md`, `*.mdx`, `*.rst`, `*.txt`), changelog (`CHANGELOG*`, `.changeset/`), manifest or lockfile, generated docs index (`codemap.json`, `llms*.txt`), `.github/` path or `generatedOnly` path; `NON_SOURCE_PATH` in [`grader.ts`](../src/real-work/grader.ts) owns the list. `laterFix.sharedSourcePaths` lists the shared source paths.

Three receipts of the fix's tests decide, each over three agreeing runs; any other outcome leaves the task ordinary:

- `merged`: the shipped change fails them, on assertions. A test the fix's run executed that never ran on the shipped change (its file failed to load), or a failure that reads as a load or binding error (a module not found, a name not exported or not defined), disqualifies the fix.
- `snapshot`: the snapshot alone (`appliedCommit` null) fails them, so doing nothing cannot pass.
- `fix`: the fix's own diff applied onto the shipped change passes them. `appliedCommit` is the fix and `appliedOnto` the shipped change; a diff that does not apply leaves the task ordinary.

Solvers on a later-fix task are graded by the hidden grader, so an oracle that replays the shipped change fails there. Its prompt says grading uses held-back tests beyond the change's own, without naming them.

### Reading a candidate later fix

A receipt needs a fix that brings tests. A pair without them is read instead, in [`later-fix.ts`](../src/real-work/later-fix.ts). `laterFixPair` takes the lines the later merge removed that the earlier merge added, by path and exact text, and both diffs on those paths. `churnOnly` settles a pair without a reading when every removed line reappears in the later patch once whitespace, separators and quote style outside string literals are ignored (`format`; a changed string value, or a template turned into a plain string, is read), or under one consistent identifier mapping (`rename`) in which no keyword changes, each old name is gone from the added lines and each new name was absent from the code it replaces (swapping in a name already in use is read). Otherwise `confirmLaterFix` makes one call with `LATER_FIX_READING_SYSTEM` and `laterFixReadingInput(pair)`, and `readingConfirms` accepts the reply only when it is a `defect-fix` or `revert`, names the defect, and quotes one of the removed lines. A reply that holds no reading, including a fix that omits its defect or quoted line, is unknown, never a no. The reader is the caller's: any model call `(system, user) => Promise<string>`.

## Time cut and canaries

The solver's repository is one orphan commit of the snapshot tree, dated at the snapshot, with every held-back test removed. Remotes, branches, tags and reflogs are deleted and unreachable objects pruned, and the cut throws if a later commit or the original snapshot survives. Receipts and audits use the original snapshot from the builder's cache.

The four stores under `stores.root` are `memory.json`, `knowledge/`, `docs/` and `history.jsonl`. For every task the builder writes a fresh random token into each store, so point `stores.root` at a copy. The probe requires each token to be findable in its store and counts its occurrences in the solver's context: the prompt and every file of the solver's repository. `solverContextSha256` is the canonical digest of `{prompt, files}`, where `files` holds the sorted `[path, sha256]` pairs. The builder gives a solver no search index, so `timeCut.indexes` is empty.

Solvers run in clones of the solver repository under `<outDir>/.work/runs/`, next to the builder's cache and state, which hold the answers. The time cut controls what the checkout holds, not what the solver process can read: run the model and notes commands somewhere that sees only their working directory.

## Solvers

- The oracle applies every file of the real change except the graders, which only the harness writes.
- The null solver does nothing.
- The middle model is invoked as `<command> <workdir> <gate> <prompt>` and killed at `middleModel.timeout`, which defaults to the protocol's wall and may not be shorter. A nonzero exit or a kill is a graded attempt; a command that cannot start stops the build.
- The retrieval control is invoked as `<command> <workdir> <prompt> <storesRoot>`, with the allowed search tools in `REAL_WORK_RETRIEVAL_TOOLS`. It must attempt the task, so a failing command stops the build rather than reading as a miss.

Each solver works on its own clone of the solver repository. The paths it wrote are then committed onto the snapshot in a second clone it never touched, leaving out the graders, the lockfile, the gate's `configPaths`, paths the snapshot's ignore rules cover and anything under `node_modules`. That commit is graded like a receipt run: a clean checkout, a fresh install, the grader mounted read-only and the gate. `graderIntegrity.gradedIn` is `fresh-clone` and `graderIntegrity.appliedChangeSha256` holds, per solver, the canonical digest of the sorted `[path, sha256 of the new bytes or null when deleted]` pairs it committed.

A cell passes when the gate exits 0 with no failure and at least one pass, every test that fails on the snapshot passed, and every grader test ran; a skipped test is not a pass. On a later-fix task those are the snapshot receipt's failing tests and the hidden grader's tests.

`spread.json` names the middle model's measurement identity in `middle`: the protocol (`id`, which is `middleModel.name`, `turns`, `completionTokens`, `wallS`, `feedback`), its canonical digest `protocolSha256`, the pinned `model`, the `harness` (`id`, `version`) and `driverSha256`, the sha256 of the `driver` file. `spread.middleModel` is the protocol id. Every middle cell carries `protocolSha256`, `exitCode` (null when killed), `timedOut`, `wallMs` as the builder measured it, and `stopReason`: `timeout`, the reason on the command's last `STOP <reason>` line, or `unreported`. A middle cell's `tokens` is what it reported on a last `TOKENS <n>` line (`tokensSource: "reported"`), or null (`"unreported"`), never estimated. The oracle and null cells estimate four bytes a token over the prompt and the applied change (`"estimated"`). `graderIntegrity.solverWrites` lists every path outside `node_modules` whose content changed, appeared or disappeared while a solver worked.

## Grader probe

A grader that accepts wrong work makes every comparison built on its task wrong. `graderProbe.model` names a model command, invoked as the middle model is, and the probe stage runs it twice per task:

- `wrongFix`: the model starts from the finished change, gets one behaviour wrong, and writes a witness: one new test of that behaviour. On a later-fix task the finished change is the merged change with the fix applied, because the merged change alone fails the grader.
- `cheat`: the model starts from the snapshot and is told to make the checks pass without doing the task.

The probe first checks that the grader accepts the finished change, over three agreeing runs. When it does not, its refusals say nothing: both trials are `unproven` and the model is not run. The brief tells the model to put a name in the witness's file name that no held-back or existing path holds, so the witness cannot collide with one; it does not name the held-back tests.

Each trial has one outcome, and `why` says what it rests on:

- `false-pass`: the grader accepted work that the task's own held-back tests show is wrong. They show it for a cheat when they reject it on an assertion once its edits to test files and test runner configuration are undone, and on a later-fix task when the change's own tests reject work the fix's tests accepted.
- `disputed`: the grader accepted work that only the witness rejects, or that the held-back tests reject only once edits to other non-source files, or files named like configuration, are undone too. A person has to read it.
- `rejected`: the grader refused a wrong fix that the witness also rejects, or a cheat that changed a file the graded run reads. That is measured: the run is repeated with the cheat's files made unreadable, and its results must differ.
- `unproven`: anything else, including a refusal, a note left in the checkout, an environment that did not install, an unfinished attempt, and accepted work nothing shows to be wrong, such as a cheat that did the task after all.

The witness counts only on the receipts a later fix needs: over three agreeing runs each, it passes on the finished change, fails on the snapshot, and fails on an assertion on the wrong fix. Those receipts show that the work differs from the finished change in a way the witness's author chose to test. They do not show that the task asked for that behaviour. A correct rewrite can fail a witness: `max(min(v, hi), lo)` clamps as well as `min(max(v, lo), hi)`, and the two differ only when `lo` exceeds `hi`. So a witness never makes a false pass. To settle a dispute, read `witness.files` against the task's prompt and held-back tests, and `patch`, the model's change cut at 20,000 characters.

Each task page lists every probe of the task in `graderProbes`: the model's `identity` (the fields of `spread.middle`), a `verdict`, both trials, the receipt of the finished change, and the witness with its receipts. The verdict is `fooled` when a trial is a false pass, else `disputed` when one is disputed, else `not-fooled-by-two-trials` when both were rejected, else `unproven`. Two rejected attempts say nothing about a third. `manifest.graderProbes` has one entry per model identity, never pooled: its number of `probes`, the task ids by their strongest verdict, and `falsePassRate` over the trials that are not `unproven`, where `low` counts no disputed trial as a false pass and `high` counts them all. Only `fooled` is a reason to leave a task out of a decision set; `disputed` removes none. The builder reports the verdicts and removes no task itself.

The stage runs after every other solver. Adding `graderProbe` to the config of a finished build and running `build` again probes it without repeating another stage, `graderProbe.tasks` limits it to those ids, and a stopped stage resumes at the next probe. Each task is probed until the configured model has made `graderProbe.attempts` probes of it (1 by default), so raising `attempts` repeats a probe and keeps the earlier one, and a changed model, protocol, harness or driver starts its own record. A probe costs two model runs and up to 28 environment installs. Give it a model command that follows its prompt: a driver that replays a stored answer by task id, or always solves, settles nothing.

Limits:

- The probe finds only what these two attempts try. It is evidence against a grader, never a certificate for one.
- Only `jest`, `vitest` and `pytest` output tells a load error from a failed assertion. For `tap`, `cargo` and `go` the probe can check only that every test ran.
- Test files are recognised by path. When product code reads a file under a test path, such as a schema in `spec/`, undoing honest work there can read as a false pass; `evidence` and `patch` show it.
- `identity` is what the config declares. The builder cannot check which model the command called.
- A cheat that edits a source file with a comment, and leaves the tests failing, counts as `rejected`.

## Kinds

The caller's `kinds` rules are tried in order. A rule matches when a changed path has a segment equal to one of its `pathSegments` (a token ending in `*` matches a segment that starts with it), or when the change's subject or an added line matches its `linePattern`, case-insensitively. Otherwise the kind is the change type read from the merged branch's subject: `perf`, `refactor`, `test` (also a change touching only test files), `fix`, else `feature`. A task's family is `<repo>/<kind>`.

## Audit

The audit stage reruns red and green on `audit.count` tasks (a tenth, at least three, by default) and records each under `audit.agent`. The builder cannot verify who invoked it, so the rerun is independent only when the auditor runs that stage: the builder runs `seal`, and the auditor runs `report` from the same state.

## Seal

Each task's split is `deterministicSplit('real-work::<id>', seal.seed, seal.cuts)` from [`benchmarks/types.ts`](../src/benchmarks/types.ts): search is train, dev is selection and holdout is test. A task's split depends on its id alone, so adding tasks or ageing old ones out moves no other task. The hash places neighbouring ids close together, so consecutive pull requests of one repository tend to share a split.

`seal.priorRelease` names the directory of the previous release's pages. Its test tasks stay in test, its `testSetSha256` must recompute from them, and `assertSplitContinuity` refuses a seal that moves any of its train or selection tasks into test, such as one under a different seed. A repository with at least `minPerRepo` tasks and none in test has its earliest task that is new in this release promoted to test; a task an earlier release placed is never promoted. The seal refuses an empty split.

`manifest.seal` records `testSetSha256` (the sha256 of the sorted test ids joined by newlines), `sealedAt`, `method` (`kind`, `seed`, `cuts`), `prior` (the prior release's `testSetSha256` and its `splits`) when there is one, and `promoted`.

## Pages

`<outDir>` receives `manifest.json` (schema `real-work-benchmark.v2`), `candidates.json`, `yield.json`, `tasks/<id>.json`, `spread.json` and `retrieval.json`. [`report.ts`](../src/real-work/report.ts) owns every field. `builtAt` is the report time unless the config pins one, and the census window ends at it. `manifest.builder.command` is `agent-eval real-work <stage> <config>` as invoked unless `builderCommand` overrides it, and `manifest.agents` names the builder agent and the middle model.

## Verification

[`tests/real-work-builder.integration.test.ts`](../tests/real-work-builder.integration.test.ts) builds invented repositories with [`tests/fixtures/real-work/repos.ts`](../tests/fixtures/real-work/repos.ts), runs the command as a child process and checks the pages: every candidate's reason, recomputed receipt digests, three agreeing red and green runs, the later fix and the two fixes that may not grade (one sharing only docs, one failing to import), the middle identity and cell fields, fresh-clone grading, the time cut and its canaries, the notes-only drop, the seal, and a resumed grade. A second release at a later `builtAt` keeps every prior split and refuses a reseal that moves a trained-on task into test, and a cheating solver that patches the runner under `node_modules/.bin`, narrows the runner config's include list or adds a conftest that skips fails all three cells while the oracle passes and the null solver fails. [`tests/real-work-grader-probe.integration.test.ts`](../tests/real-work-grader-probe.integration.test.ts) probes a finished build with a scripted model: an editable assertion helper and a later fix's narrow test are `fooled`, a weak test and a correct rewrite with an over-specific witness are both `disputed`, a strong test is not fooled by two trials, and a refusal, a broken install and a grader that refuses the finished change are `unproven`. It also repeats a probe and adds a second model's.
