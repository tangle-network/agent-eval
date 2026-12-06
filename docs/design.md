# Design rationale

Eval should be usable on a directory of recorded runs. A consumer that can supply cases, observations and judgments should be able to compare agents without adopting our execution stack.

## Composition with the Tangle agent stack

The host decides how to run an agent and whether to activate its replacement. Eval can judge the resulting artifacts offline. A finding that suggests changing memory is evidence for the Knowledge owner's write decision. Treating that suggestion as an authorized write would let an evaluator change the subject it was measuring.

## The dependency rule

Ask whether the concept makes sense after the agent has stopped. A scenario or verdict does. An open sandbox session belongs with its executor. Use the shared Agent Interface contract for profile shape. Adding a consumer dependency here makes every other host pay for it. [Package boundary check](../scripts/check-package-boundaries.mjs)

## Why "surface"

Use the concrete name when you know what changed, such as a prompt, an example set or a skill file. Reserve *surface* for an interface that can measure any of them.

## Why the report never invents signal

A failed judge tells the reader that measurement failed. Assigning zero would make a missing observation evidence of poor agent performance and corrupt every downstream comparison. Keep the gap visible. [Report interpretation](./insight-report.md)

## Maintainer docs

For ownership decisions, see the [evaluation and improvement model](./design/loop-taxonomy.md). For inference, see [statistics decisions](./design/statistics-decisions.md) and the [benchmark review](./design/mlbenchmarks-book-review.md). For evidence used outside the package, see [research reporting](./research-report-methodology.md).
