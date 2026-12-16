"""The "our agent-runtime graph" board setup: one AgentGraph run inside one egress-locked Tangle Sandbox.

driver.run_agent dispatches here for harness 'agent-runtime-graph' and gets back the same dict shape the
single-agent route returns. The graph file (runner/graphs/<setup.graph>.graph.yaml) runs under the box's own
`tangle graph run`, whose embedded Bridge spawns each node's native Claude Code inside a Landlock jail. Every
node therefore shares the box's strict egress (model host only, GitHub unreachable), its working directory and
the board's limits: one wall deadline for the whole graph, the setup's model and effort on every node.

The seat's `claude setup-token` never enters the box: Sandbox proxy custody holds it at the egress proxy and
the box sees a placeholder, which Claude Code sends as its bearer to api.anthropic.com.
"""
import hashlib
import io
import json
import tarfile
import time
from datetime import datetime, timezone
from pathlib import Path

GRAPHS = Path(__file__).resolve().parent / 'graphs'
GRAPH_HOME = '/home/agent/graph'
# The graph's nodes run Claude Code on a subscription seat; the seat route is the single-agent one.
NODE_HARNESS = 'claude-code'
POLL_SECONDS = 20


def iso(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def run_graph(d, plan, setup, task_dir, attempt, evidence):
    """d is the running driver module, so Infra and Refusal stay the classes its main() catches."""
    limits = plan['config']['limits']
    wall = int(limits['wallSeconds'])
    # The sealed setup row names its graph as the first word of its revision ("<graph> sha256:<hex> · ...").
    graph = setup['revision'].split(' ', 1)[0]
    graph_file = GRAPHS / f"{graph}.graph.yaml"
    graph_sha = hashlib.sha256(graph_file.read_bytes()).hexdigest()
    route = {**d.ROUTES[NODE_HARNESS], 'harness': NODE_HARNESS}
    deadline = datetime.fromtimestamp(time.time() + wall + 1800, timezone.utc).isoformat().replace('+00:00', 'Z')
    credential = d.resolve_seat(route, setup['model'], f"board-{plan['config']['id']}-{attempt}", deadline)
    if 'cliAuth' not in credential:
        raise d.Infra('seat resolution returned no subscription credential for the graph nodes')
    secret = credential['cliAuth']['secretEnv']
    custody = {'envName': 'GRAPH_CLAUDE_TOKEN', 'secretRef': {'kind': 'secret-ref', 'key': secret},
               'presentation': {'type': 'bearer'}, 'hosts': ['api.anthropic.com']}
    hosts = list(route['hosts'])
    d.write(evidence / 'seat.json', {'backend': NODE_HARNESS, 'provider': route['provider'],
                                     'account': credential['cliAuth']['account'], 'custody': 'proxy'})
    name = f'{d.NAME_PREFIX}-graph-{attempt}'
    box_id = json.loads(d.tangle(
        'sandbox', 'create', '--name', name, '--backend', NODE_HARNESS,
        '--backend-model', f"{route['provider']}/{setup['model']}", '--reasoning-effort', limits['effort'],
        '--cpu', 2, '--memory', 4096, '--disk', 10, '--lifetime', f'{wall + 1200}s', '--idle-timeout', '30m',
        '--no-in-box-preview', '--timeout', 120000, '--cli-auth', secret, '--proxy-secret', json.dumps(custody),
        '--allow-domain', *hosts, timeout=300).stdout)['id']
    # One box hosts every node of the graph; it is the only agent box this cell uses.
    d.write(evidence / 'agent-box.json', {'id': box_id, 'name': name, 'boxes': [box_id]})
    try:
        d.lock_egress(box_id, hosts, evidence)

        def sh(command, timeout=120, check=True):
            done = d.tangle('exec', '--timeout', timeout * 1000, box_id, '--', 'sh', '-c', command,
                            timeout=timeout + 60, check=check)
            return json.loads(done.stdout) if done.stdout.strip() else {}

        versions = (sh('tangle --version; claude --version').get('stdout') or '').strip().splitlines()
        revision = f"{graph} sha256:{graph_sha} · tangle {versions[0]} · {versions[-1]}"
        if revision != setup['revision']:
            raise d.Refusal(f'graph revision {revision!r} differs from the plan {setup["revision"]!r}')
        sh(f'mkdir -p {d.WORKDIR} {GRAPH_HOME}')
        # Web tools run on the provider's side, outside the egress lock; every Claude Code node in this box reads
        # the user settings deny list, so no node can search or fetch.
        sh('mkdir -p "$HOME/.claude" && printf %s \'{"permissions":{"deny":["WebSearch","WebFetch"]}}\' '
           '> "$HOME/.claude/settings.json"')
        for file in ('statement.txt', 'AGENT.md'):
            d.tangle('fs', 'upload', box_id, task_dir / 'environment' / file, f'{d.WORKDIR}/{file}', timeout=120)
        d.tangle('fs', 'upload', box_id, graph_file, f'{GRAPH_HOME}/graph.yaml', timeout=120)
        # Landlock is the Bridge's filesystem jail here (Docker boxes refuse bwrap's user namespace); the
        # box's Sandbox egress lock is the host-enforced egress Landlock requires.
        runner = '\n'.join([
            '#!/bin/sh', f'cd {d.WORKDIR}', 'now() { python3 -c "import time; print(int(time.time()*1000))"; }',
            f'now > {GRAPH_HOME}/started',
            'CLAUDE_CODE_OAUTH_TOKEN="$GRAPH_CLAUDE_TOKEN" BRIDGE_JAIL_BACKEND=landlock BRIDGE_JAIL_HOST_EGRESS_ENFORCED=1 '
            # The graph's own deadline ends nodes a minute early; timeout is the backstop inside the cap.
            f'timeout -k 15 {wall - 30} tangle --json graph run {GRAPH_HOME}/graph.yaml '
            f"--seat {NODE_HARNESS}/{setup['model']}@{limits['effort']} --param deadlineMs={(wall - 60) * 1000} "
            f'> {GRAPH_HOME}/out.json 2> {GRAPH_HOME}/err.txt',
            f'echo $? > {GRAPH_HOME}/exit.tmp', f'now > {GRAPH_HOME}/ended', f'mv {GRAPH_HOME}/exit.tmp {GRAPH_HOME}/exit', ''])
        (evidence / 'graph-runner.sh').write_text(runner)
        d.tangle('fs', 'upload', box_id, evidence / 'graph-runner.sh', f'{GRAPH_HOME}/run.sh', timeout=120)
        sh(f'setsid nohup sh {GRAPH_HOME}/run.sh > /dev/null 2>&1 < /dev/null &')
        give_up = time.monotonic() + wall + 600
        while True:
            time.sleep(POLL_SECONDS)
            probe = sh(f'cat {GRAPH_HOME}/exit 2>/dev/null || true', check=False)
            if (probe.get('stdout') or '').strip():
                break
            if time.monotonic() > give_up:
                raise d.Infra('graph run passed its wall cap without exiting')
        exit_code = int(probe['stdout'].strip())
        times = sh(f'cat {GRAPH_HOME}/started {GRAPH_HOME}/ended')['stdout'].split()
        started_ms, ended_ms = int(times[0]), int(times[1])
        for file in ('out.json', 'err.txt'):
            d.tangle('fs', 'download', box_id, f'{GRAPH_HOME}/{file}', evidence / f'graph-{file}', timeout=120)
        try:
            out = json.loads((evidence / 'graph-out.json').read_text())
        except json.JSONDecodeError:
            raise d.Infra(f'graph run exit {exit_code} returned no result record') from None
        run_id = out.get('runId') or (out.get('error') or {}).get('runId')
        if not run_id:
            raise d.Infra(f'graph run exit {exit_code} without a run: {json.dumps(out)[:300]}')
        sh(f'tangle --json graph inspect {run_id} > {GRAPH_HOME}/inspect.json && '
           f'tar -czf {GRAPH_HOME}/run.tar.gz -C /home/agent/.tangle/runs {run_id}', timeout=300)
        d.tangle('fs', 'download', box_id, f'{GRAPH_HOME}/inspect.json', evidence / 'graph-inspect.json', timeout=120)
        d.tangle('fs', 'download', box_id, f'{GRAPH_HOME}/run.tar.gz', evidence / 'graph-run.tar.gz', timeout=300)
        pursuit = json.loads((evidence / 'graph-inspect.json').read_text()).get('pursuit') or {}
        nodes = pursuit.get('nodes') or []
        if not nodes:
            raise d.Infra(f'graph run {run_id} exit {exit_code} spawned no node')
        # Tool calls from each node's retained stream (one row per native tool call).
        tool_calls = {}
        with tarfile.open(evidence / 'graph-run.tar.gz', 'r:gz') as bundle:
            for member in bundle.getmembers():
                if member.isfile() and '/streams/' in member.name and member.name.endswith('.jsonl'):
                    rows = io.TextIOWrapper(bundle.extractfile(member), encoding='utf-8', errors='replace')
                    count = 0
                    for line in rows:
                        try:
                            count += json.loads(line).get('event', {}).get('kind') == 'tool_call'
                        except (ValueError, AttributeError):
                            pass
                    tool_calls[member.name.rsplit('/', 1)[-1]] = count
        rows, tokens, models = [], {'input': 0, 'cacheRead': 0, 'cacheWrite': 0, 'output': 0}, set()
        for node in nodes:
            usage = node.get('usage') or {}
            models.update((node.get('providerModel') or {}).get('models') or [])
            for key, source in (('input', 'freshInput'), ('cacheRead', 'cacheRead'), ('cacheWrite', 'cacheWrite'),
                                ('output', 'output')):
                tokens[key] += int(usage.get(source) or 0)
            rows.append({'id': node.get('id'), 'label': node.get('label'), 'status': node.get('status'),
                         'model': node.get('model'), 'usage': usage, 'settledAt': node.get('settledAt')})
        calls = sum(tool_calls.values()) + len(nodes)
        d.write(evidence / 'agent-turn.json', {
            'runId': run_id, 'status': out.get('status'), 'exit': exit_code, 'graphDigest': out.get('graphDigest'),
            'sourceDigest': out.get('sourceDigest'), 'graphFileSha256': graph_sha, 'result': out.get('text'),
            'nodes': rows, 'toolCallsByStream': tool_calls,
            'tokensKnown': all((n.get('usage') or {}).get('tokensKnown') for n in nodes),
            'targets': ((pursuit.get('runs') or [{}])[0]).get('targets')})
        # A node lost to the provider (graph-probe a1: a retained-session fault ended the run before the
        # solver's revision) is a harness failure, not the setup's outcome: the grid re-runs the cell.
        failure = (out.get('error') or {}).get('runtimeFailure') or {}
        if exit_code != 0 and failure.get('owner') == 'provider':
            raise d.Infra(f"graph run {run_id} lost a node to the provider: {failure.get('code')}")
        candidate = evidence / 'candidate'
        pulled = d.tangle('fs', 'download', box_id, f'{d.WORKDIR}/solution.cpp', candidate, timeout=120, check=False)
        if pulled.returncode != 0 or not candidate.exists():
            sh(f'test -d {d.WORKDIR}')
            candidate.unlink(missing_ok=True)
            candidate.write_bytes(b'')
        agent_ms = ended_ms - started_ms
        submission = 'submitted' if candidate.read_bytes().strip() else (
            'declined' if exit_code == 0 and agent_ms < wall * 1000 else 'no-submission')
        d.write(evidence / 'submission.json', {'submission': submission, 'turnStatus': out.get('status'),
                                               'response': str(out.get('text') or '')[-2000:]})
        return {
            'sandboxId': box_id, 'servedModel': ','.join(sorted(models)), 'harnessRevision': revision,
            'startedAt': iso(started_ms), 'endedAt': iso(ended_ms), 'agentWallMs': max(1, agent_ms),
            'calls': calls, 'tokens': tokens,
        }
    finally:
        d.tangle('sandbox', 'delete', '--force', box_id, timeout=180, check=False)
