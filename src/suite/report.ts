import { checkControls } from '../stages/checks'
import { decideKeep } from '../stages/keep'
import { summarizeLedger } from '../stages/report'
import type { MeasurementRow } from '../stages/types'
import type { prepareSuite } from './definition'

export function suiteReport(prepared: ReturnType<typeof prepareSuite>, rows: MeasurementRow[]) {
  const { suite, registry, ruler, path, assignments } = prepared
  const { decision } = suite
  const items = new Map(suite.items.map((item) => [item.id, item]))
  const assigned = new Map(assignments.map((a) => [a.candidate, a]))
  const observed = new Set<string>()
  for (const row of rows) {
    const assignment = assigned.get(row.candidate)
    if (
      row.ruler !== ruler ||
      row.harness !== suite.host ||
      row.path !== path.id ||
      !assignment ||
      row.treatmentDigest !== assignment.treatmentDigest ||
      JSON.stringify(row.treatmentLayers) !== JSON.stringify(assignment.treatmentLayers) ||
      row.split !== items.get(row.item)?.split ||
      row.trial >= suite.trials
    )
      throw new Error('ledger row does not match its suite assignment')
    const key = JSON.stringify([row.candidate, row.item, row.trial, row.stage, row.metric])
    if (observed.has(key)) throw new Error('ledger repeats an assigned measurement')
    observed.add(key)
  }
  const splits = [...new Set(suite.items.map((i) => i.split))]
  const controls = splits.map((split) => ({
    split,
    ...checkControls(
      registry,
      rows.filter((r) => r.split === split),
      path.id,
    ),
  }))
  const measured = rows.filter((r) => r.metric === 'exact')
  const complete =
    measured.length === suite.items.length * assignments.length * suite.trials * path.stages.length
  const keep = decideKeep(registry, measured, {
    path: path.id,
    target: { stage: decision.stage, metric: 'exact' },
    champion: decision.baseline,
    candidate: decision.candidate,
    split: decision.split,
    ruler,
    harness: suite.host,
    minTrials: suite.trials,
  })
  const candidate = measured.filter(
    (r) =>
      r.split === decision.split &&
      r.stage === decision.stage &&
      r.candidate === decision.candidate,
  )
  const costPerItemUsd =
    candidate.length && candidate.every((r) => r.costUsd !== null)
      ? candidate.reduce((sum, r) => sum + r.costUsd!, 0) / candidate.length
      : null
  let verdict: 'ship' | 'hold' | 'need_more_work' = 'need_more_work'
  if (controls.some((c) => c.status === 'refused')) verdict = 'hold'
  else if (complete && costPerItemUsd !== null && controls.every((c) => c.status === 'admitted')) {
    if (costPerItemUsd > decision.maxCostPerItemUsd) verdict = 'hold'
    else if (keep.keep) verdict = 'ship'
    else if (keep.judges.some((j) => j.decision?.sufficient && !j.decision.indeterminate))
      verdict = 'hold'
  }
  return {
    verdict,
    ruler,
    complete,
    controls,
    costPerItemUsd,
    keep,
    paths: summarizeLedger(registry, rows),
  }
}
