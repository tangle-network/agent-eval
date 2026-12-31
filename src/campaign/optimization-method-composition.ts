import { join } from 'node:path'
import { hashCanonical } from '../ledger-core/canonical'
import {
  combineComparisonCosts,
  costFromLedgerSummary,
  createMethodCostScope,
} from './optimization-cost'
import type { OptimizationMethod, OptimizationMethodComposition } from './optimization-method'
import { executeOptimizationMethod } from './optimization-method'
import { type RunOptimizationOptions, runOptimization } from './presets/run-optimization'
import { fsCampaignStorage } from './storage'
import { surfaceContentHash } from './surface-identity'
import type { MutableSurface, Scenario } from './types'

/** Run a bounded native search as a complete method. The proposer receives only train cases. */
export function proposalOptimizationMethod<S extends Scenario, A>(
  options: Pick<
    RunOptimizationOptions<S, A>,
    | 'proposer'
    | 'populationSize'
    | 'maxGenerations'
    | 'maxConcurrency'
    | 'candidateConcurrency'
    | 'maxImprovementShots'
    | 'policy'
    | 'findings'
    | 'analyzeGeneration'
    | 'describeArtifact'
  > & {
    name: string
    /** Exact caller-owned revision of the proposer and its settings. */
    executionRef: string
  },
): OptimizationMethod<S, A> {
  const { name, executionRef, describeArtifact, ...search } = options
  if (!name.trim() || name.trim() !== name || !executionRef.trim())
    throw new Error('proposal optimization requires a name and execution identity')
  return {
    name,
    ...(describeArtifact ? { ownsArtifactDescription: true } : {}),
    async optimize(input) {
      const started = Date.now()
      const dispatchRef = JSON.stringify([input.runOptions.dispatchRef ?? null, name, executionRef])
      const attemptIdentity = hashCanonical({
        dispatchRef,
        runDir: input.runDir,
        seed: input.seed,
        baseline: surfaceContentHash(input.baselineSurface),
      })
      const scope = createMethodCostScope(input.costLedger, name, attemptIdentity)
      const describe = describeArtifact ?? input.describeArtifact
      const result = await runOptimization({
        ...input.runOptions,
        ...search,
        historyProducerId: name,
        dispatchRef,
        resumeCompletedSearch: true,
        baselineSurface: input.baselineSurface,
        scenarios: [...input.trainScenarios],
        judges: [...input.judges],
        runDir: input.runDir,
        seed: input.seed,
        ...(input.costLedger.costCeilingUsd === undefined
          ? {}
          : { costCeiling: input.costLedger.costCeilingUsd }),
        costLedger: { ...scope.ledger, summary: scope.summary, list: scope.list },
        dispatchWithSurface: input.dispatchWithSurface,
        ...(describe && { describeArtifact: describe }),
      })
      return {
        winnerSurface: result.winnerSurface,
        cost: costFromLedgerSummary(result.cost),
        durationMs: Date.now() - started,
        searchHistory: result.searchHistory,
      }
    },
  }
}

/** What a composition declares because a method it composes does, so the entry points
 *  refuse a caller who does not meet it before the first stage spends. */
function composedDeclarations<S extends Scenario, A>(
  methods: readonly OptimizationMethod<S, A>[],
): Pick<OptimizationMethod<S, A>, 'ownsArtifactDescription' | 'requiresNewUnits' | 'taskKeys'> {
  const taskKeys = methods.flatMap((method) => method.taskKeys ?? [])
  return {
    ...(methods.some((method) => method.ownsArtifactDescription === true)
      ? { ownsArtifactDescription: true }
      : {}),
    ...(methods.some((method) => method.requiresNewUnits === true)
      ? { requiresNewUnits: true }
      : {}),
    ...(taskKeys.length > 0 ? { taskKeys } : {}),
  }
}

/** Optimize a projection while evaluating every proposal in the complete candidate. */
export function scopedOptimizationMethod<S extends Scenario, A>(options: {
  name: string
  method: OptimizationMethod<S, A>
  project: (surface: MutableSurface) => MutableSurface
  merge: (baseline: MutableSurface, selected: MutableSurface) => MutableSurface
}): OptimizationMethod<S, A> {
  return {
    name: options.name,
    ...composedDeclarations([options.method]),
    async optimize(input) {
      const baseline = structuredClone(input.baselineSurface)
      const projected = options.project(structuredClone(baseline))
      const merge = (surface: MutableSurface) =>
        options.merge(structuredClone(baseline), structuredClone(surface))
      const baselineSurfaceHash = surfaceContentHash(baseline)
      if (surfaceContentHash(merge(projected)) !== baselineSurfaceHash)
        throw new Error('scoped optimization project/merge must preserve the baseline')
      const { selected, cost } = await executeOptimizationMethod({
        method: options.method,
        input: {
          ...input,
          baselineSurface: projected,
          surfaceToRoot: (surface) => {
            const merged = merge(surface)
            return input.surfaceToRoot ? input.surfaceToRoot(merged) : merged
          },
          runDir: join(input.runDir, `scope-${baselineSurfaceHash.slice('sha256:'.length)}`),
          runOptions: {
            ...input.runOptions,
            dispatchRef: JSON.stringify([
              input.runOptions.dispatchRef ?? null,
              options.name,
              baselineSurfaceHash,
            ]),
          },
          dispatchWithSurface: (surface, scenario, ctx) =>
            input.dispatchWithSurface(merge(surface), scenario, ctx),
        },
        storage: input.runOptions.storage ?? fsCampaignStorage(),
      })
      return {
        winnerSurface: merge(selected.winnerSurface),
        cost,
        ...(selected.durationMs === undefined ? {} : { durationMs: selected.durationMs }),
        composition: {
          kind: 'scoped',
          baselineSurfaceHash,
          stages: [
            {
              name: options.method.name,
              baselineSurfaceHash: surfaceContentHash(projected),
              result: { ...selected, cost },
            },
          ],
        },
      }
    },
  }
}

/** Each stage starts from the previous selected candidate, without an intervening release gate. */
export function sequentialOptimizationMethod<S extends Scenario, A>(options: {
  name: string
  methods: readonly OptimizationMethod<S, A>[]
}): OptimizationMethod<S, A> {
  if (!options.methods.length)
    throw new Error('sequential optimization requires at least one method')
  const methods = [...options.methods]
  return {
    name: options.name,
    ...composedDeclarations(methods),
    async optimize(input) {
      const started = Date.now()
      const stages: OptimizationMethodComposition['stages'] = []
      let winnerSurface = structuredClone(input.baselineSurface)
      for (const [index, method] of methods.entries()) {
        input.runOptions.signal?.throwIfAborted()
        const baselineSurfaceHash = surfaceContentHash(winnerSurface)
        const { selected, cost } = await executeOptimizationMethod({
          method,
          input: {
            ...input,
            baselineSurface: winnerSurface,
            runDir: join(input.runDir, `stage-${index}`),
          },
          storage: input.runOptions.storage ?? fsCampaignStorage(),
        })
        stages.push({ name: method.name, baselineSurfaceHash, result: { ...selected, cost } })
        winnerSurface = structuredClone(selected.winnerSurface)
      }
      return {
        winnerSurface,
        cost: combineComparisonCosts(
          stages.map((stage) => ({ label: stage.name, cost: stage.result.cost })),
        ),
        durationMs: Date.now() - started,
        composition: {
          kind: 'sequential',
          baselineSurfaceHash: surfaceContentHash(input.baselineSurface),
          stages,
        },
      }
    },
  }
}
