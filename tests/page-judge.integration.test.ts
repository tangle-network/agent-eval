import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { pageJudgeReport } from '../src/page-judge'

const recorded = fileURLToPath(new URL('./_fixtures/page-judge', import.meta.url))
const skeptic = 'replies/what-is-tangle/skeptic@claude-opus-5-6.json'

/** The recorded run with one of its files changed. */
function changed<T>(file: string, change: (value: T) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'page-judge-'))
  try {
    cpSync(recorded, dir, { recursive: true })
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
