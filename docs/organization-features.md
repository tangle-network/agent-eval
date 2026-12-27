# Organization features

Features read organization design records for campaign and search reporting.
Counts treat showable-none as 0 and unshowable as unavailable (never 0).

## Features and count rules

- A count the record can show and found none of is `0`.
- A fact the record cannot show is `unavailable`. It is never `0`.
- A share with a zero denominator is `unavailable`.
- A record with an unplaced member (no parent stated, a parent outside the record, or a parent loop) gives no depth, fan-out or team count: the unplaced member is somebody's child. `members` and the token totals still count what the record holds, so they can miss that parent; [`askTraceQuestions`](team-questions.md#entries-that-are-missing-or-have-no-owner) states them as unknown then.
- Fan-out over time needs a start and an end for every member under the root. A member with no end would count as live to the end of the run. Time is measured over the record's own window, never from the first to the last member instant. While `startUnknown` says that the run may have begun before that window, `fan-out.mean-live` and `fan-out.peak-at-share` are unavailable.

## Members read from spans

`organizationRecordFromSpans` reads one trace by default. For a team recorded as one trace per agent, pass `startedBy`: every trace id, with the id of the trace whose agent started it, or `null`. Each trace is then one member; `{ [traceId]: null }` makes one agent a team of one. Name members that were still at work in `running`, and the record gives them no end. A member also has no start or no end while an entry of its own does not say when it started or ended; [a time of zero says nothing](team-questions.md#entries-whose-time-is-not-known). A member read from spans also carries its `toolCalls` (total, failed, and repeated with the same arguments) and its `entries`, the trace entries that hold its own work. `otherEntries` of the record names those that are nobody's, such as a span above every agent. `ownerlessEntries` names those that may be anybody's: a span whose parent is lost, and that parent. While there is one, no member's `toolCalls` can be counted. `lostParents` names every parent that the spans name and do not hold. A parent that was never part of the run, such as the request that started it, goes in the option `outside`. [Ask questions](team-questions.md) about the team with both.

## Count what each member did

`teamLedger` gives one row for each member, and in it one for each turn: a model call and what followed until the next one. Code counts it and no model touches it. The same spans give the same ledger, in whatever order they arrive.

```ts
const ledger = await teamLedger({
  organization: team.value, // from `organizationRecordFromSpans`, as above
  spans,
  tools: {
    write_file: { writes: 'path' }, // the argument that names the file
    submit: { handsIn: true },
    message: { tells: 'to' }, // the argument that names a member, by id or label
    search: {}, // none of these
    bash: { may: ['writes'] }, // can do it without its arguments saying so
  },
})
```

| Count | What it is |
| --- | --- |
| `startedAt`, `lastEventAt` | Start of the first entry and end of the last, in epoch milliseconds |
| `toolCalls` | Every tool call, failed ones too |
| `filesWritten` | Different files, written by calls that did not fail |
| `handIns`, `messagesSent`, `messagesReceived` | Calls that did not fail. A record with messages of its own, such as a journal, gives those when no tool is described with `tells` |
| `idleMs`, `longestIdleMs` | Time in which no entry of the member was going on |

A count the record cannot show is `unavailable` with the reason, never 0. That holds for

- every count of a member, while an entry is missing or could be its own;
- its times and turns, while its clock runs backwards or an entry has no time;
- files, hand-ins and messages, while it called a tool that you did not describe, as in "at least 1: 2 calls of bash could have written a file without the record saying so".

`caveat` says when the record cannot tell one agent from another of the same name.

Pass the ledger to [`askTraceQuestions`](team-questions.md#state-the-facts), and readers can quote its counts as facts.

## Invariants and formation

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

```json
{ "organization": { "schema": "organization-design.v1", "invariants": [] } }
```

## Populations

[`arm-populations.ts`](../src/arm-populations.ts) reports three readings of an arm, in this order of authority:

1. **As assigned** is primary. Every assigned cell counts, whatever was built in it.
2. **Formation rate** is an outcome of the arm, reported beside its score.
3. **As formed** is secondary. It describes the cells that formed and is never the basis of a comparison between arms.

The formation-rate interval holds under two things the cells do not control. Undecided cells count as not formed for the lower limit and as formed for the upper limit, so it holds whatever decided which cells are undecided. Cells of one unit (a pair key, a task) are not independent trials, so the interval's trials are the assigned cells counted as if each unit's cells formed or failed together; the reading states that count and the number of units. Its level is the `formationConfidence` setting, with the default owned by `DEFAULT_FORMATION_CONFIDENCE`. The seeded simulation in [`organization-features.integration.test.ts`](../tests/organization-features.integration.test.ts) shows its miss rate, beside that of an interval that treats every cell as independent.

Each arm has its own design. The command takes `--design <arm>=<design.json>` once per arm, and a row of `--observations` that names a `runRecordId` takes its formation from its own arm's design against that record. A row that names a record no source gave is an error, and its cell stays in the roster with an undecided formation.

## Validity

A feature is a measure. Before a feature is used to rank, select or predict, it has to be admitted by a validity study under a plan sealed before the runs it tests:

1. `--seal-validity-plan <input.json>` seals the plan over the feature set (`organizationFeatureValidityPlan`) and prints it. The plan's floors and their defaults belong to [`measure-validity-plan.ts`](../src/experiment/measure-validity-plan.ts).
2. `--validity-plan <sealed.json>` verifies the seal and writes one row per record (`organizationFeatureChange`). A row's unit comes from `--units` or from the pair key of the observation row that names the record. A record is never its own unit. A record with no unit, or with no instant to place it before or after the plan's cut (a harness session row carries none), gives no row and is listed under `skipped` with the reason.
3. `--outcomes <outcomes.json>` runs [`measureValidityStudy`](../src/meta-eval/measure-validity.ts) (`organizationFeatureValidity`) and reports each feature's label, the features admitted, and the plan's floors beside the rows and units read.

Until a study admits a feature, the feature describes a run and is not a basis for a decision.
