# Claim screen, window 2: the rest of window 1's population, with six protocol changes

This folder registers the second window of the claim screen in [`../2026-11-29/`](../2026-11-29/README.md).
The registration is `spec.json`, sealed into `design.json` before any window-2 screen, attempt or check outcome was read.

## Population and strata

The rows are window 1's 2,917 extracted statements (`../2026-11-29/readout/rows.jsonl`, sha256 pinned in the spec); window 2 adds none.

| Stratum | Rows | What window 1 left |
|---|---|---|
| U | 1,882 | in scope, never read |
| O | 39 | passed window 1's `open` stage, not attempted |

Every other row is outside window 2 (partition `outsideWindow2`).

## What changed from window 1

1. **Novelty search.** For a statement the source attributes to or restates from another work, the search also covers that work, its later versions and its hypotheses. Both of window 1's false positives came from such statements.
2. **Kinds and misprints.** Result kinds (a) to (d) and a misprint flag are registered here, before any outcome. A refutation that works only where the misprint flag applies is not a hit.
3. **Contiguous ranges.** Range searches go upward from the source's own verified range, and only a range contiguous with it is verified.
4. **Re-check sizing.** The `reach` stage records an estimate of the standalone re-check's cost and cuts rows whose re-check would exceed 3,600 core-seconds.
5. **Sandboxes.** Every attempt and every check runs in a cloud sandbox as a compute play, at most two driving at once. `attempt_driver.py` reads the CPU from the box's cgroup.
6. **Cheap first screen.** A smaller model decides `posed` and `finite` from the statement, its context and the abstract (`screen_batches.py`), so all of stratum U is read. A seeded tenth of its cuts is audited by the full screen.

## Stages

| Stage | A row passes when |
|---|---|
| `window2` | it is in stratum U or O |
| `read` | the first screen read it (stratum O carries window 1's reading) |
| `posed`, `finite` | the first screen keeps it, by window 1's rubric (stratum O carries window 1's verdicts) |
| `reach` | an instance beyond the source's range is decidable within the attempt budget, and the re-check fits its cap |
| `open` | the widened novelty search finds no resolution |
| `attempted`, `hit`, `verified` | as in window 1, with every run in a sandbox and ranges contiguous with the source's |

## Reproduce

```sh
python3 -I benchmarks/claim-screen/2026-11-29-window2/screen_batches.py benchmarks/claim-screen/2026-11-29/readout/rows.jsonl <window-1 data> <batches>
python3 -I benchmarks/claim-screen/2026-11-29-window2/rows.py benchmarks/claim-screen/2026-11-29/readout/rows.jsonl <window-2 data> > rows.jsonl
pnpm exec tsx benchmarks/claim-screen/2026-11-29-window2/seal.ts verify
pnpm exec tsx benchmarks/claim-screen/2026-11-29-window2/seal.ts funnel rows.jsonl        # pooled
pnpm exec tsx benchmarks/claim-screen/2026-11-29-window2/seal.ts funnel rows.jsonl U      # one stratum
```

## Instruments

| File | Role |
|---|---|
| `rows.py` | joins the population with window 2's screen1, screen2, attempt and verify records |
| `screen_batches.py` | writes the first screen's input, in read order |
| `attempt_driver.py` | runs one attempt or check in a sandbox under a wall cap, recording cgroup and rusage CPU |

Their sha256 digests are pinned in `spec.json`. All three use the Python standard library only.
