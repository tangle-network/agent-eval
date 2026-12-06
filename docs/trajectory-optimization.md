# Improve One Surface

`runImprovementLoop()` evaluates candidates from a `SurfaceProposer`, selects one on training data, and compares it with the baseline on separate holdout cases.

Use it when your application or runtime owns candidate generation. Use [`compareOptimizationMethods()`](./campaign-proposers.md) when GEPA, SkillOpt, or another external system owns the complete search procedure.

- Training and holdout case IDs must be disjoint.

- Candidate generation cannot read holdout scores through `SurfaceProposer`.

- An unchanged selected surface does not receive credit for model variance.
