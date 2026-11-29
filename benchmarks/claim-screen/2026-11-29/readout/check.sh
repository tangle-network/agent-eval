#!/bin/sh
# Check the sealed readout against the registration's own code (run from the repository root):
#   sh benchmarks/claim-screen/2026-11-29/readout/check.sh
# 1. seal.ts verify: design.json is the sealed, amended spec.json.
# 2. seal.ts funnel over readout/rows.jsonl: its table must equal readout/funnel.txt, and its survivors and
#    false positives must equal readout/survivors.json.
set -eu
here=benchmarks/claim-screen/2026-11-29
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
pnpm exec tsx "$here/seal.ts" verify
pnpm exec tsx "$here/seal.ts" funnel "$here/readout/rows.jsonl" > "$tmp/funnel.out"
cat "$tmp/funnel.out"
sed -n '/^population:/,/^partition falsePositive/p' "$tmp/funnel.out" > "$tmp/table.txt"
diff "$tmp/table.txt" "$here/readout/funnel.txt"
sed -n 's/^FUNNEL //p' "$tmp/funnel.out" > "$tmp/funnel.json"
python3 -I - "$tmp/funnel.json" "$here/readout/survivors.json" <<'EOF'
import json, sys
got, want = json.load(open(sys.argv[1])), json.load(open(sys.argv[2]))
pair = (sorted(got['survivors']), sorted(got['falsePositive']))
if pair != (want['survivors'], want['falsePositive']):
    sys.exit(f'survivors differ: {pair} != {want}')
print(f"READOUT MATCHES: {len(pair[0])} survivors, {len(pair[1])} false positives")
EOF
