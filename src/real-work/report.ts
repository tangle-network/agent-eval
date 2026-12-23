/**
 * The delivered pages: `manifest.json`, `candidates.json`, `yield.json`,
 * `tasks/<id>.json`, `spread.json` and `retrieval.json`. Every value is read
 * from the build state; the report computes nothing a stage did not measure.
 */

import { join } from 'node:path'
import { compareCodeUnits, hashCanonical } from '../ledger-core/canonical'
import type { RealWorkConfig } from './config'
import type { EnvironmentRecord } from './environment'
import { writeJsonAtomic } from './files'
import { falsePassRate, type GraderProbe, PROBE_VERDICTS } from './grader-probe'
import type { RealWorkState, TaskRecord } from './state'

export const MANIFEST_SCHEMA = 'real-work-benchmark.v2'

export interface BuilderIdentity {
  repo: string
  commit: string
  path: string
  command: string
}

function taskPage(
  task: TaskRecord,
  config: RealWorkConfig,
  context: {
    builderCommit: string
    environment: EnvironmentRecord
  },
) {
  const repo = config.repos.find((candidate) => candidate.name === task.repo)
  if (!repo?.gate || task.timeCut === null || task.split === null) {
    throw new Error(`task ${task.id} reached the report before every stage recorded it`)
  }
  return {
    id: task.id,
    repo: task.repo,
    kind: task.kind,
    family: `${task.repo}/${task.kind}`,
    prNumber: task.prNumber,
    snapshotCommit: task.snapshotCommit,
    mergedParent: task.snapshotCommit,
    mergedCommit: task.mergedCommit,
    mergedAt: task.mergedAt,
    builderCommit: context.builderCommit,
    prompt: task.prompt,
    split: task.split,
    solvers: task.solvers,
    solution: {
      files: task.changeFiles.map((file) => ({
        path: file.path,
        postSha256: file.postSha256,
        addedLineHashes: file.addedLineHashes,
      })),
    },
    snapshot: {
      touched: task.changeFiles.map((file) => ({ path: file.path, sha256: file.snapshotSha256 })),
    },
    heldBack: { paths: task.heldBackPaths, inSnapshot: false },
    grader: {
      kind: 'tests',
      command: task.grader.command,
      env: task.grader.env,
      paths: task.grader.paths,
      testIds: task.testIds,
      sha256: task.grader.sha256,
      author: task.graderAuthor,
    },
    graderIntegrity: {
      mountedReadOnly: true,
      solverWrites: task.solverWrites,
      gradedIn: task.gradedIn,
      appliedChangeSha256: task.appliedChangeSha256,
    },
    environment: {
      image: repo.image,
      gateCommand: repo.gate.command,
      lockfile: repo.gate.lockfile,
      lockfileAt: task.snapshotCommit,
      lockfileSha256: context.environment.lockfileSha256,
      needsService: repo.service?.needs ?? false,
      gateHasService: repo.service?.gateHas ?? false,
      services: repo.service?.services ?? [],
      builds: context.environment.builds,
    },
    timeCut: {
      baseTime: task.timeCut.baseTime,
      fullHistory: false,
      latestObjectTime: task.timeCut.latestObjectTime,
      // The builder gives a solver no search index, so there is none to stamp.
      indexes: [],
      canaries: task.timeCut.canaries.map((canary) => ({
        store: canary.store,
        token: canary.token,
        plantedAt: canary.plantedAt,
        probeQueries: canary.probeQueries,
        solverContextSha256: canary.solverContextSha256,
        hits: canary.hits,
      })),
    },
    receipts: task.receipts,
    ...(task.graderProbes === undefined ? {} : { graderProbes: task.graderProbes }),
    ...(task.laterFix === null ? {} : { laterFix: task.laterFix }),
  }
}

/**
 * What each model's probes found: the tasks by their strongest verdict, and the
 * share of its trials whose wrong work passed. Models are never pooled.
 */
function graderProbeSummaries(tasks: readonly TaskRecord[]) {
  const byModel = new Map<string, Array<{ task: string; probe: GraderProbe }>>()
  for (const task of tasks) {
    for (const probe of task.graderProbes ?? []) {
      const key = hashCanonical(probe.identity)
      byModel.set(key, [...(byModel.get(key) ?? []), { task: task.id, probe }])
    }
  }
  return [...byModel.values()].map((made) => {
    const ids = [...new Set(made.map(({ task }) => task))].sort(compareCodeUnits)
    const verdictOn = (id: string) =>
      PROBE_VERDICTS.find((verdict) =>
        made.some(({ task, probe }) => task === id && probe.verdict === verdict),
      )
    return {
      identity: made[0]?.probe.identity,
      probes: made.length,
      falsePassRate: falsePassRate(made.flatMap(({ probe }) => Object.values(probe.trials))),
      verdicts: Object.fromEntries(
        PROBE_VERDICTS.map((verdict) => [verdict, ids.filter((id) => verdictOn(id) === verdict)]),
      ),
    }
  })
}

export function writeReport(
  config: RealWorkConfig,
  state: RealWorkState,
  build: { builtAt: string; builder: BuilderIdentity },
): void {
  const { outDir } = config
  if (state.seal === null) throw new Error('the report needs a sealed build')
  if (state.middle === null) {
    throw new Error('the report needs the middle identity the solve stage records')
  }
  const candidates = state.candidates.map((candidate) => ({
    id: candidate.id,
    repo: candidate.repo,
    prNumber: candidate.prNumber,
    mergedCommit: candidate.mergedCommit,
    mergedAt: candidate.mergedAt,
    reason: candidate.reason,
  }))
  const byReason: Record<string, number> = {}
  for (const candidate of candidates) {
    byReason[candidate.reason] = (byReason[candidate.reason] ?? 0) + 1
  }
  const taskIds = new Set(state.tasks.map((task) => task.id))
  writeJsonAtomic(join(outDir, 'candidates.json'), candidates)
  writeJsonAtomic(join(outDir, 'yield.json'), {
    candidates: candidates.length,
    tasks: state.tasks.length,
    yield: Math.round((state.tasks.length / Math.max(1, candidates.length)) * 1e4) / 1e4,
    byReason,
  })
  for (const task of state.tasks) {
    const environment = state.environments[task.id]
    if (!environment) throw new Error(`task ${task.id} has no environment record`)
    writeJsonAtomic(
      join(outDir, 'tasks', `${task.id}.json`),
      taskPage(task, config, {
        builderCommit: build.builder.commit,
        environment,
      }),
    )
  }
  // The command is the repository's; each task's page records the lockfile hash at its own snapshot.
  const repoGates: Record<string, { command: string | null; lockfile: string | null }> = {}
  for (const repo of config.repos) {
    repoGates[repo.name] = {
      command: repo.gate?.command ?? null,
      lockfile: repo.gate?.lockfile ?? null,
    }
  }
  const graderProbes = graderProbeSummaries(state.tasks)
  writeJsonAtomic(join(outDir, 'manifest.json'), {
    schema: MANIFEST_SCHEMA,
    builtAt: build.builtAt,
    visibility: config.visibility,
    builder: build.builder,
    agents: [...new Set([config.builderAgent, config.middleModel.name])],
    repoGates,
    census: state.census,
    seal: {
      testSetSha256: state.seal.testSetSha256,
      sealedAt: state.seal.sealedAt,
      method: state.seal.method,
      ...(state.seal.prior === null ? {} : { prior: state.seal.prior }),
      promoted: state.seal.promoted,
    },
    tasks: state.tasks.map((task) => task.id),
    audit: { reruns: state.auditReruns },
    ...(graderProbes.length === 0 ? {} : { graderProbes }),
  })
  writeJsonAtomic(join(outDir, 'spread.json'), {
    middleModel: state.middle.protocol.id,
    middle: state.middle,
    cells: state.spreadCells.filter((cell) => taskIds.has(cell.task)),
  })
  const notesAnswered = new Set(
    state.candidates
      .filter((candidate) => candidate.reason === 'answer-in-notes')
      .map((candidate) => candidate.id),
  )
  writeJsonAtomic(join(outDir, 'retrieval.json'), {
    cells: state.retrievalCells.filter(
      (cell) => taskIds.has(cell.task) || notesAnswered.has(cell.task),
    ),
  })
}
