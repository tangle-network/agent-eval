"""One bounded GEPA engine run: what it may spend, and when it stops.

GEPA counts every answer against its limit, checks that limit only between
rounds, and throws away the scores of a round that runs out part way. A stage
therefore keeps its own account: a reused answer is free, and a round starts
only when all of it fits in what is left.
"""

from __future__ import annotations

import math
import threading
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import dataclass, field, replace
from typing import Any

from agent_eval_rpc.gepa_evaluator import Charge, OwnerEvaluator

# GEPA's own defaults (EngineConfig, ReflectionConfig, MergeProposer).
DEFAULT_MINIBATCH = 3
MERGE_SUBSAMPLE = 5
MIN_IDLE_ROUNDS = 10
# One failed round is up to eight requests: GEPA's model retries three times and is asked twice.
OUTAGE_ROUNDS = 3


@dataclass
class GepaStage:
    """Evaluation account and stop condition of one engine run."""

    name: str
    limit: int | None
    """Evaluations this run may be charged for. None leaves the owner's limit."""
    refuse: Callable[[], BaseException]
    """The exception this GEPA version treats as an exhausted budget."""
    round_cost: int = 0
    """The most one round can be charged. 0 for engines without rounds."""
    idle_rounds: int = MIN_IDLE_ROUNDS
    model_calls: Callable[[], tuple[int, int]] = lambda: (0, 0)
    """Model calls so far that failed, not counting those refused for the budget, and answered."""
    window: int | None = None
    """Stop starting rounds here, though a started round may finish past it."""
    charged: int = 0
    rounds: int = 0
    stop_reason: str | None = None
    unspent: int = 0
    """Evaluations given up by the stop. A slice of a shared budget gives up none."""
    failed_at_stop: int = 0
    """Failed model calls in the rounds of an outage that ended this run. 0 after any other stop."""
    _in_flight: int = 0
    _idle: int = 0
    _outage: int = 0
    _failed: int = 0
    _answered: int = 0
    _failed_before_outage: int = 0
    _round_start: int = 0
    _iteration: int | None = None
    _lock: threading.Lock = field(default_factory=threading.Lock)

    @contextmanager
    def evaluation(self, charge: Charge, *, free: bool) -> Iterator[None]:
        """Hold one evaluation of the limit until its answer says whether it was charged."""
        held = 0 if free else 1
        with self._lock:
            if held and self.limit is not None and self.charged + self._in_flight >= self.limit:
                raise self.refuse()
            self._in_flight += held
        before = charge.count
        try:
            yield
        finally:
            with self._lock:
                self._in_flight -= held
                self.charged += charge.count - before

    def __call__(self, state: Any) -> bool:
        """GEPA's stop condition, asked before every round."""
        with self._lock:
            failed, answered = self.model_calls()
            if answered > self._answered:
                self._outage, self._failed_before_outage = 0, failed
            elif failed > self._failed:
                self._outage += 1
            self._failed, self._answered = failed, answered
            if self._iteration is not None and state.i != self._iteration:
                self.rounds += 1
                self._idle = self._idle + 1 if self.charged == self._round_start else 0
            self._iteration = state.i
            self._round_start = self.charged
            left = None if self.limit is None else self.limit - self.charged
            if left is not None and left < self.round_cost:
                self.unspent = left
                self.stop_reason = (
                    f"{left} of {self.limit} evaluations left, "
                    f"fewer than the {self.round_cost} one round needs"
                )
            elif self.window is not None and self.charged >= self.window:
                self.stop_reason = f"spent its slice of {self.window} evaluations"
            elif self._outage >= OUTAGE_ROUNDS:
                self.unspent = left or 0
                self.failed_at_stop = failed - self._failed_before_outage
                self.stop_reason = f"every model call failed in {self._outage} rounds in a row"
            elif self._idle >= self.idle_rounds:
                # Rounds answered from earlier evaluations are free, so nothing
                # else would end a search that has stopped measuring anything.
                self.unspent = left or 0
                self.stop_reason = f"{self._idle} rounds in a row measured nothing new"
                if left is not None:
                    self.stop_reason += f", with {left} of {self.limit} evaluations left"
            return self.stop_reason is not None


def stage_warnings(stages: list[GepaStage]) -> list[str]:
    """Name every engine run that could not start a round, and evaluations given up unused."""
    by_name: dict[str, list[GepaStage]] = {}
    for stage in stages:
        by_name.setdefault(stage.name, []).append(stage)
    warnings = []
    for name, runs in by_name.items():
        warnings.extend(
            f"GEPA {name} stopped early: {run.stop_reason}"
            for run in runs
            if run.stop_reason and not run.round_cost
        )
        reasons = [run.stop_reason for run in runs if run.stop_reason and run.round_cost]
        if reasons and not any(run.rounds for run in runs):
            warnings.append(
                f"GEPA {name} never started a round: {reasons[-1]}; "
                "raise its maxEvaluations or use fewer selection cases"
            )
    stopped = [stage for stage in stages if stage.unspent]
    # Slices draw on one shared budget, so only the smallest remainder is real.
    shared = [stage for stage in stopped if stage.window is not None]
    gave_up = [stage for stage in stopped if stage.window is None]
    if shared:
        gave_up.append(min(shared, key=lambda stage: stage.unspent))
    total = sum(stage.unspent for stage in gave_up)
    if gave_up and total >= min(stage.round_cost for stage in gave_up):
        why = "; ".join(f"{stage.name}: {stage.stop_reason}" for stage in gave_up)
        warnings.append(f"GEPA left {total} evaluations unspent, enough for another round. {why}")
    return warnings


def gepa_round_cost(
    engine_config: dict[str, Any],
    train_cases: int,
    selection_cases: int,
) -> tuple[int, int]:
    """The most evaluations one round can be charged, and the rounds in one pass over train.

    A round scores the parent and its child on one minibatch, then an accepted
    child on every selection case. A merge round scores its child on a
    subsample first instead.
    """
    reflection = engine_config.get("reflection") or {}
    minibatch = min(reflection.get("reflection_minibatch_size") or DEFAULT_MINIBATCH, train_cases)
    selection = selection_cases or train_cases
    cost = 2 * minibatch + selection
    if engine_config.get("merge") is not None:
        cost = max(cost, min(MERGE_SUBSAMPLE, selection) + selection)
    refiner = engine_config.get("refiner")
    if refiner is not None:
        cost *= 1 + (refiner.get("max_refinements") or 1)
    return cost, max(1, math.ceil(train_cases / minibatch))


class StageEngine:
    """GEPA engine that runs the configured engine inside its own `GepaStage`.

    GEPA's composition functions accept one evaluator for every engine they
    run, so the engine is where a call can be charged to the stage that made it.
    """

    def __init__(
        self,
        config: Any,
        *,
        label: str,
        evaluator: OwnerEvaluator,
        new_stage: Callable[..., GepaStage],
        shared_limit: int | None = None,
    ) -> None:
        self.name = config.engine
        self.config = config
        self.label = label
        self.stages: list[GepaStage] = []
        self.primed: list[float] = []
        self._evaluator = evaluator
        self._engine: Any = None
        self._new_stage = new_stage
        self._shared_limit = shared_limit

    def __str__(self) -> str:
        return self.name

    def prime(self, candidate: Any, examples: list[Any]) -> None:
        """Score `candidate` for every later stage, on this stage's account.

        Stages that start together would each ask for the seed first, and the
        one that asked a moment earlier would pay for a random part of it.
        """
        stage = self._new_stage(self.label, self.config.max_evals)

        def score(example: Any) -> list[float]:
            charge = Charge()
            try:
                value, _info = self._evaluator.evaluate(
                    candidate, example, stage=stage, charge=charge
                )
            except Exception:
                # The stage asks again and reports the failure as GEPA's own.
                value = 0.0
            return [value] * charge.count

        with ThreadPoolExecutor(max_workers=self.config.max_concurrency) as pool:
            self.primed = [value for values in pool.map(score, examples) for value in values]

    def run(self, task: Any, server: Any) -> Any:
        from gepa.oa.registry import get_engine_cls

        budget = server.budget
        eval_fn, max_evals, record = server.eval_fn, budget.max_evals, budget.record
        primed, self.primed = self.primed, []
        for score in primed:
            record(score)
        remaining = None if max_evals is None else max_evals - budget.used
        paced = self.name == "gepa"
        if self._shared_limit is None or not paced:
            stage = self._new_stage(self.label, max_evals)
            stage.charged = budget.used
        else:
            # A slice of a shared budget paces the scheduler; only the shared
            # budget itself decides whether a whole round fits.
            stage = self._new_stage(self.label, self._shared_limit - budget.used)
            stage.window = remaining
        self.stages.append(stage)
        # The eval server records each score on the thread that evaluated it.
        latest = threading.local()

        def evaluate(candidate: Any, example: Any = None, **_kwargs: Any) -> Any:
            latest.charge = Charge()
            return self._evaluator.evaluate(candidate, example, stage=stage, charge=latest.charge)

        def record_charged(score: float) -> None:
            if latest.charge.count:
                record(score)

        config = self.config
        if paced:
            # The stage is the limit; GEPA's own counter also counts free answers.
            budget.max_evals = None
            stops = config.engine_config.get("stop_callbacks", [])
            config = replace(
                config, engine_config={**config.engine_config, "stop_callbacks": [*stops, stage]}
            )
        samples = None
        if (
            self.name == "best_of_n"
            and remaining is not None
            and config.engine_config.get("max_n") is None
        ):
            # Repeats are free and a reply without a candidate is never scored, so the
            # evaluation limit alone would not end the sampling.
            samples = math.ceil(remaining / len(task.train_set or task.val_set or [None]))
            config = replace(config, engine_config={**config.engine_config, "max_n": samples})
        server.eval_fn = evaluate
        budget.record = record_charged
        try:
            self._engine = get_engine_cls(self.name)(config)
            result = self._engine.run(task, server)
            left = 0 if samples is None else max_evals - stage.charged
            if left > 0 and result.metadata["n_samples"] >= samples:
                stage.stop_reason = (
                    f"it drew {samples} samples, as many as its limit could pay for, and "
                    f"{left} of {max_evals} evaluations are left because samples repeated "
                    "or held no candidate; set max_n to draw more"
                )
            return result
        finally:
            server.eval_fn = eval_fn
            budget.record = record
            budget.max_evals = max_evals

    def process_result(self, result: Any, output_dir: Any) -> None:
        self._engine.process_result(result, output_dir)
