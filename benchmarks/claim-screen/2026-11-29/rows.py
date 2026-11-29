#!/usr/bin/env python3
"""Build the registration's evidence rows: one per extracted statement, joined with its screen, attempt and verify records.

  python3 -I rows.py <data dir> > rows.jsonl

<data dir> holds source.py's papers.jsonl and statements.jsonl, and the directories screen/, attempt/ and verify/,
each with one JSON file per row named by the row id with '#' replaced by '_'. A row with no record in a directory has
that stage's flags false, so an unread or unattempted row can never pass a stage. Standard library only.
"""
import json, os, re, sys

CATS = {'math.CO', 'math.NT', 'math.MG', 'cs.IT', 'cs.DM'}
STRONG = re.compile(r'conjectur|open problem|open question|we ask|we pose|we raise|question of whether|remains open', re.I)


def record(d, kind, rid):
    p = os.path.join(d, kind, rid.replace('#', '_') + '.json')
    return json.load(open(p)) if os.path.exists(p) else {}


def main(d):
    papers = {json.loads(l)['arxiv']: json.loads(l) for l in open(os.path.join(d, 'papers.jsonl'))}
    for line in open(os.path.join(d, 'statements.jsonl')):
        s = json.loads(line)
        p = papers[s['arxiv']]
        screen, attempt, verify = record(d, 'screen', s['id']), record(d, 'attempt', s['id']), record(d, 'verify', s['id'])
        row = {k: s[k] for k in ('id', 'arxiv', 'version', 'label', 'file', 'lines', 'printedName')}
        row['scope'] = {'inScope': p['primary'] in CATS and bool(STRONG.search(p['abstract'])), 'primary': p['primary']}
        row['screen'] = {'read': screen.get('read') is True, **{k: screen.get(k) is True for k in ('posed', 'finite', 'reach', 'open')},
                         **{k: screen.get(k) for k in ('reason', 'paperRange', 'method', 'noveltySearch', 'tier') if k in screen}}
        row['attempt'] = {'ran': attempt.get('ran') is True, 'hit': attempt.get('hit') is True,
                          **{k: attempt.get(k) for k in ('kind', 'range', 'gateIds', 'coreSeconds', 'reason') if k in attempt}}
        row['verify'] = {k: verify.get(k) is True for k in ('independent', 'standalone', 'novel')}
        row['verify'].update({k: verify.get(k) for k in ('independentReason', 'standaloneReason', 'novelReason') if k in verify})
        print(json.dumps(row, sort_keys=True))


if __name__ == '__main__':
    main(sys.argv[1])
