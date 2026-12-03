# agent-eval

This package owns evaluation data, scoring, experiment decisions, and release evidence.

Exercise changes through the public entry in an integration test. Keep documentation links and named paths resolvable.

This package is public. It reads general sources (Runtime runs, harness sessions, OpenTelemetry spans) and general contracts a caller supplies, such as `RunVerdict`; it never carries a product's file names, naming conventions or verdict rules. A product adapts its records to these contracts; a missing capability is made general here.

Each shared concern has one owner. Import it; do not re-implement it.

## Read for the task

Orientation: [concepts.md](docs/concepts.md), [README.md](README.md), [charter](docs/charter.md).
Maintenance workflow: the [agent-eval skill](.claude/skills/agent-eval/SKILL.md).
Public entry routing and specialist modules: [eval-surface-map.md](docs/eval-surface-map.md) (same map the README uses). Topic guides live under `docs/`; do not restate that catalog here.

Update the document closest to a change.
Keep API and command details in their current owning source rather than copying them here.
Use the package scripts for build, tests, type checks, and benchmark-identity updates.

## Source delivery

Work on a feature branch and run relevant checks while developing. Land authorized PRs into `main` with `gh pr merge <PR> --merge --match-head-commit <INTENDED_HEAD_SHA>` using the writer-authenticated CLI. Capture the intended head first; read back `mergedAt` and `mergeCommit` before reporting completion. No additional merge wrapper or host installation is required.

Before merge, run the local Beelink gate; repositories carry no PR or push CI. Versioning and publication remain separate operations. Release PRs and external contributions retain their qualification. Drafts, explicit holds, conflicts and native repository restrictions still apply; do not use administrator bypasses or fabricate test results. A skipped job is not a test pass.

Local Beelink gate (set `TOUCHED_INTEGRATION_TEST` to the affected integration file; the gate installs from the frozen pnpm lockfile): `beelink-gate auto https://github.com/tangle-network/agent-eval.git "$(git rev-parse HEAD)" -- sh -c 'pnpm typecheck && pnpm lint && pnpm exec vitest run "$1"' _ "${TOUCHED_INTEGRATION_TEST:?set touched integration test path}"`.

Package preparation and npm/Python publication are separate authorized operations with their existing qualification and credential controls. Evaluation verdicts and experiment promotion below are product behavior, not Git merge gates; their validation remains mandatory.

## Dependency and evidence boundaries

`agent-interface` owns portable contracts.
This package owns evaluation concepts; `agent-runtime` and `agent-knowledge` consume them.
Move portable contracts to `agent-interface` and evaluation concepts here.
Keep concepts coupled to running execution in `agent-runtime`, or accept execution through callbacks.

External-boundary calls return typed outcomes with explicit success or failure and diagnostic information.
Inspect `succeeded` before using `value`; fallback policies must be explicit.
Missing evidence must remain distinguishable from a measured zero or a successful empty result.

## Local conventions

Comments explain current behavior and reasons; change history belongs in commits and pull requests.
Do not add AI-attribution trailers to commits or artifacts.
A name means one concept in this repo: when two modules export the same name for different things, rename one so the name says what it is.
