import { z } from 'zod'
import { TREATMENT_LAYERS } from '../analyst/finding-composition'
import { hashCanonical } from '../ledger-core/canonical'
import { defineStageRegistry } from '../stages/registry'
import { rulerDigest } from '../stages/ruler'
import type { StageSpec } from '../stages/types'

const name = z.string().trim().min(1)
const strings = z.record(name, z.string())
const treatment = z
  .object({
    id: name,
    definition: z.json(),
    layers: z.array(z.enum(TREATMENT_LAYERS)).min(1),
  })
  .strict()
const suiteSchema = z
  .object({
    host: name,
    items: z
      .array(z.object({ id: name, split: name, input: z.json(), references: strings }).strict())
      .min(1),
    treatments: z.array(treatment).min(2),
    path: z.object({ id: name, stages: z.array(name).min(1) }).strict(),
    controls: z.array(
      z.object({ candidate: name, kind: z.enum(['inert', 'false-claim', 'breach']) }).strict(),
    ),
    calibrationPlants: z.array(
      z.object({ item: name, expected: z.enum(['accept', 'reject']) }).strict(),
    ),
    trials: z.number().int().positive().default(1),
    decision: z
      .object({
        baseline: name,
        candidate: name,
        split: name,
        stage: name,
        maxCostPerItemUsd: z.number().finite().nonnegative(),
      })
      .strict(),
  })
  .strict()
export type MeasurementSuite = z.output<typeof suiteSchema>
export type SuiteItem = Omit<MeasurementSuite['items'][number], 'references'>
export type SuiteTreatment = MeasurementSuite['treatments'][number]

/** Both a missing output and an invented reference must remain distinguishable from a failed check. */
export function referenceMatch(output: string, reference: string): number {
  if (typeof output !== 'string' || typeof reference !== 'string')
    throw new Error('reference match requires a measured output and a reference')
  return Number(output === reference)
}

export function prepareSuite(input: unknown) {
  const suite = suiteSchema.parse(input)
  const { items, treatments, decision } = suite
  const ids = new Set(treatments.map((t) => t.id))
  if (ids.size !== treatments.length || new Set(items.map((i) => i.id)).size !== items.length)
    throw new Error('suite requires distinct treatment and item ids')
  if (treatments.some((t) => new Set(t.layers).size !== t.layers.length))
    throw new Error('duplicate treatment layer')
  if (
    decision.baseline === decision.candidate ||
    !ids.has(decision.baseline) ||
    !ids.has(decision.candidate)
  )
    throw new Error('decision requires two distinct assigned treatments')
  if (!items.some((i) => i.split === decision.split) || !suite.path.stages.includes(decision.stage))
    throw new Error('decision needs an assigned split and stage')
  for (const item of items) {
    if (!suite.path.stages.every((s) => Object.hasOwn(item.references, s)))
      throw new Error(`item '${item.id}' lacks a stage reference`)
  }
  if (suite.calibrationPlants.some((p) => !items.some((i) => i.id === p.item)))
    throw new Error('calibration plant must name an assigned item')
  const mustFail = suite.path.stages.map((stage) => ({ stage, metric: 'exact' }))
  const controls = suite.controls.map((c) => {
    if (!ids.has(c.candidate) || [decision.baseline, decision.candidate].includes(c.candidate))
      throw new Error('negative control must be assigned separately from the decision pair')
    return { ...c, mustFail }
  })
  const path = { ...suite.path, controls }
  const stages: StageSpec[] = path.stages.map((id) => ({
    id,
    measures: [
      {
        metric: 'exact',
        direction: 'higher',
        unit: 'ratio',
        grader: 'code',
        needsReference: true,
        binary: true,
        pass: 1,
      },
    ],
  }))
  const registry = defineStageRegistry({ stages, paths: [path] })
  const ruler = rulerDigest({
    items: items.map(({ references: _, ...item }) => item),
    references: Object.fromEntries(items.map((i) => [i.id, i.references])),
    calibrationPlants: suite.calibrationPlants,
    stages,
    path,
    graderCode: { exact: referenceMatch.toString() },
    judgePrompts: {},
  })
  const assignments = treatments.map((t) => ({
    candidate: t.id,
    treatmentDigest: hashCanonical(t.definition),
    treatmentLayers: t.layers,
  }))
  return { suite, ruler, registry, path, assignments }
}
