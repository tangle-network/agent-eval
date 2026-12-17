import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { runCampaign } from '../campaign/run-campaign'
import type { DispatchContext } from '../campaign/types'
import { hashCanonical } from '../ledger-core/canonical'
import { readMeasurementLedger } from '../stages/ledger'
import { prepareSuite, referenceMatch, type SuiteItem, type SuiteTreatment } from './definition'
import { suiteReport } from './report'

export interface SuiteHost {
  /** Versioned identity of the execution environment. */
  id: string
  execute(
    item: SuiteItem,
    treatment: SuiteTreatment,
    context: DispatchContext,
  ): Promise<Record<string, string>>
}

/** A fixture host reads a treatment's retained outputs without consulting the references. */
export const fixtureHost: SuiteHost = {
  id: 'fixtures-v1',
  async execute(item, treatment, context) {
    const call = await context.cost.runPaidCall({
      actor: 'fixture',
      model: 'fixtures-v1',
      maximumCharge: { externallyEnforcedMaximumUsd: 0 },
      execute: async () => {
        const outputs = treatment.definition
        if (
          !outputs ||
          typeof outputs !== 'object' ||
          Array.isArray(outputs) ||
          !Object.hasOwn(outputs, item.id)
        )
          throw new Error(`fixture '${treatment.id}' lacks item '${item.id}'`)
        const stages = outputs[item.id]
        if (
          !stages ||
          typeof stages !== 'object' ||
          Array.isArray(stages) ||
          Object.values(stages).some((v) => typeof v !== 'string')
        )
          throw new Error('fixture stage outputs must be strings')
        return stages as Record<string, string>
      },
      receipt: () => ({ model: 'fixtures-v1', inputTokens: 0, outputTokens: 0, actualCostUsd: 0 }),
    })
    if (!call.succeeded) throw call.error
    return call.value
  },
}

export async function runMeasurementSuite(
  input: unknown,
  outDir: string,
  host: SuiteHost = fixtureHost,
) {
  const prepared = prepareSuite(input)
  const { suite, registry, ruler, path, assignments } = prepared
  if (host.id !== suite.host) throw new Error(`suite requires execution host '${suite.host}'`)
  mkdirSync(outDir, { recursive: true })
  const dir = mkdtempSync(join(resolve(outDir), 'run-'))
  writeFileSync(join(dir, 'suite.json'), JSON.stringify(suite))
  const scenarios = suite.items.flatMap(({ references, ...item }) =>
    suite.treatments.map((t, index) => ({
      id: hashCanonical([item.id, t.id]).slice(7),
      kind: 'suite',
      seedGroup: item.id,
      item,
      treatment: t,
      assignment: assignments[index]!,
      references,
    })),
  )
  const result = await runCampaign<(typeof scenarios)[number], Record<string, string>>({
    runDir: dir,
    scenarios,
    reps: suite.trials,
    dispatchRef: host.id,
    expectUsage: 'off',
    dispatch: async (scenario, ctx) => host.execute(scenario.item, scenario.treatment, ctx),
    judges: [
      {
        name: 'reference-match',
        dimensions: path.stages.map((key) => ({ key, description: 'output matches reference' })),
        judgeVersion: ruler,
        score({ artifact, scenario }) {
          const dimensions = Object.fromEntries(
            path.stages.map((s) => [s, referenceMatch(artifact[s]!, scenario.references[s]!)]),
          )
          const composite =
            Object.values(dimensions).reduce((a, b) => a + b, 0) / path.stages.length
          return { dimensions, composite, notes: '' }
        },
      },
    ],
    measurement: {
      ruler,
      registry,
      path: path.id,
      harness: host.id,
      assignment: (s) => ({ ...s.assignment, item: s.item.id, split: s.item.split }),
      values: (cell) => {
        const values = path.stages.map((stage) => ({
          stage,
          metric: 'exact',
          value: cell.judgeScores['reference-match']!.dimensions[stage]!,
        }))
        // A whole-cell receipt gives a per-stage meter only on a single-stage path.
        if (path.stages.length === 1) {
          const stage = path.stages[0]!
          values.push({ stage, metric: 'time', value: cell.durationMs })
          if (cell.costProvenance.usd !== null)
            values.push({ stage, metric: 'cost', value: cell.costProvenance.usd })
        }
        return values
      },
    },
  })
  const file = result.artifactsByPath['measurements/rows.jsonl']!
  const pointer = { rows: file.slice(dir.length + 1), ruler, suiteDigest: hashCanonical(suite) }
  writeFileSync(join(dir, 'ledger.json'), JSON.stringify(pointer))
  const report = replayMeasurementSuite(dir)
  writeFileSync(join(dir, 'report.json'), JSON.stringify(report, null, 2))
  return { dir, report }
}

export function replayMeasurementSuite(dir: string) {
  const prepared = prepareSuite(JSON.parse(readFileSync(join(dir, 'suite.json'), 'utf8')))
  const pointer = JSON.parse(readFileSync(join(dir, 'ledger.json'), 'utf8'))
  if (
    pointer.ruler !== prepared.ruler ||
    pointer.suiteDigest !== hashCanonical(prepared.suite) ||
    !/^measurements\/[a-f0-9-]{36}\/rows\.jsonl$/.test(pointer.rows)
  )
    throw new Error('stored ledger does not match the suite ruler or run')
  const ledger = readMeasurementLedger(join(dir, pointer.rows), prepared.registry)
  if (ledger.invalid.length) throw new Error(JSON.stringify(ledger.invalid))
  return suiteReport(prepared, ledger.rows)
}
