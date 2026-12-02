"""Build the outcome-blind study roster from the pinned local source datasets."""
import hashlib
import json
import sys
import unicodedata
from pathlib import Path

import pyarrow.parquet as parquet

SEED = 'org-structure-20261202-v1'
DECISION = 101
CALIBRATION = 4


def rank(family, case):
    return hashlib.sha256(f'{SEED}\0{family}\0{case}'.encode()).hexdigest()


def text_key(text):
    return ' '.join(unicodedata.normalize('NFKC', text).casefold().split())


def select(family, records, forbidden=()):
    groups = set(forbidden)
    questions = set()
    selected = []
    for case, group, question in sorted(records, key=lambda row: rank(family, row[0])):
        key = text_key(question)
        if group in groups or key in questions:
            continue
        groups.add(group)
        questions.add(key)
        selected.append(case)
        if len(selected) == DECISION + CALIBRATION:
            break
    if len(selected) != DECISION + CALIBRATION:
        raise ValueError(f'{family} has only {len(selected)} unique eligible cases')
    return {'decision': selected[:DECISION], 'calibration': selected[DECISION:]}


def roster(data, sweeps):
    records = []
    forbidden = set()
    for month, subset in [('0826', ()), ('0926', sweeps['september']['problems']),
                          ('1026', [i % 100 for i in sweeps['october']['problems']])]:
        rows = parquet.ParquetFile(data / f'{month}.parquet').read(
            columns=['problem_idx', 'source', 'problem'], use_threads=False)
        for row in rows.to_pylist():
            i = row['problem_idx']
            source = row['source']
            records.append((f'arxivmath-{month}/{i}', source, row['problem']))
            if i in subset:
                forbidden.add(source)
    math = select('math', records, forbidden)
    grading = []
    for split in ['olympiadbench', 'omnimath']:
        for row in json.loads((data / f'{split}.json').read_text()):
            grading.append((row['id'], text_key(row['problem']), row['problem']))
    return {'seed': SEED, 'math': math, 'grading': select('grading', grading)}


if __name__ == '__main__':
    data, manifest = map(Path, sys.argv[1:])
    print(json.dumps(roster(data, json.loads(manifest.read_text())), indent=2))
