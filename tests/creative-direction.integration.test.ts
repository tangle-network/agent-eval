import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, it, onTestFinished } from 'vitest'

/** Keeps every prompt it was given and answers with a numbered piece of work. */
const MAKER = `
const { readdirSync, readFileSync, writeFileSync } = require('node:fs')
const folder = process.argv[2]
const number = String(readdirSync(folder).length).padStart(3, '0')
writeFileSync(folder + '/' + number, readFileSync(0, 'utf8'))
console.log('work-' + number)
`

it('tells the maker and the director all that was made and said before they answer', async () => {
  const root = mkdtempSync(join(tmpdir(), 'creative-direction-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const prompts = join(root, 'prompts')
  mkdirSync(prompts)
  const maker = join(root, 'maker.cjs')
  writeFileSync(maker, MAKER)
  await promisify(execFile)(
    process.execPath,
    ['--import', 'tsx', 'examples/creative-direction/index.ts', join(root, 'out')],
    { env: { ...process.env, MAKER_COMMAND: `"${process.execPath}" "${maker}" "${prompts}"` } },
  )

  const asked = readdirSync(prompts)
    .sort()
    .map((name) => ({ work: `work-${name}`, prompt: readFileSync(join(prompts, name), 'utf8') }))
  // Two arms may ask the same, so a prompt can have several answers.
  const made = (prompt: string) =>
    asked.filter((row) => row.prompt === prompt).map(({ work }) => work)
  const last = asked.filter(({ prompt }) => prompt.endsWith('\nFinish it.'))
  // Three briefs, five kinds of direction. Only one of them has a director.
  expect(last).toHaveLength(15)
  expect(last.filter(({ prompt }) => prompt.includes('\nDirector: '))).toHaveLength(3)

  for (const { prompt } of last) {
    const before = prompt.slice(0, prompt.lastIndexOf('\nFinish it.'))
    const [, concept] = /^Concept: (work-\d+)$/m.exec(before)!
    const [, draft] = /^Draft: (work-\d+)$/m.exec(before)!
    const brief = before.slice(0, before.indexOf('\nConcept: '))
    const untilDraft = before.slice(0, before.indexOf('\nDraft: '))
    expect(made(`${brief}\nState one concept.`)).toContain(concept)
    expect(made(`${untilDraft}\nMake it.`)).toContain(draft)
    const remarks = [...before.matchAll(/^Director: (work-\d+)$/gm)]
    expect(remarks).toHaveLength(prompt.includes('\nDirector: ') ? 2 : 0)
    for (const { 1: remark, index } of remarks) {
      const heard = before.slice(0, index - 1)
      expect(made(`You direct this piece.\n${heard}\nSay one thing.`)).toContain(remark)
    }
  }
}, 120_000)
