/**
 * Cost tracker — token + USD accounting per scenario and per run.
 *
 * Deprecated in favour of `CostLedger`, which records every paid call with its
 * receipt and owns cost per completed task. Kept for its pinned consumers, with
 * the figure computed the same way: all spend, failed scenarios included,
 * divided by completed scenarios.
 */

import { isModelPriced } from './cost-ledger/pricing'
import { estimateCost } from './metrics'

interface TokenSpec {
  inputTokens: number
  outputTokens: number
  cachedTokens?: number
  reasoningTokens?: number
}

export interface CostEntry extends TokenSpec {
  scenarioId: string
  model: string
  /** Override estimate with an observed cost (e.g. from provider response). */
  actualCostUsd?: number
  timestamp: number
  /** Free-form tags (variant id, round #, etc.). */
  tags?: Record<string, string>
}

export interface ScenarioCost {
  scenarioId: string
  entries: CostEntry[]
  totalInputTokens: number
  totalOutputTokens: number
  totalCachedTokens: number
  /** Sum of the priced entries' cost; a lower bound when `unknownCost` is set. */
  totalCostUsd: number
  /** Why this scenario's cost is not fully known: an unpriced call, or a verdict with no usage. */
  unknownCost?: 'unpriced' | 'usage-missing'
  /** Pass flag — set by consumer via markOutcome; used for cost-per-completed-task. */
  completed?: boolean
}

/**
 * @deprecated Use `CostLedger` (`runPaidCall`, `markCompleted`, `costPerCompletedTask`): it owns
 * cost per completed task for new code. This class computes the same figure for pinned callers.
 */
export class CostTracker {
  private byScenario = new Map<string, ScenarioCost>()

  record(entry: Omit<CostEntry, 'timestamp'> & { timestamp?: number }): CostEntry {
    const full: CostEntry = { timestamp: entry.timestamp ?? Date.now(), ...entry }
    assertNonNegative(full.inputTokens, 'inputTokens')
    assertNonNegative(full.outputTokens, 'outputTokens')
    const bucket = this.bucket(full.scenarioId)
    bucket.entries.push(full)
    bucket.totalInputTokens += full.inputTokens
    bucket.totalOutputTokens += full.outputTokens
    bucket.totalCachedTokens += full.cachedTokens ?? 0
    const cost = costFor(full)
    // An unpriced call has no known cost; counting it as $0 made a cheap scenario of it.
    if (cost === null) bucket.unknownCost ??= 'unpriced'
    else bucket.totalCostUsd += cost
    return full
  }

  private bucket(scenarioId: string): ScenarioCost {
    let bucket = this.byScenario.get(scenarioId)
    if (!bucket) {
      bucket = {
        scenarioId,
        entries: [],
        totalInputTokens: 0,
        totalOutputTokens: 0,
        totalCachedTokens: 0,
        totalCostUsd: 0,
      }
      this.byScenario.set(scenarioId, bucket)
    }
    return bucket
  }

  markOutcome(scenarioId: string, completed: boolean): void {
    const bucket = this.byScenario.get(scenarioId)
    if (!bucket) throw new Error(`CostTracker.markOutcome: unknown scenario "${scenarioId}"`)
    bucket.completed = completed
  }

  /**
   * Convenience: record + markOutcome in one call from a
   * `{ usage, verdict }`-shaped response (starter-foundry's
   * `invokeMetaJudge` returns this shape; consumers that wrap any
   * judge/critic can follow the same convention).
   *
   * `usage.model` must be priced (`isModelPriced`) for its cost to be known;
   * otherwise tokens aggregate and the scenario's cost is unknown. A verdict
   * with no usage still counts its scenario and outcome, with unknown cost: it
   * was dropped, which made spent scenarios vanish from cost per completed task.
   */
  recordVerdict(
    verdict: {
      usage?: {
        inputTokens: number
        outputTokens: number
        model: string
        cachedTokens?: number
        reasoningTokens?: number
      }
      verdict?: 'pass' | 'fail' | 'borderline' | string
    },
    scenarioId: string,
    tags?: Record<string, string>,
  ): CostEntry | null {
    if (!verdict.usage) {
      this.bucket(scenarioId).unknownCost ??= 'usage-missing'
      this.markOutcome(scenarioId, verdict.verdict === 'pass')
      return null
    }
    const entry = this.record({
      scenarioId,
      model: verdict.usage.model,
      inputTokens: verdict.usage.inputTokens,
      outputTokens: verdict.usage.outputTokens,
      cachedTokens: verdict.usage.cachedTokens,
      reasoningTokens: verdict.usage.reasoningTokens,
      tags,
    })
    this.markOutcome(scenarioId, verdict.verdict === 'pass')
    return entry
  }

  get(scenarioId: string): ScenarioCost | undefined {
    return this.byScenario.get(scenarioId)
  }

  list(): ScenarioCost[] {
    return [...this.byScenario.values()]
  }

  summary(): CostSummary {
    const scenarios = this.list()
    const completed = scenarios.filter((s) => s.completed === true)
    const totalCost = scenarios.reduce((a, s) => a + s.totalCostUsd, 0)
    const totalInput = scenarios.reduce((a, s) => a + s.totalInputTokens, 0)
    const totalOutput = scenarios.reduce((a, s) => a + s.totalOutputTokens, 0)
    const unknown = scenarios.find((s) => s.unknownCost !== undefined)?.unknownCost
    const unavailable: CostSummary['costPerCompletedTaskUnavailable'] =
      completed.length === 0 ? 'nothing-completed' : (unknown ?? null)
    return {
      scenarioCount: scenarios.length,
      completedCount: completed.length,
      totalInputTokens: totalInput,
      totalOutputTokens: totalOutput,
      totalCostUsd: totalCost,
      costComplete: unknown === undefined,
      avgCostPerScenarioUsd: scenarios.length ? totalCost / scenarios.length : 0,
      // Every scenario's spend, failures included, over the completed ones: ten scenarios at
      // $0.10 with two passing cost $0.50 per completed task. It summed the completed
      // scenarios' own spend, which read $0.10.
      costPerCompletedTaskUsd: unavailable === null ? totalCost / completed.length : null,
      costPerCompletedTaskUnavailable: unavailable,
    }
  }
}

export interface CostSummary {
  scenarioCount: number
  completedCount: number
  totalInputTokens: number
  totalOutputTokens: number
  /** Sum of known costs; a lower bound when `costComplete` is false. */
  totalCostUsd: number
  /** False when any scenario has an unpriced call or a verdict with no usage. */
  costComplete: boolean
  /** Known cost over scenarios; a lower bound when `costComplete` is false. */
  avgCostPerScenarioUsd: number
  /** Total USD (failures included) / completed scenarios; null with a reason when unavailable. */
  costPerCompletedTaskUsd: number | null
  /** Why `costPerCompletedTaskUsd` is null: nothing completed, an unpriced call, a missing usage. */
  costPerCompletedTaskUnavailable: 'nothing-completed' | 'unpriced' | 'usage-missing' | null
}

/** The entry's cost; `null` when it carries no observed cost and its model is unpriced. */
function costFor(entry: CostEntry): number | null {
  if (typeof entry.actualCostUsd === 'number' && Number.isFinite(entry.actualCostUsd)) {
    return entry.actualCostUsd
  }
  if (!isModelPriced(entry.model)) return null
  return estimateCost(entry.inputTokens, entry.outputTokens, entry.model)
}

function assertNonNegative(n: number, name: string): void {
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`CostTracker: ${name} must be a non-negative finite number, got ${n}`)
  }
}
