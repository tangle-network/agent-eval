import { describe, expect, it } from 'vitest'
import { scoreUserStory, type UserStory } from '../src/campaign/presets/playback'
import type { CorrectnessChecker, ProducedState } from '../src/completion-verifier'

// The completion oracle through the story scorer, with a deterministic token-recall checker
// that, like the LLM checker, reads at most 8,000 characters per call and says so.

const WINDOW = 8_000
const words = (text: string) => new Set(text.toLowerCase().match(/[a-z]{3,}/g) ?? [])

function tokenRecallChecker(maxWindows?: number): CorrectnessChecker {
  const checker: CorrectnessChecker = async (requirement, content) => {
    const seen = words(content.slice(0, WINDOW))
    const wanted = [...words(requirement.title)]
    const missing = wanted.filter((word) => !seen.has(word))
    return missing.length === 0
      ? { correct: true, reason: 'every requirement term is present' }
      : { correct: false, reason: `missing ${missing.join(', ')}` }
  }
  checker.maxContentChars = WINDOW
  if (maxWindows !== undefined) checker.maxWindows = maxWindows
  return checker
}

const story = (requirements: UserStory['requirements']): UserStory => ({
  id: 'planning-pack',
  kind: 'user-story',
  title: 'The planning pack is delivered',
  steps: [{ action: 'ask for the planning pack' }],
  requirements,
})

const three: UserStory['requirements'] = [
  { reqId: 'pricing', title: 'Vendor pricing comparison' },
  { reqId: 'risks', title: 'Migration risk register' },
  { reqId: 'rollout', title: 'Rollout timeline milestones' },
]

const combined: ProducedState = {
  artifacts: [
    {
      kind: 'file',
      path: 'reports/planning.md',
      content: [
        '## Vendor pricing comparison',
        'Acme charges 120 per seat a year and Globex 95; the comparison favours Globex at our size.',
        '## Migration risk register',
        'Risk one: data loss during the export. Risk two: downtime past the change window.',
        '## Rollout timeline milestones',
        'Pilot on 3 March, half the teams by 1 April, every team by 1 May: three milestones.',
      ].join('\n'),
    },
  ],
  proposals: [],
  toolCalls: [],
}

const filler = (length: number) =>
  'routine background notes. '.repeat(length / 26 + 1).slice(0, length)
const longPlan: ProducedState = {
  artifacts: [
    {
      kind: 'file',
      path: 'reports/capacity-plan.md',
      content: `${filler(8_200)}\n## Capacity plan for peak load\nThe peak load is 4,000 requests a second; capacity is planned at 6,000.\n${filler(3_700)}`,
    },
  ],
  proposals: [],
  toolCalls: [],
}
const capacity: UserStory['requirements'] = [
  { reqId: 'capacity', title: 'Capacity plan for peak load' },
]

describe('the completion oracle on what the agent produced', () => {
  it('lets one combined report satisfy three requirements, and says so', async () => {
    const verdict = await scoreUserStory(story(three), combined, tokenRecallChecker())
    expect(verdict.requirements.map((r) => r.satisfied)).toEqual([true, true, true])
    expect(verdict.completionRate).toBe(1)
    expect(verdict.fullyComplete).toBe(true)
    expect(verdict.requirements[0]!.evidence.join('\n')).toMatch(
      /the same item also satisfies (risks, rollout|rollout, risks)/,
    )
  })

  it('gives a distinct-deliverable requirement an item of its own', async () => {
    const distinct = three.map((r) =>
      r.reqId === 'rollout' ? r : { ...r, distinctDeliverable: true },
    )
    const verdict = await scoreUserStory(story(distinct), combined, tokenRecallChecker())
    const satisfied = verdict.requirements.filter((r) => r.satisfied).map((r) => r.reqId)
    expect(satisfied).toHaveLength(1)
    expect(verdict.completionRate).toBeCloseTo(1 / 3, 10)
  })

  it('lets one tool call, which has no content to check, satisfy only one requirement', async () => {
    const verdict = await scoreUserStory(
      story([
        { reqId: 'invoice', title: 'Send invoice email' },
        { reqId: 'welcome', title: 'Send welcome email' },
      ]),
      { artifacts: [], proposals: [], toolCalls: ['send_email'] },
      tokenRecallChecker(),
    )
    expect(verdict.requirements.filter((r) => r.satisfied)).toHaveLength(1)
  })

  it('gives a distinct requirement its only match even when a shared one scored that item higher', async () => {
    const pad = ' with the supporting figures and the reasoning behind them.'
    const state: ProducedState = {
      artifacts: [
        { kind: 'file', path: 'reports/x.md', content: `alpha beta gamma delta report${pad}` },
        { kind: 'file', path: 'notes/y.md', content: `alpha beta notes${pad}` },
      ],
      proposals: [],
      toolCalls: [],
    }
    const verdict = await scoreUserStory(
      story([
        { reqId: 'shared', title: 'Alpha Beta Gamma' },
        { reqId: 'distinct', title: 'Gamma Delta', distinctDeliverable: true },
      ]),
      state,
      async () => ({ correct: true, reason: 'fulfils it' }),
    )
    expect(verdict.requirements.map((r) => r.satisfied)).toEqual([true, true])
    expect(verdict.requirements[1]!.evidence[0]).toMatch(/reports\/x\.md/)
    expect(verdict.requirements[0]!.evidence[0]).toMatch(/notes\/y\.md/)
  })

  it('reads all of a padded artifact by default and fails it, never leaving it unmeasured', async () => {
    const padded: ProducedState = {
      artifacts: [{ kind: 'file', path: 'reports/capacity-plan.md', content: filler(60_000) }],
      proposals: [],
      toolCalls: [],
    }
    const verdict = await scoreUserStory(story(capacity), padded, tokenRecallChecker())
    const [row] = verdict.requirements
    expect(row!.unmeasured).toBeUndefined()
    expect(row!.correct).toBe(false)
    expect(row!.evidence.join('\n')).toMatch(/no single window of 9 fulfilled it/)
  })

  it('judges a 12,000-character artifact in windows and finds the section after character 8,000', async () => {
    const content = longPlan.artifacts[0]!.content!
    expect(content.length).toBeGreaterThan(12_000)
    expect(content.indexOf('Capacity plan for peak load')).toBeGreaterThan(8_000)
    const verdict = await scoreUserStory(story(capacity), longPlan, tokenRecallChecker())
    const [row] = verdict.requirements
    expect(row!.structurallyPresent).toBe(true)
    expect(row!.correct).not.toBe(false)
    expect(row!.correct).toBe(true)
    expect(row!.satisfied).toBe(true)
    expect(row!.evidence.join('\n')).toMatch(/window 2 of 2 \(chars 7000-\d+ of \d+\)/)
  })

  it('leaves a requirement unmeasured, never failed, when the windows run out before the content', async () => {
    // A second requirement the first window does fulfil keeps the verdict measurable.
    const notes = { reqId: 'notes', title: 'Routine background notes' }
    const verdict = await scoreUserStory(
      story([...capacity, notes]),
      longPlan,
      tokenRecallChecker(1),
    )
    const [row, measured] = verdict.requirements
    expect(row!.correct).toBeNull()
    expect(row!.unmeasured).toBe(true)
    expect(row!.unmeasuredReason).toMatch(/^content-truncated: 1 of 2 windows judged/)
    expect(measured!.satisfied).toBe(true)
    expect(verdict.unmeasuredCount).toBe(1)
    expect(verdict.completionRate).toBe(1)
    expect(verdict.fullyComplete).toBe(false)
  })
})
