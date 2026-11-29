"""Adapt Agent Eval's scored cases to Airbnb PRISM's public Benchmark interface."""

from __future__ import annotations

import argparse
import asyncio
import json
import math
from pathlib import Path
from urllib.parse import urlsplit

import httpx

from .optimizer_bridge_common import (
    atomic_write_json,
    inspect_optimizer_runtime,
    validate_runtime_identity,
)


def runtime_identity() -> dict:
    return inspect_optimizer_runtime(
        optimizer_package="agent-harness-optimizer",
        optimizer_module="agent_harness_optimizer",
        engine_modules=[],
    )


def run(config: dict) -> dict:
    from agent_harness_optimizer.framework.benchmark import Benchmark, CaseScore, SplitScore
    from agent_harness_optimizer.framework.optimizer import OptimizeConfig
    from agent_harness_optimizer.optimizers.prism.loop import PRISMConfig, PRISMOptimizer
    from agent_harness_optimizer.optimizers.prism.types import Candidate
    from agent_harness_optimizer.utils import llm
    from langchain_anthropic import ChatAnthropic

    validate_runtime_identity(runtime_identity(), config["runtime"], "Airbnb PRISM")
    evaluator = config["evaluator"]
    model = config["model"]
    for endpoint in (evaluator["url"], model["origin"]):
        origin = urlsplit(endpoint)
        if origin.scheme != "http" or origin.hostname != "127.0.0.1" or origin.port is None:
            raise ValueError("PRISM requires Agent Eval loopback endpoints")
    outer_model = model["id"]

    def build_owned_model(model_name: str) -> ChatAnthropic:
        if model_name != outer_model:
            raise ValueError("PRISM model must use the configured Agent Eval transport")
        return ChatAnthropic(
            model=outer_model,
            base_url=model["origin"],
            api_key=model["token"],
            max_tokens=model["maxOutputTokens"],
            max_retries=0,
            timeout=model["timeoutMs"] / 1000,
        )

    # The pinned proposer imports this factory inside every planner and mutation call.
    # Install the caller-owned transport throughout this isolated Python process.
    llm.build_model = build_owned_model
    case_ids = {"train": config["trainIds"], "holdout": config["selectionIds"]}
    evaluation_slots = asyncio.Semaphore(config["maxConcurrentEvaluations"])

    class AgentEvalBenchmark(Benchmark):
        name = "agent-eval"
        default_model = "caller-owned"
        default_system_prompt = config["seedCandidate"]

        def build_model(self, model_name: str):
            return build_owned_model(model_name)

        async def score_async(
            self,
            prompt: str,
            split: str,
            output_dir: Path,
            *,
            middleware_dir: Path | None = None,
            max_cases: int | None = None,
            case_indices: list[int] | None = None,
            num_trials: int = 1,
        ) -> SplitScore:
            if middleware_dir is not None:
                raise ValueError("PRISM prompt search does not admit middleware execution")
            if num_trials != 1:
                raise ValueError("Replicates are set by the independent Eval campaign")
            ids = case_ids[split]
            selected = ids[:max_cases] if case_indices is None else [ids[i] for i in case_indices]
            async with httpx.AsyncClient(
                trust_env=False,
                timeout=config["timeoutMs"] / 1000,
                headers={"Authorization": f"Bearer {evaluator['token']}"},
            ) as client:
                async def score_one(case_id: str) -> CaseScore:
                    async with evaluation_slots:
                        result = await client.post(
                            evaluator["url"], json={"candidate": prompt, "exampleId": case_id}
                        )
                    result.raise_for_status()
                    payload = result.json()
                    score = payload["score"]
                    info = payload["info"]
                    if not isinstance(score, (int, float)) or not math.isfinite(score):
                        raise ValueError("Invalid independent Eval score")
                    valid = info["status"] == "scored"
                    extra = {}
                    if valid and split == "train":
                        extra = {"error": info.get("notes", ""), "artifact": info.get("artifact")}
                    return CaseScore(
                        case_id=case_id,
                        passed=valid and score >= config["passScore"],
                        stuck_type="" if valid else "infra_error",
                        extra=extra,
                    )

                cases = await asyncio.gather(*(score_one(case_id) for case_id in selected))
            reliable = sum(not case.stuck_type for case in cases)
            return SplitScore(
                passed=sum(case.passed for case in cases),
                total=len(cases),
                reliability=reliable / len(cases) if cases else 0.0,
                cases=cases,
            )

        def build_asi(self, score: SplitScore, failure_matrix_cases: dict | None) -> str:
            errors = [
                {"id": case.case_id, "notes": case.extra.get("error", "")}
                for case in score.cases
                if not case.passed and not case.stuck_type
            ]
            context = "\n".join(
                value for value in (config["objective"], config.get("background")) if value
            )
            return context + "\n" + json.dumps(errors, ensure_ascii=False)

        def extract_top_patterns(self, score: SplitScore, n: int = 3) -> list[dict]:
            return []

        def write_case_files(
            self, workspace: Path, score: SplitScore, target_case_ids: set[str] | None = None
        ) -> None:
            for index, case in enumerate(score.cases):
                if case.stuck_type:
                    continue
                if (
                    not case.passed
                    and target_case_ids is not None
                    and case.case_id not in target_case_ids
                ):
                    continue
                outcome = "passing" if case.passed else "failures"
                target = workspace / "train_cases" / outcome / str(index)
                target.mkdir(parents=True, exist_ok=True)
                atomic_write_json(target / "case.json", case.to_dict())

    class NoTrainingFailures(Exception):
        def __init__(self, candidate: Candidate) -> None:
            super().__init__("all independently scored training cases passed")
            self.candidate = candidate

    class AgentEvalPRISM(PRISMOptimizer):
        @staticmethod
        def _build_failure_matrix(
            frontier: list[Candidate], all_candidates: list[Candidate]
        ) -> dict[str, str]:
            # The pinned loop calls this before root-cause analysis each round.
            # Its analysis returns no tuple on empty failure input. The selected
            # candidate's complete frontier has already been written to disk.
            incumbent = max(
                frontier, key=lambda candidate: (candidate.pass_rate, candidate.reliability)
            )
            training = incumbent.per_case[: incumbent.train_total]
            if any(not row["passed"] and not row.get("stuck_type") for row in training):
                return PRISMOptimizer._build_failure_matrix(frontier, all_candidates)
            if training and incumbent.train_passed == incumbent.train_total:
                raise NoTrainingFailures(incumbent)
            raise RuntimeError("PRISM has no independently scored training failure to improve")

    output = Path(config["outputDir"])
    optimizer = AgentEvalPRISM(
        AgentEvalBenchmark(),
        OptimizeConfig(output_dir=output, inner_model="caller-owned", outer_model=outer_model),
        generations=config["generations"],
        prism_config=PRISMConfig(
            train_cases=len(case_ids["train"]),
            holdout_cases=len(case_ids["holdout"]),
            mutations_per_gen=config["candidatesPerGeneration"],
            seed=config["seed"],
            prompt_only=True,
        ),
    )
    try:
        optimizer.run()
    except NoTrainingFailures as stop:
        atomic_write_json(
            output / "prism-stop.json",
            {"reason": str(stop), "candidate": stop.candidate.to_dict()},
        )
        return {
            "bestCandidate": stop.candidate.prompt,
            "stoppedBeforeProposal": stop.candidate.generation == 0,
        }
    report = json.loads((output / "report.json").read_text())
    if not report["frontier"]:
        raise RuntimeError("PRISM returned no independently scored frontier")
    return {"bestCandidate": report["frontier"][0]["prompt"]}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    config = json.loads(args.input.read_text())
    value = {"runtime": runtime_identity()} if config.get("operation") == "inspect" else run(config)
    atomic_write_json(args.output, value)


if __name__ == "__main__":
    main()
