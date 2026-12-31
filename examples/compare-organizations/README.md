# Compare ways of organizing one search program

From the repository root:

```sh
pnpm exec tsx examples/compare-organizations/index.ts out
```

It takes a few minutes, calls no model, and writes `out/scattered.html` and `out/towns.html`: every run of every arm, and a verdict at 300 ms.

## What runs

The worker improves a route through 80 points by simulated annealing, a small search program. Four arms in [organizations.ts](./organizations.ts) give that same worker the same time:

| Arm | How it works |
|---|---|
| `solo` | one worker that keeps its memory |
| `relay` | a fresh worker every three turns, who gets the route and not the memory |
| `portfolio` | four workers who take turns and never talk; the team hands in the route it likes best |
| `peers` | the same four, who all continue from the best route after each round |
| `two-opt` | a stand-alone program, [two-opt.mjs](./two-opt.mjs), run as a command |

There are two kinds of map, 24 maps of each, and two repetitions. After the run a checker compares each kept route with the shortest tree joining its points, which no route can beat. For one map that ranks routes by length, and `portfolio` and `peers` also choose by length. So they pick with the checker's own measure, while `solo` and `relay` hand in whatever came last.

## What one run gave

This is a demonstration of the page on a search program. It is not a comparison of agents, and no model was called.

The numbers come from the version of the page before it counted a run with nothing handed in as the lowest score and printed the wider of its two intervals. They have not been run again since.

Mean difference from `solo` in the checker's score, which runs from 0 to 1, for the work submitted by 300 ms. Two runs on one laptop, 30 December 2026:

| Map | Arm | First run | Second run | Maps on which it scored lower, of 24 | Verdict in both |
|---|---|---:|---:|---:|---|
| scattered | `peers` | -0.008 | -0.002 | 13, then 9 | not shown |
| scattered | `portfolio` | +0.002 | +0.003 | 10, then 9 | not shown |
| scattered | `relay` | 0.000 | 0.000 | 16, then 14 | not shown |
| scattered | `two-opt` | -0.029 | -0.029 | 21, then 21 | worse |
| towns | `peers` | -0.095 | -0.087 | 24, then 24 | worse |
| towns | `portfolio` | -0.090 | -0.078 | 24, then 24 | worse |
| towns | `relay` | -0.063 | -0.051 | 24, then 24 | worse |
| towns | `two-opt` | -0.015 | -0.015 | 23, then 23 | worse |

Each verdict rests on **24 independent units**, the maps of one kind. The two repetitions of a map are averaged first. The second run used the same maps and seeds, so it checks the timing and adds no units. Every run is on the page: 240 for each kind of map.

How the arms are built is enough to explain the differences on towns. No run tested these causes apart:

- **Members take turns.** Four members share the 300 ms, so each has about 75 ms. On towns, `solo` itself scored 0.60 at 75 ms and 0.71 at 300 ms; the teams reached 0.62 to 0.63. A team whose members work at the same time was not tried.
- **The relay hands in its latest route, not its best.** On towns the best route it had seen scored 0.70 on average, and the one it handed in 0.65 to 0.66. A fresh worker starts at a heat of 0.02, a number chosen by hand.
- **The pooled teams had the better view.** They choose with the checker's measure, which favours them. They lost all the same on towns, but a setup copied from here would favour pooling.
- **Time is the budget.** The laptop was not reserved for this, and another machine fits a different number of turns into 300 ms.

So this says nothing about teams of agents, nor about other tasks, budgets or cooling schedules. The page says so under its verdicts.

## Ask your own question

- **Another arm**: add one entry to `arms` in [index.ts](./index.ts). [external-command.ts](./external-command.ts) turns any program that prints one version per line into an arm.
- **A model as the worker**: replace `turn` with a model call, `choose` with the team's own way of picking, and `LIMITS` with what your run cannot show. Pay for every call through `ctx.cost`, the calls inside `choose` too, so the teams' spend is whole. For a budget in tokens, declare that axis in `runArms` and replace `left`, the rule that stops every arm: `clock` stops them by time. Let the team choose by something other than your final judge's measure.
- **Another task**: replace `routes` and `checker`. Use a checker whose measure no arm can choose by, and at least 20 independent tasks if you want a verdict.
