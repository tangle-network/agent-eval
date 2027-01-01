import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { pageJudgeReport } from '../src/page-judge'

const recorded = fileURLToPath(new URL('./_fixtures/page-judge', import.meta.url))
const rubric = fileURLToPath(new URL('./_fixtures/page-judge-rubric', import.meta.url))
const skeptic = 'replies/what-is-tangle/skeptic@claude-opus-5-6.json'

/** The recorded run with one of its files changed. */
function changed<T>(file: string, change: (value: T) => void, from = recorded) {
  const dir = mkdtempSync(join(tmpdir(), 'page-judge-'))
  try {
    cpSync(from, dir, { recursive: true })
    const value = JSON.parse(readFileSync(join(dir, file), 'utf8'))
    change(value)
    writeFileSync(join(dir, file), JSON.stringify(value))
    return pageJudgeReport(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

it('replays a recorded run to its verdict, and refuses what it must', () => {
  const { rows, ...report } = pageJudgeReport(recorded)
  expect(report).toEqual(JSON.parse(readFileSync(join(recorded, 'report.json'), 'utf8')))

  // Readers who match the owner on this kind of page no better than a coin name no winner; proven readers do.
  expect(report.pages[0]!.verdicts[0]!.verdict).toBe('cannot tell')
  const kinds = { 'website first screen': { agreed: 23, of: 25 } }
  const proven = changed<{ agreement: { kinds: object } }>('run.json', (run) => {
    run.agreement.kinds = kinds
  })
  expect(proven.pages[0]!.verdicts[0]!.verdict).toBe('better than today')

  type Reply = { contestants: Array<{ scores: Record<string, number | null> }> }
  const score = (r: typeof proven) =>
    Object.fromEntries(r.pages[0]!.ranking.map((c) => [c.contestant, c.score]))
  // A blank on a broken copy is a blank for that copy only.
  const blank = changed<Reply>(skeptic, (reply) => {
    const worst = [...reply.contestants].sort((a, b) => a.scores.craft! - b.scores.craft!)[0]!
    worst.scores.trust = null
  })
  for (const page of ['live', 'new', 'ref:company-a'])
    expect(score(blank)[page]).toBe(score(proven)[page])

  const flat = changed<Reply>(skeptic, (reply) => {
    for (const { scores } of reply.contestants) for (const d of Object.keys(scores)) scores[d] = 7
  })
  expect(flat.void.join()).toContain('plant:cut')
  expect(flat.pages[0]!.verdicts[0]!.verdict).toBe('void')
})

it('says what is weak in a recorded run, and lets no line count on which a reader missed the fault', () => {
  const { rows, ...report } = pageJudgeReport(rubric)
  expect(report).toEqual(JSON.parse(readFileSync(join(rubric, 'report.json'), 'utf8')))
  const unproven = (r: typeof report, name: string) =>
    r.pages[0]!.dimensions!.find((d) => d.name === name)!.unproven

  // The owner's reader scores the page without any order in its text as high as the original.
  type Reply = { contestants: Array<{ scores: Record<string, number> }> }
  const fooled = changed<Reply>(
    'replies/work-in-progress/owner@claude-opus-5-6.json',
    ({ contestants }) => {
      for (const { scores } of contestants) scores.leads = 7
    },
    rubric,
  )
  expect(unproven(fooled, 'leads')).toEqual(['owner@claude-opus-5-6'])
  expect(unproven(fooled, 'words')).toEqual([])
  const live = fooled.pages[0]!.ranking.find((c) => c.contestant === 'live')!
  expect(live.score).toBe(live.by.words)

  // What a program measured belongs to the run: nobody changes it afterwards.
  const measured = (run: { pages: Record<string, { facts: Record<string, object> }> }) => {
    Object.assign(run.pages['work-in-progress']!.facts.live!, { cut_texts: 0 })
  }
  expect(() => changed('run.json', measured, rubric)).toThrow('does not match its ruler')
})
