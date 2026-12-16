"""Compare bounded independent-sampling policies using an admitted receipt bank."""
import argparse
import hashlib
import json
import math
import re
from pathlib import Path


# (sample limit, stop at public verification)
POLICIES = {
    "single": (1, False),
    "best-2": (2, False),
    "first-verified-2": (2, True),
    "best-4": (4, False),
    "first-verified-4": (4, True),
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def number(value, label):
    require(type(value) in (int, float) and math.isfinite(value), label)
    return value


def bounded(value, label):
    require(0 <= number(value, label) <= 1, label)
    return value


def decide(policy, signals):
    limit, early_stop = POLICIES[policy]
    require(isinstance(signals, list) and len(signals) <= limit, "invalid attempt count")
    for value in signals:
        if value is not None:
            bounded(value, "invalid public verifier score")
    if early_stop:
        require(1 not in signals[:-1], "attempt after certified stop")
    if len(signals) < limit and not (early_stop and 1 in signals):
        return {"action": "sample", "index": len(signals)}
    # A missing public signal ranks below any measured value; ties keep the first.
    index = max(range(len(signals)), key=lambda i: -1 if signals[i] is None else signals[i])
    return {"action": "submit", "index": index}


def digest(value):
    encoded = json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False)
    return "sha256:" + hashlib.sha256(encoded.encode()).hexdigest()


def identifiers(items):
    require(isinstance(items, list) and items and all(
        isinstance(item, str) and item.strip() for item in items
    ) and len(set(items)) == len(items), "invalid or duplicate task roster")
    return set(items)


def evaluate(bank, stage, policies):
    require(bank["split"] == stage, "split mismatch")
    tasks = identifiers(bank["tasks"])
    repetitions = bank["repetitions"]
    require(type(repetitions) is int and repetitions >= 1, "invalid repetitions")
    depth = max(POLICIES[p][0] for p in policies)
    units, receipts = set(), set()
    costs = {p: [] for p in policies}
    scores = {p: [] for p in policies}
    paid = []
    for row in bank["rows"]:
        task, repetition = row["task"], row["repetition"]
        unit = (task, repetition)
        require(task in tasks and type(repetition) is int and 0 <= repetition < repetitions
                and unit not in units, "duplicate or unexpected paired unit")
        units.add(unit)
        samples = row["samples"]
        require(isinstance(samples, list) and len(samples) == depth, "incomplete sample bank")
        for sample in samples:
            receipt = sample["receipt"]
            require(isinstance(receipt, str) and re.fullmatch("sha256:[a-f0-9]{64}", receipt)
                    and receipt not in receipts, "duplicate or invalid attempt receipt")
            receipts.add(receipt)
            bounded(sample["score"], "invalid normalized native grade")
            if sample["verifier"] is not None:
                bounded(sample["verifier"], "invalid public verifier score")
            cost = number(sample["usd"], "invalid attempt cost")
            require(cost >= 0, "negative attempt cost")
            paid.append(cost)
        for policy in policies:
            signals = []
            action = decide(policy, signals)
            while action["action"] == "sample":
                signals.append(samples[action["index"]]["verifier"])
                action = decide(policy, signals)
            costs[policy].extend(s["usd"] for s in samples[:len(signals)])
            scores[policy].append(samples[action["index"]]["score"])
    require(len(units) == len(tasks) * repetitions, "missing paired units")
    metrics = {}
    for policy in policies:
        cost = math.fsum(costs[policy])
        require(cost > 0, "score per dollar requires a priced sample bank")
        total = math.fsum(scores[policy])
        metrics[policy] = {"meanScore": total / len(units), "inferenceUsd": cost,
                           "scorePerUsd": total / cost, "samples": len(costs[policy])}
    return {"split": stage, "bankDigest": digest(bank), "tasks": sorted(tasks),
            "units": len(units), "receipts": sorted(receipts),
            "measuredBankUsd": math.fsum(paid), "policies": metrics}


def search(bank):
    result = evaluate(bank, "search", POLICIES)
    # Keep the cheapest one-draw control on select even when it wins search.
    def rank(policy):
        metrics = result["policies"][policy]
        return (-metrics["scorePerUsd"], -metrics["meanScore"], metrics["samples"], policy)
    result["challenger"] = min((p for p in POLICIES if p != "single"), key=rank)
    return result


def select(bank, nomination):
    challenger = nomination["challenger"]
    require(nomination["split"] == "search" and challenger in POLICIES
            and challenger != "single", "invalid search nomination")
    require(set(nomination["tasks"]).isdisjoint(bank["tasks"]), "search task reused for select")
    result = evaluate(bank, "select", ["single", challenger])
    require(set(nomination["receipts"]).isdisjoint(result["receipts"]), "search receipt reused")
    scores = result["policies"]
    result["winner"] = challenger if (
        scores[challenger]["scorePerUsd"] > scores["single"]["scorePerUsd"]
        and scores[challenger]["meanScore"] >= scores["single"]["meanScore"]
    ) else "single"
    result["nominationDigest"] = digest(nomination)
    result["developmentBankUsd"] = nomination["measuredBankUsd"] + result["measuredBankUsd"]
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    step = commands.add_parser("step")
    step.add_argument("policy", choices=POLICIES)
    step.add_argument("signals", help="JSON array of public verifier signals in attempt order")
    for phase in ("search", "select"):
        command = commands.add_parser(phase)
        command.add_argument("bank", type=Path)
        if phase == "select":
            command.add_argument("nomination", type=Path)
    args = parser.parse_args()
    if args.command == "step":
        result = decide(args.policy, json.loads(args.signals))
    elif args.command == "search":
        result = search(json.loads(args.bank.read_text()))
    else:
        result = select(json.loads(args.bank.read_text()), json.loads(args.nomination.read_text()))
    print(json.dumps(result, sort_keys=True, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
