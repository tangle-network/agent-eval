/**
 * Compare ways of playing a shared world on the same seeds. `runArms` runs and
 * keeps them, a judge re-derives each result from its replay afterwards, and
 * the seed is the unit of the decision.
 */
import {
  type DispatchFn,
  type JudgeConfig,
  readArmRoster,
  readAttempts,
  readCheckpointScores,
  runArms,
  type Scenario,
  scoreCheckpoints,
} from '../../src/campaign'
import { decidePairedPromotion } from '../../src/paired-promotion-decision'
import {
  type PlayWorldOptions,
  verifyWorldReplay,
  type WorldModel,
  type WorldReplay,
} from '../../src/world'

interface WorldSeed extends Scenario {
  kind: 'world-seed'
  worldSeed: number
}

type Replay<State> = WorldReplay<State, any>

export interface WorldArm<State> {
  /** Names the exact version of whoever plays. */
  ref: string
  play: (
    options: { seed: number } & Pick<PlayWorldOptions<State, any, any>, 'signal' | 'onTurn'>,
  ) => Promise<Replay<State>>
}

export interface WorldComparison {
  arms: Array<{
    arm: string
    played: number
    /** Turns, over all seeds, in which an actor threw, timed out or never answered. */
    failedTurns: number
    /** Seeds without a result: the arm broke off, or its run could not be judged. */
    lost: Array<{ seed: number; reason: string }>
    /** Means over the seeds it has a result on. */
    outcome: Record<string, number | null>
  }>
  decisions: Array<{
    arm: string
    against: string
    n: number
    delta: number
    low: number
    high: number
    verdict: string
  }>
  unscored: Array<{ judge: string; reason: string }>
}

export async function compareWorldArms<State>(options: {
  runDir: string
  seeds: readonly number[]
  baseline: string
  arms: Readonly<Record<string, WorldArm<State>>>
  /** Every world the arms play, so the judge can re-derive what each one did. */
  models: ReadonlyArray<WorldModel<State, any, any>>
  /** What the arms are compared on, larger being better. Null: not observed. */
  measure: { name: string; of: (outcome: Record<string, number | null>) => number | null }
  /** Keep the run so far after every so many instants. Default 20. */
  keepEvery?: number
  maxConcurrency?: number
}): Promise<WorldComparison> {
  const { runDir, seeds, baseline, arms, models, measure, keepEvery = 20 } = options
  const tasks = seeds.map(
    (worldSeed): WorldSeed => ({ id: `seed-${worldSeed}`, kind: 'world-seed', worldSeed }),
  )
  await runArms<WorldSeed, Replay<State>>({
    runDir,
    tasks,
    baseline,
    expectUsage: 'off',
    maxConcurrency: options.maxConcurrency ?? 4,
    arms: Object.fromEntries(
      Object.entries(arms).map(
        ([name, { ref, play }]): [
          string,
          { ref: string; run: DispatchFn<WorldSeed, Replay<State>> },
        ] => [
          name,
          {
            ref,
            run: ({ worldSeed }, ctx) =>
              play({
                seed: worldSeed,
                signal: ctx.signal,
                onTurn: async ({ replay }) => {
                  if (replay.turns.length % keepEvery === 0) {
                    // Kept, but not offered as an answer: the world has not ended.
                    await ctx.checkpoint?.(replay, { label: 'so far', submitted: false })
                  }
                },
              }),
          },
        ],
      ),
    ),
  })

  const judge: JudgeConfig<Replay<State>, WorldSeed> = {
    name: measure.name,
    judgeVersion: `${measure.name}@2`,
    dimensions: [{ key: measure.name, description: `${measure.name}, re-derived from the replay` }],
    score: async ({ artifact }) => {
      const model = models.find(
        ({ id, version }) => id === artifact.model.id && version === artifact.model.version,
      )
      if (!model) throw new Error(`no rules for ${artifact.model.id} ${artifact.model.version}`)
      const checked = await verifyWorldReplay(model, artifact)
      if (!checked.verified)
        throw new Error(`the replay fails at turn ${checked.turn}: ${checked.reason}`)
      const value = measure.of(artifact.outcome)
      if (value === null) throw new Error(`${measure.name} was not observed`)
      return {
        composite: value,
        dimensions: { [measure.name]: value },
        notes: `${artifact.turns.length} instants, ${artifact.ended}`,
        evidence: {
          outcome: artifact.outcome,
          failedTurns: artifact.turns.reduce((sum, { failed }) => sum + failed.length, 0),
        },
      }
    },
  }
  const { unscored } = await scoreCheckpoints({ runDir, tasks, judges: [judge] })

  const { cells } = readArmRoster({ runDir })!
  const scores = new Map(
    readCheckpointScores({ runDir }).map((row) => [`${row.taskId} ${row.sha256}`, row.score]),
  )
  // The finished run of each arm on each seed; versions kept on the way stay on disk.
  const latest = new Map(readAttempts({ runDir }).map((attempt) => [attempt.cellId, attempt]))
  const worldSeeds = new Map(tasks.map(({ id, worldSeed }) => [id, worldSeed]))
  const results = cells.map(({ cellId, arm, taskId }) => {
    const attempt = latest.get(cellId)
    const returned = attempt?.checkpoints.find(({ label }) => label === 'returned')
    const reason =
      attempt?.error ??
      unscored.find(({ sha256 }) => sha256 === returned?.sha256)?.reason ??
      'no finished run was kept'
    return {
      arm,
      seed: worldSeeds.get(taskId)!,
      score: returned && scores.get(`${taskId} ${returned.sha256}`),
      reason,
    }
  })
  const of = (arm: string) =>
    results.flatMap(({ score, ...result }) =>
      result.arm === arm && score ? [{ ...result, score }] : [],
    )
  const lostBy = (arm: string) =>
    results
      .filter((result) => result.arm === arm && !result.score)
      .map(({ seed, reason }) => ({ seed, reason }))
      .sort((a, b) => a.seed - b.seed)
  const candidates = Object.keys(arms).filter((arm) => arm !== baseline)
  return {
    unscored,
    arms: Object.keys(arms).map((arm) => {
      const outcomes = of(arm).map(
        ({ score }) => score.evidence!.outcome as Record<string, number | null>,
      )
      return {
        arm,
        played: outcomes.length,
        failedTurns: of(arm).reduce(
          (sum, { score }) => sum + (score.evidence!.failedTurns as number),
          0,
        ),
        lost: lostBy(arm),
        outcome: Object.fromEntries(
          Object.keys(outcomes[0] ?? {}).map((key) => [
            key,
            meanOf(outcomes.map((row) => row[key]!)),
          ]),
        ),
      }
    }),
    decisions: candidates.map((arm) => {
      const pairs = of(arm).flatMap((after) => {
        const before = of(baseline).find(({ seed }) => seed === after.seed)
        return before ? [[before.score.composite, after.score.composite] as const] : []
      })
      const { n, minimumPairs, delta, low, high, promote, sufficient } = decidePairedPromotion(
        pairs.map(([before]) => before),
        pairs.map(([, after]) => after),
        // Several candidates share one 5% chance of a false win.
        { continuous: true, confidence: 1 - 0.05 / candidates.length },
      )
      // An arm that breaks off where it does badly would look better on the seeds that are left.
      const lost = new Set([...lostBy(baseline), ...lostBy(arm)].map(({ seed }) => seed)).size
      const verdict =
        lost > 0
          ? `undecided: ${lost} of ${seeds.length} seeds lost`
          : !sufficient
            ? `not enough seeds: ${n} of ${minimumPairs}`
            : promote
              ? 'better'
              : high < 0
                ? 'worse'
                : 'no difference shown'
      return { arm, against: baseline, n, delta, low, high, verdict }
    }),
  }
}

/** Over the seeds where it was observed; null when it never was. */
function meanOf(values: ReadonlyArray<number | null>): number | null {
  const seen = values.filter((value) => value !== null)
  return seen.length === 0 ? null : seen.reduce((sum, value) => sum + value, 0) / seen.length
}

export function printComparison(
  name: string,
  { arms, decisions, unscored }: WorldComparison,
): void {
  const keys = Object.keys(arms[0]?.outcome ?? {})
  const show = (value: number | null | undefined) =>
    value === null || value === undefined ? 'not observed' : value.toFixed(2)
  console.log(
    [
      'mean per seed'.padEnd(20),
      ...arms.map(({ arm, played }) => `${arm} (${played})`.padStart(18)),
    ].join(''),
  )
  for (const key of keys) {
    console.log(
      [key.padEnd(20), ...arms.map(({ outcome }) => show(outcome[key]).padStart(18))].join(''),
    )
  }
  for (const { arm, failedTurns, lost } of arms) {
    if (failedTurns > 0) console.log(`${arm}: ${failedTurns} turns failed and count as played`)
    for (const { seed, reason } of lost) console.log(`${arm}: seed ${seed} is lost: ${reason}`)
  }
  for (const { arm, against, n, delta, low, high, verdict } of decisions) {
    console.log(
      `${name}: ${arm} minus ${against} ${show(delta)} [${show(low)}, ${show(high)}] on ${n} seeds: ${verdict}`,
    )
  }
  for (const reason of new Set(unscored.map((row) => row.reason)))
    console.log(`not scored: ${reason}`)
}
