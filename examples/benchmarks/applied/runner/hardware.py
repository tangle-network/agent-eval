"""Hardware-bench tasks: Harbor task directories graded by physics simulation in the task's toolchain image.

A Sandbox box is read-only at /, so the Harbor paths are rebased into the home directory exactly as
hardware-bench's tools/native-proof.sh rebases them: /app becomes APP (spec.json, kit/, design/), and the
grader's /tests and /logs sit under the grading box's root. The rebase applies to instruction.md, tests/test.sh
and nothing else, identically for every setup. The agent never sees solution/ or tests/: tests/instance.json
carries the reference's numbers.
"""
import io
import json
import re
import tarfile
import time
import tomllib
from pathlib import Path

APP = '/home/agent/app'
GRADE_ROOT = '/home/agent/grade'
# The image's solvers come first, so an agent simulates with the same ngspice, gmsh and Elmer the grader uses;
# a Sandbox box otherwise puts /nix/profile first and installs other versions on first use.
IMAGE_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
DISK_GB = 40


def rebase(text, root=''):
    return (text.replace('/tests', f'{root}/tests').replace('/logs', f'{root}/logs').replace('/app', APP))


def task_meta(task_dir):
    toml = tomllib.loads((Path(task_dir) / 'task.toml').read_text())
    image = toml['metadata']['toolchain_image']
    if not re.fullmatch(r'[a-z0-9./_-]+@sha256:[0-9a-f]{64}', image):
        raise ValueError(f'toolchain image {image!r} is not pinned by digest')
    return {'image': image, 'cpus': int(toml['environment']['cpus']), 'memoryMB': int(toml['environment']['memory_mb']),
            'agentSeconds': int(toml['agent']['timeout_sec']), 'verifierSeconds': int(toml['verifier']['timeout_sec']),
            'family': toml['metadata']['family'], 'instance': toml['metadata']['instance']}


def tar_dir(directory, arcname):
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode='w:gz') as bundle:
        bundle.add(directory, arcname=arcname)
    return buffer.getvalue()


class Layout:
    """What a hardware cell's agent box is, what it receives and what is taken back from it."""
    start = 'spawn'
    workdir = APP

    def __init__(self, task_dir):
        self.task_dir = Path(task_dir)
        self.meta = task_meta(task_dir)
        self.cpus, self.memory = self.meta['cpus'], self.meta['memoryMB']

    def create_args(self):
        return ['--environment', self.meta['image'], '--cpu', self.cpus, '--memory', self.memory,
                '--disk', DISK_GB, '--env', f'OMP_NUM_THREADS={self.cpus}']

    def wall(self, limits):
        return self.meta['agentSeconds']

    def env_line(self):
        return f'export PATH={IMAGE_PATH}:$PATH OMP_NUM_THREADS={self.cpus} HWBENCH_THREADS={self.cpus}'

    def upload(self, d, box_id, sh, evidence):
        app = evidence / 'app.tgz'
        app.write_bytes(tar_dir(self.task_dir / 'environment' / 'app', 'app'))
        d.tangle('fs', 'upload', box_id, app, '/home/agent/app.tgz', timeout=120)
        sh(f'mkdir -p /home/agent && tar -xzf /home/agent/app.tgz -C /home/agent && mkdir -p {APP}/design && '
           'rm /home/agent/app.tgz')
        return rebase((self.task_dir / 'instruction.md').read_text())

    def collect(self, d, box_id, sh, evidence):
        """Only /app/design leaves the box: the graders re-simulate and ignore any result written elsewhere."""
        sh(f'cd {APP} && tar -czf /home/agent/design.tgz design', check=False)
        candidate = evidence / 'candidate'
        pulled = d.tangle('fs', 'download', box_id, '/home/agent/design.tgz', candidate, timeout=300, check=False)
        if pulled.returncode != 0 or not candidate.exists():
            candidate.write_bytes(b'')
            return False
        with tarfile.open(candidate) as bundle:
            return any(m.isfile() for m in bundle.getmembers())


def grade(d, task_dir, evidence, attempt):
    """tests/test.sh, rebased under GRADE_ROOT, in a fresh box from the task's own image with no egress."""
    meta = task_meta(task_dir)
    candidate = evidence / 'candidate'
    base = {'suite': 'hardware-bench', 'family': meta['family'], 'instance': meta['instance'], 'solved': None}
    if not candidate.read_bytes():
        result = {**base, 'disposition': 'no-artifact', 'score': -1.0, 'reward': 0,
                  'checkerSandboxId': 'none:no-artifact', 'graderWallMs': 0}
        d.write(evidence / 'grade.json', result)
        return result
    tests = Path(task_dir) / 'tests'
    bundle = evidence / 'grader.tar.gz'
    with tarfile.open(bundle, 'x:gz') as out:
        for path in sorted(tests.rglob('*')):
            if path.is_file() and '__pycache__' not in path.parts:
                rel = path.relative_to(tests)
                data = path.read_bytes()
                if rel.as_posix() == 'test.sh':
                    data = rebase(data.decode(), GRADE_ROOT).encode()
                info = tarfile.TarInfo(f'tests/{rel.as_posix()}')
                info.size, info.mode = len(data), 0o755 if rel.suffix == '.sh' else 0o644
                out.addfile(info, io.BytesIO(data))
    name = f'{d.NAME_PREFIX}-grade-{attempt}'
    started = time.monotonic()
    box = d.checked_box(['--name', name, '--environment', meta['image'], '--cpu', meta['cpus'], '--memory', meta['memoryMB'],
                         '--disk', DISK_GB, '--env', f'OMP_NUM_THREADS={meta["cpus"]}',
                         '--lifetime', f'{meta["verifierSeconds"] + 900}s', '--idle-timeout', '20m',
                         '--no-in-box-preview', '--timeout', 600000], evidence, 'grade', meta['cpus'], meta['memoryMB'],
                        hosts=[], enforce_delivered=False)
    # The grade is a deterministic simulation that runs in about 20 s against a 900-1200 s verifier cap, so a
    # slow host cannot change it: the grading box's delivered CPU is recorded, not enforced. A refused grading
    # box would otherwise discard a finished agent turn (thermal-001 Codex, 16 Dec: three boxes at 8.7-9.6).
    try:
        d.tangle('fs', 'upload', box, bundle, '/home/agent/grader.tar.gz', timeout=180)
        d.tangle('fs', 'upload', box, candidate, '/home/agent/design.tgz', timeout=180)
        root = GRADE_ROOT
        done = d.tangle('exec', '--timeout', (meta['verifierSeconds'] + 120) * 1000, box, '--', 'sh', '-c',
                        f'set -u; rm -rf {root} {APP}; mkdir -p {root}/logs/verifier {APP} && '
                        f'tar -xzf /home/agent/grader.tar.gz -C {root} && tar -xzf /home/agent/design.tgz -C {APP} && '
                        f'cd / && export PATH={IMAGE_PATH}:$PATH && CHECKER_SANDBOX_ID={box} '
                        f'bash {root}/tests/test.sh > {root}/logs/test.log 2>&1; echo $?; '
                        f'cat {root}/logs/verifier/reward.txt 2>/dev/null; echo; '
                        f'cd {root}/logs && tar -czf /home/agent/verifier.tgz .',
                        timeout=meta['verifierSeconds'] + 240, check=False)
        d.tangle('fs', 'download', box, '/home/agent/verifier.tgz', evidence / 'verifier.tgz', timeout=180, check=False)
    finally:
        d.tangle('sandbox', 'delete', '--force', box, timeout=180, check=False)
    lines = (json.loads(done.stdout or '{}').get('stdout') or '').split('\n')
    exit_code, reward = (lines + ['', ''])[0].strip(), (lines + ['', ''])[1].strip()
    if not reward:
        raise d.Infra(f'grader wrote no reward (test.sh exit {exit_code!r})')
    report = {}
    if (evidence / 'verifier.tgz').exists():
        with tarfile.open(evidence / 'verifier.tgz') as logs:
            for member in logs.getmembers():
                if member.isfile() and member.name.endswith('.json'):
                    try:
                        report[member.name] = json.load(logs.extractfile(member))
                    except (json.JSONDecodeError, UnicodeDecodeError):
                        pass
    # The family's score is the worst normalized margin to spec in [-1, 1]; reward is 1 when every check passes.
    score = next((r['score'] for r in report.values() if isinstance(r, dict) and 'score' in r), None)
    result = {**base, 'disposition': 'graded', 'reward': float(reward), 'score': score if score is not None else float(reward),
              'solved': float(reward) >= 1, 'testExit': exit_code, 'checkerSandboxId': box,
              'graderWallMs': int(1000 * (time.monotonic() - started)), 'report': report}
    d.write(evidence / 'grade.json', result)
    return result
