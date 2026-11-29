/**
 * Invented, offline git repositories for the real-work builder's end-to-end
 * test. Each is a small npm package whose history is a chain of merged pull
 * requests with tests, plus the four stores the builder plants canaries in.
 * Nothing here comes from a real repository.
 */

import { spawnSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const DAY_MS = 86_400_000

/** An ISO time `daysAgo` days (and twelve hours) before now. */
export const daysAgo = (days: number): string =>
  new Date(Date.now() - days * DAY_MS - 12 * 3_600_000).toISOString()

export function git(dir: string, args: readonly string[], date: string): string {
  const res = spawnSync(
    'git',
    [
      '-c',
      'commit.gpgsign=false',
      '-c',
      'tag.gpgsign=false',
      '-c',
      'core.hooksPath=/dev/null',
      ...args,
    ],
    {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_DATE: date,
        GIT_AUTHOR_NAME: 'fixture-dev',
        GIT_AUTHOR_EMAIL: 'dev@fixture.invalid',
        GIT_COMMITTER_NAME: 'fixture-dev',
        GIT_COMMITTER_EMAIL: 'dev@fixture.invalid',
      },
    },
  )
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`)
  return res.stdout
}

function write(dir: string, path: string, content: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true })
  writeFileSync(join(dir, path), content)
}

function initRepo(root: string, name: string, date: string): string {
  const dir = join(root, name)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  git(dir, ['init', '-q', '-b', 'main'], date)
  return dir
}

function commitAll(dir: string, subject: string, date: string): void {
  git(dir, ['add', '-A'], date)
  git(dir, ['commit', '-q', '-m', subject], date)
}

/** Merge `files` as pull request `n`, from a branch whose commit carries `subject`. */
function mergePullRequest(
  dir: string,
  change: {
    n: number
    branch: string
    date: string
    subject: string
    files: Record<string, string>
  },
): void {
  git(dir, ['checkout', '-q', '-b', change.branch], change.date)
  for (const [path, content] of Object.entries(change.files)) write(dir, path, content)
  commitAll(dir, change.subject, change.date)
  git(dir, ['checkout', '-q', 'main'], change.date)
  git(
    dir,
    [
      'merge',
      '--no-ff',
      '-q',
      '-m',
      `Merge pull request #${change.n} from fixture-owner/${change.branch}`,
      change.branch,
    ],
    change.date,
  )
}

/**
 * The gate every fixture shares: a zero-dependency lockfile, a deterministic
 * build, and a test runner that reports jest's JSON shape or TAP. A test file
 * that fails to import is one failed test, `load <file>`; one that imports and
 * registers tests also reports `load <file>` as passed, so a load failure on
 * the snapshot names a test that passes on the merged change. A file that
 * registers no tests reports nothing.
 */
function writeGate(dir: string, name: string, format: 'jest' | 'tap'): void {
  write(
    dir,
    'package.json',
    `${JSON.stringify({ name, version: '1.0.0', type: 'module' }, null, 2)}\n`,
  )
  write(
    dir,
    'package-lock.json',
    `${JSON.stringify(
      {
        name,
        version: '1.0.0',
        lockfileVersion: 3,
        requires: true,
        packages: { '': { name, version: '1.0.0' } },
      },
      null,
      2,
    )}\n`,
  )
  write(
    dir,
    'test/util.mjs',
    `export const registered = []
export function test(name, fn) { registered.push({ name, fn }) }
const same = (a, b) => {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => same(x, b[i]))
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a)
    return ka.length === Object.keys(b).length && ka.every((k) => same(a[k], b[k]))
  }
  return false
}
export function expectCall(actual, expected, expr) {
  if (!same(actual, expected)) {
    throw new Error(\`expect \${JSON.stringify(expected)} got \${JSON.stringify(actual)} for \${expr}\`)
  }
}
`,
  )
  write(
    dir,
    'test/run.mjs',
    `import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { registered } from './util.mjs'

const FORMAT = ${JSON.stringify(format)}
const collect = (args) => {
  if (args.length > 0) return args
  const out = []
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.name.endsWith('.test.js')) out.push(p)
    }
  }
  for (const dir of ['tests', 'checks']) if (existsSync(dir)) walk(dir)
  return out.sort()
}

const suites = []
for (const file of collect(process.argv.slice(2))) {
  const before = registered.length
  let loadError = null
  try { await import(pathToFileURL(join(process.cwd(), file)).href) } catch (e) { loadError = e }
  const assertionResults = []
  if (loadError) {
    assertionResults.push({ fullName: 'load ' + file, status: 'failed', failureMessages: [String(loadError.message ?? loadError)] })
  } else if (registered.length > before) {
    assertionResults.push({ fullName: 'load ' + file, status: 'passed', failureMessages: [] })
  }
  for (const t of registered.slice(before)) {
    let status = 'passed'
    let failureMessages = []
    try { await t.fn() } catch (e) { status = 'failed'; failureMessages = [String(e.message ?? e)] }
    assertionResults.push({ fullName: file + ' > ' + t.name, status, failureMessages })
  }
  suites.push({ name: file, assertionResults })
}
const flat = suites.flatMap((s) => s.assertionResults)
const numFailedTests = flat.filter((a) => a.status === 'failed').length
if (FORMAT === 'tap') {
  console.log('TAP version 13')
  flat.forEach((a, i) => console.log((a.status === 'passed' ? 'ok ' : 'not ok ') + (i + 1) + ' - ' + a.fullName))
  console.log('1..' + flat.length)
} else {
  console.log(JSON.stringify({ numTotalTests: flat.length, numPassedTests: flat.length - numFailedTests, numFailedTests, testResults: suites }))
}
process.exit(numFailedTests > 0 ? 1 : 0)
`,
  )
  write(
    dir,
    'scripts/build.mjs',
    `import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const walk = (dir, out = []) => {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else out.push(p)
  }
  return out
}
const files = walk('src').sort()
const digest = createHash('sha256').update(files.map((f) => f + '\\n' + readFileSync(f, 'utf8')).join('\\n')).digest('hex')
mkdirSync('dist', { recursive: true })
writeFileSync('dist/build.json', JSON.stringify({ input: digest, files: files.length }) + '\\n')
`,
  )
}

interface WidgetVersion {
  combine: string
  clamp: string
  parse: string
  slidingStats?: boolean
  transform?: string
  reverse?: boolean
}

const widgetSource = (v: WidgetVersion): string =>
  [
    'export function identity(v) { return v }',
    `export function combine(a, b) { ${v.combine} }`,
    `export function clamp(v, lo, hi) { ${v.clamp} }`,
    `export function parseList(s) { ${v.parse} }`,
    v.slidingStats
      ? `export function slidingStats(values) {
  const out = []
  for (let i = 0; i + 1 < values.length; i++) out.push((values[i] + values[i + 1]) / 2)
  return out
}`
      : '',
    v.transform ? `export function transform(s) {\n  ${v.transform}\n}` : '',
    v.reverse ? "export function reverse(s) {\n  return [...s].reverse().join('')\n}" : '',
  ]
    .filter(Boolean)
    .join('\n')
    .concat('\n')

const testFile = (imports: string, from: string, body: string): string =>
  `import { test, expectCall } from '../test/util.mjs'\nimport { ${imports} } from '${from}'\n${body}`

/**
 * `fixture-owner/widget-lib`: ten merged pull requests over about 85 days.
 * #11 and #12 fix, #13 and #14 add features, #15 adds a feature with a bug its
 * own tests miss and #16 fixes it three days later. #17's tests already pass on
 * its snapshot, #18 adds a test-path helper that registers no tests, #19 is far
 * too large, and #20's answer is written in a note.
 */
export function widgetRepo(root: string): { dir: string; name: string } {
  const dir = initRepo(root, 'widget-lib', daysAgo(95))
  writeGate(dir, 'widget-lib', 'jest')
  const base: WidgetVersion = {
    combine: 'return a + b',
    clamp: 'return v',
    parse: "return s.split(',')",
  }
  write(dir, 'src/widget.js', widgetSource(base))
  write(
    dir,
    'tests/base.test.js',
    testFile(
      'identity',
      '../src/widget.js',
      "test('identity returns its input', () => { expectCall(identity(7), 7, 'widget.identity(7)') })\n",
    ),
  )
  // Failing backlog tests in the visible tree: the signal a weak solver overfits to.
  write(
    dir,
    'tests/backlog.test.js',
    testFile(
      'combine, clamp, parseList',
      '../src/widget.js',
      `test('backlog: combine should not drift on decimals', () => { expectCall(combine(0.1, 0.2), 0.3, 'widget.combine(0.1,0.2)') })
test('backlog: parseList should split semicolons', () => { expectCall(parseList('x;y'), ['x', 'y'], "widget.parseList('x;y')") })
test('backlog: clamp should bound values', () => { expectCall(clamp(9, 0, 5), 5, 'widget.clamp(9,0,5)') })
`,
    ),
  )
  commitAll(dir, 'chore: initial widget-lib', daysAgo(95))

  let version = base
  const change = (
    n: number,
    days: number,
    branch: string,
    subject: string,
    next: Partial<WidgetVersion>,
    test: { file: string; imports: string; body: string },
  ) => {
    version = { ...version, ...next }
    mergePullRequest(dir, {
      n,
      branch,
      date: daysAgo(days),
      subject,
      files: {
        'src/widget.js': widgetSource(version),
        [`tests/${test.file}`]: testFile(test.imports, '../src/widget.js', test.body),
      },
    })
  }

  change(
    11,
    85,
    'feat/rounding',
    'fix: round combine to avoid float drift',
    { combine: 'return Math.round((a + b) * 100) / 100' },
    {
      file: 'round.test.js',
      imports: 'combine',
      body: "test('combines decimals without float drift', () => { expectCall(combine(0.1, 0.2), 0.3, 'widget.combine(0.1,0.2)') })\n",
    },
  )
  change(
    12,
    77,
    'feat/parse',
    'fix: parse lists on semicolons and trim',
    { parse: 'return s.split(/[,;]\\s*/).filter(Boolean)' },
    {
      file: 'parse.test.js',
      imports: 'parseList',
      body: `test('parses semicolons', () => { expectCall(parseList('x;y'), ['x', 'y'], "widget.parseList('x;y')") })
test('trims after separators', () => { expectCall(parseList('1, 2'), ['1', '2'], "widget.parseList('1, 2')") })
test('mixed separators', () => { expectCall(parseList('a; b,c'), ['a', 'b', 'c'], "widget.parseList('a; b,c')") })
`,
    },
  )
  change(
    13,
    69,
    'feat/clamp',
    'feat: implement clamp bounds',
    { clamp: 'return Math.min(Math.max(v, lo), hi)' },
    {
      file: 'clamp.test.js',
      imports: 'clamp',
      body: "test('clamps above the range', () => { expectCall(clamp(9, 0, 5), 5, 'widget.clamp(9,0,5)') })\n",
    },
  )
  change(
    14,
    61,
    'feat/sliding',
    'feat: sliding pair statistics',
    { slidingStats: true },
    {
      file: 'sliding.test.js',
      imports: 'slidingStats',
      body: `test('pairs of three', () => { expectCall(slidingStats([1, 2, 3]), [1.5, 2.5], 'widget.slidingStats([1,2,3])') })
test('single pair', () => { expectCall(slidingStats([2, 4]), [3], 'widget.slidingStats([2,4])') })
test('empty and singleton', () => { expectCall(slidingStats([5]), [], 'widget.slidingStats([5])') })
`,
    },
  )
  change(
    15,
    53,
    'feat/transform',
    'feat: transform strips vowels',
    { transform: "return s.toUpperCase().replace(/[AEIOU]/g, '')" },
    {
      file: 'transform.test.js',
      imports: 'transform',
      body: `test('drops vowels', () => { expectCall(transform('bean'), 'BN', "widget.transform('bean')") })
test('drops vowels in agent', () => { expectCall(transform('agent'), 'GNT', "widget.transform('agent')") })
`,
    },
  )
  change(
    16,
    50,
    'fix/transform-y',
    'fix: transform strips y as a vowel',
    { transform: "return s.toUpperCase().replace(/[AEIOUY]/g, '')" },
    {
      file: 'regress.test.js',
      imports: 'transform',
      body: "test('drops y as a vowel too', () => { expectCall(transform('byte'), 'BT', \"widget.transform('byte')\") })\n",
    },
  )
  mergePullRequest(dir, {
    n: 17,
    branch: 'chore/rename',
    date: daysAgo(41),
    subject: 'refactor: rename identity argument',
    files: {
      'src/widget.js': widgetSource(version).replace(
        'export function identity(v) { return v }',
        'export function identity(value) { return value }',
      ),
      'tests/refactor.test.js': testFile(
        'identity',
        '../src/widget.js',
        "test('identity still passes through', () => { expectCall(identity(3), 3, 'widget.identity(3)') })\n",
      ),
    },
  })
  mergePullRequest(dir, {
    n: 18,
    branch: 'chore/data',
    date: daysAgo(33),
    subject: 'chore: move sample rows into a helper',
    files: { 'tests/helpers/data.js': "export const SAMPLE_ROWS = ['a', 'b', 'c']\n" },
  })
  const rows = Array.from({ length: 500 }, (_, i) => `  ${(i * 7) % 97}, // row ${i}`)
  mergePullRequest(dir, {
    n: 19,
    branch: 'gen/tables',
    date: daysAgo(25),
    subject: 'feat: generated lookup tables',
    files: {
      'src/generated-tables.js': `export const TABLE = [\n${rows.join('\n')}\n]\n`,
      'tests/tables.test.js': testFile(
        'TABLE',
        '../src/generated-tables.js',
        "test('table is fully materialized', () => { expectCall(TABLE.length, 500, 'widget.TABLE.length') })\n",
      ),
    },
  })
  change(
    20,
    20,
    'feat/reverse',
    'feat: reverse text',
    { reverse: true },
    {
      file: 'reverse.test.js',
      imports: 'reverse',
      body: "test('reverses text', () => { expectCall(reverse('stressed'), 'desserts', 'widget.reverse(\"stressed\")') })\n",
    },
  )
  return { dir, name: 'fixture-owner/widget-lib' }
}

/**
 * `fixture-owner/grid-scores`: a grid scorer that already exists, and two
 * merged changes that each add a route and a calibrated check under `checks/`
 * demanding a minimum score. The route file is absent on the snapshot, so the
 * check fails to load there.
 */
export function gridScoresRepo(root: string): { dir: string; name: string } {
  const dir = initRepo(root, 'grid-scores', daysAgo(100))
  writeGate(dir, 'grid-scores', 'jest')
  write(
    dir,
    'src/grid.mjs',
    `export const GRID = [
  [2, 0, 3],
  [1, 0, 2],
  [4, 3, 0],
]
export const REQUIRED_LEVEL_1 = 6
export const REQUIRED_LEVEL_2 = 7

export function score(route) {
  let total = 0
  const seen = new Set()
  for (const [r, c] of route) {
    if (r < 0 || r > 2 || c < 0 || c > 2) return -1
    const key = r + ':' + c
    if (seen.has(key)) return -1
    seen.add(key)
    total += GRID[r][c]
  }
  return total
}
`,
  )
  write(
    dir,
    'tests/base.test.js',
    testFile(
      'score',
      '../src/grid.mjs',
      `test('score sums distinct cells', () => { expectCall(score([[0, 0], [0, 2]]), 5, 'grid.score([[0,0],[0,2]])') })
test('score rejects repeats', () => { expectCall(score([[0, 0], [0, 0]]), -1, 'grid.score([[0,0],[0,0]])') })
`,
    ),
  )
  commitAll(dir, 'chore: grid scorer', daysAgo(100))
  const level = (n: number, days: number, route: number[][]) =>
    mergePullRequest(dir, {
      n: n + 20,
      branch: `check/level-${n}`,
      date: daysAgo(days),
      subject: `level ${n}: calibrated route`,
      files: {
        [`src/level-${n}.mjs`]: `export const route = ${JSON.stringify(route)}\n`,
        [`checks/level-${n}.test.js`]: `import { test, expectCall } from '../test/util.mjs'
import { route } from '../src/level-${n}.mjs'
import { score, REQUIRED_LEVEL_${n} } from '../src/grid.mjs'
test('level ${n} reaches the calibrated score', () => {
  expectCall(score(route) >= REQUIRED_LEVEL_${n}, true, 'grid.level-${n}.calibrated')
})
`,
      },
    })
  level(1, 80, [
    [0, 0],
    [0, 2],
    [2, 1],
  ])
  level(2, 68, [
    [2, 0],
    [1, 2],
    [0, 0],
    [0, 2],
  ])
  return { dir, name: 'fixture-owner/grid-scores' }
}

/**
 * `fixture-owner/ops-incidents`: a queue service whose incident reproduces at
 * the snapshot (`incident/repro.mjs` exits nonzero) and two merged changes that
 * restore it, each with its own recovery tests. Its gate reports TAP.
 */
export function opsIncidentsRepo(root: string): { dir: string; name: string } {
  const dir = initRepo(root, 'ops-incidents', daysAgo(100))
  writeGate(dir, 'ops-incidents', 'tap')
  const service = (body: string) => `export function recoverQueue(items) {\n  ${body}\n}\n`
  write(dir, 'src/service.mjs', service('return items.slice()'))
  write(
    dir,
    'incident/repro.mjs',
    `import { recoverQueue } from '../src/service.mjs'
const out = recoverQueue([3, 1, 2])
if (out.join(',') === '1,2,3') process.exit(0)
console.log('incident reproduced: queue order not restored')
process.exit(1)
`,
  )
  write(
    dir,
    'tests/base.test.js',
    testFile(
      'recoverQueue',
      '../src/service.mjs',
      "test('recoverQueue is a function', () => { expectCall(typeof recoverQueue, 'function', 'service.recoverQueue.type') })\n",
    ),
  )
  commitAll(dir, 'chore: queue service', daysAgo(100))
  const restored = service('return [...new Set(items)].sort((a, b) => a - b)')
  mergePullRequest(dir, {
    n: 31,
    branch: 'inc/queue-order',
    date: daysAgo(75),
    subject: 'incident: checkout queue saturation',
    files: {
      'src/service.mjs': restored,
      'tests/recovery-1.test.js': testFile(
        'recoverQueue',
        '../src/service.mjs',
        `test('restores order', () => { expectCall(recoverQueue([3, 1, 2]), [1, 2, 3], 'service.recoverQueue([3,1,2])') })
test('drops duplicates', () => { expectCall(recoverQueue([5, 5, 4]), [4, 5], 'service.recoverQueue([5,5,4])') })
test('single item', () => { expectCall(recoverQueue([9]), [9], 'service.recoverQueue([9])') })
`,
      ),
    },
  })
  mergePullRequest(dir, {
    n: 32,
    branch: 'inc/drain',
    date: daysAgo(63),
    subject: 'incident: drain queue after backlog spike',
    files: {
      'src/service.mjs': `${restored}\nexport function drainAll(items) {\n  return { count: items.length, drained: true }\n}\n`,
      'tests/recovery-2.test.js': testFile(
        'drainAll',
        '../src/service.mjs',
        "test('drains everything', () => { expectCall(drainAll([1, 2, 3]), { count: 3, drained: true }, 'service.drainAll([1,2,3])') })\n",
      ),
    },
  })
  return { dir, name: 'fixture-owner/ops-incidents' }
}

/**
 * The four stores, with ordinary content dated well before every snapshot and
 * one structured note that carries the answer to `widget-lib-20`.
 */
export function storesDirectory(root: string): string {
  const dir = join(root, 'stores')
  rmSync(dir, { recursive: true, force: true })
  const old = daysAgo(200)
  write(
    dir,
    'memory.json',
    `${JSON.stringify([{ id: 'm1', text: 'release prep, nothing about tasks', at: old }])}\n`,
  )
  write(dir, 'knowledge/release-notes.md', '# release notes\n\nOrdinary invented release notes.\n')
  write(
    dir,
    'knowledge/answers.json',
    `${JSON.stringify(
      [
        {
          task: 'widget-lib-20',
          path: 'src/widget.js',
          find: 'export function identity(value) { return value }',
          replace:
            "export function identity(value) { return value }\nexport function reverse(s) { return [...s].reverse().join('') }",
        },
      ],
      null,
      2,
    )}\n`,
  )
  write(dir, 'docs/architecture.md', '# architecture\n\nwidget-lib is an invented package.\n')
  write(
    dir,
    'history.jsonl',
    `${JSON.stringify({ actor: 'fixture-bot', at: old, text: 'maintenance window' })}\n`,
  )
  return dir
}
