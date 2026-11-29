"""Execute synthetic program candidates inside the isolated Eval proof."""

import argparse
import json
import socket
import sys
from pathlib import Path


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
    parser.add_argument("--input", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    context = json.loads(args.input.read_text())
    args.output.write_text(json.dumps(measure(context)))
