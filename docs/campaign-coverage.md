# Campaign coverage

Import `campaignCoverage` from `@tangle-network/agent-eval/campaign`. Product adapters must not copy a weaker coverage loop.

```ts
import { campaignCoverage } from '@tangle-network/agent-eval/campaign'

const coverage = campaignCoverage(campaign.cells, scenarios, reps, true)
if (!coverage.complete) {
  console.error(coverage.unscorableCells)
}
```

The intended scenarios and replicate count are the denominator. The result names missing, duplicate, unexpected and misidentified cells, absent artifacts, execution failures, incomplete judge panels and nonfinite scores. With `requireJudgeScore: true`, every intended cell needs a successful finite judgment.

Coverage is not quality, provenance, cost completeness or permission to promote. A failed task with a captured artifact and a valid zero score may be fully measured. A missing measurement is not a zero. Adapters still own their named judge, required dimensions, paired seeds, authenticated outcomes and complete observed costs.

When comparing arms from one campaign, keep the original physical cell identity and project each arm to the intended task/replicate identities before checking coverage.

Verification: [`src/campaign/coverage.test.ts`](../src/campaign/coverage.test.ts).
