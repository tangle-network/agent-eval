<a id="what-is-equal-by-construction"></a>

# The repair analyst arms

Compare analysts on the same admitted rows, blinded prefix, repair question and action budget. Keep declined or malformed answers in the denominator. Report the shared question digest and each arm’s prompt-contract digest alongside its affordances. These identify what changed when two answers differ. [Arm contract and comparison](../src/trace-repair/analyst-arm.ts) · [Question and prompt digests](../src/trace-repair/repair-prompt.ts) · [Grading](./trace-repair-grader.md)

## Nothing is certified on this task

The existing GEPA certification concerns identifying incorrect steps on CodeTraceBench. TB-Repair asks for one replacement action at a recorded step and grades the resulting state. Rewriting those instructions for repair would change the task they were certified on. Compare the freshly authored arms on equal certification terms. [Certification record](../evidence/records/ctb-analyst-gepa-certified-prompt.json)

<a id="the-dspy-arm"></a>
<a id="wiring"></a>

## What is allowed to differ, and is recorded

Bare framing reads the trace in a completion. Prime adds an agent loop. DSPy also lets the analyst inspect the trace programmatically. Publish these differences with the result. For DSPy, pass the blinded trajectory to the repair signature and return its typed action without routing it through a generic finding field with a smaller capacity. Otherwise the apparent effect of the analyst includes a hidden action-budget difference. [Completion arms](../src/trace-repair/arm-completion.ts) · [DSPy arm](../src/trace-repair/arm-dspy.ts) · [Typed bridge](../clients/python/src/agent_eval_rpc/dspy_rlm_repair.py)

## Omni is still blocked, for a different reason than before

Omni optimizes the instructions that an arm would use. Tuning it requires independent task clusters for development and measurement. Splitting rows from the same task across those sets leaks task-specific evidence. Exclude unstable task oracles and identify failed reference-solution executions as unmeasured ceilings before judging how many independent clusters remain. The historical repair draw did not provide that split. [Oracle measurements](../benchmarks/trace-repair/task-oracles.json) · [Oracle certification procedure](../benchmarks/trace-repair/tools/README.md)
