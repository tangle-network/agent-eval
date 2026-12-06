# Optimize a multi-turn agent

Use a conversation when success depends on how the agent responds to a correction, requests missing information or carries a decision into a later turn. The [runnable example](../examples/multi-turn-optimization/) connects both participants to a campaign and shows the comparison gate.

## Run a conversation as the dispatch

Define the user’s goal and an observable end state before choosing a judge. An agreeable last reply can follow a failed transaction. Let the outcome check decide whether the work succeeded and use a judge for qualities that the outcome leaves open.

## Compare under the same simulated user

Pair candidates on the same scenarios, user policy, model and seeds. A change in how readily the user accepts an answer can move the apparent agent score. Reserve fresh cases for the promotion decision.

## Report reliability across repeats

Choose the reliability question up front. A user who gets one attempt cares about a typical conversation. A workflow that must succeed on every attempt calls for a stricter measure. Report the repeat count with the result. [Campaign example](../examples/multi-turn-optimization/index.ts)

## Measure the simulated user against real users

Blind the judge to the speaker’s origin and compare real and simulated conversations from comparable situations. Set the largest acceptable discrimination accuracy before collecting judgments. An interval spanning chance can still allow an easily recognizable simulator.

## Optimize the user side

Hold the agent fixed when changing the simulator. Select on resemblance to real user behavior and validate on fresh conversations. A simulator that makes its partner look successful may have learned to concede.
