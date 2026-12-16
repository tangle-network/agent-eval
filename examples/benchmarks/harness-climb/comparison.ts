import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { clusterBootstrap } from '../../../src/statistics/cluster'

const id = z.string().min(1)
const money = z.int().nonnegative()
const registrationSchema = z.strictObject({
  domain: id,
  candidate: id,
  vendors: z.tuple([id, id]),
  arms: z.array(id).min(3),
  k: z.int().positive(),
  spendToleranceMicros: money,
  tasks: z
    .array(
      z.strictObject({
        id,
        stratum: id,
        replicates: z.array(id).min(1),
      }),
    )
    .min(1),
})
const grade = z.strictObject({ native: z.number(), normalized: z.number().min(0).max(1) })
const receiptSchema = z.strictObject({
  arm: id,
  task: id,
  replicate: id,
  costMicros: money.nullable(),
  result: z
    .strictObject({
      first: grade,
      selected: grade,
      passed: z.array(z.boolean()).min(1).nullable(),
    })
    .nullable(),
})
const resultsSchema = z.strictObject({
  registrationSha256: z.string().regex(/^[a-f0-9]{64}$/),
  searchMicros: z.record(id, money.nullable()),
  receipts: z.array(receiptSchema),
})
type Receipt = z.infer<typeof receiptSchema>
type Task = { id: string; stratum: string; receipts: Map<string, Receipt[]> }
type Metric =
  | 'nativeAt1'
  | 'normalizedAt1'
  | 'nativeAtK'
  | 'normalizedAtK'
  | 'passAt1'
  | 'passAtK'
  | 'scorePerDollar'

function unique(values: string[], label: string) {
  if (new Set(values).size !== values.length) throw new Error('duplicate ' + label)
}

function sum(values: number[]) {
  return values.reduce((a, b) => a + b, 0)
}

// One row per task for bootstrap. Descriptive score means weight each task equally,
// including when the number of registered repetitions differs across tasks.
function taskValues(task: Task, arm: string, k: number) {
  const receipts = task.receipts.get(arm)!
  const grades = receipts.map((r) => r.result!)
  const mean = (xs: number[]) => sum(xs) / xs.length
  const cellCosts = receipts.map((r) => r.costMicros)
  return {
    nativeAt1: mean(grades.map((g) => g.first.native)),
    normalizedAt1: mean(grades.map((g) => g.first.normalized)),
    nativeAtK: mean(grades.map((g) => g.selected.native)),
    normalizedAtK: mean(grades.map((g) => g.selected.normalized)),
    passAt1: mean(grades.map((g) => (g.passed ? Number(g.passed[0]) : NaN))),
    passAtK: mean(
      grades.map((g) => {
        if (!g.passed) return NaN
        if (g.passed.some(Boolean)) return 1
        return g.passed.length === k ? 0 : NaN
      }),
    ),
    totalScore: sum(grades.map((g) => g.selected.native)),
    costMicros: cellCosts.includes(null) ? NaN : sum(cellCosts as number[]),
  }
}
type Values = ReturnType<typeof taskValues>
type Row = { id: string; stratum: string; arms: Map<string, Values> }

function statistic(rows: Row[], arm: string, metric: Metric, fixed: number) {
  const values = rows.map((row) => row.arms.get(arm)!)
  if (metric === 'scorePerDollar') {
    const micros = fixed + sum(values.map((v) => v.costMicros))
    return micros > 0 ? (sum(values.map((v) => v.totalScore)) * 1e6) / micros : NaN
  }
  return sum(values.map((v) => v[metric])) / values.length
}

function estimate(rows: Row[], evaluate: (sample: Row[]) => number) {
  const point = evaluate(rows)
  if (!Number.isFinite(point)) return null
  const interval = clusterBootstrap(rows, (r) => r.id, evaluate, {
    strata: (r) => r.stratum,
    resamples: 10_000,
    level: 0.95,
    seed: 20261216,
  })
  return { point, ...interval }
}

function compare(reg: z.infer<typeof registrationSchema>, data: z.infer<typeof resultsSchema>) {
  unique(reg.arms, 'arm')
  unique([reg.candidate, ...reg.vendors], 'comparison arm')
  unique(
    reg.tasks.map((t) => t.id),
    'task',
  )
  for (const arm of [reg.candidate, ...reg.vendors, ...Object.keys(data.searchMicros)]) {
    if (!reg.arms.includes(arm)) throw new Error('unregistered arm ' + arm)
  }
  const key = (arm: string, task: string, rep: string) => JSON.stringify([arm, task, rep])
  const expected = new Set<string>()
  const tasks = new Map<string, Task>()
  for (const task of reg.tasks) {
    unique(task.replicates, 'replicate within task ' + task.id)
    tasks.set(task.id, {
      id: task.id,
      stratum: task.stratum,
      receipts: new Map(reg.arms.map((a) => [a, []])),
    })
    for (const arm of reg.arms) {
      for (const rep of task.replicates) expected.add(key(arm, task.id, rep))
    }
  }
  const seen = new Set<string>()
  const ungraded = []
  const unpriced = []
  for (const receipt of data.receipts) {
    const cell = key(receipt.arm, receipt.task, receipt.replicate)
    if (!expected.has(cell) || seen.has(cell))
      throw new Error('unexpected or duplicate cell ' + cell)
    seen.add(cell)
    if (!receipt.result) ungraded.push(cell)
    if (receipt.costMicros === null) unpriced.push(cell)
    if ((receipt.result?.passed?.length ?? 0) > reg.k)
      throw new Error('binary outcomes exceed registered k')
    if (
      reg.k === 1 &&
      receipt.result &&
      (receipt.result.first.native !== receipt.result.selected.native ||
        receipt.result.first.normalized !== receipt.result.selected.normalized)
    )
      throw new Error('inconsistent first and selected grade at k=1')
    tasks.get(receipt.task)!.receipts.get(receipt.arm)!.push(receipt)
  }
  const missing = [...expected].filter((k) => !seen.has(k))
  const costs = reg.arms.map((arm) => {
    const searchMicros = data.searchMicros[arm] ?? null
    const costs = data.receipts.filter((r) => r.arm === arm).map((r) => r.costMicros)
    const knownInferenceMicros = sum(costs.map((c) => c ?? 0))
    const inferenceMicros =
      costs.includes(null) || costs.length !== expected.size / reg.arms.length
        ? null
        : knownInferenceMicros
    const totalMicros =
      searchMicros === null || inferenceMicros === null ? null : searchMicros + inferenceMicros
    if (
      !Number.isSafeInteger(knownInferenceMicros) ||
      (totalMicros !== null && !Number.isSafeInteger(totalMicros))
    ) {
      throw new Error('aggregate cost exceeds the safe integer range')
    }
    return { arm, searchMicros, knownInferenceMicros, inferenceMicros, totalMicros }
  })
  const totals = costs.map((c) => c.totalMicros)
  const spendMatched = totals.includes(null)
    ? null
    : Math.max(...(totals as number[])) - Math.min(...(totals as number[])) <=
      reg.spendToleranceMicros
  const base = {
    domain: reg.domain,
    k: reg.k,
    registeredCells: expected.size,
    missing,
    ungraded,
    unpriced,
    costs,
    spendMatched,
  }
  if (missing.length || ungraded.length) return { ...base, decision: 'incomplete coverage' }

  const rows = [...tasks.values()].map((t) => ({
    id: t.id,
    stratum: t.stratum,
    arms: new Map(reg.arms.map((a) => [a, taskValues(t, a, reg.k)])),
  }))
  const metrics: Metric[] = [
    'nativeAt1',
    'normalizedAt1',
    'nativeAtK',
    'normalizedAtK',
    'passAt1',
    'passAtK',
    'scorePerDollar',
  ]
  const value = (s: Row[], a: string, m: Metric) => statistic(s, a, m, data.searchMicros[a] ?? NaN)
  const arms = reg.arms.map((arm) => ({
    arm,
    metrics: Object.fromEntries(metrics.map((m) => [m, estimate(rows, (s) => value(s, arm, m))])),
  }))
  const differences = reg.arms
    .filter((a) => a !== reg.candidate)
    .map((other) => ({
      other,
      metrics: Object.fromEntries(
        metrics.map((m) => [
          m,
          estimate(rows, (s) => value(s, reg.candidate, m) - value(s, other, m)),
        ]),
      ),
    }))
  const vendor = differences
    .filter((d) => reg.vendors.includes(d.other))
    .map((d) => d.metrics.scorePerDollar)
  let decision = 'no demonstrated vendor win'
  if (spendMatched === null) decision = 'unpriced spend'
  else if (!spendMatched) decision = 'unmatched spend'
  else if (vendor.some((ci) => !ci || !Number.isFinite(ci.low))) decision = 'undefined cost ratio'
  else if (vendor.every((ci) => ci!.low > 0)) decision = 'vendor win'
  return { ...base, arms, differences, decision }
}

const [registration, results] = process.argv.slice(2)
if (!registration || !results || process.argv.length !== 4)
  throw new Error('usage: tsx comparison.ts registration.json results.json')
const manifest = readFileSync(registration)
const registrationSha256 = createHash('sha256').update(manifest).digest('hex')
const data = resultsSchema.parse(JSON.parse(readFileSync(results, 'utf8')))
if (data.registrationSha256 !== registrationSha256)
  throw new Error('results refer to a different registration')
const report = compare(registrationSchema.parse(JSON.parse(manifest.toString('utf8'))), data)
console.log(JSON.stringify({ registrationSha256, ...report }, null, 2))
