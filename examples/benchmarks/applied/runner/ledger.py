"""Durable per-cell ledger for the applied boards: nothing lost, nothing paid for twice.

Every attempt the driver ends (graded, infrastructure failure or refusal) is appended, the moment it ends, to
an append-only JSONL ledger in the private results repository, and its artifacts are copied to
/mnt/traces/applied-boards/<board>/<cell-key>/<attempt>/ with each file's sha256 in the ledger line. The ledger
is committed and pushed every PUSH_EVERY graded cells and at the end of every batch (`ledger.py push`).

Before spending anything on a cell, the driver asks prior(): a graded record for the same sealed plan and cell
is restored from its stored artifacts instead of run again, so a crash, a restart, a lost run directory or a
seat move never reruns a graded cell.

Usage: ledger.py push | ledger.py project <plan.json> <cap-usd> | ledger.py status <plan.json>
       ledger.py reprice <plan.json> <attempt>   (re-read a graded attempt's stored stream; see reprice())
"""
import fcntl
import hashlib
import json
import os
import shutil
import subprocess
import sys
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

RESULTS = Path(os.environ.get('BOARD_RESULTS', '/home/drew/lanes/applied-boards/results'))
ARTIFACTS = Path(os.environ.get('BOARD_ARTIFACTS', '/mnt/traces/applied-boards'))
PUSH_EVERY = 10
# 0 keeps the ledger local (a play check's scratch results): nothing is committed or pushed.
PUSH = os.environ.get('BOARD_RESULTS_PUSH', '1') != '0'
# Branch and subdirectory of the results repository, so another lane (climb/) shares the writer, not the ledger.
BRANCH = os.environ.get('BOARD_RESULTS_BRANCH', 'main')
LEDGERS = os.environ.get('BOARD_RESULTS_SUBDIR', 'ledgers')
SKIP = {'grader.tar.gz'}  # the grader bundle is identical for every cell; its sha256 is still recorded


def cell_key(cell):
    return f"{cell['task']}__{cell['setup']}__r{cell['repetition']}" + ('__replay' if cell.get('replay') else '')


def cell_digest(envelope, cell, legacy=False):
    """The frozen inputs of one cell: suite, grader, limits, its setup and its task's digest.
    Each row still records its driver digest; a runner fix that leaves these inputs alone keeps graded cells. A graded cell is reused under any plan with the same inputs, so adding a setup, a task or a repetition to a board
    later never reruns or invalidates the cells already graded. The repetition index is part of the cell's key; the
    board's total repetition count is not an input to any one cell, so it is left out. Rows written before that
    (16 Dec, every board at one repetition) carry the legacy digest, which hashed repetitions: 1."""
    plan = envelope['plan']
    config = plan['config']
    frozen = {key: config[key] for key in ('suite', 'grader', 'limits') if key in config}
    if legacy:
        frozen['repetitions'] = 1
    frozen['setup'] = next(s for s in config['setups'] if s['id'] == cell['setup'])
    frozen['task'] = next(t for t in plan['tasks'] if t['id'] == cell['task'])
    return 'sha256:' + hashlib.sha256(json.dumps(frozen, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def cell_digests(envelope, cell):
    """Every digest a graded row of this cell may carry: the current one and, for repetition 0, the legacy one."""
    digests = {cell_digest(envelope, cell)}
    if cell.get('repetition', 0) == 0:
        digests.add(cell_digest(envelope, cell, legacy=True))
    return digests

def plan_cells(envelope):
    plan = envelope['plan']
    return [{'task': t['id'], 'setup': s['id'], 'repetition': r} for t in plan['tasks']
            for s in plan['config']['setups'] for r in range(plan['config']['repetitions'])]


def ledger_file(board):
    return RESULTS / LEDGERS / f'{board}.jsonl'


def sha256(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as f:
        for block in iter(lambda: f.read(1 << 20), b''):
            digest.update(block)
    return digest.hexdigest()


@contextmanager
def locked():
    RESULTS.mkdir(parents=True, exist_ok=True)
    with open(RESULTS / '.lock', 'w') as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)
        yield


@contextmanager
def cell_lock(envelope, cell):
    home = ARTIFACTS / envelope['plan']['config']['id'] / cell_key(cell)
    home.mkdir(parents=True, exist_ok=True)
    with open(home / '.lock', 'w') as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)
        yield


def rows(board):
    path = ledger_file(board)
    if not path.exists():
        return []
    out = []
    for line in path.read_text().splitlines():
        try:
            out.append(json.loads(line))
        except json.JSONDecodeError:
            continue  # never rewrite the ledger; a torn final line is skipped
    return out


def list_usd(price, tokens):
    return (tokens['input'] * price['input'] + tokens['cacheRead'] * price['cacheRead'] +
            tokens['cacheWrite'] * price['cacheWrite'] + tokens['output'] * price['output']) / 1e6


def prior(envelope, cell):
    """The latest graded record for this cell under the same frozen inputs whose artifacts still verify, or None."""
    board, key, digests = envelope['plan']['config']['id'], cell_key(cell), cell_digests(envelope, cell)
    for row in reversed(rows(board)):
        if row['outcome'] == 'graded' and row['cellKey'] == key and row.get('cellDigest') in digests:
            home = Path(row['artifactDir'])
            if all((home / name).exists() and sha256(home / name) == digest
                   for name, digest in row['artifacts'].items() if name not in SKIP) and admissible(home):
                return row
    return None


def admissible(home):
    """Whether a stored receipt could pass grid's admission: graded, with a served model and model usage.

    A graph that failed before 1624 was recorded graded with servedModel '' and no tokens (17 Dec proof attempt
    31c9e1f2); restoring it would hand grid a receipt its schema refuses, so the cell runs again instead."""
    try:
        receipt = json.loads((home / 'receipt.json').read_text())
    except (OSError, ValueError):
        return False
    tokens = receipt.get('tokens') or {}
    return (receipt.get('status') == 'graded' and bool(receipt.get('servedModel')) and bool(receipt.get('harnessRevision'))
            and any(isinstance(n, int) and n > 0 for n in tokens.values()))


def restore(row, evidence, envelope):
    """Copy a graded attempt's stored artifacts into a new attempt directory, verifying every digest.

    prior() only returns a row whose cell digest (suite, grader, limits, setup, task) equals this plan's, so the
    cell ran under the same frozen inputs. When the plan was resealed since (a runner fix changes the driver's
    digest), the receipt is bound to the current plan and restored-from.json names the plan and driver that
    produced it, so the board's method notes can list every driver behind its cells."""
    home = Path(row['artifactDir'])
    for name, digest in row['artifacts'].items():
        if name in SKIP:
            continue
        shutil.copy2(home / name, evidence / name)
        if sha256(evidence / name) != digest:
            raise RuntimeError(f'stored artifact {name} changed')
    receipt_file = Path(evidence) / 'receipt.json'
    receipt = json.loads(receipt_file.read_text())
    if receipt.get('plan') != envelope['digest']:
        (Path(evidence) / 'restored-from.json').write_text(json.dumps(
            {'plan': receipt.get('plan'), 'driverDigest': row.get('driverDigest'), 'attempt': row['attempt'],
             'cellDigest': row['cellDigest']}, indent=1) + '\n')
        receipt['plan'] = envelope['digest']
        receipt_file.write_text(json.dumps(receipt, indent=1) + '\n')


def record(envelope, cell, attempt, evidence, outcome, error=None):
    """Append one ended attempt to the ledger and store its artifacts. Called for every outcome."""
    plan = envelope['plan']
    board, key = plan['config']['id'], cell_key(cell)
    home = ARTIFACTS / board / key / attempt
    home.mkdir(parents=True, exist_ok=True)
    artifacts = {}
    for path in sorted(Path(evidence).iterdir()):
        if path.is_file():
            artifacts[path.name] = sha256(path)
            if path.name not in SKIP:
                shutil.copy2(path, home / path.name)
    receipt = json.loads((Path(evidence) / 'receipt.json').read_text()) if outcome == 'graded' else {}
    setup = next(s for s in plan['config']['setups'] if s['id'] == cell['setup'])

    def read(name):
        try:
            return json.loads((Path(evidence) / name).read_text())
        except (OSError, json.JSONDecodeError):
            return {}

    turn = read('agent-turn.json')
    row = {
        'at': datetime.now(timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z'),
        'board': board, 'configDigest': envelope['digest'], 'cellDigest': cell_digest(envelope, cell),
        'driverDigest': plan.get('driverDigest'),
        'cellKey': key, 'cell': cell, 'attempt': attempt, 'outcome': outcome, 'error': error,
        'task': cell['task'], 'setup': cell['setup'], 'repetition': cell['repetition'],
        'boxes': {role: read(f'{role}-resources.json') or None for role in ('agent', 'agent-end', 'grade')},
        'score': receipt.get('score'), 'submission': receipt.get('submission'),
        'tokens': receipt.get('tokens') or turn.get('tokens'),
        'listUsd': round(list_usd(setup['price'], receipt['tokens']), 6) if receipt else None,
        'priceSource': setup['price']['source'], 'agentWallMs': receipt.get('agentWallMs'),
        'capped': turn.get('capped'), 'calls': receipt.get('calls'),
        'seat': {**read('seat.json'), 'pin': os.environ.get('BOARD_SEAT'),
                 'weekUtilization': turn.get('seatWeekUtilization')},
        'sandboxId': receipt.get('sandboxId'), 'checkerSandboxId': receipt.get('checkerSandboxId'),
        'artifactDir': str(home), 'artifacts': artifacts,
    }
    with locked():
        path = ledger_file(board)
        path.parent.mkdir(parents=True, exist_ok=True)
        with open(path, 'a') as f:
            f.write(json.dumps(row, sort_keys=True) + '\n')
            f.flush()
            os.fsync(f.fileno())
        if PUSH and outcome == 'graded' and unpushed() >= PUSH_EVERY:
            push_locked()
    return row


def git(*args, check=True):
    return subprocess.run(['git', '-C', str(RESULTS), *args], capture_output=True, text=True, check=check)


def unpushed():
    """Graded lines appended since the last pushed commit, across every ledger."""
    count = 0
    for path in (RESULTS / LEDGERS).glob('*.jsonl'):
        # Against the remote branch, so a commit whose push failed is still counted and pushed next time.
        shown = git('show', f'origin/{BRANCH}:{LEDGERS}/{path.name}', check=False)
        pushed = len(shown.stdout.splitlines()) if shown.returncode == 0 else 0
        count += sum('"outcome": "graded"' in line for line in path.read_text().splitlines()[pushed:])
    return count


def push_locked():
    git('add', LEDGERS)
    if git('diff', '--cached', '--quiet', check=False).returncode != 0:
        git('commit', '-q', '-m', 'Append board cells to the ledger')
    if git('rev-list', '--count', f'origin/{BRANCH}..HEAD', check=False).stdout.strip() in ('', '0') and \
            git('rev-parse', '--verify', '-q', f'origin/{BRANCH}', check=False).returncode == 0:
        return False
    # A failed push leaves the commit local; the next push sends it. The ledger file itself is already durable.
    return git('push', '-q', 'origin', f'HEAD:{BRANCH}', check=False).returncode == 0


def project(plan_file, cap):
    """Projected list cost of a plan's remaining cells from measured per-setup means; refuse past the cap."""
    envelope = json.loads(Path(plan_file).read_text())
    plan = envelope['plan']
    board = plan['config']['id']
    wanted = {d for c in plan_cells(envelope) for d in cell_digests(envelope, c)}
    done = {r['cellKey'] for r in rows(board) if r['outcome'] == 'graded' and r.get('cellDigest') in wanted}
    spent = sum(r['listUsd'] or 0 for r in rows(board) if r['outcome'] == 'graded')
    # Measured means come from every graded cell in any ledger with the same setup id and model.
    means = {}
    for path in (RESULTS / LEDGERS).glob('*.jsonl'):
        for r in rows(path.stem):
            if r['outcome'] == 'graded' and r['listUsd'] is not None:
                means.setdefault(r['setup'], []).append(r['listUsd'])
    remaining, lines, unknown = 0.0, [], []
    for setup in plan['config']['setups']:
        todo = sum(1 for t in plan['tasks'] for rep in range(plan['config']['repetitions'])
                   if cell_key({'task': t['id'], 'setup': setup['id'], 'repetition': rep}) not in done)
        seen = means.get(setup['id'])
        if not seen:
            unknown.append(setup['id'])
            continue
        mean = sum(seen) / len(seen)
        remaining += todo * mean
        lines.append(f"  {setup['id']}: {todo} cells x ${mean:.2f} (n={len(seen)}) = ${todo * mean:,.2f}")
    print(f'board {board}: spent ${spent:,.2f} list; remaining projection ${remaining:,.2f}; cap ${cap:,.2f}')
    print('\n'.join(lines))
    if unknown:
        print('  no measured cell yet for: ' + ', '.join(unknown))
    return spent, remaining


def reprice(envelope, attempt):
    """Append a corrected graded row for a stored attempt whose token counts the route under-read.

    The stream the agent wrote is re-read with the route's current parser (claude_stream). The attempt's
    artifacts are copied to a new attempt directory with receipt.json and agent-turn.json carrying the corrected
    tokens, and a graded row pointing back at the old attempt (repricedFrom) is appended. The old row stays (the
    ledger is append-only) and prior() picks the newest, so no cell is run again to fix a receipt.
    """
    board = envelope['plan']['config']['id']
    old = next(r for r in reversed(rows(board)) if r['attempt'] == attempt and r['outcome'] == 'graded')
    here = Path(__file__).resolve().parent
    sys.path.insert(0, str(here))
    from native_route import claude_stream
    source = Path(old['artifactDir'])
    parsed = claude_stream((source / 'agent-stream.jsonl').read_text())
    if parsed['outputSource'] != 'result':
        raise SystemExit(f'{attempt}: the stored stream has no finished result to reprice from')
    new_attempt = str(__import__('uuid').uuid4())
    home = ARTIFACTS / board / old['cellKey'] / new_attempt
    home.mkdir(parents=True)
    for path in sorted(source.iterdir()):
        if path.is_file():
            shutil.copy2(path, home / path.name)
    receipt = json.loads((home / 'receipt.json').read_text())
    receipt['tokens'] = parsed['tokens']
    (home / 'receipt.json').write_text(json.dumps(receipt, indent=2) + '\n')
    turn = json.loads((home / 'agent-turn.json').read_text())
    turn.update({k: parsed[k] for k in ('tokens', 'listCostUsd', 'messages', 'toolCalls')})
    (home / 'agent-turn.json').write_text(json.dumps(turn, indent=2) + '\n')
    setup = next(s for s in envelope['plan']['config']['setups'] if s['id'] == old['setup'])
    row = {**old, 'at': datetime.now(timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z'),
           'attempt': new_attempt, 'artifactDir': str(home), 'tokens': parsed['tokens'],
           'listUsd': round(list_usd(setup['price'], parsed['tokens']), 6), 'repricedFrom': attempt,
           'artifacts': {**old['artifacts'], 'receipt.json': sha256(home / 'receipt.json'),
                         'agent-turn.json': sha256(home / 'agent-turn.json')}}
    with locked():
        with open(ledger_file(board), 'a') as f:
            f.write(json.dumps(row, sort_keys=True) + '\n')
            f.flush()
            os.fsync(f.fileno())
    return row


def rebill(envelope, attempt):
    """Append a corrected graded row for a stored attempt whose receipt names the wrong billing.

    Receipts written before the route reported billing all said 'subscription', Router cells included (16 Dec,
    hardware-bench read 35 Codex receipts). The billing comes from the setup's harness: a harness that calls the
    Router bills the Router key. As with reprice, the artifacts are copied to a new attempt with the corrected
    receipt and a row pointing back (rebilledFrom) is appended; nothing is run again.
    """
    board = envelope['plan']['config']['id']
    old = next(r for r in reversed(rows(board)) if r['attempt'] == attempt and r['outcome'] == 'graded')
    here = Path(__file__).resolve().parent
    sys.path.insert(0, str(here))
    from native_route import HARNESSES
    setup = next(s for s in envelope['plan']['config']['setups'] if s['id'] == old['setup'])
    billing = 'router' if HARNESSES.get(setup.get('harness'), {}).get('router') else 'subscription'
    source = Path(old['artifactDir'])
    receipt = json.loads((source / 'receipt.json').read_text())
    if receipt.get('billing') == billing:
        raise SystemExit(f'{attempt}: the receipt already says {billing}')
    new_attempt = str(__import__('uuid').uuid4())
    home = ARTIFACTS / board / old['cellKey'] / new_attempt
    home.mkdir(parents=True)
    for path in sorted(source.iterdir()):
        if path.is_file():
            shutil.copy2(path, home / path.name)
    receipt['billing'] = billing
    (home / 'receipt.json').write_text(json.dumps(receipt, indent=2) + '\n')
    row = {**old, 'at': datetime.now(timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z'),
           'attempt': new_attempt, 'artifactDir': str(home), 'billing': billing, 'rebilledFrom': attempt,
           'artifacts': {**old['artifacts'], 'receipt.json': sha256(home / 'receipt.json')}}
    with locked():
        with open(ledger_file(board), 'a') as f:
            f.write(json.dumps(row, sort_keys=True) + '\n')
            f.flush()
            os.fsync(f.fileno())
    return row


if __name__ == '__main__':
    command = sys.argv[1] if len(sys.argv) > 1 else ''
    if command == 'push':
        with locked():
            print('pushed' if push_locked() else 'nothing to push')
    elif command == 'project':
        spent, remaining = project(sys.argv[2], float(sys.argv[3]))
        sys.exit(0 if spent + remaining <= float(sys.argv[3]) else 3)
    elif command == 'status':
        envelope = json.loads(Path(sys.argv[2]).read_text())
        board = envelope['plan']['config']['id']
        wanted = {d for c in plan_cells(envelope) for d in cell_digests(envelope, c)}
        mine = [r for r in rows(board) if r.get('cellDigest') in wanted]
        graded = {r['cellKey'] for r in mine if r['outcome'] == 'graded'}
        total = len(envelope['plan']['tasks']) * len(envelope['plan']['config']['setups']) * envelope['plan']['config']['repetitions']
        print(json.dumps({'board': board, 'graded': len(graded), 'cells': total,
                          'attempts': len(mine), 'retries': len(mine) - len(graded),
                          'duplicateGraded': sum(r['outcome'] == 'graded' for r in mine) - len(graded)}))
    elif command == 'reprice':
        row = reprice(json.loads(Path(sys.argv[2]).read_text()), sys.argv[3])
        print(json.dumps({k: row[k] for k in ('cellKey', 'attempt', 'repricedFrom', 'tokens', 'listUsd')}))
    elif command == 'rebill':
        row = rebill(json.loads(Path(sys.argv[2]).read_text()), sys.argv[3])
        print(json.dumps({k: row[k] for k in ('cellKey', 'attempt', 'rebilledFrom', 'billing')}))
    else:
        sys.exit(__doc__)
