import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { runArms } from '../src/campaign'
import {
  ballotFromRun,
  contrastAgreement,
  contrastCases,
  contrastsFromBallot,
} from '../src/meta-eval'

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const cli = (args: string[], timeout = 60_000) =>
  spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'blind-pairs', ...args], {
    encoding: 'utf8',
    timeout,
  })
function ballot(texts: string[][], extra: object = {}, ext = 'md') {
  const root = mkdtempSync(join(tmpdir(), 'sk-'))
  const scenarios = texts.flat().map((text, i) => {
    const file = join(root, `w${i}.${ext}`)
    writeFileSync(file, text)
    return { id: `w${i}`, file, sha256: sha(text), family: `f${i >> 1}` }
  })
  const pairs = texts.map((_, i) => [`w${2 * i}`, `w${2 * i + 1}`, 'Better?'])
  const manifest = join(root, 'manifest.json')
  writeFileSync(manifest, JSON.stringify({ seed: 's', scenarios, pairs, ...extra }))
  return { root, manifest }
}

it('S1 front matter with a blank line, comment or quoted key reaches readers', () => {
  const seen: Record<string, boolean> = {}
  for (const [name, head] of Object.entries({
    plain: '---\nauthor: secret-model\n---\n',
    blank: '---\ntitle: x\n\nauthor: secret-model\n---\n',
    comment: '---\n# made by\nauthor: secret-model\n---\n',
    quoted: '---\n"author": secret-model\n---\n',
  })) {
    const { root, manifest } = ballot([[`${head}one`, 'two']])
    const out = join(root, 'o')
    expect(cli([manifest, out]).status).toBe(0)
    seen[name] = readFileSync(join(out, 'review/index.html'), 'utf8').includes('secret-model')
  }
  console.log('S1', JSON.stringify(seen))
})

it('S2 an ordinary nested front matter hangs the command', () => {
  const head = `---\nreferences:\n${'    - a source\n'.repeat(24)}\nauthor: x\n---\n`
  const { root, manifest } = ballot([[`${head}one`, 'two']])
  const run = cli([manifest, join(root, 'o')], 25_000)
  console.log('S2', run.status, run.signal, (run.error as any)?.code)
}, 40_000)

it('S3 shared sides: position habit reads as agreement', () => {
  const { root, manifest } = ballot(
    Array.from({ length: 12 }, (_, i) => [`left ${i}`, `right ${i}`]),
  )
  cli([manifest, join(root, 'o')])
  const sheet = JSON.parse(readFileSync(join(root, 'o/review/ballot.json'), 'utf8'))
  const votes = (kind: string, reader: string) => {
    const f = join(root, `${reader}.json`)
    writeFileSync(
      f,
      JSON.stringify({ kind, reader, votes: sheet.map((s: any) => ({ ballot: s.ballot, pick: 'A' })) }),
    )
    return f
  }
  const files = [votes('human', 'p1'), votes('human', 'p2'), votes('judge', 'j')]
  const run = cli([manifest, join(root, 'r'), ...files])
  console.log('S3', run.stdout)
  const { agreement } = JSON.parse(readFileSync(join(root, 'r/evidence.json'), 'utf8'))
  console.log('S3', JSON.stringify(agreement))
  const both = ['p1', 'p2'].flatMap((p) => contrastsFromBallot(join(root, 'r/evidence.json'), p))
  let error = 'none'
  try {
    contrastCases(both, { seed: 'x' })
  } catch (e) {
    error = String(e)
  }
  console.log('S3 two readers through contrastCases:', error)
})

it('S4 a side in one order and a tie in the other counts as whole agreement', () => {
  const contrasts = Array.from({ length: 8 }, (_, i) => ({
    id: `c${i}`,
    question: 'q',
    family: `f${i}`,
    A: `l${i}`,
    B: `r${i}`,
    outcome: 'A' as const,
    authority: { kind: 'human' as const, id: 'synthetic' },
    observedAt: '2026-12-01T00:00:00.000Z',
  }))
  const readings = contrasts.map(({ id, A }) => ({
    contrastId: id,
    reader: 'j',
    shownAsA: A,
    reading: { asShown: { pick: 'A' as const }, swapped: { pick: 'tie' as const } },
  }))
  console.log('S4', JSON.stringify(contrastAgreement({ contrasts, readings })))
})

it('S5 an arm that failed after a draft', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sk-'))
  const runDir = join(root, 'run')
  await runArms({
    runDir,
    tasks: [{ id: 't', kind: 'k' }],
    baseline: 'ok',
    expectUsage: 'off',
    arms: {
      ok: { ref: 'ok@1', run: async () => ({ text: 'finished' }) },
      dies: {
        ref: 'dies@1',
        run: async (_t: any, ctx: any) => {
          await ctx.checkpoint({ text: 'rough draft' }, { label: 'first build' })
          throw new Error('crashed before the final piece')
        },
      },
    },
  })
  const made = ballotFromRun({
    runDir,
    question: 'q',
    seed: 's',
    outDir: join(root, 'b'),
    view: (w) => (w as any).text,
  })
  console.log('S5', JSON.stringify(made.unavailable), readFileSync(made.manifestPath, 'utf8'))
})

it('S6 the curated arm of the example is the fresh arm', () => {
  const root = join(mkdtempSync(join(tmpdir(), 'sk-')), 'p')
  spawnSync('mkdir', ['-p', root])
  const ex = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'examples/creative-direction/population.ts', root],
    { encoding: 'utf8', timeout: 60_000 },
  )
  console.log('S6', ex.status, ex.stderr.slice(-300))
  console.log('S6', cli([join(root, 'works/manifest.json'), join(root, 'ballot')]).stdout)
  const e = JSON.parse(readFileSync(join(root, 'ballot/evidence.json'), 'utf8'))
  const arm = new Map(e.artifacts.map((a: any) => [a.id, JSON.parse(a.source).arm]))
  console.log('S6', e.pairs.map((p: any) => `${arm.get(p.A)} v ${arm.get(p.B)}: ${p.problem}`).join('\n'))
  console.log(readdirSync(root))
}, 120_000)
