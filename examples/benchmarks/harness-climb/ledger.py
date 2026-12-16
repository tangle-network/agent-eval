"""Dispatch a sealed grid cell once. The grid owns inference, grading and its private results ledger."""

import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile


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
    # The board checkpoints the ledgers/ subtree. Keep temporary bytes outside it.
    with tempfile.NamedTemporaryFile(dir=path.parents[2]) as tmp:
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


def board_module(driver):
    spec = importlib.util.spec_from_file_location("applied_grid_ledger", driver.with_name("ledger.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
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
    board = board_module(args.driver)
    envelope = json.loads((args.run / "plan.json").read_bytes())
    plan = envelope["plan"]
    conf = plan["config"]
    if conf["repetitions"] != 1:
        raise ValueError("one repetition per plan is required for one-cell dispatch")
    if plan["driverDigest"] != "sha256:" + board.sha256(args.driver):
        raise ValueError("driver differs from sealed plan")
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
    store = Path(os.environ["BOARD_RESULTS"]).resolve() / "ledgers" / "harness-climb"
    if args.command == "candidate":
        print(register(store, args.candidate))
    else:
        if not os.environ.get("BOARD_ARTIFACTS"):
            parser.error("set BOARD_ARTIFACTS to the climb's private archive")
        print(json.dumps(dispatch(args, store), sort_keys=True))


if __name__ == "__main__":
    main()
