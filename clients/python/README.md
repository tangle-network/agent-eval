# `agent-eval-rpc` Python Client

`agent-eval-rpc` lets Python programs call the judging and ingestion APIs implemented by `@tangle-network/agent-eval`.
The Python package validates requests and responses with Pydantic.
The Node package owns rubric execution, model calls, and scoring.

## Install

Python support and dependency versions are declared in [pyproject.toml](pyproject.toml).
Node support is declared in [the package engines](../../package.json).
The patched file-locking dependency raises the Python requirement; update older client
environments to the declared minimum before upgrading.

Install matching package versions:

```sh
pip install agent-eval-rpc
npm install --global @tangle-network/agent-eval
```

Configure an OpenAI-compatible model endpoint for judge calls:

```sh
export AGENT_EVAL_LLM_BASE_URL=https://api.openai.com/v1
export AGENT_EVAL_LLM_API_KEY="$YOUR_API_KEY"
export AGENT_EVAL_LLM_MODEL="$YOUR_MODEL_ID"
```

`OPENAI_BASE_URL`, `OPENAI_API_KEY`, and `OPENAI_MODEL` are also accepted.
The endpoint receives the content, rubric, and context passed to `client.judge()`.

The CLI resolves provider settings from environment variables.
An `OPENAI_API_KEY` or `TANGLE_API_KEY` can select that provider's default endpoint.
Set `AGENT_EVAL_LLM_BASE_URL` and `AGENT_EVAL_LLM_API_KEY` to make the route explicit.
TypeScript callers supply their transport, endpoint, and credentials directly.
Without a resolved endpoint and credential, `judge()` fails with `llm_not_configured`.

## Judge Content

```python
from agent_eval_rpc import Client

client = Client()
result = client.judge(
    content="The retry budget is checked before each provider call.",
    rubric_name="anti-slop",
)

print(result.composite)
print(result.dimensions)
print(result.failure_modes)
print(result.rationale)
```

`Client()` first checks for an HTTP server at `http://127.0.0.1:5005`.
If none is running, it invokes `agent-eval rpc` as a subprocess.
Inspect `client.transport` to see which path was selected.

For repeated or concurrent calls, start the server once:

```sh
agent-eval serve --port 5005
```

Then force HTTP from Python when desired:

```python
client = Client(transport="http", base_url="http://127.0.0.1:5005")
```

## Define A Rubric

Use a built-in rubric by name or pass an inline rubric.
Exactly one is required.

```python
from agent_eval_rpc import Client, FailureMode, Rubric, RubricDimension

rubric = Rubric(
    name="commit-message",
    description="Checks whether a commit message explains why the change exists.",
    systemPrompt="Score the commit message using the supplied response schema.",
    dimensions=[
        RubricDimension(
            id="explains_why",
            description="The message states the reason for the change.",
            weight=1.0,
        ),
    ],
    failureModes=[
        FailureMode(
            id="what-only",
            description="The message states the edit without its reason.",
        ),
    ],
)

result = Client().judge(content="fix retry accounting", rubric=rubric)
```

List the built-in rubrics and their version hashes:

```python
for rubric in Client().list_rubrics().rubrics:
    print(rubric.name, rubric.rubric_version)
```

## Client Options

```python
client = Client(
    base_url="http://127.0.0.1:5005",
    cli_path="agent-eval",
    transport="auto",
    timeout_s=200.0,
)
```

`client.judge()` returns a `JudgeResult`; field names and types live in [`models.py`](./src/agent_eval_rpc/models.py).

## Hosted Trace Ingestion

`HostedClient` sends trace spans to a server that implements the hosted ingest format.
This is separate from `Client`, which calls the local judging API.
Search ledgers ship from TypeScript with `agent-eval search ship`, because the TypeScript package writes them.

```python
from agent_eval_rpc import HostedClient, make_trace_span

with HostedClient(
    endpoint="https://your-ingest.example",
    api_key="tenant-token",
    tenant_id="acme",
) as client:
    response = client.ingest_traces([make_trace_span(
        trace_id="t-1", span_id="s-1", name="dispatch",
        start_time_unix_nano="1700000000000000000",
        end_time_unix_nano="1700000001000000000",
        tangle_run_id="run-1",
    )])
    assert response.accepted == 1
```

Review [`hosted.py`](./src/agent_eval_rpc/hosted.py) for typed span fields, Retry-After behavior, and producer attribute extensibility.

## Official Optimizer Bridges

The TypeScript campaign API can run official GEPA and SkillOpt through this package.
The Python client does not reimplement either algorithm.

### GEPA

Install the client and published GEPA package for the standard engine:

```sh
python -m pip install agent-eval-rpc
python -m pip install \
  "gepa==0.1.4" \
  "litellm>=1.83.0" \
  "tqdm>=4.66.1" \
  "cloudpickle>=3.0.0" \
  "datasets>=2.14.6" \
  "wandb"
```

Install these packages instead of `gepa[full]` because the full extra includes the unpatched MLflow server dependency.

From `clients/python` in an Agent Eval source checkout:

```sh
uv sync --frozen --group gepa-release
# For source-only engines or compositions:
uv sync --frozen --group gepa-source
```

See [campaign proposers](../../docs/campaign-proposers.md) for seed handling, final cases and [metered agent CLI engines](../../docs/campaign-proposers.md#metered-agent-cli-engines).
Composed recipes use the revision pinned in the [`gepa-source` group](./pyproject.toml).

### SkillOpt

Use the packaged prompts from the verified SkillOpt source. The
`skillopt-source` dependency group in [`pyproject.toml`](pyproject.toml) owns the
exact install requirement. In an Agent Eval source checkout, install the locked
group from `clients/python`:

```sh
uv sync --frozen --group skillopt-source
```

If you install the published `agent-eval-rpc` on its own, pass that same source
requirement to pip. The current PyPI SkillOpt wheel omits prompts required by
`ReflACTTrainer`; Eval checks for those prompts in the source build.

`skillOptOptimizationMethod()` wiring, proxy metering, and resume identity checks are owned by [`docs/campaign-proposers.md`](../../docs/campaign-proposers.md).

### DSPy

Install the Agent Eval adapters and the DSPy version selected by the
`dspy` extra in [pyproject.toml](pyproject.toml).

```sh
python -m pip install "agent-eval-rpc[dspy]"
```

```python
import os

import dspy

from agent_eval_rpc import DspyJudgeMetric

dspy.configure_cache(restrict_pickle=True)
metric = DspyJudgeMetric(rubric_name="answer-quality")

gepa = dspy.GEPA(
    metric=metric.feedback,
    reflection_lm=dspy.LM(os.environ["DSPY_REFLECTION_MODEL"]),
    max_metric_calls=100,
)
optimized = gepa.compile(program, trainset=train, valset=selection)

mipro = dspy.MIPROv2(metric=metric, auto="light")
```

Set `DSPY_REFLECTION_MODEL` to your configured DSPy model identifier, including its provider prefix.
Use `metric.feedback` for `dspy.GEPA`.
It returns `dspy.Prediction(score=..., feedback=...)` with dimension scores, failure modes, wins, and rationale.
Use the metric object directly for MIPROv2, SIMBA, bootstrap, and evaluation APIs that expect a number.
Identical calls share one judge result, including concurrent calls.
`DspyJudgeMetric` rejects DSPy's default unrestricted disk-cache pickle handling.
Configure the official restricted cache as shown above, or call `dspy.configure_cache(enable_disk_cache=False)` before creating the metric.

DSPy programs should use DSPy's official optimizers directly.
Agent Eval also runs the official `dspy.RLM` for recursive trace analysis.
The TypeScript API starts the Python bridge, provides authenticated trace tools, calls a caller-owned model execution path, enforces model and trace-read limits, and validates cited findings.
The Python bridge owns no trace storage or model credentials.

A generic RLM `SUBMIT` answer may be a string or a native dictionary/list of finite JSON. The bridge returns strings unchanged after the existing whitespace check and serializes dictionaries/lists as lossless JSON with Unicode preserved; other native types are errors. It does not evaluate Python-literal text, relax the consumer's answer schema, or spend a repair call on serialization.

### The raw-finding wire contract

The TypeScript and Python clients decode findings against the same generated contract.
Rules, rejection codes, and `canonical_findings_json` live in [`finding_codec.py`](./src/agent_eval_rpc/finding_codec.py) and [`docs/trace-analysis.md`](../../docs/trace-analysis.md).

```ts
import {
  createDspyRlmTraceEngine,
  type DspyRlmTraceEngineOptions,
} from '@tangle-network/agent-eval/analyst'
import { analyzeTraces } from '@tangle-network/agent-eval/traces'

type ModelOwner = Pick<
  DspyRlmTraceEngineOptions,
  'call' | 'callRef' | 'recordExecution' | 'model' | 'pricing'
>

export async function analyzeRun(modelOwner: ModelOwner) {
  const engine = createDspyRlmTraceEngine({
    ...modelOwner,
    runner: { command: '.venv/bin/python' },
  })

  return analyzeTraces(
    { question: 'What first caused this run to fail?' },
    { source: 'run.otlp.jsonl', engine, toolGroup: 'singleTrace' },
  )
}
```

See [Trace Analysis](../../docs/trace-analysis.md) for custom definitions, limits, result fields, and the public quality benchmark.

The caller supplies the model identifier and endpoint rates with its execution callbacks.
DSPy and the Optimize Anything bridge require different GEPA versions.
The [development commands](#development) select each locked environment separately.

See [campaign proposers](../../docs/campaign-proposers.md) before resuming a run from a pickle.
Use Linux or WSL rather than native Windows so a timeout can terminate the complete Python process tree.

## Errors

| Exception | Meaning |
|---|---|
| `ValidationError` | The request does not match the Python or server schema |
| `RubricNotFoundError` | The named built-in rubric does not exist |
| `TransportError` | The HTTP server or subprocess could not be reached |
| `AgentEvalError` | Base class for client errors |

Errors include `.code` and `.details` when the server returned structured error data.

## Versions

The Python and npm packages are released with the same version.
Use `client.version()` to check the running Node package and wire-format version:

```python
version = Client().version()
print(version.version, version.wire_version)
```

## Development

From the repository root, build Node before running cross-language tests:

```sh
pnpm install --frozen-lockfile
pnpm build
cd clients/python
```

Lint the client, then run each compatibility suite with its locked dependencies:

```sh
uv run --frozen --extra dev ruff check .

uv sync --frozen --extra dev --group gepa-release
AGENT_EVAL_EXPECT_GEPA_RELEASE=1 \
  uv run --frozen --extra dev --group gepa-release \
  pytest tests/test_gepa_release_compatibility.py tests/test_gepa_bridge.py

uv sync --frozen --extra dev --group skillopt-source --group gepa-source
uv run --frozen --extra dev --group skillopt-source --group gepa-source pytest

uv sync --frozen --extra dev --extra dspy
uv run --frozen --extra dev --extra dspy pytest tests/test_dspy_metric.py tests/test_dspy_rlm_bridge*.py
```

Keep the same extras and groups on `uv sync` and `uv run`.
Each `uv sync` switches the local environment to that optimizer's required dependency set.
The runnable Python example is [`examples/judge_anti_slop.py`](./examples/judge_anti_slop.py).
