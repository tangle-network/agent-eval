/**
 * Proof run for Tier 1 item 4: cost per completed task over real GLM Coding Plan calls.
 * Five scenarios, one call each, through CostLedger.runPaidCall and the deprecated CostTracker as
 * pinned callers feed it. Three carry the gold the model is asked for; two carry a gold the model
 * is not told, so they fail with real spend. The figure must equal total spend / passes.
 * The key is read from the OpenCode auth store into this process only and never printed.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createChatClient } from '../src/analyst/chat-client'
import { CostLedger } from '../src/cost-ledger'
import { CostTracker } from '../src/cost-tracker'
import { costReceiptFromLlm, costReceiptFromLlmError } from '../src/llm-client'

const auth = JSON.parse(readFileSync(join(homedir(), '.local/share/opencode/auth.json'), 'utf8'))
const apiKey: string = auth['zai-coding-plan'].key
const model = 'glm-5.3'
const chat = createChatClient({
  transport: 'openai-compatible',
  apiKey,
  baseUrl: 'https://api.z.ai/api/coding/paas/v4',
  maximumAttempts: 1,
  minIntervalMs: 0,
})

const scenarios = [
  { id: 's1', a: 17, b: 23, gold: 391 },
  { id: 's2', a: 29, b: 31, gold: 899 },
  { id: 's3', a: 12, b: 47, gold: 564 },
  { id: 's4', a: 41, b: 43, gold: 1764 }, // the model is asked 41*43 = 1763
  { id: 's5', a: 19, b: 53, gold: 1008 }, // the model is asked 19*53 = 1007
]

async function main() {
const ledger = new CostLedger()
const tracker = new CostTracker()
const started = Date.now()
const results = await Promise.all(
  scenarios.map(async (s) => {
    const request = {
      model,
      messages: [{ role: 'user' as const, content: `What is ${s.a} * ${s.b}? Reply with the number only.` }],
      maxTokens: 400,
      timeoutMs: 40_000,
    }
    const paid = await ledger.runPaidCall({
      channel: 'agent',
      phase: 'glm-proof',
      actor: s.id,
      model,
      execute: (signal, callId) => chat.chat(request, { signal, idempotencyKey: callId }),
      receipt: costReceiptFromLlm,
      receiptFromError: costReceiptFromLlmError,
    })
    if (!paid.succeeded) return { id: s.id, error: paid.error.message }
    const response = paid.value
    const answer = Number((response.content.match(/-?\d+/g) ?? []).at(-1))
    const passed = answer === s.gold
    tracker.record({
      scenarioId: s.id,
      model,
      inputTokens: response.usage.promptTokens,
      outputTokens: response.usage.completionTokens,
    })
    tracker.markOutcome(s.id, passed)
    return { id: s.id, servedModel: response.servedModel ?? null, answer, gold: s.gold, passed, inputTokens: response.usage.promptTokens, outputTokens: response.usage.completionTokens }
  }),
)
const passes = results.filter((r) => 'passed' in r && r.passed).length
ledger.markCompleted(passes)
const summary = ledger.summary()
const trackerSummary = tracker.summary()
const ratio = passes > 0 ? summary.totalCostUsd / passes : null
console.log(
  JSON.stringify(
    {
      at: new Date().toISOString(),
      wallMs: Date.now() - started,
      model,
      results,
      passes,
      ledger: {
        totalCostUsd: summary.totalCostUsd,
        costProvenance: summary.costProvenance,
        costPerCompletedTask: ledger.costPerCompletedTask(),
        totalOverPasses: ratio,
        equal: ratio !== null && Math.abs((ledger.costPerCompletedTask() ?? Number.NaN) - ratio) < 1e-12,
      },
      tracker: {
        totalCostUsd: trackerSummary.totalCostUsd,
        completedCount: trackerSummary.completedCount,
        costPerCompletedTaskUsd: trackerSummary.costPerCompletedTaskUsd,
        unavailable: trackerSummary.costPerCompletedTaskUnavailable,
        equal:
          trackerSummary.costPerCompletedTaskUsd !== null &&
          passes > 0 &&
          Math.abs(trackerSummary.costPerCompletedTaskUsd - trackerSummary.totalCostUsd / passes) < 1e-12,
      },
    },
    null,
    2,
  ),
)
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
