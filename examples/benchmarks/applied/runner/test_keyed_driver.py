"""driver.py keyed by BOARD_SANDBOX_KEY_ENV, as a Discovery play check runs it: no host login, no seat file, and
Router cells presenting the run's own Router secret by proxy custody. The tangle CLI is a fake on PATH and the
Sandbox API a local server, so the test reads exactly the environment, headers and create arguments a real call
would carry.

Run: python3 -I examples/benchmarks/applied/runner/test_keyed_driver.py
"""
import importlib
import json
import os
import stat
import sys
import tempfile
import threading
import types
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

FAKE_TANGLE = '''#!/usr/bin/env python3
import json, os, sys
with open(os.environ['FAKE_TANGLE_LOG'], 'a') as log:
    log.write(json.dumps({'args': sys.argv[1:], 'key': os.environ.get('TANGLE_API_KEY'),
                          'profile': os.environ.get('TANGLE_PROFILE'), 'base': os.environ.get('TANGLE_BASE_URL')}) + '\\n')
print(json.dumps({'stdout': '000'}))
'''
BINDING = {'envName': 'DISCO_RUN_ROUTER', 'secretRef': {'kind': 'secret-ref', 'key': 'DISCO_RUN_ROUTER_FIXTURE'},
           'hosts': ['router.tangle.tools'], 'presentation': {'type': 'bearer'}, 'placeholderFormat': 'opaque'}


class Sandbox(BaseHTTPRequestHandler):
    seen = []

    def do_PATCH(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        Sandbox.seen.append({'path': self.path, 'authorization': self.headers['Authorization'], 'policy': body})
        data = json.dumps({'egressPolicy': body}).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass


class KeyedDriver(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        bin_dir = root / 'bin'
        bin_dir.mkdir()
        (bin_dir / 'tangle').write_text(FAKE_TANGLE)
        (bin_dir / 'tangle').chmod(stat.S_IRWXU)
        self.log = root / 'tangle.jsonl'
        self.server = HTTPServer(('127.0.0.1', 0), Sandbox)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        Sandbox.seen = []
        self.saved = dict(os.environ)
        # An empty home: no ~/.tangle/credentials.json, so any read of the host login fails the test.
        os.environ.update({'HOME': str(root / 'home'), 'PATH': f"{bin_dir}:{os.environ['PATH']}",
                           'FAKE_TANGLE_LOG': str(self.log), 'BOARD_SANDBOX_KEY_ENV': 'TANGLE_API_KEY',
                           'TANGLE_API_KEY': 'fixture-run-account-key', 'TANGLE_PROFILE': 'braid-prod',
                           'BOARD_SANDBOX_URL': f'http://127.0.0.1:{self.server.server_port}',
                           'BOARD_ROUTER_PROXY_SECRET': json.dumps(BINDING), 'NO_PROXY': '127.0.0.1', 'no_proxy': '127.0.0.1'})
        for name in ('HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'):
            os.environ.pop(name, None)
        import driver
        import native_route
        self.driver = importlib.reload(driver)
        self.native = importlib.reload(native_route)

    def tearDown(self):
        os.environ.clear()
        os.environ.update(self.saved)
        self.server.shutdown()
        self.tmp.cleanup()

    def calls(self):
        return [json.loads(line) for line in self.log.read_text().splitlines()]

    def test_platform_calls_carry_the_named_key_and_no_login(self):
        evidence = Path(self.tmp.name)
        self.driver.lock_egress('box-1', ['router.tangle.tools'], evidence)
        self.assertEqual(Sandbox.seen, [{'path': '/v1/sandboxes/box-1/egress', 'authorization': 'Bearer fixture-run-account-key',
                                         'policy': {'mode': 'strict', 'allowDomains': ['router.tangle.tools'],
                                                    'includeImplicitDomains': False}}])
        [probe] = self.calls()
        self.assertEqual(probe['args'][:3], ['--json', 'exec', 'box-1'])
        self.assertEqual((probe['key'], probe['profile'], probe['base']),
                         ('fixture-run-account-key', None, f'http://127.0.0.1:{self.server.server_port}'))

    def test_a_seat_cell_is_refused_before_any_platform_call(self):
        with self.assertRaises(self.driver.Refusal):
            self.driver.resolve_seat({'harness': 'claude-code', 'provider': 'anthropic'}, 'opus', 'k', 'never')
        self.assertFalse(self.log.exists())
        os.environ['TANGLE_API_KEY'] = ''
        with self.assertRaises(self.driver.Refusal):
            self.driver.sandbox_key()

    def test_router_cells_present_the_runs_own_secret(self):
        self.assertEqual(self.native.ROUTER_SECRET, 'DISCO_RUN_ROUTER_FIXTURE')
        created = []

        class Created(Exception):
            pass

        def tangle(*args, timeout=600, check=True):
            created.append([str(a) for a in args])
            raise Created()

        d = types.SimpleNamespace(LAYOUTS={}, NAME_PREFIX='board', BOX_CPUS=2, BOX_MEMORY_MB=4096, tangle=tangle,
                                  write=lambda path, doc: Path(path).write_text(json.dumps(doc)),
                                  resolve_seat=self.driver.resolve_seat, Infra=self.driver.Infra, Refusal=self.driver.Refusal)
        plan = {'config': {'id': 'held-out', 'suite': {'id': 'frontier-cs-algorithmic'},
                           'limits': {'wallSeconds': 60, 'calls': 10, 'effort': 'high'}}}
        with self.assertRaises(Created):
            self.native.run_native(d, plan, {'harness': 'codex-router', 'model': 'gpt-6.3-astra', 'revision': 'x'},
                                   Path(self.tmp.name), 'attempt-1', Path(self.tmp.name))
        args = created[0]
        custody = json.loads(args[args.index('--proxy-secret') + 1])
        self.assertEqual(custody['secretRef'], {'kind': 'secret-ref', 'key': 'DISCO_RUN_ROUTER_FIXTURE'})
        self.assertEqual(custody['hosts'], ['router.tangle.tools'])
        self.assertNotIn('--cli-auth', args)
        seat = json.loads((Path(self.tmp.name) / 'seat.json').read_text())
        self.assertEqual((seat['provider'], seat['account']), ('tangle-router', 'DISCO_RUN_ROUTER_FIXTURE'))

    def test_a_binding_for_another_host_is_refused(self):
        for bad in ({**BINDING, 'hosts': ['*']}, {**BINDING, 'hosts': ['router.tangle.tools', 'example.com']},
                    {**BINDING, 'secretRef': {'kind': 'secret-ref', 'key': 'K', 'value': 'v'}},
                    {**BINDING, 'presentation': {'type': 'header'}}):
            with self.assertRaises(ValueError):
                self.native.router_secret({'BOARD_ROUTER_PROXY_SECRET': json.dumps(bad)})
        self.assertEqual(self.native.router_secret({}), 'APPLIED_BOARDS_ROUTER_KEY')


if __name__ == '__main__':
    unittest.main(verbosity=2)
