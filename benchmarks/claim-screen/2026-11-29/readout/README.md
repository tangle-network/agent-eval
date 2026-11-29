# Readout: claim screen of recent arXiv conjectures (registration claim-screen-arxiv-conjectures-20261129)

This is the sealed readout of the registration in this folder's parent: `spec.json`, sealed into `design.json` at 2026-11-29T01:26:05Z (initial digest `66653b80`), amended twice before the outcomes it concerns were read (03:20:39Z venue, 03:34:27Z wording; current digest `e6a19dd0`).
The ledger was frozen for this readout on 2026-11-29 at 06:20Z (screen, attempt and verify records) and updated at 09:10Z for the (7,4) case of 2611.20820#3, which changes no row's stage flags.

## Funnel

`funnel.txt` is the registration's own render, `seal.ts funnel readout/rows.jsonl`, over every population row; `check.sh` (run in this repository's gate) runs `seal.ts verify`, re-renders the funnel from `rows.jsonl` and compares it with `funnel.txt` and `survivors.json`.

```
population: statements extracted by source.py from the window's papers
input: 2917
stage      entering  excluded  remaining
---------  --------  --------  ---------
inScope    2917      795       2122     
read       2122      1882      240      
posed      240       70        170      
finite     170       110       60       
reach      60        7         53       
open       53        0         53       
attempted  53        39        14       
hit        14        2         12       
verified   12        2         10       
surviving: 10  (input 2917 = surviving 10 + excluded 2907)
partition notInScope: 795 rows from 'inScope' — reported separately, never pooled
partition unread: 1882 rows from 'read' — reported separately, never pooled
partition openNotAttempted: 39 rows from 'attempted' — reported separately, never pooled
partition falsePositive: 2 rows from 'verified' — reported separately, never pooled
```

Yield per stage (remaining over entering): read 240/2122 (11.3%), posed 170/240, finite 60/170, reach 53/60, open 53/53, attempted 14/53, hit 12/14, verified 10/12.
Per-statement yield, verified over read: 10/240 = 4.2%.
The prior reference (30 hand-picked claims pressed as model-driven runs, 1 verified refutation, 3.3%) used a different selection procedure; the two rates sit side by side, not as a controlled comparison.

## Targets

- Denominator target, at least 100 statements read with every stage's denominator recorded: met, 240 read; every cut carries its reason on the row.
- Result target, at least 3 rows surviving `verified`: met, 10.

## Verified results by kind

| Kind | Rows | Statement |
|---|---|---|
| (a) refutation of a stated conjecture | 2 | 2611.30048#1: no self-orthogonal [q+2,3] MDS code for even q >= 4 (false at q = 16); 2611.27685#1: a remoteness-minimising tree with a given segment sequence is starlike or has two branch vertices (false: three segment sequences whose minimisers all have three branch vertices) |
| (b) negative answer to a question as posed, elementary; substantive versions open | 1 | 2611.21979#3: the analogue of generic separating weights for other operators (fails on the weighted path P_3 and a single arc) |
| (c) bounded confirmation, not a proof | 6 | 2611.32465#4 (every graph of order <= 10); 2611.20820#3 (maximum exactly 2^r at six new (n, r), including (7,4), which the source names the smallest open case of Shukla's conjecture); 2611.26110#1 (8 <= n <= 400, conditional on the source's proven corollary); 2611.28840#1 (3 <= k <= 20); 2611.30684#3 (14,949 further partitions); 2611.21013#1 (65 <= k <= 2526) |
| (d) new exact values | 1 | 2611.19635#3: N(3,8) = N(4,8) = 84 and N(7,7) = 42 (the first two may have been known to earlier authors who did not list them) |

False positives (partition `falsePositive`), each a correct counterexample that failed the novelty check:
- 2611.32794#5: the conjecture's own posers refuted it in a later version of their paper before the source restated it.
- 2611.22824#4: the conjecture as printed fails for k = d in {4, 5, 6}, where its threshold drops to 2, but the counterexamples are the published extremal graphs of the work it restates, and the printed statement omits that work's k >= 7 hypothesis.

## Where each result was computed

Searches before the first amendment ran as development jobs on shared build hosts; after it, searches ran as local runs of at most 4 threads and 5 minutes on the authoring host until 2026-11-29 04:23Z, and everything after that in cloud sandboxes. Core-seconds are user plus system time as recorded on each row (`attempts.jsonl`).

| Row | Outcome | Search venue | Search core-s | Checks |
|---|---|---|---|---|
| 2611.30048#1 | (a) | one build-host development job | 5,012 | authoring host |
| 2611.27685#1 | (a) | authoring host, 4 threads | 991 | cloud sandbox, 13 core-s |
| 2611.21979#3 | (b) | two build-host development jobs | 5,792 | authoring host |
| 2611.32465#4 | (c) | authoring host, one thread (two build-host jobs cancelled before running) | 3.4 (wall) | authoring host |
| 2611.20820#3 | (c) | four build-host development jobs and two sub-second local runs; (7,4) in a cloud sandbox | 62 (sandbox 6,215 for (7,4)) | authoring host; (7,4) in a cloud sandbox, 165 core-s |
| 2611.26110#1 | (c) | authoring host, 4 processes; an extension ran in a cloud sandbox (n = 889..1000, all monotone, unchecked and not contiguous with 400, so not part of the verified range) | 322 (sandbox about 70,000) | authoring host |
| 2611.28840#1 | (c) | authoring host, sub-minute runs (build-host jobs withdrawn or cancelled before output) | not recorded | authoring host |
| 2611.30684#3 | (c) | two build-host development jobs | 3,626 | authoring host |
| 2611.21013#1 | (c) | authoring host, 4 threads; reproduced byte for byte in a cloud sandbox | 863 (sandbox 1,239) | cloud sandbox, 142 core-s |
| 2611.19635#3 | (d) | authoring host, 4 threads | 509 | authoring host |
| 2611.32794#5 | false positive | one build-host development job | 5,460 | authoring host |
| 2611.22824#4 | false positive | authoring host, development runs | <= 10 | cloud sandbox, 6 core-s |

## Attempts that ended without a hit

| Row | What was tried | Core-s |
|---|---|---|
| 2611.25381#2 (strong edge colouring, Ore-degree bound) | an exhaustive generator for connected graphs with theta <= 16 on at most 10 vertices, validated against known graph counts through 9 vertices, found no graph above the bound in development runs; its last-order pruning was not proven sound, so no range is claimed | 72 |
| 2611.29726#2 (Schrijver's bound on Eulerian orientations, mixed even degrees) | exact counts for families of complete graphs minus short cycles, disjoint odd cliques or overlapping cliques (up to 21 vertices) all satisfy the bound, the closest at natural-log ratio -0.030 | <= 360 |

The stage that removed the most candidates is `read`: 1,882 in-scope statements were never read, because the screen read rows in the registered order only as far as its time allowed; among read rows, `finite` removed the most (110 of 170).
39 rows passed `open` and were not attempted (`openNotAttempted`); each records why on its row.

## Files

- `rows.jsonl`: every population row (2,917), with its id and the fields the sealed admission reads.
- `attempts.jsonl`: every attempted row with the registration's per-row fields (screen reason, source's own range, method, novelty search, attempt range, kind and core-seconds, the three verification reasons) and its outcome.
- `funnel.txt`, `survivors.json`: the protocol's render and the survivor and false-positive ids, both compared by `check.sh`.
- Certificates, the two checks per result and draft notes to the authors are kept outside this repository; nothing has been sent to any author.
