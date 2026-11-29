#!/usr/bin/env python3
"""Build window 2's evidence rows: one per row of window 1's population, joined with window 2's records.

  python3 -I rows.py <window-1 readout rows.jsonl> <window-2 data dir> > rows.jsonl

The population is every row of window 1's readout (2,917 statements). Stratum U: scope.inScope and not screen.read in
window 1. Stratum O: scope.inScope, screen.open and not attempt.ran in window 1. Every other row is outside window 2.
<window-2 data dir> holds screen1/, screen2/, attempt/ and verify/, one JSON per row named by the row id with '#'
replaced by '_'. A row with no record in a directory has that stage's flags false. Stratum O rows carry window 1's
read, posed and finite verdicts (they are not first-screened again) and need a screen2 record like any other row.
Standard library only."""
import json, os, sys


def record(d, kind, rid):
    p = os.path.join(d, kind, rid.replace('#', '_') + '.json')
    return json.load(open(p)) if os.path.exists(p) else {}


def main(w1rows, d):
    for line in open(w1rows):
        w1 = json.loads(line)
        rid = w1['id']
        u = w1['scope']['inScope'] and not w1['screen']['read']
        o = w1['scope']['inScope'] and w1['screen']['open'] and not w1['attempt']['ran']
        stratum = 'U' if u else 'O' if o else None
        s1, s2, a, v = (record(d, k, rid) for k in ('screen1', 'screen2', 'attempt', 'verify'))
        row = {'id': rid, 'w2': {'inWindow': stratum is not None, 'stratum': stratum}}
        if stratum == 'O':
            row['screen1'] = {'read': True, 'posed': True, 'finite': True, 'misprint': s1.get('misprint') is True,
                              'reason': 'carried from window 1 (stratum O)'}
            row['screen1'].update({k: s1[k] for k in ('intendedRange', 'screener') if k in s1})
        else:
            row['screen1'] = {k: s1.get(k) is True for k in ('read', 'posed', 'finite', 'misprint')}
            row['screen1'].update({k: s1[k] for k in ('reason', 'intendedRange', 'screener') if k in s1})
        if stratum is None:
            row['screen1'] = {k: False for k in ('read', 'posed', 'finite', 'misprint')}
        row['screen2'] = {k: s2.get(k) is True for k in ('reach', 'open')}
        row['screen2'].update({k: s2[k] for k in ('reason', 'paperRange', 'method', 'searchCost', 'recheckCost', 'noveltySearch', 'tier')
                               if k in s2})
        row['attempt'] = {'ran': a.get('ran') is True, 'hit': a.get('hit') is True}
        row['attempt'].update({k: a[k] for k in ('kind', 'range', 'run', 'coreSeconds', 'reason') if k in a})
        row['verify'] = {k: v.get(k) is True for k in ('independent', 'standalone', 'novel')}
        row['verify'].update({k: v[k] for k in ('kind', 'independentReason', 'standaloneReason', 'novelReason', 'run') if k in v})
        print(json.dumps(row, sort_keys=True))


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
