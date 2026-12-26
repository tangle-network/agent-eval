#!/usr/bin/env python3
"""Run one board cell: a subscription seat's agent in its own Tangle Sandbox, then the suite's grader
in a fresh checker Sandbox. grid.ts calls it as `driver.py <request.json> <attempt dir>`.

Exit 0: graded; candidate, grade.json and receipt.json are in the attempt directory.
Exit 75: infrastructure failure; grid.ts retries the cell in a new attempt.
Exit 76: seat quota or policy refusal; the wave stops and nothing is retried.
Any other exit: driver fault; the wave stops.

Never prints a credential: seat resolution returns secret names, and the Sandbox key is read from the
tangle CLI's stored login (TANGLE_PROFILE) inside each tangle call, or, with BOARD_SANDBOX_KEY_ENV set, from the
variable it names (a Discovery play check's TANGLE_API_KEY: the run's own account, which owns every box the check
creates). A keyed driver holds no host login and no seat, so it runs Router-paid cells only.
"""
import hashlib
import json
import os
import subprocess
import sys
import tarfile
import time
import tomllib
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timezone
from pathlib import Path

PROFILE = os.environ.get('BOARD_TANGLE_PROFILE', 'braid-prod')
# The variable holding the Sandbox key of the account that owns the boxes, instead of the host login above.
KEY_ENV = os.environ.get('BOARD_SANDBOX_KEY_ENV')
# Sandbox names start with this, so another lane's boxes (climb-*) are told apart from the board's.
NAME_PREFIX = os.environ.get('BOARD_SANDBOX_PREFIX', 'board')
SANDBOX_URL = os.environ.get('BOARD_SANDBOX_URL') or 'https://sandbox.tangle.tools'
WORKDIR = '/home/agent/work'
# Seat routes and the sign-in hosts a strict-egress box needs (disco config/seats.json).
ROUTES = {
    'claude-code': {'provider': 'anthropic', 'hosts': ['api.anthropic.com', 'claude.ai', 'console.anthropic.com'],
                    'version': 'claude --version'},
    'codex': {'provider': 'openai', 'hosts': ['chatgpt.com', 'auth.openai.com'], 'version': 'codex --version'},
    'opencode-glm': {'backend': 'opencode', 'provider': 'zai-coding-plan', 'hosts': [], 'version': 'opencode --version'},
    'opencode-kimi': {'backend': 'opencode', 'provider': 'kimi-code-plan-cn', 'hosts': [], 'version': 'opencode --version'},
}


class Infra(Exception):
    """Retryable: the platform, not the setup or the candidate, failed."""


class Refusal(Exception):
    """Not retryable: quota, policy or a setup that differs from the sealed plan."""


def now():
    return datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def sha(path):
    return 'sha256:' + hashlib.sha256(Path(path).read_bytes()).hexdigest()


def sandbox_key():
    """The Sandbox key every platform call uses: the named variable's when keyed, else the host login's."""
    if KEY_ENV:
        key = os.environ.get(KEY_ENV, '')
        if not key:
            raise Refusal(f'BOARD_SANDBOX_KEY_ENV names {KEY_ENV}, which holds no Sandbox key')
        return key
    return json.loads((Path.home() / '.tangle/credentials.json').read_text())[PROFILE]


def retryable_create(done):
    """A failed create the platform marks retryable (its error catalog's retry class, e.g. HOST_CLEANUP_UNCONFIRMED:
    "Retry; the platform reconciles the earlier attempt first"). The CLI prints that as "retryable": true."""
    try:
        return bool(json.loads(done.stdout).get('error', {}).get('retryable'))
    except (ValueError, AttributeError):
        return False


CREATE_RETRIES, CREATE_RETRY_SECONDS = 3, 60


def tangle(*args, timeout=600, check=True):
    env = {**os.environ}
    if KEY_ENV:
        env.pop('TANGLE_PROFILE', None)
        env['TANGLE_API_KEY'] = sandbox_key()
        env['TANGLE_BASE_URL'] = SANDBOX_URL
    else:
        env['TANGLE_PROFILE'] = PROFILE
        env.pop('TANGLE_API_KEY', None)
    # A create the platform marks retryable is repeated up to three times, 60 s apart, before it counts as a failure,
    # so the same-create-error stop in main() fires only once the platform's own retry advice is used up (lead
    # a7c383dd, 17 Dec: braid rf-002/rf-003 stopped the hardware board on HOST_CLEANUP_UNCONFIRMED, a 500 retry).
    for retry in range(CREATE_RETRIES + 1):
        try:
            done = subprocess.run(['tangle', '--json', *map(str, args)], capture_output=True, text=True,
                                  timeout=timeout, env=env)
        except subprocess.TimeoutExpired:
            raise Infra(f'tangle {args[0]} {args[1] if len(args) > 1 else ""} timed out') from None
        if done.returncode == 0 or args[:2] != ('sandbox', 'create') or retry == CREATE_RETRIES or not retryable_create(done):
            break
        print(f'retryable create failure, retry {retry + 1} of {CREATE_RETRIES} in {CREATE_RETRY_SECONDS} s: '
              f'{done.stdout.strip()[-200:]}', file=sys.stderr)
        time.sleep(CREATE_RETRY_SECONDS)
    if check and done.returncode != 0:
        # The CLI's JSON error is on stdout; stderr mostly carries its login notice.
        detail = ' '.join(part.strip()[-300:] for part in (done.stdout, done.stderr) if part.strip())
        raise Infra(f'tangle {args[0]} {args[1] if len(args) > 1 else ""} exit {done.returncode}: {detail}')
    return done


def write(path, document):
    with open(path, 'x') as handle:
        json.dump(document, handle, indent=2, allow_nan=False)
        handle.write('\n')


def lock_egress(box_id, hosts, evidence, role='agent'):
    """Strict egress without the platform's implicit domains (GitHub, PyPI): the CLI cannot set that."""
    key = sandbox_key()
    policy = {'mode': 'strict', 'allowDomains': hosts, 'includeImplicitDomains': False}
    request = urllib.request.Request(f'{SANDBOX_URL}/v1/sandboxes/{box_id}/egress', method='PATCH',
                                     data=json.dumps(policy).encode(),
                                     headers={'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            applied = json.load(response)['egressPolicy']
    except (urllib.error.URLError, OSError, KeyError, ValueError) as error:
        raise Infra(f'egress lock failed: {type(error).__name__}') from None
    if applied != policy:
        raise Infra('egress lock returned a different policy')
    probe = json.loads(tangle('exec', box_id, '--', 'sh', '-c',
                              'curl -s -m 8 -o /dev/null -w "%{http_code}" https://github.com/ || true', timeout=120).stdout)
    if probe.get('stdout', '').strip() not in ('', '000'):
        raise Infra('egress lock did not hold: github.com answered ' + probe['stdout'].strip())
    write(evidence / ('egress.json' if role == 'agent' else f'{role}-egress.json'),
          {'policy': applied, 'githubProbe': probe.get('stdout', '').strip() or '000'})


BOX_CPUS, BOX_MEMORY_MB = 2, 4096
BOX_READING = ('printf "%s|%s|%s|%s|%s|%s" "$(nproc)" "$(nproc --all)" "$(cat /sys/fs/cgroup/cpu.max 2>/dev/null)" '
               '"$(cat /sys/fs/cgroup/memory.max 2>/dev/null)" "${OMP_NUM_THREADS:-}" "$(cut -d" " -f1-3 /proc/loadavg)"')


def cpu_probe(cpus):
    return ('u() { if [ -r /sys/fs/cgroup/cpu.stat ]; then awk \'/^usage_usec/{print $2}\' /sys/fs/cgroup/cpu.stat; '
            'else awk \'/^cpu /{print ($2+$3+$4)*10000}\' /proc/stat; fi; }; '
            f'a=$(u); t0=$(date +%s%N); i=0; while [ $i -lt {cpus} ]; do '
            'timeout 3 sh -c "while :; do :; done" & i=$((i+1)); done; wait; t1=$(date +%s%N); b=$(u); '
            'echo $((b-a)) $(((t1-t0)/1000))')


def delivered_cpus(box_id, cpus=BOX_CPUS):
    """CPUs the box actually delivered to one busy loop per quota CPU over 3 s, or None when unreadable."""
    probe = json.loads(tangle('exec', '--timeout', 60000, box_id, '--', 'sh', '-c', cpu_probe(cpus), timeout=120,
                              check=False).stdout or '{}')
    used, elapsed = ((probe.get('stdout') or '').split() + ['0', '0'])[:2]
    return round(int(used) / int(elapsed), 3) if used.isdigit() and elapsed.isdigit() and int(elapsed) else None


def record_box_end(box_id, evidence, role, cpus=BOX_CPUS):
    """The same CPU measurement at the end of a cell, recorded only, so a box starved mid-cell shows in its row."""
    load = json.loads(tangle('exec', box_id, '--', 'sh', '-c', 'cut -d" " -f1-3 /proc/loadavg', timeout=120,
                             check=False).stdout or '{}').get('stdout', '').strip()
    write(evidence / f'{role}-end-resources.json', {'role': role, 'deliveredCpus': delivered_cpus(box_id, cpus),
                                                    'loadavg': load, 'requested': {'cpus': cpus}})


def check_box(box_id, evidence, role, cpus=BOX_CPUS, memory=BOX_MEMORY_MB, enforce_delivered=True):
    """Read the CPUs and memory a cell box actually got and refuse the cell when they differ from what every
    cell requests, so the board's equal time caps buy equal compute. A docker box's limit is its cgroup quota;
    a Firecracker guest has no quota and its vCPU count is the limit."""
    out = json.loads(tangle('exec', '--timeout', 60000, box_id, '--', 'sh', '-c', BOX_READING, timeout=120).stdout)
    nproc, nproc_all, cpu_max, memory_max, omp, load = ((out.get('stdout') or '').split('|') + [''] * 6)[:6]
    quota, _, period = cpu_max.partition(' ')
    box_cpus = int(quota) / int(period) if quota.isdigit() and period.strip().isdigit() else (
        int(nproc_all) if nproc_all.isdigit() else None)
    memory_mb = int(memory_max) // 2 ** 20 if memory_max.isdigit() else None
    reading = {'role': role, 'nproc': nproc, 'nprocAll': nproc_all, 'cpuMax': cpu_max, 'memoryMax': memory_max,
               'ompNumThreads': omp, 'loadavg': load, 'cpus': box_cpus, 'memoryMB': memory_mb,
               'requested': {'cpus': cpus, 'memoryMB': memory}}
    # Delivered CPU, measured: two busy loops for 3 s against the box's own CPU counter (the cgroup's in a
    # docker box, the guest's /proc/stat in a Firecracker one). The host's load average is recorded but does
    # not decide: a 2-CPU box gets its quota on a host at load 13 on 12 threads, and nothing at 338 on 24.
    reading['deliveredCpus'] = delivered_cpus(box_id, cpus)
    reading['overloaded'] = reading['deliveredCpus'] is None or reading['deliveredCpus'] < 0.9 * cpus
    write(evidence / f'{role}-resources.json', reading)
    if reading['overloaded'] and enforce_delivered:
        raise Infra(f"overloaded host: {role} box {box_id} delivered {reading['deliveredCpus']} of {cpus} CPUs "
                    f"(load {load})")
    if box_cpus != cpus or (memory_mb is not None and memory_mb != memory):
        raise Infra(f'{role} box {box_id} got {box_cpus} CPUs / {memory_mb} MB, requested {cpus} / {memory}')
    return reading


def resolve_seat(route, model, key, deadline):
    if KEY_ENV:
        raise Refusal(f"{route['harness']} needs a subscription seat; a keyed driver runs Router-paid cells only")
    request = {'input': {'idempotencyKey': key, 'profile': {
        'harness': route.get('backend', route['harness']),
        'model': {'provider': route['provider'], 'default': model, 'metadata': {'credentialSource': 'subscription'}}}},
        'minimumValidUntil': deadline}
    # BOARD_SEAT pins one enrolled account (sha256 of its casefolded email) so a cell's seat-% delta is
    # attributable; without it the resolver picks any seat above the lanes' room floor.
    if os.environ.get('BOARD_SEAT'):
        request['input']['selector'] = {'kind': 'seat', 'id': os.environ['BOARD_SEAT']}
    env = {**os.environ, 'BOARD_SANDBOX_KEY': sandbox_key()}
    done = subprocess.run(['acct', 'sandbox', 'resolve', '--key-env', 'BOARD_SANDBOX_KEY', '--base-url', SANDBOX_URL],
                          input=json.dumps(request), capture_output=True, text=True, timeout=180, env=env)
    if done.returncode == 75:
        raise Refusal('seat quota exhausted: ' + done.stdout.strip()[-300:])
    if done.returncode != 0:
        raise Infra(f'seat resolution exit {done.returncode}: {done.stderr.strip()[-300:]}')
    return json.loads(done.stdout)


def session_usage(ndjson):
    """Usage and tool calls of a session read back with `tangle --json agent session`, or {} when absent."""
    records = []
    for line in ndjson.splitlines():
        try:
            records.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    with_usage = [r for r in records if isinstance(r, dict) and isinstance(r.get('usage'), dict)]
    if not with_usage:
        return {}
    last = with_usage[-1]
    return {'usage': last['usage'], 'toolInvocations': last.get('toolInvocations') or [],
            'effectiveBackend': last.get('effectiveBackend') or {}}


# Refreshed by pin-routes.sh before a seal, so the plan's driver digest seals the route modules too.
LEDGER_SHA256 = '51ba6a3593a5319b04cdd24a3d4216a39a296a9b0bdcbf82950311bb20ff4993'
FRONTIER_TASK_GRADER_SHA256 = '9d20873f2940cc9ad29788e10c33b46251746abac7f50f463657773f3be089e6'
FRONTIER_GRADER_SHA256 = 'ac5bffd276380081f79f26742b7d457242a3cdc4fdca4b4eb62a377c71c02271'
NATIVE_ROUTE_SHA256 = 'eecd961cfd32ec72c90fa8f17cf670b981430184db37f8da4032b475831bbe39'
HARDWARE_SHA256 = '8af3fd68dc5d6c043e4523fdfe4bece49c7bed67a0385c10f732be7b9bc2f63d'
GRAPH_ROUTE_SHA256 = 'a0734dcb0e39757c91925003993ed6e4afa8d3a373fc319fedf3866f60a72923'


def run_agent(plan, setup, task_dir, attempt, cell, evidence):
    if setup['harness'] == 'agent-runtime-graph':
        # Our graph runs inside one egress-locked Sandbox like the single agents; see graph_route.py.
        here = os.path.dirname(os.path.abspath(__file__))
        # The plan seals this file's digest only, so it pins the graph route's bytes too.
        with open(os.path.join(here, 'graph_route.py'), 'rb') as f:
            if hashlib.sha256(f.read()).hexdigest() != GRAPH_ROUTE_SHA256:
                raise Refusal('graph_route.py differs from the one this driver pins')
        sys.path.insert(0, here)  # python -I drops the script directory
        from graph_route import run_graph
        return run_graph(sys.modules[__name__], plan, setup, task_dir, attempt, evidence)
    if ' · native stream-json' in setup['revision']:
        # The harness CLI runs in the box with its event stream on disk, so a cell cut at the wall cap keeps
        # its usage (the agent API returns none for an aborted turn, agent-container#27132).
        here = os.path.dirname(os.path.abspath(__file__))
        with open(os.path.join(here, 'native_route.py'), 'rb') as f:
            if hashlib.sha256(f.read()).hexdigest() != NATIVE_ROUTE_SHA256:
                raise Refusal('native_route.py differs from the one this driver pins')
        sys.path.insert(0, here)
        from native_route import run_native
        return run_native(sys.modules[__name__], plan, setup, task_dir, attempt, evidence)
    limits = plan['config']['limits']
    route = {**ROUTES[setup['harness']], 'harness': setup['harness']}
    backend = route.get('backend', setup['harness'])
    wall = int(limits['wallSeconds'])
    deadline = datetime.fromtimestamp(time.time() + wall + 1800, timezone.utc).isoformat().replace('+00:00', 'Z')
    credential = resolve_seat(route, setup['model'], f"board-{plan['config']['id']}-{attempt}", deadline)
    seat = {'backend': backend, 'provider': route['provider']}
    args = ['sandbox', 'create', '--name', f'{NAME_PREFIX}-agent-{attempt}', '--backend', backend,
            '--backend-model', f"{route['provider']}/{setup['model']}", '--reasoning-effort', limits['effort'],
            '--cpu', BOX_CPUS, '--memory', BOX_MEMORY_MB, '--disk', 10, '--lifetime', f'{wall + 1200}s', '--idle-timeout', '30m',
            '--no-in-box-preview', '--timeout', 120000]
    hosts = list(route['hosts'])
    if 'cliAuth' in credential:
        args += ['--cli-auth', credential['cliAuth']['secretEnv']]
        seat['account'] = credential['cliAuth']['account']
    elif 'apiKeyEnv' in credential and 'baseUrl' in credential:
        args += ['--backend-model-secret', credential['apiKeyEnv'], '--backend-base-url', credential['baseUrl']]
        hosts.append(credential['baseUrl'].split('/')[2])
        seat['account'] = credential['apiKeyEnv']
    else:
        raise Infra('seat resolution returned no usable credential reference')
    # Strict egress: the model's hosts and Tangle's control plane only, so no agent can fetch the
    # public test data or upstream reference solutions.
    args += ['--allow-domain', *hosts]
    write(evidence / 'seat.json', seat)
    box = json.loads(tangle(*args, timeout=300).stdout)
    box_id = box['id']
    write(evidence / 'agent-box.json', {'id': box_id, 'name': f'{NAME_PREFIX}-agent-{attempt}'})
    try:
        lock_egress(box_id, hosts, evidence)
        check_box(box_id, evidence, 'agent')
        version = json.loads(tangle('exec', box_id, '--', 'sh', '-c', route['version'], timeout=120).stdout)
        served_harness = (version.get('stdout') or '').strip()
        if served_harness != setup['revision']:
            raise Refusal(f'harness revision {served_harness!r} differs from the plan {setup["revision"]!r}')
        tangle('exec', box_id, '--', 'mkdir', '-p', WORKDIR)
        for name in ('statement.txt', 'AGENT.md'):
            tangle('fs', 'upload', box_id, task_dir / 'environment' / name, f'{WORKDIR}/{name}', timeout=120)
        instruction = (task_dir / 'instruction.md').read_text()
        started = now()
        done = tangle('agent', 'prompt', box_id, instruction, '--max-duration', wall * 1000,
                      '--timeout', wall * 1000, timeout=wall + 600, check=False)
        ended = now()
        # Wall time from the recorded instants, so endedAt - startedAt == agentWallMs exactly.
        agent_ms = int((datetime.fromisoformat(ended.replace('Z', '+00:00')) -
                        datetime.fromisoformat(started.replace('Z', '+00:00'))).total_seconds() * 1000)
        (evidence / 'agent-stderr.txt').write_text(done.stderr[-4000:])
        write(evidence / 'agent-prompt.json', {'exit': done.returncode, 'stdoutHead': done.stdout[:2000],
                                                'stdoutBytes': len(done.stdout), 'agentWallMs': agent_ms})
        try:
            turn = json.loads(done.stdout)
        except json.JSONDecodeError:
            raise Infra(f'agent prompt exit {done.returncode} returned no turn record') from None
        if turn.get('errorCode') == 'TIMEOUT' and turn.get('sessionId'):
            # The box stopped the run at the wall cap, which is the agent's outcome, not infrastructure. The
            # timeout reply carries no usage, so read the session back from the box before it is deleted.
            read = tangle('agent', 'session', turn['sessionId'], '--box', box_id, timeout=300, check=False)
            (evidence / 'agent-session.ndjson').write_text(read.stdout)
            turn = {**turn, **session_usage(read.stdout)}
        if not isinstance(turn.get('usage'), dict) or not turn.get('sessionId'):
            raise Infra(f'agent prompt exit {done.returncode} without a session and usage')
        write(evidence / 'agent-turn.json', {k: turn.get(k) for k in (
            'status', 'success', 'sessionId', 'executionId', 'traceId', 'durationMs', 'costUsd', 'usage',
            'effectiveBackend')} | {'toolInvocations': len(turn.get('toolInvocations') or []), 'exit': done.returncode})
        candidate = evidence / 'candidate'
        pulled = tangle('fs', 'download', box_id, f'{WORKDIR}/solution.cpp', candidate, timeout=120, check=False)
        if pulled.returncode != 0 or not candidate.exists():
            # No artifact is the agent's outcome, graded as zero; a reachable box proves it is not infrastructure.
            tangle('exec', box_id, '--', 'test', '-d', WORKDIR, timeout=120)
            candidate.unlink(missing_ok=True)
            candidate.write_bytes(b'')
        # Upstream scores a run without a submission as zero. An agent that ended its own turn without
        # writing a solution declined; one stopped at the wall cap ran out of time.
        submission = 'submitted' if candidate.read_bytes().strip() else (
            'declined' if turn.get('status') == 'success' and agent_ms < wall * 1000 else 'no-submission')
        write(evidence / 'submission.json', {'submission': submission, 'turnStatus': turn.get('status'),
                                             'response': str(turn.get('response') or '')[-2000:]})
        usage = turn['usage']
        return {
            'sandboxId': box_id, 'servedModel': (turn.get('effectiveBackend') or {}).get('model', ''),
            'harnessRevision': served_harness, 'startedAt': started, 'endedAt': ended, 'agentWallMs': max(1, agent_ms),
            # One model call per tool invocation plus the final answer.
            'calls': len(turn.get('toolInvocations') or []) + 1,
            'tokens': {'input': int(usage.get('inputTokens') or 0), 'cacheRead': int(usage.get('cacheReadTokens') or 0),
                       'cacheWrite': int(usage.get('cacheWriteTokens') or 0), 'output': int(usage.get('outputTokens') or 0)},
        }
    finally:
        tangle('sandbox', 'delete', '--force', box_id, timeout=180, check=False)


def checked_box(create_args, evidence, role, cpus, memory, hosts=None, tries=3, enforce_delivered=True):
    """Create a grading box and keep it only if it delivers its CPUs; a refused box is replaced here, up to
    three times, so a slow host never re-runs the agent's turn. Each refused box is recorded."""
    for attempt_no in range(1, tries + 1):
        box = json.loads(tangle('sandbox', 'create', *create_args, timeout=700).stdout)['id']
        write(evidence / 'checker-box.json', {'id': box, 'try': attempt_no})
        try:
            if hosts is not None:
                lock_egress(box, hosts, evidence, role)
            check_box(box, evidence, role, cpus=cpus, memory=memory, enforce_delivered=enforce_delivered)
            return box
        except Infra as error:
            tangle('sandbox', 'delete', '--force', box, timeout=180, check=False)
            with open(evidence / f'{role}-refused-boxes.jsonl', 'a') as refused:
                refused.write(json.dumps({'box': box, 'try': attempt_no, 'error': str(error)}) + '\n')
            # Evidence files are write-once: a refused box's records move aside so the next box writes its own.
            for name in ('checker-box.json', f'{role}-resources.json', f'{role}-egress.json'):
                if (evidence / name).exists():
                    (evidence / name).rename(evidence / name.replace('.json', f'.refused-{attempt_no}.json'))
            if attempt_no == tries:
                raise
        except BaseException:
            tangle('sandbox', 'delete', '--force', box, timeout=180, check=False)
            raise


def grade_frontier(task_dir, evidence, attempt):
    meta = tomllib.loads((task_dir / 'task.toml').read_text())['metadata']
    pid, cases, budget = meta['upstream_problem_id'], meta['n_cases'], meta['grade_budget_sec']
    candidate = evidence / 'candidate'
    if not candidate.read_bytes().strip():
        grade = {'suite': 'frontier-cs-algorithmic', 'problemId': pid, 'disposition': 'no-artifact', 'score': 0,
                 'reward': 0, 'completedCases': 0, 'candidateSha256': hashlib.sha256(b'').hexdigest(),
                 'checkerSandboxId': 'none:no-artifact', 'graderWallMs': 0, 'solved': None}
        write(evidence / 'grade.json', grade)
        return grade
    started = time.monotonic()
    # The task's own grade.mjs read the judge's result.json as soon as it was non-empty, which can be a partial
    # file (frontier-cs-22 lost three graded turns on JSON cut at byte 20480, 16 Dec). The fixed copy beside this
    # driver, pinned below, replaces exactly that known original; the judge, cases and scoring are unchanged, and
    # task digests stay the same, so graded cells keep their keys.
    task_grader = (task_dir / 'tests' / 'grade.mjs').read_bytes()
    if hashlib.sha256(task_grader).hexdigest() != FRONTIER_TASK_GRADER_SHA256:
        raise Refusal(f'{task_dir.name}: tests/grade.mjs is not the known original this driver replaces')
    grader = Path(__file__).resolve().parent / 'frontier-cs' / 'grade.mjs'
    if hashlib.sha256(grader.read_bytes()).hexdigest() != FRONTIER_GRADER_SHA256:
        raise RuntimeError('frontier-cs/grade.mjs differs from the copy driver.py pins')
    with tarfile.open(evidence / 'grader.tar.gz', 'x:gz') as bundle:
        bundle.add(grader, arcname='grade.mjs', recursive=False)
        bundle.add(task_dir / 'tests' / 'run-grader.sh', arcname='run-grader.sh', recursive=False)
    name = f'{NAME_PREFIX}-grade-{attempt}'
    box = checked_box(['--name', name, '--environment', 'universal', '--runtime', 'firecracker', '--privilege', 'user',
                       '--bare', '--cpu', BOX_CPUS, '--memory', BOX_MEMORY_MB, '--disk', 10, '--lifetime',
                       f'{budget + 900}s', '--idle-timeout', '10m', '--no-in-box-preview', '--timeout', 90000],
                      evidence, 'grade', BOX_CPUS, BOX_MEMORY_MB)
    try:
        tangle('fs', 'upload', box, candidate, '/home/agent/solution.cpp')
        tangle('fs', 'upload', box, evidence / 'grader.tar.gz', '/home/agent/grader.tar.gz')
        tangle('exec', '--timeout', (budget + 300) * 1000, box, 'set -eu; cd /home/agent; tar -xzf grader.tar.gz; '
               f'CHECKER_SANDBOX_ID={box} bash run-grader.sh solution.cpp evidence {pid} {cases} {budget}',
               timeout=budget + 400)
        for file in ('receipt.json', 'judge-result.json', 'go-judge-operations.json', 'go-judge.log'):
            tangle('fs', 'download', box, '/home/agent/evidence/' + file, evidence / ('judge-' + file))
    finally:
        tangle('sandbox', 'delete', '--force', box, timeout=180, check=False)
    native = json.loads((evidence / 'judge-receipt.json').read_text())
    for field, file in {'candidateSha256': 'candidate', 'judgeResultSha256': 'judge-judge-result.json',
                        'executionEvidenceSha256': 'judge-go-judge-operations.json'}.items():
        if native[field] != hashlib.sha256((evidence / file).read_bytes()).hexdigest():
            raise Infra('grader evidence changed in transit')
    if native['problemId'] != pid:
        raise Infra('grader graded another problem')
    # The score is upstream's judge output, unchanged. Frontier-CS defines no solved or pass notion (README,
    # "Scoring principles": problems are averaged by score), so the record carries none.
    grade = {**native, 'checkerSandboxId': box, 'graderWallMs': int(1000 * (time.monotonic() - started)), 'graderSha256': FRONTIER_GRADER_SHA256,
             'solved': None}
    write(evidence / 'grade.json', grade)
    return grade


def hardware():
    """hardware.py, checked against the digest this driver pins (the plan seals only this file's bytes)."""
    here = os.path.dirname(os.path.abspath(__file__))
    with open(os.path.join(here, 'hardware.py'), 'rb') as f:
        if hashlib.sha256(f.read()).hexdigest() != HARDWARE_SHA256:
            raise Refusal('hardware.py differs from the one this driver pins')
    sys.path.insert(0, here)  # python -I drops the script directory
    import hardware as module
    return module


GRADERS = {'frontier-cs-algorithmic': grade_frontier,
           'hardware-bench': lambda *a: hardware().grade(sys.modules[__name__], *a)}
# A suite's agent box layout; Frontier-CS uses run_native's defaults.
LAYOUTS = {'hardware-bench': lambda task_dir: hardware().Layout(task_dir)}


def main(request_file, attempt_dir):
    request = json.loads(Path(request_file).read_text())
    envelope = json.loads(Path(request['planFile']).read_text())
    plan, cell = envelope['plan'], request['cell']
    attempt = str(uuid.UUID(request['attempt']))
    evidence = Path(attempt_dir)
    here = os.path.dirname(os.path.abspath(__file__))
    with open(os.path.join(here, 'ledger.py'), 'rb') as f:
        if hashlib.sha256(f.read()).hexdigest() != LEDGER_SHA256:
            raise Refusal('ledger.py differs from the one this driver pins')
    sys.path.insert(0, here)
    import ledger
    # One driver per cell at a time, across runners and restarts: a second one waits, then finds the first's
    # graded record below and restores it instead of paying for the cell again.
    with ledger.cell_lock(envelope, cell):
        # A cell already graded under this sealed plan is restored from its stored artifacts, never run again.
        done = ledger.prior(envelope, cell)
        if done:
            ledger.restore(done, evidence, envelope)
            print(f"restored {done['cellKey']} from attempt {done['attempt']}", file=sys.stderr)
            return
        board = plan['config']['id']
        # Three cells in a row ending on an overloaded host stop the batch for the lead to look at. With in-place
        # box retries a row is a cell that ran out of boxes, not one box. Only this driver's rows count, so rows
        # written under an earlier box policy do not stop a later one.
        recent = [r for r in ledger.rows(envelope['plan']['config']['id']) if r['outcome'] != 'refused'
                  and r.get('driverDigest') == envelope['plan'].get('driverDigest')][-3:]
        if len(recent) == 3 and all((r.get('error') or '').startswith('overloaded host') for r in recent):
            raise Refusal('three overloaded hosts in a row; batch stopped for the lead')
        # A create the platform refuses twice in a row with the same error is a bad request or a bad host, not
        # capacity: stop instead of repeating it (an inherited IMG once sent a screenshot path as --environment
        # and crashed production host agents, lead incident 16 Dec).
        failed = [r.get('error') or '' for r in recent[-2:]]
        if len(failed) == 2 and failed[0] == failed[1] and failed[0].startswith('tangle sandbox create exit'):
            raise Refusal(f'the same sandbox create failure twice in a row; batch stopped: {failed[0][:200]}')
        cap = os.environ.get('BOARD_COST_CAP_USD')
        if cap:
            spent = sum(r['listUsd'] or 0 for r in ledger.rows(board) if r['outcome'] == 'graded')
            if spent >= float(cap):
                raise Refusal(f'board list spend ${spent:.2f} reached its cap ${float(cap):.2f}')
        # Stop a subscription seat at its weekly line, read from the last cell it served on this board.
        stop = float(os.environ.get('BOARD_SEAT_STOP', '0.85'))
        pin = os.environ.get('BOARD_SEAT')
        last = next((r for r in reversed(ledger.rows(board)) if r['outcome'] == 'graded' and pin and
                     (r.get('seat') or {}).get('pin') == pin), None)
        if last and max((last['seat'].get('weekUtilization') or [0])) >= stop:
            raise Refusal(f"seat {pin[:12]} reached {max(last['seat']['weekUtilization']):.0%} of its week")
        try:
            run_cell(plan, envelope, cell, attempt, evidence, request)
        except Infra as error:
            ledger.record(envelope, cell, attempt, evidence, 'infra', str(error)[:500])
            raise
        except Refusal as error:
            ledger.record(envelope, cell, attempt, evidence, 'refused', str(error)[:500])
            raise
        except BaseException as error:
            # Interrupted (SIGINT, SIGTERM, crash): recorded so the attempt and its spend are never invisible.
            ledger.record(envelope, cell, attempt, evidence, 'interrupted', repr(error)[:500])
            raise
        ledger.record(envelope, cell, attempt, evidence, 'graded')


def run_cell(plan, envelope, cell, attempt, evidence, request):
    setup = next(s for s in plan['config']['setups'] if s['id'] == cell['setup'])
    task = next(t for t in plan['tasks'] if t['id'] == cell['task'])
    task_dir = Path(request['directory'])
    agent = run_agent(plan, setup, task_dir, attempt, cell, evidence)
    grade = GRADERS[plan['config']['suite']['id']](task_dir, evidence, attempt)
    receipt = {
        'status': 'graded', 'plan': envelope['digest'], 'cell': cell, 'taskDigest': task['digest'],
        'sandboxId': agent['sandboxId'], 'checkerSandboxId': grade['checkerSandboxId'],
        'artifactDigest': sha(evidence / 'candidate'), 'gradeDigest': sha(evidence / 'grade.json'),
        'provider': 'tangle', 'billing': agent.get('billing', 'subscription'), 'servedModel': agent['servedModel'],
        'harnessRevision': agent['harnessRevision'], 'effort': plan['config']['limits']['effort'],
        'calls': agent['calls'], 'tokens': agent['tokens'], 'startedAt': agent['startedAt'],
        'endedAt': agent['endedAt'], 'agentWallMs': agent['agentWallMs'], 'score': grade['score'],
        # The exact builds the box served (a plan pins releases; the graph route reports them).
        **({'servedBuild': agent['servedBuild']} if agent.get('servedBuild') else {}),
        'solved': grade['solved'],
        'submission': json.loads((evidence / 'submission.json').read_text())['submission'],
    }
    write(evidence / 'receipt.json', receipt)


if __name__ == '__main__':
    import signal
    # SIGTERM unwinds like SIGINT, so the box is deleted and the attempt recorded.
    signal.signal(signal.SIGTERM, lambda *_: (_ for _ in ()).throw(KeyboardInterrupt('SIGTERM')))
    try:
        main(sys.argv[1], sys.argv[2])
    except Infra as error:
        print(f'infrastructure: {error}', file=sys.stderr)
        sys.exit(75)
    except Refusal as error:
        print(f'refused: {error}', file=sys.stderr)
        sys.exit(76)
