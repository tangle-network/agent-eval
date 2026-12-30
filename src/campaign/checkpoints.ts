/**
 * Reading and judging retained work. A campaign cell keeps one final artifact; its attempts keep
 * every version `ctx.checkpoint` acknowledged, including those of attempts that failed or were
 * killed. Judging is a separate pass over those bytes, so a new judge version reruns no agent.
 */

import { join } from 'node:path'
import { mapConcurrent } from '../concurrency'
import { CostAccountingIncompleteError } from '../cost-ledger'
import { ValidationError } from '../errors'
import { canonicalString, compareCodeUnits, hashCanonical } from '../ledger-core/canonical'
import { judgeVersionFor } from './campaign-manifest'
import { CHECKPOINT_ROWS, RETURNED_LABEL, unknownSpend } from './checkpoint-writer'
import { campaignScenarioIdentity } from './coverage'
import { runJudgeCell } from './judge-cell'
import { readArmRoster } from './run-arms'
import { resolveRunDir } from './run-dir'
import type { SearchTraceRef } from './search-ledger-types'
import { type CampaignStorage, createRunCostLedger, fsCampaignStorage } from './storage'
import type {
  CampaignCellResult,
  CampaignCheckpoint,
  CheckpointSpend,
  JudgeConfig,
  JudgeScore,
  Scenario,
} from './types'

const RESULT = 'result.json'
const SCORES = 'checkpoint-scores'

export interface RetainedAttempt {
  cellId: string
  scenarioId: string
  rep: number
  seed: number
  runAttemptId: string
  number: number
  startedAt: string
  dir: string
  /** `unsettled`: no result was written; the attempt is still running, or its process died. */
  ended: 'finished' | 'dispatch-failed' | 'judge-failed' | 'unsettled'
  error?: string
  /** Every acknowledged version, then the returned artifact, labelled `returned`. */
  checkpoints: CampaignCheckpoint[]
  end: { elapsedMs: number | null; spend: CheckpointSpend }
  traceRef?: SearchTraceRef
}

type AttemptIdentity = Pick<
  RetainedAttempt,
  'cellId' | 'scenarioId' | 'rep' | 'seed' | 'runAttemptId' | 'number' | 'startedAt'
>

/** Every attempt on disk, retries and interrupted ones included, oldest first. */
export function readAttempts(input: {
  runDir: string
  storage?: CampaignStorage
}): RetainedAttempt[] {
  const storage = input.storage ?? fsCampaignStorage()
  // `join` gives an in-memory run directory the same key form its files were written under.
  const runDir = join(resolveRunDir(input.runDir))
  const attempts: RetainedAttempt[] = []
  for (const cell of children(storage, runDir)) {
    const cellAttempts = join(runDir, cell, 'attempts')
    for (const run of children(storage, cellAttempts)) {
      for (const attempt of children(storage, join(cellAttempts, run))) {
        const read = readAttempt(storage, join(cellAttempts, run, attempt))
        if (read) attempts.push(read)
      }
    }
  }
  return attempts.sort(
    (a, b) =>
      compareCodeUnits(a.startedAt, b.startedAt) ||
      a.number - b.number ||
      compareCodeUnits(a.cellId, b.cellId),
  )
}

function readAttempt(storage: CampaignStorage, dir: string): RetainedAttempt | undefined {
  // The identity is written before the dispatch starts, so an attempt without one did no work.
  const identity = readJson(storage, join(dir, 'identity.json')) as AttemptIdentity | undefined
  if (!identity) return undefined
  const { cellId, scenarioId, rep, seed, runAttemptId, number, startedAt } = identity
  const attempt: RetainedAttempt = {
    cellId,
    scenarioId,
    rep,
    seed,
    runAttemptId,
    number,
    startedAt,
    dir,
    ended: 'unsettled',
    checkpoints: readRows(storage, join(dir, CHECKPOINT_ROWS)),
    end: { elapsedMs: null, spend: unknownSpend('the attempt wrote no result') },
  }
  const result = readJson(storage, join(dir, RESULT)) as CampaignCellResult<unknown> | undefined
  if (!result) return attempt

  const spend = resultSpend(result)
  attempt.ended =
    result.error === undefined
      ? 'finished'
      : result.errorStage === 'judge'
        ? 'judge-failed'
        : 'dispatch-failed'
  if (result.error !== undefined) attempt.error = result.error
  if (result.traceRef) attempt.traceRef = result.traceRef
  attempt.end = { elapsedMs: result.dispatchMs ?? null, spend }
  attempt.checkpoints = attempt.checkpoints.map((row) => withinTotal(row, spend))
  if (result.artifact !== null && result.artifact !== undefined) {
    attempt.checkpoints.push({
      seq: attempt.checkpoints.length + 1,
      sha256: hashCanonical(result.artifact),
      path: RESULT,
      elapsedMs: result.dispatchMs ?? result.durationMs,
      spend,
      submitted: true,
      label: RETURNED_LABEL,
    })
  }
  return attempt
}

/** A retried attempt records its own spend, because its cell's totals cover the earlier tries too. */
function resultSpend(result: CampaignCellResult<unknown>): CheckpointSpend {
  if (result.attemptSpend) return result.attemptSpend
  const { tokenUsage, costProvenance } = result
  if (tokenUsage.tokensKnown === false) {
    return unknownSpend('the attempt settled without complete paid-call receipts')
  }
  return {
    tokens:
      tokenUsage.input +
      tokenUsage.output +
      (tokenUsage.cached ?? 0) +
      (tokenUsage.cacheWrite ?? 0),
    usd: costProvenance.usd,
    source: 'receipts',
    ...(costProvenance.usd === null ? { unknown: 'a paid call reported no price' } : {}),
  }
}

/** A meter that read more than the whole attempt was charged counted something else. */
function withinTotal(row: CampaignCheckpoint, total: CheckpointSpend): CampaignCheckpoint {
  if (row.spend.source !== 'executor' || total.source !== 'receipts') return row
  for (const axis of ['tokens', 'usd'] as const) {
    const read = row.spend[axis]
    const charged = total[axis]
    if (read !== null && charged !== null && read > charged) {
      return {
        ...row,
        spend: unknownSpend(
          `the executor's meter '${row.spend.meter}' read ${read} ${axis}, above the ${charged} the attempt's receipts total`,
        ),
      }
    }
  }
  return row
}

/** The exact work a checkpoint retained. Throws when its bytes no longer match its digest. */
export function readCheckpointArtifact<A>(
  attempt: RetainedAttempt,
  seq: number,
  storage: CampaignStorage = fsCampaignStorage(),
): A {
  const checkpoint = attempt.checkpoints.find((row) => row.seq === seq)
  if (!checkpoint) {
    throw new ValidationError(`attempt ${attempt.dir} retained no checkpoint ${seq}`)
  }
  const path = join(attempt.dir, checkpoint.path)
  const stored = readJson(storage, path)
  const returned = checkpoint.path === RESULT
  const artifact = returned ? (stored as { artifact?: unknown } | undefined)?.artifact : stored
  if (
    artifact === undefined ||
    hashCanonical(artifact) !== checkpoint.sha256 ||
    (!returned && storage.read(path) !== canonicalString(artifact))
  ) {
    throw new ValidationError(`retained work ${path} does not match its digest`)
  }
  return artifact as A
}

export interface CheckpointScore {
  taskId: string
  taskDigest: string
  sha256: string
  judge: string
  judgeVersion: string
  score: JudgeScore
}

/**
 * Judge every retained version once per task, judge and judge version, and keep the score beside
 * the run. Repeated work costs nothing, and a new judge version leaves earlier scores in place.
 * A judge receives the task and the work: never which arm made it, how the attempt ended or what
 * it spent. A judge that fails is reported and retried by the next pass.
 */
export async function scoreCheckpoints<S extends Scenario, A>(options: {
  runDir: string
  /** The scenarios the campaign ran, or the tasks behind a `runArms` run. */
  tasks: readonly S[]
  judges: readonly JudgeConfig<A, S>[]
  /** Hard spend cap of this pass. Judges are charged here, never to the run they score. */
  costCeiling?: number
  /** Versions judged at once. Default 2. */
  maxConcurrency?: number
  signal?: AbortSignal
  storage?: CampaignStorage
}): Promise<{
  scored: number
  reused: number
  unscored: Array<{ sha256: string; judge: string; reason: string }>
}> {
  const storage = options.storage ?? fsCampaignStorage()
  const runDir = resolveRunDir(options.runDir)
  const roster = readArmRoster({ runDir, storage })
  const tasks = new Map(
    options.tasks.map((task) => [
      task.id,
      { task, taskDigest: campaignScenarioIdentity(task).scenarioDigest },
    ]),
  )
  const judges = options.judges.map((judge) => ({ judge, judgeVersion: judgeVersionFor(judge) }))
  const rosterCells = new Map(roster?.cells.map((cell) => [cell.cellId, cell]))
  const unscored: Array<{ sha256: string; judge: string; reason: string }> = []
  const seen = new Set<string>()
  const jobs: Array<{
    path: string
    identity: Omit<CheckpointScore, 'score'>
    task: S
    judge: JudgeConfig<A, S>
    attempt: RetainedAttempt
    seq: number
  }> = []
  let reused = 0

  for (const attempt of readAttempts({ runDir, storage })) {
    const cell = rosterCells.get(attempt.cellId)
    const taskId = cell?.taskId ?? attempt.scenarioId
    const supplied = tasks.get(taskId)
    if (supplied && cell && cell.taskDigest !== supplied.taskDigest) {
      throw new ValidationError(
        `scoreCheckpoints: task '${taskId}' is not the task this run was given`,
      )
    }
    for (const { seq, sha256 } of attempt.checkpoints) {
      for (const { judge, judgeVersion } of judges) {
        if (!supplied) {
          unscored.push({ sha256, judge: judge.name, reason: `task '${taskId}' was not supplied` })
          continue
        }
        const { task, taskDigest } = supplied
        if (judge.appliesTo && !judge.appliesTo(task)) continue
        const identity = { taskId, taskDigest, sha256, judge: judge.name, judgeVersion }
        const key = hashCanonical(identity).slice('sha256:'.length)
        if (seen.has(key)) continue
        seen.add(key)
        const path = join(runDir, SCORES, `${key}.json`)
        if (readJson(storage, path)) reused += 1
        else jobs.push({ path, identity, task, judge, attempt, seq })
      }
    }
  }
  if (jobs.length === 0) return { scored: 0, reused, unscored }

  // Each pass owns its spend account, so its ceiling is its own and a killed pass blocks no other.
  const costLedger = createRunCostLedger({
    storage,
    runDir: join(runDir, SCORES, 'spend', globalThis.crypto.randomUUID()),
    costCeilingUsd: options.costCeiling,
  })
  let scored = 0
  await mapConcurrent(
    jobs,
    options.maxConcurrency ?? 2,
    async ({ path, identity, task, judge, attempt, seq }, _index, signal) => {
      const { sha256, judgeVersion, taskDigest } = identity
      try {
        const score = await runJudgeCell(judge, {
          artifact: readCheckpointArtifact<A>(attempt, seq, storage),
          scenario: task,
          signal,
          costLedger,
          costPhase: SCORES,
          costTags: { taskDigest, sha256, judge: judge.name, judgeVersion },
        })
        const problem = scoreProblem(score)
        if (problem) unscored.push({ sha256, judge: judge.name, reason: problem })
        else {
          storage.write(path, JSON.stringify({ ...identity, score } satisfies CheckpointScore))
          scored += 1
        }
      } catch (error) {
        // Spend that cannot be accounted for ends the pass, as it ends a campaign.
        if (error instanceof CostAccountingIncompleteError || signal.aborted) throw error
        const reason = error instanceof Error ? error.message : String(error)
        unscored.push({ sha256, judge: judge.name, reason })
      }
    },
    options.signal,
  )
  return { scored, reused, unscored }
}

/** Every stored score, across judges and judge versions. */
export function readCheckpointScores(input: {
  runDir: string
  storage?: CampaignStorage
}): CheckpointScore[] {
  const storage = input.storage ?? fsCampaignStorage()
  const dir = join(resolveRunDir(input.runDir), SCORES)
  return children(storage, dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => {
      const score = readJson(storage, join(dir, name)) as CheckpointScore | undefined
      if (score) return score
      throw new ValidationError(
        `checkpoint score ${join(dir, name)} is incomplete; run scoreCheckpoints again to replace it`,
      )
    })
}

/** Why a returned score carries no usable reading, by the rule `campaignCoverage` applies. */
function scoreProblem(score: JudgeScore): string | undefined {
  if (score.failed === true) return score.notes || 'the judge reported a failed score'
  if (score.failedJudges?.length) {
    return `judge panel incomplete: ${score.failedJudges.join(', ')}`
  }
  return [score.composite, ...Object.values(score.dimensions)].every(Number.isFinite)
    ? undefined
    : 'the judge returned a non-finite score'
}

function children(storage: CampaignStorage, dir: string): string[] {
  if (!storage.list) {
    throw new ValidationError('reading retained work needs a CampaignStorage that implements list')
  }
  return storage.list(dir).sort(compareCodeUnits)
}

/** A missing or partly written document reads as absent: its writer never finished. */
function readJson(storage: CampaignStorage, path: string): unknown {
  const text = storage.read(path)
  if (text === undefined) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** A last line without its newline was never acknowledged, so it is not a checkpoint. */
function readRows(storage: CampaignStorage, path: string): CampaignCheckpoint[] {
  const text = storage.read(path) ?? ''
  return text
    .slice(0, text.lastIndexOf('\n') + 1)
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as CampaignCheckpoint)
}
