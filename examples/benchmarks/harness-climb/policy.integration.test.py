"""Run through the policy CLI, including rejects and the live step interface."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


def cli(*args, check=True):
    result = subprocess.run([sys.executable, Path(__file__).with_name("policy.py"), *args],
                            capture_output=True, text=True, check=check)
    return json.loads(result.stdout) if check else result.returncode


def bank(split):
    def row(task, good_index):
        samples = []
        for index in range(4):
            key = f"{split}:{task}:{index}".encode()
            samples.append({"receipt": "sha256:" + hashlib.sha256(key).hexdigest(),
                            "usd": 1, "verifier": int(index == good_index),
                            "score": float(index == good_index)})
        return {"task": task, "repetition": 0, "samples": samples}
    tasks = [split + "-a", split + "-b"]
    return {"split": split, "tasks": tasks, "repetitions": 1,
            "rows": [row(tasks[0], 1), row(tasks[1], 1)]}


class PolicyTest(unittest.TestCase):
    def test_run(self):
        with tempfile.TemporaryDirectory() as tmp:
            source, nominee = Path(tmp, "bank"), Path(tmp, "nominee")
            search_bank = bank("search")
            source.write_text(json.dumps(search_bank))
            result = cli("search", source)
            self.assertIn(result["challenger"], ("best-2", "first-verified-2", "first-verified-4"))
            self.assertEqual(result["policies"]["single"]["meanScore"], 0)
            self.assertEqual(result["measuredBankUsd"], 8)
            nominee.write_text(json.dumps(result))
            select_bank = bank("select")
            if result["challenger"].endswith("2"):
                for row in select_bank["rows"]:
                    row["samples"] = row["samples"][:2]
            source.write_text(json.dumps(select_bank))
            confirmation = cli("select", source, nominee)
            self.assertEqual(confirmation["winner"], result["challenger"])
            self.assertEqual(confirmation["developmentBankUsd"],
                             8 + sum(len(r["samples"]) for r in select_bank["rows"]))
            for row in select_bank["rows"]:
                row["samples"][0]["score"] = 1.0
            source.write_text(json.dumps(select_bank))
            self.assertEqual(cli("select", source, nominee)["winner"], "single")
            search_bank["rows"].pop()
            source.write_text(json.dumps(search_bank))
            self.assertNotEqual(cli("search", source, check=False), 0)
            search_bank["split"] = "test"
            source.write_text(json.dumps(search_bank))
            self.assertNotEqual(cli("search", source, check=False), 0)
            select_bank["tasks"][0] = search_bank["tasks"][0]
            source.write_text(json.dumps(select_bank))
            self.assertNotEqual(cli("select", source, nominee, check=False), 0)

    def test_verifier_only_step(self):
        self.assertEqual(cli("step", "first-verified-4", "[0,1]"),
                         {"action": "submit", "index": 1})
        self.assertEqual(cli("step", "best-2", "[1]"), {"action": "sample", "index": 1})
        self.assertEqual(cli("step", "best-2", "[null,null]"), {"action": "submit", "index": 0})
        self.assertNotEqual(cli("step", "first-verified-4", "[1,0]", check=False), 0)


if __name__ == "__main__":
    unittest.main()
