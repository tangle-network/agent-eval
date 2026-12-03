"""Prepare balanced arm orders and paired repeat seeds before a campaign."""
import hashlib
import itertools
import json
from pathlib import Path

roster = json.loads(Path(__file__).with_name('roster.json').read_text())
orders = list(itertools.permutations(['lone', 'team', 'explore-prove-judge-backtrack']))


def digest(*parts):
    return hashlib.sha256('\0'.join(map(str, parts)).encode()).hexdigest()


rows = []
for wave in (1, 2):
    for family in ('math', 'grading'):
        cases = sorted(roster[family]['decision'],
                       key=lambda case: digest(roster['seed'], 'order', family, wave, case))
        for index, case in enumerate(cases):
            block = index // len(orders)
            permutations = sorted(orders, key=lambda p: digest(roster['seed'], wave, family, block, *p))
            seed = digest(roster['seed'], 'attempt', family, wave, case)[:16]
            for slot, arm in enumerate(permutations[index % len(orders)], start=1):
                rows.append(dict(family=family, wave=wave, case=case, slot=slot, arm=arm, seed=seed))
print('\n'.join(json.dumps(r, sort_keys=True, separators=(',', ':')) for r in rows))
