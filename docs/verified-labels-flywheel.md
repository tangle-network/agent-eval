# Verified-labels flywheel — own-traffic replay eligibility

Phase 1 shipped the dataset pipeline: [`src/rl/verified-findings-dataset.ts`](../src/rl/verified-findings-dataset.ts) joins replay-verify batch verdicts with gold labels and trajectories into execution-verified RL rows (`agent-eval/verified-finding@0`; see [`benchmarks/trace-analysis/verified-dataset-v0/README.md`](../benchmarks/trace-analysis/verified-dataset-v0/README.md)). Those rows came from public benchmark trajectories. The flywheel's real fuel is own traffic: fleet sessions run inside sandboxes where the image is known.

## What replay eligibility requires

1. **Pinned environment** — a docker image (or digest) the trajectory ran in.
2. **Working directory** — the cwd commands were executed from.
3. **Ordered step commands** — the exact action string per step.
4. **Per-step recorded returncodes** — needed for prefix-divergence checking.
5. **A verifiable target step** — a finding/label on a command step (submit-only and prose findings are not executable).

Today only benchmark-imported trajectories typically satisfy all five. Ordinary host sessions fail on environment pinning; Claude Code transcripts also omit exit codes. Sandbox sessions are close: the runtime already knows the image at `runtime.ready`, but persistence often drops it.

## Phase-2 capture changes (ranked by unlock)

1. **Persist the sandbox image at session start** as a digest plus `sandboxId` on the persisted session, and require `image` on the ready event.
2. **Add environment identity to the traces envelope** (`environment: { image?, imageDigest?, cwd, gitCommit? }`) so eligibility survives import.
3. **Record exit codes in Claude Code tool results**, or derive them from the sandbox command journal for sandboxed Claude sessions.
4. **Emit a replay descriptor per session** shaped for `loadVerifiedFindingsDataset`: `{ image, cwd, steps: [{action, returncode}], findings: [{stepId, claim}] }`.

Execution-verified labels at fleet scale are training data that cannot be bought. Each capture change above turns a session class from readable into verifiable; the phase-1 pipeline then converts verifiable sessions into dataset rows without a new join path.
