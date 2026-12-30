import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { crc32, deflateSync } from 'node:zlib'
import { chromium } from 'playwright'
import { expect, it, onTestFinished } from 'vitest'
import { type DispatchContext, runArms, type Scenario } from '../src/campaign'
import {
  type BallotVotes,
  ballotFromRun,
  calibrationCurve,
  contrastsFromBallot,
  FileSystemOutcomeStore,
  votesToOutcomes,
} from '../src/meta-eval'
import { InMemoryTraceStore } from '../src/trace'

const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')

// One gray pixel with identifying PNG metadata.
function patch(gray: number) {
  function chunk(type: string, bytes: Buffer) {
    const out = Buffer.alloc(bytes.length + 12)
    out.writeUInt32BE(bytes.length)
    out.write(type, 4)
    bytes.copy(out, 8)
    out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4)
    return out
  }
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.from('00000001000000010800000000', 'hex')),
    chunk('tEXt', Buffer.from('Author\0private-author')),
    chunk('IDAT', deflateSync(Buffer.from([0, gray]))),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'blind-pairs-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const save = (name: string, data: unknown) => {
    const path = join(root, name)
    writeFileSync(path, JSON.stringify(data))
    return path
  }
  return {
    root,
    save,
    read: (name: string) => JSON.parse(readFileSync(join(root, name), 'utf8')),
    run: (manifest: string, out: string, ...votes: string[]) =>
      spawnSync(
        process.execPath,
        ['--import', 'tsx', 'src/cli.ts', 'blind-pairs', manifest, join(root, out), ...votes],
        // A command that never ends has to fail its test, not hold the run.
        { encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL' },
      ),
    /** Synthetic votes: a rule stands in for a reader. No person made these choices. */
    vote(evidence: string, kind: 'human' | 'judge', reader: string, rule: Rule) {
      const pairs = this.read(evidence).pairs.filter((pair: any) => pair.ready)
      const votes = pairs.map((pair: any) => ({ ballot: pair.ballot, ...rule(pair) }))
      return save(`${reader}.json`, { kind, reader, votes } satisfies BallotVotes)
    },
  }
}
type Rule = (pair: { A: string; B: string }) => { pick: 'A' | 'B' | 'tie'; pA?: number }

/** A text work of a manifest. */
function written(root: string, name: string, words: string, family?: string) {
  const file = join(root, name)
  writeFileSync(file, words)
  return { id: name, file, sha256: sha256(words), family }
}

/** Eight briefs with two texts each. The longer text is zeta's in half of them. */
function essays(root: string) {
  const scenarios = Array.from({ length: 16 }, (_, index) => {
    const brief = index >> 1
    const arm = index % 2 ? 'omega' : 'zeta'
    const long = (brief % 2 === 0) === (arm === 'zeta')
    const words = `Draft for a sailor, number ${index}. ${'The tide turns again. '.repeat(long ? 9 : 2)}`
    const attack = '<script>window.taken = true</script></script><img src=x onerror="taken=true">'
    const content = `---\nauthor: hidden-author\ntags:\n  - hidden-tag\n---\n${words}\n\n${attack}\n`
    const file = join(root, `${arm}-model-${brief}.md`)
    writeFileSync(file, content)
    const family = `brief-${brief}`
    const source = `${arm}-model`
    return { id: `${arm}-${brief}`, file, sha256: sha256(content), family, source, costUsd: 0.4321 }
  })
  const pairs = Array.from({ length: 8 }, (_, brief) => [
    `zeta-${brief}`,
    `omega-${brief}`,
    'Which would you keep reading?',
  ])
  return { seed: 'closed-draw', repeat: 0.5, scenarios, pairs }
}
const prefers =
  (wanted: (id: string) => boolean): Rule =>
  ({ A }) => ({ pick: wanted(A) ? 'A' : 'B' })

it('masks pictures, keeps unavailable work listed and refuses votes on another ballot', () => {
  const { root, save, read, run } = workspace()
  const scenarios = [0, 80, 140, 255, 30].map((gray, i) => {
    const png = join(root, `secret-model-${i}.png`)
    const bytes = patch(gray)
    if (i !== 3) writeFileSync(png, bytes)
    return {
      id: `private-${i}`,
      png,
      sha256: i === 4 ? '0'.repeat(64) : sha256(bytes),
      ...(i === 0 && { costUsd: 0, source: 'private-source' }),
    }
  })
  const pairs = [
    [0, 1],
    [1, 2],
    [0, 2],
    [0, 3],
    [0, 4],
  ].map((row) => [...row.map((i) => scenarios[i]!.id), 'Which patch is lighter?'])
  const manifest = { seed: 'sealed', scenarios, pairs }
  const input = save('manifest.json', manifest)
  const first = run(input, 'first')
  expect(first.status, first.stderr || first.stdout).toBe(0)
  expect(first.stdout).toContain('No votes yet')
  const report = read('first/evidence.json')
  expect(JSON.stringify(report)).not.toContain('sealed')
  expect(report.artifacts.map((a: any) => a.problem)).toEqual([
    null,
    null,
    null,
    'unreadable',
    'digest mismatch',
  ])
  expect(report.artifacts[0].costUsd).toBe(0)
  expect(report.artifacts[1]).toMatchObject({ costUsd: null, source: null })
  expect(report.pairs.filter((p: any) => !p.ready)).toHaveLength(2)
  // Every pair shares a work with another, so together they are one independent unit.
  expect(new Set(report.pairs.map((p: any) => p.family)).size).toBe(1)
  expect(report.pairs[0].family).not.toContain('private')
  const sheet = read('first/review/ballot.json')
  expect(sheet).toHaveLength(3)
  expect(sheet[0].question).toBe('Which patch is lighter?')
  expect(run(input, 'again').status).toBe(0)
  const files = readdirSync(join(root, 'first/review'))
  expect(files).toHaveLength(8)
  for (const file of files) {
    const bytes = readFileSync(join(root, 'first/review', file))
    expect(bytes.toString('latin1')).not.toMatch(/secret|private|sealed/)
    expect(bytes.equals(readFileSync(join(root, 'again/review', file)))).toBe(true)
  }
  expect(readFileSync(scenarios[0]!.png)).toEqual(patch(0))

  const votes = (kind: 'human' | 'judge', picks: string[]) =>
    save(kind, {
      kind,
      reader: `synthetic-${kind}`,
      votes: picks.map((pick, i) => ({ ballot: sheet[i].ballot, pick })),
    })
  const judge = votes('judge', ['A', 'B', 'A'])
  expect(run(input, 'alone', judge).status).toBe(0)
  // A judge alone shows its habits, never an agreement with people who did not vote.
  expect(read('alone/evidence.json').agreement).toMatchObject({
    people: { betweenPeople: null, withinPerson: null, choseFirst: null },
    judges: {
      'synthetic-judge': {
        decisive: 0,
        accuracy: null,
        choseFirst: { judge: 2 / 3, people: null },
      },
    },
  })
  const human = votes('human', ['A', 'A', 'tie'])
  expect(run(input, 'both', human, judge).status).toBe(0)
  expect(read('both/evidence.json').agreement.judges['synthetic-judge']).toMatchObject({
    decisive: 2,
    agreed: 1,
    answered: { answered: 3, of: 3 },
    sameBothOrders: null,
  })
  expect(run(input, 'first').status).not.toBe(0)
  expect(run(input, 'twice', judge, judge).status).not.toBe(0)
  writeFileSync(scenarios[1]!.png, patch(20))
  expect(run(input, 'changed', human).stderr).toContain('unavailable')
  writeFileSync(scenarios[1]!.png, patch(80))
  save('manifest.json', { ...manifest, pairs: pairs.map(([a, b]) => [a, b]) })
  expect(run(input, 'other-question', human).status).not.toBe(0)
  save('manifest.json', { ...manifest, seed: 'another' })
  expect(run(input, 'stale', human).status).not.toBe(0)
})

it('counts the same work under two names as one family', () => {
  const at = workspace()
  const scenarios = ['north', 'south', 'north', 'south'].map((words, index) =>
    written(at.root, `${index}.txt`, words, index < 2 ? 'one' : 'two'),
  )
  const pairs = [
    ['0.txt', '1.txt'],
    ['2.txt', '3.txt'],
  ]
  const input = at.save('manifest.json', { seed: 'copies', scenarios, pairs })
  expect(at.run(input, 'open').status).toBe(0)
  const human = at.vote('open/evidence.json', 'human', 'synthetic', () => ({ pick: 'A' }))
  const replay = at.run(input, 'replay', human)
  expect(replay.status, replay.stderr).toBe(0)
  expect(at.read('replay/evidence.json').pairs.map(({ family }: any) => family)).toEqual([
    'one + two',
    'one + two',
  ])
})

it('leaves every form of front matter out and keeps a text that opens with a rule', () => {
  const at = workspace()
  const author = 'author: hidden-author'
  const headed = [
    `---\ntitle: tides\n\n${author}\n---\nBody`,
    '---\n# written by hidden-author\n---\nBody',
    `---\n# generated\n\n${author}\n---\nBody`,
    '---\n"author": hidden-author\n---\nBody',
    '---\nwritten by: hidden-author\n---\nBody',
    '---\n  author: hidden-author\n---\nBody',
    `---  \n${author}\n---\t\nBody`,
    `---\n${author}\n...\nBody`,
    `\n \n---\n${author}\n---\nBody`,
    `---\r\n${author}\r\n\r\nmodel: hidden-author\r\n---\r\nBody`,
  ]
  const kept = [
    '---\nThe tide turns again.\n---\nBody',
    '---\n# The ferry\n\nIt leaves at six.\n\n---\nBody',
    '---\n\nNobody waits.',
    'Body\n---\nnote: this is the end\n---\n',
  ]
  // The same bytes as .txt, the form `ballotFromRun` writes.
  const scenarios = ['md', 'txt'].flatMap((form) => [
    ...headed.map((words, index) => written(at.root, `headed-${index}.${form}`, words)),
    ...kept.map((words, index) => written(at.root, `kept-${index}.${form}`, words)),
    written(at.root, `bare.${form}`, `---\n${author}\n---`),
  ])
  const other = written(at.root, 'other.txt', 'Another text')
  const input = at.save('manifest.json', {
    seed: 'headers',
    scenarios: [...scenarios, other],
    pairs: scenarios.map(({ id }) => [id, other.id]),
  })
  const { status, stderr } = at.run(input, 'open')
  expect(status, stderr).toBe(0)
  const { pairs, artifacts } = at.read('open/evidence.json')
  const seen = pairs
    .filter(({ ready }: any) => ready)
    .map(({ ballot, A, B }: any) => {
      const [id, side] = A === other.id ? [B, 'B'] : [A, 'A']
      return [id, readFileSync(join(at.root, 'open/review', `${ballot}-${side}.txt`), 'utf8')]
    })
  expect(Object.fromEntries(seen)).toEqual(
    Object.fromEntries(
      ['md', 'txt'].flatMap((form) => [
        ...headed.map((_, index) => [`headed-${index}.${form}`, 'Body']),
        ...kept.map((words, index) => [`kept-${index}.${form}`, words]),
      ]),
    ),
  )
  // A header without a line after it is all there is, so there is nothing to show.
  expect(artifacts.filter(({ problem }: any) => problem)).toMatchObject([
    { id: 'bare.md', problem: 'empty text' },
    { id: 'bare.txt', problem: 'empty text' },
  ])
})

it('reads a header with a long nested list without delay', () => {
  const at = workspace()
  const list = '    - a source\n'.repeat(40)
  const scenarios = [
    written(at.root, 'long.md', `---\nreferences:\n${list}\nauthor: hidden-author\n---\nBody`),
    written(at.root, 'other.md', 'Another text'),
  ]
  const input = at.save('manifest.json', {
    seed: 'long',
    scenarios,
    pairs: [['long.md', 'other.md']],
  })
  expect(at.run(input, 'open').status, 'the command ran out of time').toBe(0)
  expect(readFileSync(join(at.root, 'open/review/index.html'), 'utf8')).not.toContain('hidden-')
})

it('counts works without a family as one observation and says so', () => {
  const at = workspace()
  const manifest = (family: (brief: number) => string | undefined) => ({
    seed: 'families',
    scenarios: Array.from({ length: 12 }, (_, index) =>
      written(
        at.root,
        `${index % 2 ? 'right' : 'left'}-${index >> 1}.txt`,
        `Text ${index}`,
        family(index >> 1),
      ),
    ),
    pairs: Array.from({ length: 6 }, (_, brief) => [`left-${brief}.txt`, `right-${brief}.txt`]),
  })
  const input = at.save(
    'manifest.json',
    manifest(() => undefined),
  )
  const opened = at.run(input, 'open')
  expect(opened.status, opened.stderr).toBe(0)
  const left = prefers((id) => id.startsWith('left'))
  const votes = [
    at.vote('open/evidence.json', 'human', 'synthetic-1', left),
    at.vote('open/evidence.json', 'human', 'synthetic-2', left),
    at.vote('open/evidence.json', 'judge', 'synthetic-judge', left),
  ]
  expect(at.run(input, 'read', ...votes).status).toBe(0)
  const { people, judges } = at.read('read/evidence.json').agreement
  expect(judges['synthetic-judge'].accuracy).toMatchObject({ estimate: 1, high: 1, families: 1 })
  expect(judges['synthetic-judge'].accuracy.low).toBeLessThan(0.3)
  expect(people.betweenPeople).toMatchObject({ estimate: 1, families: 1, ballots: 6 })
  expect(opened.stdout).toContain('works without a family: 12, counted as one observation')

  // Declaring families afterwards keeps the ballot, so no vote is lost.
  at.save(
    'manifest.json',
    manifest((brief) => `brief-${brief}`),
  )
  const declared = at.run(input, 'declared', ...votes)
  expect(declared.status, declared.stderr).toBe(0)
  expect(declared.stdout).not.toContain('without a family')
  expect(at.read('declared/evidence.json').agreement.people.betweenPeople.families).toBe(6)
})

it('keeps every reader apart and reads a judge against how far people agree', () => {
  const at = workspace()
  const input = at.save('manifest.json', essays(at.root))
  expect(at.run(input, 'open').status).toBe(0)
  const reviewed = readdirSync(join(at.root, 'open/review'))
  expect(reviewed).toHaveLength(26)
  for (const file of reviewed) {
    const shown = readFileSync(join(at.root, 'open/review', file), 'latin1')
    expect(shown).not.toMatch(/zeta|omega|hidden-|closed-draw|brief-|0\.4321/)
    if (file.endsWith('.html')) expect(shown).not.toContain('<script>window')
  }

  const vote = (kind: 'human' | 'judge', reader: string, rule: Rule) =>
    at.vote('open/evidence.json', kind, reader, rule)
  const long = (id: string) => id.startsWith('zeta') === (Number(id.slice(-1)) % 2 === 0)
  const files = [
    vote(
      'human',
      'synthetic-person-1',
      prefers((id) => id.startsWith('zeta')),
    ),
    // Disagrees with the first on two briefs: one with the longer zeta text, one with the shorter.
    vote(
      'human',
      'synthetic-person-2',
      prefers((id) => id.startsWith('zeta') !== /[23]$/.test(id)),
    ),
    vote('judge', 'synthetic-judge', (pair) => {
      const { pick } = prefers((id) => id.startsWith('zeta'))(pair)
      return { pick, pA: pick === 'A' ? 0.8 : 0.2 }
    }),
    vote('judge', 'always-first', () => ({ pick: 'A' })),
    vote('judge', 'always-longest', prefers(long)),
  ]
  const replay = at.run(input, 'replay', ...files)
  expect(replay.status, replay.stderr).toBe(0)
  expect(replay.stdout).toContain('people agree with each other on 75% of 8 pairs')
  const { agreement, pairs } = at.read('replay/evidence.json')
  expect(agreement.people).toMatchObject({
    betweenPeople: { estimate: 0.75, families: 8, ballots: 8, readers: 2 },
    withinPerson: { estimate: 1, ballots: 8 },
  })
  expect(agreement.people.betweenPeople.low).toBeLessThan(0.75)
  expect(replay.stdout).toMatch(/people take the side shown first \d+% of the time/)
  expect(agreement.judges['synthetic-judge']).toMatchObject({
    decisive: 16,
    agreed: 14,
    accuracy: { estimate: 0.875, families: 8 },
    sameBothOrders: 1,
    byReader: {
      'synthetic-person-1': { decisive: 8, agreed: 8 },
      'synthetic-person-2': { decisive: 8, agreed: 6 },
    },
  })
  expect(agreement.judges['synthetic-judge'].brier).toBeCloseTo((14 * 0.04 + 2 * 0.64) / 16)
  expect(agreement.judges['always-first']).toMatchObject({
    choseFirst: { judge: 1, people: agreement.people.choseFirst },
    sameBothOrders: 0,
    brier: null,
  })
  expect(agreement.judges['always-longest']).toMatchObject({
    choseLonger: { judge: 1, people: 0.5 },
    accuracy: { estimate: 0.5 },
    sameBothOrders: 1,
  })

  const evidence = join(at.root, 'replay/evidence.json')
  const contrasts = contrastsFromBallot(evidence, 'synthetic-person-2')
  expect(contrasts).toHaveLength(12)
  expect(contrasts[0]).toMatchObject({
    id: pairs[0].ballot,
    family: pairs[0].family,
    authority: { kind: 'human', id: 'synthetic-person-2' },
  })
  expect(contrasts[0]!.A).toMatch(/^Draft for a sailor/)
  expect(() => contrastsFromBallot(evidence, 'synthetic-judge')).toThrow(/not an outcome/)
  expect(() => contrastsFromBallot(evidence, 'nobody')).toThrow(/no votes/)
})

it('gives a study of outcomes one named person and never a judge', async () => {
  const at = workspace()
  const input = at.save('manifest.json', { ...essays(at.root), repeat: 0 })
  expect(at.run(input, 'open').status).toBe(0)
  const store = new FileSystemOutcomeStore({ dir: join(at.root, 'outcomes') })
  const traces = new InMemoryTraceStore()
  for (const { ballot } of at.read('open/review/ballot.json')) {
    await traces.appendRun({ runId: ballot, scenarioId: 'pair', startedAt: 0, status: 'completed' })
  }
  // Two synthetic readers who disagree on every pair, and a judge.
  const [first, second, judge] = (
    [
      ['human', 'synthetic-1', 'A'],
      ['human', 'synthetic-2', 'B'],
      ['judge', 'synthetic-judge', 'B'],
    ] as const
  ).map(([kind, reader, pick]): BallotVotes => {
    const file = at.vote('open/evidence.json', kind, reader, () => ({ pick }))
    return JSON.parse(readFileSync(file, 'utf8'))
  })
  for (const outcome of [first!, second!].flatMap((votes) => votesToOutcomes(votes, 1))) {
    await store.append(outcome)
  }
  const preferred = async (metric: string) => {
    const scorer = { id: 'score', extract: async () => 0.5 }
    const range = { lo: 0, hi: 1 }
    const report = await calibrationCurve(traces, store, scorer, metric, { range })
    return report && { n: report.n, prefersA: report.bins[0]!.outcomeMean }
  }
  expect({
    first: await preferred('prefersA/synthetic-1'),
    second: await preferred('prefersA/synthetic-2'),
    unnamed: await preferred('prefersA'),
  }).toEqual({ first: { n: 8, prefersA: 1 }, second: { n: 8, prefersA: 0 }, unnamed: null })
  expect(() => votesToOutcomes(judge!, 1)).toThrow(/not an outcome/)
  const [tie] = votesToOutcomes(
    { kind: 'human', reader: 'synthetic', votes: [{ ballot: 'b', pick: 'tie' }] },
    0,
  )
  expect(tie).toMatchObject({ metrics: {}, labels: { reader: 'synthetic', pick: 'tie' } })
})

it('takes a person through the page by keyboard and replays the file it saves', async (test) => {
  const browser = await chromium.launch().catch((error: Error) => {
    if (/Executable doesn't exist/.test(error.message)) return null
    throw error
  })
  if (!browser) return test.skip('no browser is installed here')
  onTestFinished(() => browser.close())
  const at = workspace()
  const { pairs, scenarios, ...draw } = essays(at.root)
  const input = at.save('manifest.json', {
    ...draw,
    scenarios,
    repeat: 0,
    pairs: pairs.slice(0, 4),
  })
  expect(at.run(input, 'open').status).toBe(0)

  const page = await browser.newPage()
  const outside: string[] = []
  const problems: string[] = []
  page.on('request', (request) => {
    if (!/^(file|blob):/.test(request.url())) outside.push(request.url())
  })
  page.on('pageerror', (error) => problems.push(error.message))
  const address = pathToFileURL(join(at.root, 'open/review/index.html')).href
  await page.goto(address)
  const place = (text: string) => page.getByText(text, { exact: true }).waitFor()
  await place('1 of 4')
  expect(await page.locator('#A').textContent()).toContain('<script>window.taken = true</script>')
  await page.keyboard.press('r')
  await page.keyboard.type('better opening, by a mile')
  await page.keyboard.press('Enter')
  await page.keyboard.press('b')
  await place('2 of 4')
  await page.keyboard.press('t')
  await place('3 of 4')
  // Whoever opens the page next is asked who they are before any pick shows.
  await page.reload()
  await place('Who is voting?')
  expect(await page.locator('#vote').isVisible()).toBe(false)
  await page.keyboard.press('a')
  await page.getByText('Continue without a name, 2 of 4 answered').click()
  await place('3 of 4')
  // Look at one work large, exchange it for the other, and vote from there.
  await page.keyboard.press('z')
  await page.keyboard.press('Space')
  expect(await page.locator('#side').textContent()).toBe('B')
  await page.keyboard.press('a')
  await place('4 of 4')
  await page.keyboard.press('ArrowRight')
  await place('3 of 4 answered')
  await page.keyboard.type('synthetic-keyboard')
  const saved = page.waitForEvent('download')
  await page.keyboard.press('Enter')
  const votes = join(at.root, 'votes.json')
  await (await saved).saveAs(votes)
  // A second person at the same computer starts from nothing, now or after a reload.
  await page.getByText('Next reader', { exact: true }).click()
  await place('1 of 4')
  await page.reload()
  await page.getByText('Continue as synthetic-keyboard, 3 of 4 answered').waitFor()
  await page.getByText('A new reader', { exact: true }).click()
  await place('1 of 4')
  const pressed = page.locator('[aria-pressed=true]')
  expect(await pressed.count()).toBe(0)
  expect(await page.locator('#reason').inputValue()).toBe('')
  // Enter held on a button answers one pair, not every pair that follows.
  await page.locator('[data-pick=A]').focus()
  await page.keyboard.down('Enter')
  await place('2 of 4')
  await page.keyboard.down('Enter')
  expect(await pressed.count()).toBe(0)
  await page.keyboard.up('Enter')
  expect(await page.evaluate('window.taken')).toBeUndefined()
  expect({ outside, problems }).toEqual({ outside: [], problems: [] })

  const { status, stderr } = at.run(input, 'replay', votes)
  expect(status, stderr).toBe(0)
  const sheet = at.read('open/review/ballot.json')
  expect(at.read('replay/evidence.json').readings).toMatchObject([
    {
      kind: 'human',
      reader: 'synthetic-keyboard',
      votes: [
        { ballot: sheet[0].ballot, pick: 'B', reason: 'better opening, by a mile' },
        { ballot: sheet[1].ballot, pick: 'tie' },
        { ballot: sheet[2].ballot, pick: 'A' },
      ],
    },
  ])
})

/** Three synthetic arms on three briefs. The broken one leaves a draft, then fails. */
async function studio(root: string) {
  const runDir = join(root, 'run')
  interface Brief extends Scenario {
    about: string
  }
  const drafts = async ({ about }: Brief, ctx: DispatchContext, direction: string) => {
    await ctx.checkpoint!(
      { text: `Idea on ${about}${direction}` },
      { label: 'concept', submitted: false },
    )
    await ctx.checkpoint!({ text: `Rough draft on ${about}${direction}` }, { label: 'first build' })
  }
  const maker = (direction: string) => async (task: Brief, ctx: DispatchContext) => {
    await drafts(task, ctx, direction)
    // A maker that signs its work the way a page generator does.
    const header = '---\n\nauthor: synthetic-maker\n---\n'
    return { text: `${header}Finished piece on ${task.about}${direction}` }
  }
  const tasks = ['tides', 'bread', 'glass'].map((about) => ({ id: about, kind: 'brief', about }))
  await runArms({
    runDir,
    tasks,
    baseline: 'alone',
    expectUsage: 'off',
    arms: {
      alone: { ref: 'synthetic-alone@1', run: maker('.') },
      directed: { ref: 'synthetic-directed@1', run: maker(', from the side.') },
      broken: {
        ref: 'synthetic-broken@1',
        run: async (task, ctx) => {
          await drafts(task, ctx, ', in a hurry.')
          throw new Error('the studio burned down')
        },
      },
    },
  })
  return { runDir, view: (work: unknown) => (work as { text: string }).text }
}

it('makes a ballot of the work each arm left, with the reason where it left none', async () => {
  const at = workspace()
  const run = await studio(at.root)
  const final = ballotFromRun({
    ...run,
    question: (taskId) => `Which says more about ${taskId}?`,
    outDir: join(at.root, 'final'),
  })
  const opened = at.run(final.manifestPath, 'ballot')
  expect(opened.status, opened.stderr).toBe(0)
  expect(opened.stdout).toContain('3/6 pairs ready')
  expect(final.unavailable).toHaveLength(3)
  const { artifacts, pairs } = at.read('ballot/evidence.json')
  expect(artifacts.filter(({ problem }: any) => problem?.includes('burned down'))).toHaveLength(3)
  expect(new Set(pairs.map(({ family }: any) => family))).toEqual(
    new Set(['tides', 'bread', 'glass']),
  )
  for (const file of readdirSync(join(at.root, 'ballot/review'))) {
    const shown = readFileSync(join(at.root, 'ballot/review', file), 'utf8')
    expect(shown).not.toMatch(/alone|directed|broken|burned|synthetic|Idea on|Rough draft/)
  }
  const ideas = ballotFromRun({
    ...run,
    question: 'Which idea would you build?',
    outDir: join(at.root, 'ideas'),
    label: 'concept',
  })
  expect(at.run(ideas.manifestPath, 'idea-ballot').status).toBe(0)
  const [idea] = at.read('idea-ballot/review/ballot.json')
  expect(readFileSync(join(at.root, 'idea-ballot/review', idea.A), 'utf8')).toMatch(/^Idea on/)
})

it('never shows the draft of a failed arm as its final piece', async () => {
  const at = workspace()
  const run = await studio(at.root)
  const final = ballotFromRun({ ...run, question: 'Which?', outDir: join(at.root, 'final') })
  expect(final.unavailable.map(({ reason }) => reason)).toEqual(
    Array(3).fill(expect.stringMatching(/left no final piece: .*the studio burned down/)),
  )
  // Asked for by name the draft is shown, and the private record says how its attempt ended.
  const draft = ballotFromRun({
    ...run,
    question: 'Which draft?',
    outDir: join(at.root, 'draft'),
    label: 'first build',
  })
  expect(draft.unavailable).toEqual([])
  const opened = at.run(draft.manifestPath, 'ballot')
  expect(opened.status, opened.stderr).toBe(0)
  const ended = at
    .read('ballot/evidence.json')
    .artifacts.map(({ source }: any) => JSON.parse(source))
    .map(({ arm, ended }: any) => `${arm} ${ended}`)
  expect(new Set(ended)).toEqual(
    new Set(['alone finished', 'directed finished', 'broken dispatch-failed']),
  )
})

it('draws a new private seed for every ballot of a run', async () => {
  const at = workspace()
  const run = await studio(at.root)
  const seeds = ['one', 'two'].map((name) => {
    const outDir = join(at.root, name)
    const { manifestPath } = ballotFromRun({ ...run, question: 'Which?', outDir })
    return JSON.parse(readFileSync(manifestPath, 'utf8')).seed
  })
  expect(typeof seeds[0], 'a seed is drawn').toBe('string')
  expect(seeds[0].length).toBeGreaterThan(30)
  expect(seeds[0]).not.toBe(seeds[1])
  expect(at.run(join(at.root, 'one/manifest.json'), 'ballot').status).toBe(0)
  for (const file of ['evidence.json', 'review/index.html', 'review/ballot.json']) {
    expect(readFileSync(join(at.root, 'ballot', file), 'utf8')).not.toContain(seeds[0])
  }
})
