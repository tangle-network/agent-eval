import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { pageJudgeReport } from '../src/page-judge'

const recorded = fileURLToPath(new URL('./_fixtures/page-judge', import.meta.url))

it('replays a recorded run to its verdict, and voids it when a broken copy scores as well as its original', () => {
  const { rows, ...report } = pageJudgeReport(recorded)
  expect(report).toEqual(JSON.parse(readFileSync(join(recorded, 'report.json'), 'utf8')))
  expect(report.pages[0]!.verdicts[0]!.verdict).toBe('better than today')

  const dir = mkdtempSync(join(tmpdir(), 'page-judge-'))
  try {
    cpSync(recorded, dir, { recursive: true })
    const file = join(dir, 'replies/what-is-tangle/skeptic@claude-opus-5-6.json')
    const reply = JSON.parse(readFileSync(file, 'utf8'))
    for (const contestant of reply.contestants)
      for (const dimension of Object.keys(contestant.scores)) contestant.scores[dimension] = 7
    writeFileSync(file, JSON.stringify(reply))
    const changed = pageJudgeReport(dir)
    expect(changed.void.join()).toContain('plant:cut')
    expect(changed.pages[0]!.verdicts[0]!.verdict).toBe('void')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
