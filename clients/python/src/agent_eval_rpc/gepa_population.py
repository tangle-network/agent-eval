"""One candidate population across the stages of a composed GEPA recipe.

GEPA's composition functions pass one best candidate from stage to stage and
return the last stage's pool, so every other version the earlier stages scored
is lost. The bridge joins the pools instead: the result names every accepted
version, and a later GEPA stage starts from all of them, so its own Pareto
selection keeps a cheaper or faster version that scores a little lower.
"""

from __future__ import annotations

import json
import math
from collections.abc import Callable
from dataclasses import dataclass, field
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


def merge_pools(
    results: list[Any],
    selected: Any,
    *,
    selected_score: float,
    selection_ids: list[str],
    evaluator: OwnerEvaluator | None,
) -> Any | None:
    """Join stage pools in stage order, with `selected` as the best.

    GEPA adds a version again when a later proposal repeats its text, so each
    distinct version is listed once.

    A pool keeps a penalty of zero for a case that failed to run, also when a
    later stage measured that case. `evaluator` holds the real scores, and they
    replace the penalties. If that changes any score, `rescored` is true and the
    best version is chosen again. A case that never ran keeps its penalty; call
    `retry_failed_cases` first to give it another chance. Pass no evaluator when
    a pool's scores are not its versions' own.

    `selected` can come from an engine that keeps no pool. GEPA chose it by
    comparing `selected_score` with the pools' best scores, so a corrected score
    above it replaces that choice, and `replaced` is true. The two scores can be
    from different cases, so this keeps GEPA's own rule and proves nothing about
    which version is better. Otherwise the result is None, as when no stage kept a pool.
    """
    merged = SimpleNamespace(
        candidates=[],
        parents=[],
        val_aggregate_scores=[],
        val_subscores=[],
        discovery_eval_counts=[],
        _str_candidate_key=None,
        rescored=False,
        replaced=False,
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
                kept = pool.val_subscores[position]
                scores = kept
                if evaluator is not None:
                    version = _external(candidate, merged._str_candidate_key)
                    scores = _real_scores(version, kept, evaluator, selection_ids)
                aggregate = pool.val_aggregate_scores[position]
                if scores != kept:
                    merged.rescored = True
                    aggregate = sum(scores.values()) / len(scores)
                merged.val_aggregate_scores.append(aggregate)
                merged.val_subscores.append(scores)
                merged.discovery_eval_counts.append(
                    counted + pool.discovery_eval_counts[position]
                )
            indices.append(index)
        counted += pool.total_metric_calls or 0
    best = index_by_key.get(_candidate_key(selected, merged._str_candidate_key))
    means = merged.val_aggregate_scores
    if merged.rescored:
        top = max(range(len(means)), key=lambda index: (means[index], index == best))
        merged.replaced = best is None and means[top] > selected_score
        if best is not None or merged.replaced:
            best = top
    if best is None:
        return None
    merged.best_idx = best
    merged.best_candidate = _external(merged.candidates[best], merged._str_candidate_key)
    return merged


def comparable_score(
    selected: Any,
    score: float,
    *,
    train_ids: list[str],
    selection_ids: list[str],
    evaluator: OwnerEvaluator,
) -> tuple[float, list[str]]:
    """The score of GEPA's choice to hold a pool's mean against, and the cases it is from.

    Its mean over the selection cases that ran, once every one was tried.
    Otherwise `score`, which GEPA itself compared with the pools' scores: an
    engine such as `best_of_n` scores its versions on the train cases only.
    """
    real = evaluator.scores(selected, selection_ids)
    tried = all(case in real or evaluator.failures(selected, case) for case in selection_ids)
    if real and tried:
        return sum(real.values()) / len(real), list(real)
    return score, list(evaluator.scores(selected, [*train_ids, *selection_ids]))


@dataclass
class _Version:
    """One version's selection cases: measured, failed once, and failed for good."""

    candidate: Any
    scores: list[float] = field(default_factory=list)
    failed: list[dict[str, Any]] = field(default_factory=list)
    lost: int = 0

    def mean(self) -> float:
        return sum(self.scores) / (len(self.scores) + len(self.failed) + self.lost)

    def hope(self) -> float:
        """The mean if the failed cases score like the others."""
        return sum(self.scores) / len(self.scores) if self.scores else math.inf


def retry_failed_cases(
    results: list[Any],
    selected: Any,
    *,
    selected_score: float,
    cases: list[dict[str, Any]],
    evaluator: OwnerEvaluator,
    ask: Callable[[Any, dict[str, Any]], bool],
) -> int:
    """Run a failed selection case once more where it can change which version is best.

    GEPA scores a failed run zero and never asks again, so one lost run can make
    a better version lose. `ask` measures a case, or returns False when no
    evaluation is left. A case that fails twice keeps its zero.
    Returns how many versions might be better than the best one if their failed
    cases had run.
    """
    versions: dict[str, _Version] = {}
    for pool in filter(None, map(candidate_pool, results)):
        string_key = getattr(pool, "_str_candidate_key", None)
        for candidate, kept in zip(pool.candidates, pool.val_subscores, strict=True):
            key = _candidate_key(candidate, string_key)
            if key in versions or not kept:
                continue
            version = versions[key] = _Version(_external(candidate, string_key))
            for val_id, score in kept.items():
                case = (
                    cases[val_id]
                    if isinstance(val_id, int)
                    else next(item for item in cases if item["id"] == val_id)
                )
                answer = evaluator.answer(version.candidate, case["id"])
                failures = evaluator.failures(version.candidate, case["id"])
                if failures == 1:
                    version.failed.append(case)
                elif failures > 1:
                    version.lost += 1
                else:
                    version.scores.append(score if answer is None else answer.score)
    if not versions:
        return 0
    # An engine without a pool found it. It can still be the one to beat.
    versions.setdefault(_candidate_key(selected, string_key), _Version(selected, [selected_score]))
    while True:
        best = max(versions.values(), key=_Version.mean)
        rivals = [
            version
            for version in versions.values()
            if version is not best
            and (version.failed or version.lost)
            and version.hope() > best.mean()
        ]
        rival = max((item for item in rivals if item.failed), key=_Version.hope, default=None)
        if rival is None or not ask(rival.candidate, rival.failed[0]):
            return len(rivals)
        answer = evaluator.answer(rival.candidate, rival.failed.pop(0)["id"])
        if answer is None:
            rival.lost += 1
        else:
            rival.scores.append(answer.score)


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


def _real_scores(
    candidate: Any,
    scores: dict[Any, float],
    evaluator: OwnerEvaluator,
    selection_ids: list[str],
) -> dict[Any, float]:
    """`scores`, with the measured score of every case that has one."""
    real = {}
    for val_id, score in scores.items():
        case = selection_ids[val_id] if isinstance(val_id, int) else val_id
        answer = evaluator.answer(candidate, case)
        real[val_id] = score if answer is None else answer.score
    return real


def _external(candidate: Any, string_key: str | None) -> Any:
    if string_key is not None and isinstance(candidate, dict) and string_key in candidate:
        return candidate[string_key]
    return candidate


def _candidate_key(candidate: Any, string_key: str | None) -> str:
    return json.dumps(_external(candidate, string_key), sort_keys=True)
