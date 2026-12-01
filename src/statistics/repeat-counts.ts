/**
 * Success counted across repeats of one task, for every surface that decides on reliability:
 * how often a task succeeds in all of k repeats (pass^k), how its repeats agree, and the means
 * weighted by independent unit. A suite where one agent always solves a fixed 70% of tasks and
 * another solves every task 70% of the time has one pooled pass rate and two pass^k values.
 */

import { passHatK } from './paired-binary'

/** How a task's repeats agree: every one passed, none did, or some did. */
export type RepeatConsistency = 'allPass' | 'mixed' | 'allFail'

/** One scored repeat: the task it attempted, the independent unit the task belongs to. */
export interface RepeatRow {
  task: string
  /** Independent sampling unit; tasks sharing a unit are averaged before units are weighted. */
  unit: string
  success: boolean
}

export interface TaskRepeats {
  task: string
  unit: string
  repeats: number
  successes: number
  meanSuccess: number
  /** Unbiased pass^k; null below `k` repeats. */
  passAllK: number | null
  consistency: RepeatConsistency
}

export interface RepeatCounts {
  k: number
  /** Tasks in first-seen order. */
  tasks: TaskRepeats[]
  units: number
  /** Mean success, each unit weighted equally; null with no repeat. */
  meanSuccess: number | null
  /** Mean success over the complete tasks only, each unit weighted equally: the same population
   *  as `passAllK`. Null when no task is complete. */
  meanSuccessComplete: number | null
  /** pass^k, each unit weighted equally over its complete tasks; null when no task has k. */
  passAllK: number | null
  /** Tasks with fewer than `k` repeats. */
  incompleteTasks: string[]
  /** Tasks by how their repeats agree. */
  consistency: Record<RepeatConsistency, number>
}

/** Count repeats per task and report pass^k beside mean success, unit-weighted. */
export function countRepeats(rows: readonly RepeatRow[], k: number): RepeatCounts {
  if (!Number.isSafeInteger(k) || k < 1) {
    throw new RangeError(`countRepeats: k must be a positive integer, got ${k}`)
  }
  const byTask = new Map<string, { unit: string; repeats: number; successes: number }>()
  for (const row of rows) {
    if (typeof row.success !== 'boolean') {
      throw new TypeError(`countRepeats: success must be a boolean for task '${row.task}'`)
    }
    const entry = byTask.get(row.task) ?? { unit: row.unit, repeats: 0, successes: 0 }
    if (entry.unit !== row.unit) {
      throw new RangeError(`countRepeats: task '${row.task}' appears under two units`)
    }
    entry.repeats += 1
    if (row.success) entry.successes += 1
    byTask.set(row.task, entry)
  }
  const tasks: TaskRepeats[] = [...byTask].map(([task, entry]) => ({
    task,
    unit: entry.unit,
    repeats: entry.repeats,
    successes: entry.successes,
    meanSuccess: entry.successes / entry.repeats,
    passAllK: entry.repeats >= k ? passHatK(entry.repeats, entry.successes, k) : null,
    consistency:
      entry.successes === entry.repeats ? 'allPass' : entry.successes === 0 ? 'allFail' : 'mixed',
  }))
  const unitMean = (value: (task: TaskRepeats) => number | null) => {
    const units = new Map<string, number[]>()
    for (const task of tasks) {
      const v = value(task)
      if (v === null) continue
      units.set(task.unit, [...(units.get(task.unit) ?? []), v])
    }
    if (units.size === 0) return null
    const means = [...units.values()].map((list) => list.reduce((a, b) => a + b, 0) / list.length)
    return means.reduce((a, b) => a + b, 0) / means.length
  }
  const consistency: Record<RepeatConsistency, number> = { allPass: 0, mixed: 0, allFail: 0 }
  for (const task of tasks) consistency[task.consistency] += 1
  return {
    k,
    tasks,
    units: new Set(tasks.map((task) => task.unit)).size,
    meanSuccess: unitMean((task) => task.meanSuccess),
    meanSuccessComplete: unitMean((task) => (task.passAllK === null ? null : task.meanSuccess)),
    passAllK: unitMean((task) => task.passAllK),
    incompleteTasks: tasks.filter((task) => task.passAllK === null).map((task) => task.task),
    consistency,
  }
}
