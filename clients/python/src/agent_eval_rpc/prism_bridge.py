"""Adapt Agent Eval's scored cases to Airbnb PRISM's public Benchmark interface."""

from __future__ import annotations

import argparse
import asyncio
import json
import math
import os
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

    validate_runtime_identity(runtime_identity(), config["runtime"], "Airbnb PRISM")
    evaluator = config["evaluator"]
    model = config["model"]
    for endpoint in (evaluator["url"], model["origin"]):
        origin = urlsplit(endpoint)
        if origin.scheme != "http" or origin.hostname != "127.0.0.1" or origin.port is None:
            raise ValueError("PRISM requires Agent Eval loopback endpoints")
    # The official proposer imports its model builder internally. Its qualified
    # provider identifier selects ChatAnthropic, which reads this explicit origin.
    os.environ["ANTHROPIC_API_URL"] = model["origin"]
    os.environ["ANTHROPIC_BASE_URL"] = model["origin"]
    os.environ["ANTHROPIC_API_KEY"] = model["token"]
    os.environ.pop("ANTHROPIC_AUTH_TOKEN", None)
    outer_model = "anthropic:" + model["id"]
    case_ids = {"train": config["trainIds"], "holdout": config["selectionIds"]}
    evaluation_slots = asyncio.Semaphore(config["maxConcurrentEvaluations"])

    class AgentEvalBenchmark(Benchmark):
        name = "agent-eval"
        default_model = "caller-owned"
        default_system_prompt = config["seedCandidate"]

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
            return SplitScore(
                passed=sum(case.passed for case in cases),
                total=len(cases),
                reliability=sum(not case.stuck_type for case in cases) / len(cases) if cases else 0.0,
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
                if not case.passed and target_case_ids is not None and case.case_id not in target_case_ids:
                    continue
                outcome = "passing" if case.passed else "failures"
                target = workspace / "train_cases" / outcome / str(index)
                target.mkdir(parents=True, exist_ok=True)
                atomic_write_json(target / "case.json", case.to_dict())

    output = Path(config["outputDir"])
    optimizer = PRISMOptimizer(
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
    optimizer.run()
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
