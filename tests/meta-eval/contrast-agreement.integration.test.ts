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
  expect(left).toMatchObject({
    decisive: 12,
    agreed: 12,
    sameBothOrders: 1,
    choseFirst: { judge: 0.5 },
  })
  expect(left.brier).toBeCloseTo(0.01)
  const first = await measure('first', async () => ({ pick: 'A', pA: 1 }))
  expect(first).toMatchObject({
    decisive: 12,
    agreed: 6,
    sameBothOrders: 0,
    choseFirst: { judge: 1 },
  })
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
    choseFirst: { judge: null, people: 3 / 5 },
    answered: { answered: 0, of: 7 },
  })
})

it('tells apart judges that name a poor pair, stay unsure or take a side anyway', () => {
  const people = answers('synthetic-1', ['tie', 'both', 'neither'])
  const said = (readings: Parameters<typeof contrastAgreement<string>>[0]['readings']) =>
    contrastAgreement({ contrasts: people, readings }).said
  const none = { side: 0, tie: 0, both: 0, neither: 0, unsure: 0, unread: 0 }
  const table = (tie: object, both: object, neither: object) => ({
    side: none,
    tie: { ...none, ...tie },
    both: { ...none, ...both },
    neither: { ...none, ...neither },
    unsure: none,
  })
  expect(said(read(['tie', 'both', 'neither']))).toEqual(
    table({ tie: 1 }, { both: 1 }, { neither: 1 }),
  )
  expect(said(read(['unsure', 'unsure', 'unsure']))).toEqual(
    table({ unsure: 1 }, { unsure: 1 }, { unsure: 1 }),
  )
  expect(said(read(['A', 'B', 'A']))).toEqual(table({ side: 1 }, { side: 1 }, { side: 1 }))
  // One pair read in two ways, one in one order only, and one not at all.
  const [first, second] = read(['A', 'both'])
  expect(
    said([
      { ...first!, reading: { asShown: { pick: 'A' }, swapped: { pick: 'neither' } } },
      { ...second!, reading: { asShown: { pick: 'both' } } },
    ]),
  ).toEqual(table({ side: 0.5, neither: 0.5 }, { both: 1 }, { unread: 1 }))
})

it('counts what a judge said in both orders, not only where it took a side', () => {
  const result = contrastAgreement({
    contrasts: answers('synthetic-1', ['A', 'A', 'A', 'A']),
    readings: [0, 1, 2, 3].map((index) => ({
      contrastId: `pair-${index}`,
      reader: 'judge',
      shownAsA: `left ${index}`,
      reading: { asShown: { pick: 'A', pA: 0.9 }, swapped: { pick: 'tie' } },
    })),
  })
  expect(result).toMatchObject({ decisive: 4, agreed: 2, accuracy: { estimate: 0.5 } })
  // 0.9 in one order and the even odds of a tie in the other.
  expect(result.brier).toBeCloseTo((0.01 + 0.25) / 2)
})

it('shows a side habit people share, and an interval on how far they agree', () => {
  const picks: ContrastPick[] = ['A', 'A', 'A', 'A', 'A', 'A']
  const people = [...answers('synthetic-1', picks), ...answers('__proto__', picks)]
  // The first two pairs again with the sides exchanged: one side by habit, then a tie.
  const again = answers('synthetic-1', ['A', 'tie']).map((contrast) => ({
    ...contrast,
    id: `again-${contrast.id}`,
    A: contrast.B,
    B: contrast.A,
  }))
  const result = contrastAgreement({ contrasts: [...people, ...again], readings: [] })
  expect(result).toMatchObject({
    betweenPeople: { estimate: 1, high: 1, families: 6, ballots: 6, readers: 2 },
    choseFirst: { judge: null, people: 1 },
    withinPerson: { estimate: 0, ballots: 2 },
  })
  expect(result.betweenPeople!.low).toBeLessThan(0.7)
  expect(Object.keys(result.byReader)).toEqual(['synthetic-1', '__proto__'])
})

it('compares three people by couples and one judge at a time', () => {
  const contrasts = [
    ...answers('synthetic-1', ['A', 'A']),
    ...answers('synthetic-2', ['A', 'B']),
    ...answers('synthetic-3', ['B', 'tie']),
  ]
  // The first pair has one agreeing couple of three, the second none of one.
  expect(contrastAgreement({ contrasts, readings: [] }).betweenPeople).toMatchObject({
    estimate: 1 / 6,
    families: 2,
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
