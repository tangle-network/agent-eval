# Organization features

A design is a program. What it built is visible only afterwards, in the record of the run. This area reads that record, describes the organization it shows as numbers, checks the invariants the design declared, and reports every assigned cell.

Source: [`src/organization/`](../src/organization). Public entry: `./supervisor-run`. Command: `agent-eval supervisor-run organization`; its flags are listed at the top of [`command.ts`](../src/organization/command.ts).

## What is read

| Source | Reader | Shows |
| --- | --- | --- |
| Runtime run record | `organizationRecordFromSources` | members, parents, instants, spend, delivered-output references, continued sessions, messages, graph deliveries |
| Spawn journal and coordination log alone | `organizationRecordFromJournal` | members, parents, instants, messages, graph deliveries |
| Rollout rows, harness sessions | `organizationRecordFromRollouts` | members, parents, roles, tokens, instants, judges, copied context |
| OpenTelemetry spans | `organizationRecordFromSpans`, `organizationRecordsFromOtlpText` | members, parents, tokens, conversation ids, evaluator spans as judges |

Structure comes from `readTeamStructure` in [`team-shape.ts`](../src/analyst/team-shape.ts) and spend from `parseSupervisorTree`: one parser each. The tree and live-count reductions are shared with the team-shape classes and the supervisor-run report, so a parent, a wave and a peak have one definition.

Each reader states what its source cannot show:

- **Roles** are the word the source, or its reader, gives each member. The Runtime reader names a member that owns a journal tree `supervisor` and every other member `worker`; a journal read alone has only the roles its rows state. This module adds none of its own.
- **Tokens.** A member's `tokens` are its own model calls; `subtreeTokens` cover it and everything under it. In a Runtime journal a worker's settled spend is its own work. A member below the root that drives a tree of its own settles with the work of the members under it only; it meters its own turns under its id in the tree it owns, and its parent's tree holds one more metered row under its id with the inference of its whole subtree. Its own tokens are those metered rows in its own tree, and its subtree's are its settled spend plus the rows in its parent's tree; a journal without trees (the flat dialect) cannot split the two, so both are `unavailable`. A rollout row below the root that has children or is a supervisor does not say whether its cost block is its own calls, the work under it or both, so its tokens are `unavailable`. The total is every member's own tokens, or the root's own plus each root child's subtree.
- **Outputs.** A member that ended and delivered nothing has output `null`. A member that has not ended, or a source that records no deliveries, has output `unavailable`.
- **Spans.** One trace is one record, keyed by its trace id. A member is one agent instance: the topmost span that names an agent, with the spans under it that name the same agent or none. Instances that carry one `agent.loop.id` are one member. Instances that share a name and a parent with no loop id leave the split into members unsettled, and every feature that depends on the split is then `unavailable`. Tokens are reconciled by `summarizeExecutionMeasurements`, the same reconciler a trace's totals use. The span projection keeps no link between spans, so spans show no messages or deliveries.
- **Deliveries and reads** are two facts. A delivery is a payload the run's graph bound from one member's output to another's input, read from the journal's delivered `data` edge rows. A read is one member reading state another stored. No source read here records a read, so `reads` is `unavailable` from every reader; a caller with such a record fills it.

## Features

`organizationFeatures(record)` returns one number per feature, or `unavailable` with the reason the record cannot show it. The list and each definition live in `ORGANIZATION_FEATURES` in [`features.ts`](../src/organization/features.ts): structure, fan-out over time, tokens by role and position, messages, deliveries and reads between members, and whether a judge shared a conversation with a member it judged.

A team is a child of the root that has children of its own. A member that works alone under the root is in no team, so a hand-over from it to a team crosses no team boundary.

These rules hold for every feature:

- A count the record can show and found none of is `0`.
- A fact the record cannot show is `unavailable`. It is never `0`.
- A share with a zero denominator is `unavailable`.
- A record with an unplaced member (no parent stated, a parent outside the record, or a parent loop) gives no depth, fan-out or team count: the unplaced member is somebody's child.
- Fan-out over time needs a start and an end for every member under the root. A member with no end would count as live to the end of the run. Time is measured over the record's own window, never from the first to the last member instant.

## Invariants and formation

A design declares invariants as data: two terms and a comparison ([`invariants.ts`](../src/organization/invariants.ts)). A term is a number, a feature, a count of the members a selector picks (or of their distinct outputs, labels, roles, parents or teams), whether two selections share a conversation, or the share of the tokens a selection spent.

```json
{ "invariants": [
  { "id": "one-team-per-answer",
    "left": { "count": { "depth": 1, "delegating": true } },
    "op": "eq",
    "right": { "count": { "depth": 2 }, "distinct": "output" } },
  { "id": "nothing-delivered-across-teams",
    "left": { "feature": "deliveries.cross-team" }, "op": "eq", "right": { "value": 0 } },
  { "id": "judge-read-no-member-context",
    "left": { "sharesContext": { "a": { "role": "judge" }, "b": { "role": "worker" } } },
    "op": "eq", "right": { "value": 0 } },
  { "id": "root-spends-under-a-fifth",
    "left": { "tokenShare": { "depth": 0 } }, "op": "lt", "right": { "value": 0.2 } }
] }
```

`checkOrganizationInvariants` gives each invariant `formed`, `not-formed` or `unknown`. A cell formed when every invariant holds, did not when any fails, and is unknown otherwise. Parsing is strict: a field, feature id or operator the parser does not know fails the whole list, so a misspelt invariant never reads as one the record cannot decide.

An invariant checks that the assigned design was built. It is not a measure of how good the run was and needs no admission by a validity study.

## Populations

[`arm-populations.ts`](../src/arm-populations.ts) reports three readings of an arm, in this order of authority:

1. **As assigned** is primary. Every assigned cell counts, whatever was built in it.
2. **Formation rate** is an outcome of the arm, reported beside its score.
3. **As formed** is secondary. It describes the cells that formed and is never the basis of a comparison between arms.

The formation-rate interval holds under two things the cells do not control. Undecided cells count as not formed for the lower limit and as formed for the upper limit, so it holds whatever decided which cells are undecided. Cells of one unit (a pair key, a task) are not independent trials, so the interval's trials are the assigned cells counted as if each unit's cells formed or failed together; the reading states that count and the number of units. Its level is the `formationConfidence` setting, with the default owned by `DEFAULT_FORMATION_CONFIDENCE`. The seeded simulation in [`organization-features.integration.test.ts`](../tests/organization-features.integration.test.ts) shows its miss rate, beside that of an interval that treats every cell as independent.

Each arm has its own design. The command takes `--design <arm>=<design.json>` once per arm, and a row of `--observations` that names a `runRecordId` takes its formation from its own arm's design against that record. A row that names a record no source gave is an error, and its cell stays in the roster with an undecided formation.

## Search cells

A cell joins to its run record by the trace id its settled attempt recorded, else by its latest attempt's run id. No ledger field is added.

A proposer declares a child's invariants in the child's attribution record (`SearchProposedChild.attribution`), which the kernel stores with the proposal, or with the intake for a design the caller supplied before the search (`SearchPoolCandidate.attribution`, which `runDesignSearch` fills from its `organization.invariants`), and never reads:

```json
{ "organization": { "schema": "organization-design.v1", "invariants": [] } }
```

The root was not proposed, so its invariants come from the caller (`rootInvariants`, or `--root-design`). `organizationLens(state, { readArtifact, recordFor, rootInvariants })` returns features and formation per node, over all of its cells and per split, with the node's score as assigned (every cell; comparisons rest on it) and as formed (the cells whose design formed; a description, never a comparison). A cell with no run record stays in both denominators. Two intakes or proposals that declare one node differently are reported as a gap, and the first declaration stands.

## Validity

A feature is a measure. Before a feature is used to rank, select or predict, it has to be admitted by a validity study under a plan sealed before the runs it tests:

1. `--seal-validity-plan <input.json>` seals the plan over the feature set (`organizationFeatureValidityPlan`) and prints it. The plan's floors and their defaults belong to [`measure-validity-plan.ts`](../src/experiment/measure-validity-plan.ts).
2. `--validity-plan <sealed.json>` verifies the seal and writes one row per record (`organizationFeatureChange`). A row's unit comes from `--units` or from the pair key of the observation row that names the record. A record is never its own unit. A record with no unit, or with no instant to place it before or after the plan's cut (a harness session row carries none), gives no row and is listed under `skipped` with the reason.
3. `--outcomes <outcomes.json>` runs [`measureValidityStudy`](../src/meta-eval/measure-validity.ts) (`organizationFeatureValidity`) and reports each feature's label, the features admitted, and the plan's floors beside the rows and units read.

Until a study admits a feature, the feature describes a run and is not a basis for a decision.

## Not yet read from a real record

No run record committed here carries peer mail, a `data` edge, a continued session, an evaluator span or an `agent.loop.id`, so those readings are proven only on constructed input. Check each against a real record before relying on it.
