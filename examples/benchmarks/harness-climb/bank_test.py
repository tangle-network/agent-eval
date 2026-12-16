"""Project an ordered four-draw search bank through the public CLIs."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from bank import NO_ARTIFACT, check_sandboxes
from ledger import digest, document
from split import make_manifest


HERE = Path(__file__).resolve().parent


def save(path, value):
    path.write_bytes(document(value))


def cli(*args, check=True):
    process = subprocess.run([sys.executable, *args], cwd=HERE, capture_output=True, check=check)
    return json.loads(process.stdout) if check else process


class BankTest(unittest.TestCase):
    def test_forged_checker_sentinel(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            receipt = dict(sandboxId="agent-a", checkerSandboxId=NO_ARTIFACT,
                           score=0, solved=None, submission="declined")
            grade = dict(disposition="no-artifact", score=0, solved=None, completedCases=0,
                         graderWallMs=0, checkerSandboxId=NO_ARTIFACT, reward=0, candidateSha256=digest(b""))
            save(folder / "grade.json", grade)
            (folder / "candidate").write_bytes(b"real submission")
            with self.assertRaisesRegex(ValueError, "invalid no-artifact"):
                check_sandboxes(receipt, folder, set())
            (folder / "candidate").write_bytes(b"")
            for changes in (dict(submission="submitted"), dict(score=1), dict(solved=False)):
                with self.assertRaisesRegex(ValueError, "invalid no-artifact"):
                    check_sandboxes(dict(receipt, **changes), folder, set())
            save(folder / "grade.json", dict(grade, completedCases=1))
            with self.assertRaisesRegex(ValueError, "invalid no-artifact"):
                check_sandboxes(receipt, folder, set())
            boxes = set()
            check_sandboxes(dict(receipt, checkerSandboxId="real-checker"), folder, boxes)
            with self.assertRaisesRegex(ValueError, "checker sandbox missing or reused"):
                check_sandboxes(dict(receipt, sandboxId="agent-b", checkerSandboxId="real-checker"), folder, boxes)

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
                    empty = i == 0
                    candidate_bytes = b"" if empty else b"sample"
                    (folder / "candidate").write_bytes(candidate_bytes)
                    checker = NO_ARTIFACT if empty else key+"checker"
                    grade = dict(score=i)
                    if empty:
                        grade.update(disposition="no-artifact", solved=None, completedCases=0,
                                     graderWallMs=0, checkerSandboxId=checker, reward=0,
                                     candidateSha256=digest(b""))
                    save(folder / "grade.json", grade)
                    artifact = "sha256:" + digest(candidate_bytes)
                    receipt = dict(plan=seal, cell=cell, billing="subscription", status="graded",
                                   taskDigest=task["digest"], servedModel="model-rev",
                                   harnessRevision="harness-rev", effort="high", agentWallMs=82, calls=2,
                                   sandboxId=key, checkerSandboxId=checker, artifactDigest=artifact, solved=None,
                                   submission="no-submission" if empty else "submitted",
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
