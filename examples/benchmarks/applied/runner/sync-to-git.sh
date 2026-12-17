#!/bin/sh
# Copy the lane's runner, configs and research into the agent-eval worktree, commit and push. Run at every unit
# of progress: the lane directory is scratch, the branch is the record.
set -eu
lane=/home/drew/lanes/applied-boards
tree=/home/drew/worktrees/agent-eval-applied/examples/benchmarks/applied
mkdir -p "$tree/runner/frontier-cs" "$tree/runner/graphs" "$tree/configs" "$tree/research"
cp "$lane"/runner/*.py "$lane"/runner/*.sh "$tree/runner/"
cp "$lane"/runner/frontier-cs/grade.mjs "$lane"/runner/frontier-cs/run-grader.sh "$lane"/runner/frontier-cs/generate.py "$tree/runner/frontier-cs/"
cp "$lane"/runner/graphs/*.yaml "$tree/runner/graphs/"
cp "$lane"/configs/*.json "$tree/configs/"
cp "$lane"/research/frontier-cs-179.json "$lane"/research/list-prices-2026-12-16.json "$tree/research/"
cd "$tree"
git add -A .
git diff --cached --quiet && { echo 'nothing to commit'; exit 0; }
git commit -q -m "${1:-Update the applied-boards runner}"
git push -q origin HEAD 2>&1 | grep -v '^remote:' || true
git log -1 --format='%h %s'
