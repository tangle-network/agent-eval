# Readout: claim screen, window 2 (registration claim-screen-arxiv-conjectures-window2-20261129)

This is the sealed readout of the registration in this folder's parent. The registration is `spec.json`, sealed into `design.json` at 2026-11-29T18:15:00Z (initial digest `91ab09b7`). It was amended twice, at 18:51Z and 19:15Z, before any attempt ran: both amendments were instrument fixes with no change of stage, definition or rule. The current digest is `38fc09ab`.
The window-2 ledger (first-screen, full-screen, attempt and verify records) was frozen for this readout on 2026-11-30 at 05:50Z.

## Funnel

`funnel.txt` is the registration's own render, `seal.ts funnel readout/rows.jsonl`, over every population row. `funnel-U.txt` and `funnel-O.txt` apply the same sealed admission to each stratum's rows (`seal.ts funnel readout/rows.jsonl U|O`).
`check.sh`, run in this repository's gate, does three things:
- runs `seal.ts verify`;
- re-renders all three tables from `rows.jsonl` and compares them with the committed files;
- compares the survivors, false positives and not-new rows with `survivors.json`.

```
population: the 2,917 rows of window 1's readout, with window 2's records joined by rows.py
input: 2917
stage      entering  excluded  remaining
---------  --------  --------  ---------
window2    2917      996       1921     
read       1921      0         1921     
posed      1921      442       1479     
finite     1479      706       773      
reach      773       538       235      
open       235       38        197      
attempted  197       174       23       
hit        23        0         23       
verified   23        1         22       
surviving: 22  (input 2917 = surviving 22 + excluded 2895)
partition outsideWindow2: 996 rows from 'window2' — reported separately, never pooled
partition unread: 0 rows from 'read' — reported separately, never pooled
partition openNotAttempted: 174 rows from 'attempted' — reported separately, never pooled
partition falsePositive: 1 rows from 'verified' — reported separately, never pooled
partition notNew: 1 rows from 'verified' — reported separately, never pooled
```

| Stage | Pooled | Stratum U (never read in window 1) | Stratum O (open in window 1, not attempted) |
|---|---|---|---|
| in window 2 | 1,921 | 1,882 | 39 |
| read | 1,921 | 1,882 | 39 (window 1's reading) |
| posed | 1,479 | 1,440 | 39 (window 1's verdict) |
| finite | 773 | 734 | 39 (window 1's verdict) |
| reach | 235 | 208 | 27 |
| open | 197 | 173 | 24 |
| attempted | 23 | 17 | 6 |
| hit | 23 | 17 | 6 |
| verified | **22** | **17** | **5** |

Yield per stage, remaining over entering (pooled):

| Stage | Remaining / entering |
|---|---|
| posed | 1,479/1,921 |
| finite | 773/1,479 |
| reach | 235/773 |
| open | 197/235 |
| attempted | 23/197 |
| hit | 23/23 |
| verified | 22/23 |

Per-statement yield, verified over read:
- pooled: 22/1,921 = 1.1%;
- stratum U: 17/1,882 = 0.9%;
- stratum O: 5/39 = 12.8% (these rows had already passed window 1's `open` stage).

Window 1 read 240 rows and verified 10 (4.2%). Window 2's first screen read every row of stratum U, so `read` no longer selects, and its per-read yield is not comparable with window 1's.

The stage that removed the most candidates is `finite` (706 of 1,479). Next are `reach` (538 of 773) and `posed` (442 of 1,921).
174 rows passed `open` and were not attempted (`openNotAttempted`). Attempts went best-first by tier, and the window stopped once the result target was met.
Every attempted row produced a hit. 21 of the 23 attempts were range or value searches, and those report a hit when they complete a range or decide the values. So `hit` measures completed computations; `verified` is the stage that tests them.

## Targets

- **Result target, at least 10 rows surviving `verified`: met, 22.**
  - Stratum U: 17.
  - Stratum O: 5.
- **Cost target, core-seconds and input tokens per verified result both below window 1's: met for core-seconds, missed for tokens under the registered accounting.** Details are under Cost.
- **No row in `notNew`: missed, 1 row.** 2611.29486#1 passed both checks, but the d = 3 case had already been settled outside arXiv. Details are under False positive.

## Verified results by kind

| Kind | Rows | Statement and verified range |
|---|---|---|
| (a) refutation of a stated conjecture | 1 | 2609.16843#2: for 26 <= d <= 1000 the 3-sumfree sequence S_{1,d-1,2d-1} has preperiod d+3 and period d modulo 8d-3, not the printed 8d-1 |
| (b) negative answer to a question as posed, elementary; substantive versions open | 1 | 2611.05178#5: the Wagner graph (subcubic, odd girth 5) has no partition into an independent set and components of order at most 3 |
| (c) bounded confirmation, not a proof | 16 | 2609.37093#1 (odd m = 11..27) and #4 (odd m = 11..21): five-weight codes; 2610.05776#4: least N with a(N) = v is L_{4v-5}, all N <= 10^10; 2610.17267#1: g(a,b) >= 4f(a,b) for coprime pairs with 201 <= b <= 3000; 2610.34300#1: N_C(2^17-1) = 2^273-1; 2611.05623#1: 2-adic valuation of A_k(4n+3), k <= 4096, n <= 5000; 2611.06275#1: supertoken-graph diameter at 21 new (n, s, k); 2611.11574#2 and #3: the only Delta-triple of N_p^2 is (t_p, rho_p^2, 3 sigma_p^2), and N_p^2 is Delta-primitive, for the 11 unchecked odd primes 73..173, so every odd prime p <= 173 is decided; 2611.12065#4: B_n the only good colouring of T(n) with 3n folds, n <= 194; 2611.12199#5: M(n,t) = 2^{n-1}-1 for 3 <= t <= n, n <= 6; 2611.19627#1: no type-i quaternary sequence at M = 16, 20; 2611.26439#1: Matching-Jack positivity for n = 9..17; 2611.26439#3: operator b-positivity for every mu of size 6, n = 6..16; 2611.27781#4: tight Hamilton decompositions of K_n^(k) at (4,10), (4,11), (4,13), (5,11), (5,12); 2611.32201#1: girth(D(k,4)) = g_k for 25 <= k <= 29 |
| (d) new exact values | 4 | 2610.03038#1: the sequence is not hypergeometric, so the minimal recurrence order is exactly 2 (given the source's Theorem C); 2611.19508#1: g(C_8 + C_8) = g(C_9 + C_9) = 17; 2611.19635#4: rho(a,b) for 286 pairs beyond the source's table; 2611.12199#4: M(n,t) for every n = 3..6 and t = 2..C(n, floor(n/2)) |

By stratum: U has (a) 1, (b) 1, (c) 12, (d) 3; O has (c) 4, (d) 1.

Each row's verified range is `verify.range` in `attempts.jsonl`. These are the strength caveats a reader should know; the verify records name them, or a read of the source against them does.
- **2609.16843#2:** the printed 8d-1 may be a misprint for 8d-3. It fails at every generic d, though, not at a degenerate parameter, so the registered misprint rule does not apply. The content is the corrected modulus.
- **2609.37093#1:** the source's own theorem already covers m = 11, 13 and 15, so the new part is m = 17..27.
- **2611.05623#1:** several residue classes of k already follow from the source's theorems.
- **2611.12065#4:** the source proves the minimum 3n for all n. The new part is uniqueness, and beyond n = 11 it rests on the source's ring lemma.
- **2611.19627#1:** a short parity argument appears to settle every M. The bounded range is correct but weak.
- **2611.26439#1:** n <= 11 was already published, so the new part is n = 12..17.
- **2611.32201#1:** k = 27 and 28 were already proved, and k = 26 also follows from k = 25 by a known relation.
- **2611.19635#4:** the diagonal values n = 9..16 are already in OEIS, and rho(19,19) follows from a known formula. 233 of the 286 values are substantive and new.
- **2610.03038#1:** conditional on the source's Theorem C, which is checked for 3 <= n <= 300.
- **2611.12199#4:** the four t = 2 values are the source's own M(n,2) = 2^{n-1}, so 31 of the 35 values are new.

## False positive (partition `falsePositive`, also `notNew`)

- **2611.29486#1** (stratum O), Thomasse's conjecture at d = 3: every oriented graph with minimum out-degree 3 has a directed path with 6 arcs.
  - Both checks decide d = 3 in full.
  - A public formal-proof repository, not on arXiv, already contains the machine-checked d = 3 statement. It was added five months before the source appeared.
  - The case also follows in a few lines from the source's own extension lemma together with the cycle bound for oriented graphs.
- **What the novelty search missed:** the registered search covers arXiv versions, citing works, arXiv term searches and cited works. It cannot see results published only in code repositories, and a web search at check time found this one.

## Not counted

- **2611.05531#1** (stratum U), the Hamiltonicity of bicirculants.
  - Its attempt ran, and its compute completed every odd m from 3465 through 3889.
  - The registered novelty pass then closed the row at `open`. A later version of an earlier paper, posted before the source, states a theorem that with the source's cited reduction gives the conjecture.
  - So the row never reached `attempted` in the funnel. Its 2,841 core-seconds count in the search cost.

## First-screen audit

- The full screen re-read 115 of the first screen's cut rows, the seeded tenth the registration selects.
- It would have kept none of them.
- On 3 of them it disagreed with one first-screen flag, but cut the row at another stage. No row's flags changed (`audit.json`).

## Cost

- **Search core-seconds**, by the registered accounting (sum of `attempt.coreSeconds`, cgroup readings in the sandbox): 34,724.3 over 22 verified results, **1,578 per verified result**, against window 1's 2,300.
  - This includes 2,390 core-seconds of an earlier 2611.12199 run that a data race made invalid, and the 2,841 of 2611.05531#1.
- **Verification core-seconds:** 44,940 (a check shared by two rows counted once). They are reported beside the search figure, not in it.
- **Input tokens, by the registered accounting:**
  - Claude, counting cache creation and cache reads, every session and sub-agent transcript of the lane from the registration's merge to this readout: 825.3M input tokens (measured at 2026-11-30 05:52Z).
  - The coding-plan model of the sandbox agents, recorded on each run's receipt: 105.7M input. This is a lower bound, since several receipts record a lower bound.
  - Together, **42.3M input tokens per verified result** ((825.3M + 105.7M) / 22), against window 1's 40M. **The token target is missed.**
  - Claude tokens alone, the basis of window 1's figure (its sandbox agents' tokens were not recorded), come to 37.5M per verified result, below that figure.
  - Output tokens: 7.3M on Claude and 1.0M on the coding plan.
- **Sandbox compute:** $2.39 across 12 cloud-sandbox runs. That includes $0.52 for a duplicate run of batch I, pressed when an earlier refused press of the same batch was later re-pressed. Nothing in the ledger reads that duplicate.

## Where each result was computed

Every attempt and every check ran in a cloud sandbox (8 vCPUs) as a compute play under the registered driver `attempt_driver.py`, at most two driving at once. Core-seconds are the driver's cgroup readings. Development runs on the authoring host were limited to one CPU, 1 GB and 60 seconds, and no outcome was taken from them. Runs are named by batch: `attempts-a` to `-d`, `checks-e`, `batch-f` to `-k`.

| Row | Stratum | Outcome | Search run | Search core-s | Check run | Check core-s |
|---|---|---|---|---|---|---|
| 2609.16843#2 | U | verified, kind (a) | attempts-a | 1,179 | attempts-d | 158 |
| 2609.37093#1 | U | verified, kind (c) | attempts-d | 32 | batch-i | 123 |
| 2609.37093#4 | U | verified, kind (c) | attempts-d | 6 | batch-i | 123 (shared with 2609.37093#1) |
| 2610.03038#1 | U | verified, kind (d) | attempts-a | 4 | attempts-d | 28 |
| 2610.05776#4 | U | verified, kind (c) | attempts-a | 8 | attempts-d | 9,728 |
| 2610.17267#1 | U | verified, kind (c) | attempts-b | 20 | checks-e | 73 |
| 2610.34300#1 | U | verified, kind (c) | attempts-d | 14 | batch-j | 19 |
| 2611.05178#5 | U | verified, kind (b) | attempts-b | 604 | checks-e | 133 |
| 2611.05531#1 | U | ran, but the row was closed at the open stage (not a funnel hit) | attempts-c | 2,841 | none |  |
| 2611.05623#1 | U | verified, kind (c) | attempts-c | 51 | batch-f | 1,389 |
| 2611.06275#1 | U | verified, kind (c) | attempts-d | 1,449 | batch-i | 6,454 |
| 2611.11574#2 | U | verified, kind (c) | batch-i | 618 | batch-k | 1,126 |
| 2611.11574#3 | U | verified, kind (c) | batch-i | 618 | batch-k | 1,126 (shared with 2611.11574#2) |
| 2611.12065#4 | U | verified, kind (c) | batch-f | 241 | batch-j | 3,689 |
| 2611.12199#4 | U | verified, kind (d) | batch-j | 1,757 | batch-k | 102 |
| 2611.12199#5 | U | verified, kind (c) | batch-j | 879 | batch-k | 102 (shared with 2611.12199#4) |
| 2611.19508#1 | U | verified, kind (d) | attempts-b | 1,102 | checks-h | 6,212 |
| 2611.19627#1 | U | verified, kind (c) | attempts-a | 315 | attempts-d | 969 |
| 2611.19635#4 | O | verified, kind (d) | batch-g | 1,952 | batch-j | 2,152 |
| 2611.26439#1 | O | verified, kind (c) | attempts-c | 5,234 | batch-g | 8,769 |
| 2611.26439#3 | O | verified, kind (c) | attempts-b | 11,173 | batch-f | 545 |
| 2611.27781#4 | O | verified, kind (c) | attempts-d | 4,520 | batch-j | 1 |
| 2611.29486#1 | O | not new (both checks pass; already published) | attempts-d | 4 | batch-j | 815 |
| 2611.32201#1 | O | verified, kind (c) | attempts-b | 103 | checks-e | 2,455 |

## Process notes

- **Post-delivery drift:** after delivering, the sandbox root agent of every compute play explored the box or tooling instead of ending. Each run was cancelled by operator choice once its deliverable was complete and submitted. The coordinator's end condition, not the play text, is where this needs fixing.
- **Refused presses:** a press refused before registration left the play revision unpressable. Fixed upstream during this window; later presses that were refused could be sent again.

## Files

- `rows.jsonl`: every population row (2,917), with its id and the fields the sealed admission reads.
- `attempts.jsonl`: every attempted row with the registration's per-row fields and its outcome. The per-row fields are the screen reasons, the source's own range, the method, the novelty search, the attempt range, kind and core-seconds, and the three verification reasons.
- `funnel.txt`, `funnel-U.txt`, `funnel-O.txt` and `survivors.json`: the protocol's render and the survivor, false-positive and not-new ids. `check.sh` compares all of them.
- `audit.json`: the first-screen audit.
- `costs.json`: core-seconds by the registered accounting.
- Certificates, the two checks per result and draft notes to the authors are kept outside this repository. Nothing has been sent to any author.
