"""Single-agent cells that run the harness's own CLI inside the egress-locked box.

The Sandbox agent API returns no usage for a turn it stops at the wall cap (agent-container#27132), so a capped
cell's tokens would be invisible. Here the box runs the harness CLI itself with its JSON event stream on disk:
every model message's usage is written as it happens, so a cell cut at the cap is graded as it stands and still
priced. This is how Harbor counts tokens too, from the harness's own transcript.

The seat's subscription token never enters the box: Sandbox proxy custody presents it at the model host and the
box sees a placeholder.
"""
import hashlib
import os
import json
import re
import shlex
import time
import urllib.request
from pathlib import Path
from datetime import datetime, timezone

HOME = '/home/agent/cell'
POLL_SECONDS = 15
NATIVE = ' · native stream-json'
ROUTER = 'https://router.tangle.tools/v1'
ROUTER_HOST = 'router.tangle.tools'
# Router cells: the lead's Router key is a Tangle secret held by proxy custody; the box reads a placeholder.
ROUTER_ENV = 'BOARD_ROUTER_KEY'


def router_secret(environ=os.environ):
    """The stored Router secret Router cells present. BOARD_ROUTER_PROXY_SECRET carries a run's proxy binding as JSON,
    names only (a Discovery play check's PLAY_ROUTER_PROXY_SECRET), so the cell boxes present that run's own capped
    key; it must name one secret presented as a bearer to the Router host alone. Unset keeps the lead's key."""
    text = environ.get('BOARD_ROUTER_PROXY_SECRET')
    if not text:
        return 'APPLIED_BOARDS_ROUTER_KEY'
    binding = json.loads(text)
    ref = binding.get('secretRef') or {}
    if [h.lower() for h in binding.get('hosts') or []] != [ROUTER_HOST] or binding.get('presentation') != {'type': 'bearer'} \
            or ref.get('kind') != 'secret-ref' or set(ref) != {'kind', 'key'} or not re.fullmatch(r'[A-Z][A-Z0-9_]{0,127}', ref.get('key') or ''):
        raise ValueError(f'BOARD_ROUTER_PROXY_SECRET must present one named secret as a bearer to {ROUTER_HOST} alone')
    return ref['key']


ROUTER_SECRET = router_secret()

# Per harness: the custody env name the CLI reads, the hosts it presents the token to, the version command, and
# the command that runs one task with its event stream on stdout. {model}, {effort}, {wall} are filled per cell.
GLM_OUTPUT = 48000  # OpenCode GLM-5.3 output cap per request; see the opencode-glm entry

# Braid (tangle-network/braid) drives a runner CLI through its bundled CLI Bridge over `braid rpc`. The image's
# /nix/clis braid (0.3.22) has no Bridge, so the cell installs this release into the box before the egress lock.
BRAID_PACKAGE = '@tangle-network/braid@0.3.31'
BRAID_HOME = '/home/agent/.braid'
BRAID_BRIDGE = f'{BRAID_HOME}/lib/node_modules/@tangle-network/braid/node_modules/@tangle-network/cli-bridge'
# Install egress: the npm registry, plus the platform's implicit domains (GitHub: cli-bridge is a release asset).
BRAID_INSTALL_HOSTS = ['registry.npmjs.org']
# The turn adapter beside this file, sealed here so the driver's pin of this module covers it too.
BRAID_TURN = Path(__file__).with_name('braid-turn.mjs')
BRAID_TURN_SHA256 = '87ce1d1a382027fc60432d21616a9023c6adaf5e32bd44d4d9db8e7c149df94b'
# Claude Code's own session transcripts (subagents in their own files), whatever the cell's working directory.
CLAUDE_TRANSCRIPTS = '/home/agent/.claude/projects/*/*.jsonl /home/agent/.claude/projects/*/*/subagents/*.jsonl'

HARNESSES = {
    'claude-code': {
        'env': 'CLAUDE_CODE_OAUTH_TOKEN', 'custody_hosts': ['api.anthropic.com'], 'version': 'claude --version',
        'tool_line': '"type":"tool_use"',
        'run': ('claude -p "$(cat {home}/instruction.md)" --output-format stream-json --verbose '
                '--model {model} --effort {effort} --dangerously-skip-permissions '
                # Web tools run on the provider's side, outside the egress lock; board cells have no internet.
                '--disallowedTools WebSearch WebFetch'),
    },
    # Codex on a ChatGPT subscription seat. The proxy swaps two placeholders for the seat's token and account id at
    # chatgpt.com; the box writes an auth.json holding only those placeholders, so no usable token is in it.
    'codex': {
        'version': 'codex --version', 'stream': 'rollout.jsonl', 'custody_hosts': ['chatgpt.com'],
        'binds': lambda ref: [
            {'envName': 'CODEX_SEAT_TOKEN', 'secretRef': ref, 'presentation': {'type': 'bearer'},
             'hosts': ['chatgpt.com'], 'placeholderFormat': 'jwt'},
            {'envName': 'CODEX_SEAT_ACCOUNT', 'secretRef': ref,
             'presentation': {'type': 'header', 'name': 'ChatGPT-Account-Id'}, 'hosts': ['chatgpt.com'],
             'placeholderFormat': 'opaque'}],
        'prepare': lambda f: (f"mkdir -p {f['home']}/codex && printf %s {shlex.quote(CODEX_SEAT_CONFIG)} > {f['home']}/codex/config.toml"
                              f" && CODEX_HOME={f['home']}/codex python3 -c {shlex.quote(CODEX_SEAT_AUTH)}"),
        'run': ('env CODEX_HOME={home}/codex codex exec --json --skip-git-repo-check '
                '--dangerously-bypass-approvals-and-sandbox -m {model} -c model_reasoning_effort={effort} '
                '"$(cat {home}/instruction.md)"'),
        'collect': 'cat {home}/codex/sessions/*/*/*/rollout-*.jsonl > {home}/rollout.jsonl 2>/dev/null',
    },
    # Codex on the Router's /v1/responses through a custom provider; its rollout file is the usage record
    # (one token_usage_record per model response, written as it lands), copied out after the CLI exits.
    'codex-router': {
        'router': True, 'version': 'codex --version', 'stream': 'rollout.jsonl',
        'prepare': lambda f: (f"mkdir -p {f['home']}/codex && printf %s {shlex.quote(CODEX_CONFIG)} > {f['home']}/codex/config.toml"),
        'run': ('env CODEX_HOME={home}/codex codex exec --json --skip-git-repo-check '
                '--dangerously-bypass-approvals-and-sandbox -m {model} -c model_reasoning_effort={effort} '
                '"$(cat {home}/instruction.md)"'),
        'collect': 'cat {home}/codex/sessions/*/*/*/rollout-*.jsonl > {home}/rollout.jsonl 2>/dev/null',
    },
    # The same Codex with its own multi-agent mode on: the vendor's subagents beside our graph harness. Each
    # subagent writes its own rollout under sessions/, so the collected file counts every agent's responses.
    'codex-router-subagents': {
        'router': True, 'version': 'codex --version', 'stream': 'rollout.jsonl', 'tag': ' · subagents',
        'prepare': lambda f: (f"mkdir -p {f['home']}/codex && printf %s {shlex.quote(CODEX_SUBAGENTS_CONFIG)} > {f['home']}/codex/config.toml"),
        'run': ('env CODEX_HOME={home}/codex codex exec --json --skip-git-repo-check '
                '--dangerously-bypass-approvals-and-sandbox -m {model} -c model_reasoning_effort={effort} '
                '"$(cat {home}/instruction.md)"'),
        'collect': 'cat {home}/codex/sessions/*/*/*/rollout-*.jsonl > {home}/rollout.jsonl 2>/dev/null',
    },
    # OpenCode on the Router through an OpenAI-compatible provider; its JSON stream has one step_finish
    # with tokens per model message. The export line after exit names the model OpenCode recorded.
    'opencode-glm': {
        'router': True, 'version': 'opencode --version', 'tool_line': '"type":"tool_use"',
        'prepare': lambda f: f"printf %s {shlex.quote(json.dumps(opencode_config(f['model'])))} > {f['home']}/opencode.json",
        # OpenCode caps a request's output at 32k unless this is raised, whatever the model limit says; GLM's
        # reasoning stopped there (finish reason length) before writing code. With it, one step reasoned 119k tokens.
        # Since 16 Dec ~09:45Z the Router serves glm-5.3 to internal keys only up to about 49k output tokens (above
        # that it falls to a customer-reserved subscription), so the board freezes 48k and the revision says so.
        'tag': f' · web off · out {GLM_OUTPUT // 1000}k',
        'run': (f'env OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX={GLM_OUTPUT} OPENCODE_CONFIG={{home}}/opencode.json '
                'opencode run --format json --auto --title cell '
                '-m tangle/{model} --variant {effort} "$(cat {home}/instruction.md)"'),
        'collect': ('sid=$(grep -o -m1 \'"sessionID":"[^"]*"\' {home}/stream.jsonl | cut -d\'"\' -f4); '
                    '[ -n "$sid" ] && {{ printf "\\n"; env OPENCODE_CONFIG={home}/opencode.json opencode export "$sid" '
                    '2>/dev/null | python3 -c {export}; }} >> {home}/stream.jsonl'),
    },
    # Braid with its bundled Bridge driving Claude Code on a Claude subscription seat (the claude-code seat route
    # and backend). braid-turn.mjs sends the instruction as one headless turn; its profile denies WebSearch and
    # WebFetch and pre-allows every other native tool (the Bridge would otherwise ask for each call). Usage is read
    # from Claude Code's own transcript, where each message's final usage is written once it ends.
    'braid': {
        'route': 'claude-code', 'env': 'CLAUDE_CODE_OAUTH_TOKEN', 'custody_hosts': ['api.anthropic.com'],
        # The public registry by name: a box's npm points at the platform's mirror (verdaccio:4873), which answered
        # 421 Misdirected Request for this package on some hosts (16 Dec, five boxes in a row).
        'install': f'npm install -g --prefix {BRAID_HOME} --no-audit --no-fund --registry https://registry.npmjs.org/ {BRAID_PACKAGE}',
        'version': (f'printf "braid %s · cli-bridge %s · claude %s" "$({BRAID_HOME}/bin/braid --version)" '
                    f'"$(node -p \'require("{BRAID_BRIDGE}/package.json").version\')" "$(claude --version)"'),
        'tag': ' · braid-rpc · web off', 'stream': 'transcript.jsonl',
        'tool_count': f"cat {CLAUDE_TRANSCRIPTS} 2>/dev/null | grep -c '\"type\":\"tool_use\"'",
        'prepare': lambda f: f"printf %s {shlex.quote(braid_turn())} > {f['home']}/braid-turn.mjs",
        'run': (f'env BRAID_BIN={BRAID_HOME}/bin/braid node {{home}}/braid-turn.mjs --instruction {{home}}/instruction.md '
                '--out {home}/braid --state {home}/braid-state --stream {home}/braid-events.jsonl '
                '--runner claude-code --provider anthropic --model {model} --effort {effort}'),
        # Braid leaves its Bridge (and the Bridge its claude) running for a next client; stop them before the
        # transcript is read, then append Braid's own run summary as the stream's last line.
        'collect': ('for s in TERM KILL; do pkill -$s -f "dist/bin/braid.js rpc"; pkill -$s -f cli-bridge/bin/cli-bridge; '
                    'pkill -$s -f "^claude --print"; [ $s = TERM ] && sleep 3; done; '
                    f'cat {CLAUDE_TRANSCRIPTS} > {{home}}/transcript.jsonl 2>/dev/null; '
                    'python3 -c {braid_summary} >> {home}/transcript.jsonl'),
    },
}


def braid_turn():
    text = BRAID_TURN.read_text()
    if hashlib.sha256(text.encode()).hexdigest() != BRAID_TURN_SHA256:
        raise RuntimeError('braid-turn.mjs differs from the copy native_route.py seals')
    return text


# One line carrying Braid's run summary (status, Braid's own usage totals), appended to the transcript after exit.
BRAID_SUMMARY = shlex.quote(
    'import json\ntry:\n    s=json.load(open("/home/agent/cell/braid/summary.json"))\nexcept Exception as e:\n'
    '    s={"status":"no-summary","error":repr(e)}\n'
    'try:\n    s["response"]=open("/home/agent/cell/braid/assistant-output.txt").read()[-2000:]\nexcept OSError:\n    pass\n'
    'print(json.dumps({"type":"board.braid","summary":s}))')


def open_install_egress(d, box_id, hosts):
    """Strict egress plus the install hosts and the platform's implicit domains, until lock_egress closes it."""
    key = d.sandbox_key()
    policy = {'mode': 'strict', 'allowDomains': [*hosts, *BRAID_INSTALL_HOSTS], 'includeImplicitDomains': True}
    request = urllib.request.Request(f'{d.SANDBOX_URL}/v1/sandboxes/{box_id}/egress', method='PATCH',
                                     data=json.dumps(policy).encode(),
                                     headers={'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            return json.load(response)['egressPolicy']
    except (OSError, KeyError, ValueError) as error:
        raise d.Infra(f'install egress failed: {type(error).__name__}') from None

CODEX_SEAT_CONFIG = '''# Web search runs on the provider's side, outside the egress lock; board cells have no internet.
web_search = "disabled"
# One agent per cell, as the plain Codex setup on the Router.
[agents]
enabled = false
'''

# auth.json from the proxy placeholders only (the env names avoid CODEX_ACCESS_TOKEN, which codex reads as an
# agent identity token). The id token is an unsigned placeholder carrying only the access token's expiry.
CODEX_SEAT_AUTH = '''import base64, json, os, time
access, account = os.environ["CODEX_SEAT_TOKEN"], os.environ["CODEX_SEAT_ACCOUNT"]
exp = json.loads(base64.urlsafe_b64decode(access.split(".")[1] + "=="))["exp"]
claims = base64.urlsafe_b64encode(json.dumps({"sub": "sandbox-placeholder", "exp": exp}).encode()).decode().rstrip("=")
path = os.path.join(os.environ["CODEX_HOME"], "auth.json")
with open(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
    json.dump({"auth_mode": "chatgpt", "OPENAI_API_KEY": None, "tokens": {"id_token": "e30." + claims + ".placeholder",
               "access_token": access, "refresh_token": "", "account_id": account},
               "last_refresh": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}, f)
'''

CODEX_ROUTER_CONFIG = f'''model_provider = "tangle"
# Web search runs on the provider's side, outside the egress lock; board cells have no internet.
web_search = "disabled"
[model_providers.tangle]
name = "Tangle Router"
base_url = "{ROUTER}"
env_key = "{ROUTER_ENV}"
wire_api = "responses"
'''
# The Router serves Codex's multi-agent tools since tangle-router#1330 (17 Dec); before it refused them (503 "spend
# safety check failed"). Codex turns them on by default, so each setup states its mode: the plain Codex setup is
# one agent per cell (the board's baseline), and codex-router-subagents is the vendor's multi-agent mode.
CODEX_CONFIG = CODEX_ROUTER_CONFIG + '''# One agent per cell: the plain Codex setup.
[agents]
enabled = false
'''
CODEX_SUBAGENTS_CONFIG = CODEX_ROUTER_CONFIG + '''# Codex's own subagents: the multi-agent setup.
[agents]
enabled = true
'''

# One line naming the models OpenCode recorded per assistant message, appended to the stream after exit.
OPENCODE_EXPORT = shlex.quote(
    'import json,sys\nt=sys.stdin.read()\nd=json.loads(t[t.find("{"):])\n'
    'print(json.dumps({"type":"board.export","models":sorted({m["info"].get("providerID","")+"/"+m["info"].get("modelID","") '
    'for m in d.get("messages",[]) if m["info"].get("role")=="assistant"})}))')


def opencode_config(model):
    # Requests with tools would otherwise route to a flat subscription the Router reserves for customers (403
    # flat_plan_reserved_for_customers); excluding it keeps the same model on a per-token host (Fireworks).
    hosts = {'provider': {'ignore': ['zai']}}
    return {'provider': {'tangle': {'npm': '@ai-sdk/openai-compatible', 'name': 'Tangle Router',
                                    # Without limits OpenCode caps output at its default for an unknown model, and
                                    # GLM's reasoning hit it (finish reason length) before writing any code.
                                    'models': {model: {'options': hosts, 'limit': {'context': 1048576, 'output': GLM_OUTPUT}}},
                                    'options': {'apiKey': '{env:%s}' % ROUTER_ENV, 'baseURL': ROUTER}}},
            # No web: OpenCode's websearch and webfetch tools would otherwise run (3 searches in a GLM cell).
            'tools': {'websearch': False, 'webfetch': False},
            'model': f'tangle/{model}', 'small_model': f'tangle/{model}',
            'permission': {'*': 'allow', 'websearch': 'deny', 'webfetch': 'deny'},
            'autoupdate': False, 'share': 'disabled'}


def iso(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


# Characters of visible output per token: 1.70 on a finished Opus 5.5 Frontier-CS cell (25,920 chars, 15,245
# tokens); recalibrated from finished board cells before any capped cell is published.
VISIBLE_CHARS_PER_TOKEN = 1.70


def claude_stream(text):
    """Usage, tool calls and models from Claude Code stream-json, complete or cut at any line.

    A finished run's result event carries the authoritative totals (its usage and modelUsage). Per-message
    usage in the stream is written when a message starts, so its output count is the opening few tokens; a run
    cut at the wall cap therefore counts each message's input and cache tokens exactly and its output from the
    streamed thinking estimates plus those opening counts, and says so (outputSource).
    """
    messages, tools, models, result, seat, chars, results = {}, set(), set(), None, [], {}, []
    thinking_done, thinking_now = 0, 0
    for line in text.splitlines():
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue  # a line cut by the wall cap
        kind = event.get('type')
        if kind == 'system' and event.get('subtype') == 'thinking_tokens':
            thinking_now = max(thinking_now, int(event.get('estimated_tokens') or 0))
        elif kind == 'rate_limit_event':
            window = ((event.get('rate_limit_info') or {}).get('unifiedWindows') or {}).get('seven_day') or {}
            if 'utilization' in window:
                seat.append(window['utilization'])
        elif kind == 'assistant':
            message = event.get('message') or {}
            if message.get('id') and message['id'] not in messages:
                thinking_done += thinking_now  # the estimate belonged to this message
                thinking_now = 0
            if message.get('id') and isinstance(message.get('usage'), dict):
                messages[message['id']] = message['usage']
            if message.get('model'):
                models.add(message['model'])
            tools.update(block.get('id') for block in message.get('content') or [] if block.get('type') == 'tool_use')
            for block in message.get('content') or []:
                if block.get('type') == 'text':
                    size = len(block.get('text') or '')
                elif block.get('type') == 'tool_use':
                    size = len(json.dumps(block.get('input') or {}))
                else:
                    continue
                key = (message.get('id'), block.get('id') or block.get('type'), len(chars))
                chars[key] = size
        elif kind == 'result':
            result = event
            results.append(event)
    if result and all(isinstance(r.get('usage'), dict) for r in results):
        # Claude Code writes one result per turn segment: a background job finishing after the answer wakes the
        # agent again, and that segment's result carries only its own usage (total_cost_usd stays cumulative).
        # So the run's tokens are the sum over every result (dcdc-013 Opus, 16 Dec: 4 results, the last one
        # alone was 126 of 52,111 output tokens).
        total = {'input': 0, 'cacheRead': 0, 'cacheWrite': 0, 'output': 0}
        web = {'web_search_requests': 0, 'web_fetch_requests': 0}
        for event in results:
            usage = event['usage']
            total['input'] += int(usage.get('input_tokens') or 0)
            total['cacheRead'] += int(usage.get('cache_read_input_tokens') or 0)
            total['cacheWrite'] += int(usage.get('cache_creation_input_tokens') or 0)
            total['output'] += int(usage.get('output_tokens') or 0)
            for key in web:
                web[key] += int((usage.get('server_tool_use') or {}).get(key) or 0)
        source, in_flight = 'result', 0
    else:
        total = {'input': 0, 'cacheRead': 0, 'cacheWrite': 0, 'output': 0}
        for usage in messages.values():
            total['input'] += int(usage.get('input_tokens') or 0)
            total['cacheRead'] += int(usage.get('cache_read_input_tokens') or 0)
            total['cacheWrite'] += int(usage.get('cache_creation_input_tokens') or 0)
            total['output'] += int(usage.get('output_tokens') or 0)
        in_flight = thinking_now
        # Visible output (text and tool input) of finished messages, from its characters at the measured ratio of
        # finished board cells (VISIBLE_CHARS_PER_TOKEN); the ledger keeps the characters to re-price later.
        total['output'] += thinking_done + in_flight + round(sum(chars.values()) / VISIBLE_CHARS_PER_TOKEN)
        source, web = 'stream-estimate', {}
    return {'tokens': total, 'outputSource': source, 'inFlightOutputEstimate': in_flight,
            'seatWeekUtilization': seat, 'visibleOutputChars': sum(chars.values()), 'messages': len(messages), 'toolCalls': len(tools), 'models': sorted(models),
            'webSearchRequests': web.get('web_search_requests'), 'webFetchRequests': web.get('web_fetch_requests'),
            'listCostUsd': (result or {}).get('total_cost_usd'),
            'finished': result is not None, 'resultSubtype': (result or {}).get('subtype'),
            'response': str((result or {}).get('result') or '')[-2000:]}


def codex_rollout(text):
    """Usage, tool calls, models and seat windows from a Codex rollout file, complete or cut at any line.

    Codex writes one token_usage_record per finished model response (keyed by response_id). It records no
    running count for a response still in flight, so a capped cell's last response is uncounted here
    (inFlightOutputEstimate stays 0: the stream offers none)."""
    responses, tools, models, seat, done, response = {}, set(), set(), [], None, ''
    for line in text.splitlines():
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        payload = event.get('payload') or {}
        if event.get('type') == 'token_usage_record' and payload.get('response_id') and isinstance(payload.get('usage'), dict):
            responses[payload['response_id']] = payload['usage']
        elif event.get('type') == 'turn_context' and payload.get('model'):
            models.add(payload['model'])
        elif event.get('type') == 'response_item' and payload.get('type') in (
                'function_call', 'custom_tool_call', 'local_shell_call', 'web_search_call'):
            tools.add(payload.get('call_id') or payload.get('id'))
        elif event.get('type') == 'event_msg' and payload.get('type') == 'token_count':
            for window in ((payload.get('rate_limits') or {}).get(k) or {} for k in ('primary', 'secondary')):
                if window.get('window_minutes') == 10080 and 'used_percent' in window:
                    seat.append(window['used_percent'] / 100)
        elif event.get('type') == 'event_msg' and payload.get('type') in ('task_complete', 'turn_aborted'):
            done = payload['type']
            response = str(payload.get('last_agent_message') or '')
    total = {'input': 0, 'cacheRead': 0, 'cacheWrite': 0, 'output': 0}
    for usage in responses.values():
        cached = int(usage.get('cached_input_tokens') or 0)
        written = int(usage.get('cache_write_input_tokens') or 0)
        # OpenAI input_tokens include cached reads and writes; input here is the uncached rest, like Claude's.
        total['input'] += max(0, int(usage.get('input_tokens') or 0) - cached - written)
        total['cacheRead'] += cached
        total['cacheWrite'] += written
        total['output'] += int(usage.get('output_tokens') or 0)  # includes reasoning_output_tokens
    return {'tokens': total, 'inFlightOutputEstimate': 0, 'seatWeekUtilization': seat, 'messages': len(responses),
            'toolCalls': len(tools), 'models': sorted(models), 'finished': done == 'task_complete',
            'resultSubtype': done, 'response': response[-2000:], 'responseIds': sorted(responses)}


def opencode_stream(text):
    """Usage, tool calls and models from `opencode run --format json`, complete or cut at any line.

    Each step_finish carries its message's tokens; a message cut by the wall cap has none, and the stream
    carries no running count, so inFlightOutputEstimate stays 0."""
    steps, tools, models, last, response, open_step = {}, set(), set(), None, '', False
    for line in text.splitlines():
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        part = event.get('part') or {}
        if event.get('type') == 'step_start':
            open_step = True
        elif event.get('type') == 'step_finish' and isinstance(part.get('tokens'), dict):
            steps[part.get('id') or len(steps)] = (part.get('messageID'), part['tokens'])
            last, open_step = part.get('reason'), False
        elif event.get('type') == 'tool_use' and part.get('callID'):
            tools.add(part['callID'])
        elif event.get('type') == 'text':
            response = str(part.get('text') or '')
        elif event.get('type') == 'board.export':
            models.update(event.get('models') or [])
    total = {'input': 0, 'cacheRead': 0, 'cacheWrite': 0, 'output': 0}
    for _, tokens in steps.values():
        cache = tokens.get('cache') or {}
        total['input'] += int(tokens.get('input') or 0)
        total['cacheRead'] += int(cache.get('read') or 0)
        total['cacheWrite'] += int(cache.get('write') or 0)
        total['output'] += int(tokens.get('output') or 0) + int(tokens.get('reasoning') or 0)
    finished = last is not None and last != 'tool-calls' and not open_step
    return {'tokens': total, 'inFlightOutputEstimate': 0, 'seatWeekUtilization': [],
            'messages': len({m for m, _ in steps.values()}), 'toolCalls': len(tools), 'models': sorted(models),
            'finished': finished, 'resultSubtype': last, 'response': response[-2000:]}


def braid_transcript(text):
    """Usage, tool calls and models from Claude Code session transcripts, with Braid's summary line at the end.

    Unlike stream-json, a transcript writes each content block as its own line carrying its message's final
    usage, so one usage per message id is the message's whole count; nothing is estimated. A turn cut at the wall
    cap counts every message that ended; the one in flight has no line yet (inFlightOutputEstimate stays 0)."""
    messages, tools, models, web, summary = {}, set(), set(), {'search': 0, 'fetch': 0}, {}
    for line in text.splitlines():
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        if event.get('type') == 'board.braid':
            summary = event.get('summary') or {}
            continue
        if event.get('type') != 'assistant':
            continue
        message = event.get('message') or {}
        if message.get('model') and message['model'] != '<synthetic>':
            models.add(message['model'])
        if message.get('id') and isinstance(message.get('usage'), dict):
            messages[message['id']] = message['usage']
        tools.update(b.get('id') for b in message.get('content') or [] if b.get('type') == 'tool_use')
    total = {'input': 0, 'cacheRead': 0, 'cacheWrite': 0, 'output': 0}
    for usage in messages.values():
        total['input'] += int(usage.get('input_tokens') or 0)
        total['cacheRead'] += int(usage.get('cache_read_input_tokens') or 0)
        total['cacheWrite'] += int(usage.get('cache_creation_input_tokens') or 0)
        total['output'] += int(usage.get('output_tokens') or 0)
        server = usage.get('server_tool_use') or {}
        web['search'] += int(server.get('web_search_requests') or 0)
        web['fetch'] += int(server.get('web_fetch_requests') or 0)
    return {'tokens': total, 'outputSource': 'transcript', 'inFlightOutputEstimate': 0, 'seatWeekUtilization': [],
            'messages': len(messages), 'toolCalls': len(tools), 'models': sorted(models),
            'webSearchRequests': web['search'], 'webFetchRequests': web['fetch'],
            'braidUsage': summary.get('usage'), 'approvals': summary.get('approvals'),
            'finished': summary.get('status') == 'completed', 'resultSubtype': summary.get('status'),
            'response': str(summary.get('response') or '')[-2000:]}


PARSERS = {'braid': braid_transcript, 'claude-code': claude_stream, 'codex': codex_rollout, 'codex-router': codex_rollout, 'codex-router-subagents': codex_rollout, 'opencode-glm': opencode_stream}


def tool_grep(harness):
    return f"grep -c '{harness['tool_line']}' {HOME}/stream.jsonl 2>/dev/null"


def run_native(d, plan, setup, task_dir, attempt, evidence):
    """d is the running driver module, so Infra and Refusal stay the classes its main() catches."""
    limits = plan['config']['limits']
    suite = plan['config']['suite']['id']
    layout = next((make(task_dir) for prefix, make in d.LAYOUTS.items() if suite.startswith(prefix)), None)
    wall = layout.wall(limits) if layout else int(limits['wallSeconds'])
    cpus, memory = (layout.cpus, layout.memory) if layout else (d.BOX_CPUS, d.BOX_MEMORY_MB)
    calls = int(limits['calls'])
    harness = HARNESSES[setup['harness']]
    name = f'{d.NAME_PREFIX}-agent-{attempt}'
    common = [*(layout.create_args() if layout else ['--cpu', cpus, '--memory', memory, '--disk', 10]),
              '--lifetime', f'{wall + 1200}s', '--idle-timeout', '30m',
              '--no-in-box-preview', '--timeout', 120000]
    if harness.get('router'):
        # Per-token Router cells: no seat, no platform backend; the box runs the CLI against the Router only.
        hosts = [ROUTER_HOST]
        custody = {'envName': ROUTER_ENV, 'secretRef': {'kind': 'secret-ref', 'key': ROUTER_SECRET},
                   'presentation': {'type': 'bearer'}, 'hosts': [ROUTER_HOST]}
        d.write(evidence / 'seat.json', {'backend': setup['harness'], 'provider': 'tangle-router',
                                         'account': ROUTER_SECRET, 'custody': 'proxy'})
        def create(box_name):
            return json.loads(d.tangle('sandbox', 'create', '--name', box_name, *common, '--proxy-secret',
                                       json.dumps(custody), '--allow-domain', *hosts, timeout=300).stdout)['id']
        suffix = NATIVE + ' · router' + harness.get('tag', '')
    else:
        seat_route = harness.get('route', setup['harness'])
        route = {**d.ROUTES[seat_route], 'harness': seat_route}
        deadline = datetime.fromtimestamp(time.time() + wall + 1800, timezone.utc).isoformat().replace('+00:00', 'Z')
        credential = d.resolve_seat(route, setup['model'], f"board-{plan['config']['id']}-{attempt}", deadline)
        if 'cliAuth' not in credential:
            raise d.Infra('seat resolution returned no subscription credential')
        secret = credential['cliAuth']['secretEnv']
        ref = {'kind': 'secret-ref', 'key': secret}
        custody = harness['binds'](ref) if harness.get('binds') else {
            'envName': harness['env'], 'secretRef': ref, 'presentation': {'type': 'bearer'}, 'hosts': harness['custody_hosts']}
        hosts = list(route['hosts'])
        d.write(evidence / 'seat.json', {'backend': setup['harness'], 'provider': route['provider'],
                                         'account': credential['cliAuth']['account'], 'custody': 'proxy',
                                         # A harness installed in the box had egress open for its install only.
                                         **({'install': {'command': harness['install'],
                                                         'egressDuringInstall': [*hosts, *BRAID_INSTALL_HOSTS, 'implicit'],
                                                         'egressAfter': hosts}} if harness.get('install') else {})})
        def create(box_name):
            return json.loads(d.tangle(
                'sandbox', 'create', '--name', box_name, '--backend', route.get('backend', route['harness']),
                '--backend-model', f"{route['provider']}/{setup['model']}", '--reasoning-effort', limits['effort'],
                *common, '--cli-auth', secret, '--proxy-secret', json.dumps(custody),
                '--allow-domain', *hosts, timeout=300).stdout)['id']
        suffix = NATIVE + harness.get('tag', '')
    # A box short of its CPUs is replaced before the agent starts, so a refusal costs box time and no model
    # spend. BOARD_AGENT_BOX_TRIES (default 1) sets how many boxes a cell may try, a minute apart.
    tries = int(os.environ.get('BOARD_AGENT_BOX_TRIES', '1'))
    install_failed = False
    for try_no in range(1, tries + 1):
        box_id = create(name if try_no == 1 else f'{name}-{try_no}')
        d.write(evidence / 'agent-box.json', {'id': box_id, 'name': name, 'try': try_no})
        try:
            if harness.get('install'):
                # Installed before the lock, so the agent never runs with more than the model's hosts.
                opened = open_install_egress(d, box_id, hosts)
                begun = time.monotonic()
                done = d.tangle('exec', '--timeout', 600000, box_id, '--', 'sh', '-c',
                                f'{harness["install"]} > /tmp/harness-install.log 2>&1; echo $?', timeout=660)
                status = (json.loads(done.stdout or '{}').get('stdout') or '').strip()
                with open(evidence / 'agent-install.jsonl', 'a') as installed:
                    installed.write(json.dumps({'box': box_id, 'command': harness['install'], 'egress': opened,
                                                'exit': status, 'seconds': round(time.monotonic() - begun, 1)}) + '\n')
                if status != '0':
                    log = json.loads(d.tangle('exec', box_id, '--', 'sh', '-c', 'tail -c 300 /tmp/harness-install.log',
                                              timeout=120, check=False).stdout or '{}').get('stdout', '')
                    # Not a capacity fault: another box would fail the same way (16 Dec: five boxes, 421 from the
                    # npm mirror), so the cell stops here instead of trying its next box.
                    install_failed = True
                    raise d.Infra(f'harness install exit {status}: {log.strip()[-300:]}')
            d.lock_egress(box_id, hosts, evidence)
            d.check_box(box_id, evidence, 'agent', cpus=cpus, memory=memory)
            break
        except d.Infra as error:
            d.tangle('sandbox', 'delete', '--force', box_id, timeout=180, check=False)
            with open(evidence / 'agent-refused-boxes.jsonl', 'a') as refused:
                refused.write(json.dumps({'box': box_id, 'try': try_no, 'error': str(error)}) + '\n')
            for record in ('agent-box.json', 'agent-resources.json', 'egress.json'):
                if (evidence / record).exists():
                    (evidence / record).rename(evidence / record.replace('.json', f'.refused-{try_no}.json'))
            if try_no == tries or install_failed:
                raise
            time.sleep(60)
        except BaseException:
            d.tangle('sandbox', 'delete', '--force', box_id, timeout=180, check=False)
            raise
    try:

        def sh(command, timeout=120, check=True):
            done = d.tangle('exec', '--timeout', timeout * 1000, box_id, '--', 'sh', '-c', command,
                            timeout=timeout + 60, check=check)
            if done.stdout.strip():
                return json.loads(done.stdout)
            # An exec that printed nothing failed before the box answered; keep why (callers read stdout only).
            return {'execExit': done.returncode, 'execStderr': (done.stderr or '')[-500:]}

        version = (sh(harness['version']).get('stdout') or '').strip()
        revision = version + suffix
        if revision != setup['revision']:
            raise d.Refusal(f'harness revision {revision!r} differs from the plan {setup["revision"]!r}')
        workdir = layout.workdir if layout else d.WORKDIR
        sh(f'mkdir -p {workdir} {HOME}')
        if layout:
            (evidence / 'instruction.md').write_text(layout.upload(d, box_id, sh, evidence))
            d.tangle('fs', 'upload', box_id, evidence / 'instruction.md', f'{HOME}/instruction.md', timeout=120)
        else:
            for file in ('statement.txt', 'AGENT.md'):
                d.tangle('fs', 'upload', box_id, task_dir / 'environment' / file, f'{d.WORKDIR}/{file}', timeout=120)
            d.tangle('fs', 'upload', box_id, task_dir / 'instruction.md', f'{HOME}/instruction.md', timeout=120)
        fields = {'home': HOME, 'model': setup['model'], 'effort': limits['effort'], 'wall': wall}
        if harness.get('prepare'):
            sh(harness['prepare'](fields))
        command = harness['run'].format(**fields)
        collect = harness.get('collect', '').format(**fields, export=OPENCODE_EXPORT, braid_summary=BRAID_SUMMARY)
        stream = harness.get('stream', 'stream.jsonl')
        # The wall cap is the agent's budget: GNU timeout stops the CLI (TERM 30 s before the cap, KILL 15 s
        # later, so the measured wall stays inside it), and the stream on disk keeps every message's usage.
        runner = '\n'.join([
            '#!/bin/sh', f'cd {workdir}', *([layout.env_line(), f'echo "$PATH" > {HOME}/path.txt'] if layout else []),
            'now() { python3 -c "import time; print(int(time.time()*1000))"; }',
            f'now > {HOME}/started',
            f'timeout -k 15 {wall - 30} {command} > {HOME}/stream.jsonl 2> {HOME}/stderr.txt < /dev/null &',
            'agent=$!',
            # The call cap is enforced during the run, not only at admission: a watcher counts tool calls in the
            # stream (one per matching event line) and stops the CLI the way the wall cap does.
            *([f'( while kill -0 $agent 2>/dev/null; do sleep 5; '
               f'n=$({harness.get("tool_count") or tool_grep(harness)}); [ "${{n:-0}}" -ge {calls - 1} ] && '
               f'touch {HOME}/callcap && pkill -TERM -P $agent; done ) &'] if harness.get('tool_line') or harness.get('tool_count') else []),
            'wait $agent', f'echo $? > {HOME}/exit.tmp', f'now > {HOME}/ended', *([collect] if collect else []),
            f'mv {HOME}/exit.tmp {HOME}/exit', ''])
        (evidence / 'agent-runner.sh').write_text(runner)
        d.tangle('fs', 'upload', box_id, evidence / 'agent-runner.sh', f'{HOME}/run.sh', timeout=120)
        if layout and layout.start == 'spawn':
            # A process started in the background of an exec dies with the exec in some images; spawn detaches.
            d.tangle('process', 'spawn', '--env', 'HOME=/home/agent', '--cwd', HOME, box_id, f'/bin/sh {HOME}/run.sh',
                     timeout=120)
        else:
            sh(f'setsid nohup sh {HOME}/run.sh > /dev/null 2>&1 < /dev/null &')
        give_up = time.monotonic() + wall + 180
        stopped_by_runner = False
        while True:
            time.sleep(POLL_SECONDS)
            probe = sh(f'cat {HOME}/exit 2>/dev/null || true', check=False)
            if (probe.get('stdout') or '').strip():
                break
            if time.monotonic() > give_up:
                if stopped_by_runner:
                    raise d.Infra('harness passed its wall cap without exiting, and the runner could not stop it')
                # The box's own script did not finish within the cap. This was first seen on 16 Dec: a Braid
                # hardware cell ran its full hour and never wrote exit, and its box was deleted with no record of
                # why. Enforce the cap from outside instead of discarding the paid turn: record what was still
                # running, stop it, collect the stream under a time limit, and grade the turn as capped.
                stopped_by_runner = True
                # pkill -f matches whole command lines, the shell running it included, so the patterns are
                # bracketed and the collect step runs from a file, never as text on a command line.
                # Each step's result is kept: on 16 Dec a Claude Code hardware cell's box answered none of these
                # execs and the attempt kept no record of why (dcdc-014, 18:32Z).
                trail = [sh(f'ps -eo pid,ppid,etimes,stat,args > {HOME}/ps-at-cap.txt 2>&1; '
                            f'printf %s {shlex.quote(collect)} > {HOME}/collect.sh', check=False)]
                trail.append(sh(f'pkill -KILL -f "/bin/s[h] {HOME}/run.sh"; pkill -KILL -f "^timeou[t] -k 15 "; '
                   + (f'timeout 90 sh {HOME}/collect.sh; ' if collect else '')
                   + f'[ -s {HOME}/ended ] || python3 -c "import time; print(int(time.time()*1000))" > {HOME}/ended; '
                   f'echo 124 > {HOME}/exit', check=False, timeout=180))
                fetched = d.tangle('fs', 'download', box_id, f'{HOME}/ps-at-cap.txt', evidence / 'agent-ps-at-cap.txt',
                                   timeout=120, check=False)
                d.write(evidence / 'agent-cap-stop.json', {'at': time.time(), 'steps': trail,
                                                           'download': getattr(fetched, 'returncode', None)})
                give_up = time.monotonic() + 120
        exit_code = int(probe['stdout'].strip())
        times = sh(f'cat {HOME}/started {HOME}/ended')['stdout'].split()
        started_ms, ended_ms = int(times[0]), int(times[1])
        d.record_box_end(box_id, evidence, 'agent', cpus)
        if layout:
            d.tangle('fs', 'download', box_id, f'{HOME}/path.txt', evidence / 'agent-path.txt', timeout=120, check=False)
        for file in dict.fromkeys(('stream.jsonl', 'stderr.txt', stream)):
            d.tangle('fs', 'download', box_id, f'{HOME}/{file}', evidence / f'agent-{file}', timeout=300)
        parsed = PARSERS[setup['harness']]((evidence / f'agent-{stream}').read_text(errors='replace'))
        call_capped = sh(f'test -e {HOME}/callcap && echo y', check=False).get('stdout', '').strip() == 'y'
        capped = exit_code in (124, 137) or call_capped
        d.write(evidence / 'agent-turn.json', {'exit': exit_code, 'capped': capped, 'stoppedByRunner': stopped_by_runner,
                                               'cappedBy': 'calls' if call_capped else 'wall' if capped else None, **{
            k: parsed.get(k) for k in ('tokens', 'outputSource', 'visibleOutputChars', 'inFlightOutputEstimate',
                                       'seatWeekUtilization', 'webSearchRequests', 'webFetchRequests', 'listCostUsd',
                                       'messages', 'toolCalls', 'models', 'finished', 'resultSubtype')},
            **{k: parsed[k] for k in ('braidUsage', 'approvals') if k in parsed}})
        if not parsed['messages']:
            # No model message at all is a harness or seat fault, never the setup's outcome.
            errors = [line for line in (evidence / 'agent-stream.jsonl').read_text(errors='replace').splitlines()
                      if '"type":"error"' in line or '"type":"turn.failed"' in line]
            raise d.Infra(f'harness exit {exit_code} with no model message: '
                          + (errors[-1][-400:] if errors else '')
                          + (evidence / 'agent-stderr.txt').read_text(errors='replace')[-300:])
        if not capped and not parsed['finished']:
            raise d.Infra(f'harness exit {exit_code} before its result event')
        # A turn the harness ended on an error (provider refusal, transport failure) is not the setup's answer:
        # without this a refused request read as a declined task and was graded zero.
        stream_text = (evidence / 'agent-stream.jsonl').read_text(errors='replace')
        failed = [line for line in stream_text.splitlines() if '"type":"turn.failed"' in line
                  or (line.startswith('{"type":"error"') and setup['harness'] != 'claude-code')]
        if not capped and (exit_code != 0 or failed):
            raise d.Infra(f'harness exit {exit_code} on a failed turn: ' + (failed[-1][-400:] if failed else ''))
        candidate = evidence / 'candidate'
        if layout:
            if not layout.collect(d, box_id, sh, evidence):
                candidate.write_bytes(b'')
        else:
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
            'billing': 'router' if harness.get('router') else 'subscription',
            'startedAt': iso(started_ms), 'endedAt': iso(ended_ms), 'agentWallMs': max(1, ended_ms - started_ms),
            'calls': parsed['toolCalls'] + 1, 'tokens': parsed['tokens'],
        }
    finally:
        d.tangle('sandbox', 'delete', '--force', box_id, timeout=180, check=False)
