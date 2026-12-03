# Where evidence lives

One home, one shape, one index.
This directory is the canonical registry for measured claims about our agents, prompts, policies, and instruments — the numbers that used to rot in per-repo docs, `.evolve/` diaries, results directories, PR comments, and gists.

## The rule

- **A measured claim that anyone will cite later gets a record here.**
  One JSON file per claim in [`records/`](./records/), validated by the exported schema (`evidenceRegistryRecordSchema` from `@tangle-network/agent-eval/experiment`).
- **The registry lives in agent-eval** because the measurement substrate owns evidence legitimacy.
  Every other repo keeps at most a three-line pointer file (its only content: "measured results for this repo live in agent-eval `evidence/`; do not restate numbers here").
- **Humans read [`INDEX.md`](./INDEX.md); machines read `records/*.json`.**
  The index is generated (`pnpm run evidence:render`) and drift-checked (`pnpm run evidence:check`, inside `verify:package`), so prose can never drift from data.
- **Session diaries stay diaries.** `.evolve/experiments.jsonl` remains the append-only lab notebook.
  A registry record is the distilled, addressable claim a notebook line earned.

## The record

Each record's typed fields and evidence-state enum are owned by `evidenceRegistryRecordSchema` in `@tangle-network/agent-eval/experiment` (`src/experiment/evidence-record.ts`).
Write claims so they can fail; never leave artifacts empty; never silently treat uncaptured cost as zero.
When a sealed experiment governed the run, carry `experimentDigest` from `@tangle-network/agent-eval/experiment`.

## How to add a record

1. Write `records/<id>.json` (`id` = kebab-case filename).
2. `pnpm run evidence:render` — validates and regenerates `INDEX.md`.
3. Commit both. A stale index or invalid record fails `verify:package`.

A result that changes state (replicated, refuted, superseded) gets its state moved or a new record with `supersedes` — never a silent edit of the numbers.
