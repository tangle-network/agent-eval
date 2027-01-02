# Test a rubric on recorded work

```sh
pnpm exec tsx examples/learned-rubric/recorded.ts
```

No model is called. The guide is [learned rubrics](../../docs/learned-rubrics.md).

These attempts are real: the [recorded CodeTraceBench runs](../../benchmarks/trace-analysis/), in which several analyst programs diagnosed the same coding trajectories twice each. The outcome is F1 against the dataset's labels. A rubric here is a list of properties a program can compute, such as how much a diagnosis says or how many steps it names, so the result is about those properties. It says nothing about rubrics a model reads, or about agents improving.

The criteria that fit half the task families best did not order the other half better. On those 25 pairs the first rubric took a side every time and was right on 15. The searched one answered 14 and was right on 6. On the 14 pairs both answered, the new rubric corrected 2 errors and introduced 5. It stopped answering 11 pairs, including 6 the original rubric got right. That accounts for all 9 fewer correct answers. With 25 families, neither can be told from chance, so nothing is shown either way.

The scores, 0.750 and 0.712, need care. This reader always states 0.7, and at that confidence 0.750 means right on 60% of pairs. A reader that never takes a side also earns 0.750, for another reason.

## Change the policy and the rubric

```sh
pnpm exec tsx examples/learned-rubric/replay.ts
```

Suppose a diagnostic program ran twice. Which answer would you submit? The starting policy takes the first. Four searches consider the same alternatives in the same order. They use the checker directly, a fixed rubric, a rubric fitted on the first usable batch, or a rubric refitted as new contrasts arrive.

[The replay](./replay.ts) uses two August 1 recordings for development. It reserves the two August 2 recordings for the final comparison within this replay. The earlier example already examined those archives. The checker holds the recorded F1 labels. Three earlier cases share a later family and are excluded. This leaves 36 training and 28 selection cases. Alternating rows in archive order assigns half of each set to each round.

1. On the training cases, collect each distinct answer the competing policies would submit. Keep work from rejected proposals too. A pair needs a recorded F1 difference of at least 0.1 to teach the rubric. There is just one eligible pair in round one and nine in total.
2. Use [the same optimization tools](./guidance.ts) to search the criteria. Rank policy candidates by their training F1 sum or by votes from the current rubric. An abstention gives neither answer a vote.
3. Accept a policy only if its mean F1 improves on that round's independent selection cases. Ties in a feature favor the first diagnosis. Ties between candidate policies favor the earliest proposal, starting with the incumbent. The log records the rubric, proposal, scores and number of distinct outcomes read in each set.

The guided policies first chose the diagnosis naming more steps. It gained 0.0341 on the first selection batch. The refitted rubric then proposed the shorter diagnosis. It lost 0.0269 on the second batch, so the earlier choice stayed. Outcome-only search kept the first answer throughout.

On the 32 later cases, each of 31 families gets one vote. The guided policy improved six families, hurt five and tied 20. Mean F1 moved from 0.26800 to 0.26775. The simultaneous interval for the difference spans zero. There is no demonstrated improvement.

To try another set of recordings, supply two completed answers per task, a task family and a separately held outcome for each answer. Change the deterministic policies and criteria together. Reserve fresh families for any new decision. Reusing these results to design another candidate makes them development data.

The replay makes no model calls. It measures selection among stored answers. It cannot establish whether a revised prompt, profile or trained model produces better work.
