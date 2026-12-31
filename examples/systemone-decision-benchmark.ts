/** Compare executable decision policies as arms of one campaign, not with another evaluator. */
import { inMemoryCampaignStorage, readArmRoster, runArms, type Scenario } from '../src/campaign'
import { CostLedger, type CostReceipt, type CostReceiptInput } from '../src/cost-ledger'
import type { EvaluationContext, CostedEvaluator } from '../src/evaluation'
import type { SystemOneQuestions, SystemOneRequest, SystemOneResult, SystemOneState } from '../src/systemone-protocol'

export interface DecisionCase {
  id: string
  /** Shared cases from one incident must keep the same sourceUnit when splitting datasets. */
  sourceUnit: string
  input: SystemOneState
  /** Held-out label. Never sent to the classifier. Null means a reviewed unresolved outcome. */
  expected: string | null
}

export interface DecisionConfiguration {
  id: string
  version: string
  model: string
  questions: SystemOneQuestions | ((input: SystemOneState) => SystemOneQuestions)
  state?: (input: SystemOneState) => SystemOneState
  /** An ordinary policy: exact labels, utility, abstention, or constraints belong to the caller. */
  decide: (result: SystemOneResult) => string | null
}

export interface DecisionOutcome {
  caseId: string
  sourceUnit: string
  decision: string | null
  expected: string | null
  configurationVersion: string
  unresolved: boolean
  passed: boolean
}

/** Application recipe. It intentionally keeps the final label separate from preparation/inference. */
export async function compareDecisions(options: {
  cases: DecisionCase[]
  configurations: DecisionConfiguration[]
  evaluate: CostedEvaluator<SystemOneRequest, SystemOneResult>
  /**
   * `costLedger` records every call once; a ledger given to the evaluator itself is not used. A
   * ledger with a ceiling also needs `maximumCharge`.
   */
  context?: Omit<EvaluationContext, 'callId'>
  maxConcurrency?: number
  repetitions?: number
  onObservation?: (observation: {
    caseId: string
    sourceUnit: string
    configuration: { id: string; version: string }
    request: SystemOneRequest
    result: Awaited<ReturnType<CostedEvaluator<SystemOneRequest, SystemOneResult>>>
    decision: string | null
  }) => void | Promise<void>
}) {
  const configurations = options.configurations.map((value) => ({
    id: `${encodeURIComponent(value.id)}@${encodeURIComponent(value.version)}`,
    value,
  }))
  if (new Set(configurations.map(({ id }) => id)).size !== configurations.length) {
    throw new Error('configuration id and version pairs must be unique')
  }

  const { costLedger, signal, ...context } = options.context ?? {}
  const storage = inMemoryCampaignStorage()
  const runDir = 'mem://decision-benchmark'
  const run = await runArms<Scenario & { case: DecisionCase }, DecisionOutcome>({
    arms: Object.fromEntries(
      configurations.map(({ id, value: config }) => [
        id,
        {
          ref: id,
          run: async ({ case: test }, ctx): Promise<DecisionOutcome> => {
            const input = structuredClone(test.input)
            const request: SystemOneRequest = {
              model: config.model,
              state: config.state ? config.state(input) : input,
              questions:
                typeof config.questions === 'function' ? config.questions(input) : config.questions,
            }
            let receipt: CostReceipt | undefined
            const paid = await ctx.cost.runPaidCall({
              actor: context.actor ?? 'decision',
              model: config.model,
              maximumCharge: context.maximumCharge,
              execute: (callSignal) =>
                options.evaluate(request, {
                  ...context,
                  signal: callSignal,
                  // The cell meters this call. A ledger shared with it would count the call twice.
                  costLedger: new CostLedger(),
                  onReceipt: async (value) => {
                    receipt = value
                    await context.onReceipt?.(value)
                  },
                }),
              receipt: (result) => chargeOf(result.receipt),
              receiptFromError: () => receipt && chargeOf(receipt),
            })
            if (!paid.succeeded) throw paid.error
            const decision = config.decide(paid.value.value)
            await options.onObservation?.({
              caseId: test.id,
              sourceUnit: test.sourceUnit,
              configuration: { id: config.id, version: config.version },
              request,
              result: paid.value,
              decision,
            })
            return {
              caseId: test.id,
              sourceUnit: test.sourceUnit,
              decision,
              expected: test.expected,
              configurationVersion: config.version,
              unresolved: decision === null,
              passed: decision === test.expected,
            }
          },
        },
      ]),
    ),
    baseline: configurations[0]!.id,
    tasks: options.cases.map((value) => ({ id: value.id, kind: 'decision', case: value })),
    unitOf: (task) => task.case.sourceUnit,
    reps: options.repetitions ?? 1,
    maxConcurrency: options.maxConcurrency ?? 1,
    costLedger,
    signal,
    storage,
    runDir,
  })

  // A call that failed, or a callback that threw after it, counts against its configuration.
  const armOf = new Map(
    readArmRoster({ runDir, storage })!.cells.map(({ cellId, arm }) => [cellId, arm]),
  )
  const passRate = Object.fromEntries(
    configurations.map(({ id }) => {
      const cells = run.cells.filter((cell) => armOf.get(cell.cellId) === id)
      const passed = cells.filter((cell) => cell.error === undefined && cell.artifact.passed)
      return [id, passed.length / cells.length]
    }),
  )
  return { passRate, run }
}

/** What the evaluator already metered, restated for the cell that made the call. */
function chargeOf(receipt: CostReceipt): CostReceiptInput {
  const { model, inputTokens, outputTokens, reasoningTokens, cachedTokens, cacheWriteTokens } =
    receipt
  return {
    model,
    inputTokens,
    outputTokens,
    reasoningTokens,
    cachedTokens,
    cacheWriteTokens,
    usageUnknown: receipt.usageUnknown,
    ...(receipt.costUnknown
      ? { costUnknown: true }
      : receipt.actualCostUsd === undefined
        ? { estimatedCostUsd: receipt.costUsd }
        : { actualCostUsd: receipt.actualCostUsd }),
  }
}
