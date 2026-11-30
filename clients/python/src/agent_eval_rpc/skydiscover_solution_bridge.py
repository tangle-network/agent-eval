"""Official SkyDiscover solution search with a fixed strategy and Eval callbacks."""

import argparse
import json
import os
import subprocess
from importlib.util import find_spec
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import Request, urlopen


def evaluate(program_path):
    """Send a candidate to the independent caller; never run solution code here."""
    context = json.loads(Path(os.environ["EVOX_EVAL_CONTEXT"]).read_text())
    url = context["evaluationUrl"]
    if urlsplit(url).hostname != "127.0.0.1":
        raise RuntimeError("SkyDiscover requires the local Eval scoring callback")
    candidate = Path(program_path).read_text()
    scores = []
    for case in context["examples"]:
        request = Request(
            url,
            data=json.dumps({"candidate": candidate, "exampleId": case}).encode(),
            headers={
                "Authorization": f"Bearer {context['evaluationToken']}",
                "Content-Type": "application/json",
            },
        )
        with urlopen(request, timeout=context["requestTimeout"]) as response:
            answer = json.load(response)
        if answer["info"].get("status") != "scored":
            raise RuntimeError(f"Independent evaluation failed for {case}")
        scores.append(answer["score"])
    return {"combined_score": sum(scores) / len(scores)}


def discover(context, context_file):
    source_format = context.get("sourceFormat", "python")
    if source_format not in ("python", "yaml"):
        raise ValueError("SkyDiscover source format must be python or yaml")
    package = find_spec("skydiscover")
    if package is None or package.origin is None:
        raise RuntimeError("Install the pinned SkyDiscover source checkout")
    package_dir = Path(package.origin).resolve().parent
    revision = subprocess.check_output(
        ["git", "-C", str(package_dir), "rev-parse", "HEAD"], text=True
    ).strip()
    if revision != context["expectedRevision"]:
        raise RuntimeError(f"Unexpected SkyDiscover revision: {revision}")
    subprocess.run(
        ["git", "-C", str(package_dir), "diff", "--no-ext-diff", "--quiet", "HEAD"],
        check=True,
    )
    import skydiscover
    from skydiscover.optimize.config import Config

    base = context["modelUrl"]
    if urlsplit(base).hostname != "127.0.0.1":
        raise RuntimeError("SkyDiscover requires the local Eval model proxy")
    os.environ.update(
        EVOX_EVAL_CONTEXT=str(context_file),
        OPENAI_API_BASE=base,
        OPENAI_API_KEY=context["modelToken"],
    )
    iterations = context["iterations"]
    config = Config.from_dict({
        "language": source_format,
        "agentic": {"enabled": False},
        "diff_based_generation": False,
        "evaluator": {"timeout": context["requestTimeout"], "max_retries": 0},
        "search": {
            "type": "evox",
            "share_llm": True,
            "switch_interval": iterations + 1,
            "database": {
                "auto_generate_variation_operators": False,
                "random_seed": context["seed"],
            },
        },
        "llm": {
            "models": [{"name": context["model"]}],
            "api_base": base,
            "api_key": context["modelToken"],
            "max_tokens": context["maxOutputTokens"],
            "timeout": context["requestTimeout"],
            "retries": 0,
        },
    })
    # The public API decorates inline input with its own evolve-block markers.
    # Give it a file so the incumbent remains Eval's exact candidate bytes.
    extension = "py" if source_format == "python" else "yaml"
    seed_path = context_file.parent / f"initial.{extension}"
    seed_path.write_text(context["baseline"])
    result = skydiscover.run_discovery(
        initial_program=seed_path,
        evaluator=__file__,
        iterations=iterations,
        config=config,
        system_prompt=context["objective"],
        output_dir=context["outputDir"],
        cleanup=False,
    )
    return {
        "candidate": result.best_solution,
        "score": result.best_score,
        "revision": revision,
        "version": skydiscover.__version__,
        "sourceFormat": source_format,
    }



def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    args.output.write_text(json.dumps(discover(json.loads(args.input.read_text()), args.input)))


if __name__ == "__main__":
    main()
