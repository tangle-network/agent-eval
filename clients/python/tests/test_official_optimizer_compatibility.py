from __future__ import annotations

import json
import logging
import math
import os
import subprocess
import sys
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib import resources
from importlib.metadata import distribution, version
from pathlib import Path
from typing import Any

import pytest

from agent_eval_rpc.gepa_compat_0_1_4 import GEPA_REVISION

REQUIRED_SKILLOPT_PROMPTS = {
    "analyst_error.md",
    "analyst_error_full_rewrite.md",
    "analyst_error_rewrite.md",
    "analyst_success.md",
    "analyst_success_full_rewrite.md",
    "analyst_success_rewrite.md",
    "lr_autonomous.md",
    "merge_failure.md",
    "merge_failure_full_rewrite.md",
    "merge_failure_rewrite.md",
    "merge_final.md",
    "merge_final_full_rewrite.md",
    "merge_final_rewrite.md",
    "merge_success.md",
    "merge_success_full_rewrite.md",
    "merge_success_rewrite.md",
    "meta_skill.md",
    "ranking.md",
    "ranking_rewrite.md",
    "rewrite_skill.md",
    "slow_update.md",
}
REQUEST_FIXTURES = Path(__file__).with_name("fixtures")


def _request_fixture(name: str) -> dict[str, Any]:
    return json.loads((REQUEST_FIXTURES / name).read_text())


def _assert_installed_git_package(
    package: str,
    expected_version: str,
    source_url: str,
    commit: str,
) -> None:
    assert version(package) == expected_version
    direct_url = json.loads(distribution(package).read_text("direct_url.json") or "{}")
    assert direct_url == {
        "url": source_url,
        "vcs_info": {
            "commit_id": commit,
            "requested_revision": commit,
            "vcs": "git",
        },
    }


def _assert_installed_gepa_runtime() -> None:
    if os.environ.get("AGENT_EVAL_EXPECT_GEPA_RELEASE") == "1":
        assert version("gepa") == "0.1.4"
        direct_url = distribution("gepa").read_text("direct_url.json")
        assert direct_url is None or "vcs_info" not in json.loads(direct_url)
        return
    _assert_installed_git_package(
        "gepa",
        "0.1.4",
        "https://github.com/gepa-ai/gepa.git",
        GEPA_REVISION,
    )


def test_engine_module_registers_with_official_gepa_registry(
    monkeypatch,
    tmp_path: Path,
) -> None:
    from gepa.oa.registry import get_engine_cls

    from agent_eval_rpc.gepa_bridge import _import_engine_modules

    module_name = "agent_eval_custom_engine"
    (tmp_path / f"{module_name}.py").write_text(
        "\n".join(
            [
                "from gepa.optimize_anything import register_engine",
                "class CustomEngine:",
                "    pass",
                "register_engine('agent-eval-test-engine', CustomEngine)",
            ]
        )
    )
    monkeypatch.syspath_prepend(str(tmp_path))

    _import_engine_modules([module_name])

    registered = get_engine_cls("agent-eval-test-engine")
    assert registered.__module__ == module_name
    assert registered.__name__ == "CustomEngine"


class _LocalChatHandler(BaseHTTPRequestHandler):
    requests: list[dict[str, Any]]
    response_content: str | None = None
    failures_remaining: int = 0
    finish_reason: str = "stop"
    # Answer like agent-eval's proxy once this many requests were served.
    request_limit: int | None = None

    def do_POST(self) -> None:
        content_length = int(self.headers["Content-Length"])
        request = json.loads(self.rfile.read(content_length))
        self.requests.append(
            {
                "authorization": self.headers.get("Authorization"),
                "body": request,
                "path": self.path,
            }
        )
        handler_type = type(self)
        limit = handler_type.request_limit
        if limit is not None and len(self.requests) > limit:
            reason = "optimizer model request limit reached"
            response = json.dumps({"error": reason}).encode()
            self.send_response(429)
            # The wire name agent-eval's TypeScript proxy sets on a budget
            # refusal; its value is the fixed ASCII refusal kind, and the
            # reason text stays in the JSON body.
            self.send_header("x-agent-eval-refusal", "request-limit")
            self.send_header("Content-Length", str(len(response)))
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(response)
            return
        if handler_type.failures_remaining > 0:
            handler_type.failures_remaining -= 1
            response = json.dumps(
                {
                    "error": {
                        "code": "rate_limit",
                        "message": "retry this request",
                        "type": "rate_limit_error",
                    }
                }
            ).encode()
            self.send_response(429)
            self.send_header("Content-Length", str(len(response)))
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(response)
            return

        content = self.response_content
        if content is None:
            content = json.dumps(
                {
                    "batch_size": 1,
                    "failure_summary": [
                        {
                            "count": 1,
                            "description": "The required response rule is absent.",
                            "failure_type": "missing_rule",
                        }
                    ],
                    "patch": {
                        "edits": [
                            {
                                "content": "\n\n## Required Rule\nALWAYS_RETURN_READY\n",
                                "op": "append",
                            }
                        ],
                        "reasoning": "Add the missing response rule.",
                    },
                }
            )
        response = json.dumps(
            {
                "choices": [
                    {
                        "finish_reason": self.finish_reason,
                        "index": 0,
                        "message": {
                            "content": content,
                            "role": "assistant",
                        },
                    }
                ],
                "created": 0,
                "id": "chatcmpl-local",
                "model": "local-model",
                "object": "chat.completion",
                "usage": {
                    "completion_tokens": 13,
                    "prompt_tokens": 11,
                    "total_tokens": 24,
                },
            }
        ).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(response)))
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(response)

    def log_message(self, format: str, *args: Any) -> None:
        del format, args


@contextmanager
def _local_chat_server(
    response_content: str | None = None,
    *,
    failures: int = 0,
    finish_reason: str = "stop",
    request_limit: int | None = None,
) -> Iterator[tuple[str, list[dict[str, Any]]]]:
    requests: list[dict[str, Any]] = []
    handler = type(
        "RecordingLocalChatHandler",
        (_LocalChatHandler,),
        {
            "failures_remaining": failures,
            "finish_reason": finish_reason,
            "request_limit": request_limit,
            "requests": requests,
            "response_content": response_content,
        },
    )
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}/v1", requests
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        assert not thread.is_alive()


class _SkillOptCallbackHandler(BaseHTTPRequestHandler):
    requests: list[dict[str, Any]]
    token: str

    def do_POST(self) -> None:
        content_length = int(self.headers["Content-Length"])
        request = json.loads(self.rfile.read(content_length))
        self.requests.append(
            {
                "authorization": self.headers.get("Authorization"),
                "body": request,
                "path": self.path,
            }
        )
        candidate = request["candidate"]
        score = 1.0 if "ALWAYS_RETURN_READY" in candidate else 0.0
        response = json.dumps(
            {
                "score": score,
                "info": {
                    "artifact": {"answer": "READY" if score else "NOT READY"},
                    "dimensions": {"correctness": score},
                    "notes": "" if score else "The required response rule is absent.",
                },
            }
        ).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(response)))
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(response)

    def log_message(self, format: str, *args: Any) -> None:
        del format, args


@contextmanager
def _skillopt_callback_server(
    token: str,
) -> Iterator[tuple[str, list[dict[str, Any]]]]:
    requests: list[dict[str, Any]] = []
    handler = type(
        "RecordingSkillOptCallbackHandler",
        (_SkillOptCallbackHandler,),
        {"requests": requests, "token": token},
    )
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}/evaluate", requests
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        assert not thread.is_alive()


def test_agent_eval_uses_official_gepa_lm_behavior(caplog) -> None:
    from gepa.lm import LM

    from agent_eval_rpc.gepa_bridge import _official_reflection_model, _ProxyUsage

    usage = _ProxyUsage()
    with _local_chat_server(
        "TRUNCATED",
        failures=1,
        finish_reason="length",
    ) as (base_url, requests):
        model = _official_reflection_model(
            config={
                "apiKey": "local-test-key",
                "baseUrl": base_url,
                "model": "local-model",
                "budget": {
                    "maxCostUsd": 1,
                    "maxRequests": 10,
                    "maxRequestBytes": 100_000,
                    "maxResponseBytes": 100_000,
                    "maxOutputTokensPerRequest": 64,
                    "requestTimeoutMs": 5_000,
                    "pricing": {
                        "inputUsdPerMillion": 1.0,
                        "outputUsdPerMillion": 2.0,
                    },
                },
            },
            options={"num_retries": 1, "temperature": 0.2},
            shared_usage=usage,
        )

        assert isinstance(model, LM)
        with caplog.at_level(logging.WARNING, logger="gepa.lm"):
            assert model("first") == "TRUNCATED"
            assert model.batch_complete(
                [
                    [{"role": "user", "content": "second"}],
                    [{"role": "user", "content": "third"}],
                ],
                max_workers=2,
            ) == ["TRUNCATED", "TRUNCATED"]

    assert len(requests) == 4
    assert all(request["path"] == "/v1/chat/completions" for request in requests)
    assert all(request["body"]["model"] == "local-model" for request in requests)
    assert all(request["body"]["max_tokens"] == 64 for request in requests)
    assert all(request["body"]["temperature"] == 0.2 for request in requests)
    assert sum("LM response was truncated" in record.message for record in caplog.records) == 3
    snapshot = usage.snapshot()
    assert math.isclose(snapshot.pop("costUsd"), 0.000111, abs_tol=1e-12)
    assert snapshot == {
        "calls": 3,
        "requestAttempts": 4,
        "refusedAttempts": 0,
        "inputTokens": 33,
        "outputTokens": 39,
        "totalTokens": 72,
    }
    usage.close()


@pytest.mark.parametrize("priced", [True, False], ids=["priced", "subscription"])
def test_agent_eval_gepa_proxy_drives_the_official_engine(
    tmp_path: Path,
    priced: bool,
) -> None:
    from gepa.lm import LM
    from gepa.optimize_anything import optimize_anything

    from agent_eval_rpc.gepa_api import load_gepa_api
    from agent_eval_rpc.gepa_bridge import _engine_config, _ProxyUsage

    evaluations: list[tuple[str, str]] = []

    def evaluate(candidate: str, example: dict[str, str]) -> tuple[float, dict[str, str]]:
        evaluations.append((candidate, example["id"]))
        score = 1.0 if "ALWAYS_RETURN_READY" in candidate else 0.0
        return score, {"feedback": "The candidate must contain ALWAYS_RETURN_READY."}

    usage = _ProxyUsage()
    with _local_chat_server("```\nALWAYS_RETURN_READY\n```") as (
        base_url,
        model_requests,
    ):
        config = _engine_config(
            load_gepa_api(),
            {
                "engine": "gepa",
                "engineConfig": {
                    "engine": {
                        "capture_stdio": False,
                        "max_workers": 1,
                        "parallel": False,
                        "raise_on_exception": True,
                    },
                    "reflection": {
                        "reflection_minibatch_size": 1,
                        "skip_perfect_score": False,
                    },
                },
                "maxEvaluations": 4,
                # A subscription lane has no rates, so no dollar ceiling either.
                **({"maxProposerCostUsd": 1.0} if priced else {}),
            },
            tmp_path / "proxied-gepa",
            seed=7,
            model_proxy={
                "apiKey": "local-test-key",
                "baseUrl": base_url,
                "model": "local-model",
                "budget": {
                    "maxRequests": 10,
                    "maxRequestBytes": 100_000,
                    "maxResponseBytes": 100_000,
                    "maxOutputTokensPerRequest": 256,
                    "requestTimeoutMs": 5_000,
                    **(
                        {
                            "maxCostUsd": 1,
                            "pricing": {
                                "inputUsdPerMillion": 1.0,
                                "outputUsdPerMillion": 2.0,
                            },
                        }
                        if priced
                        else {}
                    ),
                },
            },
            proxy_usage=usage,
        )
        assert isinstance(config.engine_config["reflection"]["reflection_lm"], LM)
        assert config.engine_config["engine"]["seed"] == 7
        result = optimize_anything(
            "BASELINE",
            evaluator=evaluate,
            dataset=[{"id": "train"}],
            valset=[{"id": "selection"}],
            objective="Add the required response rule.",
            config=config,
        )

    assert result.best_candidate == "ALWAYS_RETURN_READY"
    assert result.best_score == 1.0
    assert result.total_evals == 4
    assert len(model_requests) == 1
    assert model_requests[0]["body"] == _request_fixture("gepa-chat-request.json")
    assert model_requests[0]["authorization"] == "Bearer local-test-key"
    assert model_requests[0]["path"] == "/v1/chat/completions"
    assert model_requests[0]["body"]["model"] == "local-model"
    assert model_requests[0]["body"]["max_tokens"] == 256
    cost = 0.000037 if priced else 0.0
    assert usage.snapshot() == {
        "calls": 1,
        "requestAttempts": 1,
        "refusedAttempts": 0,
        "costUsd": cost,
        "inputTokens": 11,
        "outputTokens": 13,
        "totalTokens": 24,
    }
    assert result.metadata["adapter_cost"] == cost
    assert evaluations == [
        ("BASELINE", "selection"),
        ("BASELINE", "train"),
        ("ALWAYS_RETURN_READY", "train"),
        ("ALWAYS_RETURN_READY", "selection"),
    ]
    usage.close()


def test_official_gepa_engine_stops_at_the_first_proxy_refusal(tmp_path: Path) -> None:
    from gepa.optimize_anything import optimize_anything

    from agent_eval_rpc.gepa_api import load_gepa_api
    from agent_eval_rpc.gepa_bridge import _engine_config, _ProxyUsage

    evaluations: list[str] = []

    def evaluate(candidate: str, example: dict[str, str]) -> tuple[float, dict[str, str]]:
        evaluations.append(example["id"])
        return 0.0, {"feedback": "The candidate must contain ALWAYS_RETURN_READY."}

    usage = _ProxyUsage()
    # The one admitted reflection proposes a candidate that still scores 0, so
    # GEPA would keep iterating; every later reflection is refused.
    with _local_chat_server("```\nSTILL_WRONG\n```", request_limit=1) as (base_url, requests):
        config = _engine_config(
            load_gepa_api(),
            {
                "engine": "gepa",
                "engineConfig": {
                    "engine": {
                        "capture_stdio": False,
                        "max_workers": 1,
                        "parallel": False,
                        "raise_on_exception": True,
                    },
                    "reflection": {
                        "reflection_minibatch_size": 1,
                        "skip_perfect_score": False,
                    },
                },
                "maxEvaluations": 40,
            },
            tmp_path / "refused-gepa",
            seed=7,
            model_proxy={
                "apiKey": "local-test-key",
                "baseUrl": base_url,
                "model": "local-model",
                "budget": {
                    "maxRequests": 1,
                    "maxRequestBytes": 100_000,
                    "maxResponseBytes": 100_000,
                    "maxOutputTokensPerRequest": 256,
                    "requestTimeoutMs": 5_000,
                },
            },
            proxy_usage=usage,
        )
        result = optimize_anything(
            "BASELINE",
            evaluator=evaluate,
            dataset=[{"id": "train"}],
            valset=[{"id": "selection"}],
            objective="Add the required response rule.",
            config=config,
        )

    # Seed on selection, then per iteration one parent minibatch (plus the
    # proposal's minibatch when one was made): the run ends at the refusal
    # instead of spending the rest of its 40 evaluations.
    assert len(evaluations) <= 4
    assert result.best_candidate == "BASELINE"
    snapshot = usage.snapshot()
    assert snapshot["calls"] == 1
    assert snapshot["refusedAttempts"] >= 1
    assert snapshot["requestAttempts"] == len(requests) == 1 + snapshot["refusedAttempts"]
    usage.close()


def test_only_a_metered_bridge_run_uses_litellms_packaged_price_list() -> None:
    probe = "\n".join(
        [
            "import os, socket",
            "def refuse(self, address):",
            "    raise SystemExit(f'connected to {address}')",
            "socket.socket.connect = refuse",
            "from agent_eval_rpc.gepa_bridge import _require_model_proxy_dependencies",
            "_require_model_proxy_dependencies({'modelProxy': None})",
            # An unmetered dollar cap depends on the current price list.
            "assert 'LITELLM_LOCAL_MODEL_COST_MAP' not in os.environ",
            "_require_model_proxy_dependencies({'modelProxy': {}})",
            "import litellm",
            "assert litellm.model_cost",
        ]
    )
    environment = {
        name: value
        for name, value in os.environ.items()
        if name != "LITELLM_LOCAL_MODEL_COST_MAP"
    }
    finished = subprocess.run(
        [sys.executable, "-c", probe], capture_output=True, env=environment, text=True
    )
    assert finished.returncode == 0, finished.stderr
    assert "model cost map" not in finished.stderr


def test_agent_eval_gepa_bridge_resumes_state_from_a_real_prior_run(
    monkeypatch,
    tmp_path: Path,
) -> None:
    import httpx

    from agent_eval_rpc import gepa_bridge
    from agent_eval_rpc.gepa_compat_0_1_4 import load_restore_observer

    _assert_installed_gepa_runtime()
    evaluations: list[str] = []

    def callback_post(url: str, **kwargs: Any) -> httpx.Response:
        # Like the TypeScript owner, the run's evaluation budget spans attempts.
        evaluations.append(kwargs["json"]["exampleId"])
        if len(evaluations) > 4:
            return httpx.Response(
                429,
                json={"error": "evaluation limit reached"},
                request=httpx.Request("POST", url),
            )
        candidate = kwargs["json"]["candidate"]
        score = 1.0 if "ALWAYS_RETURN_READY" in candidate else 0.0
        return httpx.Response(
            200,
            json={
                "score": score,
                "info": {"feedback": "The candidate must contain ALWAYS_RETURN_READY."},
            },
            request=httpx.Request("POST", url),
        )

    monkeypatch.setattr(httpx, "post", callback_post)
    output_root = tmp_path / "bridge-output"
    input_path = tmp_path / "input.json"
    output_path = tmp_path / "output.json"

    with _local_chat_server("```\nALWAYS_RETURN_READY\n```") as (
        base_url,
        model_requests,
    ):
        compatible_run_id = "a" * 64
        input_value = {
            "engineModules": [],
            "attemptId": "first-run",
            "compatibleRunId": compatible_run_id,
            "runId": compatible_run_id,
            "runtimeIdentity": gepa_bridge._runtime_identity([]),
            "resume": "if-compatible",
            "trustedResumeState": True,
            "evaluationId": "resume-test",
            "seed": 7,
            "callbackUrl": "http://127.0.0.1:9/evaluate",
            "callbackToken": "local-callback-token",
            "timeoutMs": 1_800_000,
            "recipe": {
                "kind": "engine",
                "run": {
                    "engine": "gepa",
                    "engineConfig": {
                        "engine": {
                            "capture_stdio": False,
                            "max_workers": 1,
                            "parallel": False,
                            "raise_on_exception": True,
                        },
                        "reflection": {
                            "reflection_minibatch_size": 1,
                            "skip_perfect_score": False,
                        },
                    },
                    "maxEvaluations": 4,
                    "maxProposerCostUsd": 1.0,
                },
            },
            "objective": "Add the required response rule.",
            "seedCandidate": "BASELINE",
            "trainSet": [{"id": "train", "data": {"prompt": "Return READY."}}],
            "selectionSet": [{"id": "selection", "data": {"prompt": "Return READY."}}],
            "maxCandidateChars": 1_000,
            "maxPopulationCandidates": 4,
            "maxEvidenceChars": 10_000,
            "modelProxy": {
                "apiKey": "local-model-token",
                "baseUrl": base_url,
                "model": "local-model",
                "budget": {
                    "maxCostUsd": 1,
                    "maxRequests": 10,
                    "maxRequestBytes": 100_000,
                    "maxResponseBytes": 100_000,
                    "maxOutputTokensPerRequest": 256,
                    "requestTimeoutMs": 5_000,
                    "pricing": {
                        "inputUsdPerMillion": 1.0,
                        "outputUsdPerMillion": 2.0,
                    },
                },
            },
            "outputDir": str(output_root),
        }

        def run_bridge(attempt_id: str) -> dict[str, Any]:
            input_value["attemptId"] = attempt_id
            input_path.write_text(json.dumps(input_value))
            monkeypatch.setattr(
                sys,
                "argv",
                [
                    "gepa-bridge",
                    "--input",
                    str(input_path),
                    "--output",
                    str(output_path),
                ],
            )
            gepa_bridge.main()
            return json.loads(output_path.read_text())

        first = run_bridge("first-run")
        first_run_dir = output_root / "runs" / first["runId"]
        with pytest.raises(RuntimeError, match="supports only the published 0.1.4"):
            load_restore_observer(
                first_run_dir,
                {
                    "package": "gepa",
                    "revision": "different-revision",
                    "version": "0.1.4",
                },
                trusted=True,
            )
        first_evaluations = len(evaluations)
        assert first_evaluations == 4
        input_value["remainingEvaluations"] = 0
        second = run_bridge("second-run")
        # The resumed attempt answers GEPA's discarded seed re-score from the
        # restored state instead of spending the exhausted budget.
        assert len(evaluations) == first_evaluations

    assert first["resumed"] is False
    assert first["seedApplied"] is True
    assert first["bestCandidate"] == "ALWAYS_RETURN_READY"
    assert second["resumed"] is True
    assert second["runId"] == first["runId"]
    assert second["bestCandidate"] == "ALWAYS_RETURN_READY"
    assert second["bestScore"] == 1.0
    assert len(model_requests) == 1
    state_path = first_run_dir / "engine" / "state" / "gepa_state.bin"
    assert state_path.stat().st_size > 0


def test_concurrent_gepa_runs_keep_their_logs_off_the_process_streams(
    monkeypatch,
    tmp_path: Path,
) -> None:
    """Two explore runs on concurrent threads, then the continue stage.

    GEPA's default run logger swaps sys.stdout and sys.stderr for its run, so
    overlapping runs restored each other's swapped streams; a bridge process
    then failed in the continue stage with a closed run log as its stdout.
    """
    import httpx

    from agent_eval_rpc import gepa_bridge

    _assert_installed_gepa_runtime()
    stdout, stderr = sys.stdout, sys.stderr
    streams_at_evaluation: list[bool] = []

    def callback_post(url: str, **kwargs: Any) -> httpx.Response:
        streams_at_evaluation.append(sys.stdout is stdout and sys.stderr is stderr)
        candidate = kwargs["json"]["candidate"]
        score = 1.0 if "ALWAYS_RETURN_READY" in candidate else 0.0
        return httpx.Response(
            200,
            json={
                "score": score,
                "info": {"feedback": "The candidate must contain ALWAYS_RETURN_READY."},
            },
            request=httpx.Request("POST", url),
        )

    def gepa_run(max_evaluations: int) -> dict[str, Any]:
        return {
            "engine": "gepa",
            "engineConfig": {
                "engine": {
                    "capture_stdio": False,
                    "max_workers": 1,
                    "parallel": False,
                    "raise_on_exception": True,
                },
                "reflection": {
                    "reflection_minibatch_size": 1,
                    "skip_perfect_score": False,
                },
            },
            "maxEvaluations": max_evaluations,
        }

    monkeypatch.setattr(httpx, "post", callback_post)
    output_root = tmp_path / "bridge-output"
    input_path = tmp_path / "input.json"
    output_path = tmp_path / "output.json"
    compatible_run_id = "b" * 64
    with _local_chat_server("```\nALWAYS_RETURN_READY\n```") as (base_url, _):
        input_path.write_text(
            json.dumps(
                {
                    "engineModules": [],
                    "attemptId": "omni-run",
                    "compatibleRunId": compatible_run_id,
                    "runId": f"{compatible_run_id}-omni-run",
                    "runtimeIdentity": gepa_bridge._runtime_identity([]),
                    "resume": "if-compatible",
                    "trustedResumeState": True,
                    "evaluationId": "concurrent-logs-test",
                    "seed": 7,
                    "callbackUrl": "http://127.0.0.1:9/evaluate",
                    "callbackToken": "local-callback-token",
                    "timeoutMs": 1_800_000,
                    "recipe": {
                        "kind": "omni",
                        "maxWorkers": 2,
                        "explore": [gepa_run(4), gepa_run(4)],
                        "continueWith": gepa_run(4),
                    },
                    "objective": "Add the required response rule.",
                    "seedCandidate": "BASELINE",
                    "trainSet": [{"id": "train", "data": {"prompt": "Return READY."}}],
                    "selectionSet": [{"id": "selection", "data": {"prompt": "Return READY."}}],
                    "maxCandidateChars": 1_000,
                    "maxPopulationCandidates": 13,
                    "maxEvidenceChars": 10_000,
                    "modelProxy": {
                        "apiKey": "local-model-token",
                        "baseUrl": base_url,
                        "model": "local-model",
                        "budget": {
                            "maxRequests": 10,
                            "maxRequestBytes": 100_000,
                            "maxResponseBytes": 100_000,
                            "maxOutputTokensPerRequest": 256,
                            "requestTimeoutMs": 5_000,
                        },
                    },
                    "outputDir": str(output_root),
                }
            )
        )
        monkeypatch.setattr(
            sys,
            "argv",
            ["gepa-bridge", "--input", str(input_path), "--output", str(output_path)],
        )
        try:
            gepa_bridge.main()
            streams_after = (sys.stdout, sys.stderr)
        finally:
            sys.stdout, sys.stderr = stdout, stderr

    output = json.loads(output_path.read_text())
    assert output["recipeKind"] == "omni"
    assert output["bestCandidate"] == "ALWAYS_RETURN_READY"
    assert streams_at_evaluation and all(streams_at_evaluation)
    assert streams_after[0] is stdout
    assert streams_after[1] is stderr
    run_dir = output_root / "runs" / output["runId"]
    for stage in ("explore-0", "explore-1", "continue"):
        assert (run_dir / stage / "state" / "run_log.txt").read_text().strip()


def _run_source_bridge(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    recipe: dict[str, Any],
    measure: Any,
    **settings: Any,
) -> dict[str, Any]:
    """Run the bridge on one train and one selection case, against an owner that answers
    repeats of a scored case for free. `measure` gives a score, or None for a failed run."""
    import httpx

    from agent_eval_rpc import gepa_bridge

    _assert_installed_gepa_runtime()
    scored: dict[tuple[str, str], dict[str, Any]] = {}

    def callback_post(url: str, **kwargs: Any) -> httpx.Response:
        key = (kwargs["json"]["candidate"], kwargs["json"]["exampleId"])
        answer = scored.get(key)
        charged = "reused" if answer else "measured"
        if answer is None:
            score = measure(*key)
            if score is None:
                answer = {"score": 0, "info": {"status": "failed"}}
            else:
                info = {"status": "scored", "scores": {"quality": score}}
                answer = scored[key] = {"score": score, "info": info}
        return httpx.Response(
            200,
            json=answer,
            headers={"x-agent-eval-evaluation": charged},
            request=httpx.Request("POST", url),
        )

    monkeypatch.setattr(httpx, "post", callback_post)
    input_path, output_path = tmp_path / "input.json", tmp_path / "output.json"
    input_path.write_text(
        json.dumps(
            {
                "engineModules": [],
                "attemptId": "attempt",
                "compatibleRunId": "c" * 64,
                "runId": f"{'c' * 64}-attempt",
                "runtimeIdentity": gepa_bridge._runtime_identity([]),
                "resume": "never",
                "trustedResumeState": False,
                "evaluationId": "source-bridge-test",
                "seed": 7,
                "callbackUrl": "http://127.0.0.1:9/evaluate",
                "callbackToken": "local-callback-token",
                "timeoutMs": 1_800_000,
                "recipe": recipe,
                "objective": "Raise the scripted score.",
                "seedCandidate": "BASELINE",
                "trainSet": [{"id": "train", "data": {}}],
                "selectionSet": [{"id": "selection", "data": {}}],
                "maxCandidateChars": 1_000,
                "maxPopulationCandidates": 50,
                "maxEvidenceChars": 10_000,
                "outputDir": str(tmp_path / "bridge-output"),
                **settings,
            }
        )
    )
    monkeypatch.setattr(
        sys, "argv", ["gepa-bridge", "--input", str(input_path), "--output", str(output_path)]
    )
    gepa_bridge.main()
    return json.loads(output_path.read_text())


def test_omni_returns_the_best_version_by_real_scores_after_a_failed_stage(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    failures = 0

    def measure(candidate: str, case: str) -> float | None:
        nonlocal failures
        if case == "train":
            return 0.5 if candidate == "WORSE" else 0.3
        if candidate == "WORSE":
            return 0.6
        # The shared first scoring and the first explore stage fail; the second stage measures.
        failures += 1
        return None if failures <= 2 else 0.9

    def gepa_run(max_evaluations: int) -> dict[str, Any]:
        return {
            "engine": "gepa",
            "engineConfig": {
                "engine": {"capture_stdio": False, "max_workers": 1, "parallel": False},
                "reflection": {"reflection_minibatch_size": 1, "skip_perfect_score": False},
            },
            "maxEvaluations": max_evaluations,
        }

    with _local_chat_server("```\nWORSE\n```") as (base_url, _):
        output = _run_source_bridge(
            monkeypatch,
            tmp_path,
            {
                "kind": "omni",
                "maxWorkers": 1,
                "explore": [gepa_run(8), gepa_run(8)],
                "continueWith": gepa_run(8),
            },
            measure,
            modelProxy={
                "apiKey": "local-model-token",
                "baseUrl": base_url,
                "model": "local-model",
                "budget": {
                    "maxRequests": 100,
                    "maxRequestBytes": 100_000,
                    "maxResponseBytes": 100_000,
                    "maxOutputTokensPerRequest": 256,
                    "requestTimeoutMs": 5_000,
                },
            },
        )

    assert failures == 3
    population = json.loads(Path(output["candidatePopulation"]["path"]).read_text())
    scores = {row["candidate"]: row["aggregateScore"] for row in population["candidates"]}
    assert scores == {"BASELINE": 0.9, "WORSE": 0.6}
    assert (output["bestCandidate"], output["bestScore"]) == ("BASELINE", 0.9)


def _run_on_four_selection_cases(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    measure: Any,
    limit: int,
    engine_config: dict[str, Any] | None = None,
    **settings: Any,
) -> dict[str, Any]:
    with _local_chat_server("```\nWORSE\n```") as (base_url, _requests):
        return _run_source_bridge(
            monkeypatch,
            tmp_path,
            {
                "kind": "engine",
                "run": {
                    "engine": "gepa",
                    "engineConfig": {
                        "engine": {"capture_stdio": False, "max_workers": 1, "parallel": False},
                        "reflection": {
                            "reflection_minibatch_size": 1,
                            "skip_perfect_score": False,
                        },
                        **(engine_config or {}),
                    },
                    "maxEvaluations": limit,
                },
            },
            measure,
            selectionSet=[{"id": f"selection-{index}", "data": {}} for index in range(4)],
            modelProxy={
                "apiKey": "local-model-token",
                "baseUrl": base_url,
                "model": "local-model",
                "budget": {
                    "maxRequests": 100,
                    "maxRequestBytes": 100_000,
                    "maxResponseBytes": 100_000,
                    "maxOutputTokensPerRequest": 256,
                    "requestTimeoutMs": 5_000,
                },
            },
            **settings,
        )


@pytest.mark.parametrize(
    ("limit", "fails", "used", "best", "score"),
    [(11, 1, 11, "BASELINE", 0.9), (10, 1, 10, "WORSE", 0.7), (12, 9, 11, "WORSE", 0.7)],
    ids=["one-left", "none-left", "fails-twice"],
)
def test_a_lost_run_does_not_make_the_better_version_lose(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    limit: int,
    fails: int,
    used: int,
    best: str,
    score: float,
) -> None:
    lost = 0
    measured: list[tuple[str, str]] = []

    def measure(candidate: str, case: str) -> float | None:
        nonlocal lost
        measured.append((candidate, case))
        if case == "train":
            return 0.5 if candidate == "WORSE" else 0.3
        if candidate == "WORSE":
            return 0.7
        if case == "selection-0" and lost < fails:
            lost += 1
            return None
        return 0.9

    def run(attempt: str, **settings: Any) -> dict[str, Any]:
        return _run_on_four_selection_cases(
            monkeypatch,
            tmp_path,
            measure,
            limit,
            attemptId=attempt,
            runId="c" * 64,
            resume="if-compatible",
            trustedResumeState=True,
            **settings,
        )

    # Four baseline cases and one whole round of six; the rest is what may be left over.
    output = run("first")
    assert output["bestCandidate"] == best
    assert output["bestScore"] == pytest.approx(score)
    assert output["totalEvaluations"] == output["upstreamReportedEvaluations"] == used
    undecided = [text for text in output.get("warnings", []) if "may be better" in text]
    assert len(undecided) == (0 if best == "BASELINE" else 1)

    # Asked again, the finished run measures nothing and gives the same answer. GEPA's saved
    # state still holds the failed run's zero; only the owner knows what replaced it.
    asked = len(measured)
    baseline = {f"selection-{index}": 0.9 for index in range(best != "BASELINE", 4)}
    again = run(
        "again",
        remainingEvaluations=0,
        earlierEvaluations=[
            {"candidate": "BASELINE", "scores": baseline, "failures": {"selection-0": lost}},
            {
                "candidate": "WORSE",
                "scores": {f"selection-{index}": 0.7 for index in range(4)},
                "failures": {},
            },
        ],
    )
    assert len(measured) == asked
    assert again["resumed"] is True
    assert (again["bestCandidate"], again["bestScore"]) == (best, pytest.approx(score))
    assert [text for text in again.get("warnings", []) if "may be better" in text] == undecided


def test_a_refiner_run_says_that_it_does_not_run_a_lost_case_again(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    # A refiner doubles a round to twelve evaluations, so the four left over start none.
    output = _run_on_four_selection_cases(
        monkeypatch,
        tmp_path,
        lambda _candidate, case: None if case == "selection-0" else 0.9,
        8,
        {"refiner": {"max_refinements": 1}},
    )
    assert output["totalEvaluations"] == 4
    [warning] = [text for text in output["warnings"] if "refiner" in text]
    assert "1 selection case(s) failed to run" in warning


def test_a_rerun_beats_a_version_from_an_engine_without_a_pool(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from gepa.oa.engines import best_of_n

    class Model:
        total_cost = 0.0

        def __init__(self, *_args: Any, **_kwargs: Any) -> None:
            pass

        def __call__(self, _prompt: str) -> str:
            return "```\nSAMPLE\n```"

    monkeypatch.setattr(best_of_n, "LM", Model)
    lost = False

    def measure(candidate: str, case: str) -> float | None:
        nonlocal lost
        if candidate == "SAMPLE":
            return 0.85
        if case == "selection" and not lost:
            lost = True
            return None
        return 0.9

    output = _run_source_bridge(
        monkeypatch,
        tmp_path,
        {
            "kind": "best-of",
            "maxWorkers": 1,
            "runs": [
                {
                    # Two evaluations are left: too few for a round, enough for the lost case.
                    "engine": "gepa",
                    "engineConfig": {
                        "engine": {"capture_stdio": False, "max_workers": 1, "parallel": False},
                        "reflection": {"reflection_minibatch_size": 1},
                    },
                    "maxEvaluations": 3,
                },
                {
                    "engine": "best_of_n",
                    "engineConfig": {"model": "local-model", "temperature": 0},
                    "maxEvaluations": 1,
                },
            ],
        },
        measure,
    )

    assert (output["bestCandidate"], output["bestScore"]) == ("BASELINE", 0.9)
    assert output["totalEvaluations"] == 3
    [warning] = [text for text in output["warnings"] if "replaced GEPA's choice" in text]
    assert "0.8500 on 1 train and 0 selection case(s)" in warning
    assert "0.9000 on 1 selection case(s)" in warning
    assert "not from the same cases" in warning


@pytest.mark.parametrize("reply", ["```\nSAME\n```", ""], ids=["repeated", "no-candidate"])
def test_best_of_n_ends_when_its_samples_cost_no_evaluation(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, reply: str
) -> None:
    from gepa.oa.engines import best_of_n

    calls = 0

    class Model:
        total_cost = 0.0

        def __init__(self, *_args: Any, **_kwargs: Any) -> None:
            pass

        def __call__(self, _prompt: str) -> str:
            nonlocal calls
            calls += 1
            # The engine ends on a model error, so a run without its own end still returns.
            if calls > 200:
                raise RuntimeError("nothing else ended the sampling")
            return reply

    monkeypatch.setattr(best_of_n, "LM", Model)
    output = _run_source_bridge(
        monkeypatch,
        tmp_path,
        {
            "kind": "engine",
            "run": {
                "engine": "best_of_n",
                "engineConfig": {"model": "local-model", "temperature": 0},
                "maxEvaluations": 6,
            },
        },
        lambda candidate, _case: 0.5,
    )

    assert calls == 6
    assert output["totalEvaluations"] == (1 if reply else 0)
    [warning] = output["warnings"]
    assert "drew 6 samples" in warning


def test_installed_skillopt_runs_reflact_with_packaged_prompts(
    tmp_path: Path,
) -> None:
    from agent_eval_rpc import skillopt_bridge

    _assert_installed_git_package(
        "skillopt",
        "0.2.0",
        "https://github.com/microsoft/SkillOpt.git",
        "9a4b84873939f1ccbbc90471b37b53861077d81f",
    )
    prompt_root = resources.files("skillopt.prompts")
    installed_prompts = {
        entry.name
        for entry in prompt_root.iterdir()
        if entry.is_file() and entry.name.endswith(".md")
    }
    assert installed_prompts == REQUIRED_SKILLOPT_PROMPTS
    assert all((prompt_root / name).read_text().strip() for name in installed_prompts)

    callback_token = "callback-token"
    input_path = tmp_path / "skillopt-input.json"
    output_path = tmp_path / "skillopt-output.json"
    output_dir = tmp_path / "skillopt-output"
    with (
        _local_chat_server() as (base_url, model_requests),
        _skillopt_callback_server(callback_token) as (callback_url, callback_requests),
    ):
        compatible_run_id = "b" * 64
        attempt_id = "official-compatibility"
        input_path.write_text(
            json.dumps(
                {
                    "attemptId": attempt_id,
                    "compatibleRunId": compatible_run_id,
                    "runId": f"{compatible_run_id}-{attempt_id}",
                    "runtimeIdentity": skillopt_bridge._runtime_identity(),
                    "resume": "never",
                    "evaluationId": "official-compatibility",
                    "seed": 7,
                    "callbackUrl": callback_url,
                    "callbackToken": callback_token,
                    "objective": "Add the required response rule.",
                    "optimizerModel": "local-model",
                    "trainer": {
                        "epochs": 1,
                        "batchSize": 1,
                        "accumulation": 1,
                        "editBudget": 1,
                        "minEditBudget": 1,
                        "analystWorkers": 1,
                        "minibatchSize": 1,
                        "maxAnalystRounds": 1,
                        "evaluationWorkers": 1,
                    },
                    "modelBudget": {
                        "maxCostUsd": 1,
                        "maxRequests": 10,
                        "maxRequestBytes": 100_000,
                        "maxResponseBytes": 100_000,
                        "maxOutputTokensPerRequest": 256,
                        "pricing": {
                            "inputUsdPerMillion": 1,
                            "outputUsdPerMillion": 2,
                        },
                    },
                    "seedCandidate": "# Base Skill\nAnswer normally.\n",
                    "trainSet": [{"id": "train", "data": {"prompt": "Return READY."}}],
                    "selectionSet": [{"id": "selection", "data": {"prompt": "Return READY."}}],
                    "maxEvaluations": 3,
                    "hardScoreThreshold": 1,
                    "maxCandidateChars": 10_000,
                    "maxEvidenceChars": 100_000,
                    "outputDir": str(output_dir),
                }
            )
        )
        env = {
            **os.environ,
            "OPENAI_COMPATIBLE_API_KEY": "local-test-key",
            "OPENAI_COMPATIBLE_BASE_URL": base_url,
            "OPENAI_COMPATIBLE_MAX_TOKENS": "256",
            "OPENAI_COMPATIBLE_MODEL": "local-model",
            "OPTIMIZER_OPENAI_COMPATIBLE_API_KEY": "local-test-key",
            "OPTIMIZER_OPENAI_COMPATIBLE_BASE_URL": base_url,
            "OPTIMIZER_OPENAI_COMPATIBLE_MAX_TOKENS": "256",
            "OPTIMIZER_OPENAI_COMPATIBLE_MODEL": "local-model",
            "TARGET_OPENAI_COMPATIBLE_API_KEY": "local-test-key",
            "TARGET_OPENAI_COMPATIBLE_BASE_URL": base_url,
            "TARGET_OPENAI_COMPATIBLE_MAX_TOKENS": "256",
            "TARGET_OPENAI_COMPATIBLE_MODEL": "local-model",
        }
        completed = subprocess.run(
            [
                sys.executable,
                "-m",
                "agent_eval_rpc.skillopt_bridge",
                "--input",
                str(input_path),
                "--output",
                str(output_path),
            ],
            check=False,
            capture_output=True,
            env=env,
            text=True,
            timeout=60,
        )
    assert completed.returncode == 0, completed.stderr
    output = json.loads(output_path.read_text())

    assert len(model_requests) == 1
    request = model_requests[0]
    assert request["body"] == _request_fixture("skillopt-chat-request.json")
    assert request["path"] == "/v1/chat/completions"
    assert request["authorization"] == "Bearer local-test-key"
    assert request["body"]["model"] == "local-model"
    assert request["body"]["max_tokens"] == 256
    assert "expert failure-analysis agent" in request["body"]["messages"][0]["content"]
    assert [request["body"]["exampleId"] for request in callback_requests] == [
        "selection",
        "train",
        "selection",
    ]
    assert all(
        request["authorization"] == f"Bearer {callback_token}" for request in callback_requests
    )
    assert "ALWAYS_RETURN_READY" not in callback_requests[0]["body"]["candidate"]
    assert "ALWAYS_RETURN_READY" in callback_requests[2]["body"]["candidate"]
    assert output["bestCandidate"].endswith("ALWAYS_RETURN_READY\n")
    assert output["bestScore"] == 1.0
    assert output["totalEvaluations"] == 3
    assert output["totalSteps"] == 1
    assert output["tokenUsage"] == {
        "calls": 1,
        "inputTokens": 11,
        "outputTokens": 13,
        "totalTokens": 24,
    }
    assert output["upstream"]["package"] == "skillopt"
    run_dirs = [path for path in (output_dir / "runs").iterdir() if path.is_dir()]
    assert len(run_dirs) == 1
    work_dir = run_dirs[0] / "skillopt"
    assert "ALWAYS_RETURN_READY" in (work_dir / "best_skill.md").read_text()
    assert (work_dir / "history.json").stat().st_size > 0
    assert (work_dir / "runtime_state.json").stat().st_size > 0
