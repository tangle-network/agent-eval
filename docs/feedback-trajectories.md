# Feedback Trajectories

Feedback trajectories are the generic shape behind feedback-driven learning
loops:

```text
candidate artifact/action -> user/judge/environment feedback -> revision chain -> labeled example -> replay/eval/optimization
```

They are deliberately domain-neutral. Browser task completion, code patch
review, and research brief revision all fit the same structure.

## Trace Analyst Bridge

Trace findings are hypotheses until another signal confirms them.
Use `analystRunToReviewRequests()` to populate a review queue.
Use `analystRunToFeedbackTrajectory()` immediately to archive the run, even when review has not started.
The archived trajectory cannot become optimizer input until every finding has one independent decision and the run has one independent completeness assessment.

```ts
import {
  analystRunDigest,
  analystRunToFeedbackTrajectory,
  analystRunToReviewRequests,
  feedbackTrajectoryToOptimizerRow,
} from '@tangle-network/agent-eval'

const runDigest = analystRunDigest(analystRun)
const requests = analystRunToReviewRequests(analystRun)
await reviewQueue.add(requests)

const archived = analystRunToFeedbackTrajectory(analystRun, {
  task: { intent: 'Explain the failed agent run.' },
  reviewRequests: requests,
})

await trajectoryStore.save(archived)

declare const reviewedFindingIds: ReadonlySet<string>
declare const reviewReasons: ReadonlyMap<string, string>
declare const missedIssues: Array<{
  id: string
  reason: string
  evidence?: Array<{ kind: 'span'; uri: string }>
}>
const requestsByFindingId = new Map(requests.map((request) => [request.findingId, request]))

const reviewed = analystRunToFeedbackTrajectory(analystRun, {
  task: { intent: 'Explain the failed agent run.' },
  reviewRequests: requests,
  reviewDecisions: [
    ...analystRun.findings.map((finding) => ({
      runDigest,
      findingId: finding.finding_id,
      findingDigest: requestsByFindingId.get(finding.finding_id)!.findingDigest,
      verdict: reviewedFindingIds.has(finding.finding_id) ? 'confirmed' as const : 'rejected' as const,
      source: 'user' as const,
      reviewerId: 'reviewer-42',
      reviewId: 'trace-review-918',
      reason: reviewReasons.get(finding.finding_id) ?? 'Reviewed against the cited evidence.',
      decidedAt: new Date().toISOString(),
    })),
    {
      runDigest,
      verdict: 'completeness_assessed',
      missedIssues,
      source: 'user',
      reviewerId: 'reviewer-42',
      reviewId: 'trace-review-918',
      reason: 'Reviewed the full run for findings the analyst omitted.',
      decidedAt: new Date().toISOString(),
    },
  ],
})

const optimizerRow = feedbackTrajectoryToOptimizerRow(reviewed)
```

Review requests, generic labels, and run-level outcomes do not validate findings.
Every request id includes the digest of the complete analyst run, so the same finding in two runs produces two request ids.
Every decision must echo that run digest and cannot be replayed onto another run.
Each finding decision must name a known finding and echo its full content digest.
The reviewer identity must differ from every analyst that produced the run.
The completeness assessment records unique missed issue ids, reasons, and optional evidence.
Duplicate, unknown, incomplete, mutated, and self-reviewed data throws instead of being filtered.
The optimizer score is F1 over confirmed findings and independently identified misses.
A run with no findings and no missed issues scores `1`.
The run-level outcome remains context and does not replace that score.

Every run needs one `completeness_assessed` decision from an independent reviewer or environment check:

```ts
const cleanRunDigest = analystRunDigest(cleanRun)
const reviewedCleanRun = analystRunToFeedbackTrajectory(cleanRun, {
  task: { intent: 'Check whether the run has a reportable failure.' },
  reviewDecisions: [{
    runDigest: cleanRunDigest,
    verdict: 'completeness_assessed',
    missedIssues: [],
    source: 'environment',
    reviewerId: 'release-test-suite',
    reviewId: 'release-check-284',
    reason: 'The independent release checks found no omitted reportable failure.',
    decidedAt: new Date().toISOString(),
  }],
})
```

A raw zero-finding run is still valid archival data.
It is not learning data until completeness is independently assessed.

## Replay Adapter

Use `replayFeedbackTrajectory` when a stored trajectory should be tested against
a new prompt, signature, policy, or code path:

```ts
const result = await replayFeedbackTrajectory(trajectory, {
  async replay(item) {
    const run = await runCandidateOn(item.task, item.attempts)
    return {
      pass: run.pass,
      score: run.score,
      labels: run.pass ? [] : [{
        source: 'environment',
        kind: 'reject',
        value: false,
        reason: run.reason,
        severity: 'error',
        createdAt: new Date().toISOString(),
      }],
      outcome: { success: run.pass, score: run.score, detail: run.reason },
    }
  },
})
```

Replay adapters live downstream because only the integration knows how to
re-run a browser task, coding patch, or research brief.

## Split Discipline

Treat feedback data like product analytics with labels:

- `train`: examples the optimizer can directly learn from.
- `dev`: examples used to choose among candidate variants.
- `test`: examples used for honest reporting after a variant is chosen.
- `holdout`: examples kept untouched until promotion or release review.

Do not let an optimizer see `test` or `holdout` examples through prompt text,
preference memory, few-shot examples, or manual tuning. If a trajectory becomes
part of memory, mark which split it came from and keep that memory out of
held-out evaluation.

```ts
import {
  createFeedbackTrajectory,
  summarizePreferenceMemory,
  feedbackTrajectoriesToDatasetScenarios,
  feedbackTrajectoriesToOptimizerRows,
} from '@tangle-network/agent-eval'

const trajectory = createFeedbackTrajectory({
  projectId: 'research-agent',
  scenarioId: 'brief-review',
  task: {
    intent: 'Revise a research brief until it is specific and sourced.',
    context: { audience: 'technical reviewer' },
  },
  attempts: [
    {
      id: 'attempt-1',
      stepIndex: 0,
      artifactType: 'research',
      artifact: { summary: 'Initial brief with weak sourcing.' },
      createdAt: new Date().toISOString(),
    },
  ],
  labels: [
    {
      source: 'user',
      kind: 'revision_request',
      value: 'needs stronger evidence',
      reason: 'add primary sources and remove unsupported claims',
      severity: 'error',
      createdAt: new Date().toISOString(),
    },
  ],
})

const memory = summarizePreferenceMemory([trajectory])
const scenarios = feedbackTrajectoriesToDatasetScenarios([trajectory])
const optimizerRows = feedbackTrajectoriesToOptimizerRows([trajectory])
```
