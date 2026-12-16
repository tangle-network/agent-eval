"""Generate the Frontier-CS split on the experiment host from public metadata.

With no arguments, emit only the five pilot task IDs, ready for the shared
board's taskIds field. --search emits the development roster. --commitment emits
the SHA-256 of the full manifest. A grader custodian uses --custodian-manifest
to reproduce the assignment for select and test. Never mount the roster or
splitter inside a candidate sandbox.
"""
import argparse
import hashlib
import json
from pathlib import Path

ROSTER = Path(__file__).with_name("split-roster.json")
ROSTER_SHA256 = "15d38ef1bc85caf3a7cab7967b2968b3e66e7f371e5380ca4717675c87d61ccb"
NAMESPACE = "frontier-cs-harness-climb-v1"
# Previously inspected board pilots are development-only.
EXPOSED = {1, 2, 3}
# Proportional assignment from the 106 default and 73 interactive problems.
# Each row gives search, select, test, and (within search) pilot counts.
COUNTS = {"default": (36, 18, 52, 3), "interactive": (24, 12, 37, 2)}


def rank(phase, task_id):
    return hashlib.sha256(f"{NAMESPACE}/{phase}/{task_id}".encode()).digest()


def make_manifest():
    raw = ROSTER.read_bytes()
    if hashlib.sha256(raw).hexdigest() != ROSTER_SHA256:
        raise ValueError("roster differs from the frozen metadata")
    roster = json.loads(raw)
    parts = {name: [] for name in ("search", "select", "test", "pilot")}
    for stratum, ids in roster["strata"].items():
        search_n, select_n, test_n, pilot_n = COUNTS[stratum]
        if len(ids) != search_n + select_n + test_n:
            raise ValueError(f"{stratum} count differs from frozen roster")
        ordered = sorted(ids, key=lambda i: (i not in EXPOSED, rank("split", i)))
        groups = {
            "search": ordered[:search_n],
            "select": ordered[search_n:search_n + select_n],
            "test": ordered[search_n + select_n:],
        }
        fresh = [i for i in groups["search"] if i not in EXPOSED]
        groups["pilot"] = sorted(fresh, key=lambda i: rank("pilot", i))[:pilot_n]
        for name, group in groups.items():
            parts[name].extend(group)
    return {
        "namespace": NAMESPACE,
        "upstreamRevision": roster["upstreamRevision"],
        "rosterSha256": ROSTER_SHA256,
        **{name: [f"frontier-cs-{i}" for i in sorted(ids, key=lambda i: rank("order", i))]
           for name, ids in parts.items()},
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--commitment", action="store_true")
    group.add_argument("--search", action="store_true")
    group.add_argument("--custodian-manifest", action="store_true")
    args = parser.parse_args()
    manifest = make_manifest()
    encoded = json.dumps(manifest, sort_keys=True, separators=(",", ":"))
    if args.commitment:
        print(hashlib.sha256(encoded.encode()).hexdigest())
    elif args.custodian_manifest:
        print(encoded)
    else:
        print(json.dumps(manifest["search" if args.search else "pilot"]))


if __name__ == "__main__":
    main()
