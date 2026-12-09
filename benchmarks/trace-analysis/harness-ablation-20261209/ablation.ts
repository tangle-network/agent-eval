/**
 * Harness ablation of the shipping CodeTraceBench analyst prompt.
 *
 *   tsx ablation.ts variants --out <dir>
 *     Writes one instructions file per variant (full, each component removed, every component
 *     removed) and variants.json. Refuses unless the full variant is the certified prompt.
 *
 *   tsx ablation.ts decide --out <dir> --commit <sha>
 *     Reads each variant's recorded analyst run (<dir>/runs/<variant>/result.json) and decides
 *     every component with runHarnessAblation: each cell replays one recorded observation, with
 *     its recorded usage and cost as the cell's paid-call receipt. Writes ablation.json and
 *     ablation.md.
 *
 * The components, margin, cost axis and confidence are fixed here, before any run.
 */

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  publicBenchmarkRlmInstructions,
  publicBenchmarkTaskPrompt,
} from '../../../src/analyst/benchmark-public-prompt'
import {
  type DispatchContext,
  type HarnessAblationReading,
  type HarnessAblationResult,
  type HarnessComponent,
  type JudgeConfig,
  runHarnessAblation,
  type Scenario,
} from '../../../src/campaign'
import type { AgentProfile } from '../../../src/index'

export const CERTIFIED_INSTRUCTIONS_SHA256 =
  'd3829fb855690a3a385f498049801c14bb990c6e49858a6739bd331c0ab324e1'
/** Largest per-case F1 loss that still counts as the score holding. */
export const MARGIN = 0.05
export const DECIDE_ON = 'usd' as const
export const FAMILY_CONFIDENCE = 0.95
export const REPS = 2
export const SEED = 0
const MODEL_ALIAS = 'glm-5.2'
const RUNNER = 'dspy-rlm'

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

const TASK_PROMPT = publicBenchmarkTaskPrompt('codetracebench')
const STOCK_INSTRUCTIONS = publicBenchmarkRlmInstructions('codetracebench')
if (!STOCK_INSTRUCTIONS.startsWith(`${TASK_PROMPT}\n`)) {
  throw new Error('the recursive instructions no longer start with the task prompt')
}
/** The runner's tool and output contract. Every variant keeps it unchanged. */
const RLM_CONTRACT = STOCK_INSTRUCTIONS.slice(TASK_PROMPT.length + 1)

/** The whole line of the task prompt that starts with `prefix`, with its newline. */
function line(prefix: string): string {
  const matches = TASK_PROMPT.split('\n').filter((candidate) => candidate.startsWith(prefix))
  if (matches.length !== 1) throw new Error(`expected one line starting '${prefix}'`)
  return `${matches[0]}\n`
}

/** One sentence inside a line, with the space before it. */
function sentence(text: string): string {
  return ` ${text}`
}

/** Removable structure in the task prompt, in the order the all-off variant removes it. */
export const COMPONENTS = [
  { name: 'neighbor-check', kind: 'prompt-section', passage: line('Neighbor check:') },
  { name: 'completeness-check', kind: 'prompt-section', passage: line('Completeness check:') },
  { name: 'counterfactual-check', kind: 'prompt-section', passage: line('Counterfactual check:') },
  { name: 'width-check', kind: 'prompt-section', passage: line('Width check:') },
  {
    name: 'over-blocking-warning',
    kind: 'emphasis',
    passage: sentence('Over-blocking drastically hurts your precision.'),
  },
  {
    name: 'verify-every-step',
    kind: 'emphasis',
    passage: sentence(
      'Because of this, carefully verify every step between first_step and last_step.',
    ),
  },
] as const

function withoutPassage(prompt: string, passage: string): string {
  const at = prompt.indexOf(passage)
  if (at === -1 || prompt.indexOf(passage, at + 1) !== -1) {
    throw new Error(`the prompt must contain the passage exactly once: ${passage.slice(0, 40)}`)
  }
  return prompt.slice(0, at) + prompt.slice(at + passage.length)
}

const components: HarnessComponent[] = COMPONENTS.map(({ name, kind, passage }) => ({
  name,
  kind,
  remove: (profile: AgentProfile) => ({
    ...profile,
    prompt: { ...profile.prompt, systemPrompt: withoutPassage(promptOf(profile), passage) },
  }),
}))

function promptOf(profile: AgentProfile): string {
  const prompt = profile.prompt?.systemPrompt
  if (typeof prompt !== 'string') throw new Error('the profile has no system prompt')
  return prompt
}

interface Variant {
  key: string
  removed: string[]
  taskPrompt: string
  instructions: string
  instructionsSha256: string
}

/** Full, each component removed, every component removed: the variants the preset runs. */
export function variants(): Variant[] {
  const build = (key: string, removed: string[]): Variant => {
    const taskPrompt = COMPONENTS.filter(({ name }) => removed.includes(name)).reduce(
      (prompt, { passage }) => withoutPassage(prompt, passage),
      TASK_PROMPT,
    )
    const instructions = `${taskPrompt}\n${RLM_CONTRACT}`
    return { key, removed, taskPrompt, instructions, instructionsSha256: sha256(instructions) }
  }
  const all = COMPONENTS.map(({ name }) => name)
  return [
    build('full', []),
    ...all.map((name) => build(`without-${name}`, [name])),
    build('without-all', all),
  ]
}

function writeVariants(out: string): void {
  const list = variants()
  if (list[0]!.instructionsSha256 !== CERTIFIED_INSTRUCTIONS_SHA256) {
    throw new Error(
      `the full variant hashes to ${list[0]!.instructionsSha256}, not the certified prompt ${CERTIFIED_INSTRUCTIONS_SHA256}`,
    )
  }
  mkdirSync(join(out, 'instructions'), { recursive: true })
  for (const variant of list) {
    writeFileSync(join(out, 'instructions', `${variant.key}.txt`), variant.instructions)
  }
  const manifest = list.map(({ key, removed, instructionsSha256 }) => ({
    key,
    removed,
    instructionsSha256,
  }))
  writeFileSync(join(out, 'variants.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  for (const { key } of list) console.log(key)
}

// ── decide ────────────────────────────────────────────────────────────

interface RecordedUsage {
  calls?: number
  tokens?: { input?: number; output?: number; reasoning?: number; cached?: number }
  cost?: { kind?: string; usd?: number | null }
}

interface RecordedObservation {
  runnerId: string
  caseId: string
  clusterId: string
  labelState: string
  repetition: number
  latencyMs: number | null
  score: { f1?: number | null }
  usage?: RecordedUsage
  error?: { class?: string; message?: string }
}

interface RecordedRun {
  inputs: {
    execution: { repetitions: number; instructionsOverrideSha256?: string }
    selection: { selectedCaseIds: string[] }
  }
  result: { provenance: { startedAt: string; endedAt: string }; observations: RecordedObservation[] }
}

interface CaseScenario extends Scenario {
  labelState: string
  clusterId: string
}

interface Answer {
  f1: number | null
}

function loadRun(out: string, variant: Variant): RecordedRun {
  const run = JSON.parse(readFileSync(join(out, 'runs', variant.key, 'result.json'), 'utf8'))
  const recorded = run.inputs?.execution?.instructionsOverrideSha256
  if (recorded !== variant.instructionsSha256) {
    throw new Error(
      `runs/${variant.key} ran instructions ${recorded}, not this variant's ${variant.instructionsSha256}`,
    )
  }
  if (run.inputs.execution.repetitions !== REPS) {
    throw new Error(`runs/${variant.key} has ${run.inputs.execution.repetitions} repetitions`)
  }
  return run as RecordedRun
}

function receiptOf(model: string, usage: RecordedUsage | undefined) {
  const tokens = usage?.tokens
  const known = typeof tokens?.input === 'number' && typeof tokens.output === 'number'
  const base = {
    model,
    inputTokens: known ? tokens.input! : 0,
    outputTokens: known ? tokens.output! : 0,
    ...(known && typeof tokens.cached === 'number' ? { cachedTokens: tokens.cached } : {}),
    ...(known && typeof tokens.reasoning === 'number' ? { reasoningTokens: tokens.reasoning } : {}),
    ...(known ? {} : { usageUnknown: true }),
  }
  const cost = usage?.cost
  if (typeof cost?.usd === 'number' && cost.kind === 'observed') {
    return { ...base, actualCostUsd: cost.usd }
  }
  if (typeof cost?.usd === 'number' && cost.kind === 'estimated') {
    return { ...base, estimatedCostUsd: cost.usd }
  }
  return { ...base, costUnknown: true }
}

const fmt = (value: number | null) => (value === null ? 'n/a' : value.toFixed(4))
const interval = (reading: HarnessAblationReading) =>
  reading.estimate === null
    ? `unmeasured (${reading.missing} units)`
    : `${fmt(reading.estimate)} [${fmt(reading.low)}, ${fmt(reading.high)}]`

async function decide(out: string, commitSha: string): Promise<void> {
  const list = variants()
  const runs = new Map(list.map((variant) => [variant.key, loadRun(out, variant)]))
  const byPrompt = new Map(list.map((variant) => [variant.taskPrompt, variant.key]))
  const observations = new Map<string, Map<string, RecordedObservation>>()
  for (const [key, run] of runs) {
    const index = new Map<string, RecordedObservation>()
    for (const observation of run.result.observations) {
      if (observation.runnerId !== RUNNER) continue
      const cell = `${observation.caseId}#${observation.repetition}`
      if (index.has(cell)) throw new Error(`runs/${key} records ${cell} twice`)
      index.set(cell, observation)
    }
    observations.set(key, index)
  }

  const full = runs.get('full')!
  const caseIds = full.inputs.selection.selectedCaseIds
  for (const [key, run] of runs) {
    if (JSON.stringify(run.inputs.selection.selectedCaseIds) !== JSON.stringify(caseIds)) {
      throw new Error(`runs/${key} ran a different case selection from runs/full`)
    }
  }
  const scenarios: CaseScenario[] = caseIds.map((id) => {
    const observation = observations.get('full')!.get(`${id}#0`)
    if (!observation) throw new Error(`runs/full has no observation for ${id}`)
    return {
      id,
      kind: 'codetracebench-case',
      labelState: observation.labelState,
      clusterId: observation.clusterId,
    }
  })
  // Trajectories of one task are one independent unit, as in the certified analysis.
  const independentUnitByScenarioId = new Map(scenarios.map((s) => [s.id, s.clusterId]))

  // The provider exposes no snapshot id; the alias is pinned to the dates it was served on.
  const started = [...runs.values()].map((run) => run.result.provenance.startedAt).sort()
  const model = `${MODEL_ALIAS}@served-${started[0]!.slice(0, 10)}`

  // Per-case F1 under the official scorer, on cases with incorrect-step labels. A label-empty
  // case has no F1 and is left out on both sides.
  const judge: JudgeConfig<Answer, CaseScenario> = {
    name: 'official-f1',
    judgeVersion: 'codetracebench-official-f1/1',
    dimensions: [{ key: 'f1', description: 'per-case incorrect-step F1, official scorer' }],
    appliesTo: (scenario) => scenario.labelState === 'positive',
    score: ({ artifact }) => {
      if (typeof artifact.f1 !== 'number') throw new Error('a labeled case recorded no F1')
      return { dimensions: { f1: artifact.f1 }, composite: artifact.f1, notes: '' }
    },
  }

  const dispatch = async (profile: AgentProfile, scenario: CaseScenario, ctx: DispatchContext) => {
    const key = byPrompt.get(promptOf(profile))
    if (key === undefined) throw new Error('the preset built a variant this run did not record')
    const observation = observations.get(key)!.get(`${scenario.id}#${ctx.rep}`)
    if (!observation) throw new Error(`runs/${key} has no observation for ${scenario.id}#${ctx.rep}`)
    const paid = await ctx.cost.runPaidCall({
      actor: 'recorded-analyst-run',
      model,
      execute: async (): Promise<Answer> => ({ f1: observation.score.f1 ?? null }),
      receipt: () => receiptOf(model, observation.usage),
    })
    if (!paid.succeeded) throw paid.error
    // A recorded analyst failure keeps its spend and has no score.
    if (observation.error) {
      throw new Error(`recorded analyst failure: ${observation.error.class ?? 'error'}`)
    }
    return paid.value
  }

  const result: HarnessAblationResult<Answer, CaseScenario> = await runHarnessAblation({
    profile: {
      name: 'codetracebench-analyst',
      model: { default: model },
      prompt: { systemPrompt: TASK_PROMPT },
    },
    components,
    scenarios,
    judges: [judge],
    dispatch,
    runDir: join(out, 'ablation-cells'),
    commitSha,
    dispatchRef: 'harness-ablation-20261209/recorded-runs',
    seed: SEED,
    reps: REPS,
    independentUnitByScenarioId,
    margin: MARGIN,
    decideOn: DECIDE_ON,
    confidence: FAMILY_CONFIDENCE,
    labeledStore: 'off',
    maxConcurrency: 8,
  })

  const spend = Object.fromEntries(
    [...observations].map(([key, index]) => {
      const rows = [...index.values()]
      const usd = rows.map((row) => row.usage?.cost?.usd)
      const latency = rows.map((row) => row.latencyMs).filter((ms): ms is number => ms !== null)
      return [
        key,
        {
          observations: rows.length,
          failed: rows.filter((row) => row.error).length,
          usd: usd.every((value) => typeof value === 'number')
            ? usd.reduce((sum, value) => sum + (value as number), 0)
            : null,
          meanLatencySeconds:
            latency.length > 0 ? latency.reduce((a, b) => a + b, 0) / latency.length / 1000 : null,
        },
      ]
    }),
  )
  const { matrix, ...decided } = result
  writeFileSync(
    join(out, 'ablation.json'),
    `${JSON.stringify({ model, commitSha, runs: spend, ...decided }, null, 2)}\n`,
  )

  const rows = [...result.components, ...(result.allOff ? [{ ...result.allOff, component: 'all' }] : [])]
  const table = [
    `Margin ${MARGIN} per-case F1, cost axis ${DECIDE_ON}, confidence ${result.confidence.toFixed(4)} per verdict (family ${FAMILY_CONFIDENCE}, Bonferroni).`,
    '',
    '| removed | verdict | Δ F1 [interval] | Δ USD per case [interval] | Δ tokens per case [interval] | units |',
    '| --- | --- | --- | --- | --- | ---: |',
    ...rows.map(
      (row) =>
        `| ${row.component} | ${row.verdict} | ${interval(row.delta.score)} | ${interval(row.delta.usd)} | ${interval(row.delta.tokens)} | ${row.decision.n} |`,
    ),
    '',
    ...rows.map((row) => `- ${row.component}: ${row.decision.reason}`),
    '',
  ]
  writeFileSync(join(out, 'ablation.md'), table.join('\n'))
  console.log(table.join('\n'))
}

function flag(name: string): string {
  const at = process.argv.indexOf(`--${name}`)
  const value = at === -1 ? undefined : process.argv[at + 1]
  if (!value) throw new Error(`--${name} is required`)
  return value
}

const command = process.argv[2]
if (command === 'variants') writeVariants(flag('out'))
else if (command === 'decide') await decide(flag('out'), flag('commit'))
else throw new Error('usage: tsx ablation.ts variants|decide --out <dir> [--commit <sha>]')
