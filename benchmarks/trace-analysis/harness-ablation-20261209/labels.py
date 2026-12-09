#!/usr/bin/env python3
"""Rebuild and verify the certified holdout-2 inputs from the public dataset.

`labels` writes the 32 holdout-2 label rows, taken verbatim from the pinned
dataset manifest, in the byte format of the committed label files, and reports
whether the file hashes to the certified labels digest.

`verify-traces` checks every imported trace file against the sha256 the
certified run recorded for it, and fails on any difference.
"""

import argparse
import hashlib
import json
import sys
import urllib.request
from pathlib import Path

DATASET_REVISION = "aa213b84ffb6690fc37ca15766d6ca174ec36d4d"
MANIFEST_URL = (
    "https://huggingface.co/datasets/NJU-LINK/CodeTraceBench/resolve/"
    f"{DATASET_REVISION}/bench_manifest.verified.jsonl"
)
CERTIFIED = (
    Path(__file__).resolve().parent.parent
    / "codetracebench-glm52-certified-20260801"
    / "result-holdout2.json"
)
CASE_PREFIX = "codetrace:"


def certified_inputs():
    inputs = json.loads(CERTIFIED.read_text())["inputs"]
    if inputs["datasetRevision"] != DATASET_REVISION:
        raise SystemExit("certified result names a different dataset revision")
    selected = inputs["selection"]["selectedCaseIds"]
    if len(selected) != len(set(selected)):
        raise SystemExit("certified selection repeats a case")
    trace_ids = []
    for case_id in selected:
        if not case_id.startswith(CASE_PREFIX):
            raise SystemExit(f"unexpected case id {case_id!r}")
        trace_ids.append(case_id[len(CASE_PREFIX):])
    return inputs, trace_ids


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def labels(out):
    inputs, trace_ids = certified_inputs()
    with urllib.request.urlopen(MANIFEST_URL, timeout=120) as response:
        manifest = response.read()
    rows = {}
    order = []
    for line_number, line in enumerate(manifest.decode("utf-8").splitlines(), 1):
        if not line.strip():
            continue
        row = json.loads(line)
        trace_id = row.get("traj_id")
        if trace_id in rows:
            raise SystemExit(f"manifest line {line_number} repeats {trace_id}")
        rows[trace_id] = row
        order.append(trace_id)
    missing = [trace_id for trace_id in trace_ids if trace_id not in rows]
    if missing:
        raise SystemExit(f"manifest has no row for {len(missing)} certified cases: {missing[:3]}")
    wanted = set(trace_ids)
    orderings = {
        "certified selection order": trace_ids,
        "manifest order": [trace_id for trace_id in order if trace_id in wanted],
        "trace id order": sorted(trace_ids),
    }
    expected = inputs["labelsSha256"]
    chosen = None
    for name, ids in orderings.items():
        data = (json.dumps([rows[trace_id] for trace_id in ids], indent=2) + "\n").encode()
        if sha256(data) == expected:
            chosen = (name, data)
            break
    matched = chosen is not None
    if chosen is None:
        ids = orderings["certified selection order"]
        chosen = (
            "certified selection order",
            (json.dumps([rows[trace_id] for trace_id in ids], indent=2) + "\n").encode(),
        )
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(chosen[1])
    receipt = {
        "manifest": MANIFEST_URL,
        "manifestSha256": sha256(manifest),
        "cases": len(trace_ids),
        "order": chosen[0],
        "labelsSha256": sha256(chosen[1]),
        "certifiedLabelsSha256": expected,
        "matchesCertifiedLabels": matched,
    }
    out.with_suffix(".receipt.json").write_text(json.dumps(receipt, indent=2) + "\n")
    print(json.dumps(receipt, indent=2))


def verify_traces(trace_dir):
    inputs, _ = certified_inputs()
    failures = []
    for entry in inputs["traceFiles"]:
        path = trace_dir / entry["relativePath"]
        if not path.is_file():
            failures.append(f"missing {entry['relativePath']}")
            continue
        actual = sha256(path.read_bytes())
        if actual != entry["sha256"]:
            failures.append(f"{entry['relativePath']}: sha256 {actual} != {entry['sha256']}")
    if failures:
        raise SystemExit("trace files differ from the certified run:\n" + "\n".join(failures))
    print(f"all {len(inputs['traceFiles'])} trace files match the certified sha256 pins")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    labels_command = commands.add_parser("labels")
    labels_command.add_argument("--out", type=Path, required=True)
    verify_command = commands.add_parser("verify-traces")
    verify_command.add_argument("--trace-dir", type=Path, required=True)
    args = parser.parse_args()
    if args.command == "labels":
        labels(args.out)
    else:
        verify_traces(args.trace_dir)


if __name__ == "__main__":
    sys.exit(main())
