# Eval Fixtures

## When To Use It

Use a fixture when the task, starter files and deterministic acceptance check belong together and your dispatch can already execute one scenario. Keep the ordinary campaign path for traces, scoring and held-out comparisons.

<a id="api"></a>

## Minimal Flow

Create an `evals/<name>/` folder with the task in `PROMPT.md`. For a coding task, put starter files beside a local `EVAL.ts` or `EVAL.tsx` and its module package manifest. Use prompt-only validation when the corpus has no executable check. [Example fixture](../examples/eval-fixtures-quickstart/evals/login-form/)

Plan and run with the same fixture configuration, judges, dispatch revision, seed, repetitions and run directory. Change the dispatch revision when its behavior changes outside the tracked inputs. A preview of an unjudged campaign cannot tell you which judged cells are cached. [Planner and loader](../src/campaign/fixtures.ts) · [Campaign cache planner](../src/campaign/plan-campaign-run.ts)

## What Agents Should Extend

Add the case and deterministic check first. Extend the existing dispatch when the runtime needs new inputs. Add a judge where the artifact check leaves a meaningful quality question.

## Example

Run the [offline quickstart](../examples/eval-fixtures-quickstart/index.ts) with `pnpm tsx examples/eval-fixtures-quickstart/index.ts`. It plans with the judge, dispatches the work and plans again using the same judge and run directory. Its dispatch illustrates the fixture interface. Supply the product dispatch when evaluating actual agent changes.
