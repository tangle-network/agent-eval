"""Single-agent cells that run the harness's own CLI inside the egress-locked box.

The Sandbox agent API returns no usage for a turn it stops at the wall cap (agent-container#27132), so a capped
cell's tokens would be invisible. Here the box runs the harness CLI itself with its JSON event stream on disk:
every model message's usage is written as it happens, so a cell cut at the cap is graded as it stands and still
priced. This is how Harbor counts tokens too, from the harness's own transcript.

The seat's subscription token never enters the box: Sandbox proxy custody presents it at the model host and the
box sees a placeholder.
"""
import json
import time
from datetime import datetime, timezone

HOME = '/home/agent/cell'
POLL_SECONDS = 15
NATIVE = ' · native stream-json'

# Per harness: the custody env name the CLI reads, the hosts it presents the token to, the version command, and
# the command that runs one task with its event stream on stdout. {model}, {effort}, {wall} are filled per cell.
HARNESSES = {
    'claude-code': {
        'env': 'CLAUDE_CODE_OAUTH_TOKEN', 'custody_hosts': ['api.anthropic.com'], 'version': 'claude --version',
        'run': ('claude -p "$(cat {home}/instruction.md)" --output-format stream-json --verbose '
                '--model {model} --effort {effort} --dangerously-skip-permissions'),
    },
}


def iso(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def claude_stream(text):
    """Usage, tool calls and models from Claude Code stream-json, complete or cut at any line."""
    messages, tools, models, result, thinking, seat = {}, set(), set(), None, 0, []
    for line in text.splitlines():
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue  # a line cut by the wall cap
        if event.get('type') == 'system' and event.get('subtype') == 'thinking_tokens':
            # The in-flight message's running estimate; it resets when that message lands with real usage.
            thinking = int(event.get('estimated_tokens') or 0)
        elif event.get('type') == 'rate_limit_event':
            window = ((event.get('rate_limit_info') or {}).get('unifiedWindows') or {}).get('seven_day') or {}
            if 'utilization' in window:
                seat.append(window['utilization'])
        if event.get('type') == 'assistant':
            thinking = 0
            message = event.get('message') or {}
            # One event per content block; each repeats its message's usage, so keep one per message id.
            if message.get('id') and isinstance(message.get('usage'), dict):
                messages[message['id']] = message['usage']
            if message.get('model'):
                models.add(message['model'])
            tools.update(block.get('id') for block in message.get('content') or [] if block.get('type') == 'tool_use')
        elif event.get('type') == 'result':
            result = event
    total = {'input': 0, 'cacheRead': 0, 'cacheWrite': 0, 'output': 0}
    for usage in messages.values():
        total['input'] += int(usage.get('input_tokens') or 0)
        total['cacheRead'] += int(usage.get('cache_read_input_tokens') or 0)
        total['cacheWrite'] += int(usage.get('cache_creation_input_tokens') or 0)
        total['output'] += int(usage.get('output_tokens') or 0)
    # A message cut by the wall cap never reports usage; its streamed thinking estimate is the best measure of
    # the output it was billed for, counted in output and named here.
    total['output'] += thinking
    return {'tokens': total, 'inFlightOutputEstimate': thinking, 'seatWeekUtilization': seat, 'messages': len(messages), 'toolCalls': len(tools), 'models': sorted(models),
            'finished': result is not None, 'resultSubtype': (result or {}).get('subtype'),
            'response': str((result or {}).get('result') or '')[-2000:]}


PARSERS = {'claude-code': claude_stream}


def run_native(d, plan, setup, task_dir, attempt, evidence):
    """d is the running driver module, so Infra and Refusal stay the classes its main() catches."""
    limits = plan['config']['limits']
    wall = int(limits['wallSeconds'])
    harness = HARNESSES[setup['harness']]
    route = {**d.ROUTES[setup['harness']], 'harness': setup['harness']}
    deadline = datetime.fromtimestamp(time.time() + wall + 1800, timezone.utc).isoformat().replace('+00:00', 'Z')
    credential = d.resolve_seat(route, setup['model'], f"board-{plan['config']['id']}-{attempt}", deadline)
    if 'cliAuth' not in credential:
        raise d.Infra('seat resolution returned no subscription credential')
    secret = credential['cliAuth']['secretEnv']
    custody = {'envName': harness['env'], 'secretRef': {'kind': 'secret-ref', 'key': secret},
               'presentation': {'type': 'bearer'}, 'hosts': harness['custody_hosts']}
    hosts = list(route['hosts'])
    d.write(evidence / 'seat.json', {'backend': setup['harness'], 'provider': route['provider'],
                                     'account': credential['cliAuth']['account'], 'custody': 'proxy'})
    name = f'board-agent-{attempt}'
    box_id = json.loads(d.tangle(
        'sandbox', 'create', '--name', name, '--backend', route.get('backend', setup['harness']),
        '--backend-model', f"{route['provider']}/{setup['model']}", '--reasoning-effort', limits['effort'],
        '--cpu', 2, '--memory', 4096, '--disk', 10, '--lifetime', f'{wall + 1200}s', '--idle-timeout', '30m',
        '--no-in-box-preview', '--timeout', 120000, '--cli-auth', secret, '--proxy-secret', json.dumps(custody),
        '--allow-domain', *hosts, timeout=300).stdout)['id']
    d.write(evidence / 'agent-box.json', {'id': box_id, 'name': name})
    try:
        d.lock_egress(box_id, hosts, evidence)

        def sh(command, timeout=120, check=True):
            done = d.tangle('exec', '--timeout', timeout * 1000, box_id, '--', 'sh', '-c', command,
                            timeout=timeout + 60, check=check)
            return json.loads(done.stdout) if done.stdout.strip() else {}

        version = (sh(harness['version']).get('stdout') or '').strip()
        revision = version + NATIVE
        if revision != setup['revision']:
            raise d.Refusal(f'harness revision {revision!r} differs from the plan {setup["revision"]!r}')
        sh(f'mkdir -p {d.WORKDIR} {HOME}')
        for file in ('statement.txt', 'AGENT.md'):
            d.tangle('fs', 'upload', box_id, task_dir / 'environment' / file, f'{d.WORKDIR}/{file}', timeout=120)
        d.tangle('fs', 'upload', box_id, task_dir / 'instruction.md', f'{HOME}/instruction.md', timeout=120)
        command = harness['run'].format(home=HOME, model=setup['model'], effort=limits['effort'], wall=wall)
        # The wall cap is the agent's budget: GNU timeout stops the CLI (TERM 30 s before the cap, KILL 15 s
        # later, so the measured wall stays inside it), and the stream on disk keeps every message's usage.
        runner = '\n'.join([
            '#!/bin/sh', f'cd {d.WORKDIR}', 'now() { python3 -c "import time; print(int(time.time()*1000))"; }',
            f'now > {HOME}/started',
            f'timeout -k 15 {wall - 30} {command} > {HOME}/stream.jsonl 2> {HOME}/stderr.txt < /dev/null',
            f'echo $? > {HOME}/exit.tmp', f'now > {HOME}/ended', f'mv {HOME}/exit.tmp {HOME}/exit', ''])
        (evidence / 'agent-runner.sh').write_text(runner)
        d.tangle('fs', 'upload', box_id, evidence / 'agent-runner.sh', f'{HOME}/run.sh', timeout=120)
        sh(f'setsid nohup sh {HOME}/run.sh > /dev/null 2>&1 < /dev/null &')
        give_up = time.monotonic() + wall + 300
        while True:
            time.sleep(POLL_SECONDS)
            probe = sh(f'cat {HOME}/exit 2>/dev/null || true', check=False)
            if (probe.get('stdout') or '').strip():
                break
            if time.monotonic() > give_up:
                raise d.Infra('harness passed its wall cap without exiting')
        exit_code = int(probe['stdout'].strip())
        times = sh(f'cat {HOME}/started {HOME}/ended')['stdout'].split()
        started_ms, ended_ms = int(times[0]), int(times[1])
        for file in ('stream.jsonl', 'stderr.txt'):
            d.tangle('fs', 'download', box_id, f'{HOME}/{file}', evidence / f'agent-{file}', timeout=300)
        parsed = PARSERS[setup['harness']]((evidence / 'agent-stream.jsonl').read_text(errors='replace'))
        capped = exit_code in (124, 137)
        d.write(evidence / 'agent-turn.json', {'exit': exit_code, 'capped': capped, **{
            k: parsed[k] for k in ('tokens', 'inFlightOutputEstimate', 'seatWeekUtilization', 'messages', 'toolCalls', 'models', 'finished', 'resultSubtype')}})
        if not parsed['messages']:
            # No model message at all is a harness or seat fault, never the setup's outcome.
            raise d.Infra(f'harness exit {exit_code} with no model message: '
                          + (evidence / 'agent-stderr.txt').read_text(errors='replace')[-300:])
        if not capped and not parsed['finished']:
            raise d.Infra(f'harness exit {exit_code} before its result event')
        candidate = evidence / 'candidate'
        pulled = d.tangle('fs', 'download', box_id, f'{d.WORKDIR}/solution.cpp', candidate, timeout=120, check=False)
        if pulled.returncode != 0 or not candidate.exists():
            sh(f'test -d {d.WORKDIR}')
            candidate.unlink(missing_ok=True)
            candidate.write_bytes(b'')
        # Upstream scores a run without a submission as zero: an agent that ended its own turn without a
        # solution declined; one stopped at the wall cap ran out of time.
        submission = 'submitted' if candidate.read_bytes().strip() else (
            'no-submission' if capped else 'declined')
        d.write(evidence / 'submission.json', {'submission': submission, 'capped': capped,
                                               'response': parsed['response']})
        return {
            'sandboxId': box_id, 'servedModel': ','.join(parsed['models']), 'harnessRevision': revision,
            'startedAt': iso(started_ms), 'endedAt': iso(ended_ms), 'agentWallMs': max(1, ended_ms - started_ms),
            'calls': parsed['toolCalls'] + 1, 'tokens': parsed['tokens'],
        }
    finally:
        d.tangle('sandbox', 'delete', '--force', box_id, timeout=180, check=False)
