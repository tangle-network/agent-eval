"""Freeze ordered development draws and project their admitted receipts for policy.py."""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import re

from ledger import claim_store, digest, document
from policy import bounded, number, require
from split import make_manifest


def read(path):
    return json.loads(path.read_bytes())


def checked_sha(value):
    require(isinstance(value, str) and re.fullmatch(r"[a-f0-9]{64}", value), "invalid SHA-256")
    return value


def file_sha(path):
    with path.open("rb") as stream:
        hasher = hashlib.sha256()
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            hasher.update(block)
        return hasher.hexdigest()


def freeze(phase, setup, candidate, verifier, runs):
    require(phase in ("pilot", "search", "select"), "development plans only")
    require(len(runs) in {"pilot": {1}, "search": {4}, "select": {2, 4}}[phase],
            "wrong number of draws for split")
    manifest = make_manifest()
    tasks = manifest[phase]
    if verifier is not None:
        checked_sha(verifier)
    plans = []
    expected = None
    plan_ids = set()
    for run in runs:
        path = run / "plan.json"
        data = path.read_bytes()
        envelope = json.loads(data)
        p = envelope["plan"]
        c = p["config"]
        require(c["taskIds"] == tasks and [t["id"] for t in p["tasks"]] == tasks,
                "plan differs from frozen split roster")
        require(c["suite"]["id"] == "frontier-cs-algorithmic"
                and c["suite"]["revision"] == manifest["upstreamRevision"], "wrong upstream suite")
        require(c["repetitions"] == 1 and [s["id"] for s in c["setups"]] == [setup],
                "draw needs one registered setup and one repetition")
        # Every sealed input except the independent draw ID must match exactly.
        conditions = dict(p, config={k: v for k, v in c.items() if k != "id"})
        if expected is None:
            expected = conditions
        require(conditions == expected, "task, model, price, verifier or limits changed between draws")
        require(c["id"] not in plan_ids and re.fullmatch(r"[a-z0-9][a-z0-9-]*", c["id"]),
                "duplicate or invalid draw ID")
        plan_ids.add(c["id"])
        plans.append({"id": c["id"], "digest": envelope["digest"], "sha256": digest(data)})
    require(len({p["digest"] for p in plans}) == len(plans), "duplicate draw plan")
    context = dict(expected, config={k: v for k, v in expected["config"].items() if k != "taskIds"})
    context.pop("tasks")
    return {"phase": phase, "contextSha256": digest(document(context)),
            "setup": setup, "candidate": checked_sha(candidate),
            "verifier": verifier, "plans": plans, "tasks": tasks}


NO_ARTIFACT = "none:no-artifact"


def check_sandboxes(receipt, folder, used):
    agent, checker = receipt["sandboxId"], receipt["checkerSandboxId"]
    require(agent and agent != NO_ARTIFACT and agent not in used, "candidate sandbox missing or reused")
    used.add(agent)
    if checker == NO_ARTIFACT:
        grade = read(folder / "grade.json")
        require(receipt["submission"] in ("declined", "no-submission") and receipt["score"] == 0
                and receipt["solved"] is None and not (folder / "candidate").read_bytes().strip()
                and grade["disposition"] == "no-artifact" and grade["score"] == 0
                and grade["solved"] is None and grade["completedCases"] == 0
                and grade["checkerSandboxId"] == NO_ARTIFACT and grade["graderWallMs"] == 0
                and grade["candidateSha256"] == digest(b"") and grade["reward"] == 0,
                "invalid no-artifact checker sentinel")
    else:
        require(checker and checker not in used, "checker sandbox missing or reused")
        used.add(checker)


def project(spec, runs, store, supplements):
    require(freeze(spec["phase"], spec["setup"], spec["candidate"], spec["verifier"], runs)
            == {k: v for k, v in spec.items() if k != "searchRegistrationSha256"}, "seal or draw order changed")
    require(file_sha(store / ("candidate-" + spec["candidate"] + ".json")) == spec["candidate"],
            "base candidate changed")
    require(supplements["verifier"] == spec["verifier"], "public verifier revision mismatch")
    extra = supplements["receipts"]
    observed = set()
    boxes = set()
    samples = {task: [] for task in spec["tasks"]}
    for draw, run in zip(spec["plans"], runs):
        raw_plan = (run / "plan.json").read_bytes()
        require(digest(raw_plan) == draw["sha256"], "draw plan changed during projection")
        p = json.loads(raw_plan)["plan"]
        conf = p["config"]
        metric = conf["suite"]["metric"]
        setup = conf["setups"][0]
        for task in p["tasks"]:
            cell = dict(task=task["id"], setup=setup["id"], repetition=0, replay=False)
            key = digest(document([draw["digest"], cell]))
            claim = read(store / ("claim-" + key + ".json"))
            require(claim == {"plan": draw["digest"], "cell": cell, "candidate": spec["candidate"]},
                    "draw not claimed by registered candidate")
            accepted = read(store / ("accepted-" + key + ".json"))
            require(accepted["key"] == key, "wrong acceptance record")
            folder = Path(accepted["artifactDir"])
            raw = (folder / "receipt.json").read_bytes()
            sha = digest(raw)
            require(sha == accepted["receipt"] and sha not in observed, "changed or reused receipt")
            observed.add(sha)
            receipt = json.loads(raw)
            require(receipt["plan"] == draw["digest"] and receipt["cell"] == cell
                    and receipt["taskDigest"] == task["digest"] and receipt["status"] == "graded"
                    and receipt["billing"] == "subscription", "receipt identity mismatch")
            require(receipt["servedModel"] == setup["model"] and receipt["harnessRevision"] == setup["revision"]
                    and receipt["effort"] == conf["limits"]["effort"]
                    and 0 < receipt["calls"] <= conf["limits"]["calls"]
                    and 0 < receipt["agentWallMs"] <= 1000 * conf["limits"]["wallSeconds"],
                    "served configuration differs from registration")
            for filename, field in [("candidate", "artifactDigest"), ("grade.json", "gradeDigest")]:
                require("sha256:" + file_sha(folder / filename) == receipt[field], "changed " + filename)
            check_sandboxes(receipt, folder, boxes)
            require(receipt["score"] == accepted["score"], "score differs from admission")
            billed = math.fsum(number(receipt["tokens"][k], "invalid usage") *
                               number(setup["price"][k], "invalid price")
                               for k in ("input", "output", "cacheRead", "cacheWrite")) / 1e6
            require(math.isclose(billed, accepted["listUsd"], rel_tol=0, abs_tol=5.00001e-7),
                    "admitted cost differs from sealed prices")
            public = extra[sha]
            require(set(public) == {"artifactDigest", "score", "additionalUsd"}
                    and public["artifactDigest"] == receipt["artifactDigest"],
                    "supplement differs from submitted artifact")
            signal = public["score"]
            if signal is not None:
                require(spec["verifier"] is not None, "public verifier disabled")
                bounded(signal, "invalid public verifier measurement")
            overhead = number(public["additionalUsd"], "unpriced cost")
            require(overhead >= 0, "negative additional cost")
            lo, hi = metric["min"], metric["max"]
            score = bounded((receipt["score"] - lo) / (hi - lo), "native score outside sealed bounds")
            samples[task["id"]].append(dict(receipt="sha256:" + sha, verifier=signal,
                                             score=score, usd=billed + overhead))
    require(set(extra) == observed, "unexpected receipt in supplements")
    return {"split": spec["phase"], "tasks": spec["tasks"], "repetitions": 1,
            "rows": [dict(task=t, repetition=0, samples=s) for t, s in samples.items()]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    cmd = parser.add_subparsers(dest="command", required=True)
    make = cmd.add_parser("freeze")
    make.add_argument("phase", choices=["search", "select", "pilot"])
    make.add_argument("--candidate", required=True, type=Path)
    make.add_argument("--setup", required=True)
    make.add_argument("--verifier-sha256")
    make.add_argument("--search-registration", type=Path)
    make.add_argument("--search-registration-sha256")
    build = cmd.add_parser("project")
    build.add_argument("--registration", required=True, type=Path)
    build.add_argument("--registration-sha256", required=True)
    build.add_argument("--results", type=Path, required=True)
    build.add_argument("--results-subdir", default=os.environ.get("BOARD_RESULTS_SUBDIR", "ledgers"),
                       help="path relative to results (defaults to BOARD_RESULTS_SUBDIR or ledgers)")
    build.add_argument("--supplements", type=Path, required=True)
    for sub in [make, build]:
        sub.add_argument("runs", type=Path, nargs="+", help="sealed run directories, in registered draw order")
    args = parser.parse_args()
    if args.command == "freeze":
        output = freeze(args.phase, args.setup, file_sha(args.candidate), args.verifier_sha256, args.runs)
        if args.phase == "select":
            require(args.search_registration and args.search_registration_sha256,
                    "select requires frozen search registration")
            raw = args.search_registration.read_bytes()
            require(digest(raw) == args.search_registration_sha256, "search registration changed")
            search = json.loads(raw)
            require(search["phase"] == "search" and all(search[k] == output[k] for k in
                    ["setup", "candidate", "verifier", "contextSha256"]), "conditions changed since search")
            output["searchRegistrationSha256"] = digest(raw)
    else:
        data = args.registration.read_bytes()
        require(digest(data) == args.registration_sha256, "registration differs from pre-run seal")
        store = claim_store(args.results, Path(args.results_subdir))
        output = project(json.loads(data), args.runs, store, read(args.supplements))
    print(json.dumps(output, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
