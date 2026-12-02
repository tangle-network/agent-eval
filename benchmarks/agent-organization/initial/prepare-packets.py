"""Materialize disjoint solver inputs and private reference keys from a sealed roster."""
import argparse
from hashlib import sha256
import json
import os
from pathlib import Path

import pyarrow.parquet as parquet

ROSTER_DIGEST = '427d37ad9db69670a4d1ad7af4779d29508f8f47f756e68c8822e4c4cfadd011'


def serialize(value):
    return (json.dumps(value, ensure_ascii=False, sort_keys=True) + '\n').encode()


def write_immutable(path, blob):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        with path.open('xb') as file:
            file.write(blob)
    except FileExistsError:
        if path.read_bytes() != blob:
            raise ValueError(f'existing artifact differs: {path}')


def dataset_rows(data):
    for month in ('0826', '0926', '1026'):
        rows = parquet.ParquetFile(data / f'{month}.parquet').read(
            columns=['problem_idx', 'problem', 'answer'], use_threads=False)
        for row in rows.to_pylist():
            yield 'math', f'arxivmath-{month}/{row["problem_idx"]}', {
                'question': row['problem']}, row['answer']
    for split in ('olympiadbench', 'omnimath'):
        for row in json.loads((data / f'{split}.json').read_text()):
            label = row['label']
            if type(label) is not int or not -1 <= label < len(row['steps']):
                raise ValueError(f'bad reference for {row["id"]}')
            yield 'grading', row['id'], {
                'question': row['problem'], 'steps': row['steps']}, label


def prepare(roster_file, data, target):
    roster_bytes = roster_file.read_bytes()
    if sha256(roster_bytes).hexdigest() != ROSTER_DIGEST:
        raise ValueError('roster differs from registration')
    roster = json.loads(roster_bytes)
    selected = {(family, case): group for family in ('math', 'grading')
                for group in ('decision', 'calibration') for case in roster[family][group]}
    manifest = []
    seen = set()
    for family, case, packet, reference in dataset_rows(data):
        key = family, case
        if key not in selected:
            continue
        if key in seen or reference is None or not packet['question']:
            raise ValueError(f'duplicate or incomplete case {key}')
        seen.add(key)
        payload = serialize(packet)
        digest = sha256(payload).hexdigest()
        # The dispatcher sends only payload bytes, with no source identifier or sibling paths.
        write_immutable(target / 'inputs' / f'{digest}.json', payload)
        reference_bytes = serialize({'family': family, 'reference': reference})
        write_immutable(target / 'private' / 'references' / f'{digest}.json', reference_bytes)
        manifest.append({'family': family, 'case': case, 'group': selected[key], 'input': digest,
                         'reference': sha256(reference_bytes).hexdigest()})
    if seen != set(selected) or len({row['input'] for row in manifest}) != len(seen):
        raise ValueError('roster does not map one-to-one to distinct inputs')
    write_immutable(target / 'private' / 'manifest.json',
                    serialize(sorted(manifest, key=lambda row: (row['family'], row['case']))))


if __name__ == '__main__':
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('roster', 'data', 'target'):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    prepare(args.roster, args.data, args.target)
