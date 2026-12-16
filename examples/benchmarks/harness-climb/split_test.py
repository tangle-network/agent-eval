import hashlib
import json
from pathlib import Path
import subprocess
import sys
import unittest

HERE = Path(__file__).resolve().parent
EXPECTED = "b7938b0a3f1ccca834510eb5ce2b1fc7502508b9d283f5f010e81ca787540b9d"


def run(*args):
    return subprocess.check_output([sys.executable, HERE / "split.py", *args], text=True).strip()


class FrontierSplitTest(unittest.TestCase):
    def test_cli_reproduces_seal_without_exposing_holdout_in_pilot(self):
        raw = run("--custodian-manifest")
        self.assertEqual(hashlib.sha256(raw.encode()).hexdigest(), EXPECTED)
        self.assertEqual(run("--commitment"), EXPECTED)
        manifest = json.loads(raw)
        self.assertEqual(json.loads(run()), manifest["pilot"])
        self.assertEqual(json.loads(run("--search")), manifest["search"])
        default = {
            f"frontier-cs-{i}" for i in json.loads((HERE / "split-roster.json").read_text())["strata"]["default"]
        }
        seen = set()
        for name, size, default_n in [("search", 60, 36), ("select", 30, 18), ("test", 89, 52)]:
            ids = set(manifest[name])
            self.assertEqual(len(manifest[name]), size)
            self.assertEqual(len(ids), size)
            self.assertEqual(len(ids & default), default_n)
            self.assertTrue(seen.isdisjoint(ids))
            seen.update(ids)
        exposed = {"frontier-cs-1", "frontier-cs-2", "frontier-cs-3"}
        pilot = set(manifest["pilot"])
        self.assertEqual(len(pilot), 5)
        self.assertEqual(len(pilot & default), 3)
        self.assertTrue((pilot | exposed).issubset(manifest["search"]))
        self.assertTrue(pilot.isdisjoint(exposed))


if __name__ == "__main__":
    unittest.main()
