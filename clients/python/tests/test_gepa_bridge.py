from __future__ import annotations

import json
import sys
import types
from copy import deepcopy
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import pytest

from agent_eval_rpc import gepa_bridge
from agent_eval_rpc.gepa_api import GepaApi
from agent_eval_rpc.gepa_compat_0_1_4 import (
    GEPA_REVISION,
    GEPA_VERSION,
    load_restore_observer,
)
from agent_eval_rpc.gepa_model_proxy import _ProxyUsage
from agent_eval_rpc.optimizer_bridge_common import locked_run

UPSTREAM = {
    "package": "gepa",
    "version": "test",
    "sourceUrl": "https://github.com/gepa-ai/gepa.git",
    "revision": "test-revision",
    "sourceSha256": "c" * 64,
}
COMPATIBLE_RUN_ID = "1" * 64
RUNTIME_IDENTITY = {
    "python": {
        "implementation": "cpython",
        "version": "3.12.0",
    },
    "bridge": {
        "package": "agent-eval-rpc",
        "version": "test",
        "sourceUrl": "https://github.com/tangle-network/agent-eval.git",
        "revision": "test-revision",
        "sourceSha256": "b" * 64,
    },
    "optimizer": UPSTREAM,
    "engineModules": [],
}


@pytest.fixture(autouse=True)
def deterministic_runtime_identity(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        gepa_bridge,
        "_runtime_identity",
        lambda engine_modules: deepcopy(RUNTIME_IDENTITY),
    )


def test_upstream_evaluation_limit_reserves_concurrent_overshoot() -> None:
    assert gepa_bridge._upstream_evaluation_limit(40, 0) == 40
    assert gepa_bridge._upstream_evaluation_limit(40, 7) == 33
    with pytest.raises(ValueError, match="must exceed"):
        gepa_bridge._upstream_evaluation_limit(4, 4)


def test_only_exact_callback_budget_refusal_stops_search() -> None:
    from agent_eval_rpc.gepa_compat_0_1_4 import GepaEvaluationBudgetExhausted

    request = httpx.Request("POST", "http://127.0.0.1:9/evaluate")
    with pytest.raises(GepaEvaluationBudgetExhausted):
        gepa_bridge._raise_for_callback_status(
            httpx.Response(429, json={"error": "evaluation limit reached"}, request=request)
        )
    for status, content in [
        (401, b'{"error":"evaluation limit reached"}'),
        (500, b'{"error":"evaluation limit reached"}'),
        (429, b'{"error":"rate limited"}'),
        (429, b'not json'),
    ]:
        with pytest.raises(httpx.HTTPStatusError):
            gepa_bridge._raise_for_callback_status(
                httpx.Response(status, content=content, request=request)
            )


def test_source_gepa_receives_its_budget_stop_from_owner_callback() -> None:
    budget_exhausted = pytest.importorskip("gepa.oa.budget").BudgetExhausted
    request = httpx.Request("POST", "http://127.0.0.1:9/evaluate")
    with pytest.raises(budget_exhausted):
        gepa_bridge._raise_for_callback_status(
            httpx.Response(429, json={"error": "evaluation limit reached"}, request=request),
            source_engine=True,
        )
    with pytest.raises(httpx.HTTPStatusError):
        gepa_bridge._raise_for_callback_status(
            httpx.Response(429, json={"error": "rate limited"}, request=request),
            source_engine=True,
        )


def test_published_gepa_config_maps_budgets_and_result_fields(
    monkeypatch,
    tmp_path: Path,
) -> None:
    config_calls: list[dict[str, Any]] = []

    class FakeLauncherConfig:
        def __init__(self, **kwargs: Any) -> None:
            config_calls.append(kwargs)
            self.kwargs = kwargs

    class FakeScoreThresholdStopper:
        def __init__(self, threshold: float) -> None:
            self.threshold = threshold

    optimize_module = types.ModuleType("gepa.optimize_anything")
    optimize_module.optimize_anything = lambda *_args, **_kwargs: None
    optimize_module.GEPAConfig = FakeLauncherConfig
    utils_module = types.ModuleType("gepa.utils")
    utils_module.ScoreThresholdStopper = FakeScoreThresholdStopper
    gepa_module = types.ModuleType("gepa")
    gepa_module.__path__ = []  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "gepa", gepa_module)
    monkeypatch.setitem(sys.modules, "gepa.utils", utils_module)

    api = GepaApi(
        module=optimize_module,
        config_class=FakeLauncherConfig,
        config_shape="launcher",
    )
    config = gepa_bridge._engine_config(
        api,
        {
            "engine": "gepa",
            "engineConfig": {
                "engine": {
                    "parallel": False,
                },
                "reflection": {
                    "reflection_minibatch_size": 1,
                },
            },
            "maxConcurrency": 2,
            "maxEvaluations": 8,
            "maxProposerCostUsd": 1.25,
            "stopAtScore": 0.9,
        },
        tmp_path / "published",
        seed=7,
        model_proxy=None,
        proxy_usage=None,
    )

    assert config.kwargs == config_calls[0]
    assert config_calls[0]["engine"] == {
        "max_metric_calls": 8,
        "max_reflection_cost": 1.25,
        "max_workers": 2,
        "parallel": False,
        "run_dir": str(tmp_path / "published" / "state"),
        "seed": 7,
    }
    assert config_calls[0]["reflection"] == {"reflection_minibatch_size": 1}
    stoppers = config_calls[0]["stop_callbacks"]
    assert len(stoppers) == 1
    assert stoppers[0].threshold == 0.9

    result = SimpleNamespace(
        best_candidate="published-winner",
        best_idx=1,
        total_metric_calls=8,
        val_aggregate_scores=[0.2, 0.9],
    )
    assert gepa_bridge._selected_candidate(result, "engine") == "published-winner"
    assert gepa_bridge._selected_score(result, "engine") == 0.9
    assert gepa_bridge._result_evaluations(result) == 8
    assert gepa_bridge._reported_proposer_cost([result]) is None


def test_candidate_population_preserves_official_lineage_and_scores() -> None:
    result = SimpleNamespace(
        candidates=[{"__text__": "baseline"}, {"__text__": "candidate"}],
        parents=[[None], [0]],
        val_aggregate_scores=[0.25, 0.75],
        val_subscores=[{"selection": 0.25}, {"selection": 0.75}],
        discovery_eval_counts=[0, 1],
        best_idx=1,
        _str_candidate_key="__text__",
    )

    artifact = gepa_bridge._candidate_population_artifact(
        result=result,
        seed_candidate="baseline",
        run_id="run-one",
        max_candidates=2,
        max_candidate_chars=100,
        selection_scenario_ids=["selection"],
    )

    assert artifact == {
        "schemaVersion": 1,
        "scope": "gepa-candidate-population",
        "runId": "run-one",
        "bestIndex": 1,
        "candidates": [
            {
                "index": 0,
                "candidate": "baseline",
                "parentIndices": [None],
                "aggregateScore": 0.25,
                "selectionScores": [{"scenarioId": "selection", "score": 0.25}],
                "discoveryEvaluationCount": 0,
            },
            {
                "index": 1,
                "candidate": "candidate",
                "parentIndices": [0],
                "aggregateScore": 0.75,
                "selectionScores": [{"scenarioId": "selection", "score": 0.75}],
                "discoveryEvaluationCount": 1,
            },
        ],
    }


def test_candidate_population_rejects_future_parents_and_false_scores() -> None:
    result = SimpleNamespace(
        candidates=[{"__text__": "baseline"}, {"__text__": "candidate"}],
        parents=[[None], [1]],
        val_aggregate_scores=[0.25, 0.9],
        val_subscores=[{"selection": 0.25}, {"selection": 0.75}],
        discovery_eval_counts=[0, 1],
        best_idx=1,
        _str_candidate_key="__text__",
    )
    arguments = {
        "result": result,
        "seed_candidate": "baseline",
        "run_id": "run-one",
        "max_candidates": 2,
        "max_candidate_chars": 100,
        "selection_scenario_ids": ["selection"],
    }

    with pytest.raises(RuntimeError, match="invalid parent index"):
        gepa_bridge._candidate_population_artifact(**arguments)
    result.parents[1] = [0]
    with pytest.raises(RuntimeError, match="aggregate score differs"):
        gepa_bridge._candidate_population_artifact(**arguments)


def test_published_gepa_rejects_source_only_engines(tmp_path: Path) -> None:
    api = GepaApi(
        module=types.ModuleType("gepa.optimize_anything"),
        config_class=lambda **kwargs: kwargs,
        config_shape="launcher",
    )
    with pytest.raises(RuntimeError, match="requires the documented official source revision"):
        gepa_bridge._engine_config(
            api,
            {
                "engine": "autoresearch",
                "engineConfig": {},
                "maxEvaluations": 2,
                "maxProposerCostUsd": 1,
            },
            tmp_path,
            seed=7,
            model_proxy=None,
            proxy_usage=None,
        )


def test_input_rejects_a_conflicting_engine_seed(tmp_path: Path) -> None:
    input_value = _valid_input(tmp_path)
    input_value["recipe"] = {
        "kind": "engine",
        "run": _run("gepa", 1, 1.0, {"engine": {"seed": 9}}),
    }
    with pytest.raises(ValueError, match="engineConfig.engine.seed conflicts"):
        gepa_bridge._validate_input(input_value)


def test_bridge_calls_gepa_and_writes_a_cost_report(
    monkeypatch,
    tmp_path: Path,
) -> None:
    input_path = tmp_path / "input.json"
    output_path = tmp_path / "output.json"
    input_path.write_text(
        json.dumps(
            {
                "engineModules": [],
                "attemptId": "attempt-one",
                "compatibleRunId": COMPATIBLE_RUN_ID,
                "runId": f"{COMPATIBLE_RUN_ID}-attempt-one",
                "runtimeIdentity": RUNTIME_IDENTITY,
                "resume": "never",
                "trustedResumeState": False,
                "evaluationId": "test-evaluation",
                "seed": 42,
                "callbackUrl": "http://127.0.0.1:9999/evaluate",
                "callbackToken": "local-token",
                "timeoutMs": 2_700_000,
                "recipe": {
                    "kind": "engine",
                    "run": {
                        "engine": "best_of_n",
                        "maxEvaluations": 3,
                        "maxProposerCostUsd": 1.5,
                        "engineConfig": {"num_candidates": 2},
                    },
                },
                "objective": "Return a better candidate.",
                "seedCandidate": "baseline",
                "trainSet": [{"id": "train", "data": {"prompt": "visible"}}],
                "selectionSet": [],
                "maxCandidateChars": 100,
                "maxPopulationCandidates": 3,
                "maxEvidenceChars": 1_000,
                "outputDir": str(tmp_path / "external"),
            }
        )
    )
    calls: dict[str, Any] = {}

    class FakeConfig:
        def __init__(self, **kwargs: Any) -> None:
            calls["config"] = kwargs
            self.kwargs = kwargs

    def fake_optimize(seed_candidate: str, **kwargs: Any) -> SimpleNamespace:
        calls["seedCandidate"] = seed_candidate
        calls["arguments"] = kwargs
        score, info = kwargs["evaluator"]("better")
        assert score == 0.75
        assert info == {
            "comparison": "train-set-fallback",
            "examples": [
                {
                    "id": "train",
                    "score": 0.75,
                    "info": {"source": "agent-eval"},
                }
            ],
        }
        return SimpleNamespace(
            best_candidate="better",
            best_score=score,
            total_evals=1,
            metadata={"adapter_cost": 0.12},
        )

    gepa_module = types.ModuleType("gepa")
    gepa_module.__path__ = []  # type: ignore[attr-defined]
    optimize_module = types.ModuleType("gepa.optimize_anything")
    optimize_module.OptimizeAnythingConfig = FakeConfig
    optimize_module.optimize_anything = fake_optimize
    monkeypatch.setitem(sys.modules, "gepa", gepa_module)
    monkeypatch.setitem(sys.modules, "gepa.optimize_anything", optimize_module)

    def fake_post(*args: Any, **kwargs: Any) -> httpx.Response:
        calls["callback"] = {"args": args, "kwargs": kwargs}
        return httpx.Response(
            200,
            json={"score": 0.75, "info": {"source": "agent-eval"}},
            request=httpx.Request("POST", args[0]),
        )

    monkeypatch.setattr(httpx, "post", fake_post)
    monkeypatch.setattr(
        sys,
        "argv",
        ["gepa-bridge", "--input", str(input_path), "--output", str(output_path)],
    )

    gepa_bridge.main()

    assert calls["seedCandidate"] == "baseline"
    assert calls["arguments"]["dataset"] == [{"id": "train", "data": {"prompt": "visible"}}]
    assert calls["arguments"]["valset"] == []
    config = calls["config"]
    output_dir = config.pop("output_dir")
    state_dir = config.pop("run_dir")
    assert config == {
        "engine": "best_of_n",
        "max_evals": 3,
        "max_concurrency": 1,
        "max_token_cost": 1.5,
        "engine_config": {"num_candidates": 2},
    }
    assert output_dir.parts[-2:] == ("engine", "evaluations")
    assert Path(state_dir).parts[-2:] == ("engine", "state")
    callback = calls["callback"]
    assert callback["args"] == ("http://127.0.0.1:9999/evaluate",)
    assert callback["kwargs"]["headers"] == {"Authorization": "Bearer local-token"}
    assert callback["kwargs"]["json"] == {"candidate": "better", "exampleId": "train"}
    assert callback["kwargs"]["timeout"] == 2_700.0
    output = json.loads(output_path.read_text())
    assert output.pop("runId") == f"{COMPATIBLE_RUN_ID}-attempt-one"
    assert output.pop("resumed") is False
    assert output == {
        "bestCandidate": "better",
        "bestScore": 0.75,
        "totalEvaluations": 1,
        "upstreamReportedEvaluations": 1,
        "recipeKind": "engine",
        "seedApplied": False,
        "proposerCostAccounting": "reported",
        "proposerCostUsd": 0.12,
        "upstream": UPSTREAM,
    }
    assert json.loads((tmp_path / "external" / "upstream.json").read_text()) == UPSTREAM

    mismatched_input = json.loads(input_path.read_text())
    mismatched_input["runtimeIdentity"]["bridge"]["sourceSha256"] = "d" * 64
    input_path.write_text(json.dumps(mismatched_input))
    with pytest.raises(RuntimeError, match="runtime changed after source inspection"):
        gepa_bridge.main()


def test_bridge_calls_gepa_omni_recipe_without_reimplementing_its_search(
    monkeypatch,
    tmp_path: Path,
) -> None:
    input_path = tmp_path / "input.json"
    output_path = tmp_path / "output.json"
    input_path.write_text(
        json.dumps(
            {
                "engineModules": [],
                "attemptId": "attempt-two",
                "compatibleRunId": COMPATIBLE_RUN_ID,
                "runId": f"{COMPATIBLE_RUN_ID}-attempt-two",
                "runtimeIdentity": RUNTIME_IDENTITY,
                "resume": "never",
                "trustedResumeState": False,
                "evaluationId": "test-evaluation",
                "seed": 42,
                "callbackUrl": "http://127.0.0.1:9999/evaluate",
                "callbackToken": "local-token",
                "timeoutMs": 1_800_000,
                "recipe": {
                    "kind": "omni",
                    "explore": [
                        _run("gepa", 2, 1.0),
                        _run("autoresearch", 3, 2.0),
                        _run("meta_harness", 4, 3.0),
                    ],
                    "continueWith": _run("gepa", 5, 4.0),
                },
                "objective": "Return a better candidate.",
                "seedCandidate": "baseline",
                "trainSet": [{"id": "train", "data": {"prompt": "visible"}}],
                "selectionSet": [{"id": "selection", "data": {"prompt": "also-visible"}}],
                "maxCandidateChars": 100,
                "maxPopulationCandidates": 14,
                "maxEvidenceChars": 1_000,
                "outputDir": str(tmp_path / "external"),
            }
        )
    )
    calls: dict[str, Any] = {"configs": []}

    class FakeConfig:
        def __init__(self, **kwargs: Any) -> None:
            calls["configs"].append(kwargs)
            self.kwargs = kwargs

    def fake_best_of(seed_candidate: str, **kwargs: Any) -> SimpleNamespace:
        calls["explore"] = {"seedCandidate": seed_candidate, "arguments": kwargs}
        results = [
            SimpleNamespace(
                best_candidate=f"candidate-{index}",
                best_score=float(index),
                total_evals=index,
                metadata={"adapter_cost": index / 10},
            )
            for index in (1, 2, 3)
        ]
        return SimpleNamespace(
            best_candidate="explore-winner",
            best_score=3.0,
            total_evals=3,
            metadata={"all_results": results},
        )

    def fake_optimize(seed_candidate: str, **kwargs: Any) -> SimpleNamespace:
        calls["continue"] = {"seedCandidate": seed_candidate, "arguments": kwargs}
        return SimpleNamespace(
            best_candidate="continued-winner",
            best_score=4.0,
            total_evals=4,
            metadata={"adapter_cost": 0.4},
        )

    gepa_module = types.ModuleType("gepa")
    gepa_module.__path__ = []  # type: ignore[attr-defined]
    optimize_module = types.ModuleType("gepa.optimize_anything")
    optimize_module.OptimizeAnythingConfig = FakeConfig
    optimize_module.optimize_anything = fake_optimize
    optimize_module.optimize_best_of = fake_best_of
    optimize_module.optimize_vote = fake_best_of
    monkeypatch.setitem(sys.modules, "gepa", gepa_module)
    monkeypatch.setitem(sys.modules, "gepa.optimize_anything", optimize_module)
    monkeypatch.setattr(
        sys,
        "argv",
        ["gepa-bridge", "--input", str(input_path), "--output", str(output_path)],
    )

    gepa_bridge.main()

    assert calls["explore"]["seedCandidate"] == "baseline"
    assert calls["continue"]["seedCandidate"] == "explore-winner"
    assert [config.kwargs for config in calls["explore"]["arguments"]["configs"]] == calls[
        "configs"
    ][:3]
    assert calls["continue"]["arguments"]["dataset"] == [
        {"id": "train", "data": {"prompt": "visible"}}
    ]
    assert calls["continue"]["arguments"]["valset"] == [
        {"id": "selection", "data": {"prompt": "also-visible"}}
    ]
    assert "test_set" not in calls["explore"]["arguments"]
    assert calls["configs"][0]["engine_config"]["engine"]["seed"] == 42
    assert calls["configs"][1]["engine_config"] == {}
    assert calls["configs"][2]["engine_config"] == {}
    assert calls["configs"][3]["engine_config"]["engine"]["seed"] == 42
    output = json.loads(output_path.read_text())
    assert output.pop("runId") == f"{COMPATIBLE_RUN_ID}-attempt-two"
    assert output.pop("resumed") is False
    assert output == {
        "bestCandidate": "continued-winner",
        "bestScore": 4.0,
        "totalEvaluations": 0,
        "upstreamReportedEvaluations": 10,
        "recipeKind": "omni",
        "seedApplied": False,
        "proposerCostAccounting": "reported",
        "proposerCostUsd": 1.0,
        "upstream": UPSTREAM,
    }


def test_bridge_dispatches_best_of_and_vote_to_distinct_official_functions(
    monkeypatch,
    tmp_path: Path,
) -> None:
    calls: list[str] = []

    def result(label: str) -> SimpleNamespace:
        child = SimpleNamespace(
            best_candidate=label,
            best_score=1.0,
            total_evals=1,
            metadata={"adapter_cost": 0.1},
        )
        return SimpleNamespace(
            best_candidate=label,
            best_score=1.0,
            total_evals=1,
            metadata={"all_results": [child]},
        )

    def best_of(*args: Any, **kwargs: Any) -> SimpleNamespace:
        calls.append("best-of")
        return result("best")

    def vote(*args: Any, **kwargs: Any) -> SimpleNamespace:
        calls.append("vote")
        return result("voted")

    gepa_module = types.ModuleType("gepa")
    gepa_module.__path__ = []  # type: ignore[attr-defined]
    optimize_module = types.ModuleType("gepa.optimize_anything")
    optimize_module.optimize_best_of = best_of
    optimize_module.optimize_vote = vote
    optimize_module.optimize_anything = lambda *_args, **_kwargs: result("unexpected")
    optimize_module.OptimizeAnythingConfig = lambda **kwargs: SimpleNamespace(**kwargs)
    monkeypatch.setitem(sys.modules, "gepa", gepa_module)
    monkeypatch.setitem(sys.modules, "gepa.optimize_anything", optimize_module)

    common = {
        "seed": 42,
        "seed_candidate": "baseline",
        "evaluator": lambda *_args: (0.0, {}),
        "train_set": [],
        "selection_set": [],
        "objective": "Improve.",
        "background": "",
        "output_dir": tmp_path,
        "api": GepaApi(
            module=optimize_module,
            config_class=optimize_module.OptimizeAnythingConfig,
            config_shape="engine",
        ),
        "model_proxy": None,
        "proxy_usage": None,
    }
    best, _ = gepa_bridge._run_recipe(
        recipe={
            "kind": "best-of",
            "runs": [_run("best_of_n", 1, 1.0), _run("best_of_n", 1, 1.0)],
        },
        **common,
    )
    voted, _ = gepa_bridge._run_recipe(
        recipe={
            "kind": "vote",
            "runs": [_run("best_of_n", 1, 1.0), _run("best_of_n", 1, 1.0)],
        },
        **common,
    )

    assert calls == ["best-of", "vote"]
    assert best.best_candidate == "best"
    assert voted.best_candidate == "voted"


def test_bridge_uses_the_global_stage_winner_and_adaptive_cumulative_cost() -> None:
    result = SimpleNamespace(
        best_candidate="last-stage",
        best_score=0.2,
        total_evals=8,
        metadata={
            "best_stage_candidate": "global-winner",
            "best_stage_score": 0.9,
            "adapter_cost": 1.25,
            "all_results": [
                SimpleNamespace(metadata={"adapter_cost": 0.5}),
                SimpleNamespace(metadata={"adapter_cost": 0.75}),
            ],
        },
    )

    assert gepa_bridge._selected_candidate(result, "adaptive-sequential") == "global-winner"
    assert gepa_bridge._selected_score(result, "adaptive-sequential") == 0.9
    assert gepa_bridge._reported_proposer_cost([result]) == 1.25


def test_component_candidates_require_gepa_engines_and_preserve_surface_shape(
    tmp_path: Path,
) -> None:
    input_value = _valid_input(tmp_path)
    input_value["seedCandidate"] = {"system": "baseline", "tools": "baseline"}
    input_value["recipe"] = {
        "kind": "engine",
        "run": _run("best_of_n", 1, 1.0),
    }
    with pytest.raises(ValueError, match="component candidates require the 'gepa' engine"):
        gepa_bridge._validate_input(input_value)

    input_value["recipe"]["run"]["engine"] = "gepa"
    gepa_bridge._validate_input(input_value)
    gepa_bridge._validate_selected_candidate(
        {"system": "better", "tools": "better"},
        input_value["seedCandidate"],
        100,
    )
    with pytest.raises(RuntimeError, match="changed the candidate surface shape"):
        gepa_bridge._validate_selected_candidate("flattened", input_value["seedCandidate"], 100)


@pytest.mark.parametrize("timeout_ms", [0, 2_147_483_648])
def test_input_rejects_an_invalid_timeout(tmp_path: Path, timeout_ms: Any) -> None:
    input_value = _valid_input(tmp_path)
    input_value["timeoutMs"] = timeout_ms

    with pytest.raises(ValueError, match="timeoutMs must be between"):
        gepa_bridge._validate_input(input_value)


def test_input_allows_train_only_optimization_but_requires_training_data(
    tmp_path: Path,
) -> None:
    input_value = _valid_input(tmp_path)
    input_value["selectionSet"] = []
    gepa_bridge._validate_input(input_value)

    input_value["trainSet"] = []
    with pytest.raises(ValueError, match="non-empty trainSet"):
        gepa_bridge._validate_input(input_value)


def test_proxied_gepa_accepts_official_retry_configuration(tmp_path: Path) -> None:
    input_value = _valid_input(tmp_path)
    input_value["recipe"] = {
        "kind": "engine",
        "run": _run(
            "gepa",
            1,
            1.0,
            {
                "reflection": {
                    "reflection_lm_kwargs": {
                        "num_retries": 3,
                        "drop_params": True,
                    }
                }
            },
        ),
    }
    input_value["modelProxy"] = {
        "baseUrl": "http://127.0.0.1:1234/v1",
        "apiKey": "local-token",
        "model": "test-model",
        "budget": {
            "maxCostUsd": 1,
            "maxRequests": 10,
            "maxRequestBytes": 100_000,
            "maxResponseBytes": 100_000,
            "maxOutputTokensPerRequest": 100,
            "requestTimeoutMs": 1_000,
            "pricing": {
                "inputUsdPerMillion": 1,
                "outputUsdPerMillion": 2,
            },
        },
    }

    gepa_bridge._validate_input(input_value)
    input_value["engineModules"] = ["example_engines.register"]
    with pytest.raises(
        ValueError,
        match="modelProxy cannot be combined with engineModules",
    ):
        gepa_bridge._validate_input(input_value)


def test_proxied_gepa_accepts_a_subscription_budget_without_rates(tmp_path: Path) -> None:
    # ExternalOptimizerModelBudget leaves pricing out for a flat-rate plan; the
    # bridge must take the same budget the TypeScript contract accepts.
    run = _run("gepa", 1, 1.0)
    del run["maxProposerCostUsd"]
    input_value = _valid_input(tmp_path)
    input_value["recipe"] = {"kind": "engine", "run": run}
    input_value["modelProxy"] = {
        "baseUrl": "http://127.0.0.1:1234/v1",
        "apiKey": "local-token",
        "model": "test-model",
        "budget": {
            "maxRequests": 10,
            "maxRequestBytes": 100_000,
            "maxResponseBytes": 100_000,
            "maxOutputTokensPerRequest": 100,
        },
    }
    gepa_bridge._validate_input(input_value)

    # A dollar ceiling cannot be enforced without rates.
    input_value["modelProxy"]["budget"]["maxCostUsd"] = 1
    with pytest.raises(ValueError, match="pricing is required when maxCostUsd is supplied"):
        gepa_bridge._validate_input(input_value)
    del input_value["modelProxy"]["budget"]["maxCostUsd"]
    run["maxProposerCostUsd"] = 1.0
    with pytest.raises(ValueError, match="maxProposerCostUsd needs modelProxy.budget.pricing"):
        gepa_bridge._validate_input(input_value)


def test_proxied_gepa_rejects_proxy_transport_overrides(tmp_path: Path) -> None:
    input_value = _valid_input(tmp_path)
    input_value["recipe"] = {
        "kind": "engine",
        "run": _run(
            "gepa",
            1,
            1.0,
            {"reflection": {"reflection_lm_kwargs": {"api_base": "https://example.com"}}},
        ),
    }
    input_value["modelProxy"] = {
        "baseUrl": "http://127.0.0.1:1234/v1",
        "apiKey": "local-token",
        "model": "test-model",
        "budget": {
            "maxCostUsd": 1,
            "maxRequests": 10,
            "maxRequestBytes": 100_000,
            "maxResponseBytes": 100_000,
            "maxOutputTokensPerRequest": 100,
            "requestTimeoutMs": 1_000,
            "pricing": {
                "inputUsdPerMillion": 1,
                "outputUsdPerMillion": 2,
            },
        },
    }

    with pytest.raises(ValueError, match="transport settings belong in modelProxy"):
        gepa_bridge._validate_input(input_value)


def _agent_model_proxy(anthropic_endpoint: bool = True) -> dict[str, Any]:
    proxy: dict[str, Any] = {
        "baseUrl": "http://127.0.0.1:1234/v1",
        "apiKey": "local-token",
        "model": "test-model",
        "budget": {
            "maxCostUsd": 1,
            "maxRequests": 10,
            "maxRequestBytes": 100_000,
            "maxResponseBytes": 100_000,
            "maxOutputTokensPerRequest": 100,
            "requestTimeoutMs": 1_000,
            "pricing": {
                "inputUsdPerMillion": 1,
                "outputUsdPerMillion": 2,
            },
        },
    }
    if anthropic_endpoint:
        proxy["anthropicEndpoint"] = True
    return proxy


def test_model_proxy_admits_agent_cli_engines_with_anthropic_endpoint(tmp_path: Path) -> None:
    input_value = _valid_input(tmp_path)
    input_value["recipe"] = {
        "kind": "engine",
        "run": _run("autoresearch", 1, 1.0, {"model": "test-model"}),
    }
    input_value["modelProxy"] = _agent_model_proxy()
    gepa_bridge._validate_input(input_value)

    input_value["modelProxy"] = _agent_model_proxy(anthropic_endpoint=False)
    with pytest.raises(ValueError, match="supports only the standard gepa engine"):
        gepa_bridge._validate_input(input_value)

    input_value["modelProxy"] = _agent_model_proxy()
    input_value["recipe"]["run"]["engineConfig"]["model"] = "claude-sonnet-4-6"
    with pytest.raises(ValueError, match="engineConfig.model to the proxied model"):
        gepa_bridge._validate_input(input_value)

    input_value["recipe"]["run"]["engineConfig"]["model"] = "test-model"
    input_value["modelProxy"]["anthropicEndpoint"] = "yes"
    with pytest.raises(ValueError, match="anthropicEndpoint must be a boolean"):
        gepa_bridge._validate_input(input_value)


def test_agent_cli_engine_config_skips_reflection_wiring(tmp_path: Path) -> None:
    api = GepaApi(
        module=types.ModuleType("gepa.optimize_anything"),
        config_class=lambda **kwargs: kwargs,
        config_shape="engine",
    )
    run = _run("autoresearch", 1, 1.0, {"model": "test-model"})
    config = gepa_bridge._engine_config(
        api,
        run,
        tmp_path / "external",
        seed=42,
        model_proxy=_agent_model_proxy(),
        proxy_usage=_ProxyUsage(),
    )
    assert "reflection" not in config["engine_config"]

    with pytest.raises(ValueError, match="supports only the standard gepa engine"):
        gepa_bridge._engine_config(
            api,
            run,
            tmp_path / "external",
            seed=42,
            model_proxy=_agent_model_proxy(anthropic_endpoint=False),
            proxy_usage=_ProxyUsage(),
        )


def test_resume_support_is_limited_to_one_core_gepa_engine() -> None:
    assert gepa_bridge._supports_resume({"kind": "engine", "run": _run("gepa", 1, 1.0)})
    unsupported = [
        {"kind": "engine", "run": _run("best_of_n", 1, 1.0)},
        {"kind": "engine", "run": _run("autoresearch", 1, 1.0)},
        {"kind": "engine", "run": _run("meta_harness", 1, 1.0)},
        {"kind": "sequential", "runs": [_run("gepa", 1, 1.0)]},
        {
            "kind": "best-of",
            "runs": [_run("gepa", 1, 1.0), _run("gepa", 1, 1.0)],
        },
        {
            "kind": "omni",
            "explore": [_run("gepa", 1, 1.0), _run("gepa", 1, 1.0)],
            "continueWith": _run("gepa", 1, 1.0),
        },
    ]
    assert all(not gepa_bridge._supports_resume(recipe) for recipe in unsupported)


def test_gepa_pickle_resume_requires_explicit_trust(tmp_path: Path) -> None:
    run_dir = tmp_path / "run"
    state_path = run_dir / "engine" / "state" / "gepa_state.bin"
    state_path.parent.mkdir(parents=True)
    state_path.write_bytes(b"must not be deserialized")

    with pytest.raises(RuntimeError, match="uses Python pickle"):
        load_restore_observer(
            run_dir,
            {"version": GEPA_VERSION, "revision": GEPA_REVISION},
            trusted=False,
        )


def test_gepa_pickle_resume_rejects_shared_writable_state(tmp_path: Path) -> None:
    run_dir = tmp_path / "run"
    state_path = run_dir / "engine" / "state" / "gepa_state.bin"
    state_path.parent.mkdir(parents=True)
    state_path.write_bytes(b"must not be deserialized")
    state_path.chmod(0o666)

    with pytest.raises(RuntimeError, match="writable by another user"):
        load_restore_observer(
            run_dir,
            {"version": GEPA_VERSION, "revision": GEPA_REVISION},
            trusted=True,
        )


def test_required_resume_fails_for_an_unsupported_gepa_engine(tmp_path: Path) -> None:
    input_value = _valid_input(tmp_path)
    input_value["resume"] = "required"
    with pytest.raises(RuntimeError, match="official upstream state restoration is not available"):
        with locked_run(
            label="GEPA",
            compatible_run_id=input_value["compatibleRunId"],
            run_id=input_value["runId"],
            runtime_identity=input_value["runtimeIdentity"],
            resume=input_value["resume"],
            attempt_id=input_value["attemptId"],
            output_root=Path(input_value["outputDir"]),
            resume_supported=gepa_bridge._supports_resume(input_value["recipe"]),
            resume_scope=gepa_bridge._resume_scope(input_value["recipe"]),
        ):
            pass


def test_if_compatible_gepa_archives_unrestorable_state_and_starts_fresh(
    monkeypatch,
    tmp_path: Path,
) -> None:
    input_value = _valid_input(tmp_path)
    input_value["attemptId"] = "fresh-attempt"
    input_value["resume"] = "if-compatible"
    input_value["trustedResumeState"] = True
    input_value["runId"] = input_value["compatibleRunId"]
    input_value["runtimeIdentity"]["optimizer"]["version"] = GEPA_VERSION
    input_value["runtimeIdentity"]["optimizer"]["revision"] = GEPA_REVISION
    monkeypatch.setattr(
        gepa_bridge,
        "_runtime_identity",
        lambda _engine_modules: deepcopy(input_value["runtimeIdentity"]),
    )
    input_value["recipe"] = {
        "kind": "engine",
        "run": _run(
            "gepa",
            1,
            1.0,
            {"engine": {"frontier_type": "instance"}},
        ),
    }
    input_path = tmp_path / "input.json"
    output_path = tmp_path / "output.json"
    input_path.write_text(json.dumps(input_value))
    output_root = Path(input_value["outputDir"])

    with locked_run(
        label="GEPA",
        compatible_run_id=input_value["compatibleRunId"],
        run_id=input_value["runId"],
        runtime_identity=input_value["runtimeIdentity"],
        resume=input_value["resume"],
        attempt_id=input_value["attemptId"],
        output_root=output_root,
        resume_supported=True,
        resume_scope="engine 'gepa'",
    ) as run:
        corrupt_path = run.run_dir / "engine" / "state" / "gepa_state.bin"
        corrupt_path.parent.mkdir(parents=True)
        corrupt_path.write_bytes(b"not a GEPA state")
        for private_path in [run.run_dir, run.run_dir / "engine", corrupt_path.parent]:
            private_path.chmod(0o700)
        corrupt_path.chmod(0o600)
        expected_run_dir = run.run_dir

    def fake_post(*args: Any, **kwargs: Any) -> httpx.Response:
        return httpx.Response(
            200,
            json={"score": 0.25, "info": {}},
            request=httpx.Request("POST", args[0]),
        )

    monkeypatch.setattr(httpx, "post", fake_post)
    monkeypatch.setattr(
        sys,
        "argv",
        ["gepa-bridge", "--input", str(input_path), "--output", str(output_path)],
    )

    gepa_bridge.main()

    output = json.loads(output_path.read_text())
    assert output["resumed"] is False
    assert output["seedApplied"] is True
    assert output["bestCandidate"] == "baseline"
    archived = list(expected_run_dir.glob("engine.unrestorable-*"))
    assert len(archived) == 1
    assert (archived[0] / "state" / "gepa_state.bin").read_bytes() == b"not a GEPA state"


def _run(
    engine: str,
    max_evaluations: int,
    max_proposer_cost_usd: float,
    engine_config: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return {
        "engine": engine,
        "maxEvaluations": max_evaluations,
        "maxProposerCostUsd": max_proposer_cost_usd,
        "engineConfig": engine_config or {},
    }


def _valid_input(tmp_path: Path) -> dict[str, Any]:
    return {
        "engineModules": [],
        "attemptId": "test-attempt",
        "compatibleRunId": COMPATIBLE_RUN_ID,
        "runId": f"{COMPATIBLE_RUN_ID}-test-attempt",
        "runtimeIdentity": RUNTIME_IDENTITY,
        "resume": "never",
        "trustedResumeState": False,
        "evaluationId": "test-evaluation",
        "seed": 42,
        "callbackUrl": "http://127.0.0.1:9999/evaluate",
        "callbackToken": "local-token",
        "timeoutMs": 1_800_000,
        "recipe": {
            "kind": "engine",
            "run": _run("best_of_n", 1, 1.0),
        },
        "objective": "Improve.",
        "background": "",
        "seedCandidate": "baseline",
        "trainSet": [{"id": "train", "data": {}}],
        "selectionSet": [{"id": "selection", "data": {}}],
        "maxCandidateChars": 100,
        "maxPopulationCandidates": 1,
        "maxEvidenceChars": 1_000,
        "outputDir": str(tmp_path / "external"),
    }
