"""Project an ordered four-draw search bank through the public CLIs."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from ledger import digest, document
from split import make_manifest


HERE = Path(__file__).resolve().parent


def save(path, value):
    path.write_bytes(document(value))


def cli(*args, check=True):
    process = subprocess.run([sys.executable, *args], cwd=HERE, capture_output=True, check=check)
    return json.loads(process.stdout) if check else process


class BankTest(unittest.TestCase):
    @patch.dict(os.environ, BOARD_RESULTS_SUBDIR="climb/ledgers")
    def test_projection(self):
        with tempfile.TemporaryDirectory() as output:
            base = Path(output)
            store = base / "climb" / "ledgers" / "harness-climb"
            store.mkdir(parents=True)
            candidate = base / "candidate.json"
            save(candidate, {"version": 1})
            sha = digest(candidate.read_bytes())
            (store / ("candidate-" + sha + ".json")).write_bytes(candidate.read_bytes())
            manifest = make_manifest()
            tasks = [dict(id=t, digest="sha256:" + digest(t.encode())) for t in manifest["search"]]
            price = dict(input=1, output=3, cacheRead=0, cacheWrite=0)
            setup = dict(model="model-rev", revision="harness-rev", id="model", price=price)
            conf = dict(taskIds=manifest["search"], repetitions=1, setups=[setup],
                        suite=dict(id="frontier-cs-algorithmic", revision=manifest["upstreamRevision"],
                                   metric=dict(min=0, max=100)),
                        limits=dict(calls=9, effort="high", wallSeconds=45))
            runs = []
            extra = {"verifier": None, "receipts": {}}
            for i in range(4):
                run = base / str(i)
                run.mkdir()
                runs.append(run)
                plan = dict(tasks=tasks, config=dict(conf, id=f"draw-{i}"))
                seal = "sha256:" + digest(document(plan))
                save(run / "plan.json", dict(digest=seal, plan=plan))
                for task in tasks:
                    cell = dict(task=task["id"], setup="model", replay=False, repetition=0)
                    key = digest(document([seal, cell]))
                    folder = run / key
                    folder.mkdir()
                    (folder / "candidate").write_bytes(b"sample")
                    save(folder / "grade.json", dict(score=i))
                    artifact = "sha256:" + digest(b"sample")
                    receipt = dict(plan=seal, cell=cell, billing="subscription", status="graded",
                                   taskDigest=task["digest"], servedModel="model-rev",
                                   harnessRevision="harness-rev", effort="high", agentWallMs=82, calls=2,
                                   sandboxId=key, checkerSandboxId=key+"checker", artifactDigest=artifact,
                                   gradeDigest="sha256:"+digest((folder/"grade.json").read_bytes()),
                                   tokens=dict(input=1, output=1, cacheRead=0, cacheWrite=0), score=i)
                    save(folder / "receipt.json", receipt)
                    rsha = digest((folder / "receipt.json").read_bytes())
                    save(store / ("claim-"+key+".json"), dict(plan=seal, cell=cell, candidate=sha))
                    save(store / ("accepted-"+key+".json"), dict(key=key, receipt=rsha, score=i,
                                                                 listUsd=0.000004, artifactDir=str(folder)))
                    extra["receipts"][rsha] = dict(artifactDigest=artifact, score=None, additionalUsd=.01)
            freeze = ["bank.py", "freeze", "search", "--candidate", candidate, "--setup", "model"]
            reg = base / "registered"
            save(reg, cli(*freeze, *runs))
            supplement = base / "supplements"
            save(supplement, extra)
            project = ["bank.py", "project", "--registration", reg,
                       "--registration-sha256", digest(reg.read_bytes()), "--results", base,
                       "--supplements", supplement]
            bank = base / "bank"
            save(bank, cli(*project, *runs))
            self.assertNotEqual(cli(*project, "--results-subdir", "../climb", *runs, check=False).returncode, 0)
            self.assertEqual(cli(*project, "--results-subdir", "climb/ledgers", *runs), json.loads(bank.read_bytes()))
            nomination = cli("policy.py", "search", bank)
            self.assertEqual(nomination["units"], 60)
            self.assertAlmostEqual(nomination["measuredBankUsd"], 240 * .010004)
            self.assertNotEqual(cli(*project, *reversed(runs), check=False).returncode, 0)
            extra["receipts"][rsha]["score"] = .5
            save(supplement, extra)
            self.assertIn(b"verifier disabled", cli(*project, *runs, check=False).stderr)
            (folder / "candidate").write_bytes(b"changed")
            self.assertIn(b"changed candidate", cli(*project, *runs, check=False).stderr)
            conf["taskIds"] = ["outside-development"]
            save(runs[0] / "plan.json", dict(digest=seal, plan=dict(tasks=tasks, config=conf)))
            self.assertIn(b"split roster", cli(*freeze, *runs, check=False).stderr)


if __name__ == "__main__":
    unittest.main()
