# Ten useful integrations, one evaluator

A System One model evaluates bounded questions. Applications supply state, questions and the policy interpreting answers. `systemOneEvaluator` handles the native model; `createEvaluator` supports other classifiers. `asJudge` and `asAnalyst` adapt the same operation to existing consumers.

| Use | Outcome | Existing execution path |
| --- | --- | --- |
| Completion evidence | Verify a deliverable against requirements and independent artifacts | Native questions plus deterministic checks; unresolved stays unresolved. |

Before execution, freeze inputs, independent source-unit splits, expected outcomes and configuration
versions. During execution, retain the native request/answer, served model, receipt, timings and
selected action. Afterwards, join independent outcomes, corrections and missing evidence. A model
explanation is not an independent outcome.
