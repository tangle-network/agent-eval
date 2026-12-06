# Agent Control Runtime

Budgeted `observe -> validate -> decide -> act` loop for product agents.

```text
observe state -> validate state -> decide next action -> act -> repeat
```

## Core API

```ts
import {
  objectiveEval,
  runAgentControlLoop,
  subjectiveEval,
} from '@tangle-network/agent-eval'

const result = await runAgentControlLoop({
  intent: 'Create a final answer with citations and no math errors.',
  budget: { maxSteps: 6, maxWallMs: 180_000, maxCostUsd: 1.50 },

  async observe() {
    return await readCurrentTaskState()
  },

  async validate({ state }) {
    return [
      objectiveEval({
        id: 'citations-present',
        passed: state.citations.length >= 2,
        severity: 'critical',
      }),
      objectiveEval({
        id: 'math-reconciles',
        passed: state.mathErrors.length === 0,
        severity: 'critical',
      }),
      subjectiveEval({
        id: 'answer-usefulness',
        passed: state.judgeScore >= 0.8,
        score: state.judgeScore,
        severity: 'warning',
      }),
    ]
  },

  async decide({ evals, history }) {
    const failed = evals.filter((e) => !e.passed)
    if (!failed.length) return { type: 'stop', pass: true, reason: 'done' }
    return {
      type: 'continue',
      action: { type: 'revise', failures: failed.map((e) => e.id) },
      reason: `fix ${failed.map((e) => e.id).join(', ')}`,
    }
  },

  async act(action) {
    return await worker.act(action)
  },

  getActionCostUsd: ({ result }) => result.costUsd,
  stopPolicies: {
    maxNoProgressSteps: 2,
    maxRepeatedActions: 3,
  },
})
```

```ts
interface ProductControlAdapter<State, Action, ActionResult> {
  observe(): Promise<State>
  validate(state: State): Promise<ControlEvalResult[]>
  decide(ctx: ControlContext<State, Action, ActionResult>): Promise<ControlDecision<Action>>
  act(action: Action): Promise<ActionResult>
}
```

Prefer objective validators before subjective judges. Keep holdout out of the loop's training path.
Put reusable loop mechanics in `agent-eval`; put product state, actions, credentials, and UI storage downstream.

## What the Runtime Guarantees

- `maxSteps`, `maxWallMs`, and `maxCostUsd` guard runaway loops.
- repeated-action and no-progress stop policies catch stuck behavior.
- `actionFailure: 'continue'` records worker failures and lets policy recover.
- `actionFailure: 'stop'` fails fast for workflows where a failed action should
  abort.
- observation, validation, decision, stop-policy, and action failures are
  returned as structured `runtimeErrors` instead of disappearing.
- trace sink and `onStep` callback failures are recorded in `runtimeErrors`
  but do not abort the control loop. Agent progress should not depend on
  telemetry availability.
- action-policy preflight belongs before `act()`. Use `evaluateActionPolicy`
  to block or label side effects, budget breaches, and missing expected
  outcomes before any irreversible action runs.
- when a `TraceStore` is supplied, the runtime emits:
  - one run
  - one tool span per control step
  - one judge span per eval result
  - budget ledger entries for recorded spend

## Propose / Review and shared sandbox

Use `runProposeReview` for iterative propose/verify/review. Share one sandbox when harness and judge need the same files or browser state; use separate sandboxes for parallel or destructive variants. See [feedback trajectories](./feedback-trajectories.md) and [feature guide](./feature-guide.md).
