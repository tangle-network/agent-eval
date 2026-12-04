import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import {
  costReceiptFromLlm,
  costReceiptFromLlmError,
  maximumChargeForLlmRequest,
} from '@tangle-network/agent-eval'
import {
  createChatClient,
  defaultProductionGate,
  type DispatchContext,
  inMemoryCampaignStorage,
  type JudgeConfig,
  type MutableSurface,
  type Scenario,
  type SurfaceProposer,
} from '@tangle-network/agent-eval/contract'
import { runCampaign, runImprovementLoop } from '@tangle-network/agent-eval/campaign'
import { type DeploymentOutcome, InMemoryOutcomeStore } from '@tangle-network/agent-eval/rl'

interface SupportCase extends Scenario { ticket: string }
interface SupportAnswer { text: string }

// Replace this function with the SAME agent call your application uses.
// Its input/output need not know anything about agent-eval.
async function existingAgent(input: {
  instructions: string
  ticket: string
  signal: AbortSignal
}) {
  input.signal.throwIfAborted()
  return {
    message: input.instructions.includes('cite the ticket id')
      ? `Ticket ${input.ticket}: on it.`
      : 'On it.',
  }
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`Set ${name} before using --openai`)
  return value
}

function tokenRate(name: string): number {
  const value = Number(requiredEnv(name))
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a nonnegative rate`)
  return value
}

// Reference adapter: raw OpenAI-compatible API, no Tangle execution service.
function openAiDispatch() {
  const model = requiredEnv('LLM_MODEL')
  const pricing = {
    inputUsdPerMillion: tokenRate('LLM_INPUT_USD_PER_MILLION'),
    outputUsdPerMillion: tokenRate('LLM_OUTPUT_USD_PER_MILLION'),
  }
  const chat = createChatClient({
    transport: 'openai-compatible',
    baseUrl: requiredEnv('LLM_BASE_URL'),
    apiKey: requiredEnv('LLM_API_KEY'),
    defaultModel: model,
  })
  return async (
    surface: MutableSurface,
    scenario: SupportCase,
    ctx: DispatchContext,
  ): Promise<SupportAnswer> => {
    const request = {
      model,
      messages: [
        { role: 'system' as const, content: String(surface) },
        { role: 'user' as const, content: `Please acknowledge ticket ${scenario.ticket}.` },
      ],
      maxTokens: 256,
    }
    const paid = await ctx.cost.runPaidCall({
      actor: 'external-support-agent',
      model,
      maximumCharge: maximumChargeForLlmRequest(request, {
        customTokenPricing: pricing,
        maximumAttempts: chat.maximumAttempts,
      }),
      execute: (signal, callId) => chat.chat(request, { signal, idempotencyKey: callId }),
      receipt: (result) => costReceiptFromLlm(result, pricing),
      receiptFromError: (error) => costReceiptFromLlmError(error, pricing),
    })
    if (!paid.succeeded) throw paid.error
    if (!paid.value.content.trim()) throw new Error('The agent returned an empty answer')
    return { text: paid.value.content }
  }
}

const useOpenAi = process.argv.includes('--openai')
const dispatchWithSurface = useOpenAi
  ? openAiDispatch()
  : async (surface: MutableSurface, scenario: SupportCase, ctx: DispatchContext) => {
      const result = await existingAgent({
        instructions: String(surface),
        ticket: scenario.ticket,
        signal: ctx.signal,
      })
      return { text: result.message }
    }

// A deterministic rubric is a judge. Use llmJudge() for semantic criteria.
const judge: JudgeConfig<SupportAnswer, SupportCase> = {
  name: 'ticket-id',
  judgeVersion: 'ticket-id-v1',
  dimensions: [{ key: 'present', description: 'The answer cites the supplied ticket id' }],
  score: ({ artifact, scenario }) => {
    const present = artifact.text.includes(scenario.ticket) ? 1 : 0
    return { dimensions: { present }, composite: present, notes: '' }
  },
}
const scenarios: SupportCase[] = ['refund', 'shipping'].map((ticket) => ({
  id: `train-${ticket}`, kind: 'support', ticket,
}))
const holdoutScenarios: SupportCase[] = ['cancel', 'billing'].map((ticket) => ({
  id: `holdout-${ticket}`, kind: 'support', ticket,
}))
const baselineSurface = 'Answer politely.'
const proposer: SurfaceProposer = {
  kind: 'cite-ticket',
  async propose({ currentSurface }) {
    return [{
      surface: `${String(currentSurface)} Always cite the ticket id.`,
      label: 'cite-ticket',
      rationale: 'The rubric requires the supplied ticket id in the answer.',
    }]
  },
}
const runRoot = resolve('eval-quickstart', randomUUID())
const common = {
  judges: [judge],
  storage: inMemoryCampaignStorage(),
  seed: 7,
  reps: 1,
  maxConcurrency: 2,
  dispatchTimeoutMs: 30_000,
  abortOnCellError: true,
  expectUsage: useOpenAi ? 'assert' as const : 'off' as const,
  // Each top-level call has its own $1 ceiling; the loop shares its ceiling
  // across search and holdout. The script has $2 of total ledger budget at the declared rates.
  costCeiling: useOpenAi ? 1 : undefined,
}
const baseline = await runCampaign({
  ...common,
  scenarios,
  dispatch: async function dispatch(scenario, ctx) {
    return dispatchWithSurface(baselineSurface, scenario, ctx)
  },
  dispatchRef: useOpenAi ? 'external-openai-baseline-v1' : 'external-fixture-baseline-v1',
  runDir: join(runRoot, 'baseline'),
})
const improvement = await runImprovementLoop({
  ...common,
  scenarios,
  holdoutScenarios,
  baselineSurface,
  dispatchWithSurface,
  dispatchRef: useOpenAi ? 'external-openai-v1' : 'external-fixture-v1',
  proposer,
  populationSize: 1,
  maxGenerations: 1,
  gate: defaultProductionGate<SupportAnswer, SupportCase>({ holdoutScenarios, deltaThreshold: 0 }),
  autoOnPromote: 'none',
  runDir: join(runRoot, 'improvement'),
})

// Synthetic storage example, NOT a measured production outcome or judge score.
const outcomes = new InMemoryOutcomeStore()
const observation: DeploymentOutcome = {
  runId: 'synthetic-deployment-run',
  capturedAt: Date.now(),
  metrics: { resolved: 1 },
  source: 'quickstart-fixture',
}
await outcomes.append(observation)
console.log('baseline:', baseline.aggregates.byJudge['ticket-id']?.mean)
console.log('candidate on holdout:', improvement.winnerOnHoldout.aggregates.byJudge['ticket-id']?.mean)
console.log('decision:', improvement.gateResult.decision)
console.log('outcome rows:', (await outcomes.forRun(observation.runId)).length)
