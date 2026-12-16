"""CLI integration against the installed applied-boards ledger with a synthetic grid.

Run with BOARD_LEDGER_SOURCE pointing to the shared runner's ledger.py.
"""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
FAKE_GRID = '''#!/usr/bin/env python3
import json, os, sys, uuid, time
from pathlib import Path
args = dict(zip(sys.argv[2::2], sys.argv[3::2]))
assert args['--attempts'] == args['--workers'] == '1'
run = Path(args['--run'])
with (run/'dispatches').open('a') as log:
    print(args['--task'], file=log, flush=True)
if os.environ.get('FAIL') == '1':
    sys.exit(75)
time.sleep(.05)
import ledger
envelope = json.loads((run/'plan.json').read_bytes())
task = args['--task']
cell = dict(task=task, setup=args['--setup'], repetition=0, replay=False)
attempt = str(uuid.uuid4())
slot = run/'cells'/task
out = slot/attempt
out.mkdir(parents=True)
receipt = {'cell': cell, 'score': 1, 'tokens': dict(input=1, output=1, cacheRead=0, cacheWrite=0)}
(out/'receipt.json').write_text(json.dumps(receipt))
(out/'candidate').write_text('answer')
ledger.record(envelope, cell, attempt, out, 'graded')
(slot/'accepted.json').write_text(json.dumps({'attempt': attempt}))
'''


class DispatchTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name)
        path = self.path
        results = path / 'results'
        remote = path / 'private.git'
        self.env = dict(os.environ, BOARD_RESULTS=str(results), BOARD_ARTIFACTS=str(path/'artifacts'),
                        GIT_AUTHOR_NAME='Fixture', GIT_AUTHOR_EMAIL='fixture@example.invalid',
                        GIT_COMMITTER_NAME='Fixture', GIT_COMMITTER_EMAIL='fixture@example.invalid')

        def git(*args):
            subprocess.run(['git', *map(str, args)], env=self.env, check=True, capture_output=True)
        git('init', '--bare', '-b', 'main', remote)
        git('clone', remote, results)
        git('-C', results, 'commit', '--allow-empty', '-m', 'fixture')
        git('-C', results, 'push', '-u', 'origin', 'main')
        shutil.copyfile(os.environ['BOARD_LEDGER_SOURCE'], path/'ledger.py')
        grid = path/'run-grid'
        grid.write_text(FAKE_GRID)
        grid.chmod(0o700)
        driver = path/'driver.py'
        pin = hashlib.sha256((path/'ledger.py').read_bytes()).hexdigest()
        driver.write_text(f'LEDGER_SHA256 = {pin!r}\n')
        (path/'policy.json').write_text('{"samples":1}')
        tasks = [dict(id=str(i)) for i in range(11)]
        setup = {'id': 's', 'price': dict(source='fixture', input=1, output=1, cacheWrite=0, cacheRead=0)}
        plan = dict(config=dict(id='dry-run', repetitions=1, setups=[setup]), tasks=tasks,
                    driverDigest='sha256:'+hashlib.sha256(driver.read_bytes()).hexdigest())
        (path/'plan.json').write_text(json.dumps(dict(digest='sha256:'+'0'*64, plan=plan)))
        self.args = [sys.executable, str(HERE/'ledger.py'), 'run', '--dataset', str(path),
                     '--driver', str(driver), '--candidate', str(path/'policy.json'),
                     '--grid', str(grid), '--run', str(path), '--setup', 's', '--task']

    def invoke(self, task, **env):
        return subprocess.run([*self.args, str(task)], env={**self.env, **env}, capture_output=True)

    def test_interrupted_and_concurrent_claim(self):
        self.assertNotEqual(self.invoke(0, FAIL='1').returncode, 0)
        self.assertIn(b'already claimed', self.invoke(0).stderr)
        processes = [subprocess.Popen([*self.args, '1'], env=self.env, stdout=subprocess.PIPE,
                                      stderr=subprocess.PIPE) for _ in range(4)]
        for proc in processes:
            proc.communicate()
        self.assertTrue(any(p.returncode == 0 for p in processes))
        self.assertEqual(self.invoke(1).returncode, 0)
        self.assertEqual((self.path/'dispatches').read_text().splitlines(), ['0', '1'])
        # Crash after the grid accepts, before the adapter archives admission.
        admissions = self.path/'results/ledgers/harness-climb'
        next(admissions.glob('accepted-*.json')).unlink()
        self.assertEqual(self.invoke(1).returncode, 0)
        archive = self.path/'artifacts'
        next(archive.rglob('candidate')).write_text('damaged')
        self.assertNotEqual(self.invoke(1).returncode, 0)
        self.assertEqual(len((self.path/'dispatches').read_text().splitlines()), 2)

    def test_unowned_receipt(self):
        self.assertEqual(self.invoke(1).returncode, 0)
        store = self.path/'results/ledgers/harness-climb'
        next(store.glob('claim-*.json')).unlink()
        self.assertIn(b'no candidate claim', self.invoke(1).stderr)
        self.assertEqual((self.path/'dispatches').read_text().splitlines(), ['1'])

    def test_registry_escape(self):
        for subdir in ('../wrong', '/tmp/wrong', '.git/refs', '.'):
            self.assertNotEqual(self.invoke(1, BOARD_RESULTS_SUBDIR=subdir).returncode, 0)
        self.assertFalse((self.path/'dispatches').exists())

    def test_substituted_ledger(self):
        marker = self.path/'loaded'
        with (self.path/'ledger.py').open('a') as ledger:
            ledger.write(f"\nopen({str(marker)!r}, 'w').close()\n")
        self.assertIn(b"ledger differs", self.invoke(1).stderr)
        self.assertFalse(marker.exists())

    def test_subdir_checkpoint(self):
        self.env.update(BOARD_RESULTS_SUBDIR='climb/ledgers', BOARD_RESULTS_BRANCH='climb')
        results = self.path/'results'
        before = subprocess.check_output(['git', '-C', str(results), 'rev-parse', 'origin/main'])
        subprocess.run(['git', '-C', str(results), 'switch', '-qc', 'climb'], check=True)
        subprocess.run(['git', '-C', str(results), 'push', '-qu', 'origin', 'climb'], check=True)
        for i in range(10):
            result = self.invoke(i)
            self.assertEqual(result.returncode, 0, result.stderr.decode())
        pushed = subprocess.check_output(['git', '-C', str(self.path/'results'), 'show',
                                          'origin/climb:climb/ledgers/dry-run.jsonl'])
        self.assertEqual(len(pushed.splitlines()), 10)
        tree = subprocess.check_output(['git', '-C', str(self.path/'results'), 'ls-tree',
                                        '-r', '--name-only', 'origin/climb'])
        self.assertTrue(all(p.startswith(b'climb/ledgers/') for p in tree.splitlines()))
        self.assertEqual(before, subprocess.check_output(['git', '-C', str(results), 'rev-parse', 'origin/main']))
        self.assertEqual(tree.count(b'/claim-'), 10)
        self.assertEqual(tree.count(b'/candidate-'), 1)


if __name__ == '__main__':
    unittest.main()
