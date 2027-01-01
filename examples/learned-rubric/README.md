# Test a rubric on recorded work

```sh
pnpm exec tsx examples/learned-rubric/recorded.ts
```

No model is called. The guide is [learned rubrics](../../docs/learned-rubrics.md).

These attempts are real: the [recorded CodeTraceBench runs](../../benchmarks/trace-analysis/), in which several analyst programs diagnosed the same coding trajectories twice each. The outcome is F1 against the dataset's labels. A rubric here is a list of properties a program can compute, such as how much a diagnosis says or how many steps it names, so the result is about those properties. It says nothing about rubrics a model reads, or about agents improving.

The criteria that fit half the task families best did not order the other half better. On those 25 pairs the first rubric took a side every time and was right on 15. The searched one answered 14 and was right on 6. On the 14 pairs both answered, the new rubric corrected 2 errors and introduced 5. It stopped answering 11 pairs, including 6 the original rubric got right. That accounts for all 9 fewer correct answers. With 25 families, neither can be told from chance, so nothing is shown either way.

The scores, 0.750 and 0.712, need care. This reader always states 0.7, and at that confidence 0.750 means right on 60% of pairs. A reader that never takes a side also earns 0.750, for another reason.
