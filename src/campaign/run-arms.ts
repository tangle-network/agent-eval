/**
 * Several ways of doing the same tasks, as one campaign. An arm is any function: a single agent,
 * a relay, a team, an external command. This module expands arms and tasks into cells and records
 * that plan; `runCampaign` runs them, and scoring and comparison read what they retained.
 */

import { join } from 'node:path'
import { ValidationError } from '../errors'
import {
  canonicalString,
  compareCodeUnits,
  hashCanonical,
  jsonDocument,
} from '../ledger-core/canonical'
import { buildCellSchedule } from './cell-schedule'
import { assertCampaignDesign, campaignScenarioIdentity } from './coverage'
import { type RunCampaignOptions, runCampaign } from './run-campaign'
import { resolveRunDir } from './run-dir'
import { type CampaignStorage, fsCampaignStorage } from './storage'
import type { CampaignResult, DispatchFn, Scenario } from './types'

export type ResourceAxis = 'elapsedMs' | 'tokens' | 'usd'

/** A budget declared before the run. The arm or its host enforces it. */
export interface ArmBudget {
  axis: ResourceAxis
  cap: number
  /** Work submitted by this much spend is what the arms are compared on. */
  decideAt: number
  /** Further budgets to describe, without a verdict. */
  alsoAt?: readonly number[]
}

export interface ArmScenario<S extends Scenario> extends Scenario {
  kind: 'arm'
  arm: string
  ref: string
  task: S
}

/** The plan of one `runArms` run: which cell belongs to which arm, task and independent unit. */
export interface ArmRoster {
  schemaVersion: 1
  baseline: string
  seed: number
  arms: Record<string, { ref: string }>
  budget?: ArmBudget
  cells: Array<{
    cellId: string
    arm: string
    taskId: string
    taskDigest: string
    unit: string
    rep: number
  }>
}

/**
 * Run every arm on every task and repetition. Each arm meets a task under the same seed, and all
 * arms draw on one spend ledger. Every arm takes its turn at a task before any arm repeats it, and
 * the arm that goes first rotates by task and repetition, so provider drift and an exhausted
 * ceiling fall on all arms alike.
 *
 * The plan is written before the first dispatch and a run directory accepts only that plan: a new
 * arm, task, revision or budget needs a new directory. There are no judges here:
 * `scoreCheckpoints` judges afterwards, so an arm never sees a score or pays for one.
 */
export async function runArms<S extends Scenario, A>(
  options: Omit<
    RunCampaignOptions<ArmScenario<S>, A>,
    'dispatch' | 'dispatchRef' | 'scenarios' | 'judges' | 'cellFilter' | 'cellOrder' | 'measurement'
  > & {
    /** `ref` names the exact strategy, harness and configuration revision. */
    arms: Readonly<Record<string, { ref: string; run: DispatchFn<S, A> }>>
    baseline: string
    tasks: readonly S[]
    /** The independent unit a task belongs to. Default: the task itself. */
    unitOf?: (task: S) => string
    budget?: ArmBudget
  },
): Promise<CampaignResult<A, ArmScenario<S>>> {
  const { arms, baseline, tasks, unitOf, budget, ...campaign } = options
  const seed = options.seed ?? 42
  const reps = options.reps ?? 1
  const storage = options.storage ?? fsCampaignStorage()
  // Sorted, so the order a script lists its arms in is no part of the plan.
  const names = Object.keys(arms).sort(compareCodeUnits)
  assertCampaignDesign(tasks, reps)
  if (!names.includes(baseline)) {
    throw new ValidationError(`runArms: baseline '${baseline}' is not one of the arms`)
  }
  for (const name of names) {
    if (!arms[name]!.ref.trim()) {
      throw new ValidationError(`runArms: arm '${name}' must name its exact revision in ref`)
    }
  }
  if (budget) assertBudget(budget)

  const scenarios = tasks.flatMap((task) =>
    names.map(
      (arm): ArmScenario<S> => ({
        // Opaque, so an arm's name reaches no path, prompt or span through its cell id.
        id: hashCanonical([arm, task.id]).slice('sha256:'.length),
        kind: 'arm',
        seedGroup: task.seedGroup ?? task.id,
        arm,
        ref: arms[arm]!.ref,
        task,
      }),
    ),
  )
  const places = new Map(scenarios.map(({ id }, place) => [id, place]))
  const roster = jsonDocument({
    schemaVersion: 1,
    baseline,
    seed,
    arms: Object.fromEntries(names.map((name) => [name, { ref: arms[name]!.ref }])),
    budget,
    cells: buildCellSchedule(scenarios, seed, reps).map(({ cellId, rep, scenario }) => ({
      cellId,
      arm: scenario.arm,
      taskId: scenario.task.id,
      taskDigest: campaignScenarioIdentity(scenario.task).scenarioDigest,
      unit: unitOf?.(scenario.task) ?? scenario.task.id,
      rep,
    })),
  } satisfies ArmRoster)

  const runDir = resolveRunDir(options.runDir, options.repo)
  const existing = readArmRoster({ runDir, storage })
  if (existing && canonicalString(existing) !== canonicalString(roster)) {
    throw new ValidationError(
      `runArms: ${runDir} holds a run with another plan; a changed arm, task, repetition, seed or budget needs a new run directory`,
    )
  }
  if (!existing) {
    storage.ensureDir(runDir)
    storage.write(rosterPath(runDir), canonicalString(roster), { durable: true })
  }
  return runCampaign<ArmScenario<S>, A>({
    ...campaign,
    runDir,
    scenarios,
    cellOrder: ({ scenario, rep }) => {
      const place = places.get(scenario.id)!
      const arm = place % names.length
      const task = (place - arm) / names.length
      const turn = (arm + (names.length - 1) * (task + rep)) % names.length
      return rep * scenarios.length + task * names.length + turn
    },
    dispatchRef: 'runArms',
    dispatch: (scenario, ctx) => arms[scenario.arm]!.run(scenario.task, ctx),
  })
}

/** The plan `runArms` wrote, or undefined for a directory another campaign filled. */
export function readArmRoster(input: {
  runDir: string
  storage?: CampaignStorage
}): ArmRoster | undefined {
  const path = rosterPath(resolveRunDir(input.runDir))
  const text = (input.storage ?? fsCampaignStorage()).read(path)
  if (text === undefined) return undefined
  const roster = JSON.parse(text) as ArmRoster
  if (roster.schemaVersion !== 1) {
    throw new ValidationError(`${path} is not an arm roster this version reads`)
  }
  return roster
}

function rosterPath(runDir: string): string {
  return join(runDir, 'arms.json')
}

function assertBudget(budget: ArmBudget): void {
  const { cap, decideAt, alsoAt = [] } = budget
  for (const at of [cap, decideAt, ...alsoAt]) {
    if (!(Number.isFinite(at) && at > 0 && at <= cap)) {
      throw new ValidationError(
        `runArms: budget ${at} ${budget.axis} must be positive and no more than the cap of ${cap}`,
      )
    }
  }
}
