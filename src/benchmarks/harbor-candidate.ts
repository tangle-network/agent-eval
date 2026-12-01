import type {
  AgentCandidateBenchmarkSuiteInputs,
  AgentCandidateBenchmarkTask,
  AgentCandidateBenchmarkTaskMaterial,
} from '@tangle-network/agent-interface'

import {
  sealCandidateBenchmarkSuite,
  sealCandidateBenchmarkTask,
} from '../contract/candidate-experiment'
import type { SealCandidateBenchmarkSuiteOptions } from '../contract/measured-comparison-types'
import { hashCanonical } from '../ledger-core/canonical'
import type { RunSplitTag } from '../run-record'
import type { HarborBenchmarkAdapter, HarborTaskItem } from './harbor'

/** The executor and grader bindings owned by the evaluator that prepared one Harbor task. */
export type HarborPatchCandidateCase = Pick<
  AgentCandidateBenchmarkTaskMaterial,
  'workspace' | 'grader' | 'model' | 'attempt' | 'limits' | 'evaluatorTaskContainer'
> & {
  id: string
  repository: NonNullable<AgentCandidateBenchmarkTaskMaterial['repository']>
}

export interface SealHarborPatchBenchmarkSuiteOptions<TArtifact>
  extends Pick<SealCandidateBenchmarkSuiteOptions, 'reps' | 'seeds'> {
  adapter: HarborBenchmarkAdapter<TArtifact>
  split: RunSplitTag
  cases: readonly [HarborPatchCandidateCase, ...HarborPatchCandidateCase[]]
}

/** Freeze real Harbor tasks for protected workspace assessment. Keep the returned items with the evaluator. */
export async function sealHarborPatchBenchmarkSuite<TArtifact>({
  adapter,
  split,
  cases,
  reps,
  seeds,
}: SealHarborPatchBenchmarkSuiteOptions<TArtifact>): Promise<{
  benchmark: AgentCandidateBenchmarkSuiteInputs
  items: HarborTaskItem[]
}> {
  const revision = adapter.source?.revision
  if (!adapter.id || !revision?.trim()) {
    throw new Error(
      'Harbor candidate benchmark requires a benchmark id and an exact source revision',
    )
  }
  const source = {
    id: adapter.id,
    revision,
    version: adapter.source?.version ?? revision,
    url: adapter.source?.url ?? null,
  }
  const ids = cases.map(({ id }) => id)
  if (new Set(ids).size !== ids.length) throw new Error('Harbor candidate cases repeat a task id')
  const items = await adapter.loadDataset(split, { ids })
  if (
    items.length !== ids.length ||
    items.some((item, index) => item.id !== ids[index] || item.split !== split)
  ) {
    throw new Error(`Harbor candidate cases do not match their declared ${split} split and order`)
  }

  const scenarios = items.map(({ id, payload }) => {
    if (!payload.assetIdentity) {
      throw new Error(`Harbor candidate task ${id} has no imported asset identity`)
    }
    return {
      id,
      kind: 'harbor-task',
      scenarioDigest: hashCanonical({
        version: 1,
        source,
        id,
        assets: payload.assetIdentity.digest,
      }),
    }
  })
  const splitDigest = hashCanonical({ version: 1, source, split, scenarios })
  const tasks = cases.map(({ id: _id, ...execution }, index) =>
    sealCandidateBenchmarkTask({
      ...execution,
      kind: 'agent-candidate-benchmark-task',
      digestAlgorithm: 'rfc8785-sha256',
      benchmark: { name: source.id, version: source.version, splitDigest },
      scenario: scenarios[index]!,
      instruction: items[index]!.payload.instruction,
      outcome: { kind: 'workspace' },
    }),
  ) as [AgentCandidateBenchmarkTask, ...AgentCandidateBenchmarkTask[]]
  return { benchmark: sealCandidateBenchmarkSuite({ tasks, reps, seeds }), items }
}
