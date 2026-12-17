import { join, relative } from 'node:path'
import type { TreatmentLayer } from '../analyst/finding-composition'
import { hashCanonical, type LedgerHash } from '../ledger-core/canonical'
import { openMeasurementLedger } from '../stages/ledger'
import { defineStageRegistry, measurementRow } from '../stages/registry'
import { type Ruler, rulerDigest } from '../stages/ruler'
import type { MeasurementRow, StageRegistry } from '../stages/types'
import { campaignScenarioIdentity } from './coverage'
import type { CampaignStorage } from './storage'
import type { CampaignCellResult, Scenario } from './types'

export interface CampaignMeasurement<S extends Scenario, A> {
  registry: StageRegistry
  path: string
  ruler: Ruler
  harness: string
  assignment(scenario: S): {
    item: string
    split: string
    candidate: string
    treatmentDigest: LedgerHash
    treatmentLayers: TreatmentLayer[]
  }
  values(
    cell: CampaignCellResult<A>,
    scenario: S,
  ): ReadonlyArray<Pick<MeasurementRow, 'stage' | 'metric' | 'value'> & { judge?: string }>
}

const stages = [{ id: 'execution', measures: [] }]
const path = { id: 'campaign', stages: ['execution'] }
const campaignRegistry = defineStageRegistry({ stages, paths: [path] })

function executionMeters(cell: CampaignCellResult<unknown>) {
  const cost = cell.costProvenance?.usd
  return [
    { stage: 'execution', metric: 'time', value: cell.durationMs },
    ...(cost == null ? [] : [{ stage: 'execution', metric: 'cost', value: cost }]),
  ]
}

/** One ledger per invocation. A reused cell keeps the identity of the attempt that produced it. */
export function campaignMeasurements<S extends Scenario, A>(input: {
  runDir: string
  invocation: string
  scenarios: S[]
  dispatchRef: string
  storage: CampaignStorage
  measurement?: CampaignMeasurement<S, A>
}) {
  const { storage, measurement } = input
  const dir = join(input.runDir, 'measurements', input.invocation)
  storage.ensureDir(dir)
  const file = join(dir, 'rows.jsonl')
  storage.write(file, '')
  const registry = measurement?.registry ?? campaignRegistry
  const ledger = openMeasurementLedger(file, registry, storage)
  const ruler =
    measurement?.ruler ??
    rulerDigest({
      items: input.scenarios.map((s) => ({
        id: s.id,
        split: 'unspecified',
        input: campaignScenarioIdentity(s).scenarioDigest,
      })),
      calibrationPlants: [],
      references: {},
      judgePrompts: {},
      graderCode: { meters: executionMeters.toString() },
      path,
      stages,
    })
  const digest = hashCanonical({ dispatch: input.dispatchRef })
  return {
    file,
    async record(cell: CampaignCellResult<A>, scenario: S, at: string) {
      const assignment = measurement?.assignment(scenario) ?? {
        candidate: input.dispatchRef,
        treatmentDigest: digest,
        treatmentLayers: [],
        item: scenario.id,
        split: 'unspecified',
      }
      const conditionsFile = join(dir, `${hashCanonical(cell.cellId).slice(7)}.json`)
      const conditionsRef = relative(input.runDir, conditionsFile)
      storage.write(
        conditionsFile,
        JSON.stringify({
          ...assignment,
          cellId: cell.cellId,
          attempt: cell.attempt ?? null,
          cached: cell.cached,
          observedAt: at,
          trace: cell.traceRef ?? null,
          harness: cell.resolvedHarness ?? null,
          model: cell.resolvedModel ?? null,
          error: cell.error ?? null,
        }),
      )
      if (cell.error !== undefined && cell.error !== null) return
      const costUsd = cell.costProvenance?.usd ?? null
      const values = measurement?.values(cell, scenario) ?? executionMeters(cell)
      const rows = values.map((value) =>
        measurementRow(registry, {
          ...assignment,
          ...value,
          conditionsRef,
          run: cell.attempt?.runAttemptId ?? input.invocation,
          path: measurement?.path ?? 'campaign',
          ruler,
          harness: measurement?.harness ?? input.dispatchRef,
          trial: cell.rep,
          timeMs: cell.durationMs,
          costUsd,
          at,
        }),
      )
      await ledger.append(rows)
    },
  }
}
