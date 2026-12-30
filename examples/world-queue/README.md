# Three queues, run three ways

Three sites each have a queue, three servers and one surge a day. They share a few spare servers and one rental budget.
The same days are run by:

- **one lead**, who sees one site at a time and may change any;
- **a manager with three desks**, who sees nothing itself and decides from reports ten minutes old;
- **three peers**, who each see and run their own site and can lend a server to another.

Everyone may change one thing in ten minutes, a message takes ten minutes, and the budget is the same. The policies are scripts, in [`desks.ts`](./desks.ts).

```sh
OUT_DIR=/tmp/queues pnpm tsx examples/world-queue/index.ts
open /tmp/queues/replay.html
```

The table counts messages, turns taken and `clashes`: requests for a spare server when none was left, often because someone else had just taken it.
The result compares these scripts on invented days. It does not say how people or models would do in the same roles.

How the comparison was kept fair:

- The size of the surge and the budget were set after a first look showed every policy spending all of its budget.
- Each script is the best of those tried on seeds 1 to 30. A lead and a manager that also lent servers from sites that seemed quiet did worse there (28.8 and 27.9 minutes per job against 22.5 and 22.1), so both only rent.
- The comparison runs on other seeds, from 101.
- Three peers can make three changes in ten minutes where a lead or a manager makes one. That is part of what is compared, and it is one reason they may win.

## Checked against real waits

[`public-job-timings.json`](./public-job-timings.json) holds when 961 jobs of this repository's public Publish workflow were created, started and completed.
[`calibrate.ts`](./calibrate.ts) fits the same queue model to the first half of the period and predicts the waits of the second half. The split is the middle of the period, so no result chose it.

The prediction misses: the model says 95% of later jobs start within 3 seconds, and in fact it took up to 57. The usual wait is right and the tail is not.
Those machines also serve work that this data does not show, and some jobs moved to other machines. More tuning here could not repair that, so the gap stands: nothing decided in this world is shown to transfer to a real queue.
