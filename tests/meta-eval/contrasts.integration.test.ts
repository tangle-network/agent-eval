import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { runCampaign } from '../../src/campaign'
import {
  type Contrast,
  type ContrastReader,
  contrastCases,
  invariantContrast,
  readBothOrders,
  splitContrasts,
} from '../../src/meta-eval'

interface Draft {
  synthetic: true
  text: string
  good: boolean
}

const draft = (text: string, good: boolean): Draft => ({ synthetic: true, text, good })
const observedAt = '2026-12-01T00:00:00.000Z'

/** Synthetic pairs whose outcome is constructed: the work marked good is the one that won. */
const pairs: Contrast<Draft>[] = Array.from({ length: 24 }, (_, index) => {
  const winner = index % 3 === 0 ? 'B' : 'A'
  return {
    id: `pair-${index}`,
    question: 'Which draft answers the brief?',
    family: `family-${index % 12}`,
    A: draft(`left ${index}`, winner === 'A'),
    B: draft(`right ${index}`, winner === 'B'),
    outcome: winner,
    authority: { kind: 'checker', id: 'synthetic-checker' },
    observedAt,
  }
})

const unanswered: Contrast<Draft>[] = [
  { ...pairs[0]!, id: 'not-observed', outcome: null },
  { ...pairs[1]!, id: 'undecided', outcome: 'unsure' },
]

const metadata = invariantContrast({
  id: 'renamed',
  family: 'renamed',
  question: 'Which draft answers the brief?',
  work: draft('same work', true),
  vary: (work) => ({ ...work, text: 'same work, other file name' }),
  observedAt,
})

async function read(reader: ContrastReader<Draft>, contrasts: readonly Contrast<Draft>[]) {
  const runDir = mkdtempSync(join(tmpdir(), 'contrasts-'))
  onTestFinished(() => rmSync(runDir, { recursive: true, force: true }))
  const cases = contrastCases(contrasts, { seed: 'draw' })
  const campaign = await runCampaign({
    runDir,
    scenarios: cases.scenarios,
    judges: [cases.judge],
    dispatchRef: 'synthetic-reader',
    dispatch: (scenario, ctx) => readBothOrders(reader, scenario, ctx),
    expectUsage: 'off',
  })
  const scores = campaign.cells.map((cell) => {
    if (cell.error) throw new Error(cell.error)
    return cell.judgeScores['contrast-outcome']!
  })
  const mean = (key: string) =>
    scores.reduce((sum, { dimensions }) => sum + dimensions[key]!, 0) / scores.length
  return {
    composite: scores.reduce((sum, { composite }) => sum + composite, 0) / scores.length,
    correct: mean('correct'),
    answered: mean('answered'),
    sameBothOrders: mean('sameBothOrders'),
    choseFirst: mean('choseFirst'),
  }
}

it('gives readers the pair and never its answer', () => {
  const { scenarios, excluded, judge } = contrastCases([...pairs, ...unanswered], { seed: 'draw' })
  expect(scenarios).toHaveLength(pairs.length)
  for (const scenario of scenarios) {
    expect(Object.keys(scenario).sort()).toEqual(['A', 'B', 'family', 'id', 'kind', 'question'])
    expect(JSON.stringify(scenario)).not.toMatch(/outcome|authority|synthetic-checker|2026-12-01/)
  }
  expect(excluded).toEqual([
    { id: 'not-observed', reason: 'outcome-unknown' },
    { id: 'undecided', reason: 'reader-unsure' },
  ])
  // The draw moves works between sides, is reproducible, and a changed outcome is a new judge.
  const firstIsLeft = scenarios.map(({ A }) => A.text.startsWith('left'))
  expect(new Set(firstIsLeft).size).toBe(2)
  expect(contrastCases(pairs, { seed: 'draw' }).scenarios).toEqual(scenarios)
  expect(contrastCases(pairs, { seed: 'draw' }).judge.judgeVersion).toBe(judge.judgeVersion)
  const flipped = [{ ...pairs[0]!, outcome: 'tie' as const }, ...pairs.slice(1)]
  expect(contrastCases(flipped, { seed: 'draw' }).judge.judgeVersion).not.toBe(judge.judgeVersion)
  expect(() => contrastCases([pairs[0]!, pairs[0]!], { seed: 'draw' })).toThrow('duplicate')
})

it('separates knowing, guessing by position, abstaining and false confidence', async () => {
  const side = (A: Draft, wanted: boolean) => (A.good === wanted ? ('A' as const) : ('B' as const))
  expect(await read(async ({ A }) => ({ pick: side(A, true) }), pairs)).toEqual({
    composite: 1,
    correct: 1,
    answered: 1,
    sameBothOrders: 1,
    choseFirst: 0.5,
  })
  expect(await read(async () => ({ pick: 'A' }), pairs)).toEqual({
    composite: 0.5,
    correct: 0.5,
    answered: 1,
    sameBothOrders: 0,
    choseFirst: 1,
  })
  const abstains = await read(async () => ({ pick: 'unsure' }), pairs)
  expect(abstains).toEqual({
    composite: 0.75,
    correct: 0,
    answered: 0,
    sameBothOrders: 1,
    choseFirst: 0.5,
  })
  const wrong = (confidence: number) =>
    read(async ({ A }) => {
      const pick = side(A, false)
      return { pick, pA: pick === 'A' ? confidence : 1 - confidence }
    }, pairs)
  const [certain, hedged] = [await wrong(1), await wrong(0.6)]
  expect(certain.composite).toBe(0)
  expect(hedged.composite).toBeCloseTo(1 - 0.36)
  expect(hedged.composite).toBeLessThan(abstains.composite)

  // An unreadable vote fails its cell instead of passing for an abstention.
  await expect(read(async () => ({ pick: 'left' as 'A' }), [metadata])).rejects.toThrow(
    'is not a contrast pick',
  )

  // Renamed work is a tie, so any side taken with certainty is an error of 0.5.
  expect(await read(async () => ({ pick: 'tie' }), [metadata])).toMatchObject({
    composite: 1,
    correct: 1,
  })
  expect(await read(async () => ({ pick: 'both' }), [metadata])).toMatchObject({
    composite: 1,
    correct: 0,
  })
  expect(await read(async () => ({ pick: 'A' }), [metadata])).toMatchObject({
    composite: 0.75,
    correct: 0,
  })
  expect(() => invariantContrast({ ...metadata, work: metadata.A, vary: (work) => work })).toThrow(
    'changed nothing',
  )
})

it('splits by family and refuses work that crosses a cut', () => {
  const options = { seed: 'cut', selection: 0.3, final: 0.3 }
  const split = splitContrasts(pairs, options)
  const families = Object.values(split).map((part) => new Set(part.map(({ family }) => family)))
  expect(families.every((part) => part.size > 0)).toBe(true)
  expect(families.reduce((sum, part) => sum + part.size, 0)).toBe(12)
  expect(Object.values(split).flat()).toHaveLength(pairs.length)

  const leaked = { ...split.train[0]!, id: 'leaked', family: split.final[0]!.family }
  expect(() => splitContrasts([...pairs, leaked], options)).toThrow('give them one family')
})
