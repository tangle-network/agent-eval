# Retained work

A campaign cell ends with one artifact, or with none when its dispatch fails. `ctx.checkpoint` keeps the versions made on the way, so work can be compared at any budget and a failed or killed attempt still shows what it had. Judging is a separate pass over those bytes: changing a judge never reruns an agent.

```ts
import { readAttempts, readCheckpointScores, runArms, scoreCheckpoints } from '@tangle-network/agent-eval/campaign'

const runDir = '/data/runs/essay-2'
const tasks = [{ id: 'essay', kind: 'writing', brief: 'Explain tides to a sailor.' }]

await runArms({
  runDir,
  tasks,
  baseline: 'solo',
  budget: { axis: 'tokens', cap: 200_000, decideAt: 100_000 },
  arms: {
    solo: { ref: 'solo@3f2c', run: async (task, ctx) => writeAlone(task, ctx) },
    relay: {
      ref: 'relay@91ab',
      run: async (task, ctx) => {
        let draft = ''
        for (const writer of ['first', 'second', 'third']) {
          draft = await continueDraft(task, draft, ctx)
          await ctx.checkpoint?.({ draft }, { member: writer, label: 'handoff' })
        }
        return { draft }
      },
    },
  },
})

await scoreCheckpoints({ runDir, tasks, judges: [clarity] })
const attempts = readAttempts({ runDir })
const scores = readCheckpointScores({ runDir })
```

`writeAlone`, `continueDraft` and `clarity` are yours. An arm is any function: one agent, a team, an external command. Join a score to a version by task and `sha256`, and an attempt to its arm through `readArmRoster`.

## Checkpoints

- The work is JSON or text. Write other files with `ctx.artifacts` under a fresh name, since that writer replaces a file of the same name, and checkpoint the reference.
- `submitted: false` retains work the arm does not offer as its answer. It is still judged, so a comparison can tell what an arm had from what it offered.
- `checkpoint` returns the position and digest. It never returns a score.
- After the dispatch settles, times out or is cancelled, a checkpoint is refused.
- `readAttempts` adds the returned artifact as the last version, labelled `returned`. Its digest is taken as the attempt settles.
- Returned work that JSON cannot carry faithfully, such as a class instance or text cut through an emoji, spoils only its own attempt: `unretained` gives the reason, and so does `scoreCheckpoints`.

## What a kill preserves

Each version's bytes are written before the row that names them, and the row before `checkpoint` resolves. A killed process therefore leaves every acknowledged version readable; work it had not checkpointed is lost. `readAttempts` lists that attempt as `unsettled`, and a resumed run adds a new attempt beside it. An attempt still running also reads as `unsettled`. `readCheckpointArtifact` refuses bytes that no longer match their digest.

Logs grow by appending. Every other campaign file is written beside its place and then renamed, so a reader sees the earlier file or the new one, never half of it. A process killed in between can leave the copy, named `.<uuid>.tmp`. Nothing reads such a file and the product export skips it. Delete it once no run is writing there.

A machine that stops, unlike a killed process, can also lose files that were not yet on disk. Files that hold paid work are waited for: checkpoints and their scores, each attempt's identity and result, the cached cell, `arms.json`, a search's stored objects, GEPA's selection and the provenance of a method or a loop. The others are not, among them cell traces, reports, failure receipts, measurement conditions and what a dispatch writes with `ctx.artifacts`. A storage of your own gets `{ durable: true }` with the first kind and may ignore it.

### After a kill during a paid call

The spend ledger does not know what an interrupted call cost, so it refuses new paid work in that run directory: every arm that needs a model fails with `must be reconciled before new paid work`. Settle each interrupted call with what the provider charged, then run again.

```ts
import { createRunCostLedger, fsCampaignStorage } from '@tangle-network/agent-eval/campaign'

const ledger = createRunCostLedger({ storage: fsCampaignStorage(), runDir })
for (const call of ledger.listPending()) {
  ledger.reconcile(call.callId, await chargedByProvider(call), { failed: true })
}
```

`chargedByProvider` is yours: it returns the call's receipt, with `costUnknown: true` and `usageUnknown: true` when the provider cannot say. The new run adds its attempts beside the interrupted ones.

## When spend is null

`spend` is what the attempt had used at that moment, across all token classes.

| Situation | Reading |
|---|---|
| Every call paid through `ctx.cost`, on any channel, has settled and reported its usage, and no `meter` reads more | the receipts' totals, `source: 'receipts'` |
| A call is open, or its receipt lacks usage, and the checkpoint carries a `meter` that says `covers: 'attempt'` | the meter, `source: 'executor'` |
| The same with a `meter` that does not say so | null: it may have read one session of several. `atLeast` keeps the reading |
| The same without a `meter` | null, with the reason in `unknown` |
| No paid call yet, or an agent paid outside the ledger | null: this is not zero |
| The `meter` read less than receipts had settled, or less than another meter before it | null: it read a part of the attempt |
| A `meter` with `covers: 'attempt'` read less than it had itself | null: it started again or corrected itself, and nothing says which. An executor that starts again adds up its sessions itself |
| No receipt, or an open call, and a `meter` that says `resumed: true` | null: it reads more than this attempt |
| The `meter` read more than the receipts settled at that moment, zero included, with no call open, or more than the final ones | null for every version of the attempt, the returned one and the end, with both numbers: work was paid outside the ledger, or the meter counted something else |
| The same, but only in dollars, by half a cent or more, while its tokens are not above the receipts' | the tokens stay and the dollars are null: the two price the same work differently |

A new attempt starts with a fresh session, so its whole reading counts against its own receipts. If your executor resumes the session of an earlier attempt, and its meter still counts everything that attempt paid, say `resumed: true`: what the receipts of the task's other attempts total is then taken off the reading. Without it such a reading is above the attempt's receipts, and the spend is unknown.

`atLeast` keeps every reading, also beside receipts that total more. Two meters may each read less than the receipts and more together, and one that fell may have started again. Their readings are not added, and `analyzeAnytime` names the arm in `notShown`. An attempt that pays nothing through `ctx.cost` has only its meter, and nothing contradicts it.

Open the paid call before the work it pays for. A meter read before the call opens shows spend that no receipt will be matched to.

An executor that wraps a whole run in one paid call has no receipt until the end, so pass its own cumulative reading as `meter`, with `covers: 'attempt'` if it adds up every member and call. A session's own reading is a part as soon as anyone else works, so without that the spend stays unknown. `usd` can be null beside known tokens when a model has no price.

## Judging

A judge receives the task and the work, not the arm, the way the attempt ended or its spend. Every distinct version is scored once per task, judge and judge version, under `checkpoint-scores/`. Judges are charged to a ledger of their own there, and `costCeiling` caps one pass. A judge that fails is listed in `unscored` and tried again by the next pass. So is work whose task you did not supply, or supplied with a different payload under the same id.

If the agents optimize against a checker, judge with a different one.

## What the host must do

- **Keep `runDir` out of the agents' reach.** Scores land beside arms that may still be running, and other arms' work is in the same tree. This package cannot isolate a directory from a process that can read it.
- **Enforce the budget.** `budget` declares the comparison before the run; it stops nothing.
- **Use a new run directory for a new plan.** `arms.json` fixes the arms, their revisions, tasks and their order, repetitions, seed and budget. Adding an arm changes the campaign, so the old directory refuses it. The order the arms are listed in does not matter.

## Order of the runs

Every arm takes its turn at a task before any arm repeats it, and the arm that goes first rotates by task and repetition. A provider that slows down, or a shared `costCeiling` that runs out, then falls on all arms rather than on the last one listed.
