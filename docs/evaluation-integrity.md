# Evaluation claims and automated improvement

Use reusable cases to find a better candidate. Decide separately whether the evidence supports releasing it, and which users or tasks the claim covers. [Offline worked example](../examples/evaluation-integrity/)

## Declare the comparison without consuming data

Specify the population, sampling frame, independent unit and minimum useful effect before search. If several scenarios derive from one incident, give them a stable source identity and keep them together across development and final partitions for a new-incident claim. Repeating the same roster measures execution variability on those cases. Extending that result to unseen incidents requires evidence that the sample represents them. A custom gate owns its grouping of raw cell scores. [Claim definition](../src/experiment/claim.ts)

## Interpret small and inconclusive results

To attribute a difference to a prompt or code edit, compare the same served model snapshots. If changing models belongs to the treatment, declare both snapshots first and interpret the combined change. Distinguish a served-call receipt from a model name supplied by the caller.

Report the paired effect, interval, independent-unit count and decision together. Choose the estimand before choosing a small-sample procedure. A directional gain, an improvement in the mean and equivalence are different claims. An inconclusive release gate can still return a useful selected candidate or reveal a regression on final cases. [End-to-end comparisons](../tests/campaign/final-evidence-integration.test.ts)

## Opt into fresh final evidence

Give the host one trusted ledger for development and final exposure. Identify immutable task content across renames and keep every variant with its source. Preserve the journal and its trusted head across retries. Reconcile conflicting provenance before reserving again. On failure, inspect whether storage was unavailable, the request invalid or the source already used. [Ledger](../src/experiment/final-evidence.ts) · [Campaign integration](../src/campaign/final-evidence.ts)

The host must isolate reserved answers, credentials and model context from the author and preserve independent evaluator access. A ledger can document declared exposure. It cannot reconstruct an unlogged read. Keep the inputs, callbacks and state they capture stable throughout the comparison.

## Seal the rule and measured field

Register the quantity that answers the question. For a paired gain, identify the paired difference field, cluster unit and interval settings before collecting decision evidence. A seal binds the specification. An independent witness establishes when it existed. [Registered experiments](./experiment.md)

## Guard held-out text

A held-out answer is held out only while its words stay out of everything a candidate is built from or carries: the training corpus, the knowledge base, the prompt, a proposed change.
`heldOutTextGuard(heldOut, { words?, exempt?, mode?, maxDocuments? })` from the root banks every run of `words` consecutive words (default `SHARED_RUN_WORDS.default`, 5) of each held-out `{ id, text }`.
`scan({ id, text })` returns every run one text shares; `scanCorpus(corpus)` takes an array, any iterable or an async stream of corpus texts and returns `{ runs, common, leaked, contaminated, unguarded, scanned, clean, complete }`.
Each run names its words and its span on both sides: the text id, the offsets into the text as written, and the index of its first word.
Text is normalized before it is split: invisible format characters (soft hyphens, zero-width spaces, word joiners) are dropped, curly and modifier apostrophes become `'`, and each character is NFKC-normalized and lowercased. Case, smart quotes, invisible characters, compatibility forms (`mc²` and `mc2`), spacing and punctuation do not hide a copy. Words are then Unicode word segments in any script, and text without spaces is split by dictionary.

Two modes decide which shared runs are leaks:

- `exact` (the default): every shared run. Use it over text that should share nothing with the held-out answers: a knowledge base built for one candidate, a prompt, a proposed change.
- `rare`: a run leaks only when at most `maxDocuments` corpus documents carry it (default `RARE_RUN_DOCUMENTS.default`, 3); a run in more is common wording and is listed in `common` with its document count. Use it over a person's corpus, where five-word idioms recur across hundreds of documents and would mark most answers as leaked, while a copied answer sits in a few. A copied answer also carries runs no idiom does, so it still leaks. Deduplicate the corpus by content first: an answer copied into more than `maxDocuments` documents reads as common.

`scan` applies no mode, since one text cannot say how common a run is; scan a set of texts with `scanCorpus`.

Run it before a build, over the corpus the build reads, and refuse the build unless the report is `complete`: `clean` (no leaking run) with no `unguarded` held-out text.
Run it per candidate over what the candidate carries and write the result as a hard floor of the keep rule with `inherit: false` ([stages and paths](./stages-and-paths.md#keep-rule)), where no mean can outvote one leaked item and a leak the champion carries too still refuses.
`exempt` names texts whose runs are not leaks wherever they occur, such as the questions the held-out answers reply to.
A held-out text with no run to guard (fewer words than `words`, or only exempt runs) is listed in `unguarded`; it was not checked, `clean` says nothing about it, and `complete` is false.

The guard finds copied text, not paraphrase.
Canaries (`checkCanaries`) find a planted token in an output, `assertNoHiddenLeak` finds a grading-only value inside an agent's context, and the split rules above keep one source on one side.

## Audit an evaluator's errors

Give an independent evaluator fresh, verified good and bad controls from the intended population. Keep variants with their source, and keep the control-generation procedure comparable across audits. Measure false acceptance and false rejection separately. An evaluator that always accepts can look reliable on good controls alone. Record exclusions and unknown judgments. The release owner decides what upper error bounds are acceptable. [Evaluator construction](./evaluator-construction.md) · [Outcome validity](./outcome-validity.md)

## Test whether self-improvement is useful

Compare the starting agent, a direct edit or simple search, and the proposed method at equal actual resources and preparation. Retain all attempts, costs and final comparisons. Before interpreting a null result, establish that the generator produced plausible alternatives and that the evaluator can distinguish their quality. Test unseen tasks for a generalization claim and repeat across domains before claiming broad benefit. The [historical audit](../archive/2026-09-13-self-improvement-evidence-audit.md) preserves prior gains, nulls and regressions.

## Source and design rationale

The [benchmarking literature review](./design/mlbenchmarks-book-review.md) traces the choices about holdout reuse, independent evidence, comparable adaptation and judge error to their sources.
