"""Run GEPA against a callback owned by @tangle-network/agent-eval.

GEPA owns candidate generation. The Node process owns agent execution, judges,
and all final-test scoring. The input format has no test-set field, so a GEPA
engine cannot receive final comparison cases through this bridge.
"""

from __future__ import annotations

import argparse
import copy
import hashlib
import math
import os
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any

from agent_eval_rpc.gepa_api import GepaApi, load_gepa_api
from agent_eval_rpc.gepa_bridge_contract import (
    AGENT_CLI_ENGINES,
    recipe_has_agent_cli_engine,
)
from agent_eval_rpc.gepa_bridge_contract import (
    _import_engine_modules as _import_engine_modules,
)
from agent_eval_rpc.gepa_bridge_contract import _read_json as _read_json
from agent_eval_rpc.gepa_bridge_contract import (
    _recipe_engine_runs as _recipe_engine_runs,
)
from agent_eval_rpc.gepa_bridge_contract import _validate_input as _validate_input
from agent_eval_rpc.gepa_bridge_contract import (
    _validate_selected_candidate as _validate_selected_candidate,
)
from agent_eval_rpc.gepa_compat_0_1_4 import (
    GepaBudgetObserver,
    GepaEvaluationBudgetExhausted,
    GepaRestoreObserver,
    GepaRunLog,
    load_restore_observer,
)
from agent_eval_rpc.gepa_evaluator import Charge, OwnerEvaluator
from agent_eval_rpc.gepa_evaluator import (
    _raise_for_callback_status as _raise_for_callback_status,
)
from agent_eval_rpc.gepa_model_proxy import (
    ProxyBudgetStopper,
)
from agent_eval_rpc.gepa_model_proxy import (
    _official_reflection_model as _official_reflection_model,
)
from agent_eval_rpc.gepa_model_proxy import _ProxyUsage as _ProxyUsage
from agent_eval_rpc.gepa_population import (
    candidate_pool,
    comparable_score,
    merge_pools,
    retry_failed_cases,
    seed_stage_with_pool,
)
from agent_eval_rpc.gepa_stage import (
    MIN_IDLE_ROUNDS,
    GepaStage,
    StageEngine,
    gepa_round_cost,
    stage_warnings,
)
from agent_eval_rpc.optimizer_bridge_common import (
    archive_unrestorable_state,
    atomic_write_json,
    inspect_optimizer_runtime,
    locked_run,
    use_packaged_model_prices,
    validate_runtime_identity,
)


def _require_model_proxy_dependencies(input_value: dict[str, Any]) -> None:
    if input_value.get("modelProxy") is None:
        return
    use_packaged_model_prices()
    try:
        import litellm  # noqa: F401
    except ImportError as error:
        raise RuntimeError(
            "GEPA model-backed reflection requires the documented GEPA dependency set. "
            'Install "gepa==0.1.4" with the documented dependencies or '
            "the documented source revision."
        ) from error


def main() -> None:
    previous_umask = os.umask(0o077)
    try:
        _main()
    finally:
        os.umask(previous_umask)


def _main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()

    input_value = _read_json(Path(args.input))
    if input_value.get("operation") == "inspect":
        engine_modules = input_value.get("engineModules")
        if not isinstance(engine_modules, list) or not all(
            isinstance(module, str) for module in engine_modules
        ):
            raise ValueError("GEPA inspection requires engineModules")
        atomic_write_json(Path(args.output), {"runtime": _runtime_identity(engine_modules)})
        return
    _validate_input(input_value)
    _import_engine_modules(input_value["engineModules"])
    api = load_gepa_api()
    _require_model_proxy_dependencies(input_value)

    restore_tracker: GepaRestoreObserver | None = None
    evaluator = OwnerEvaluator(input_value, source_engine=api.config_shape == "engine")

    output_root = Path(input_value["outputDir"])
    output_root.mkdir(parents=True, exist_ok=True)
    runtime_identity = _runtime_identity(input_value["engineModules"])
    validate_runtime_identity(
        input_value["runtimeIdentity"],
        runtime_identity,
        "GEPA",
    )
    upstream = runtime_identity["optimizer"]
    recipe = input_value["recipe"]
    proxy_usage = _ProxyUsage() if input_value.get("modelProxy") is not None else None
    with locked_run(
        label="GEPA",
        compatible_run_id=input_value["compatibleRunId"],
        run_id=input_value["runId"],
        runtime_identity=runtime_identity,
        resume=input_value["resume"],
        attempt_id=input_value["attemptId"],
        output_root=output_root,
        resume_supported=_supports_resume(recipe),
        resume_scope=_resume_scope(recipe),
    ) as run:
        if run.restore_requested:
            restore_tracker = load_restore_observer(
                run.run_dir,
                upstream,
                trusted=input_value["trustedResumeState"],
            )
            if restore_tracker is None:
                if input_value["resume"] == "required":
                    raise RuntimeError(
                        f"GEPA compatible run '{run.run_dir.name}' has no restorable "
                        "official GEPA state"
                    )
                archive_unrestorable_state(
                    run.run_dir / "engine",
                    input_value["attemptId"],
                )

        run_recipe = _RecipeRun(
            input_value=input_value,
            evaluator=evaluator,
            output_dir=run.run_dir,
            api=api,
            proxy_usage=proxy_usage,
        )
        if restore_tracker is None:
            result = run_recipe()
            resumed = False
        else:
            evaluator.restored = restore_tracker
            with restore_tracker:
                result = run_recipe()
            if not restore_tracker.restored:
                raise RuntimeError(
                    "GEPA did not restore the compatible official state during optimization"
                )
            resumed = True

        candidate = _selected_candidate(result, recipe["kind"])
        _validate_selected_candidate(
            candidate,
            input_value["seedCandidate"],
            input_value["maxCandidateChars"],
        )
        best_score = _selected_score(result, recipe["kind"])
        if (
            isinstance(best_score, bool)
            or not isinstance(best_score, (float, int))
            or not math.isfinite(best_score)
        ):
            raise RuntimeError("GEPA produced an invalid best score")
        population = run_recipe.population(run_recipe.stage_results, candidate, best_score)
        if population is not None and population.rescored:
            # GEPA chose with a failure penalty that a later real score replaced.
            candidate = population.best_candidate
            best_score = population.val_aggregate_scores[population.best_idx]
        upstream_evaluations = sum(_result_evaluations(item) for item in run_recipe.cost_results)
        # The bridge ran these itself, after the engines had counted theirs.
        upstream_evaluations += run_recipe.retried
        if restore_tracker is not None and api.config_shape == "launcher":
            # The published package's total continues the restored state's.
            upstream_evaluations -= restore_tracker.state_evaluations
        proposer_cost = _reported_proposer_cost(run_recipe.cost_results)
        proxy_snapshot = proxy_usage.snapshot() if proxy_usage is not None else None
        # Agent CLI engines self-report adapter cost from claude output that the
        # reflection proxy hooks never observe, so the equality holds only for
        # pure reflection recipes. The TS ledger stays the cost authority.
        if proxy_snapshot is not None and not recipe_has_agent_cli_engine(recipe):
            proxy_cost = proxy_snapshot["costUsd"]
            if proposer_cost is not None and (
                not isinstance(proxy_cost, float)
                or not math.isclose(
                    proposer_cost,
                    proxy_cost,
                    rel_tol=1e-9,
                    abs_tol=1e-12,
                )
            ):
                raise RuntimeError(
                    f"GEPA reported proposer cost {proposer_cost!r}, "
                    f"but the model proxy measured {proxy_cost!r}"
                )
        run_id = run.run_dir.name
        candidate_population = _write_candidate_population_artifact(
            result=population,
            seed_candidate=input_value["seedCandidate"],
            run_id=run_id,
            attempt_id=input_value["attemptId"],
            output_root=output_root,
            max_candidates=input_value["maxPopulationCandidates"],
            max_candidate_chars=input_value["maxCandidateChars"],
            selection_scenario_ids=run_recipe.selection_ids,
        )
        if candidate_population is None and all(
            engine_run["engine"] == "gepa" for engine_run in _recipe_engine_runs(recipe)
        ):
            raise RuntimeError("GEPA result omitted its candidate population")

    atomic_write_json(output_root / "upstream.json", upstream)
    output = {
        "bestCandidate": candidate,
        "bestScore": float(best_score),
        "totalEvaluations": evaluator.charged,
        "upstreamReportedEvaluations": upstream_evaluations,
        "recipeKind": recipe["kind"],
        # The run seed reaches only standard gepa engine configs; agent engines
        # (autoresearch, best_of_n, meta_harness) accept no seed parameter.
        "seedApplied": all(
            engine_run["engine"] == "gepa" for engine_run in _recipe_engine_runs(recipe)
        ),
        "proposerCostAccounting": (
            "metered"
            if proxy_snapshot is not None
            else "reported"
            if proposer_cost is not None
            else "unavailable"
        ),
        "upstream": upstream,
        "runId": run_id,
        "resumed": resumed,
    }
    warnings = [*run_recipe.warnings, *stage_warnings(run_recipe.stages)]
    if run_recipe.undecided:
        warnings.append(
            f"{run_recipe.undecided} other version(s) may be better than the selected one: "
            "a selection case failed to run for each and counts as zero, because it failed twice "
            "or no evaluation was left to run it again"
        )
    if warnings:
        output["warnings"] = warnings
    if failed_at_stop := sum(stage.failed_at_stop for stage in run_recipe.stages):
        output["failedCallsAtStop"] = failed_at_stop
    if candidate_population is not None:
        output["candidatePopulation"] = candidate_population
    if proxy_snapshot is not None:
        output["proposerCostUsd"] = proxy_snapshot["costUsd"]
        output["tokenUsage"] = {
            key: proxy_snapshot[key]
            for key in (
                "inputTokens",
                "outputTokens",
                "totalTokens",
                "calls",
                "requestAttempts",
                "refusedAttempts",
            )
        }
    elif proposer_cost is not None:
        output["proposerCostUsd"] = proposer_cost
    atomic_write_json(Path(args.output), output)
    if proxy_usage is not None:
        proxy_usage.close()


@dataclass
class _RecipeRun:
    """Dispatch one recipe to GEPA's official functions, each engine run in its own stage."""

    input_value: dict[str, Any]
    evaluator: OwnerEvaluator
    output_dir: Path
    api: GepaApi
    proxy_usage: _ProxyUsage | None
    stages: list[GepaStage] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    # Results whose evaluation counts and proposer costs add up to the recipe's.
    cost_results: list[Any] = field(default_factory=list)
    # Every engine run's result, in stage order.
    stage_results: list[Any] = field(default_factory=list)
    # Evaluations spent on running failed selection cases again.
    retried: int = 0
    # Versions that a failed case may have kept from being the best one.
    undecided: int = 0

    def __post_init__(self) -> None:
        self.seed_candidate = self.input_value["seedCandidate"]
        self.train_set = self.input_value["trainSet"]
        self.selection_set = self.input_value["selectionSet"]
        self.selection_ids = [item["id"] for item in (self.selection_set or self.train_set)]
        self.task = {
            "evaluator": self.evaluator,
            "dataset": self.train_set,
            "valset": self.selection_set,
            "objective": self.input_value["objective"],
            "background": self.input_value.get("background", ""),
        }

    def __call__(self) -> Any:
        recipe = self.input_value["recipe"]
        run = {
            "engine": self._engine_recipe,
            "sequential": self._sequential,
            "adaptive-sequential": self._adaptive_sequential,
            "best-of": self._best_of_or_vote,
            "vote": self._best_of_or_vote,
            "omni": self._omni,
        }[recipe["kind"]]
        return run(recipe)

    def population(self, results: list[Any], selected: Any, score: float) -> Any | None:
        """Every version the stages kept, each with its real scores.

        `selected` is the version GEPA returned, and `score` what it chose it by.
        """
        # A refiner scores a rewrite of the candidate, so its pool's scores are
        # not the candidate's own.
        refined = any(
            run["engineConfig"].get("refiner") is not None
            for run in _recipe_engine_runs(self.input_value["recipe"])
        )
        if refined:
            lost = self.evaluator.lost_cases(self.selection_ids)
            if lost:
                self.warnings.append(
                    f"{lost} selection case(s) failed to run and count as zero. They are not run "
                    "again when a refiner is configured, so a better version may have lost"
                )
        chosen_on: list[str] = []
        if not refined:
            score, chosen_on = comparable_score(
                selected,
                score,
                train_ids=[item["id"] for item in self.train_set],
                selection_ids=self.selection_ids,
                evaluator=self.evaluator,
            )
            self.undecided = retry_failed_cases(
                results,
                selected,
                selected_score=score,
                cases=self.selection_set or self.train_set,
                evaluator=self.evaluator,
                ask=self._ask_again,
            )
        merged = merge_pools(
            results,
            selected,
            selected_score=score,
            selection_ids=self.selection_ids,
            evaluator=None if refined else self.evaluator,
        )
        if merged is not None and merged.replaced:
            now_on = list(self.evaluator.scores(merged.best_candidate, self.selection_ids))
            train = len(set(chosen_on) - set(self.selection_ids))
            doubt = (
                ""
                if set(chosen_on) == set(now_on)
                else ". The scores are not from the same cases, so they do not show which "
                "version is better"
            )
            self.warnings.append(
                f"another version replaced GEPA's choice: GEPA chose by a score of {score:.4f} "
                f"on {train} train and {len(chosen_on) - train} selection case(s), and a failed "
                "case that ran after all gave the other version "
                f"{merged.val_aggregate_scores[merged.best_idx]:.4f} on {len(now_on)} selection "
                f"case(s){doubt}"
            )
        return merged

    def _ask_again(self, candidate: Any, case: dict[str, Any]) -> bool:
        """Measure a case on what a finished stage left over. False when nothing is left."""
        # Slices draw on one shared budget, so only the last one's remainder is real.
        slices = [stage for stage in self.stages if stage.window is not None]
        accounts = [stage for stage in self.stages if stage.window is None] + slices[-1:]
        for stage in accounts:
            if stage.limit is not None and stage.charged >= stage.limit:
                continue
            charge = Charge()
            try:
                self.evaluator.evaluate(candidate, case, stage=stage, charge=charge)
            except type(self.evaluator.budget_exhausted()):
                return False
            finally:
                self.retried += charge.count
                stage.unspent = max(0, stage.unspent - charge.count)
            return True
        return False

    def _engine_recipe(self, recipe: dict[str, Any]) -> Any:
        run = recipe["run"]
        # A resumed attempt may spend only what earlier attempts left.
        limits = [run.get("maxEvaluations"), self.input_value.get("remainingEvaluations")]
        run = {
            **run,
            "maxEvaluations": min((limit for limit in limits if limit is not None), default=None),
        }
        if self.api.config_shape == "launcher":
            result = self._launcher_engine(run)
        else:
            config = self._stage_config(run, f"engine '{run['engine']}'", "engine")
            result = self.api.optimize_anything(self.seed_candidate, **self.task, config=config)
            self._collect(config)
        self.cost_results = self.stage_results = [result]
        return result

    def _launcher_engine(self, run: dict[str, Any]) -> Any:
        """Run the published package, which has no engine to wrap and no budget recovery."""
        config = self._config(run, "engine")
        observer = GepaBudgetObserver()
        stage = self._new_stage(run)(f"engine '{run['engine']}'", run["maxEvaluations"])
        self.stages.append(stage)
        # The stage is the limit; GEPA's own counter also counts free answers.
        config.engine.max_metric_calls = None
        config.stop_callbacks = [*(config.stop_callbacks or []), stage]
        config.callbacks = [*(config.callbacks or []), observer]
        callback_failures: list[Exception] = []

        def evaluate(candidate: Any, example: Any = None) -> Any:
            try:
                return self.evaluator.evaluate(candidate, example, stage=stage)
            except Exception as error:
                # GEPA waits for its evaluation pool but surfaces only the
                # first failed future. Retain real failures even when a
                # faster budget-stop signal is the one it propagates.
                callback_failures.append(error)
                raise

        try:
            return self.api.optimize_anything(
                self.seed_candidate, **{**self.task, "evaluator": evaluate}, config=config
            )
        except GepaEvaluationBudgetExhausted:
            if callback_failures:
                # The evaluator's own error is the failure; the budget exhaustion only followed it.
                raise callback_failures[0] from None
            return observer.result(
                run_dir=config.engine.run_dir,
                seed=self.input_value["seed"],
                text_candidate=isinstance(self.seed_candidate, str),
            )

    def _sequential(self, recipe: dict[str, Any]) -> Any:
        optimize_sequential = self._composition("optimize_sequential", recipe)
        configs = self._stage_configs(recipe["runs"], "stage")
        result = optimize_sequential(self.seed_candidate, **self.task, configs=configs)
        self._collect(*configs)
        self.cost_results = self.stage_results = _nested_results(result, "all_results")
        return result

    def _adaptive_sequential(self, recipe: dict[str, Any]) -> Any:
        optimize_adaptive_sequential = self._composition("optimize_adaptive_sequential", recipe)
        configs = self._stage_configs(
            recipe["runs"], "stage", shared_limit=recipe["maxEvaluations"]
        )
        result = optimize_adaptive_sequential(
            self.seed_candidate,
            **self.task,
            configs=configs,
            plateau_evals=recipe["plateauEvaluations"],
            max_evals=recipe["maxEvaluations"],
            patience=recipe.get("patience", 1),
            min_evals_per_stage=recipe.get("minEvaluationsPerStage", 0),
            improvement_epsilon=recipe.get("improvementEpsilon", 0.0),
            cycle=recipe.get("cycle", True),
            max_switches=recipe.get("maxSwitches"),
            max_concurrency=recipe.get("maxConcurrency", 1),
            output_dir=self.output_dir / "adaptive-evaluations",
        )
        self._collect(*configs)
        self.cost_results = [result]
        self.stage_results = _nested_results(result, "stage_results")
        return result

    def _best_of_or_vote(self, recipe: dict[str, Any]) -> Any:
        name = "optimize_best_of" if recipe["kind"] == "best-of" else "optimize_vote"
        return self._parallel(recipe, name, recipe["runs"], "engine")

    def _omni(self, recipe: dict[str, Any]) -> Any:
        explore = self._parallel(recipe, "optimize_best_of", recipe["explore"], "explore")
        explore_results = self.stage_results
        continue_with = recipe["continueWith"]
        start = self._carry_population(recipe, explore_results, explore)
        config = self._stage_config(continue_with, "stage 'continue'", "continue")
        continuation = self.api.optimize_anything(start, **self.task, config=config)
        self._collect(config)
        self.cost_results = self.stage_results = [*explore_results, continuation]
        return continuation

    def _parallel(
        self, recipe: dict[str, Any], composition: str, runs: list[dict[str, Any]], prefix: str
    ) -> Any:
        optimize = self._composition(composition, recipe)
        configs = self._stage_configs(runs, prefix)
        paced = [config.engine for config in configs if config.engine.name == "gepa"]
        if len(paced) > 1:
            paced[0].prime(self.seed_candidate, self.selection_set or self.train_set)
        kwargs: dict[str, Any] = {"configs": configs}
        if recipe.get("maxWorkers") is not None:
            kwargs["max_workers"] = recipe["maxWorkers"]
        result = optimize(self.seed_candidate, **self.task, **kwargs)
        self._collect(*configs)
        self.cost_results = self.stage_results = _nested_results(result, "all_results")
        return result

    def _carry_population(
        self, recipe: dict[str, Any], explore_results: list[Any], best: Any
    ) -> Any:
        """Start the continue stage from every explored version, and return the best one."""
        continue_with = recipe["continueWith"]
        runs = [*recipe["explore"], continue_with]
        # A refiner scores a rewrite of the candidate, so its pool's scores are
        # not the candidate's own; only the best candidate continues.
        if continue_with["engine"] != "gepa" or any(
            run["engineConfig"].get("refiner") is not None for run in runs
        ):
            return best.best_candidate
        pool = self.population(explore_results, best.best_candidate, best.best_score)
        if pool is None:
            if any(map(candidate_pool, explore_results)):
                self.warnings.append(
                    "the continue stage started from the best version alone: it came from an "
                    "engine that keeps no candidate pool, so the other explored versions "
                    "were not carried over"
                )
            return best.best_candidate
        engine_settings = continue_with["engineConfig"].get("engine") or {}
        seed_stage_with_pool(
            pool,
            evaluator=self.evaluator,
            selection_ids=self.selection_ids,
            frontier_type=engine_settings.get("frontier_type", "hybrid"),
            state_dir=self.output_dir / "continue" / "state",
        )
        return pool.best_candidate

    def _composition(self, name: str, recipe: dict[str, Any]) -> Any:
        function = self.api.composition(name)
        if function is None:
            raise _missing_composition(recipe["kind"])
        return function

    def _stage_configs(
        self, runs: list[dict[str, Any]], prefix: str, *, shared_limit: int | None = None
    ) -> list[Any]:
        return [
            self._stage_config(
                run, f"stage '{prefix}-{index}'", f"{prefix}-{index}", shared_limit=shared_limit
            )
            for index, run in enumerate(runs)
        ]

    def _stage_config(
        self,
        run: dict[str, Any],
        label: str,
        directory: str,
        *,
        shared_limit: int | None = None,
    ) -> Any:
        config = self._config(run, directory)
        engine = StageEngine(
            config,
            label=label,
            evaluator=self.evaluator,
            new_stage=self._new_stage(run),
            shared_limit=shared_limit,
        )
        return replace(config, engine=engine, engine_config={})

    def _config(self, run: dict[str, Any], directory: str) -> Any:
        return _engine_config(
            self.api,
            run,
            self.output_dir / directory,
            seed=self.input_value["seed"],
            model_proxy=self.input_value.get("modelProxy"),
            proxy_usage=self.proxy_usage,
        )

    def _new_stage(self, run: dict[str, Any]) -> Any:
        round_cost, epoch = 0, 1
        if run["engine"] == "gepa":
            round_cost, epoch = gepa_round_cost(
                run["engineConfig"], len(self.train_set), len(self.selection_set)
            )

        # Stages of a composed recipe can run at once and share one count, so none could tell
        # another's failed calls from its own. Only a single engine run can be resumed anyway.
        watched = self.proxy_usage if self.input_value["recipe"]["kind"] == "engine" else None

        def new_stage(name: str, limit: int | None) -> GepaStage:
            return GepaStage(
                name=name,
                limit=limit,
                refuse=self.evaluator.budget_exhausted,
                round_cost=round_cost,
                idle_rounds=max(MIN_IDLE_ROUNDS, epoch),
                **({"model_calls": watched.model_calls} if watched else {}),
            )

        return new_stage

    def _collect(self, *configs: Any) -> None:
        for config in configs:
            self.stages.extend(config.engine.stages)


def _selected_candidate(result: Any, recipe_kind: str) -> Any:
    metadata = _result_metadata(result)
    if recipe_kind in {"sequential", "adaptive-sequential"}:
        return metadata.get("best_stage_candidate", result.best_candidate)
    return result.best_candidate


def _selected_score(result: Any, recipe_kind: str) -> Any:
    metadata = _result_metadata(result)
    if recipe_kind in {"sequential", "adaptive-sequential"}:
        stage_score = metadata.get("best_stage_score")
        if stage_score is not None:
            return stage_score
    best_score = getattr(result, "best_score", None)
    if best_score is not None:
        return best_score
    scores = getattr(result, "val_aggregate_scores", None)
    best_index = getattr(result, "best_idx", None)
    if isinstance(scores, list) and isinstance(best_index, int) and 0 <= best_index < len(scores):
        return scores[best_index]
    return None


def _write_candidate_population_artifact(
    *,
    result: Any,
    seed_candidate: str | dict[str, str],
    run_id: str,
    attempt_id: str,
    output_root: Path,
    max_candidates: int,
    max_candidate_chars: int,
    selection_scenario_ids: list[str],
) -> dict[str, Any] | None:
    artifact = _candidate_population_artifact(
        result=result,
        seed_candidate=seed_candidate,
        run_id=run_id,
        max_candidates=max_candidates,
        max_candidate_chars=max_candidate_chars,
        selection_scenario_ids=selection_scenario_ids,
    )
    if artifact is None:
        return None
    path = output_root / f"candidate-population-{attempt_id}.json"
    atomic_write_json(path, artifact)
    contents = path.read_bytes()
    return {
        "scope": "gepa-candidate-population",
        "path": str(path),
        "sha256": f"sha256:{hashlib.sha256(contents).hexdigest()}",
        "bytes": len(contents),
        "runId": run_id,
        "candidates": len(artifact["candidates"]),
        "bestIndex": artifact["bestIndex"],
        "maxCandidates": max_candidates,
        "maxCandidateChars": max_candidate_chars,
        "scenarioIds": list(selection_scenario_ids),
        "surfaceKind": "components" if isinstance(seed_candidate, dict) else "text",
    }


def _candidate_population_artifact(
    *,
    result: Any,
    seed_candidate: str | dict[str, str],
    run_id: str,
    max_candidates: int,
    max_candidate_chars: int,
    selection_scenario_ids: list[str],
) -> dict[str, Any] | None:
    field_names = (
        "candidates",
        "parents",
        "val_aggregate_scores",
        "val_subscores",
        "discovery_eval_counts",
    )
    fields = {name: getattr(result, name, None) for name in field_names}
    if all(value is None for value in fields.values()):
        return None
    if any(not isinstance(value, list) for value in fields.values()):
        raise RuntimeError("GEPA produced an incomplete candidate population")
    # GEPA returns a GEPAResult for every engine. Only the gepa engine fills a
    # candidate pool with selection evidence; other engines return a
    # single-candidate snapshot whose selection scores are all empty.
    if not any(fields["val_subscores"]):
        return None

    candidates = fields["candidates"]
    parents = fields["parents"]
    aggregate_scores = fields["val_aggregate_scores"]
    subscores = fields["val_subscores"]
    discovery_counts = fields["discovery_eval_counts"]
    count = len(candidates)
    if count == 0 or count > max_candidates:
        raise RuntimeError(f"GEPA candidate population must contain 1..{max_candidates} candidates")
    population_fields = (parents, aggregate_scores, subscores, discovery_counts)
    if any(len(values) != count for values in population_fields):
        raise RuntimeError("GEPA candidate population fields have different lengths")

    best_index = getattr(result, "best_idx", None)
    if (
        isinstance(best_index, bool)
        or not isinstance(best_index, int)
        or not 0 <= best_index < count
    ):
        raise RuntimeError("GEPA candidate population has an invalid best index")
    string_key = getattr(result, "_str_candidate_key", None)
    rows: list[dict[str, Any]] = []
    for index in range(count):
        candidate = _external_population_candidate(
            candidates[index],
            seed_candidate=seed_candidate,
            string_key=string_key,
        )
        _validate_selected_candidate(candidate, seed_candidate, max_candidate_chars)
        parent_indices = _candidate_parent_indices(parents[index], index)
        selection_scores = _candidate_selection_scores(
            subscores[index], selection_scenario_ids, index
        )
        aggregate_score = _candidate_aggregate_score(
            aggregate_scores[index], selection_scores, index
        )
        discovery_count = discovery_counts[index]
        if (
            isinstance(discovery_count, bool)
            or not isinstance(discovery_count, int)
            or discovery_count < 0
        ):
            raise RuntimeError(f"GEPA candidate {index} has an invalid discovery evaluation count")
        rows.append(
            {
                "index": index,
                "candidate": candidate,
                "parentIndices": parent_indices,
                "aggregateScore": aggregate_score,
                "selectionScores": selection_scores,
                "discoveryEvaluationCount": discovery_count,
            }
        )

    return {
        "schemaVersion": 1,
        "scope": "gepa-candidate-population",
        "runId": run_id,
        "bestIndex": best_index,
        "candidates": rows,
    }


def _external_population_candidate(
    candidate: Any,
    *,
    seed_candidate: str | dict[str, str],
    string_key: Any,
) -> Any:
    if isinstance(seed_candidate, str):
        if isinstance(candidate, str):
            return candidate
        if (
            not isinstance(candidate, dict)
            or not isinstance(string_key, str)
            or not isinstance(candidate.get(string_key), str)
        ):
            raise RuntimeError("GEPA changed a text candidate's population shape")
        return candidate[string_key]
    if not isinstance(candidate, dict):
        raise RuntimeError("GEPA changed a component candidate's population shape")
    return candidate


def _candidate_parent_indices(value: Any, index: int) -> list[int | None]:
    if not isinstance(value, list) or not value:
        raise RuntimeError(f"GEPA candidate {index} has invalid parents")
    parents: list[int | None] = []
    seen: set[int | None] = set()
    for parent in value:
        if parent is None:
            if index != 0:
                raise RuntimeError(f"GEPA candidate {index} has a null parent")
        elif isinstance(parent, bool) or not isinstance(parent, int) or not 0 <= parent < index:
            raise RuntimeError(f"GEPA candidate {index} has an invalid parent index")
        if parent in seen:
            raise RuntimeError(f"GEPA candidate {index} repeats a parent index")
        seen.add(parent)
        parents.append(parent)
    if index == 0 and parents != [None]:
        raise RuntimeError("GEPA root candidate must have one null parent")
    return parents


def _candidate_selection_scores(
    value: Any,
    selection_scenario_ids: list[str],
    candidate_index: int,
) -> list[dict[str, Any]]:
    if not isinstance(value, dict):
        raise RuntimeError(f"GEPA candidate {candidate_index} has invalid selection scores")
    rows: list[dict[str, Any]] = []
    seen: set[str] = set()
    for raw_scenario_id, raw_score in value.items():
        if (
            isinstance(raw_scenario_id, int)
            and not isinstance(raw_scenario_id, bool)
            and 0 <= raw_scenario_id < len(selection_scenario_ids)
        ):
            scenario_id = selection_scenario_ids[raw_scenario_id]
        elif isinstance(raw_scenario_id, str) and raw_scenario_id in selection_scenario_ids:
            scenario_id = raw_scenario_id
        else:
            raise RuntimeError(
                f"GEPA candidate {candidate_index} has an unknown selection scenario"
            )
        if (
            isinstance(raw_score, bool)
            or not isinstance(raw_score, (float, int))
            or not math.isfinite(raw_score)
        ):
            raise RuntimeError(f"GEPA candidate {candidate_index} has an invalid selection score")
        if scenario_id in seen:
            raise RuntimeError(f"GEPA candidate {candidate_index} repeats a selection scenario")
        seen.add(scenario_id)
        rows.append({"scenarioId": scenario_id, "score": float(raw_score)})
    return sorted(rows, key=lambda row: row["scenarioId"])


def _candidate_aggregate_score(
    value: Any,
    selection_scores: list[dict[str, Any]],
    candidate_index: int,
) -> float | None:
    if not selection_scores:
        if value != float("-inf"):
            raise RuntimeError(
                f"GEPA candidate {candidate_index} has a score without selection evidence"
            )
        return None
    if isinstance(value, bool) or not isinstance(value, (float, int)) or not math.isfinite(value):
        raise RuntimeError(f"GEPA candidate {candidate_index} has an invalid aggregate score")
    score = float(value)
    mean = sum(row["score"] for row in selection_scores) / len(selection_scores)
    if not math.isclose(score, mean, rel_tol=1e-9, abs_tol=1e-12):
        raise RuntimeError(
            f"GEPA candidate {candidate_index} aggregate score differs from its selection scores"
        )
    return score


def _missing_composition(kind: str) -> RuntimeError:
    return RuntimeError(
        f"GEPA bridge recipe '{kind}' requires GEPA's official composition "
        "functions. Install the GEPA source commit documented in the "
        "agent-eval-rpc README."
    )


def _forward_seed(engine_config: dict[str, Any], seed: int) -> None:
    """Write the run seed into a GEPAConfig-shaped dict's nested engine settings.

    Both supported GEPA generations read the seed at ``engine.seed``:
    the published 0.1.4 launcher config and the pinned source revision's
    ``engine_config`` pass-through for the standard gepa engine.
    """
    nested_engine = engine_config.setdefault("engine", {})
    if not isinstance(nested_engine, dict):
        raise ValueError("GEPA engineConfig.engine must be an object")
    if "seed" in nested_engine:
        raise ValueError(
            "GEPA engineConfig.engine.seed conflicts with the bridge seed input; "
            "the bridge forwards the run seed"
        )
    nested_engine["seed"] = seed


def _engine_config(
    api: GepaApi,
    run: dict[str, Any],
    output_dir: Path,
    *,
    seed: int,
    model_proxy: dict[str, Any] | None,
    proxy_usage: _ProxyUsage | None,
) -> Any:
    engine_config = copy.deepcopy(run["engineConfig"])
    if "stop_callbacks" in engine_config:
        raise ValueError("GEPA engineConfig.stop_callbacks cannot be serialized; use stopAtScore")
    stop_callbacks: list[Any] = []
    agent_cli_run = run["engine"] in AGENT_CLI_ENGINES and bool(
        model_proxy is not None and model_proxy.get("anthropicEndpoint")
    )
    if model_proxy is not None and not agent_cli_run:
        # Agent CLI runs receive no reflection model: their claude subprocess
        # meters through the proxy's Anthropic route via the process env.
        if run["engine"] != "gepa" or proxy_usage is None:
            raise ValueError("GEPA modelProxy supports only the standard gepa engine")
        reflection = engine_config.setdefault("reflection", {})
        if not isinstance(reflection, dict):
            raise ValueError("GEPA engineConfig.reflection must be an object")
        if "reflection_lm" in reflection:
            raise ValueError("GEPA modelProxy replaces engineConfig.reflection.reflection_lm")
        reflection_options = reflection.pop("reflection_lm_kwargs", {})
        if reflection_options is None:
            reflection_options = {}
        if not isinstance(reflection_options, dict):
            raise ValueError("GEPA reflection_lm_kwargs must be an object")
        reflection["reflection_lm"] = _official_reflection_model(
            config=model_proxy,
            options=reflection_options,
            shared_usage=proxy_usage,
        )
        stop_callbacks.append(ProxyBudgetStopper(proxy_usage))
    if run["engine"] == "gepa":
        tracking = engine_config.setdefault("tracking", {})
        if not isinstance(tracking, dict):
            raise ValueError("GEPA engineConfig.tracking must be an object")
        if "logger" in tracking:
            raise ValueError("GEPA engineConfig.tracking.logger is set by the bridge")
        tracking["logger"] = GepaRunLog(output_dir / "state" / "run_log.txt")

    if api.config_shape == "engine":
        # Agent engines construct strict config dataclasses without a seed
        # field, so the seed reaches only the standard gepa engine.
        if run["engine"] == "gepa":
            _forward_seed(engine_config, seed)
        kwargs: dict[str, Any] = {
            "engine": run["engine"],
            "max_evals": run.get("maxEvaluations"),
            "output_dir": output_dir / "evaluations",
            "run_dir": str(output_dir / "state"),
            "engine_config": engine_config,
            "max_concurrency": run.get("maxConcurrency", 1),
        }
        if run.get("maxProposerCostUsd") is not None:
            kwargs["max_token_cost"] = run["maxProposerCostUsd"]
        if run.get("stopAtScore") is not None:
            kwargs["stop_at_score"] = run["stopAtScore"]
        if run.get("sandbox") is not None:
            kwargs["sandbox"] = run["sandbox"]
        if stop_callbacks:
            engine_config["stop_callbacks"] = stop_callbacks
        return api.config_class(**kwargs)

    if run["engine"] != "gepa":
        raise RuntimeError(
            f"GEPA engine '{run['engine']}' requires the documented official source revision; "
            "the published package supports the standard 'gepa' engine"
        )
    _forward_seed(engine_config, seed)
    nested_engine = engine_config["engine"]
    nested_engine["max_metric_calls"] = run.get("maxEvaluations")
    if run.get("maxProposerCostUsd") is not None:
        nested_engine["max_reflection_cost"] = run["maxProposerCostUsd"]
    nested_engine["run_dir"] = str(output_dir / "state")
    nested_engine["max_workers"] = run.get("maxConcurrency", 1)
    if run.get("stopAtScore") is not None:
        from gepa.utils import ScoreThresholdStopper

        stop_callbacks.append(ScoreThresholdStopper(run["stopAtScore"]))
    if stop_callbacks:
        engine_config["stop_callbacks"] = stop_callbacks
    return api.config_class(**engine_config)


def _nested_results(result: Any, key: str) -> list[Any]:
    metadata = _result_metadata(result)
    results = metadata.get(key)
    if not isinstance(results, list) or not results:
        raise RuntimeError(f"GEPA recipe returned no {key}")
    return results


def _result_evaluations(result: Any) -> int:
    total_evaluations = getattr(result, "total_evals", None)
    if total_evaluations is None:
        total_evaluations = getattr(result, "total_metric_calls", None)
    if (
        isinstance(total_evaluations, bool)
        or not isinstance(total_evaluations, int)
        or total_evaluations < 0
    ):
        raise RuntimeError("GEPA produced an invalid evaluation count")
    return total_evaluations


def _reported_proposer_cost(results: list[Any]) -> float | None:
    costs: list[float] = []
    for result in results:
        metadata = _result_metadata(result)
        adapter_cost = metadata.get("adapter_cost")
        if isinstance(adapter_cost, bool) or not isinstance(adapter_cost, (float, int)):
            return None
        cost = float(adapter_cost)
        if not math.isfinite(cost) or cost < 0:
            return None
        costs.append(cost)
    return sum(costs)


def _result_metadata(result: Any) -> dict[str, Any]:
    metadata = getattr(result, "metadata", None)
    return metadata if isinstance(metadata, dict) else {}


def _supports_resume(recipe: dict[str, Any]) -> bool:
    return recipe["kind"] == "engine" and recipe["run"]["engine"] == "gepa"


def _resume_scope(recipe: dict[str, Any]) -> str:
    if recipe["kind"] == "engine":
        return f"engine '{recipe['run']['engine']}'"
    return f"recipe '{recipe['kind']}'"


def _runtime_identity(engine_modules: list[str]) -> dict[str, Any]:
    return inspect_optimizer_runtime(
        optimizer_package="gepa",
        optimizer_module="gepa",
        engine_modules=engine_modules,
    )


if __name__ == "__main__":
    main()
