"""Exercise the comparison CLI using synthetic task grades and integer USD micros."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

HERE = Path(__file__).resolve().parent


class ComparisonTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.folder = Path(self.directory.name)
        self.arms = ["searched", "vendor-a", "vendor-b"]
        self.reg = {
            "domain": "fixture", "candidate": self.arms[0], "vendors": self.arms[1:],
            "arms": self.arms, "k": 2, "spendToleranceMicros": 0,
            "tasks": [{"id": task, "stratum": stratum, "replicates": ["one", "two"]}
                      for task, stratum in [("a", "small"), ("b", "small"), ("c", "large")]],
        }
        self.data = {"searchMicros": {"searched": 6_000_000, "vendor-a": 0, "vendor-b": 0}, "receipts": []}
        for i, task in enumerate(self.reg["tasks"]):
            for rep in task["replicates"]:
                for arm in self.arms:
                    searched = arm == "searched"
                    score = i + int(searched)
                    self.data["receipts"].append({
                        "arm": arm, "task": task["id"], "replicate": rep,
                        "costMicros": 1_000_000 if searched else 2_000_000,
                        "result": {"first": {"native": 0, "normalized": 0},
                                   "selected": {"native": score, "normalized": score / 3},
                                   "passed": [False, searched]},
                    })

    def invoke(self, *, check=True):
        self.data.setdefault("registrationSha256", hashlib.sha256(json.dumps(self.reg).encode()).hexdigest())
        for name, contents in [("reg", self.reg), ("data", self.data)]:
            (self.folder / name).write_text(json.dumps(contents))
        proc = subprocess.run(
            [os.environ.get("TSX", "tsx"), HERE / "comparison.ts", self.folder / "reg", self.folder / "data"],
            capture_output=True, text=True, check=check,
        )
        return json.loads(proc.stdout) if check else proc.returncode

    def test_equal_spend_paired_delta_and_fixed_search_cost(self):
        out = self.invoke()
        self.assertEqual(out["decision"], "vendor win")
        self.assertEqual(out["costs"][0]["totalMicros"], 12_000_000)
        self.assertEqual(out["arms"][0]["metrics"]["scorePerDollar"]["point"], 1)
        self.assertEqual(out["arms"][0]["metrics"]["passAt1"]["point"], 0)
        self.assertEqual(out["arms"][0]["metrics"]["passAtK"]["point"], 1)
        for d in out["differences"]:
            ci = d["metrics"]["scorePerDollar"]
            self.assertEqual((ci["point"], ci["clusters"], ci["resamples"]), (0.5, 3, 10000))
            self.assertAlmostEqual(ci["low"], 0.5)
            self.assertAlmostEqual(ci["high"], 0.5)

    def test_unmatched_and_unknown_costs(self):
        self.data["searchMicros"]["searched"] += 1
        self.assertEqual(self.invoke()["decision"], "unmatched spend")
        self.data["receipts"][0]["costMicros"] = None
        out = self.invoke()
        self.assertEqual(out["decision"], "unpriced spend")
        self.assertIsNone(out["arms"][0]["metrics"]["scorePerDollar"])
        self.assertEqual(len(out["unpriced"]), 1)

    def test_cross_registration_rejected(self):
        self.data["registrationSha256"] = "0" * 64
        self.assertNotEqual(self.invoke(check=False), 0)

    def test_missing_and_duplicate(self):
        self.data["receipts"].pop()
        self.data["receipts"][0]["result"] = None
        out = self.invoke()
        self.assertEqual((len(out["missing"]), len(out["ungraded"])), (1, 1))
        self.assertEqual(out["decision"], "incomplete coverage")
        self.data["receipts"].append(self.data["receipts"][0])
        self.assertNotEqual(self.invoke(check=False), 0)


if __name__ == "__main__":
    unittest.main()
