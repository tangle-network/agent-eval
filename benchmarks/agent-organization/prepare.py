"""Plan the development panel without looking at any prospective submission."""
import csv
import hashlib
import json
import sys
from pathlib import Path

source, destination = map(Path, sys.argv[1:])
seed = 'organization-pilot-20261202-v2'
def rank(*parts):
    return hashlib.sha256('\0'.join([seed,*map(str,parts)]).encode()).hexdigest()
def write(file, value):
    (destination/file).write_text(json.dumps(value, indent=2, sort_keys=True)+'\n')
panel = json.loads((source/'panel.json').read_text())
with (source/'runs.csv').open() as f:
    first={(r['month'],r['problem']):r['solved']=='True' for r in csv.DictReader(f)
           if r['system']=='lone' and r['run_no']=='1'}
import objective
keys=json.loads((source/'keys.json').read_text())
cases=[]
for month, ids in panel.items():
    for index in ids:
        short='p'+str(index%100);reference=keys[month][short]
        kind=objective.kind(reference)
        cases.append({'case':month+'/'+short,'firstLoneMiss':not first[month,short], 'keyKind':kind,
                      'objective':kind!='adjudication','origin':'historical-development'})
cases.sort(key=lambda r:rank('case',r['case']))
write('roster.json',cases)
first_case=next(row['case'] for row in cases if row['firstLoneMiss'] and row['objective'])
rows=[]
for wave in [1,2]:
    rows.append({'phase':'noise','case':first_case,'arm':'solo','repeat':wave,'order':1,
                 'seed':rank('noise',first_case,wave)[:16]})
rows.append({'phase':'cost-calibration','case':first_case,'arm':'peers-4','repeat':1,'order':2,
             'seed':rows[0]['seed']})
for wave in [1,2,3]:
    for item in sorted(cases,key=lambda r:rank('case-order',wave,r['case'])):
        case=item['case']
        order=sorted(['solo','peers-4'],key=lambda arm:rank('arm-order',case,wave,arm))
        for i,arm in enumerate(order,1):
            rows.append({'phase':'paired','case':case,'arm':arm,'repeat':wave,'order':i,
                         'seed':rank('paired',case,wave)[:16]})
(destination/'assignments.jsonl').write_text(''.join(json.dumps(r,sort_keys=True)+'\n' for r in rows))
