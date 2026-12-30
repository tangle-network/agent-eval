# Compare ways of organizing one worker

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
| `portfolio` | four workers who never talk; the team hands in the route it likes best |
| `peers` | the same four, who all continue from the best route after each round |
| `two-opt` | a stand-alone program, [two-opt.mjs](./two-opt.mjs), run as a command |

There are two kinds of map, 24 maps of each, and two repetitions. After the run an outside checker compares each kept route with the shortest tree joining its points, which no route can beat.

## What it shows

The scores and timings are real, so they differ a little between machines. On one laptop no arm was shown better or worse than `solo` on scattered points except the program, which was worse. On maps of tight towns every other arm was worse than `solo`: four workers sharing 300 ms were each still far from done.

That is a fact about annealing at a small budget. It says nothing about teams of language models.

## Ask your own question

- **Another arm**: add one entry to `arms` in [index.ts](./index.ts). [external-command.ts](./external-command.ts) turns any program that prints one version per line into an arm.
- **A model as the worker**: replace `turn` with a model call and `choose` with the team's own way of picking. Pay for the call through `ctx.cost`, so tokens and dollars can be the budget. The arms stay as they are.
- **Another task**: replace `routes` and `checker`. Use a checker the arms do not see, and at least 20 independent tasks if you want a verdict.
