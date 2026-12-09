#!/usr/bin/env bash
# Harness ablation of the shipping CodeTraceBench analyst prompt on the certified holdout-2 cases.
#
# Environment (names only; values come from the run's owner):
#   MODEL_OWNER_MODULE  required. Module exporting createModelExecutionOwner for glm-5.2; it
#                       holds the provider credentials, which never enter this script.
#   ABLATION_OUT        output directory. Default: ./harness-ablation-out
#   TOTAL_CAP_USD       spend ceiling across every variant. Default: 100
#   CONCURRENCY         analyst jobs in parallel per variant. Default: 6
#
# Re-running continues: finished variants are kept, an interrupted one resumes.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../../.." && pwd)
out=$(mkdir -p "${ABLATION_OUT:-$PWD/harness-ablation-out}" && cd "${ABLATION_OUT:-$PWD/harness-ablation-out}" && pwd)
: "${MODEL_OWNER_MODULE:?set MODEL_OWNER_MODULE to the module exporting createModelExecutionOwner}"
total_cap=${TOTAL_CAP_USD:-100}
concurrency=${CONCURRENCY:-6}
revision=aa213b84ffb6690fc37ca15766d6ca174ec36d4d
codetracer=2d302191dd07e7c0c2da6f7a5e9451c7cbb62d34

cd "$repo"
commit=$(git rev-parse HEAD)
pnpm install --frozen-lockfile
pnpm build
uv sync --project clients/python --extra dspy --frozen
python_bin="$repo/clients/python/.venv/bin/python"

# 1. Inputs: the certified holdout-2 cases, rebuilt from the public dataset and byte-checked.
python3 -I "$here/labels.py" labels --out "$out/inputs/labels.json"
if [ ! -d "$out/prepared/normalized" ]; then
  uv run --with "git+https://github.com/NJU-LINK/CodeTracer.git@$codetracer" \
    benchmarks/trace-analysis/codetracebench-glm52-20260730/prepare.py \
    --labels "$out/inputs/labels.json" --out "$out/prepared"
fi
if [ ! -d "$out/traces" ]; then
  npx --yes @tangle-network/traces@0.9.19 import-codetracebench "$out/inputs/labels.json" \
    --trajectory-dir "$out/prepared/normalized" --out "$out/traces" \
    --revision "$revision" --concurrency 8
fi
python3 -I "$here/labels.py" verify-traces --trace-dir "$out/traces"
node scripts/verify-codetracebench-reference-input.mjs \
  --trace-dir "$out/traces" --artifact-dir "$out/prepared/extracted"

# 2. One recorded analyst run per variant, the certified execution settings, its own instructions.
pnpm exec tsx "$here/ablation.ts" variants --out "$out/inputs" > "$out/inputs/variants.txt"
variant_count=$(wc -l < "$out/inputs/variants.txt")
per_variant_cap=$(python3 -I -c "print(round($total_cap / $variant_count, 2))")
while read -r variant; do
  run_dir="$out/runs/$variant"
  if [ -f "$run_dir/result.json" ]; then continue; fi
  resume=()
  if [ -d "$run_dir" ]; then resume=(--resume); fi
  mkdir -p "$out/runs"
  node dist/cli.js analyst-benchmark \
    --dataset codetracebench --analyst dspy-rlm \
    --labels "$out/inputs/labels.json" \
    --trace-dir "$out/traces" --artifact-dir "$out/prepared/extracted" \
    --out "$run_dir" ${resume[@]+"${resume[@]}"} \
    --revision "$revision" --split verified-miniswe-normalizer-compatible-32 \
    --model-owner-module "$MODEL_OWNER_MODULE" --model glm-5.2 --python "$python_bin" \
    --instructions-file "$out/inputs/instructions/$variant.txt" \
    --limit 32 --seed 0 --repetitions 2 --rlm-samples 1 --concurrency "$concurrency" \
    --max-output-tokens 8192 --timeout-ms 1200000 --max-cost-usd "$per_variant_cap" < /dev/null
done < "$out/inputs/variants.txt"

# 3. Decide every component from the recorded runs.
pnpm exec tsx "$here/ablation.ts" decide --out "$out" --commit "$commit"
