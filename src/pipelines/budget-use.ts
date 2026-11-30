/**
 * BudgetUseView — how much of its allotment each run used, beside BudgetBreachView.
 *
 * A breach report shows only the runs that hit a cap; a run that stopped with most of its budget
 * left is invisible there. This view reads every finished run's use of each allotted dimension and
 * reports the distribution of the fraction used, split by what ended the run and by its outcome.
 * It sets no threshold: whether stopping at 40% of the wall clock is early is the caller's call.
 *
 * Use is read from what the run itself recorded: wall time from `endedAt − startedAt`, tokens and
 * dollars from its LLM spans, steps from `Run.stop`. Calls have no other source, so they come from
 * the budget ledger, and so do tokens and dollars of a run with no LLM spans (the control runtime
 * charges dollars to the ledger alone). Otherwise the ledger is only a cross-check, because it is
 * written only when a charge happens. A dimension whose use the run did not record (an unpriced
 * LLM span, a span with no token counts, nothing in the ledger) reads `used: null`, never 0. A
 * run with no allotment at all is counted apart, never at 0%.
 */

import { type SeriesDistribution, summarizeNumberSeries } from '../statistics/descriptive'
import { aggregateLlm, llmSpans } from '../trace/query'
import type { BudgetSpec, Run, RunStoppedBy } from '../trace/schema'
import { isUngradedRun } from '../trace/schema'
import type { TraceStore } from '../trace/store'

export type BudgetUseDimension = keyof BudgetSpec | 'steps'

/** What a dimension's `used` was read from. */
export type BudgetUseSource = 'timestamps' | 'llm-spans' | 'ledger' | 'stop'

export interface BudgetUseReading {
  dimension: BudgetUseDimension
  allotted: number
  /** Consumption the run recorded; `null` when it recorded none for this dimension. */
  used: number | null
  /** `used / allotted`; `null` when `used` is, or a zero allotment was overrun. Above 1 is an overrun. */
  fraction: number | null
  /** What `used` was read from; `null` when nothing recorded it. */
  source: BudgetUseSource | null
  /** The budget ledger's last consumption for this dimension, when it recorded one. */
  ledgerUsed: number | null
}

export type BudgetUseOutcome = 'pass' | 'fail' | 'ungraded'

export interface BudgetUseRun {
  runId: string
  scenarioId: string
  variantId?: string
  /** `Run.stop.by`, or `unrecorded` when the producer recorded no stop. */
  stoppedBy: RunStoppedBy | 'unrecorded'
  /**
   * The producer reported dropped store writes (`Run.capture.dropped > 0`): spans or ledger
   * entries may be missing, so tokens, dollars and calls read unknown rather than understated.
   */
  captureIncomplete: boolean
  outcome: BudgetUseOutcome
  readings: BudgetUseReading[]
}

/** The fractions used for one dimension among runs that ended the same way with the same outcome. */
export interface BudgetUseGroup {
  dimension: BudgetUseDimension
  stoppedBy: RunStoppedBy | 'unrecorded'
  outcome: BudgetUseOutcome
  /** Runs in the group whose use was recorded. */
  measured: number
  /** Runs in the group with no fraction: use not recorded, or a zero allotment overrun. */
  unmeasured: number
  /** Distribution of `fraction` over the measured runs; `null` when none was measured. */
  fraction: SeriesDistribution | null
}

export interface BudgetUseReport {
  runs: BudgetUseRun[]
  groups: BudgetUseGroup[]
  /** Finished runs with no allotment in any dimension: unmeasurable against a budget, not 0%. */
  noAllotment: { runs: number; runIds: string[] }
  /** Runs with no end yet. */
  unfinished: { runs: number; runIds: string[] }
  totalRuns: number
}

export async function budgetUseView(
  store: TraceStore,
  options: { scenarioId?: string; variantId?: string } = {},
): Promise<BudgetUseReport> {
  const all = await store.listRuns({ scenarioId: options.scenarioId, variantId: options.variantId })
  const runs: BudgetUseRun[] = []
  const noAllotment: string[] = []
  const unfinished: string[] = []

  for (const run of all) {
    if (run.status === 'running' || run.endedAt === undefined) {
      unfinished.push(run.runId)
      continue
    }
    const readings = await readUse(store, run)
    if (readings.length === 0) {
      noAllotment.push(run.runId)
      continue
    }
    runs.push({
      runId: run.runId,
      scenarioId: run.scenarioId,
      ...(run.variantId === undefined ? {} : { variantId: run.variantId }),
      stoppedBy: run.stop?.by ?? 'unrecorded',
      captureIncomplete: (run.capture?.dropped ?? 0) > 0,
      outcome: outcomeOf(run),
      readings,
    })
  }

  return {
    runs,
    groups: group(runs),
    noAllotment: { runs: noAllotment.length, runIds: noAllotment },
    unfinished: { runs: unfinished.length, runIds: unfinished },
    totalRuns: all.length,
  }
}

function outcomeOf(run: Run): BudgetUseOutcome {
  if (isUngradedRun(run)) return 'ungraded'
  return run.status === 'completed' && run.outcome?.pass === true ? 'pass' : 'fail'
}

async function readUse(store: TraceStore, run: Run): Promise<BudgetUseReading[]> {
  const budget = run.budget ?? {}
  const ledger = new Map<keyof BudgetSpec, number>()
  for (const entry of await store.budget(run.runId)) {
    ledger.set(entry.dimension, Math.max(ledger.get(entry.dimension) ?? 0, entry.consumed))
  }
  const spans = await llmSpans(store, run.runId)
  const totals = aggregateLlm(spans)
  // A run whose producer dropped store writes may be missing spans and ledger entries: what
  // survived would read as a total, an overrun as under-use. Its consumption is unknown.
  const captureIncomplete = (run.capture?.dropped ?? 0) > 0
  // The spans speak for tokens and dollars only when there are spans and each carries the value;
  // a run with none (the control runtime charges dollars to the ledger alone) reads the ledger.
  const tokensFromSpans =
    !captureIncomplete &&
    spans.length > 0 &&
    spans.every((span) => span.inputTokens !== undefined && span.outputTokens !== undefined)
  const dollarsFromSpans =
    !captureIncomplete && spans.length > 0 && spans.every((span) => span.costUsd !== undefined)

  const readings: BudgetUseReading[] = []
  const read = (
    dimension: BudgetUseDimension,
    allotted: number | undefined,
    reading: { used: number; source: BudgetUseSource } | null,
  ) => {
    if (allotted === undefined || !Number.isFinite(allotted) || allotted < 0) return
    const used = reading?.used ?? null
    readings.push({
      dimension,
      allotted,
      used,
      // A zero allotment has a fraction only when nothing was used; an overrun of it has none.
      fraction: used === null ? null : allotted === 0 ? (used === 0 ? 0 : null) : used / allotted,
      source: reading?.source ?? null,
      ledgerUsed: dimension === 'steps' ? null : (ledger.get(dimension) ?? null),
    })
  }
  const fromLedger = (dimension: keyof BudgetSpec) => {
    const used = ledger.get(dimension)
    return used === undefined || captureIncomplete ? null : { used, source: 'ledger' as const }
  }
  read('wallMs', budget.wallMs, { used: run.endedAt! - run.startedAt, source: 'timestamps' })
  read(
    'tokens',
    budget.tokens,
    tokensFromSpans
      ? { used: totals.inputTokens + totals.outputTokens, source: 'llm-spans' }
      : spans.length === 0
        ? fromLedger('tokens')
        : null,
  )
  read(
    'usd',
    budget.usd,
    dollarsFromSpans
      ? { used: totals.costUsd, source: 'llm-spans' }
      : spans.length === 0
        ? fromLedger('usd')
        : null,
  )
  read('calls', budget.calls, fromLedger('calls'))
  const steps = run.stop?.steps
  read('steps', run.stop?.maxSteps, steps === undefined ? null : { used: steps, source: 'stop' })
  return readings
}

function group(runs: BudgetUseRun[]): BudgetUseGroup[] {
  const groups = new Map<
    string,
    {
      key: Omit<BudgetUseGroup, 'measured' | 'unmeasured' | 'fraction'>
      fractions: number[]
      unmeasured: number
    }
  >()
  for (const run of runs) {
    for (const reading of run.readings) {
      const id = `${reading.dimension}|${run.stoppedBy}|${run.outcome}`
      let entry = groups.get(id)
      if (!entry) {
        entry = {
          key: { dimension: reading.dimension, stoppedBy: run.stoppedBy, outcome: run.outcome },
          fractions: [],
          unmeasured: 0,
        }
        groups.set(id, entry)
      }
      if (reading.fraction === null) entry.unmeasured += 1
      else entry.fractions.push(reading.fraction)
    }
  }
  return [...groups.values()].map(({ key, fractions, unmeasured }) => ({
    ...key,
    measured: fractions.length,
    unmeasured,
    fraction: summarizeNumberSeries(fractions),
  }))
}
