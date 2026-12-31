/**
 * Reading and judging retained work. A campaign cell keeps one final artifact; its attempts keep
 * every version `ctx.checkpoint` acknowledged, including those of attempts that failed or were
 * killed. Judging is a separate pass over those bytes, so a new judge version reruns no agent.
 */

import { join } from 'node:path'
import { mapConcurrent } from '../concurrency'
import {
  CostAccountingIncompleteError,
  type CostLedger,
  type CostLedgerHandle,
  type CostLedgerSummary,
} from '../cost-ledger'
import { ValidationError } from '../errors'
import { canonicalString, compareCodeUnits, hashCanonical } from '../ledger-core/canonical'
import { judgeVersionFor } from './campaign-manifest'
import {
  attemptSpend,
  CHECKPOINT_ROWS,
  isAbove,
  meterExcess,
  meterShortfall,
  NO_RECEIPT,
  OUTSIDE_LEDGER,
  PAID_BY_DISPATCH,
  RETURNED_LABEL,
  unknownSpend,
  voidSpend,
} from './checkpoint-writer'
import { campaignScenarioIdentity, judgeScoreProblems } from './coverage'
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
  MeterReading,
  Scenario,
} from './types'

const RESULT = 'result.json'
const SCORES = 'checkpoint-scores'

export interface RetainedAttempt {
  cellId: string
  scenarioId: string
  /** The exact scenario dispatched. Absent on attempts written before it was recorded. */
  scenarioDigest?: string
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
  /** Why the returned artifact is not among `checkpoints`, when one was returned. */
  unretained?: string
  traceRef?: SearchTraceRef
}

type AttemptIdentity = Omit<
  RetainedAttempt,
  'dir' | 'ended' | 'error' | 'checkpoints' | 'end' | 'unretained' | 'traceRef'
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
  const stamp = readJson(storage, join(dir, 'identity.json')) as AttemptIdentity | undefined
  if (!stamp) return undefined
  const { cellId, scenarioId, scenarioDigest, rep, seed, runAttemptId, number, startedAt } = stamp
  const attempt: RetainedAttempt = {
    cellId,
    scenarioId,
    ...(scenarioDigest === undefined ? {} : { scenarioDigest }),
    rep,
    seed,
    runAttemptId,
    number,
    startedAt,
    dir,
    ended: 'unsettled',
    checkpoints: wholeMeters(readRows(storage, join(dir, CHECKPOINT_ROWS))),
    end: { elapsedMs: null, spend: unknownSpend('the attempt wrote no result') },
  }
  const result = readJson(storage, join(dir, RESULT)) as CampaignCellResult<unknown> | undefined
  if (!result) return heldAgainstMeters(attempt)

  const sealed = result.attemptEnd
  const spend = sealed?.spend ?? unknownSpend('the result records no spend of its own attempt')
  attempt.ended =
    result.error === undefined
      ? 'finished'
      : result.errorStage === 'judge'
        ? 'judge-failed'
        : 'dispatch-failed'
  if (result.error !== undefined) attempt.error = result.error
  if (result.traceRef) attempt.traceRef = result.traceRef
  attempt.end = { elapsedMs: result.dispatchMs ?? null, spend }
  if (sealed?.returned) {
    attempt.checkpoints.push({
      seq: attempt.checkpoints.length + 1,
      sha256: sealed.returned,
      path: RESULT,
      elapsedMs: result.dispatchMs ?? result.durationMs,
      spend,
      submitted: true,
      label: RETURNED_LABEL,
    })
  } else if (result.artifact !== null && result.artifact !== undefined) {
    attempt.unretained = sealed?.unretained ?? 'the result records no digest of its artifact'
  }
  return heldAgainstMeters(attempt)
}

/**
 * Only a meter that says it covers the attempt gives its spend, also in rows an earlier build
 * stored. A cumulative reading never falls, so one below what had been spent contradicts every
 * other, unless its own meter started again.
 */
function wholeMeters(stored: CampaignCheckpoint[]): CampaignCheckpoint[] {
  const rows = addPeaks(stored)
  let fallen: string | undefined
  for (const axis of ['tokens', 'usd'] as const) {
    let before = 0
    for (const { spend } of rows) {
      const read = spend[axis]
      if (read === null) continue
      if (spend.source === 'executor' && isAbove(axis, before, read)) {
        fallen ??= `the meter '${spend.meter}' read ${read} ${axis} after ${before} had been spent, so it did not read the whole attempt`
      }
      before = Math.max(before, read)
    }
  }
  return rows.map((row) => {
    const { source, meter = 'unnamed', covers } = row.spend
    if (source !== 'executor') return row
    const partial = meterShortfall({ source: meter, covers }) ?? fallen
    if (partial === undefined) return row
    const atLeast = readingOf(row.spend)
    return { ...row, spend: { ...unknownSpend(partial), ...(atLeast ? { atLeast } : {}) } }
  })
}

/**
 * The rows with what a meter had read before it started again added to its later readings. Only a
 * meter that covers the attempt can tell: several sessions may read under one name otherwise, and
 * the lower reading is then another session's.
 */
function addPeaks(rows: CampaignCheckpoint[]): CampaignCheckpoint[] {
  const meters = new Map<string, Record<'last' | 'peaks', { tokens: number; usd: number }>>()
  return rows.map((row) => {
    const reading = readingOf(row.spend)
    if (reading?.covers !== 'attempt') return row
    const { meter } = reading
    const { last, peaks } = meters.get(meter) ?? {
      last: { tokens: 0, usd: 0 },
      peaks: { tokens: 0, usd: 0 },
    }
    const axis = reading.tokens === undefined ? 'usd' : 'tokens'
    if (isAbove(axis, last[axis], reading[axis] ?? 0)) {
      peaks.tokens += last.tokens
      peaks.usd += last.usd
    }
    meters.set(meter, { last: { tokens: reading.tokens ?? 0, usd: reading.usd ?? 0 }, peaks })
    if (peaks.tokens === 0 && peaks.usd === 0) return row
    const add = (value: number | null, peak: number) => (value === null ? null : value + peak)
    const { spend } = row
    const atLeast: MeterReading = {
      ...reading,
      ...(reading.tokens === undefined ? {} : { tokens: reading.tokens + peaks.tokens }),
      ...(reading.usd === undefined ? {} : { usd: reading.usd + peaks.usd }),
    }
    if (spend.source !== 'executor') return { ...row, spend: { ...spend, atLeast } }
    const [tokens, usd] = [add(spend.tokens, peaks.tokens), add(spend.usd, peaks.usd)]
    return { ...row, spend: { ...spend, tokens, usd, atLeast } }
  })
}

/** What a meter read when this row was written, whether or not it gave the row its spend. */
function readingOf(spend: CheckpointSpend): MeterReading | undefined {
  const { source, meter = 'unnamed', covers, tokens, usd, atLeast } = spend
  if (atLeast || source !== 'executor') return atLeast
  return {
    meter,
    ...(tokens === null ? {} : { tokens }),
    ...(usd === null ? {} : { usd }),
    ...(covers === undefined ? {} : { covers }),
  }
}

/**
 * An attempt whose own meter read more than its receipts spent where the ledger cannot see it, and
 * nobody knows how much or when. So nothing in it has a known spend: not the versions before that
 * reading, not the returned work and not the end. A reading counts against the receipts of its own
 * moment and against the final ones, because later calls would hide what was paid beside them.
 * When only the dollars were above, only the dollars are unknown. Its times stay, since no meter
 * gives them.
 */
function heldAgainstMeters(attempt: RetainedAttempt): RetainedAttempt {
  const { checkpoints, end } = attempt
  const total = end.spend.source === 'receipts' ? end.spend : undefined
  // An arm that pays nothing through the ledger has only its meter, and nothing contradicts it.
  const paysHere =
    total !== undefined ||
    checkpoints.some(
      ({ spend }) => spend.source === 'receipts' || spend.unknown?.includes(OUTSIDE_LEDGER),
    )
  if (!paysHere) return attempt
  const found = checkpoints.flatMap(({ spend }) => {
    const reading = readingOf(spend)
    const now = reading?.outside
      ? { voids: reading.outside, reason: reasonOf(spend, reading) }
      : spend.unknown?.includes(OUTSIDE_LEDGER)
        ? { voids: spend.tokens === null ? ('all' as const) : ('usd' as const), reason: spend.unknown }
        : undefined
    return [now, reading && total && meterExcess(reading, total)].flatMap((excess) => excess ?? [])
  })
  const excess = found.find(({ voids }) => voids === 'all') ?? found[0]
  if (excess === undefined) return attempt
  const held = (spend: CheckpointSpend): CheckpointSpend => {
    const atLeast = readingOf(spend)
    return voidSpend({ ...spend, ...(atLeast ? { atLeast } : {}) }, excess)
  }
  return {
    ...attempt,
    checkpoints: checkpoints.map((row) => ({ ...row, spend: held(row.spend) })),
    end: { ...end, spend: total ? held(total) : end.spend },
  }
}

function reasonOf({ unknown }: CheckpointSpend, reading: MeterReading): string {
  if (unknown?.includes(OUTSIDE_LEDGER)) return unknown
  const { meter, tokens, usd } = reading
  const read = reading.outside === 'all' && tokens !== undefined ? `${tokens} tokens` : `${usd} usd`
  return `the executor's meter '${meter}' read ${read} while no paid call was open, above what ${OUTSIDE_LEDGER}`
}

/**
 * An attempt that will never write a result, with the spend the run's ledger holds for it. A call
 * the kill interrupted leaves it unknown until it is reconciled; its elapsed time stays unknown.
 */
export function settleInterrupted(
  attempt: RetainedAttempt,
  ledger: CostLedgerHandle,
): RetainedAttempt {
  const { cellId, runAttemptId, number } = attempt
  const spend = attemptSpend(ledger, { cellId, runAttemptId, attemptNumber: String(number) })
  return heldAgainstMeters({ ...attempt, end: { ...attempt.end, spend } })
}

/**
 * Of one arm's attempts, those that provably paid nothing, at a spend of zero. The run's ledger
 * writes a call down before it starts, so an attempt without one made none there. That proves
 * nothing for an arm that also pays elsewhere: every attempt of the arm that had work to show must
 * have paid a call in the ledger, and none may have read a meter above its receipts. An attempt that
 * had work and no call stays unknown, because something made that work.
 */
export function settleUnpaid(
  attempts: readonly RetainedAttempt[],
  openLedger: () => Pick<CostLedger, 'list' | 'listPending'>,
): RetainedAttempt[] {
  const unpaid = ({ checkpoints, end, unretained }: RetainedAttempt) =>
    checkpoints.length === 0 && unretained === undefined && end.spend.unknown === NO_RECEIPT
  if (!attempts.some(unpaid)) return [...attempts]
  const ledger = openLedger()
  const calls = [...ledger.list(), ...ledger.listPending()].map(({ tags }) => ({
    attempt: JSON.stringify([tags?.cellId, tags?.runAttemptId, tags?.attemptNumber]),
    byDispatch: tags?.paidBy === PAID_BY_DISPATCH.paidBy,
  }))
  const called = new Set(calls.map(({ attempt }) => attempt))
  // A judge's call says nothing about where the arm itself pays.
  const paid = new Set(calls.flatMap(({ attempt, byDispatch }) => (byDispatch ? attempt : [])))
  const keyOf = ({ cellId, runAttemptId, number }: RetainedAttempt) =>
    JSON.stringify([cellId, runAttemptId, String(number)])
  const working = attempts.filter(
    ({ checkpoints, unretained }) => checkpoints.length > 0 || unretained !== undefined,
  )
  const paysHere =
    working.length > 0 &&
    working.every(
      (attempt) =>
        paid.has(keyOf(attempt)) &&
        !attempt.checkpoints.some(
          ({ spend }) => spend.atLeast?.outside || spend.unknown?.includes(OUTSIDE_LEDGER),
        ),
    )
  const spend: CheckpointSpend = { tokens: 0, usd: 0, source: 'receipts' }
  return attempts.map((attempt) =>
    paysHere && unpaid(attempt) && !called.has(keyOf(attempt))
      ? { ...attempt, end: { ...attempt.end, spend } }
      : attempt,
  )
}

/** What every `scoreCheckpoints` pass over a run paid its judges. No arm is charged for it. */
export function readJudgingSpend(input: { runDir: string; storage?: CampaignStorage }): {
  calls: number
  /** Null: a call did not report it, or no call was recorded. */
  tokens: number | null
  usd: number | null
} {
  const storage = input.storage ?? fsCampaignStorage()
  const dir = join(resolveRunDir(input.runDir), SCORES, 'spend')
  const passes = children(storage, dir).map((pass) =>
    createRunCostLedger({ storage, runDir: join(dir, pass), ensureRunDir: false }).summary(),
  )
  const calls = passes.reduce((sum, pass) => sum + pass.totalCalls + pass.pendingCalls, 0)
  const total = (of: (pass: CostLedgerSummary) => number | null) =>
    passes.reduce<number | null>((sum, pass) => {
      const value = of(pass)
      return sum === null || value === null ? null : sum + value
    }, 0)
  return {
    calls,
    tokens:
      calls === 0
        ? null
        : total((pass) =>
            pass.usageComplete
              ? pass.inputTokens +
                pass.cachedTokens +
                (pass.cacheWriteTokens ?? 0) +
                pass.outputTokens
              : null,
          ),
    usd: calls === 0 ? null : total((pass) => pass.costProvenance.usd),
  }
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
    digestOf(artifact) !== checkpoint.sha256 ||
    (!returned && storage.read(path) !== canonicalString(artifact))
  ) {
    throw new ValidationError(`retained work ${path} does not match its digest`)
  }
  return artifact as A
}

/** Undefined for bytes that are no longer a document with a digest. */
function digestOf(artifact: unknown): string | undefined {
  try {
    return hashCanonical(artifact)
  } catch {
    return undefined
  }
}

export interface CheckpointScore {
  taskId: string
  taskDigest: string
  sha256: string
  judge: string
  judgeVersion: string
  score: JudgeScore
}

export interface UnscoredWork {
  /** Null for returned work that has no digest because JSON cannot carry it. */
  sha256: string | null
  judge: string
  reason: string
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
  unscored: UnscoredWork[]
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
  const rosterCells = new Map((roster?.cells ?? []).map((cell) => [cell.cellId, cell]))
  const unscored: UnscoredWork[] = []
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
    const given = cell?.taskDigest ?? attempt.scenarioDigest
    const found = tasks.get(taskId)
    // Work answers the task it was given, so another task under the same id cannot judge it.
    const supplied = found && found.taskDigest === given ? found : undefined
    const reason = !found
      ? `task '${taskId}' was not supplied`
      : given === undefined
        ? 'the attempt recorded no task identity'
        : `task '${taskId}' differs from the one the attempt was given`
    if (attempt.unretained !== undefined) {
      const lost = `the work returned in ${attempt.dir} is not retained: ${attempt.unretained}`
      unscored.push(
        ...judges.map(({ judge }) => ({ sha256: null, judge: judge.name, reason: lost })),
      )
    }
    for (const { seq, sha256 } of attempt.checkpoints) {
      for (const { judge, judgeVersion } of judges) {
        if (!supplied) {
          unscored.push({ sha256, judge: judge.name, reason })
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
        const problems = judgeScoreProblems({ [judge.name]: score })
        if (problems.length > 0) {
          unscored.push({ sha256, judge: judge.name, reason: problems.join('; ') })
        } else {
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
