#!/bin/sh
# Check window 2's sealed readout against the registration's own code (run from the repository root):
#   sh benchmarks/claim-screen/2026-11-29-window2/readout/check.sh
# 1. seal.ts verify: design.json is the sealed, twice-amended spec.json.
# 2. seal.ts funnel over readout/rows.jsonl, pooled and for each stratum (U, O): each table must equal
#    readout/funnel.txt, funnel-U.txt and funnel-O.txt, and the pooled survivors, false positives and notNew rows
#    must equal readout/survivors.json.
set -eu
here=benchmarks/claim-screen/2026-11-29-window2
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
pnpm exec tsx "$here/seal.ts" verify
for s in all U O; do
  if [ "$s" = all ]; then arg=; want="$here/readout/funnel.txt"; else arg=$s; want="$here/readout/funnel-$s.txt"; fi
  pnpm exec tsx "$here/seal.ts" funnel "$here/readout/rows.jsonl" $arg > "$tmp/funnel-$s.out"
  cat "$tmp/funnel-$s.out"
  sed -n '/^population:/,/^partition notNew/p' "$tmp/funnel-$s.out" > "$tmp/table-$s.txt"
  diff "$tmp/table-$s.txt" "$want"
  echo "TABLE MATCHES: stratum $s"
done
sed -n 's/^FUNNEL //p' "$tmp/funnel-all.out" > "$tmp/funnel.json"
python3 -I - "$tmp/funnel.json" "$here/readout/survivors.json" <<'PY'
import json, sys
got, want = json.load(open(sys.argv[1])), json.load(open(sys.argv[2]))
triple = (sorted(got['survivors']), sorted(got['falsePositive']), sorted(got['notNew']))
if triple != (want['survivors'], want['falsePositive'], want['notNew']):
    sys.exit(f'survivors differ: {triple} != {want}')
print(f"READOUT MATCHES: {len(triple[0])} survivors, {len(triple[1])} false positives, {len(triple[2])} not new")
PY
