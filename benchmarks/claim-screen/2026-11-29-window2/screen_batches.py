#!/usr/bin/env python3
"""Write the first screen's input batches for stratum U, in the registered read order.

  python3 -I screen_batches.py <window-1 readout rows.jsonl> <window-1 data dir> <out dir> [rows per batch]

Stratum U is every row with scope.inScope true and screen.read false in window 1's readout rows. The read order is the
order of window 1's statements.jsonl (source.py's fetch order, then document order) restricted to U; window 1 read
exactly the first 240 in-scope rows of that order. Each batch line holds only what the first screen may read: id,
arxiv, title, abstract, printedName, env, label, file, lines, statement (exact LaTeX) and 25 lines of context on each
side. Standard library only."""
import json, os, sys


def main():
    w1rows, data, out = sys.argv[1:4]
    size = int(sys.argv[4]) if len(sys.argv) > 4 else 50
    flags = {}
    for line in open(w1rows):
        r = json.loads(line)
        flags[r['id']] = r['scope']['inScope'] and not r['screen']['read']
    papers = {json.loads(l)['arxiv']: json.loads(l) for l in open(os.path.join(data, 'papers.jsonl'))}
    order = []
    for line in open(os.path.join(data, 'statements.jsonl')):
        s = json.loads(line)
        if flags.get(s['id']):
            p = papers[s['arxiv']]
            order.append({'id': s['id'], 'arxiv': s['arxiv'], 'title': p.get('title'), 'abstract': p.get('abstract'),
                          **{k: s.get(k) for k in ('printedName', 'env', 'label', 'file', 'lines', 'statement', 'before', 'after')}})
    os.makedirs(out, exist_ok=True)
    for b in range(0, len(order), size):
        with open(os.path.join(out, f'u-{b // size + 1:03d}.jsonl'), 'w') as fh:
            for row in order[b:b + size]:
                fh.write(json.dumps(row, ensure_ascii=False) + '\n')
    print(json.dumps({'stratumU': len(order), 'batches': (len(order) + size - 1) // size, 'rowsPerBatch': size}))


if __name__ == '__main__':
    main()
