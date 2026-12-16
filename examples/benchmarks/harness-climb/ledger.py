"""Dispatch a sealed grid cell once. The grid owns inference, grading and its private results ledger."""

import argparse
import ast
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
from types import ModuleType


def digest(data):
    return hashlib.sha256(data).hexdigest()


def document(value):
    return (json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"),
                       allow_nan=False) + "\n").encode()


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def ensure_directory(path):
    if path.is_dir():
        return
    ensure_directory(path.parent)
    path.mkdir(mode=0o700, exist_ok=True)
    sync_directory(path.parent)


def persist(path, data):
    """Link complete, synced bytes into place. Return true only to the winning creator."""
    ensure_directory(path.parent)
    # This sibling stays outside the staged subtree at every supported nesting depth.
    with tempfile.NamedTemporaryFile(dir=Path(os.environ["BOARD_RESULTS"]).resolve()) as tmp:
        tmp.write(data)
        tmp.flush()
        os.fsync(tmp.fileno())
        try:
            os.link(tmp.name, path)
        except FileExistsError:
            if path.read_bytes() != data:
                raise ValueError("existing record differs: " + str(path))
            return False
        sync_directory(path.parent)
        return True


def register(store, candidate):
    data = candidate.read_bytes()
    json.loads(data)  # Archive the exact candidate, including its encoding.
    sha = digest(data)
    persist(store / ("candidate-" + sha + ".json"), data)
    return sha


def board_module(driver, driver_digest):
    driver_bytes = driver.read_bytes()
    if "sha256:" + digest(driver_bytes) != driver_digest:
        raise ValueError("driver differs from sealed plan")
    pins = [stmt.value.value for stmt in ast.parse(driver_bytes).body
            if isinstance(stmt, ast.Assign) and isinstance(stmt.value, ast.Constant)
            and any(isinstance(name, ast.Name) and name.id == "LEDGER_SHA256" for name in stmt.targets)]
    path = driver.with_name("ledger.py")
    source = path.read_bytes()
    if pins != [digest(source)]:
        raise ValueError("ledger differs from the sealed driver's pin")
    # Execute the exact verified bytes; loading by path would reopen it after verification.
    module = ModuleType("applied_grid_ledger")
    module.__file__ = str(path)
    exec(compile(source, path, "exec"), module.__dict__)
    return module


def accepted_digest(run, cell, row):
    """Only the grid writes accepted.json, after its receipt admission and artifact checks."""
    expected = row["artifacts"]["receipt.json"]
    for ref in (run / "cells").glob("*/accepted.json"):
        pointer = json.loads(ref.read_bytes())
        attempt = pointer["attempt"]
        if not re.fullmatch(r"[a-f0-9-]{36}", attempt):
            raise ValueError("invalid grid attempt")
        receipt = (ref.parent / attempt / "receipt.json").read_bytes()
        if digest(receipt) == expected and json.loads(receipt)["cell"] == cell:
            return expected
    raise ValueError("grid acceptance missing; retain claim and reconcile this attempt")


def dispatch(args, store):
    envelope = json.loads((args.run / "plan.json").read_bytes())
    plan = envelope["plan"]
    conf = plan["config"]
    if conf["repetitions"] != 1:
        raise ValueError("one repetition per plan is required for one-cell dispatch")
    board = board_module(args.driver, plan["driverDigest"])
    if board.ledger_file(conf["id"]).parent.resolve() != store.parent:
        raise ValueError("board ledger directory differs from the climb checkpoint directory")
    task = next((t for t in plan["tasks"] if t["id"] == args.task), None)
    setup = next((s for s in conf["setups"] if s["id"] == args.setup), None)
    if task is None or setup is None:
        raise ValueError("task or setup outside sealed roster")
    cell = {"task": args.task, "setup": args.setup, "repetition": 0, "replay": False}
    key = digest(document([envelope["digest"], cell]))
    claim = store / ("claim-" + key + ".json")
    admitted = store / ("accepted-" + key + ".json")
    with board.locked():
        candidate = register(store, args.candidate)
        record = document({"plan": envelope["digest"], "cell": cell, "candidate": candidate})
        prior = board.prior(envelope, cell)
        if prior and not claim.exists():
            raise ValueError("board receipt has no candidate claim; reconcile ownership")
        if admitted.exists():
            expected = json.loads(admitted.read_bytes())
            if claim.read_bytes() != record or not prior or prior["artifacts"]["receipt.json"] != expected["receipt"]:
                raise ValueError("previous admission conflicts with candidate or durable artifacts")
            return expected
        if board.unpushed() >= board.PUSH_EVERY:
            board.push_locked()
            if board.unpushed() >= board.PUSH_EVERY:
                raise ValueError("private results checkpoint pending")
        new = persist(claim, record)
        if not prior:
            existing = any(r["configDigest"] == envelope["digest"] and r["cell"] == cell
                           for r in board.rows(conf["id"]))
            if not new or existing:
                raise ValueError("cell already claimed or attempted; reconcile without dispatch")
    if not prior:
        subprocess.run([str(args.grid), "run", "--run", str(args.run), "--dataset", str(args.dataset),
                        "--driver", str(args.driver), "--setup", args.setup, "--task", args.task,
                        "--workers", "1", "--attempts", "1"], check=True)
    with board.locked():
        row = board.prior(envelope, cell)
        if not row:
            raise ValueError("verified board receipt missing; retain claim")
        receipt = accepted_digest(args.run, cell, row)
        result = {"key": key, "receipt": receipt, "attempt": row["attempt"],
                  "score": row["score"], "listUsd": row["listUsd"], "artifactDir": row["artifactDir"]}
        persist(admitted, document(result))
        return result


def claim_store(results, subdir="ledgers"):
    results = Path(results).resolve()
    subdir = Path(subdir)
    if subdir.is_absolute() or ".." in subdir.parts or not subdir.parts or ".git" in subdir.parts:
        raise ValueError("BOARD_RESULTS_SUBDIR must be a relative subtree of BOARD_RESULTS")
    store = (results / subdir / "harness-climb").resolve()
    if not store.is_relative_to(results) or ".git" in store.relative_to(results).parts:
        raise ValueError("ledger directory escapes BOARD_RESULTS")
    return store


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    cli = parser.add_subparsers(dest="command", required=True)
    cli.add_parser("candidate").add_argument("candidate", type=Path)
    run = cli.add_parser("run")
    for name in ("grid", "run", "dataset", "driver", "candidate"):
        run.add_argument("--" + name, type=lambda value: Path(value).resolve(), required=True)
    for name in ("setup", "task"):
        run.add_argument("--" + name, required=True)
    args = parser.parse_args()
    os.umask(0o077)
    store = claim_store(os.environ["BOARD_RESULTS"], os.environ.get("BOARD_RESULTS_SUBDIR", "ledgers"))
    if args.command == "candidate":
        print(register(store, args.candidate))
    else:
        if not os.environ.get("BOARD_ARTIFACTS"):
            parser.error("set BOARD_ARTIFACTS to the climb's private archive")
        print(json.dumps(dispatch(args, store), sort_keys=True))


if __name__ == "__main__":
    main()
