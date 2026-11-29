#!/bin/sh
# Recompute the registered comparison and every exact check from this folder's committed records; exits non-zero on any difference.
set -e
cd "$(dirname "$0")"
python3 -I compare.py RUNS.json | cmp - results.json
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
for run in evolve-circle-packing-20261127e board-circle-packing-attempt-20261127a board-circle-packing-attempt-20261116a; do
  python3 -I exact_check.py circle-packing constructions/$run.json --bound 2.6359830849176076 | cmp - exact/$run.json
done
python3 -I -c 'import gzip, sys; sys.stdout.buffer.write(gzip.open(sys.argv[1]).read())' constructions/evolve-first-autocorrelation-inequality-record-20261127e.json.gz > "$work/ac1.json"
python3 -I exact_check.py first-autocorrelation "$work/ac1.json" --bound 1.50274348670958 | cmp - exact/evolve-first-autocorrelation-inequality-record-20261127e.json
python3 -I exact_check.py first-autocorrelation constructions/record-first-autocorrelation-inequality-20261117a.json --bound 1.50274348670958 | cmp - exact/record-first-autocorrelation-inequality-20261117a.json
python3 -I -c 'import gzip, sys; sys.stdout.buffer.write(gzip.open(sys.argv[1]).read())' constructions/record-first-autocorrelation-inequality-20261129a.json.gz > "$work/ac1-chat.json"
python3 -I exact_check.py first-autocorrelation "$work/ac1-chat.json" --bound 1.50274348670958 | cmp - exact/record-first-autocorrelation-inequality-20261129a.json
echo reproduced
