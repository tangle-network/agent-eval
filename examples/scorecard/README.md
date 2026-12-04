# Eval scorecard

`(persona × profile) → score timeline` for feature PRs: did this change regress persona P on profile F while the aggregate improved?
No single eval run answers that; the scorecard does.

- **`AgentProfile` + `agentProfileHash`**: the canonical
  `@tangle-network/agent-interface` profile plus the eval hash used as the
  scorecard's unit of variation. `name` is excluded from identity.
- **`recordRunsToScorecard`**: append-only JSONL log, idempotent.
  Concurrent campaign runs cannot clobber.
- **`loadScorecard` + `diffScorecard`**: per-cell verdict on the mean of
  the repeats, tested with Fisher's exact test when every score is 0 or 1
  and Cohen's d + Welch's t-test otherwise, so `regressed` / `improved`
  are significant moves, not noise.
- **CI guard**: `diff.cells.filter(c => c.verdict === 'regressed')`
  blocks a merge.

```bash
pnpm tsx examples/scorecard/index.ts
```
