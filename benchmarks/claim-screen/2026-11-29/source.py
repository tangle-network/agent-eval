#!/usr/bin/env python3
"""Stage S0 (sourcing) of the claim screen.

1. list: query the arXiv API per category, newest first, until submissions are older than the window;
   keep papers whose abstract names a conjecture, open problem or question (the abstract cue).
2. fetch: download each kept paper's LaTeX source (e-print) into its own directory, keeping .tex files only.
3. extract: find every theorem-like environment whose printed name is Conjecture, Question, Problem or
   Open problem, and record its exact text, label, file and line range, and the surrounding paragraphs.

Standard library only. Run with `python3 -I`. Every count is written to the stage's own JSON record.
"""
import argparse, gzip, io, json, os, re, sys, tarfile, time, urllib.parse, urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timezone

UA = 'claim-screen-sourcing/1.0 (research; contact via arXiv API guidelines)'
ATOM = '{http://www.w3.org/2005/Atom}'
ARX = '{http://arxiv.org/schemas/atom}'
CATS = ['math.CO', 'math.NT', 'math.MG', 'cs.IT', 'cs.DM']
CUE = '(abs:conjecture OR abs:conjectures OR abs:conjectured OR abs:"open problem" OR abs:"open problems" OR abs:"open question" OR abs:question OR abs:questions)'
DELAY = 3.1  # arXiv asks for one request every three seconds


def get(url, tries=4):
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers={'User-Agent': UA})
            with urllib.request.urlopen(req, timeout=90) as r:
                return r.read(), r.headers
        except Exception as e:  # retried, then raised with the URL
            last = e
            time.sleep(DELAY * (i + 2))
    raise RuntimeError(f'{url}: {last}')


def list_stage(out, since):
    papers, pages = {}, []
    for cat in CATS:
        start = 0
        while True:
            q = urllib.parse.quote_plus(f'cat:{cat} AND {CUE}', safe=':()')
            url = f'https://export.arxiv.org/api/query?search_query={q}&sortBy=submittedDate&sortOrder=descending&start={start}&max_results=200'
            body, _ = get(url)
            time.sleep(DELAY)
            root = ET.fromstring(body)
            entries = root.findall(f'{ATOM}entry')
            total = int(root.find('{http://a9.com/-/spec/opensearch/1.1/}totalResults').text)
            older = 0
            for e in entries:
                pub = e.find(f'{ATOM}published').text
                if pub < since:
                    older += 1
                    continue
                aid = e.find(f'{ATOM}id').text.rsplit('/abs/', 1)[1]
                base, ver = re.match(r'(.+?)(v\d+)$', aid).groups()
                rec = papers.setdefault(base, {
                    'arxiv': base, 'version': ver, 'title': ' '.join(e.find(f'{ATOM}title').text.split()),
                    'published': pub, 'updated': e.find(f'{ATOM}updated').text,
                    'primary': e.find(f'{ARX}primary_category').get('term'),
                    'categories': [c.get('term') for c in e.findall(f'{ATOM}category')],
                    'authors': [a.find(f'{ATOM}name').text for a in e.findall(f'{ATOM}author')],
                    'abstract': ' '.join(e.find(f'{ATOM}summary').text.split()),
                    'listedIn': []})
                rec['listedIn'].append(cat)
            pages.append({'cat': cat, 'start': start, 'returned': len(entries), 'total': total, 'olderThanWindow': older})
            print(f'list {cat} start={start} got={len(entries)} older={older} kept={len(papers)}', flush=True)
            if not entries or older or start + 200 >= total:
                break
            start += 200
    with open(os.path.join(out, 'papers.jsonl'), 'w') as f:
        for p in sorted(papers.values(), key=lambda p: p['arxiv']):
            f.write(json.dumps(p, sort_keys=True) + '\n')
    rec = {'stage': 'S0-list', 'window': {'since': since, 'until': datetime.now(timezone.utc).isoformat()},
           'categories': CATS, 'abstractCue': CUE, 'pages': pages, 'papers': len(papers),
           'at': datetime.now(timezone.utc).isoformat()}
    json.dump(rec, open(os.path.join(out, 'stage-S0-list.json'), 'w'), indent=1)


def safe_extract_tex(blob, dest):
    """Keep only .tex/.ltx files; refuse absolute or parent paths. Returns the kept file names."""
    kept = []
    os.makedirs(dest, exist_ok=True)
    try:
        raw = gzip.decompress(blob)
    except OSError:
        raw = blob
    try:
        tf = tarfile.open(fileobj=io.BytesIO(raw))
        for m in tf.getmembers():
            name = os.path.normpath(m.name)
            if not m.isfile() or name.startswith(('/', '..')) or not name.lower().endswith(('.tex', '.ltx')):
                continue
            data = tf.extractfile(m).read()
            path = os.path.join(dest, name.replace('/', '__'))
            open(path, 'wb').write(data)
            kept.append(name)
    except tarfile.ReadError:
        if raw[:1] in (b'%', b'\\') or b'\\documentclass' in raw[:20000]:
            open(os.path.join(dest, 'main.tex'), 'wb').write(raw)
            kept.append('main.tex')
    return kept


STRONG = re.compile(r'conjectur|open problem|open question|we ask|we pose|we raise|question of whether|remains open', re.I)


def fetch_priority(p):
    """Fetch order uses only listing fields: target-category primaries with a strong abstract cue first, newest first."""
    return (p['primary'] not in CATS, not STRONG.search(p['abstract']), [-ord(c) for c in p['published']])


def fetch_stage(out):
    papers = [json.loads(l) for l in open(os.path.join(out, 'papers.jsonl'))]
    papers.sort(key=fetch_priority)
    log = open(os.path.join(out, 'fetch.jsonl'), 'a')
    done = set()
    if os.path.exists(os.path.join(out, 'fetch.jsonl')):
        for l in open(os.path.join(out, 'fetch.jsonl')):
            try:
                done.add(json.loads(l)['arxiv'])
            except Exception:
                pass
    for p in papers:
        if p['arxiv'] in done:
            continue
        aid = p['arxiv'] + p['version']
        dest = os.path.join(out, 'src', p['arxiv'].replace('/', '_'))
        try:
            blob, hdr = get(f'https://arxiv.org/e-print/{aid}')
            ctype = hdr.get('Content-Type', '')
            kept = [] if 'pdf' in ctype else safe_extract_tex(blob, dest)
            row = {'arxiv': p['arxiv'], 'version': p['version'], 'bytes': len(blob), 'contentType': ctype, 'texFiles': kept, 'ok': bool(kept)}
        except Exception as e:
            row = {'arxiv': p['arxiv'], 'version': p['version'], 'ok': False, 'error': str(e)[:300]}
        log.write(json.dumps(row) + '\n'); log.flush()
        print('fetch', row['arxiv'], row.get('ok'), len(row.get('texFiles', [])), flush=True)
        time.sleep(DELAY)


NAMES = re.compile(r'^(conjecture|conjectures|question|questions|problem|problems|open problem|open question|open questions)\b', re.I)


def strip_comments(line):
    return re.sub(r'(?<!\\)%.*$', '', line)


def extract_stage(out):
    fetched = [json.loads(l) for l in open(os.path.join(out, 'fetch.jsonl'))]
    papers = {json.loads(l)['arxiv']: json.loads(l) for l in open(os.path.join(out, 'papers.jsonl'))}
    stmts, per_paper = [], []
    for row in fetched:
        if not row.get('ok'):
            per_paper.append({'arxiv': row['arxiv'], 'statements': 0, 'reason': 'no LaTeX source'})
            continue
        d = os.path.join(out, 'src', row['arxiv'].replace('/', '_'))
        files = sorted(os.listdir(d))
        texts = {f: open(os.path.join(d, f), 'rb').read().decode('utf-8', 'replace').split('\n') for f in files}
        envs = {}
        for f, lines in texts.items():
            for ln in lines:
                ln = strip_comments(ln)
                for m in re.finditer(r'\\(?:newtheorem|declaretheorem|spnewtheorem)\*?\s*\{([^}]+)\}\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}', ln):
                    envs[m.group(1).strip()] = m.group(2).strip()
                for m in re.finditer(r'\\declaretheorem\s*\[[^\]]*name\s*=\s*\{?([^,\]}]+)\}?[^\]]*\]\s*\{([^}]+)\}', ln):
                    envs[m.group(2).strip()] = m.group(1).strip()
        for e in ('conjecture', 'question', 'problem', 'openproblem', 'conj', 'quest', 'prob', 'Conjecture', 'Question', 'Problem'):
            envs.setdefault(e, e)
        wanted = {e: t for e, t in envs.items() if NAMES.match(t.strip('* ').replace('\\', ''))}
        n = 0
        for f, lines in texts.items():
            i = 0
            while i < len(lines):
                ln = strip_comments(lines[i])
                m = re.search(r'\\begin\{([^}]+)\}', ln)
                if m and m.group(1) in wanted:
                    env = m.group(1)
                    j, body = i, []
                    while j < len(lines):
                        body.append(lines[j])
                        if re.search(r'\\end\{' + re.escape(env) + r'\}', strip_comments(lines[j])):
                            break
                        j += 1
                    text = '\n'.join(body)
                    lab = re.search(r'\\label\{([^}]+)\}', text)
                    ctx_before = '\n'.join(lines[max(0, i - 25):i])
                    ctx_after = '\n'.join(lines[j + 1:j + 26])
                    n += 1
                    stmts.append({'id': f"{row['arxiv']}#{n}", 'arxiv': row['arxiv'], 'version': row['version'],
                                  'title': papers[row['arxiv']]['title'], 'primary': papers[row['arxiv']]['primary'],
                                  'env': env, 'printedName': wanted[env], 'label': lab.group(1) if lab else None,
                                  'file': f.replace('__', '/'), 'lines': [i + 1, j + 1], 'statement': text,
                                  'before': ctx_before, 'after': ctx_after})
                    i = j + 1
                    continue
                i += 1
        per_paper.append({'arxiv': row['arxiv'], 'statements': n, 'environments': sorted(wanted)})
    with open(os.path.join(out, 'statements.jsonl'), 'w') as f:
        for s in stmts:
            f.write(json.dumps(s, sort_keys=True) + '\n')
    rec = {'stage': 'S0-extract', 'papersListed': len(papers), 'papersFetched': len(fetched),
           'papersWithSource': sum(1 for r in fetched if r.get('ok')),
           'papersWithStatements': sum(1 for p in per_paper if p['statements']),
           'statements': len(stmts),
           'byPrintedName': {k: sum(1 for s in stmts if s['printedName'].lower().startswith(k)) for k in ('conjecture', 'question', 'problem', 'open')},
           'at': datetime.now(timezone.utc).isoformat()}
    json.dump(rec, open(os.path.join(out, 'stage-S0-extract.json'), 'w'), indent=1)
    json.dump(per_paper, open(os.path.join(out, 'extract-per-paper.json'), 'w'), indent=0)
    print(json.dumps(rec))


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('stage', choices=['list', 'fetch', 'extract'])
    ap.add_argument('--out', required=True)
    ap.add_argument('--since', default='2026-08-30T00:00:00Z')
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    {'list': lambda: list_stage(a.out, a.since), 'fetch': lambda: fetch_stage(a.out), 'extract': lambda: extract_stage(a.out)}[a.stage]()
