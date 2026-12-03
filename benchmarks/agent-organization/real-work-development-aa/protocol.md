# Development A/A budget amendment

This amendment applies to the 45 authorized development cells in ruling 546. The fixed seed-529 draw contains five maintenance tasks from three repositories. Each task has three identical lone designs and three repeats per design. Run one cell at a time. The twenty resolution-only development positions stay unexecuted. Selection and test stay sealed. One task appeared in the earlier price calibration. Its prior transcript, patch and outcome are excluded from solver and design-selection inputs.

## Campaign admission

The registered cell threshold and campaign ceiling are in budget-policy.json. Use the actual cumulative model-list cost of every earlier request, including failed attempts, retries and crossing requests. Reconcile outstanding executions and unknown costs before another admission. At each cell review, obtain the serving route’s current upper bound for one in-flight request from seat-meter. Verify that the bound covers the actual model, input, output including reasoning, relevant cache categories and pinned Router tariff. Use the advertised combined-context constraint only when it applies to the served route. Retain the bound, source revisions and calculation with the admission receipt. A changed limit or tariff requires a fresh bound.

Admit one cell only if the remaining campaign balance covers the cell threshold plus that request bound. The bound assumes at most one request can still incur cost after the threshold is reached. Verify this on the served serial lone route, including retries and recovery. If request concurrency or billable exposure exceeds that assumption, or a bound is missing, hold admission. Stop the campaign when the admission test fails. Report both the executed denominator and the unspent balance.

## Crossing requests and independent grades

Once completed requests reach the cell threshold, stop issuing new requests. Retain the full native cost of the request already in flight. Charge its full cost to the campaign. Keep the final independent grade, control results and frozen submission even when the submission crossed the threshold.

For the within-cap outcome, a first independent green counts only if its producing request completed at or below the threshold. A first green produced by a crossing request is censored at the threshold and receives the threshold as restricted cost to first green. Preserve an earlier independently green submission within the threshold if later work crosses it. When the order or native cost cannot be established, report the uncertainty and avoid inferring a within-cap green. Report crossing counts and full overshoot dollars per arm alongside actual spend and restricted cost. Keep Sandbox charges separate from model-list costs.

At nine settled cells report within-unit/copy repeat variance, between-copy variance where estimable, per-cell costs, and separate five-hour and weekly shared-window changes. Use repository clusters in the final A/A analysis. The development noise estimate may enter planning. Raw transcripts and writable learned state remain isolated from future training and selection. Report incomplete coverage if the campaign stops before nine. No decision sample or default change is authorized by this registration.
