"""One candidate population across the stages of a composed GEPA recipe.

GEPA's composition functions pass one best candidate from stage to stage and
return the last stage's pool, so every other version the earlier stages scored
is lost. The bridge joins the pools instead: the result names every accepted
version, and a later GEPA stage starts from all of them, so its own Pareto
selection keeps a cheaper or faster version that scores a little lower.
"""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

from agent_eval_rpc.gepa_evaluator import OwnerEvaluator


def candidate_pool(result: Any) -> Any | None:
    """The GEPA pool behind a stage result, or None for an engine that keeps none."""
    metadata = getattr(result, "metadata", None)
    pool = metadata.get("gepa_result") if isinstance(metadata, dict) else None
    pool = result if pool is None else pool
    subscores = getattr(pool, "val_subscores", None)
    return pool if isinstance(subscores, list) and any(subscores) else None


def merge_pools(results: list[Any], selected: Any) -> Any | None:
    """Join stage pools in stage order, first score wins, with `selected` as the best.

    GEPA adds a version again when a later proposal repeats its text, so each
    distinct version is listed once.
    Returns None when no stage kept a pool or `selected` is in none of them.
    """
    merged = SimpleNamespace(
        candidates=[],
        parents=[],
        val_aggregate_scores=[],
        val_subscores=[],
        discovery_eval_counts=[],
        _str_candidate_key=None,
    )
    index_by_key: dict[str, int] = {}
    counted = 0
    for pool in filter(None, map(candidate_pool, results)):
        merged._str_candidate_key = getattr(pool, "_str_candidate_key", None)
        indices: list[int] = []
        for position, candidate in enumerate(pool.candidates):
            key = _candidate_key(candidate, merged._str_candidate_key)
            index = index_by_key.get(key)
            if index is None:
                index = len(merged.candidates)
                index_by_key[key] = index
                parents = {indices[p] for p in pool.parents[position] if p is not None}
                # A stage's own root started from the recipe's root.
                merged.parents.append(sorted(parents) or ([0] if index else [None]))
                merged.candidates.append(candidate)
                merged.val_aggregate_scores.append(pool.val_aggregate_scores[position])
                merged.val_subscores.append(pool.val_subscores[position])
                merged.discovery_eval_counts.append(
                    counted + pool.discovery_eval_counts[position]
                )
            indices.append(index)
        counted += pool.total_metric_calls or 0
    best = index_by_key.get(_candidate_key(selected, merged._str_candidate_key))
    if best is None:
        return None
    merged.best_idx = best
    return merged


def seed_stage_with_pool(
    pool: Any,
    *,
    evaluator: OwnerEvaluator,
    selection_ids: list[str],
    frontier_type: str,
    state_dir: Path,
) -> None:
    """Write `pool` as the state GEPA resumes from, through GEPA's own state type."""
    from gepa.core.state import GEPAState, ValsetEvaluation, new_iteration_id

    def scored(index: int) -> Any:
        candidate = _external(pool.candidates[index], pool._str_candidate_key)
        scores = dict(pool.val_subscores[index])
        objectives = {}
        for val_id in scores:
            answer = evaluator.answer(candidate, selection_ids[val_id])
            objectives[val_id] = (answer.objective_scores if answer else None) or {}
        return ValsetEvaluation(
            outputs_by_val_id={},
            scores_by_val_id=scores,
            objective_scores_by_val_id=objectives,
        )

    state = GEPAState(
        pool.candidates[0], scored(0), track_best_outputs=False, frontier_type=frontier_type
    )
    for index in range(1, len(pool.candidates)):
        state.update_state_with_new_program(
            parent_program_idx=pool.parents[index],
            new_program=pool.candidates[index],
            valset_evaluation=scored(index),
            run_dir=None,
            num_metric_calls_by_discovery_of_new_program=0,
            iteration_id=new_iteration_id(),
        )
    state.num_full_ds_evals = len(pool.candidates)
    state.total_num_evals = 0
    state_dir.mkdir(parents=True, exist_ok=True)
    state.save(str(state_dir))


def _external(candidate: Any, string_key: str | None) -> Any:
    if string_key is not None and isinstance(candidate, dict) and string_key in candidate:
        return candidate[string_key]
    return candidate


def _candidate_key(candidate: Any, string_key: str | None) -> str:
    return json.dumps(_external(candidate, string_key), sort_keys=True)
