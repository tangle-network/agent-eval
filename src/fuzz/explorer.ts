/**
 * The exploration engine — a stateful session over a behavior space.
 *
 * Each `step()`: offer every INPUT cell the same number of runs, propose
 * candidates (the proposer reads current elites + findings, so the search deepens
 * generationally), evaluate with bounded concurrency, archive the most
 * interesting scenario per input×measured bin, and admit notable candidates that
 * pass the validity gates. `run()` loops to budget.
 * `coverage()`/`findings()`/`capsule()` read live state.
 *
 * What a run finds decides which scenarios are varied next, not which cells get
 * more runs. One evaluation log (`EvalRecord[]`) is the source of truth, and
 * coverage is a projection of it.
 */

import {
  CostCeilingReachedError,
  CostLedger,
  type CostLedgerHandle,
  CostReceiptCaptureError,
} from '../cost-ledger'
import { ValidationError } from '../errors'
import { mulberry32 } from '../statistics/random'
import { buildCapsule } from './capsule'
import type { EvalRecord } from './cube'
import { enumerateCells } from './cube'
import { adversarialObjective } from './policies'
import type {
  ArchiveEntry,
  CapsuleData,
  Cell,
  CoverageCell,
  ExploreOptions,
  FuzzFinding,
  FuzzObjective,
} from './types'

async function pMap<T>(
  items: T[],
  fn: (item: T) => Promise<void>,
  concurrency: number,
  signal?: AbortSignal,
): Promise<void> {
  let i = 0
  const workers = Array.from(
    { length: Math.max(1, Math.min(concurrency, items.length)) },
    async () => {
      while (i < items.length) {
        if (signal?.aborted) return
        const item = items[i++]
        if (item === undefined) return
        await fn(item)
      }
    },
  )
  await Promise.all(workers)
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

export class BehaviorExplorer<S> {
  private readonly cells: Cell[]
  private readonly objective: FuzzObjective
  private readonly threshold: number
  private readonly perRoundBudget: number

  /** The single evaluation log — coverage is a projection of it. */
  private readonly log: Array<EvalRecord & { scenarioId: string }> = []
  /** binId (input × measured coords) → the most interesting entry seen. */
  private readonly archiveByBin = new Map<string, ArchiveEntry<S>>()
  private readonly _findings: FuzzFinding<S>[] = []
  private runsUsed = 0
  private candidateFindings = 0
  private evalErrors = 0
  /** The evaluations that failed since the last one that did not. */
  private failedInARow: unknown[] = []
  private stoppedEarly: CapsuleData<S>['stats']['stoppedEarly']
  private readonly rng: () => number
  private readonly costLedger?: CostLedgerHandle
  private readonly costPhase = 'fuzz.explore'

  constructor(private readonly opts: ExploreOptions<S>) {
    this.cells = enumerateCells(opts.space)
    if (this.cells.length === 0)
      throw new Error('BehaviorExplorer: space has no cells — every axis needs ≥1 value')
    if (opts.costBudgetUsd !== undefined) {
      if (
        typeof opts.costBudgetUsd !== 'number' ||
        !Number.isFinite(opts.costBudgetUsd) ||
        opts.costBudgetUsd < 0
      ) {
        throw new RangeError(
          `BehaviorExplorer: costBudgetUsd must be a nonnegative finite number, got ${String(opts.costBudgetUsd)}`,
        )
      }
    }
    if (!opts.costOf && (opts.costBudgetUsd !== undefined || opts.ledger || opts.onCost)) {
      throw new ValidationError(
        'BehaviorExplorer: costBudgetUsd/ledger/onCost require costOf — the explorer ' +
          'cannot know run cost without it; supply costOf or drop the cost options',
      )
    }
    if (
      (opts.costBudgetUsd !== undefined || opts.ledger?.costCeilingUsd !== undefined) &&
      !opts.maximumChargeOf
    ) {
      throw new ValidationError(
        'BehaviorExplorer: capped cost tracking requires maximumChargeOf before evaluation',
      )
    }
    if (
      opts.ledger &&
      opts.costBudgetUsd !== undefined &&
      opts.ledger.costCeilingUsd !== opts.costBudgetUsd
    ) {
      throw new ValidationError(
        'BehaviorExplorer: costBudgetUsd must match the supplied CostLedger ceiling',
      )
    }
    if (opts.costOf) this.costLedger = opts.ledger ?? new CostLedger(opts.costBudgetUsd)
    this.objective = opts.objective ?? adversarialObjective(0.5)
    this.threshold = this.objective.threshold ?? 0.5
    this.perRoundBudget = Math.max(
      this.cells.length * (opts.floorPerCell ?? 2),
      Math.ceil(opts.budget / 4),
    )
    this.rng = mulberry32(opts.seed ?? 1)
  }

  private binId(cell: Cell, descriptor: Record<string, string> | undefined): string {
    if (!descriptor || Object.keys(descriptor).length === 0) return cell.id
    const measured = Object.keys(descriptor)
      .sort()
      .map((k) => `${k}=${descriptor[k]}`)
      .join('|')
    return `${cell.id}|${measured}`
  }

  private objectiveContext() {
    const entries = [...this.archiveByBin.values()]
    return {
      archiveScores: entries.map((e) => e.evaluation.score),
      archiveDescriptors: entries.map((e) => e.evaluation.descriptor),
    }
  }

  /** Elites whose INPUT cell matches — what the proposer mutates/deepens from. */
  private elitesFor(cellId: string): S[] {
    const out: S[] = []
    for (const e of this.archiveByBin.values()) if (e.cell.id === cellId) out.push(e.scenario)
    return out
  }

  /** One propose → evaluate → gate → archive round over every cell. */
  async step(): Promise<{ runs: number; findings: FuzzFinding<S>[] }> {
    const remaining = this.opts.budget - this.runsUsed
    if (remaining <= 0 || this.opts.signal?.aborted) return { runs: 0, findings: [] }

    // The same for every cell. A cell whose proposer runs dry leaves its share to the next round.
    const round = Math.min(this.perRoundBudget, remaining)
    const share = Math.max(1, Math.floor(round / this.cells.length))
    const newFindings: FuzzFinding<S>[] = []
    let runsThisStep = 0

    for (const cell of this.cells) {
      if (
        this.runsUsed >= this.opts.budget ||
        this.stoppedEarly !== undefined ||
        this.opts.signal?.aborted
      )
        break
      const cap = Math.min(share, this.opts.budget - this.runsUsed)
      this.opts.onProgress?.({ type: 'cell-allocated', cell, count: cap })

      const seeds = await this.opts.seedsFor(cell)
      const elites = this.elitesFor(cell.id)
      const proposed = await this.opts.proposer({
        cell,
        seeds,
        elites,
        findings: this._findings,
        count: cap,
        rng: this.rng,
      })
      // Cold cells evaluate their seeds first (the coverage floor); warm cells
      // trust the proposer, which already saw the elites.
      const cold = this.log.every((r) => r.cell.id !== cell.id)
      const toEval = [...(cold ? seeds : []), ...proposed].slice(0, cap)

      await pMap(
        toEval,
        async (scenario) => {
          if (
            this.runsUsed >= this.opts.budget ||
            this.stoppedEarly !== undefined ||
            this.opts.signal?.aborted
          )
            return
          // evaluate/gates/minimize cross an external boundary (router, backend,
          // judge). A throw there is an infra outcome: record it as a typed
          // eval-error and keep exploring — one 5xx must not kill a campaign.
          // Consecutive failures trip the circuit breaker instead, so a dead
          // backend stops the run rather than burning the remaining budget.
          try {
            const startedAt = performance.now()
            const paid = this.costLedger
              ? await this.costLedger.runPaidCall({
                  channel: 'agent',
                  phase: this.costPhase,
                  actor: 'fuzz.evaluate',
                  tags: { target: this.opts.target, cell: cell.id },
                  signal: this.opts.signal,
                  maximumCharge: this.opts.maximumChargeOf?.(scenario, cell),
                  execute: () => this.opts.evaluate(scenario, cell),
                  receipt: (evaluation) => {
                    const cost = this.opts.costOf!(scenario, cell, evaluation)
                    if (cost === null) {
                      return {
                        model: 'unattributed',
                        inputTokens: 0,
                        outputTokens: 0,
                        costUnknown: true,
                      }
                    }
                    if (!Number.isFinite(cost.usd) || cost.usd < 0) {
                      throw new RangeError(
                        `BehaviorExplorer: costOf returned an invalid usd (${String(cost.usd)}) — ` +
                          'return null when cost is unknown, never a fabricated number',
                      )
                    }
                    return {
                      model: cost.model ?? 'unattributed',
                      inputTokens: 0,
                      outputTokens: 0,
                      actualCostUsd: cost.usd,
                    }
                  },
                })
              : undefined
            if (paid && !paid.succeeded) {
              if (
                paid.error instanceof CostReceiptCaptureError &&
                paid.error.receiptError instanceof RangeError
              ) {
                throw paid.error.receiptError
              }
              throw paid.error
            }
            const ev = paid ? paid.value : await this.opts.evaluate(scenario, cell)
            // Consumer-measured latency wins (it can exclude judge time); the
            // engine's wall-clock is the default so latency is never missing.
            const latencyMs = ev.latencyMs ?? performance.now() - startedAt
            this.runsUsed++
            runsThisStep++
            this.failedInARow = []
            const costUsd = paid
              ? paid.receipt.costUnknown
                ? null
                : paid.receipt.costUsd
              : undefined
            if (paid?.receipt.actualCostUsd !== undefined) {
              this.opts.onCost?.({ usd: paid.receipt.actualCostUsd, channel: 'agent' })
            }
            const interest = this.objective.interest(ev, this.objectiveContext())
            this.log.push({
              cell,
              ev,
              interest,
              latencyMs,
              ...(costUsd !== undefined ? { costUsd } : {}),
              scenarioId: this.opts.scenarioId(scenario),
            })
            this.opts.onProgress?.({ type: 'evaluated', cell, scenario, evaluation: ev })

            const bin = this.binId(cell, ev.descriptor)
            const cur = this.archiveByBin.get(bin)
            if (!cur || interest > cur.interest)
              this.archiveByBin.set(bin, { binId: bin, cell, scenario, evaluation: ev, interest })

            if (interest < this.threshold) return
            this.candidateFindings++
            if (this.opts.gates?.isValid && !(await this.opts.gates.isValid(scenario, ev, cell)))
              return
            if (
              this.opts.gates?.isUncontaminated &&
              !(await this.opts.gates.isUncontaminated(scenario, ev, cell))
            )
              return

            const minimized = this.opts.minimize
              ? await this.opts.minimize(scenario, this.opts.evaluate, cell)
              : scenario
            const finding: FuzzFinding<S> = {
              id: this.opts.scenarioId(scenario),
              cell,
              scenario,
              minimized,
              text: this.opts.scenarioText?.(minimized),
              evaluation: ev,
              interest,
              objective: this.objective.kind,
            }
            this._findings.push(finding)
            newFindings.push(finding)
            this.opts.onProgress?.({ type: 'finding', finding })
          } catch (err) {
            // Internal validation errors (e.g. a fabricated costOf number) are
            // programming mistakes, not backend outcomes — they stay loud.
            if (err instanceof RangeError) throw err
            this.evalErrors++
            this.failedInARow.push(err)
            this.opts.onProgress?.({
              type: 'eval-error',
              cell,
              scenarioId: this.opts.scenarioId(scenario),
              message: messageOf(err),
            })
            const failed = this.failedInARow.length
            if (failed >= (this.opts.maxConsecutiveEvalErrors ?? 5)) {
              this.stop(this.failedInARow, `${failed} consecutive eval errors`)
            }
          }
        },
        this.opts.concurrency ?? 1,
        this.opts.signal,
      )
    }

    this.opts.onProgress?.({ type: 'round', runsUsed: this.runsUsed, budget: this.opts.budget })
    return { runs: runsThisStep, findings: newFindings }
  }

  /** A cost ceiling that refuses every call is a spent budget, not a dead backend. */
  private stop(errors: readonly unknown[], what: string): void {
    const spent = errors.every((error) => error instanceof CostCeilingReachedError)
    this.stoppedEarly = {
      reason: spent ? 'budget-exhausted' : 'eval-errors',
      detail: `${what} (last: ${messageOf(errors.at(-1))})`,
    }
  }

  /** Loop `step()` until the run or dollar budget is spent, the signal aborts,
   *  or no progress is made. */
  async run(): Promise<CapsuleData<S>> {
    while (
      this.runsUsed < this.opts.budget &&
      this.stoppedEarly === undefined &&
      !this.opts.signal?.aborted
    ) {
      const errorsBefore = this.evalErrors
      const { runs } = await this.step()
      if (runs > 0 || this.stoppedEarly !== undefined) continue
      const failed = this.evalErrors - errorsBefore
      if (failed > 0 && !this.opts.signal?.aborted) {
        this.stop(this.failedInARow.slice(-failed), `every evaluation of a round failed: ${failed}`)
      }
      break
    }
    return this.capsule()
  }

  coverage(): CoverageCell[] {
    return this.capsule().coverage
  }

  findings(): FuzzFinding<S>[] {
    return [...this._findings].sort((a, b) => b.interest - a.interest)
  }

  capsule(): CapsuleData<S> {
    const cost = this.costLedger?.summary({
      phase: this.costPhase,
      tags: { target: this.opts.target },
    })
    return buildCapsule({
      target: this.opts.target,
      objective: this.objective.kind,
      cells: this.cells,
      log: this.log,
      threshold: this.threshold,
      archive: [...this.archiveByBin.values()],
      findings: this._findings,
      candidateFindings: this.candidateFindings,
      runsUsed: this.runsUsed,
      cost: cost
        ? {
            costUsd: cost.totalCostUsd,
            costUnknownRuns: cost.byChannel.reduce((sum, row) => sum + row.unpricedCalls, 0),
          }
        : undefined,
      evalErrors: this.evalErrors,
      stoppedEarly: this.stoppedEarly,
    })
  }
}
