# Knowledge Readiness

`agent-eval` owns the contract for deciding whether an agent had enough task-world context to run. It does not own web crawling, connector storage, wiki pages, credentials, or product policy. Those live in `@tangle-network/agent-knowledge` and product repos.

```ts
import {
  blockingKnowledgeEval,
  runAgentControlLoop,
  scoreKnowledgeReadiness,
} from '@tangle-network/agent-eval'

await runAgentControlLoop({
  intent: 'Implement the SDK migration',
  async observe() {
    const knowledge = scoreKnowledgeReadiness({
      taskId: 'sdk-migration',
      requirements: [{
        id: 'repo-build-command',
        description: 'Repository build and typecheck command',
        requiredFor: ['coding'],
        category: 'codebase_specific',
        acquisitionMode: 'inspect_repo',
        importance: 'blocking',
        freshness: 'weekly',
        sensitivity: 'public',
        confidenceNeeded: 0.9,
        currentConfidence: 0.2,
        evidenceIds: [],
        fallbackPolicy: 'block',
      }],
    })
    return { knowledge }
  },
  async validate({ state }) {
    return [blockingKnowledgeEval(state.knowledge)]
  },
  async decide({ evals, state }) {
    if (!evals.find((e) => e.id === 'knowledge-ready')?.passed) {
      return {
        type: 'stop',
        pass: false,
        reason: `Collect knowledge first: ${state.knowledge.recommendedAction}`,
      }
    }
    return { type: 'stop', pass: true, reason: 'ready' }
  },
  act() {
    return null
  },
})
```
