"""Ask the agent-eval owner for scores, and know what each answer cost."""

from __future__ import annotations

import base64
import binascii
import json
import math
import threading
from collections import Counter
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

import httpx

from agent_eval_rpc.gepa_compat_0_1_4 import GepaEvaluationBudgetExhausted, GepaRestoreObserver
from agent_eval_rpc.optimizer_bridge_common import evaluation_was_charged

if TYPE_CHECKING:
    from agent_eval_rpc.gepa_stage import GepaStage


@dataclass
class Charge:
    """Evaluations the owner charged to the limit for one request."""

    count: int = 0


@dataclass(frozen=True)
class Answer:
    score: float
    objective_scores: dict[str, float] | None


class OwnerEvaluator:
    """GEPA evaluator backed by the callback the TypeScript owner serves.

    The owner measures a candidate on a case once and answers every repeat from
    that measurement for free. This keeps the answers it has seen, so a stage
    out of budget can still read them. A resumed run is also told what its
    earlier attempts measured: GEPA's saved state holds a zero for a failed run
    and does not say that it failed.
    """

    def __init__(self, input_value: dict[str, Any], *, source_engine: bool) -> None:
        self._input = input_value
        self._source_engine = source_engine
        self._lock = threading.Lock()
        self._answers: dict[tuple[str, str], Answer] = {}
        self._earlier: dict[tuple[str, str], Answer] = {}
        self._failures: Counter[tuple[str, str]] = Counter()
        for version in input_value.get("earlierEvaluations", []):
            for case, score in version["scores"].items():
                self._earlier[_answer_key(version["candidate"], case)] = Answer(float(score), None)
            for case, count in version["failures"].items():
                self._failures[_answer_key(version["candidate"], case)] = count
        # GEPA indexes the valset (the selection set) by list position.
        self._val_index = {
            example["id"]: index for index, example in enumerate(input_value["selectionSet"])
        }
        self.charged = 0
        self.restored: GepaRestoreObserver | None = None

    def budget_exhausted(self) -> BaseException:
        """The exception the installed GEPA version stops on."""
        if self._source_engine:
            from gepa.oa.budget import BudgetExhausted

            return BudgetExhausted("GEPA evaluation limit reached")
        return GepaEvaluationBudgetExhausted("GEPA evaluation limit reached")

    def answer(self, candidate: Any, example_id: str) -> Answer | None:
        key = _answer_key(candidate, example_id)
        return self._answers.get(key) or self._earlier.get(key)

    def scores(self, candidate: Any, example_ids: list[str]) -> dict[str, float]:
        """The real score of every given case that ran."""
        answers = {case: self.answer(candidate, case) for case in example_ids}
        return {case: answer.score for case, answer in answers.items() if answer is not None}

    def failures(self, candidate: Any, example_id: str) -> int:
        """How often this case failed to run. 0 once it has a score."""
        if self.answer(candidate, example_id) is not None:
            return 0
        return self._failures[_answer_key(candidate, example_id)]

    def lost_cases(self, example_ids: list[str]) -> int:
        """Cases of any version that failed to run and have no score."""
        wanted = set(example_ids)
        return sum(
            case in wanted and (key, case) not in self._answers and (key, case) not in self._earlier
            for key, case in list(self._failures)
        )

    def __call__(
        self,
        candidate: str | dict[str, str],
        example: dict[str, Any] | None = None,
    ) -> tuple[float, dict[str, Any]]:
        return self.evaluate(candidate, example)

    def evaluate(
        self,
        candidate: str | dict[str, str],
        example: dict[str, Any] | None = None,
        *,
        stage: GepaStage | None = None,
        charge: Charge | None = None,
    ) -> tuple[float, dict[str, Any]]:
        charge = charge or Charge()
        if example is not None:
            if not isinstance(example, dict):
                raise ValueError("GEPA requested an invalid example")
            return self._evaluate_one(candidate, example, stage, charge)

        selection_set = self._input["selectionSet"]
        comparison_set = selection_set or self._input["trainSet"]
        if not comparison_set:
            raise ValueError("GEPA selection re-score requires at least one example")
        rows = [self._evaluate_one(candidate, item, stage, charge) for item in comparison_set]
        return (
            sum(score for score, _ in rows) / len(rows),
            {
                "comparison": ("selection-set" if selection_set else "train-set-fallback"),
                "examples": [
                    {"id": item["id"], "score": score, "info": info}
                    for item, (score, info) in zip(comparison_set, rows, strict=True)
                ],
            },
        )

    def _evaluate_one(
        self,
        candidate: str | dict[str, str],
        example: dict[str, Any],
        stage: GepaStage | None,
        charge: Charge,
    ) -> tuple[float, dict[str, Any]]:
        if not isinstance(example.get("id"), str):
            raise ValueError("GEPA requested an example without a string id")
        if self.restored is not None and candidate == self._input["seedCandidate"]:
            replayed = self.restored.seed_score(self._val_index.get(example["id"], -1))
            if replayed is not None:
                return replayed, {}
        if stage is None:
            return self._ask(candidate, example, charge)
        # The owner charges again for a case that only an earlier attempt measured.
        free = _answer_key(candidate, example["id"]) in self._answers
        with stage.evaluation(charge, free=free):
            return self._ask(candidate, example, charge)

    def _ask(
        self,
        candidate: str | dict[str, str],
        example: dict[str, Any],
        charge: Charge,
    ) -> tuple[float, dict[str, Any]]:
        response = httpx.post(
            self._input["callbackUrl"],
            headers={"Authorization": f"Bearer {self._input['callbackToken']}"},
            json={"candidate": candidate, "exampleId": example["id"]},
            # The TypeScript owner supplies the same caller-configured deadline
            # used to bound the bridge process, in milliseconds.
            timeout=self._input["timeoutMs"] / 1000.0,
        )
        if evaluation_was_charged(response):
            charge.count += 1
            with self._lock:
                self.charged += 1
        # The owner's limit spans every attempt and stage, so it can refuse a
        # request the stage's own account admitted.
        _raise_for_callback_status(response, source_engine=self._source_engine)
        payload = response.json()
        score = payload.get("score")
        if not isinstance(score, (float, int)) or not math.isfinite(score):
            raise ValueError("agent-eval callback returned an invalid score")
        info = payload.get("info")
        info = info if isinstance(info, dict) else {}
        key = _answer_key(candidate, example["id"])
        # The owner measures a failed case again, so its answer is not kept.
        if info.get("status") == "failed":
            with self._lock:
                self._failures[key] += 1
        else:
            scores = info.get("scores")
            self._answers[key] = Answer(
                score=float(score),
                objective_scores=dict(scores) if isinstance(scores, dict) and scores else None,
            )
        return float(score), _decode_images(info)


def _answer_key(candidate: Any, example_id: str) -> tuple[str, str]:
    return json.dumps(candidate, sort_keys=True), example_id


def _decode_images(value: Any) -> Any:
    """Only explicit inline PNG evidence becomes GEPA images; never read paths/URLs."""
    if isinstance(value, list):
        return [_decode_images(item) for item in value]
    if not isinstance(value, dict):
        return value
    if value.get("type") == "image" and value.get("mimeType") == "image/png":
        if set(value) != {"type", "mimeType", "data"} or not isinstance(value["data"], str):
            raise ValueError("GEPA PNG evidence requires only type, mimeType and base64 data")
        try:
            data = base64.b64decode(value["data"], validate=True)
        except (ValueError, binascii.Error) as error:
            raise ValueError("GEPA PNG evidence contains invalid base64") from error
        if not data.startswith(b"\x89PNG\r\n\x1a\n"):
            raise ValueError("GEPA PNG evidence has no PNG signature")
        from gepa import Image

        return Image(base64_data=value["data"], media_type="image/png")
    return {key: _decode_images(item) for key, item in value.items()}


def _raise_for_callback_status(
    response: httpx.Response,
    *,
    source_engine: bool = False,
) -> None:
    if response.status_code == 429:
        try:
            payload = response.json()
        except ValueError:
            payload = None
        if payload == {"error": "evaluation limit reached"}:
            if source_engine:
                from gepa.oa.budget import BudgetExhausted

                raise BudgetExhausted("GEPA evaluation limit reached")
            raise GepaEvaluationBudgetExhausted("GEPA evaluation limit reached")
    response.raise_for_status()
