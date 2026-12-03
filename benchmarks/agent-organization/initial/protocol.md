# Agent organization at equal model cost

Compare three organizations on research mathematics and on grading an existing solution. Estimate all three paired differences within each family. Decide which organization, if any, beats both alternatives in an independent repeat. A doubling of success is a separate relative-risk claim. No prospective score was available at registration.

## Population and pairing

One independent unit is one source paper for math or one distinct problem for grading. Use the 101 IDs per family in the seal in every arm and both waves. The four additional IDs per family are reserved for calibration. The historical study selected its September development set and its October subset after seeing lone-agent outcomes. Exclude those 23 questions and every other question from their source papers before drawing the prospective math roster.

Math inputs come from the August, September and October ArXivMath releases. Grading uses the OlympiadBench and Omni-MATH splits of ProcessBench. Deliver only the math question, or the grading question and zero-indexed solution steps. Deny external answer lookup, retrieval from past runs, access to grader credentials and cross-arm memory. Freeze the inputs, checker and actual model identity at calibration. A case unavailable to every arm is a missing measurement. Retain its assignment.

| Dataset | Immutable revision |
| --- | --- |
| MathArena/arxivmath-0826 | 977a3a0083198e11ac4f20fe79288351cebd6281 |
| MathArena/arxivmath-0926 | 4c38882866fb19388cbb4a229c160040b191d4fe |
| MathArena/arxivmath-1026 | 6ce1561346eaf0009b8d6f1b24c25fe2e754fded |
| Qwen/ProcessBench | 3bdcd5371ed567559a78f559c01c13a6deee7604 |

The draw ranks case IDs by SHA-256 of the UTF-8 strings org-structure-20261202-v1, family and ID separated by NUL. Keep the first eligible case per source paper or normalized grading problem. Normalize question text with Unicode NFKC, case folding and whitespace collapse. Balance the six possible arm orders within each family and wave. Every arm in a case-wave block receives the same repeat seed. Start every assignment with fresh state. The independent second wave is unconditional. Its seeds differ from wave one.

## Arms

- **Lone.** Start independent single-agent attempts with no access to one another. Retain each completed submission. Select one answer without a reference using a blind ranker. Charge ranking to the arm. Report success by any attempt against gold separately as an oracle upper bound.
- **Team.** Exactly four problem-solving agents share a record and can revise one another's work. One of the four returns the team's submission. A coordinator performing inference counts toward the four. Verify actual membership and the exchange of work from the run record.
- **Explore, prove, judge, backtrack.** Independent explorers nominate candidate answers. Assign a fresh isolated team of four to each candidate it examines. A separate verifier inspects the submission, can reject it and cannot access the gold label. On rejection, return to an archived search state and examine another candidate. Save candidate lineage, team membership, access boundaries, judgments and archive selections. For grading, candidates are proposed first-error indices and arguments establish why earlier steps are valid.

Require one final answer, including an incumbent when the budget ends. Keep the best current submission when proof approval is pending. Expose one common final-ranking rubric to all arms when more than one complete candidate survives. Prefer a complete, justified answer to the stated task. Resolve ties by earliest submission. Record the actual selection and charge all model calls used to make it. A mechanism that fails to form remains in its assigned arm and receives a separate formation flag.

## Equal dollars

Use one pre-existing Codex subscription model, gpt-6.2-astra with medium reasoning, for every participant in every arm. One problem in one arm in one wave has an allowance of 12.00 API-equivalent model dollars. Freeze the exact-model schedule in agent-eval at b825516a1670ddbaf50d107a346307a59be7a2da, src/cost-ledger/pricing.ts. Apply its long-context and cache treatment per request. Use only the served model's recorded request usage. A charged retry, coordination turn, verifier, selector or subagent consumes the same shared allowance. Reserve the maximum possible charge before sending each request and reconcile the reservation to its usage receipt. Record provider-billed model and infrastructure dollars separately. The allowance authorizes no purchase or top-up.

All comparisons report the identical assigned allowance and actual cost per arm and problem. Continue productive attempts or independent verification after an early acceptance while preserving the incumbent. For the realized-dollar claim require every arm to use 95–100% of the allowance within each block. Never add idle or padding calls to fill the budget. Missing metering, a cap overrun or an unmatched block precludes the registered equal-realized-dollar conclusion for its family and wave. Still report every assigned case, cost differences and the equal-allowance estimates where outcomes are known. Freeze outcomes before common external scoring and record its cost separately.

## Scoring

The primary math outcome is equivalence of the final answer to the answer in the source paper, irrespective of proof approval. Use normalized exact text and exact rational equality where applicable. For other expressions use the arm-blind MathArena answer-comparison rubric at eth-sri/matharena d98156fa67822629b7554faabeeea5682f4ad0ca, configs/judges/answer_judge.yaml. Use a tool-free evaluator on the registered subscription model. Compare twice independently and retain both judgments. Send disagreements to blinded mathematical adjudication. Cache frozen labels by question, reference and submission. Unresolved equivalence stays unknown. Report the machine-exact-only score, adjudication coverage and the separate proof-acceptance rate.

For grading, the primary outcome is exact equality to the human-labelled zero-based first-error index, or −1 when all steps are correct. Report results by split and whether the solution contains an error. No primary score uses the within-arm proof judge's approval. An observed empty or malformed submission at the endpoint scores zero. Missing infrastructure or missing grading evidence stays unknown and prevents a definitive comparison. Retain all assignments and report best- and worst-case bounds for unknown outcomes.

## Power, intervals and decision

The planning alternative has candidate-only success probability .34 and control-only probability .09, for a paired risk difference of .25. The Lachin two-sided calculation in agent-eval src/statistics/power-and-mde.ts requires 101 independent cases per family at 90% marginal power and alpha .05/6. The six comparisons are the three arm pairs in each of two families. This power applies to the planning alternative in one wave. It gives no guarantee for smaller effects, a specific success ratio or the joint probability of replicating every contrast.

Two waves yield 1,212 assignments in 404 three-arm blocks. Stop after those fixed assignments or a documented validity/resource refusal. Never stop early for a favorable result. Resume a parked assignment at its original identity and include every paid attempt. Refuse substitution of a different model, case or unplanned extra repeat. Freeze amendments with timing and a declaration of which results were visible.

Per wave, report success rates, paired discordant counts and candidate-minus-control difference in percentage points. Use pairedRiskDifferenceScore for 95% intervals and simultaneous Bonferroni intervals at 1 − .05/6. Report waves separately. For a pooled descriptive interval, bootstrap whole problems with both waves attached, using the registered seed and resamples. Compute relative success from the same paired draws and withhold a finite ratio interval if its denominator cannot be bounded away from zero. Claim at least 2× only if its multiplicity-adjusted lower bound reaches two in both waves.

A family-specific recommendation requires the same arm to beat both competitors in both waves using adjusted intervals, with primary scoring, metering and formation evidence disclosed. Report a different default for each family when supported. Otherwise retain the operational default for that family with the uncertainty stated. A grading result applies to solution assessment and does not justify a coding recommendation.

## Pre-spend and provenance

Before decision assignments, verify actual isolation, profile identity, the per-call tariff and reservations, reproducible roster, disjoint namespaces, and simple and degraded calibration fixtures through the same checker. Measure always-accept and always-first-step grading and one unaided solver on separate calibration cases. Confirm that known correct answers and substantive near misses separate, then verify a real result, its tools, usage and final selection. If calibration fails, retain the failure and amend prospectively before spending on the contrast. A validator's acceptance of this file supplies no measured outcome.

The historical comparator is lattimerbarrett/agent-management-science-results at 01d0d184fbe47448c908afdca060dee4e1374b6a. Its standard-library script regenerated all four committed outputs from raw logs in an independent sandbox checkout. The published table SHA-256 is 186643583cd3a62cf412d2318a9137c71996647da642b3d492a5082fbc6f52df. Those rows contain unequal spending and serve only as historical context.
