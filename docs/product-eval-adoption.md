# Product Eval Adoption

This guide is for teams adding `@tangle-network/agent-eval` to a real agent
product. The package supplies evaluation contracts and runtime primitives. Your
product supplies the actual workflow adapter, state, credentials, tools, UI, and
storage.

## Goal

Use the same loop for production, replay, and optimization:

## What The Product Owns

The product owns:

## Minimal Production Adapter

Start with a small adapter that mirrors one real workflow.

## Validator Order

Use deterministic checks before judges.

## Traces And Feedback

Every serious run should record:

## Datasets And Holdouts

Use four splits:

## Optimization

Use `runImprovementLoop()` when a `SurfaceProposer` supplies candidates for Agent Eval's search loop.

## Release Gate

A launch or promotion should require:

## Product Patterns

### Coding Or Builder Agent

Use sandbox/build/test/serve/browser validators. Add intent and semantic
concept judges only after the generated app runs.

### Browser Agent

Record browser steps, screenshots, network errors, console errors, and final
state. Use deterministic DOM/API assertions before visual or semantic judges.

### Domain Agent

Use domain fixtures, jurisdiction/date metadata, retrieval spans, and
professional judges. Fail missing/stale evidence separately from bad reasoning.

### Workflow Or Integration Agent

Use `@tangle-network/agent-integrations` manifests as readiness inputs. Gate
missing connections, missing scopes, approval-required writes, and stale tokens
before blaming the agent prompt.

### Voice Agent

Record transcript, timing, interruptions, tool calls, and task outcome. Judge
conversation quality separately from tool success and policy compliance.

## Anti-Patterns

- Evaluating only final prose for an agent that actually builds, browses, or
  calls tools.
- Letting an LLM judge override failed tests.
- Optimizing on examples that users will never hit.
- Recording traces as logs but never converting them to datasets.
- Calling every failure a prompt failure when context, data, auth, or runtime
  readiness was missing.
- Shipping reports without run ids, commits, model ids, or evidence links.

```ts
interface ProductEvalAdapter<TState, TAction> {
  observe(taskId: string): Promise<TState>
  validate(state: TState): Promise<ControlEvalResult[]>
  decide(input: {
    state: TState
    evals: ControlEvalResult[]
    history: unknown[]
  }): Promise<TAction | 'stop'>
  act(taskId: string, action: TAction): Promise<void>
}
```
