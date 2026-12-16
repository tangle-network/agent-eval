#!/usr/bin/env python3
"""Generate the reviewed Frontier-CS algorithmic subset as Harbor task directories.

The agent prompt and workspace guide are upstream's own parity text (adapters/frontier-cs-algorithm,
mirroring Frontier-CS's native agent evaluation), with one change: no graded submission endpoint.
Published baselines were one-shot answers with no test feedback, and the test data is public, so an
in-trial grader would let an agent fit the exact test set. The agent self-tests; one independent
checker Sandbox grades the final solution.cpp with the upstream judge.

Usage: generate.py <Frontier-CS checkout at the pinned revision> <subset.json> <output dataset dir>
"""
import json
import shutil
import subprocess
import sys
from pathlib import Path

REVISION = '1448ced602870ff2470080203aa5680cbbfebed7'
WORKDIR = '/home/agent/work'
HERE = Path(__file__).resolve().parent


def main(checkout: Path, subset_file: Path, out: Path):
    head = subprocess.check_output(['git', '-C', str(checkout), 'rev-parse', 'HEAD'], text=True).strip()
    if head != REVISION:
        raise SystemExit(f'checkout is at {head}, expected {REVISION}')
    sys.path.insert(0, str(checkout / 'adapters/frontier-cs-algorithm/src'))
    from frontier_cs_algorithm import agent_constants as c
    from frontier_cs_algorithm.utils import load_problem_config, parse_memory_limit, parse_time_limit

    tail = ('\nRead AGENT.md in this directory for compilation, testing, and workflow guidance.\n'
            f'Write your final solution to {WORKDIR}/solution.cpp. Only that file is graded, once, '
            'after you finish, by the official judge on hidden copies of the test cases.\n'
            'Begin by reading the full problem statement in statement.txt.')
    marker = '## Iterative submission via the graded judge'
    if marker not in c.AGENT_MD_PARITY:
        raise SystemExit('upstream AGENT.md changed; review the removed section')
    guide = c.AGENT_MD_PARITY[:c.AGENT_MD_PARITY.index(marker)].rstrip() + '\n'

    subset = json.loads(subset_file.read_text())
    if subset['revision'] != REVISION:
        raise SystemExit('subset revision differs')
    tasks = out / 'tasks'
    if tasks.exists():
        raise SystemExit(f'{tasks} exists; generate into a new directory')
    for pid in subset['subset']:
        src = checkout / 'algorithmic/problems' / str(pid)
        config = load_problem_config(src / 'config.yaml')
        kind = config.get('type', 'default')
        time_limit = parse_time_limit(config.get('time', '1s'))
        cases = sum(s.get('n_cases', 1) for s in (config.get('subtasks') or [{'n_cases': 1}]))
        # The judge runs every test file in testdata, which for problems 7, 75, 80 and 85 is more than config.yaml's
        # n_cases; grading expects the judge's count. The prompt keeps upstream's stated count (parity).
        judged = len(list((src / 'testdata').glob('*.in'))) or cases
        grade_budget = int(max(240, judged * time_limit * 5 + 180))
        parts = [c.PARITY_PROMPT.format(problem_dir=WORKDIR, time_limit=f'{time_limit:g}s',
                                        memory_limit=f"{parse_memory_limit(config.get('memory', '256m'))}m",
                                        total_cases=cases)]
        parts.append(c.PARITY_INTERACTIVE_SECTION if kind == 'interactive'
                     else c.PARITY_SPJ_SECTION if 'checker' in config else c.PARITY_STANDARD_SECTION)
        parts.append(tail)
        task = tasks / f'frontier-cs-{pid}'
        (task / 'environment').mkdir(parents=True)
        (task / 'tests').mkdir()
        (task / 'instruction.md').write_text('\n'.join(parts) + '\n')
        (task / 'environment/statement.txt').write_bytes((src / 'statement.txt').read_bytes())
        (task / 'environment/AGENT.md').write_text(
            guide + (c.AGENT_MD_PARITY_INTERACTIVE_ADDENDUM if kind == 'interactive' else ''))
        for name in ('grade.mjs', 'run-grader.sh'):
            shutil.copy2(HERE / name, task / 'tests' / name)
        (task / 'task.toml').write_text(f'''schema_version = "1.1"
source = "https://github.com/FrontierCS/Frontier-CS"
artifacts = ["{WORKDIR}/solution.cpp"]

[task]
name = "frontier-cs-algorithmic/{pid}"
description = "Frontier-CS algorithmic problem {pid} ({kind}), scored 0 to 100 against a reference of 60."
authors = []
keywords = ["competitive-programming", "frontier-cs"]

[metadata]
upstream_problem_id = {pid}
upstream_revision = "{REVISION}"
problem_type = "{kind}"
n_cases = {judged}
grade_budget_sec = {grade_budget}
public_test_data = true

[agent]
timeout_sec = 3600.0

[environment]
cpus = 2
memory_mb = 4096
storage_mb = 10240
gpus = 0

[verifier]
environment_mode = "separate"
timeout_sec = {float(grade_budget + 120)}
''')
    print(len(subset['subset']), 'tasks in', tasks)


if __name__ == '__main__':
    main(Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3]))
