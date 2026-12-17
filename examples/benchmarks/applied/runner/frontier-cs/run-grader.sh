#!/usr/bin/env bash
set -euo pipefail

# Run in a fresh evaluator-owned CPU sandbox, separate from the subscription seat.
solution=$(realpath "${1:?provide the candidate C++ file}")
evidence=$(realpath -m "${2:?provide an unused evidence directory}")
problem=${3:?provide the upstream problem id}
cases=${4:?provide the registered case count}
budget=${5:?provide the grading budget in seconds}
adapter=$(cd "$(dirname "$0")" && pwd)
revision=1448ced602870ff2470080203aa5680cbbfebed7
scratch=$(mktemp -d)
cd "$scratch"
git init -q upstream
git -C upstream remote add origin https://github.com/FrontierCS/Frontier-CS.git
git -C upstream config remote.origin.promisor true
git -C upstream config remote.origin.partialclonefilter blob:none
git -C upstream sparse-checkout init --no-cone
git -C upstream sparse-checkout set --no-cone '/algorithmic/judge/' "/algorithmic/problems/$problem/" '/algorithmic/package*.json'
git -C upstream fetch --quiet --depth=1 --filter=blob:none origin "$revision"
git -C upstream checkout --quiet --detach FETCH_HEAD
(cd upstream/algorithmic && npm ci --ignore-scripts --omit=dev --no-audit --fund=false >&2)

archive=go-judge_1.11.1_linux_amd64v2.tar.gz
curl --fail --location --silent --show-error --retry 2 --output "$archive" \
  "https://github.com/criyle/go-judge/releases/download/v1.11.1/$archive"
echo "ffb8828f6097b2cc70adfab6781a372f5f58ba77ca06cf22bbfbb6a17c7a2e65  $archive" | sha256sum --check >&2
tar -xzf "$archive" go-judge mount.yaml
# The universal sandbox links toolchain components into /nix. Only the compiler
# store and the official public testlib header need additional read-only mounts.
sed -i "/^mount:/a\  - {type: bind, source: /nix, target: /nix, readonly: true}\n  - {type: bind, source: $scratch/upstream/algorithmic/judge/include, target: /testlib, readonly: true}" mount.yaml

./go-judge -parallelism 1 -http-addr 127.0.0.1:5050 > go-judge.log 2>&1 &
judge=$!
trap 'kill "$judge" 2>/dev/null || true; wait "$judge" 2>/dev/null || true' EXIT
for i in {1..50}; do
  curl --silent --fail --noproxy '*' http://127.0.0.1:5050/version > /dev/null && break
  kill -0 "$judge" || { tail -4 go-judge.log >&2; exit 1; }
  sleep 0.2
done
export NO_PROXY=localhost,127.0.0.1
GRADE_POLL_MS=$(( (budget - 30) * 1000 )) timeout --kill-after=5 "$budget" node "$adapter/grade.mjs" "$scratch/upstream" "$solution" "$evidence" "$problem" "$cases"
cp go-judge.log "$evidence"
