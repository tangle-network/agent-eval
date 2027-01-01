# Unreleased: audit a frozen probability policy

Added `auditProbabilityPolicy`, `ProbabilityPolicyAuditInput` and
`ProbabilityPolicyAuditReport` to `@tangle-network/agent-eval/meta-eval`.
Existing `auditEvaluator` behavior and report hashes are unchanged. No dependency,
model call, scheduler or automatic promotion is added.

Use this when a product turns a probability into accept, reject or escalation.
The caller supplies both thresholds and independently labeled observations. The
helper maps the observations, then uses the existing `auditEvaluator` statistics,
independent-unit counting, development-exposure exclusion and authority checks.

Probabilities at or above `acceptAtOrAbove` map to accept. Those at or below
`rejectAtOrBelow` map to reject. The open interval between them and null map to
unknown. Thresholds must be finite, in [0,1], and strictly separated. Nothing
chooses thresholds or inserts a default cutoff for the application.

The result retains the existing admit/reject/inconclusive verdict, error bounds,
coverage, exclusions, authority and mapped observations. Unknown judgments remain
in the conservative error bounds, never measured successes. The helper does not
quietly discard escalated or unavailable cases to improve apparent accuracy.
`coverage.eligibleCases - coverage.unknownCases` is the number of decided eligible
cases; the full denominator remains `eligibleCases`.

`probabilityPolicy` retains the original classifier digest, thresholds and exact
probabilities keyed by observation id. `evaluatorDigest` identifies the composed
classifier-plus-threshold program. `inputDigest` binds the complete validated
probability-audit input (sorted by observation id), including probability changes
that do not change the selected action. `reportDigest` covers the complete report.

Tune thresholds on development data, freeze them, then use fresh independent cases
for the final audit. A development-exposed source excludes its fresh-looking
variants too. Duplicate observation ids and identical declared author/auditor
identities are refused. Distinct declared names do not prove real-world independence;
the execution owner must enforce it and supply evidence.

```ts
import { readFile } from 'node:fs/promises'
import { auditProbabilityPolicy } from '@tangle-network/agent-eval/meta-eval'

const path = process.argv[2]
if (!path) throw new Error('Supply the frozen audit JSON path')
const report = auditProbabilityPolicy(JSON.parse(await readFile(path, 'utf8')))
console.log(JSON.stringify(report, null, 2))
```
