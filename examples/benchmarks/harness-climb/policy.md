# Selecting a sampling policy

The offline search reuses ordered independent samples from the same base harness, model revision, public verifier, call limits and task. Its five candidates vary the maximum number of draws (1, 2, 4) and whether an external public verifier can stop further draws. A fixed-count policy submits the highest public-verifier score, breaking ties by the earliest draw. An early-stop policy can submit as soon as the verifier certifies success. When the public verifier is unavailable, pass JSON null. In that case more draws cannot improve the choice unless a later draw supplies a score.

The execution owner uses the same decision function as the offline search. Run this after each completed verifier call. The JSON array contains the signals for this unit in their original order. Indexes are zero-based.

```sh
python3 policy.py step first-verified-4 '[]'
python3 policy.py step first-verified-4 '[0.4,1]'
```

The first call requests sample 0. The second submits sample 1. Each new draw must be independent of prior candidates and feedback for bank reuse to be valid. Commit to the draw order and identities before collecting scores. Pass only public verifier signals to this entry point. Keep the final judge and its grade outside the harness. A private exact evaluator may supply the offline outcome after the candidate decision.

## Receipt bank

The execution owner first admits receipts through its sealed board and verifies artifacts and costs. Provide an analysis projection with this shape. The example shows one sample of the four required in each search row.

```json
{
  "split": "search",
  "tasks": ["unit-a"],
  "repetitions": 1,
  "rows": [{
    "task": "unit-a",
    "repetition": 0,
    "samples": [{
      "receipt": "sha256:0000000000000000000000000000000000000000000000000000000000000000",
      "verifier": null,
      "score": 0.5,
      "usd": 0.1
    }]
  }]
}
```

Use stable domain-qualified task IDs from the frozen split manifest. Supply all registered tasks and repetitions, in distinct rows. Supply ordered samples with distinct receipt digests, the public verifier signal in [0,1] or null, the admitted native grade normalized with the sealed metric bounds, and the complete priced cost of the attempt including verifier work. A score of 1 in the public verifier means it certified success. The offline native grade can differ. Where the suite defines a continuous outcome only, retain its native grade and null solved flag in the source ledger.

```sh
python3 policy.py search search-bank.json > nomination.json
python3 policy.py select select-bank.json nomination.json > decision.json
python3 policy.integration.test.py
```

Seal the search nomination and its receipt bank in the ledger before opening select. Search compares five policies on the same four-draw bank by total normalized score per inference dollar, breaking ties by mean score, fewer samples and policy name. Only the leading challenger advances against single draw. Select needs a fresh bank with exactly the nominated maximum number of draws per unit. It keeps the challenger only if it improves score per inference dollar with at least the control's mean score. Freeze the chosen policy and its implementation digest before any final evaluation.

The measured bank cost counts every observed draw once. Per-policy inference dollars describe the prefixes that would have run under each policy. The parent run must reconcile other overhead and failed attempts separately, including costs without a graded receipt. Price the full development bank and overhead once in the final matched-dollar comparison. Search and select provide a nomination, not final statistical evidence. The host owns split seals, provenance, independent-unit bootstrap intervals, the frozen vendor comparison and held-out access.
