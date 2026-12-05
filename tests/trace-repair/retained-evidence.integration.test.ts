import { expect, it } from 'vitest'
import design from '../../benchmarks/trace-repair/gated-stop-ab/design.json'
import screen from '../../benchmarks/trace-repair/gated-stop-ab/end-state-screen.json'
import oracles from '../../benchmarks/trace-repair/task-oracles.json'
import decoded from '../../benchmarks/trace-repair/tb-corpus-decode.json'
import confirm from '../../evidence/records/tb-gated-stop-ab-confirm.json'
import freeLunch from '../../evidence/records/tb-repair-free-lunch.json'
import { divergenceRatio, type EndStateMeasurement } from '../../scripts/tb-gated-stop/corpus'
import { openSealedExperiment, sealExperiment } from '../../src/experiment'
import { ADMISSION_CONFIG_DEFAULTS } from '../../src/trace-repair/admission'
import { parseTaskOracleRegistry } from '../../src/trace-repair/oracle-determinism'
import {
  freelunchLedgerAsExecuted,
  freelunchMeasuredPassCosts,
  freelunchSpec,
} from '../experiment/preregistrations'
import {
  admitRecords,
  freelunchOutcomes,
  m1Outcomes,
  recordedUniformN,
  rowSubsetM2,
} from '../experiment/recorded-fixtures'

it('reconciles the decoded corpus, admission stages, measured states and sealed draw', () => {
  const sum = (counts: Record<string, number>) => Object.values(counts).reduce((a, b) => a + b, 0)
  expect(decoded.decodedRows + decoded.rowsWithNoExecutedCommand).toBe(decoded.rawRows)
  expect(sum(decoded.finalOutcomes)).toBe(decoded.decodedRows)
  expect(sum(decoded.observationKinds)).toBe(decoded.executedCommands)

  let remaining = decoded.decodedRows
  expect(design.funnel.input).toBe(remaining)
  for (const stage of design.funnel.stages) {
    expect(stage.entering, stage.id).toBe(remaining)
    expect(Number.isSafeInteger(stage.excluded) && stage.excluded >= 0, stage.id).toBe(true)
    remaining -= stage.excluded
    expect(remaining, stage.id).toBeGreaterThanOrEqual(0)
    expect(stage.remaining, stage.id).toBe(remaining)
  }
  expect(design.funnel.surviving).toBe(remaining)
  expect(design.admittedRows).toBe(remaining)
  expect(design.settlingN.maxRows).toBe(remaining)
  const certifications = parseTaskOracleRegistry(oracles)
  const measured: Readonly<Record<string, EndStateMeasurement>> = screen
  for (const [id, state] of Object.entries(measured)) {
    expect(typeof state.endStatePassed, id).toBe('boolean')
    expect(Number.isInteger(state.replayedCommands) && state.replayedCommands > 0, id).toBe(true)
    expect(Number.isInteger(state.replayDivergences) && state.replayDivergences >= 0, id).toBe(true)
    expect(state.replayDivergences, id).toBeLessThanOrEqual(state.replayedCommands)
  }
  const distinctRows = new Set<string>()
  for (const cluster of design.clusters) {
    expect(certifications.get(cluster.taskName)?.stable, cluster.taskName).toBe(true)
    for (const id of cluster.rowIds) {
      expect(id.split('::')[0]).toBe(cluster.taskName)
      expect(distinctRows.has(id), id).toBe(false)
      distinctRows.add(id)
      const state = measured[id]
      expect(state, id).toBeDefined()
      expect(state?.endStatePassed, id).toBe(false)
      expect(divergenceRatio(state), id).toBeLessThanOrEqual(
        ADMISSION_CONFIG_DEFAULTS.maxPrefixDivergence,
      )
    }
  }
  expect(design.clusters).toHaveLength(design.clusterCount)
  expect(new Set(design.clusters.map((cluster) => cluster.taskName)).size).toBe(design.clusterCount)
  expect(distinctRows.size).toBe(design.rowCount)
  expect(confirm.experimentDigest).toBe(design.sealDigest)
  expect(confirm.n.value).toBe(distinctRows.size)
})

it('counts screened rows separately from successful control rollouts at each milestone', () => {
  const certificates = parseTaskOracleRegistry(oracles)
  const positiveRows: typeof m1Outcomes = []
  for (const roster of [m1Outcomes, admitRecords]) {
    const unstable = roster.filter(({ rowId }) => {
      const task = rowId.split('::')[0]!
      const certificate = certificates.get(task)
      expect(certificate, task).toBeDefined()
      return certificate?.stable === false
    })
    const positive = roster.filter(({ noFixPasses }) => noFixPasses > 0)
    expect(positive.every((row) => unstable.includes(row))).toBe(true)
    positiveRows.push(...positive)
    const admitted = roster.filter((row) => row.admitted)
    const counts = [
      roster.length,
      admitted.length,
      unstable.length,
      unstable.filter((row) => row.admitted).length,
    ]
    expect(counts).toEqual(roster === m1Outcomes ? [20, 17, 2, 0] : [48, 43, 5, 4])
  }
  const stableRoster = rowSubsetM2.filter(
    (rowId) => certificates.get(rowId.split('::')[0]!)?.stable === true,
  )
  expect(rowSubsetM2).toHaveLength(20)
  expect(stableRoster).toHaveLength(16)
  expect(new Set(stableRoster.map((rowId) => rowId.split('::')[0])).size).toBe(3)
  expect(positiveRows).toHaveLength(3)
  expect(positiveRows.reduce((count, row) => count + row.noFixPasses, 0)).toBe(4)
})

it('derives the rescue denominator, intervals and per-row costs from the recorded uniform passes', async () => {
  const spec = freelunchSpec(freelunchLedgerAsExecuted)
  const study = await openSealedExperiment(await sealExperiment(spec))
  const eligible = new Map(
    study.admit(admitRecords).survivors.map((row) => [row.rowId, row.taskName]),
  )
  const draws = new Map<string, number>()
  const observations = freelunchOutcomes.map(({ rowId, passed }) => {
    const taskName = eligible.get(rowId)
    expect(typeof taskName, rowId).toBe('string')
    draws.set(rowId, (draws.get(rowId) ?? 0) + 1)
    return { rowId, taskName, passed: Number(passed) }
  })
  expect(draws.size).toBe(eligible.size)
  expect(new Set(draws.values())).toEqual(new Set([recordedUniformN]))
  expect(freeLunch.n.value).toBe(observations.length)
  const rescues = new Map<string, number>()
  for (const observation of observations.filter((row) => row.passed === 1)) {
    rescues.set(observation.rowId, (rescues.get(observation.rowId) ?? 0) + 1)
  }
  expect(rescues.size).toBe(2)
  const repeatRescues = [...rescues].filter(([, passes]) => passes === recordedUniformN)
  expect(repeatRescues).toHaveLength(1)
  const repeatTask = repeatRescues[0]![0].split('::')[0]!
  expect(parseTaskOracleRegistry(oracles).get(repeatTask)).toMatchObject({
    stable: true,
    replicates: 16,
  })
  const successes = observations.reduce((total, observation) => total + observation.passed, 0)
  expect(successes).toBe(3)
  expect(new Set(observations.map((observation) => observation.taskName)).size).toBe(3)
  expect(draws.size).toBe(32)
  for (const [interval, clusterBy, upper] of [
    ['task-clustered-95', 'taskName', 0.1],
    ['row-clustered-95', 'rowId', 0.125],
  ] as const) {
    expect(spec.intervals?.[interval]).toMatchObject({
      kind: 'cluster-bootstrap',
      clusterBy,
      value: 'passed',
      level: 0.95,
      seed: 7,
      resamples: 10000,
    })
    const measured = study.interval(interval, { kind: 'rows', rows: observations })
    expect(measured.lower).toBe(0)
    expect(measured.upper).toBeCloseTo(upper, 6)
  }
  expect(spec.intervals?.['clopper-pearson-95']).toMatchObject({
    kind: 'clopper-pearson',
    level: 0.95,
  })
  const exact = study.interval('clopper-pearson-95', {
    kind: 'binomial',
    successes,
    trials: observations.length,
  })
  expect(exact.lower).toBeCloseTo(0.0097731, 6)
  expect(exact.upper).toBeCloseTo(0.1309357, 6)

  const passCost = freelunchMeasuredPassCosts.reduce((total, usd) => total + usd, 0)
  expect(passCost / observations.length).toBeCloseTo(0.1481, 4)
  expect(passCost / draws.size).toBeCloseTo(0.2963, 4)
})
