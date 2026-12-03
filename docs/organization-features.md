# Organization features

A design is a program. What it built is visible only afterwards, in the record of the run. This area reads that record, describes the organization it shows as numbers, checks the invariants the design declared, and reports every assigned cell.

Source: [`src/organization/`](../src/organization). Public entry: `./supervisor-run`. Command: `agent-eval supervisor-run organization` (flags in [`command.ts`](../src/organization/command.ts)).

## What is read

| Source | Reader | Shows |
| --- | --- | --- |
| Runtime run record | `organizationRecordFromSources` | members, parents, instants, spend, delivered-output references, continued sessions, messages, delivered `data` edges |
| Rollout rows, harness sessions | `organizationRecordFromRollouts` | members, parents, roles, tokens, instants, judges, copied context |
| OpenTelemetry spans | `organizationRecordFromSpans`, `organizationRecordFromOtlpText` | members, parents, tokens, conversation ids, evaluator spans as judges |
| Structure-only journal | `organizationRecordFromJournal` | members, parents, instants, messages |

Structure comes from `readTeamStructure` in [`team-shape.ts`](../src/analyst/team-shape.ts) and spend from `parseSupervisorTree`: one parser each. The team-shape classes stay a provisional label for a reader. They are not a formation check, because a design the list does not name matches no class or the wrong one.

## Features

`organizationFeatures(record)` returns one number per feature, or `unavailable` with the reason the record cannot show it. The list and each definition live in `ORGANIZATION_FEATURES` in [`features.ts`](../src/organization/features.ts): structure, fan-out over time, tokens by role and position, messages and reads between members, and whether a judge shared a conversation with a member it judged.

A team is a child of the root that has children of its own. A member that works alone under the root is in no team, so a hand-over from it to a team is not a read across teams.

Three rules hold for every feature:

- A count the record can show and found none of is `0`.
- A fact the record cannot show is `unavailable`. It is never `0`.
- A share with a zero denominator is `unavailable`.

## Invariants and formation

A design declares invariants as data: two terms and a comparison ([`invariants.ts`](../src/organization/invariants.ts)). A term is a number, a feature, a count of the members a selector picks, or the number of member pairs that share a conversation.

```json
[
  { "id": "one-team-per-answer",
    "left": { "count": { "depth": 1, "delegating": true } },
    "op": "eq",
    "right": { "count": { "role": "worker" }, "distinct": "output" } },
  { "id": "no-reads-across-teams",
    "left": { "feature": "reads.cross-team" }, "op": "eq", "right": { "value": 0 } }
]
```

`checkOrganizationInvariants` gives each invariant `formed`, `not-formed` or `unknown`. A cell formed when every invariant holds, did not when any fails, and is unknown otherwise.

## Populations

[`arm-populations.ts`](../src/arm-populations.ts) reports three readings of an arm, in this order of authority:

1. **As assigned** is primary. Every assigned cell counts, whatever was built in it.
2. **Formation rate** is an outcome of the arm. Its interval counts undecided cells as not formed for the lower limit and as formed for the upper limit, so it holds whatever decided which cells are undecided.
3. **As formed** is secondary. It describes the cells that formed and is never the basis of a comparison between arms.

## Search cells

A proposer attaches `organizationAttribution({ invariants })` to a child (`SearchProposedChild.attribution`). The kernel stores it with the proposal and never reads it. `organizationLens(state, { readArtifact, recordFor })` joins each cell to the run record keyed by its attempt's run id and returns features and formation per node. A cell with no run record stays in both denominators.

## Validity

A feature is a measure. `organizationFeatureValidityPlan` seals the plan every other measure passes, and `organizationFeatureChange` writes one run's features as the row [`measureValidityStudy`](../src/meta-eval/measure-validity.ts) reads. Until the study admits a feature, it describes a run and decides nothing.

## Not yet read from a real record

No run record committed here carries peer mail, a `data` edge, a continued session or an evaluator span, so those four readings are proven only on constructed input. Check each against a real record before relying on it.
