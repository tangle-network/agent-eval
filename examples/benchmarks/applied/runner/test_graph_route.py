"""graph_route.run_graph at the tangle CLI boundary: every `tangle` call the route makes is answered by a fake
platform, so the test reads exactly what a real box would be created with and run.

Run: python3 -I examples/benchmarks/applied/runner/test_graph_route.py
"""
import hashlib
import io
import json
import sys
import tarfile
import tempfile
import types
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import graph_route  # noqa: E402


class Infra(Exception):
    pass


class Refusal(Exception):
    pass


def fake_driver(versions, models, refusals=None, out=None, stall=None, ca='/run/sidecar-agent-ca-x/ca.pem', inspect=None):
    """A driver module whose platform calls are recorded and answered like a box that runs a two-node graph."""
    calls, uploads = [], {}
    run_out = out or {'runId': 'run-1', 'status': 'completed', 'text': 'reviewed'}

    def tangle(*args, timeout=600, check=True):
        args = [str(a) for a in args]
        calls.append(args)
        out = ''
        if args[:2] == ['sandbox', 'create']:
            out = json.dumps({'id': 'box-1'})
        elif args[0] == 'exec':
            command = args[-1]
            if '"refusals"' in command:
                out = json.dumps({'stdout': json.dumps({'httpsProxy': True, 'envNames': ['HTTPS_PROXY'], 'caTrust': {},
                                                        'caFile': ca,
                                                        'refusals': refusals or {'127.0.0.1': 403, 'localhost': 403}})})
            elif '--version' in command:
                out = json.dumps({'stdout': versions})
            elif '"streamed"' in command:
                out = json.dumps({'stdout': json.dumps(stall or {'streamed': 120, 'error': ''})})
            elif command.endswith('/exit 2>/dev/null || true') and stall:
                out = json.dumps({'stdout': ''})
            elif command.endswith('/exit 2>/dev/null || true'):
                out = json.dumps({'stdout': '1\n' if 'error' in run_out else '0\n'})
            elif '/started' in command and '/ended' in command:
                out = json.dumps({'stdout': '1000\n61000\n'})
            else:
                out = json.dumps({'stdout': '', 'command': command})
        elif args[:2] == ['fs', 'upload']:
            uploads[args[-1]] = Path(args[-2]).read_bytes() if Path(args[-2]).is_file() else b''
        elif args[:2] == ['fs', 'download']:
            target, remote = Path(args[-1]), args[-2]
            if remote.endswith('/out.json'):
                target.write_text(json.dumps(run_out))
            elif remote.endswith('/inspect.json') and inspect:
                target.write_text(json.dumps(inspect))
            elif remote.endswith('/inspect.json'):
                used = 'error' not in run_out
                nodes = [{'id': n, 'label': n, 'status': 'settled' if used else 'failed', 'model': models[0],
                          'providerModel': {'models': models if used else []},
                          'usage': {'freshInput': 10, 'cacheRead': 5, 'cacheWrite': 0, 'output': 7, 'tokensKnown': True}
                          if used else {}}
                         for n in ('solver', 'reviewer')]
                target.write_text(json.dumps({'pursuit': {'nodes': nodes, 'runs': [{'targets': {}}]}}))
            elif remote.endswith('/run.tar.gz'):
                stream = b'{"event":{"kind":"tool_call"}}\n'
                with tarfile.open(target, 'w:gz') as bundle:
                    info = tarfile.TarInfo('run-1/streams/solver.jsonl')
                    info.size = len(stream)
                    bundle.addfile(info, io.BytesIO(stream))
            elif remote.endswith('/solution.cpp'):
                target.write_text('int main() { return 0; }\n')
            else:
                target.write_text('')
        return types.SimpleNamespace(stdout=out, stderr='', returncode=0)

    def write(path, document):
        Path(path).write_text(json.dumps(document))

    d = types.SimpleNamespace(
        Infra=Infra, Refusal=Refusal, LAYOUTS={}, WORKDIR='/home/agent/work', NAME_PREFIX='board',
        ROUTES={'claude-code': {'provider': 'anthropic', 'hosts': ['api.anthropic.com', 'claude.ai']}},
        NATIVE_ROUTE_SHA256=hashlib.sha256((HERE / 'native_route.py').read_bytes()).hexdigest(),
        tangle=tangle, write=write, lock_egress=lambda *a, **k: None, check_box=lambda *a, **k: None,
        record_box_end=lambda *a, **k: None,
        resolve_seat=lambda route, model, key, deadline: {
            'cliAuth': {'secretEnv': 'SEAT_SECRET_NAME', 'account': 'seat@example'}})
    return d, calls, uploads


def plan(model):
    return {'config': {'id': 'proof', 'suite': {'id': 'frontier-cs-algorithmic'},
                       'limits': {'wallSeconds': 1800, 'effort': 'high', 'calls': 2000}}}


def graph_sha(name):
    return hashlib.sha256((graph_route.GRAPHS / f'{name}.graph.yaml').read_bytes()).hexdigest()


class GraphRoute(unittest.TestCase):
    def run_graph(self, setup, versions, models, **fake):
        d, calls, uploads = fake_driver(versions, models, **fake)
        with tempfile.TemporaryDirectory() as tmp:
            task_dir, evidence = Path(tmp, 'task'), Path(tmp, 'evidence')
            (task_dir / 'environment').mkdir(parents=True)
            evidence.mkdir()
            for name in ('statement.txt', 'AGENT.md'):
                (task_dir / 'environment' / name).write_text(name)
            result = graph_route.run_graph(d, plan(setup['model']), setup, task_dir, 'a1', evidence)
            seat = json.loads((evidence / 'seat.json').read_text())
            runner = (evidence / 'graph-runner.sh').read_text()
        return result, calls, runner, seat

    def test_two_codex_nodes_run_on_the_router_with_a_custody_placeholder(self):
        setup = {'id': 'graph-codex', 'harness': 'agent-runtime-graph', 'model': 'gpt-6.3-astra',
                 'revision': f"solve-review-codex sha256:{graph_sha('solve-review-codex')} · tangle 0.23.550 · "
                             'codex-cli 0.169.0 · router'}
        result, calls, runner, seat = self.run_graph(setup, '0.23.550\ncodex-cli 0.169.0\n',
                                                     ['openai/gpt-6.3-astra'])
        create = next(c for c in calls if c[:2] == ['sandbox', 'create'])
        custody = json.loads(create[create.index('--proxy-secret') + 1])
        self.assertEqual(custody, {'envName': 'BOARD_ROUTER_KEY',
                                   'secretRef': {'kind': 'secret-ref', 'key': 'APPLIED_BOARDS_ROUTER_KEY'},
                                   'presentation': {'type': 'bearer'}, 'hosts': ['router.tangle.tools']})
        self.assertEqual(create[create.index('--allow-domain') + 1:], ['router.tangle.tools'])
        # No seat, no platform backend, no credential flag: the key reaches the box only by proxy custody.
        for flag in ('--cli-auth', '--backend', '--backend-model'):
            self.assertNotIn(flag, create)
        self.assertEqual(seat, {'backend': 'codex', 'provider': 'tangle-router',
                                'account': 'APPLIED_BOARDS_ROUTER_KEY', 'custody': 'proxy'})
        self.assertIn('TANGLE_API_KEY="$BOARD_ROUTER_KEY" ', runner)
        self.assertIn('CODEX_TANGLE_ROUTER_URL=https://router.tangle.tools/v1 ', runner)
        self.assertIn('BRIDGE_SUBSCRIPTIONS_ONLY=0 ', runner)
        self.assertIn('BRIDGE_JAIL_OUTER_PROXY_ENFORCED=1 ', runner)
        self.assertIn('CODEX_CA_CERTIFICATE=/run/sidecar-agent-ca-x/ca.pem BRIDGE_JAIL_RO_PATHS=/run/sidecar-agent-ca-x/ca.pem ', runner)
        self.assertIn('--seat codex/openai/gpt-6.3-astra@high ', runner)
        self.assertNotIn('CLAUDE_CODE_OAUTH_TOKEN', runner)
        config = next(c[-1] for c in calls if c[0] == 'exec' and '/codex/config.toml' in c[-1])
        self.assertIn('[agents]\nenabled = false', config)
        self.assertIn('web_search = "disabled"', config)
        self.assertEqual(result['harnessRevision'], setup['revision'])
        self.assertEqual(result['servedModel'], 'gpt-6.3-astra')
        self.assertEqual(result['billing'], 'router')
        self.assertEqual(result['tokens'], {'input': 20, 'cacheRead': 10, 'cacheWrite': 0, 'output': 14})

    def test_claude_graph_keeps_its_seat_route_and_revision(self):
        setup = {'id': 'graph-opus', 'harness': 'agent-runtime-graph', 'model': 'claude-opus-5-5',
                 'revision': f"solve-stress-revise sha256:{graph_sha('solve-stress-revise')} · tangle 0.23.550 · "
                             '2.1.332 (Claude Code)'}
        result, calls, runner, seat = self.run_graph(setup, '0.23.550\n2.1.332 (Claude Code)\n', ['claude-opus-5-5'])
        create = next(c for c in calls if c[:2] == ['sandbox', 'create'])
        self.assertEqual(create[create.index('--cli-auth') + 1], 'SEAT_SECRET_NAME')
        self.assertEqual(create[create.index('--backend') + 1], 'claude-code')
        self.assertEqual(json.loads(create[create.index('--proxy-secret') + 1])['envName'], 'GRAPH_CLAUDE_TOKEN')
        self.assertIn('CLAUDE_CODE_OAUTH_TOKEN="$GRAPH_CLAUDE_TOKEN" BRIDGE_JAIL_BACKEND=landlock ', runner)
        self.assertIn('--seat claude-code/claude-opus-5-5@high ', runner)
        self.assertNotIn('TANGLE_API_KEY', runner)
        self.assertEqual(seat['backend'], 'claude-code')
        self.assertEqual(result['harnessRevision'], setup['revision'])
        self.assertEqual(result['billing'], 'subscription')

    def test_codex_revision_differs_from_the_plan_before_any_node_starts(self):
        setup = {'id': 'graph-codex', 'harness': 'agent-runtime-graph', 'model': 'gpt-6.3-astra',
                 'revision': f"solve-review-codex sha256:{'0' * 64} · tangle 0.23.550 · codex-cli 0.169.0 · router"}
        with self.assertRaises(Refusal):
            self.run_graph(setup, '0.23.550\ncodex-cli 0.169.0\n', ['openai/gpt-6.3-astra'])

    CODEX = {'id': 'graph-codex', 'harness': 'agent-runtime-graph', 'model': 'gpt-6.3-astra',
             'revision': f"solve-review-codex sha256:{graph_sha('solve-review-codex')} · tangle 0.23.550 · "
                         'codex-cli 0.169.0 · router'}

    def test_a_custody_proxy_that_does_not_refuse_private_destinations_stops_the_cell(self):
        with self.assertRaises(Refusal):
            self.run_graph(self.CODEX, '0.23.550\ncodex-cli 0.169.0\n', ['openai/gpt-6.3-astra'],
                           refusals={'127.0.0.1': 200, 'localhost': 403})

    def test_a_node_lost_to_the_platform_is_infrastructure_not_a_graded_zero(self):
        # The 17 Dec proof's graph-out.json shape: the Bridge refused the jailed spawn.
        failed = {'ok': False, 'error': {'code': 'GRAPH_RUN_FAILED', 'runId': 'run-1', 'subject': {'node': 'solver'},
                                         'runtimeFailure': {'code': 'transport', 'owner': 'platform',
                                                            'cause': 'cli-bridge 500: host HTTPS_PROXY requires ...'}}}
        with self.assertRaisesRegex(Infra, 'lost a node to the platform'):
            self.run_graph(self.CODEX, '0.23.550\ncodex-cli 0.169.0\n', ['openai/gpt-6.3-astra'], out=failed)
        failed['error'].pop('runtimeFailure')
        with self.assertRaisesRegex(Infra, 'no model usage'):
            self.run_graph(self.CODEX, '0.23.550\ncodex-cli 0.169.0\n', ['openai/gpt-6.3-astra'], out=failed)

    def test_a_ca_under_home_is_copied_out_of_the_hidden_home_tree(self):
        result, calls, runner, seat = self.run_graph(self.CODEX, '0.23.550\ncodex-cli 0.169.0\n', ['openai/gpt-6.3-astra'],
                                                     ca='/home/agent/.ca/proxy.pem')
        self.assertIn('CODEX_CA_CERTIFICATE=/tmp/board-graph-proxy-ca.pem BRIDGE_JAIL_RO_PATHS=/tmp/board-graph-proxy-ca.pem ', runner)
        self.assertTrue(any(c[0] == 'exec' and c[-1].startswith("cp /home/agent/.ca/proxy.pem /tmp/") for c in calls))

    def test_nodes_that_make_no_model_call_end_as_infrastructure_early(self):
        old = graph_route.STALL_SECONDS, graph_route.POLL_SECONDS
        graph_route.STALL_SECONDS, graph_route.POLL_SECONDS = 0, 0
        try:
            stall = {'streamed': 0, 'error': '{"method":"error","params":{"error":{"message":"Reconnecting... waiting for network"}}}'}
            with self.assertRaisesRegex(Infra, 'no model call.*Reconnecting'):
                self.run_graph(self.CODEX, '0.23.550\ncodex-cli 0.169.0\n', ['openai/gpt-6.3-astra'], stall=stall)
        finally:
            graph_route.STALL_SECONDS, graph_route.POLL_SECONDS = old

    def test_restore_skips_a_receipt_grid_would_refuse(self):
        import ledger
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            good = {'status': 'graded', 'servedModel': 'gpt-6.3-astra', 'harnessRevision': 'r',
                    'tokens': {'input': 1, 'cacheRead': 0, 'cacheWrite': 0, 'output': 2}}
            (home / 'receipt.json').write_text(json.dumps(good))
            self.assertTrue(ledger.admissible(home))
            (home / 'receipt.json').write_text(json.dumps({**good, 'servedModel': '',
                                                          'tokens': {'input': 0, 'cacheRead': 0, 'cacheWrite': 0, 'output': 0}}))
            self.assertFalse(ledger.admissible(home))
            (home / 'receipt.json').unlink()
            self.assertFalse(ledger.admissible(home))

    def test_the_proof_runs_codex_graph_grades_from_its_recorded_usage(self):
        # Proof 17 Dec run e7e233dc: exit 0, status winner, usage on every node, no provider-reported model.
        inspect = json.loads((HERE / 'fixtures' / 'codex-graph-inspect-e7e233dc.json').read_text())
        out = {'runId': 'e7e233dc-36e9-440c-a4b9-20c263e90f51', 'status': 'winner', 'text': 'reviewed'}
        result, calls, runner, seat = self.run_graph(self.CODEX, '0.23.550\ncodex-cli 0.169.0\n', [], inspect=inspect, out=out)
        self.assertEqual(result['servedModel'], 'gpt-6.3-astra')
        self.assertEqual(result['tokens'], {'input': 360, 'cacheRead': 2389877, 'cacheWrite': 101914, 'output': 30270})
        self.assertEqual(result['billing'], 'router')
        # Spend alone (no usage block) counts the same.
        for node in inspect['pursuit']['nodes']:
            node.pop('usage')
        result, *_ = self.run_graph(self.CODEX, '0.23.550\ncodex-cli 0.169.0\n', [], inspect=inspect, out=out)
        self.assertEqual(result['tokens']['output'], 30270)

    def test_a_plan_pins_the_tangle_release_and_the_receipt_keeps_the_served_build(self):
        result, *_ = self.run_graph(self.CODEX, '0.23.550-src.beffa72f2604\ncodex-cli 0.169.0\n', ['openai/gpt-6.3-astra'])
        self.assertEqual(result['harnessRevision'], self.CODEX['revision'])
        self.assertEqual(result['servedBuild'], {'tangle': '0.23.550-src.beffa72f2604', 'codex': 'codex-cli 0.169.0'})
        # A plan sealed with a build before release pinning pins that build's release.
        sealed = {**self.CODEX, 'revision': self.CODEX['revision'].replace('tangle 0.23.550', 'tangle 0.23.550-src.480b6a4f5a82')}
        result, *_ = self.run_graph(sealed, '0.23.550-src.beffa72f2604\ncodex-cli 0.169.0\n', ['openai/gpt-6.3-astra'])
        self.assertEqual(result['harnessRevision'], sealed['revision'])

    def test_a_box_outside_the_pinned_release_is_infrastructure(self):
        for versions in ('0.23.551\ncodex-cli 0.169.0\n', '0.23.551-src.beffa72f2604\ncodex-cli 0.169.0\n',
                         '0.23.550-src.beffa72f2604\ncodex-cli 0.170.0\n'):
            with self.assertRaisesRegex(Infra, 'outside the plan'):
                self.run_graph(self.CODEX, versions, ['openai/gpt-6.3-astra'])

    def test_codex_setups_state_their_agent_mode(self):
        import native_route
        fields = {'home': '/h', 'model': 'gpt-6.3-astra', 'effort': 'high', 'wall': 1800}
        plain = native_route.HARNESSES['codex-router']['prepare'](fields)
        subagents = native_route.HARNESSES['codex-router-subagents']['prepare'](fields)
        self.assertIn('[agents]\nenabled = false', plain)
        self.assertIn('[agents]\nenabled = true', subagents)
        for config in (plain, subagents):
            self.assertIn('base_url = "https://router.tangle.tools/v1"', config)
            self.assertIn('env_key = "BOARD_ROUTER_KEY"', config)
        self.assertEqual(native_route.HARNESSES['codex-router-subagents']['tag'], ' · subagents')
        self.assertIs(native_route.PARSERS['codex-router-subagents'], native_route.codex_rollout)
        setup = json.loads((HERE.parent / 'configs' / 'frontier-codex-subagents-proof.json').read_text())['setups'][0]
        self.assertTrue(setup['revision'].endswith(native_route.NATIVE + ' · router · subagents'))

    def test_node_harness_declarations(self):
        with tempfile.TemporaryDirectory() as tmp:
            graph = Path(tmp, 'g.graph.yaml')
            graph.write_text('nodes:\n  - id: a\n    profile:\n      name: a\n')
            self.assertEqual(graph_route.node_harness(graph), 'claude-code')
            graph.write_text('nodes:\n  - id: a\n    profile:\n      harness: codex\n')
            self.assertEqual(graph_route.node_harness(graph), 'codex')
            for bad in ('harness: codex\n      harness: claude-code\n', 'harness: opencode\n'):
                graph.write_text(f'nodes:\n  - id: a\n    profile:\n      {bad}')
                with self.assertRaises(ValueError):
                    graph_route.node_harness(graph)
        self.assertEqual(graph_route.node_harness(graph_route.GRAPHS / 'design-check-revise.graph.yaml'), 'claude-code')
        self.assertEqual(graph_route.node_harness(graph_route.GRAPHS / 'solve-review-codex.graph.yaml'), 'codex')

    def test_driver_pins_these_route_bytes(self):
        driver = (HERE / 'driver.py').read_text()
        for name in ('graph', 'native'):
            digest = hashlib.sha256((HERE / f'{name}_route.py').read_bytes()).hexdigest()
            self.assertIn(f"{name.upper()}_ROUTE_SHA256 = '{digest}'", driver)
        self.assertIn(f"LEDGER_SHA256 = '{hashlib.sha256((HERE / 'ledger.py').read_bytes()).hexdigest()}'", driver)


if __name__ == '__main__':
    unittest.main(verbosity=2)
