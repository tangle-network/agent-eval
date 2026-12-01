/**
 * Rerun of workcomp-agent's selection grouping on its committed records
 * (workcomp-agent master eval/benchmark/leaderboard.jsonl), through this branch's leaderboard:
 * as workcomp calls it (`leaderboard(onSplit, { passed })`), then opted in to reliability.
 * Lane branch only, not for merge; carries no data.
 */
import { readFileSync } from 'node:fs'
import { leaderboard } from '../src/leaderboard'
import type { RunRecord } from '../src/run-record'

// The records path comes from the command line: the data never enters this repository.
const records: RunRecord[] = readFileSync(process.argv[2]!, 'utf8')
  .split('\n')
  .filter((line) => line.trim())
  .map((line) => JSON.parse(line))
const onSplit = records.filter((r) => r.splitTag === 'search')
const passed = (r: RunRecord) => (r.outcome.raw.passed ?? 0) === 1
const view = (rows: ReturnType<typeof leaderboard>) =>
  rows.map((row) => ({
    rank: row.rank,
    key: row.key.slice(0, 40),
    n: row.n,
    passRate: row.passRate,
    meanCostUsd: row.meanCostUsd,
    ...(row.reliability
      ? {
          k: row.reliability.k,
          tasks: row.reliability.tasks,
          passAllK: row.reliability.passAllK,
          incompleteTasks: row.reliability.incompleteTasks,
          taskConsistency: row.reliability.taskConsistency,
        }
      : {}),
  }))
console.log(
  JSON.stringify(
    {
      records: records.length,
      onSplit: onSplit.length,
      asWorkcompCallsIt: view(leaderboard(onSplit, { passed })),
      reliabilityK1: view(leaderboard(onSplit, { passed, reliability: { k: 1 } })),
      reliabilityK2: view(leaderboard(onSplit, { passed, reliability: { k: 2 } })),
    },
    null,
    2,
  ),
)
