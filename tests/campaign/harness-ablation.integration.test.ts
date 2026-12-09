import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  defaultProductionGate,
  type DispatchContext,
  type Gate,
  type HarnessComponent,
  inMemoryCampaignStorage,
  type JudgeConfig,
  paretoSignificanceGate,
  runHarnessAblation,
  runImprovementLoop,
  type Scenario,
  type SurfaceProposer,
} from '../../src/campaign'
import {
  type AgentProfile,
  agentProfileId,
  buildReflectionPrompt,
  profile as promptProfile,
  runSkillEval,
} from '../../src/index'

/**
 * A profile with four removable components, run through the real profile matrix and campaign
 * runner. Each cell's answer and its paid-call receipt are a fixed function of what the
 * profile still carries, plus per-cell noise drawn from the variant, case and repetition:
 *
 * - `booster` (prompt text): costs input tokens and changes nothing else. Removable.
 * - `checklist` (prompt text): worth 0.3 of score on every case. Kept.
 * - `planner` (sub-agent): without it the agent spends 800 more output tokens. Kept: it pays
 *   for itself.
 * - `effort` (reasoning effort): saves 600 reasoning tokens when removed, and moves each case's
 *   score by 0.25 up or down, half each way. The score interval is too wide to call it held.
 */
const MODEL = 'fixture/model@2026-08-01'
const BASE = 'Answer the question from the case file.'
const BOOSTER = 'You MUST be careful. NEVER skip a step. Over-answering hurts your score.'
const CHECKLIST = 'Before answering, list the facts the case file states and answer only from them.'

const full: AgentProfile = {
  name: 'ablation-fixture',
  model: { default: MODEL, reasoningEffort: 'high' },
  prompt: { systemPrompt: [BASE, BOOSTER, CHECKLIST].join('\n') },
  subagents: { planner: { description: 'Plans the steps before the answer.', prompt: 'Plan.' } },
}

function withoutPassage(passage: string) {
  return (p: AgentProfile): AgentProfile => {
    const prompt = p.prompt?.systemPrompt ?? ''
    if (!prompt.includes(passage)) throw new Error(`the prompt has no passage '${passage}'`)
    const systemPrompt = prompt.replace(passage, '').replace(/\n+/g, '\n').trim()
    return { ...p, prompt: { ...p.prompt, systemPrompt } }
  }
}

const components: HarnessComponent[] = [
  { name: 'booster', kind: 'prompt-section', remove: withoutPassage(BOOSTER) },
  { name: 'checklist', kind: 'prompt-section', remove: withoutPassage(CHECKLIST) },
  { name: 'planner', kind: 'subagent-policy', remove: (p) => ({ ...p, subagents: undefined }) },
  {
    name: 'effort',
    kind: 'effort',
    remove: (p) => ({ ...p, model: { ...p.model, reasoningEffort: undefined } }),
  },
]

const scenarios: Scenario[] = Array.from({ length: 24 }, (_, i) => ({
  id: `case-${String(i).padStart(2, '0')}`,
  kind: 'fixture',
}))
const caseIndex = (id: string) => Number(id.slice('case-'.length))
const quality = (i: number) => 0.5 + 0.02 * ((i * 7) % 10)

function unit(text: string): number {
  let hash = 2166136261
  for (const char of text) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0
  return hash / 2 ** 32
}

interface Answer {
  score: number
}

const judge: JudgeConfig<Answer, Scenario> = {
  name: 'quality',
  judgeVersion: 'harness-ablation-fixture/1',
  dimensions: [{ key: 'quality', description: 'answer quality' }],
  score: ({ artifact }) => ({
    dimensions: { quality: artifact.score },
    composite: artifact.score,
    notes: '',
  }),
}

const usd = (inputTokens: number, outputTokens: number) => inputTokens * 3e-6 + outputTokens * 15e-6

function dispatchFor(calls: string[], costKnown = true) {
  return async (profile: AgentProfile, scenario: Scenario, context: DispatchContext) => {
    const prompt = profile.prompt?.systemPrompt ?? ''
    const has = {
      checklist: prompt.includes(CHECKLIST),
      planner: profile.subagents?.planner !== undefined,
      effort: profile.model?.reasoningEffort === 'high',
    }
    const id = agentProfileId(profile)
    const i = caseIndex(scenario.id)
    calls.push(`${id}:${scenario.id}:${context.rep}`)
    let score = quality(i) + (unit(`${id}:${scenario.id}:${context.rep}`) - 0.5) * 0.04
    if (!has.checklist) score -= 0.3
    if (!has.effort) score += i % 2 === 0 ? 0.25 : -0.25
    const inputTokens = 1000 + 10 * prompt.length
    const outputTokens =
      200 +
      Math.floor(40 * unit(`out:${id}:${scenario.id}:${context.rep}`)) +
      (has.effort ? 600 : 0) +
      (has.planner ? 0 : 800)
    const paid = await context.cost.runPaidCall({
      actor: 'fixture-agent',
      model: MODEL,
      execute: async (): Promise<Answer> => ({ score: Math.min(1, Math.max(0, score)) }),
      receipt: () => ({
        model: MODEL,
        inputTokens,
        outputTokens,
        ...(costKnown
          ? { actualCostUsd: usd(inputTokens, outputTokens) }
          : { costUnknown: true as const }),
      }),
    })
    if (!paid.succeeded) throw paid.error
    return paid.value
  }
}

const roots: string[] = []
function runDir(): string {
  const root = mkdtempSync(join(tmpdir(), 'agent-eval-harness-ablation-'))
  roots.push(root)
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const matrix = {
  profile: full,
  scenarios,
  judges: [judge],
  commitSha: 'fixture-commit',
  dispatchRef: 'harness-ablation-fixture/1',
  seed: 11,
  margin: 0.05,
  maxConcurrency: 4,
}

describe('runHarnessAblation', () => {
  it('runs leave-one-out and all-off variants on paired cells and decides each component', async () => {
    const calls: string[] = []
    const result = await runHarnessAblation({
      ...matrix,
      components,
      runDir: runDir(),
      dispatch: dispatchFor(calls),
    })

    // Full, four leave-one-out variants and all-off, each over 24 cases twice.
    expect(calls).toHaveLength(6 * 24 * 2)
    expect(result.matrix.records).toHaveLength(6 * 24 * 2)
    // Repetition r of a case runs with one seed in every variant, and repetitions differ.
    const seeds = new Map<string, Set<number>>()
    for (const record of result.matrix.records) {
      const key = `${record.scenarioId}:${record.outcome.raw.rep}`
      seeds.set(key, (seeds.get(key) ?? new Set()).add(record.seed))
    }
    expect([...seeds.values()].every((set) => set.size === 1)).toBe(true)
    expect(seeds.get('case-00:0')).not.toEqual(seeds.get('case-00:1'))

    // Five decisions share the family's 5% error rate.
    expect(result.confidence).toBeCloseTo(0.99, 12)
    expect(result.decideOn).toBe('usd')
    const verdicts = result.components.map(({ component, kind, verdict }) => [
      component,
      kind,
      verdict,
    ])
    expect(verdicts).toEqual([
      ['booster', 'prompt-section', 'remove'],
      ['checklist', 'prompt-section', 'keep'],
      ['planner', 'subagent-policy', 'keep'],
      ['effort', 'effort', 'inconclusive'],
    ])
    const [booster, checklist, planner, effort] = result.components

    // The booster: the score holds inside the margin and every axis of cost drops.
    expect(booster!.decision.scoreHolds).toBe(true)
    expect(booster!.decision.score.low).toBeGreaterThan(-0.05)
    expect(booster!.decision.cost).toMatchObject({ coverage: 'measured', n: 24, cheaper: true })
    expect(booster!.delta.usd.high).toBeLessThan(0)
    const shorter = withoutPassage(BOOSTER)(full).prompt!.systemPrompt!
    const promptDrop = full.prompt!.systemPrompt!.length - shorter.length
    expect(Math.abs(booster!.delta.tokens.estimate! + 10 * promptDrop)).toBeLessThan(40)
    expect(booster!.decision.reason).toMatch(/score holds within the margin 0\.05/)

    // The checklist carries 0.3 of score: removing it is reliably worse, whatever it saves.
    expect(checklist!.decision.scoreDrops).toBe(true)
    expect(checklist!.delta.score.estimate).toBeCloseTo(-0.3, 1)
    expect(checklist!.decision.reason).toMatch(/reliably lowers the score/)

    // The planner: the score holds but removal costs 800 output tokens a run.
    expect(planner!.decision.scoreHolds).toBe(true)
    expect(planner!.decision.cost.costlier).toBe(true)
    expect(planner!.delta.usd.estimate).toBeCloseTo(800 * 15e-6, 3)
    expect(planner!.decision.reason).toMatch(/pays for itself/)

    // Effort: reliably cheaper, but the score interval cannot rule out a loss past the margin.
    expect(effort!.decision.cost.cheaper).toBe(true)
    expect(effort!.decision.scoreHolds).toBe(false)
    expect(effort!.decision.scoreDrops).toBe(false)
    expect(effort!.decision.reason).toMatch(/score interval does not clear -0\.05/)

    // All off: the checklist's loss dominates.
    expect(result.allOff?.removed).toEqual(['booster', 'checklist', 'planner', 'effort'])
    expect(result.allOff?.verdict).toBe('keep')

    // Factor levels per variant, in the shape the profile-matrix analysis takes.
    expect(result.factors[result.fullProfileId]).toEqual({
      booster: 'on',
      checklist: 'on',
      planner: 'on',
      effort: 'on',
    })
    expect(result.factors[booster!.profileId]).toEqual({
      booster: 'off',
      checklist: 'on',
      planner: 'on',
      effort: 'on',
    })
    expect(Object.keys(result.factors)).toHaveLength(6)
  })

  it('keeps a cost no receipt established apart from zero, and re-decides recorded cells on tokens', async () => {
    const root = runDir()
    const calls: string[] = []
    const options = {
      ...matrix,
      components: [components[0]!],
      runDir: root,
      dispatch: dispatchFor(calls, false),
    }
    const byUsd = await runHarnessAblation(options)
    expect(calls).toHaveLength(2 * 24 * 2)
    expect(byUsd.allOff).toBeNull()
    expect(byUsd.confidence).toBeCloseTo(0.95, 12)
    const [unknown] = byUsd.components
    expect(unknown!.verdict).toBe('inconclusive')
    expect(unknown!.decision.scoreHolds).toBe(true)
    expect(unknown!.decision.cost).toMatchObject({
      coverage: 'unmeasured',
      n: 0,
      missing: 24,
      delta: null,
      cheaper: false,
    })
    expect(unknown!.delta.usd).toEqual({ n: 0, missing: 24, estimate: null, low: null, high: null })
    expect(unknown!.decision.reason).toMatch(/No unit has a cost reading on both sides/)

    // The same recorded cells, decided on tokens: nothing is dispatched again.
    const byTokens = await runHarnessAblation({ ...options, decideOn: 'tokens' })
    expect(calls).toHaveLength(2 * 24 * 2)
    expect(byTokens.components[0]!.verdict).toBe('remove')
    expect(byTokens.components[0]!.decision.cost.coverage).toBe('measured')
  })

  it('refuses a component that removes nothing or the same thing as another before any cell runs', async () => {
    const calls: string[] = []
    const base = { ...matrix, runDir: runDir(), dispatch: dispatchFor(calls) }
    await expect(
      runHarnessAblation({
        ...base,
        components: [{ name: 'nothing', kind: 'prompt-section', remove: (p) => ({ ...p }) }],
      }),
    ).rejects.toThrow(/removing 'nothing' leaves the same profile as the full profile/)
    await expect(
      runHarnessAblation({
        ...base,
        components: [components[0]!, { ...components[0]!, name: 'booster-again' }],
      }),
    ).rejects.toThrow(/removing 'booster-again' leaves the same profile as removing 'booster'/)
    expect(calls).toEqual([])
  })
})

// ── Cost as a promotion objective, read from cell receipts ─────────────

const training: Scenario[] = [{ id: 'train', kind: 'fixture' }]
const holdout: Scenario[] = scenarios.map((s) => ({ id: `holdout-${s.id}`, kind: 'fixture' }))
const proposer: SurfaceProposer = {
  kind: 'fixed-candidate',
  async propose() {
    return ['CANDIDATE']
  },
}

/** The candidate scores 0.2 higher; its cost per task is `candidateExtraUsd` over the baseline's. */
function loop(
  gate: Gate<Answer, Scenario>,
  candidateExtraUsd: number,
  candidateCostKnown = true,
) {
  return runImprovementLoop<Scenario, Answer>({
    scenarios: training,
    holdoutScenarios: holdout,
    baselineSurface: 'BASELINE',
    dispatchWithSurface: async (surface, scenario, context) => {
      const candidate = String(surface) === 'CANDIDATE'
      const noise = unit(`${String(surface)}:${scenario.id}`)
      const extraUsd = candidate ? candidateExtraUsd : 0
      const costUsd = 0.01 + 0.002 * unit(`cost:${String(surface)}:${scenario.id}`) + extraUsd
      const paid = await context.cost.runPaidCall({
        actor: 'fixture-agent',
        model: MODEL,
        execute: async (): Promise<Answer> => ({
          score: 0.5 + (candidate ? 0.2 : 0) + (noise - 0.5) * 0.04,
        }),
        receipt: () => ({
          model: MODEL,
          inputTokens: 1000,
          outputTokens: 200,
          ...(candidate && !candidateCostKnown
            ? { costUnknown: true as const }
            : { actualCostUsd: costUsd }),
        }),
      })
      if (!paid.succeeded) throw paid.error
      return paid.value
    },
    judges: [judge],
    proposer,
    populationSize: 1,
    maxGenerations: 1,
    gate,
    autoOnPromote: 'none',
    runDir: '/harness-ablation-cost-objective',
    storage: inMemoryCampaignStorage(),
    resumable: false,
  })
}

const statusOf = (result: Awaited<ReturnType<typeof loop>>, name: string) =>
  result.gateResult.contributingGates.find((check) => check.name === name)?.status

describe('cost per task in promotion', () => {
  it('holds a better candidate that costs more per task than the declared allowance', async () => {
    const result = await loop(
      defaultProductionGate({ holdoutScenarios: holdout, costPerTask: { maxIncreaseUsd: 0.001 } }),
      0.01,
    )
    expect(statusOf(result, 'heldout-significance')).toBe('pass')
    expect(statusOf(result, 'cost-per-task')).toBe('fail')
    expect(result.gateResult.decision).toBe('hold')
    expect(result.gateResult.reasons.join('\n')).toMatch(
      /cost per task: the candidate can cost more than 0\.001 USD per task/,
    )
  })

  it('holds when a held-out cost is unknown rather than reading it as zero', async () => {
    const result = await loop(
      defaultProductionGate({ holdoutScenarios: holdout, costPerTask: { maxIncreaseUsd: 0.001 } }),
      0,
      false,
    )
    expect(statusOf(result, 'cost-per-task')).toBe('not_evaluated')
    expect(result.gateResult.decision).toBe('hold')
    expect(result.gateResult.reasons.join('\n')).toMatch(
      /24 held-out cell\(s\) have no recorded cost; an unknown cost is not zero/,
    )
  })

  it('reports the reading without deciding when cost per task is not configured', async () => {
    const result = await loop(defaultProductionGate({ holdoutScenarios: holdout }), 0.01)
    const check = result.gateResult.contributingGates.find((c) => c.name === 'cost-per-task')
    expect(check?.status).toBe('not_evaluated')
    expect(check?.detail).toMatchObject({
      reason: 'costPerTask is not configured',
      reading: { n: 24, verdict: 'regressed' },
    })
    expect(result.gateResult.decision).toBe('ship')
  })

  it('ships a cheaper candidate on a cost objective with the quality floor held', async () => {
    const result = await loop(
      paretoSignificanceGate({
        objectives: [
          { name: 'quality', source: { kind: 'composite' }, direction: 'maximize' },
          {
            name: 'cost',
            source: { kind: 'cost' },
            direction: 'minimize',
            floorTolerance: 0.001,
          },
        ],
      }),
      -0.004,
    )
    const cost = result.gateResult.contributingGates.find((c) => c.name === 'objective:cost')
    expect(cost?.status).toBe('pass')
    expect(cost?.detail).toMatchObject({ verdict: 'improved', n: 24 })
    expect(result.gateResult.decision).toBe('ship')
  })
})

// ── The other removal surfaces ────────────────────────────────────────

describe('removal across the package', () => {
  it('lets runSkillEval decide a removal where the stripped arm already passes', async () => {
    const cases = Array.from({ length: 40 }, (_, i) => ({ id: `case-${i}` }))
    const index = (id: string) => Number(id.slice('case-'.length))
    const options = {
      unit: { name: 'verification-ritual', text: 'Re-read everything you produced twice.' },
      cases,
      run: async (testCase: { id: string }, arm: { arm: string }) => ({
        answer: `answer ${testCase.id}`,
        pass: true,
        trace: {
          toolCalls: arm.arm === 'with' ? 6 : 4,
          toolErrors: 0,
          wallMs: 1000,
          costUsd:
            arm.arm === 'with'
              ? 0.01 + 0.001 * (index(testCase.id) % 5)
              : 0.006 + 0.0005 * (index(testCase.id) % 7),
        },
      }),
      judge: async () => 'tie' as const,
      seed: 3,
    }

    // Asked whether the unit helps, a suite the stripped arm passes cannot tell.
    const helps = await runSkillEval(options)
    expect(helps.arms).toEqual(['without'])
    expect(helps.decision).toBe('inconclusive')
    expect(helps.removal).toBeNull()

    // Asked whether it can go, that suite is the evidence: the pass rate holds and cost drops.
    const removal = await runSkillEval({ ...options, removal: { margin: 0.15 } })
    expect(removal.arms).toEqual(['without', 'with'])
    expect(removal.removal?.verdict).toBe('remove')
    expect(removal.removal?.n).toBe(40)
    expect(removal.removal?.cost.cheaper).toBe(true)
    expect(removal.decision).toBe('cut')
    expect(removal.rule[0]).toMatch(/^Removal:/)
  })

  it('removes a prompt-profile section or a whole zone, and refuses fixed scaffolding', () => {
    const base = promptProfile.prodProfile(promptProfile.baselineProfileFromRole('generalist'), [
      { id: 'tone', title: 'Tone', body: 'Be brief.', evolvable: true },
      { id: 'policy', title: 'Policy', body: 'Never share customer data.', evolvable: false },
    ])
    const withoutTone = promptProfile.removeProfileSection(base, 'tone')
    expect(promptProfile.renderProfile(withoutTone)).not.toContain('### Tone')
    expect(promptProfile.renderProfile(withoutTone)).toContain('### Policy')
    expect(() => promptProfile.removeProfileSection(base, 'policy')).toThrow(/not evolvable/)

    const withoutSkills = promptProfile.removeProfileZone(base, 'skills')
    const rendered = promptProfile.renderProfile(withoutSkills)
    expect(rendered).not.toContain('## Skills')
    expect(rendered).toContain('## Environment')
    expect(rendered).toContain('## Domain guidance')
    expect(promptProfile.renderProfile(base)).toContain('## Skills')
    expect(() => promptProfile.removeProfileZone(withoutSkills, 'skills')).toThrow(
      /already removed/,
    )
  })

  it('offers deletion before addition and no emphasis booster in the default mutation primitives', () => {
    const prompt = buildReflectionPrompt({
      target: 'analyst-prompt',
      parentPayload: {},
      topTrials: [],
      bottomTrials: [],
      childCount: 1,
    })
    const primitives = prompt
      .slice(prompt.indexOf('## Allowed mutation primitives'), prompt.indexOf('## Output schema'))
      .split('\n')
      .filter((line) => line.startsWith('- '))
    expect(primitives[0]).toMatch(/^- Delete /)
    expect(primitives.some((line) => /"must"|MUST|\bnever\b/i.test(line))).toBe(false)
    expect(primitives.findIndex((line) => line.startsWith('- Add '))).toBeGreaterThan(
      primitives.findIndex((line) => line.startsWith('- Shorten ')),
    )
  })
})
