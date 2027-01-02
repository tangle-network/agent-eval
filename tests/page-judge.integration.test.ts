import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { expect, it, onTestFinished, vi } from 'vitest'
import { pageJudgeReport, runPageJudgeCommand } from '../src/page-judge'
import { rubricNamed, scoreOf } from '../src/page-judge-rubric'

const recorded = fileURLToPath(new URL('./_fixtures/page-judge', import.meta.url))
const rubric = fileURLToPath(new URL('./_fixtures/page-judge-rubric', import.meta.url))
const app = new URL('./_fixtures/page-judge-app.html', import.meta.url).href
const skeptic = 'replies/what-is-tangle/skeptic@claude-opus-5-6.json'

/** What the command prints. */
async function printed(...argv: string[]) {
  const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  try {
    await runPageJudgeCommand(argv)
    return write.mock.calls.map(([text]) => String(text)).join('')
  } finally {
    write.mockRestore()
  }
}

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

it('calls pages by letters that say nothing, and shows what stands on a picture that scored low', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'page-judge-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  cpSync(rubric, dir, { recursive: true })
  const run = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'))
  writeFileSync(join(dir, 'run.json'), JSON.stringify({ ...run, letters: true }))
  const replies = join(dir, 'replies', 'work-in-progress')
  rmSync(replies, { recursive: true })
  mkdirSync(replies)
  // Each picture holds the name of its page, which no reader gets to see.
  const pictures = join(dir, 'pictures', 'work-in-progress')
  mkdirSync(pictures, { recursive: true })
  const leads = { live: 3, 'ref-company-a': 8, 'plant-talk': 7, 'plant-flat': 1 }
  for (const name of Object.keys(leads))
    for (const sheet of ['first', 'whole', 'phone'])
      writeFileSync(join(pictures, `${name}-${sheet}.jpg`), name)

  // A program has measured this run, and still nobody has read it.
  const packets = /The packets are in (\S+),/.exec(await printed(dir))![1]!
  onTestFinished(() => rmSync(packets, { recursive: true, force: true }))
  const orders = new Set<string>()
  for (const reader of Object.keys(run.rubrics.work.readers)) {
    const packet = join(packets, 'work-in-progress', reader)
    expect(readFileSync(join(packet, 'prompt.md'), 'utf8')).toContain('<letter>-first.jpg')
    const firsts = readdirSync(packet).filter((file) => file.endsWith('-first.jpg'))
    expect(firsts.every((file) => /^[A-Z]-first\.jpg$/.test(file))).toBe(true)
    const shown = firsts.map(
      (file) => [file[0]!, readFileSync(join(packet, file), 'utf8')] as const,
    )
    orders.add(JSON.stringify(shown))
    const contestants = shown.map(([page, name]) => ({
      page,
      scores: {
        leads: { score: leads[name as keyof typeof leads], spot: `the title of ${name}` },
        words: name === 'plant-talk' ? 1 : 7,
      },
    }))
    writeFileSync(join(replies, `${reader}@synthetic.json`), JSON.stringify({ contestants }))
  }
  expect(orders.size).toBe(4)

  const [page] = pageJudgeReport(dir).pages
  const line = page!.dimensions!.find((d) => d.name === 'leads')!
  expect(line.scores).toEqual({ live: 3, 'ref:company-a': 8, broken: 1 })
  expect(line.spots!.live).toHaveLength(4)
  expect(await printed(dir)).toContain('- leads: the title of live (')
})

it('scores a good page high on the lines a program reads in it, and low once each is broken', async () => {
  const { faults, ...scripts } = JSON.parse(await printed('--scripts'))
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const look = async (fault?: string) => {
    const facts = {}
    for (const [width, height, ...parts] of [
      [1288, 755, 'measure', 'keys'],
      [390, 844, 'targets'],
    ] as const) {
      const page = await browser.newPage({ viewport: { width, height } })
      await page.goto(app)
      if (fault) await page.evaluate(faults[fault].after)
      await page.keyboard.press('Tab')
      for (const part of parts) Object.assign(facts, await page.evaluate(scripts[part]))
      await page.close()
    }
    return facts
  }
  const { dimensions } = rubricNamed('app')!
  const lines = [
    'raw_marks',
    'body_size',
    'grey_steps',
    'icon_sizes',
    'width_used',
    'screen_fills',
    'contrast',
    'keys',
    'targets',
  ]
  const score = (facts: object) =>
    Object.fromEntries(lines.map((name) => [name, scoreOf(dimensions[name]!, facts)]))
  for (const [name, good] of Object.entries(score(await look()))) {
    expect(good, `${name} on the good page`).toBeGreaterThanOrEqual(8)
    const { broken } = dimensions[name]!
    expect(score(await look(broken))[name], `${name} with ${broken}`).toBeLessThan(5)
  }
})
