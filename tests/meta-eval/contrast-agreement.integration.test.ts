import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { runCampaign } from '../../src/campaign'
import {
  type Contrast,
  type ContrastPick,
  type ContrastReader,
  contrastAgreement,
  contrastCases,
  invariantContrast,
  readBothOrders,
} from '../../src/meta-eval'

/** Synthetic answers. No person gave them. */
const answers = (person: string, picks: readonly ContrastPick[]): Contrast<string>[] =>
  picks.map((outcome, index) => ({
    id: `pair-${index}`,
    question: 'Which is better?',
    family: `brief-${index}`,
    A: `left ${index}`,
    B: `right ${index}`,
    outcome,
    authority: { kind: 'human', id: person },
    observedAt: '2026-12-01T00:00:00.000Z',
  }))
const read = (picks: readonly ContrastPick[], reader = 'judge') =>
  picks.map((pick, index) => ({
    contrastId: `pair-${index}`,
    reader,
    shownAsA: `left ${index}`,
    reading: { asShown: { pick }, swapped: { pick } },
  }))

it('scores readings a campaign made, whose sides were drawn again', async () => {
  const runDir = mkdtempSync(join(tmpdir(), 'agreement-'))
  onTestFinished(() => rmSync(runDir, { recursive: true, force: true }))
  const contrasts = answers('synthetic-person', Array(12).fill('A'))
  const { scenarios, judge } = contrastCases(contrasts, { seed: 'draw' })
  expect(new Set(scenarios.map(({ A }) => A.split(' ')[0]))).toEqual(new Set(['left', 'right']))
  const measure = async (name: string, reader: ContrastReader<string>) => {
    const { cells } = await runCampaign({
      runDir: join(runDir, name),
      scenarios,
      judges: [judge],
      dispatchRef: name,
      dispatch: (scenario, ctx) => readBothOrders(reader, scenario, ctx),
      expectUsage: 'off',
    })
    const shown = new Map(scenarios.map((scenario) => [scenario.id, scenario.A]))
    return contrastAgreement({
      contrasts,
      readings: cells.map(({ scenarioId, artifact }) => ({
        contrastId: scenarioId,
        reader: name,
        shownAsA: shown.get(scenarioId)!,
        reading: artifact!,
      })),
    })
  }
  const left = await measure('knows', async ({ A }) =>
    A.startsWith('left') ? { pick: 'A', pA: 0.9 } : { pick: 'B', pA: 0.1 },
  )
  expect(left).toMatchObject({ decisive: 12, agreed: 12, sameBothOrders: 1, choseFirst: 0.5 })
  expect(left.brier).toBeCloseTo(0.01)
  const first = await measure('first', async () => ({ pick: 'A', pA: 1 }))
  expect(first).toMatchObject({ decisive: 12, agreed: 6, sameBothOrders: 0, choseFirst: 1 })
})

it('does not turn few, missing or constructed answers into certainty', () => {
  const people = answers('synthetic-1', ['A', 'A', 'B', 'A', 'B', 'tie', 'neither'])
  const agreed = contrastAgreement({
    contrasts: people,
    readings: read(['A', 'A', 'B', 'A', 'B', 'A']),
  })
  // Five of five. Resampling them alone would report a range of no width.
  expect(agreed.accuracy).toMatchObject({ estimate: 1, high: 1, families: 5 })
  expect(agreed.accuracy!.low).toBeLessThan(0.6)
  expect(agreed.answered).toEqual({ answered: 6, of: 7 })
  expect(agreed).toMatchObject({ betweenPeople: null, withinPerson: null, brier: null })

  const constructed = invariantContrast({
    id: 'same-work',
    family: 'same-work',
    question: 'Which is better?',
    work: 'text',
    vary: (work) => `${work} `,
    observedAt: '2026-12-01T00:00:00.000Z',
  })
  const control = {
    contrastId: 'same-work',
    reader: 'judge',
    shownAsA: 'text',
    reading: { asShown: { pick: 'tie' as const } },
  }
  expect(
    contrastAgreement({ contrasts: [...people, constructed], readings: [...read(['A']), control] }),
  ).toMatchObject({ decisive: 1, answered: { answered: 1, of: 7 } })
  expect(contrastAgreement({ contrasts: people, readings: [] })).toMatchObject({
    decisive: 0,
    accuracy: null,
    choseFirst: null,
    answered: { answered: 0, of: 7 },
  })
})

it('compares three people by couples and one judge at a time', () => {
  const contrasts = [
    ...answers('synthetic-1', ['A', 'A']),
    ...answers('synthetic-2', ['A', 'B']),
    ...answers('synthetic-3', ['B', 'tie']),
  ]
  // The first pair has one agreeing couple of three, the second none of one.
  expect(contrastAgreement({ contrasts, readings: [] }).betweenPeople).toEqual({
    estimate: 1 / 6,
    ballots: 2,
    readers: 3,
  })
  expect(() =>
    contrastAgreement({ contrasts, readings: [...read(['A'], 'one'), ...read(['A'], 'two')] }),
  ).toThrow(/one judge at a time/)
  expect(() =>
    contrastAgreement({ contrasts, readings: [{ ...read(['A'])[0]!, shownAsA: 'another work' }] }),
  ).toThrow(/does not hold/)
  const checked = { ...contrasts[0]!, authority: { kind: 'checker' as const, id: 'tests' } }
  expect(() => contrastAgreement({ contrasts: [checked], readings: [] })).toThrow(/not a person/)
})
