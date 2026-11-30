"""Execute synthetic program candidates inside the isolated Eval proof."""

import argparse
import json
import socket
import sys
from pathlib import Path

import yaml


def measure_graph(context):
    document = yaml.safe_load(context["candidate"])
    if not isinstance(document, dict) or document.get("entry") != "triangle":
        raise ValueError("The candidate must select the triangle entry")
    match document["nodes"]["triangle"]["task"]:
        case "sum-in-loop":
            total = 0
            for value in range(1, context["number"] + 1):
                total += value
            return {"value": total, "steps": 2 * context["number"] + 3}
        case "closed-form":
            number = context["number"]
            return {"value": number * (number + 1) // 2, "steps": 2}
        case _:
            raise ValueError("Unknown triangle task")


def measure(context):
    if context["language"] == "yaml":
        return measure_graph(context)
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
    parser.add_argument("--input", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    context = json.loads(args.input.read_text())
    args.output.write_text(json.dumps(measure(context)))
