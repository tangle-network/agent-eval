# Skill usage and the skill eval recipe

A unit is anything an agent can be given and have taken away again: a skill, a block of instructions, a profile difference.

| Question | Tool | Reads |
|---|---|---|
| Which units do agents use, how often, and what does the session do afterwards? | `agent-eval skill-usage` | Recorded sessions |
| Does the unit make the work better? | `runSkillEval` | Runs you start for the purpose |

The usage report says what happened. It cannot say the unit caused it; the recipe runs the comparison that can.

## Skill usage

```sh
pnpm skill-usage ~/.claude/projects --since 7d          # from a checkout
agent-eval skill-usage ~/.claude/projects --since 7d    # from the installed package
```

The JSON report goes to stdout and a short table to stderr. `--format json|table|both`, `--limit <rows>` and `--pricing <rates.json>` are the other flags.

The report has one row per skill and version:

- **Invocations**, counted once per call id across every file, by who started them: the agent (a `Skill` tool call), a person (a typed command that expands to a prompt) or the harness (a preload).
  A resumed session's copy of an earlier call, and a request snapshot that quotes one, add nothing.
- **Version**: the hash of the text the session loaded, so two versions of one skill are two rows whatever the skill file holds today.
  `skillFile` then says whether that file is still this version (`current`), a different one (`changed`) or cannot be read.
- **Sessions and subagent share**: how many sessions invoked it and what share of invocations came from subagents.
- **After the first invocation**: tool calls, tool errors, tokens, wall time and cost from the first counted invocation to the end of that session, summed over sessions, with a per-session median.

Three things never print as zero: a transcript that could not be read (`unreadable`), a version the session did not record (`version: null`), and a measure with no reading (`null`, with the count of what is missing beside it).

Cost uses the cost ledger's model table in `src/cost-ledger/pricing.ts`. A model the table does not know is `not priced`, not free. `--pricing` supplies per-million rates by model id.

`buildSkillUsageReport`, `claudeCodeSkillSessions`, `codexSkillSessions`, and the change-ledger helpers are exported from `@tangle-network/agent-eval/analyst`. Codex counts a shell call that views `skills/<name>/SKILL.md` as that skill's invocation. Both readers also record instruction files the harness loaded on `instructions`.

## The recipe

Use `runSkillEval` before adopting a unit, before cutting one the usage report shows is rare or costly, and when a unit's text changes materially.

```ts
import { runSkillEval, skillEvalTraceFromRun } from '@tangle-network/agent-eval'

const report = await runSkillEval({
  unit: { name: 'run-the-checks', text: skillText },
  cases,
  run: async (testCase, arm) => {
    const { answer, pass, runId } = await myAgent(testCase, arm.text)
    return { answer, pass, trace: await skillEvalTraceFromRun(store, runId) }
  },
  judge: async ({ case: testCase, first, second }) => myJudge(testCase, first, second),
  control: true,
  seed: 7,
})
report.decision // 'keep' | 'cut' | 'inconclusive'
```

Runnable offline example: [`examples/skill-eval`](../examples/skill-eval/).

What it does, in order:

1. Runs `without` on every case and checks headroom (`capabilityHeadroom`). When the baseline passes at least 90% or at most 10% of the cases with a known outcome, it stops: no other arm runs.
2. Runs `with`, then `control` when asked for.
3. Gives the judge each pair of answers once, with no arm label, in an order drawn from the seed.
4. Reports, for `with` against each other arm: wins, losses and ties; the win rate with its Wilson interval; the paired decision on net preference (`decidePairedPromotion`); and the paired change in tool calls, tool errors, wall time and cost (`comparePairedArms`).
5. Applies one rule, which the report carries in `rule`:
   - A suite that passes 100% is not evidence: a headroom stop is inconclusive.
   - Cut when blind judges reliably prefer `without`, or the control, over `with`.
   - Keep when blind judges reliably prefer `with` over `without`, and over the control when one ran.
   - Cut when the comparison rules out a net preference for `with` of `smallestBenefit` (default 10% of cases) and no process measure is reliably lower.
   - Otherwise inconclusive.

A `run` or `judge` callback that throws is listed in `failures` and its case is left out of that comparison; it is never scored as a tie.

## Can the unit go? (`removal`)

The default rule asks whether a unit helps. `removal: { margin, cost }` asks whether it can be taken away, which is the question for structure already shipped:

- `with` runs whatever the headroom says. A suite `without` already passes is exactly where a removal shows, so it is evidence here, not a stop.
- Blind judges still decide first: a reliable preference for `without` or the control cuts, a reliable preference for `with` keeps.
- Otherwise `decideStructureRemoval` decides on the paired pass outcomes and one process measure (`cost`, default `costUsd`), with `with` as the full arm. Cut when `without` keeps the pass rate within `margin` (a share of cases) and the measure is reliably lower. Keep when `without` reliably passes fewer cases, or keeps the pass rate and the measure is reliably higher. A measure a run did not report is unknown, not zero, and leaves the decision inconclusive.
- `report.removal` carries the decision with both intervals.

The recipe does not prove the judge is right, that the result holds elsewhere, that the agent would load the unit unprompted, run-to-run stability, that there is no effect, every non-specific effect, or several units at once. Without `removal`, pass outcomes decide headroom and are reported as a paired comparison; they do not enter the keep or cut rule, and the rule does not decide whether a unit is worth its cost. To decide several pieces of a profile's structure at once, use `runHarnessAblation` ([surface map](./eval-surface-map.md#which-structure-can-go)).
