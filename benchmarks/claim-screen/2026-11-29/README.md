# Claim screen: recent arXiv conjectures, screened, searched and checked twice

This folder registers a measured pipeline for finding counterexamples to, or extending the verified range of, conjectures stated in recent arXiv papers.
The registration is `spec.json`, sealed into `design.json` before any screen, attempt or check outcome was read.

## What is measured

One row per statement: a theorem-like environment that a paper prints as a Conjecture, Question, Problem or Open problem.
`source.py` lists the window's papers through the arXiv API, downloads their LaTeX source, and extracts every such environment with its identifier, version, label, file and line range.
`rows.py` joins each statement with its screen, attempt and verification records.
The sealed admission funnel in `spec.json` then counts, stage by stage, how many rows entered, how many were cut and how many remain:

| Stage | A row passes when |
| --- | --- |
| `inScope` | its paper's primary category is a target category and its abstract carries a strong cue |
| `read` | the screen read it, in the registered order |
| `posed` | the paper poses it as open |
| `finite` | a finite object could refute it, or a finite instance could confirm it |
| `reach` | an instance beyond the paper's own verified range can be decided by exact search within the attempt budget |
| `open` | the novelty search finds no resolution |
| `attempted` | exact search ran on it |
| `hit` | the search returned a certificate of a refutation or of a completed range |
| `verified` | an independent derivation and a standalone standard-library re-check both accept the certificate, and the result is new |

Rows cut at `verified` are false positives and are reported in their own partition with the failing check's reason.
Every cut records its reason on the row.

## Reproduce

```sh
python3 -I benchmarks/claim-screen/2026-11-29/source.py list --out data
python3 -I benchmarks/claim-screen/2026-11-29/source.py fetch --out data
python3 -I benchmarks/claim-screen/2026-11-29/source.py extract --out data
python3 -I benchmarks/claim-screen/2026-11-29/rows.py data > rows.jsonl
pnpm exec tsx benchmarks/claim-screen/2026-11-29/seal.ts verify
pnpm exec tsx benchmarks/claim-screen/2026-11-29/seal.ts funnel rows.jsonl
```

The listing reads arXiv at the time it runs, so a later listing can differ from the one this registration's readout used; the readout retains its own `papers.jsonl`.
The extraction reads only environments, so a conjecture stated inline in prose is outside the population.

## Instruments

| File | sha256 |
| --- | --- |
| `source.py` | `f3d7be686f89a3ff45e3c4522df9540443affd5826581dcad88eafb8bbb9a4bd` |
| `rows.py` | `e6e94980d5eb7f534c042beeaa0f2c4f666aff4114b319f7677723b3c2fc8b1f` |

Both use the Python standard library only.

## Readout

The sealed readout (funnel, results by kind, where each was computed) is in [`readout/`](readout/README.md).
