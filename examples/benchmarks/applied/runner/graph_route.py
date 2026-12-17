"""The "our agent-runtime graph" board setup: one AgentGraph run inside one egress-locked Tangle Sandbox.

driver.run_agent dispatches here for harness 'agent-runtime-graph' and gets back the same dict shape the
single-agent route returns. The graph file (runner/graphs/<setup.graph>.graph.yaml) runs under the box's own
`tangle graph run`, whose embedded Bridge spawns each node's native Claude Code inside a Landlock jail. Every
node therefore shares the box's strict egress (model host only, GitHub unreachable), its working directory and
the board's limits: one wall deadline for the whole graph, the setup's model and effort on every node.

Each node declares its harness in the graph file (`profile.harness`; claude-code when no node names one), and
every node of a graph runs the same one, under the setup's model and the board's effort (`--seat`):
- claude-code: the seat's `claude setup-token` never enters the box. Sandbox proxy custody holds it at the
  egress proxy and the box sees a placeholder, which Claude Code sends as its bearer to api.anthropic.com.
- codex: Codex on the Tangle Router, the same route and key as native_route's codex-router. The Bridge's own
  Router route (CODEX_TANGLE_ROUTER_URL, cli-bridge src/backends/codex.ts plainRouterArgs) sends the
  provider-qualified model to the Router's responses API with TANGLE_API_KEY as its bearer; the box holds only
  a proxy-custody placeholder for the lead's Router key, swapped at router.tangle.tools. The graph file's
  sha256 is in the revision, so changing a node's harness changes the sealed setup.

The revision names the box's own `tangle --version` and harness version, which the image decides (the universal
image served `0.23.550-src.480b6a4f5a82` on 17 Dec). A setup learns them from its first attempt: the route refuses
before any node starts and names the served revision, which grid keeps in the attempt's exit.json reason. Copy it
into the config and reseal; configs/frontier-codex-graph-proof.json carries the 17 Dec value.

A suite with a Layout (hardware-bench) runs in its task image instead of the universal one, with the Layout's
CPUs, memory, PATH, rebase, upload and collect. A custom image carries no `tangle`: before the egress lock the
box runs the CLI's published installer at a pinned version (TANGLE_CLI_VERSION below), the same way a user
installs it, so the revision names exactly that build.
"""
import hashlib
import os
import io
import json
import re
import shlex
import tarfile
import time
from datetime import datetime, timezone
from pathlib import Path

GRAPHS = Path(__file__).resolve().parent / 'graphs'
GRAPH_HOME = '/home/agent/graph'
# The node harness when the graph file names none: Claude Code on a subscription seat (the single-agent seat route).
NODE_HARNESS = 'claude-code'
# Node harnesses this route can provision. OpenCode is not one: the Bridge embedded in `tangle graph run` has no
# Router route for OpenCode (cli-bridge, tangle-network/cli-bridge), and the board runs no OpenCode seat.
NODE_HARNESSES = ('claude-code', 'codex')
POLL_SECONDS = 20
# The CLI a custom-image box installs from https://sandbox.tangle.tools/install.sh (npm @tangle-network/sandbox-cli),
# and the hosts that installer reads (its script, Node.js, jq from GitHub releases, npm and cli-bridge from codeload).
TANGLE_CLI_VERSION = '0.23.550'
INSTALL_HOSTS = ['sandbox.tangle.tools', 'nodejs.org', 'registry.npmjs.org', 'github.com', 'codeload.github.com',
                 '*.githubusercontent.com']
INSTALL = (f'curl -fsSL https://sandbox.tangle.tools/install.sh | TANGLE_CLI_VERSION={TANGLE_CLI_VERSION} sh '
           '> /home/agent/tangle-install.log 2>&1; s=$?; tail -c 600 /home/agent/tangle-install.log; exit $s')

# Codex nodes' config.toml, as native_route.CODEX_CONFIG without its provider table: the Bridge supplies the
# Router provider itself, and its `-c` flags are last-wins.
GRAPH_CODEX_CONFIG = '''# Web search runs on the provider's side, outside the egress lock; board cells have no internet.
web_search = "disabled"
# Codex's subagent tools arrive as a namespace tool the Router cannot bound in cost, and it refuses
# company-funded dispatch for the whole request (503 "spend safety check failed"); nodes run one agent each.
[agents]
enabled = false
'''


def node_harness(graph_file):
    """The one harness every node of the graph file declares (profile.harness), claude-code when none does.

    The graph files are this route's own, flat block YAML; a node line `harness: <name>` is the declaration.
    A mixed graph is refused: `--seat` gives every node the setup's model, which belongs to one harness."""
    declared = {line.split(':', 1)[1].split('#', 1)[0].strip().strip('"\'')
                for line in graph_file.read_text().splitlines() if line.strip().startswith('harness:')}
    if len(declared) > 1:
        raise ValueError(f'{graph_file.name}: nodes declare different harnesses {sorted(declared)}')
    harness = declared.pop() if declared else NODE_HARNESS
    if harness not in NODE_HARNESSES:
        raise ValueError(f'{graph_file.name}: node harness {harness!r} is not one of {list(NODE_HARNESSES)}')
    return harness


# The Bridge's outer-proxy check, run in the box: CONNECT through HTTPS_PROXY to private destinations must get
# 403 from the proxy's policy. Prints status codes and env names only; the proxy URL can carry credentials.
OUTER_PROXY_PROBE = shlex.quote('''import base64, json, os, re, socket, urllib.parse
raw = os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy") or ""
names = sorted(k for k in os.environ if re.search("PROXY|CERT|_CA", k, re.I))
codes = {}
if raw:
    url = urllib.parse.urlsplit(raw)
    auth = ""
    if url.username or url.password:
        pair = urllib.parse.unquote(url.username or "") + ":" + urllib.parse.unquote(url.password or "")
        auth = "Proxy-Authorization: Basic " + base64.b64encode(pair.encode()).decode() + "\\r\\n"
    for host in ("127.0.0.1", "localhost"):
        try:
            with socket.create_connection((url.hostname, url.port or 80), timeout=10) as s:
                s.sendall(("CONNECT %s:443 HTTP/1.1\\r\\nHost: %s:443\\r\\n%s\\r\\n" % (host, host, auth)).encode())
                head = s.recv(4096).decode("latin1")
            m = re.match(r"HTTP/1\\.[01] (\\d{3}) ", head)
            codes[host] = int(m.group(1)) if m else head[:40]
        except OSError as e:
            codes[host] = type(e).__name__
# A jailed child gets no SSL_CERT_FILE or NODE_EXTRA_CA_CERTS (cli-bridge OPERATOR_TRANSPORT_ENV_KEYS): it trusts
# the custody proxy only if the system bundle holds the CA the box names.
system = ""
for path in ("/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt"):
    if os.path.isfile(path):
        system += open(path).read()
pem = re.compile("-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----")
trust = {}
for name in ("SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE"):
    path = os.environ.get(name)
    if path and os.path.isfile(path):
        blocks = [re.sub(r"\\s", "", b) for b in pem.findall(open(path).read())]
        flat = re.sub(r"\\s", "", system)
        trust[name] = {"certs": len(blocks), "inSystemBundle": sum(b in flat for b in blocks)}
ca = os.environ.get("SSL_CERT_FILE") or os.environ.get("NODE_EXTRA_CA_CERTS") or ""
print(json.dumps({"httpsProxy": bool(raw), "refusals": codes, "envNames": names, "caTrust": trust,
                  "caFile": ca if os.path.isfile(ca) else None}))
''')


def outer_proxy_refusals(d, sh, evidence):
    """Record whether the box's HTTPS_PROXY refuses private destinations, as the Bridge's relay will require."""
    probe = json.loads((sh(f'python3 -c {OUTER_PROXY_PROBE}').get('stdout') or '{}').strip() or '{}')
    d.write(evidence / 'outer-proxy.json', probe)
    if probe.get('httpsProxy') and set(probe.get('refusals', {}).values()) != {403}:
        # Not transient: every box of this kind has the same proxy, and the Bridge would refuse each node.
        raise d.Refusal(f"custody proxy does not refuse private destinations with 403: {probe.get('refusals')}")
    return probe


def jailed_ca_env(d, sh, probe):
    """Env that makes a jailed Codex node trust the custody proxy's CA.

    The proxy terminates TLS to the Router to swap the key placeholder, so its CA must be trusted. The box names
    that CA in SSL_CERT_FILE, which is not in the system bundle (outer-proxy.json caTrust), and a jailed child gets
    no SSL_CERT_FILE (cli-bridge OPERATOR_TRANSPORT_ENV_KEYS). Proof 17 Dec (run 28da0cb0): every Router request
    from the jailed solver ended "Connection failed: error sending request" for 29 minutes while the relay let
    each tunnel through. CODEX_CA_CERTIFICATE reaches the jail (cli-bridge passes CODEX_* names) and Codex reads
    it; BRIDGE_JAIL_RO_PATHS lets the jail read the file, which must lie outside the home tree."""
    if not probe.get('httpsProxy'):
        return ''
    ca = probe.get('caFile')
    if not ca:
        raise d.Refusal('the custody proxy box names no CA file (SSL_CERT_FILE) for jailed Codex nodes to trust')
    if not ca.startswith('/') or ca.startswith('/home/') or any(c in ca for c in ',: \'"$'):
        copy = '/tmp/board-graph-proxy-ca.pem'
        sh(f'cp {shlex.quote(ca)} {copy} && chmod 0444 {copy}')
        ca = copy
    return f'CODEX_CA_CERTIFICATE={ca} BRIDGE_JAIL_RO_PATHS={ca} '


# Run in the box while the graph runs: bytes the nodes have streamed, and the last error the harness reported in
# the Bridge's native capture (Codex app-server `error` notifications, e.g. "Reconnecting... waiting for network").
STALL_PROBE = shlex.quote('''import base64, glob, json, os
runs = sorted(glob.glob("/home/agent/.tangle/runs/*/"), key=os.path.getmtime)
out = {"streamed": 0, "error": ""}
if runs:
    run = runs[-1]
    out["streamed"] = sum(os.path.getsize(f) for f in glob.glob(run + "streams/*.jsonl"))
    for path in glob.glob(run + "native-capture/*.frames"):
        for line in open(path, errors="replace"):
            try:
                text = base64.b64decode(json.loads(line).get("base64Bytes") or "").decode("utf8", "replace")
            except ValueError:
                continue
            if '"method":"error"' in text or '"level":"ERROR"' in text:
                out["error"] = text.strip()[-500:]
print(json.dumps(out))
''')
# A graph whose nodes have streamed nothing this long while the harness reports errors is lost to infrastructure.
STALL_SECONDS = 300


def release(version):
    """The CLI release a `tangle --version` names, without a source build's suffix (0.23.550-src.<commit> -> 0.23.550).

    The universal image's build of a release changes between image trains (17 Dec: 480b6a4f5a82, then beffa72f2604);
    a plan pins the release, and each receipt records the exact build it was served (servedBuild)."""
    return re.sub(r'-src\.[0-9a-f]+$', '', version.strip())


def served_revision(setup, graph, graph_sha, tangle_version, harness_version, harness):
    """The plan's revision when the box serves it, a different revision when only the served versions differ, or
    None when the graph file differs (a runner or plan fault, never a box's)."""
    plan = setup['revision']
    if not plan.startswith(f'{graph} sha256:{graph_sha} · '):
        return None
    served = (f"{graph} sha256:{graph_sha} · tangle {release(tangle_version)} · {harness_version}"
              + (' · router' if harness == 'codex' else ''))
    # A plan sealed before release pinning names a build; it pins that build's release.
    pinned = re.sub(r'( · tangle [^ ]+?)-src\.[0-9a-f]+( · )', r'\1\2', plan)
    return plan if served == pinned else served


def iso(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def run_graph(d, plan, setup, task_dir, attempt, evidence):
    """d is the running driver module, so Infra and Refusal stay the classes its main() catches."""
    limits = plan['config']['limits']
    suite = plan['config']['suite']['id']
    layout = next((make(task_dir) for prefix, make in d.LAYOUTS.items() if suite.startswith(prefix)), None)
    wall = layout.wall(limits) if layout else int(limits['wallSeconds'])
    cpus, memory = (layout.cpus, layout.memory) if layout else (2, 4096)
    workdir = layout.workdir if layout else d.WORKDIR
    # The installer's launcher, by path: a spawned process's PATH need not carry ~/.local/bin.
    cli = '/home/agent/.local/bin/tangle' if layout else 'tangle'
    # The sealed setup row names its graph as the first word of its revision ("<graph> sha256:<hex> · ...").
    graph = setup['revision'].split(' ', 1)[0]
    graph_file = GRAPHS / f"{graph}.graph.yaml"
    graph_sha = hashlib.sha256(graph_file.read_bytes()).hexdigest()
    try:
        harness = node_harness(graph_file)
    except ValueError as error:
        raise d.Refusal(str(error)) from None
    if harness == 'codex':
        # Router cells: no seat and no platform backend. The lead's Router key is a Tangle secret held by proxy
        # custody (native_route.ROUTER_SECRET); the box reads a placeholder under ROUTER_ENV.
        # The driver's pin of native_route.py covers these constants here too.
        if hashlib.sha256((Path(__file__).resolve().parent / 'native_route.py').read_bytes()).hexdigest() != d.NATIVE_ROUTE_SHA256:
            raise d.Refusal('native_route.py differs from the one this driver pins')
        from native_route import ROUTER, ROUTER_ENV, ROUTER_HOST, ROUTER_SECRET
        # The Bridge's Router route needs a provider-qualified model (the Router's catalog id).
        model = setup['model'] if '/' in setup['model'] else f"openai/{setup['model']}"
        custody = {'envName': ROUTER_ENV, 'secretRef': {'kind': 'secret-ref', 'key': ROUTER_SECRET},
                   'presentation': {'type': 'bearer'}, 'hosts': [ROUTER_HOST]}
        hosts = [ROUTER_HOST]
        backend_args = []
        d.write(evidence / 'seat.json', {'backend': harness, 'provider': 'tangle-router', 'account': ROUTER_SECRET,
                                         'custody': 'proxy'})
        node_env = (f'CODEX_HOME={GRAPH_HOME}/codex CODEX_TANGLE_ROUTER_URL={ROUTER} TANGLE_API_KEY="${ROUTER_ENV}" '
                    # Per-token Router routes run only with the Bridge's subscription-only admission off.
                    'BRIDGE_SUBSCRIPTIONS_ONLY=0 '
                    # The custody proxy is the box's HTTPS_PROXY, and the jail's egress relay dials through it. The
                    # Bridge accepts an outer proxy only when declared enforcing, and then verifies it itself: its
                    # relay CONNECTs to 127.0.0.1:443 and localhost:443 and refuses to start unless both get 403
                    # (cli-bridge src/jail/egress-relay.ts startRelay). outer_proxy_refusals() records the same
                    # probe before the graph starts.
                    'BRIDGE_JAIL_OUTER_PROXY_ENFORCED=1 ')
    else:
        model = setup['model']
        route = {**d.ROUTES[harness], 'harness': harness}
        deadline = datetime.fromtimestamp(time.time() + wall + 1800, timezone.utc).isoformat().replace('+00:00', 'Z')
        credential = d.resolve_seat(route, setup['model'], f"board-{plan['config']['id']}-{attempt}", deadline)
        if 'cliAuth' not in credential:
            raise d.Infra('seat resolution returned no subscription credential for the graph nodes')
        secret = credential['cliAuth']['secretEnv']
        custody = {'envName': 'GRAPH_CLAUDE_TOKEN', 'secretRef': {'kind': 'secret-ref', 'key': secret},
                   'presentation': {'type': 'bearer'}, 'hosts': ['api.anthropic.com']}
        hosts = list(route['hosts'])
        backend_args = ['--backend', harness, '--backend-model', f"{route['provider']}/{setup['model']}",
                        '--reasoning-effort', limits['effort'], '--cli-auth', secret]
        d.write(evidence / 'seat.json', {'backend': harness, 'provider': route['provider'],
                                         'account': credential['cliAuth']['account'], 'custody': 'proxy'})
        node_env = 'CLAUDE_CODE_OAUTH_TOKEN="$GRAPH_CLAUDE_TOKEN" '
    name = f'{d.NAME_PREFIX}-graph-{attempt}'
    box_args = [*(layout.create_args() if layout else ['--cpu', cpus, '--memory', memory, '--disk', 10]),
                '--lifetime', f'{wall + 1200}s', '--idle-timeout', '30m', '--no-in-box-preview', '--timeout', 120000]

    def create(box_name):
        return json.loads(d.tangle(
            'sandbox', 'create', '--name', box_name, *backend_args, *box_args, '--proxy-secret', json.dumps(custody),
            '--allow-domain', *hosts, *(INSTALL_HOSTS if layout else []), timeout=300).stdout)['id']

    def box_sh(box_id, command, timeout=120, check=True):
        done = d.tangle('exec', '--timeout', timeout * 1000, box_id, '--', 'sh', '-c', command,
                        timeout=timeout + 60, check=check)
        return json.loads(done.stdout) if done.stdout.strip() else {}

    # One box hosts every node of the graph; it is the only agent box this cell uses. A Layout box short of its
    # CPUs is replaced before any node starts, as in the single-agent route (BOARD_AGENT_BOX_TRIES).
    tries = int(os.environ.get('BOARD_AGENT_BOX_TRIES', '1')) if layout else 1
    for try_no in range(1, tries + 1):
        box_id = create(name if try_no == 1 else f'{name}-{try_no}')
        d.write(evidence / 'agent-box.json', {'id': box_id, 'name': name, 'boxes': [box_id], 'try': try_no})
        try:
            if layout:
                d.check_box(box_id, evidence, 'agent', cpus=cpus, memory=memory)
                # The installer runs while the box can still reach npm and GitHub; the lock below then leaves
                # only the model host.
                installed = box_sh(box_id, INSTALL, timeout=600, check=False)
                if 'Installed tangle' not in (installed.get('stdout') or ''):
                    raise d.Infra('tangle CLI install failed: ' + (installed.get('stdout') or '')[-300:])
            d.lock_egress(box_id, hosts, evidence)
            break
        except d.Infra as error:
            d.tangle('sandbox', 'delete', '--force', box_id, timeout=180, check=False)
            if not layout or try_no == tries:
                raise
            with open(evidence / 'agent-refused-boxes.jsonl', 'a') as refused:
                refused.write(json.dumps({'box': box_id, 'try': try_no, 'error': str(error)}) + '\n')
            for record in ('agent-box.json', 'agent-resources.json', 'egress.json'):
                if (evidence / record).exists():
                    (evidence / record).rename(evidence / record.replace('.json', f'.refused-{try_no}.json'))
            time.sleep(60)
        except BaseException:
            d.tangle('sandbox', 'delete', '--force', box_id, timeout=180, check=False)
            raise
    try:

        def sh(command, timeout=120, check=True):
            return box_sh(box_id, command, timeout, check)

        version = 'codex --version' if harness == 'codex' else 'claude --version'
        versions = (sh(f'{cli} --version; {version}').get('stdout') or '').strip().splitlines()
        served_build = {'tangle': versions[0], harness: versions[-1]}
        revision = served_revision(setup, graph, graph_sha, versions[0], versions[-1], harness)
        if revision is None:
            raise d.Refusal(f'graph {graph} sha256:{graph_sha} differs from the plan {setup["revision"]!r}')
        if revision != setup['revision']:
            # The image, not the setup, moved: another box may serve the pinned version, and the wave goes on.
            raise d.Infra(f'served tangle {versions[0]} · {versions[-1]} is outside the plan {setup["revision"]!r}')
        (evidence / 'served-build.json').write_text(json.dumps(served_build) + '\n')
        sh(f'mkdir -p {workdir} {GRAPH_HOME}')
        if harness == 'codex':
            node_env += jailed_ca_env(d, sh, outer_proxy_refusals(d, sh, evidence))
            # The Bridge seeds each jailed Codex node's home from this config.toml: no web search, and no
            # multi-agent tools, which the Router refuses to fund (native_route.CODEX_CONFIG).
            sh(f'mkdir -p {GRAPH_HOME}/codex && printf %s {shlex.quote(GRAPH_CODEX_CONFIG)} > {GRAPH_HOME}/codex/config.toml')
        else:
            # Web tools run on the provider's side, outside the egress lock; every Claude Code node in this box
            # reads the user settings deny list, so no node can search or fetch.
            sh('mkdir -p "$HOME/.claude" && printf %s \'{"permissions":{"deny":["WebSearch","WebFetch"]}}\' '
               '> "$HOME/.claude/settings.json"')
        if layout:
            # The rebased instruction.md is the nodes' TASK.md, beside spec.json and design/ in the workspace.
            (evidence / 'instruction.md').write_text(layout.upload(d, box_id, sh, evidence))
            d.tangle('fs', 'upload', box_id, evidence / 'instruction.md', f'{workdir}/TASK.md', timeout=120)
        else:
            for file in ('statement.txt', 'AGENT.md'):
                d.tangle('fs', 'upload', box_id, task_dir / 'environment' / file, f'{d.WORKDIR}/{file}', timeout=120)
        d.tangle('fs', 'upload', box_id, graph_file, f'{GRAPH_HOME}/graph.yaml', timeout=120)
        # Landlock is the Bridge's filesystem jail here (Docker boxes refuse bwrap's user namespace); the
        # box's Sandbox egress lock is the host-enforced egress Landlock requires.
        runner = '\n'.join([
            '#!/bin/sh', f'cd {workdir}', *([layout.env_line()] if layout else []), 'now() { python3 -c "import time; print(int(time.time()*1000))"; }',
            f'now > {GRAPH_HOME}/started',
            # The nodes' clock: the graph's wall deadline and the designer's first-visit cutoff, half of it, so a
            # checker pass and a revision still fit (read by design-check-revise).
            *([f'printf "deadline %s\\nfirst-visit-cutoff %s\\n" "$(date -u -d @$(( $(date +%s) + {wall - 60} )) +%FT%TZ)" '
               f'"$(date -u -d @$(( $(date +%s) + {(wall - 60) // 2} )) +%FT%TZ)" > {workdir}/DEADLINE.txt'] if layout else []),
            f'{node_env}BRIDGE_JAIL_BACKEND=landlock BRIDGE_JAIL_HOST_EGRESS_ENFORCED=1 '
            # The graph's own deadline ends nodes a minute early; timeout is the backstop inside the cap.
            f'timeout -k 15 {wall - 30} {cli} --json graph run {GRAPH_HOME}/graph.yaml '
            f"--seat {harness}/{model}@{limits['effort']} --param deadlineMs={(wall - 60) * 1000} "
            f'> {GRAPH_HOME}/out.json 2> {GRAPH_HOME}/err.txt',
            f'echo $? > {GRAPH_HOME}/exit.tmp', f'now > {GRAPH_HOME}/ended', f'mv {GRAPH_HOME}/exit.tmp {GRAPH_HOME}/exit', ''])
        (evidence / 'graph-runner.sh').write_text(runner)
        d.tangle('fs', 'upload', box_id, evidence / 'graph-runner.sh', f'{GRAPH_HOME}/run.sh', timeout=120)
        if layout and layout.start == 'spawn':
            # A background job of an exec dies with the exec in these image boxes; spawn detaches.
            d.tangle('process', 'spawn', '--env', 'HOME=/home/agent', '--cwd', GRAPH_HOME, box_id,
                     f'/bin/sh {GRAPH_HOME}/run.sh', timeout=120)
        else:
            sh(f'setsid nohup sh {GRAPH_HOME}/run.sh > /dev/null 2>&1 < /dev/null &')
        begun = time.monotonic()
        give_up = begun + wall + 600
        streaming = False
        while True:
            time.sleep(POLL_SECONDS)
            probe = sh(f'cat {GRAPH_HOME}/exit 2>/dev/null || true', check=False)
            if (probe.get('stdout') or '').strip():
                break
            if time.monotonic() > give_up:
                raise d.Infra('graph run passed its wall cap without exiting')
            if not streaming and time.monotonic() - begun > STALL_SECONDS:
                # Fail fast instead of waiting out the deadline (proof 17 Dec: 29 minutes, no model call).
                stall = json.loads((sh(f'python3 -c {STALL_PROBE}', check=False).get('stdout') or '{}').strip() or '{}')
                streaming = bool(stall.get('streamed'))
                if not streaming and stall.get('error'):
                    d.write(evidence / 'graph-stall.json', {'afterSeconds': round(time.monotonic() - begun), **stall})
                    sh(f'pkill -TERM -f "graph ru[n] {GRAPH_HOME}/graph.yaml"; sleep 5; '
                       f'tar -czf {GRAPH_HOME}/run.tar.gz -C /home/agent/.tangle runs', check=False, timeout=180)
                    d.tangle('fs', 'download', box_id, f'{GRAPH_HOME}/run.tar.gz', evidence / 'graph-run.tar.gz',
                             timeout=300, check=False)
                    raise d.Infra(f"graph nodes made no model call in {round(time.monotonic() - begun)} s: "
                                  + stall['error'][-300:])
        exit_code = int(probe['stdout'].strip())
        times = sh(f'cat {GRAPH_HOME}/started {GRAPH_HOME}/ended')['stdout'].split()
        started_ms, ended_ms = int(times[0]), int(times[1])
        if layout:
            d.record_box_end(box_id, evidence, 'agent', cpus)
        for file in ('out.json', 'err.txt'):
            d.tangle('fs', 'download', box_id, f'{GRAPH_HOME}/{file}', evidence / f'graph-{file}', timeout=120)
        try:
            out = json.loads((evidence / 'graph-out.json').read_text())
        except json.JSONDecodeError:
            raise d.Infra(f'graph run exit {exit_code} returned no result record') from None
        run_id = out.get('runId') or (out.get('error') or {}).get('runId')
        if not run_id:
            raise d.Infra(f'graph run exit {exit_code} without a run: {json.dumps(out)[:300]}')
        sh(f'{cli} --json graph inspect {run_id} > {GRAPH_HOME}/inspect.json && '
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
        rows, tokens, models, sources = [], {'input': 0, 'cacheRead': 0, 'cacheWrite': 0, 'output': 0}, set(), set()
        for node in nodes:
            # A node's usage, or the spend the run recorded for it when usage is absent (same token fields).
            usage = node.get('usage') or {}
            if not any(usage.get(k) for k in ('freshInput', 'cacheRead', 'cacheWrite', 'output')):
                usage = {**((node.get('spent') or {}).get('tokens') or {}), 'tokensKnown': bool(node.get('spent'))}
            used = any(usage.get(k) for k in ('freshInput', 'cacheRead', 'cacheWrite', 'output'))
            for key, source in (('input', 'freshInput'), ('cacheRead', 'cacheRead'), ('cacheWrite', 'cacheWrite'),
                                ('output', 'output')):
                tokens[key] += int(usage.get(source) or 0)
            # The provider-reported model when the run observed one; otherwise the model the node was dispatched
            # with. Codex on the Bridge's Router route reports none (proof 17 Dec run e7e233dc: providerModel
            # "provider-model-missing" on all four nodes, model openai/gpt-6.3-astra), so the record says which.
            observed = (node.get('providerModel') or {}).get('models') or []
            if observed:
                models.update(observed)
                sources.add('provider')
            elif used and node.get('model'):
                models.add(node['model'])
                sources.add('dispatched')
            rows.append({'id': node.get('id'), 'label': node.get('label'), 'status': node.get('status'),
                         'model': node.get('model'), 'providerModels': observed, 'usage': usage,
                         'settledAt': node.get('settledAt')})
        calls = sum(tool_calls.values()) + len(nodes)
        d.write(evidence / 'agent-turn.json', {
            'runId': run_id, 'capped': exit_code in (124, 137), 'status': out.get('status'), 'exit': exit_code, 'graphDigest': out.get('graphDigest'),
            'sourceDigest': out.get('sourceDigest'), 'graphFileSha256': graph_sha, 'result': out.get('text'),
            'nodes': rows, 'toolCallsByStream': tool_calls,
            'tokensKnown': all(row['usage'].get('tokensKnown') for row in rows),
            'servedModelSource': sorted(sources),
            'targets': ((pursuit.get('runs') or [{}])[0]).get('targets')})
        # A node lost to the provider (graph-probe a1: a retained-session fault ended the run before the
        # solver's revision) is a harness failure, not the setup's outcome: the grid re-runs the cell.
        # A node lost to the platform (proof 17 Dec: the Bridge refused the jailed Codex spawn, cli-bridge 500) is
        # the same: an infrastructure outcome, never a graded 0. So is a run no model answered.
        failure = (out.get('error') or {}).get('runtimeFailure') or {}
        if exit_code != 0 and failure.get('owner') in ('provider', 'platform'):
            raise d.Infra(f"graph run {run_id} lost a node to the {failure['owner']}: {failure.get('code')}: "
                          + str(failure.get('cause') or '')[-300:])
        if not models or not any(tokens.values()):
            raise d.Infra(f'graph run {run_id} exit {exit_code} has no model usage: '
                          + json.dumps(out.get('error') or out.get('status'))[-300:])
        candidate = evidence / 'candidate'
        if layout:
            if not layout.collect(d, box_id, sh, evidence):
                candidate.write_bytes(b'')
        else:
            pulled = d.tangle('fs', 'download', box_id, f'{d.WORKDIR}/solution.cpp', candidate, timeout=120,
                              check=False)
            if pulled.returncode != 0 or not candidate.exists():
                sh(f'test -d {d.WORKDIR}')
                candidate.unlink(missing_ok=True)
                candidate.write_bytes(b'')
        agent_ms = ended_ms - started_ms
        submission = 'submitted' if candidate.read_bytes().strip() else (
            'declined' if exit_code == 0 and agent_ms < wall * 1000 else 'no-submission')
        d.write(evidence / 'submission.json', {'submission': submission, 'turnStatus': out.get('status'),
                                               'response': str(out.get('text') or '')[-2000:]})
        # A Router node reports the provider-qualified id the route sent (openai/<model>) or the bare one.
        served = setup['model'] if models and all(m in (setup['model'], model) for m in models) else ','.join(sorted(models))
        return {
            'sandboxId': box_id, 'servedModel': served, 'harnessRevision': revision, 'servedBuild': served_build,
            'billing': 'router' if harness == 'codex' else 'subscription',
            'startedAt': iso(started_ms), 'endedAt': iso(ended_ms), 'agentWallMs': max(1, agent_ms),
            'calls': calls, 'tokens': tokens,
        }
    finally:
        d.tangle('sandbox', 'delete', '--force', box_id, timeout=180, check=False)
