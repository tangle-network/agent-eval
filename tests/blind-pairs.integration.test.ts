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
  contrastsFromBallot,
  FileSystemOutcomeStore,
  votesToOutcomes,
} from '../src/meta-eval'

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
        { encoding: 'utf8' },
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
    people: { betweenPeople: null, withinPerson: null },
    judges: { 'synthetic-judge': { decisive: 0, accuracy: null, choseFirst: 2 / 3 } },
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
  const scenarios = ['north', 'south', 'north', 'south'].map((text, index) => {
    const file = join(at.root, `${index}.txt`)
    writeFileSync(file, text)
    return { id: `work-${index}`, file, sha256: sha256(text), family: index < 2 ? 'one' : 'two' }
  })
  const pairs = [
    ['work-0', 'work-1'],
    ['work-2', 'work-3'],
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

it('keeps every reader apart and reads a judge against how far people agree', async () => {
  const at = workspace()
  const input = at.save('manifest.json', essays(at.root))
  expect(at.run(input, 'open').status).toBe(0)
  const reviewed = readdirSync(join(at.root, 'open/review'))
  expect(reviewed).toHaveLength(26)
  for (const file of reviewed) {
    const shown = readFileSync(join(at.root, 'open/review', file), 'latin1')
    expect(shown).not.toMatch(/zeta|omega|hidden|closed-draw|brief-|0\.4321/)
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
  expect(agreement.people).toEqual({
    betweenPeople: { estimate: 0.75, ballots: 8, readers: 2 },
    withinPerson: { estimate: 1, ballots: 8 },
  })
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
    choseFirst: 1,
    sameBothOrders: 0,
    brier: null,
  })
  expect(agreement.judges['always-longest']).toMatchObject({
    choseLonger: { judge: 1, people: 0.5 },
    accuracy: { estimate: 0.5 },
    sameBothOrders: 1,
  })

  const store = new FileSystemOutcomeStore({ dir: join(at.root, 'outcomes') })
  for (const file of files.slice(0, 3)) {
    const votes = JSON.parse(readFileSync(file, 'utf8')) as BallotVotes
    for (const outcome of votesToOutcomes(votes, 1_790_000_000_000)) await store.append(outcome)
  }
  const rows = await store.list({ label: { key: 'reader', value: 'synthetic-person-2' } })
  expect(rows).toHaveLength(12)
  expect(rows.every(({ source, runId }) => source === 'human' && runId.length === 64)).toBe(true)
  const [tie] = votesToOutcomes(
    { kind: 'human', reader: 'synthetic', votes: [{ ballot: 'b', pick: 'tie' }] },
    0,
  )
  expect(tie).toMatchObject({ metrics: {}, labels: { pick: 'tie' } })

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
  await page.reload()
  await place('3 of 4')
  // Look at one work large, exchange it for the other, and vote from there.
  await page.keyboard.press('z')
  await page.keyboard.press('Space')
  expect(await page.locator('#side').textContent()).toBe('B')
  await page.keyboard.press('a')
  await place('4 of 4')
  await page.keyboard.press('ArrowRight')
  await place('3 of 4 answered')
  await page.keyboard.press('Tab')
  await page.keyboard.type('synthetic-keyboard')
  const saved = page.waitForEvent('download')
  await page.keyboard.press('Enter')
  const votes = join(at.root, 'votes.json')
  await (await saved).saveAs(votes)
  // A second person at the same computer starts from nothing.
  await page.getByText('Clear these votes for the next reader').click()
  await place('1 of 4')
  expect(await page.locator('[aria-pressed=true]').count()).toBe(0)
  expect(await page.locator('#reason').inputValue()).toBe('')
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

it('makes a ballot of the work each arm left, with the reason where it left none', async () => {
  const at = workspace()
  const runDir = join(at.root, 'run')
  interface Brief extends Scenario {
    about: string
  }
  const maker = (direction: string) => async (task: Brief, ctx: DispatchContext) => {
    await ctx.checkpoint!(
      { text: `Idea on ${task.about}${direction}` },
      { label: 'concept', submitted: false },
    )
    return { text: `Finished piece on ${task.about}${direction}` }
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
        run: async () => {
          throw new Error('the studio burned down')
        },
      },
    },
  })
  const view = (work: unknown) => (work as { text: string }).text
  const final = ballotFromRun({
    runDir,
    question: (taskId) => `Which says more about ${taskId}?`,
    seed: 'synthetic',
    outDir: join(at.root, 'final'),
    view,
  })
  expect(final.unavailable).toHaveLength(3)
  expect(final.unavailable[0]!.reason).toContain('the studio burned down')
  const opened = at.run(final.manifestPath, 'ballot')
  expect(opened.status, opened.stderr).toBe(0)
  expect(opened.stdout).toContain('3/6 pairs ready')
  const { artifacts, pairs } = at.read('ballot/evidence.json')
  expect(artifacts.filter(({ problem }: any) => problem?.includes('burned down'))).toHaveLength(3)
  expect(new Set(pairs.map(({ family }: any) => family))).toEqual(
    new Set(['tides', 'bread', 'glass']),
  )
  for (const file of readdirSync(join(at.root, 'ballot/review'))) {
    const shown = readFileSync(join(at.root, 'ballot/review', file), 'utf8')
    expect(shown).not.toMatch(/alone|directed|broken|burned|synthetic|Idea on/)
  }
  const ideas = ballotFromRun({
    runDir,
    question: 'Which idea would you build?',
    seed: 'synthetic',
    outDir: join(at.root, 'ideas'),
    view,
    label: 'concept',
  })
  expect(at.run(ideas.manifestPath, 'idea-ballot').status).toBe(0)
  const [idea] = at.read('idea-ballot/review/ballot.json')
  expect(readFileSync(join(at.root, 'idea-ballot/review', idea.A), 'utf8')).toMatch(/^Idea on/)
})
