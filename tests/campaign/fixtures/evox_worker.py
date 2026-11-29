"""SkyDiscover proof adapter. Agent Eval supplies evaluation and model calls."""

import argparse
import json
import os
import socket
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import Request, urlopen


def evaluate(program_path):
    """Send source bytes to the independent experiment through Eval's callback."""
    context = json.loads(Path(os.environ["EVOX_EVAL_CONTEXT"]).read_text())
    url = context["evaluationUrl"]
    assert urlsplit(url).hostname == "127.0.0.1"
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
        with urlopen(request, timeout=10) as response:
            answer = json.load(response)
        if answer["info"].get("status") != "scored":
            raise RuntimeError(f"Independent evaluation failed for {case}")
        scores.append(answer["score"])
    return {"combined_score": sum(scores) / len(scores)}


def discover(context, context_file):
    import skydiscover
    from skydiscover.optimize.config import Config

    package_dir = Path(skydiscover.__file__).resolve().parent
    revision = subprocess.check_output(
        ["git", "-C", str(package_dir), "rev-parse", "HEAD"], text=True
    ).strip()
    if revision != context["expectedRevision"]:
        raise RuntimeError(f"Unexpected SkyDiscover revision: {revision}")
    subprocess.run(["git", "-C", str(package_dir), "diff", "--quiet", "HEAD"], check=True)
    base = context["modelUrl"]
    if urlsplit(base).hostname != "127.0.0.1":
        raise RuntimeError("SkyDiscover requires the local Eval model proxy")
    os.environ.update(
        EVOX_EVAL_CONTEXT=str(context_file),
        OPENAI_API_BASE=base,
        OPENAI_API_KEY=context["modelToken"],
    )
    config = Config.from_dict({
        "language": "python",
        "diff_based_generation": False,
        "evaluator": {"timeout": 20, "max_retries": 0},
        "search": {
            "type": "evox",
            "share_llm": True,
            "switch_interval": 1,
            "database": {"auto_generate_variation_operators": False},
        },
        "llm": {
            "models": [{"name": context["model"]}],
            "api_base": base,
            "api_key": context["modelToken"],
            "max_tokens": 2048,
            "timeout": 15,
            "retries": 0,
        },
    })
    # The public API decorates inline input with its own evolve-block markers.
    # Give it a file so the incumbent remains Eval's exact candidate bytes.
    seed_path = context_file.parent / "initial.py"
    seed_path.write_text(context["baseline"])
    result = skydiscover.run_discovery(
        initial_program=seed_path,
        evaluator=__file__,
        iterations=1,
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
    }


def measure(context):
    namespace = {}
    code = compile(context["candidate"], "<triangle-candidate>", "exec")
    exec(code, namespace)
    steps = 0

    def trace(frame, event, _arg):
        nonlocal steps
        if frame.f_code.co_filename == code.co_filename and event == "line":
            steps += 1
        return trace

    sys.settrace(trace)
    try:
        value = namespace["triangle"](context["number"])
    finally:
        sys.settrace(None)
    return {"value": value, "steps": steps}


if __name__ == "__main__":
    if [name for _, name in socket.if_nameindex()] != ["lo"]:
        raise SystemExit("EvoX proof requires a loopback-only network namespace")
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=("discover", "measure"))
    parser.add_argument("--input", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    context = json.loads(args.input.read_text())
    value = discover(context, args.input) if args.mode == "discover" else measure(context)
    args.output.write_text(json.dumps(value))
