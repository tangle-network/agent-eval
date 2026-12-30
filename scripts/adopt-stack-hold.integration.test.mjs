import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, onTestFinished, test } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const [brand, contracts, trace] = ['brand', 'agent-interface', 'agent-trace-contract'].map((name) => `@tangle-network/${name}`)
const OLD = { [brand]: '1.25.0', [contracts]: '5.10.41', [trace]: '2.2.1' }
const NEW = { [brand]: '1.31.4', [contracts]: '5.10.42', [trace]: '2.2.2' }
const BOT = { name: 'github-actions[bot]', email: '41898282+github-actions[bot]@users.noreply.github.com' }
const env = { ...process.env, GIT_ALLOW_TEST_IDENTITY: '1', GIT_AUTHOR_NAME: BOT.name, GIT_AUTHOR_EMAIL: BOT.email, GIT_COMMITTER_NAME: BOT.name, GIT_COMMITTER_EMAIL: BOT.email }

// The pull request GitHub would hold, kept in a file; its head is always the branch really pushed.
const GH = `#!/usr/bin/env node
const { execFileSync } = require('node:child_process')
const { existsSync, readFileSync, writeFileSync } = require('node:fs')
const file = process.env.FAKE_PR
const args = process.argv.slice(2)
const value = (flag) => args[args.indexOf(flag) + 1]
const pr = existsSync(file) ? JSON.parse(readFileSync(file)) : null
const save = (next) => writeFileSync(file, JSON.stringify(next))
const branch = 'chore/adopt-stack'
if (args[0] === 'pr' && args[1] === 'list') console.log(JSON.stringify(pr ? [pr] : []))
else if (args[0] === 'pr' && args[1] === 'create') save({ number: 7, title: value('--title'), body: readFileSync(value('--body-file'), 'utf8'), isDraft: args.includes('--draft') })
else if (args[0] === 'pr' && args[1] === 'ready') save({ ...pr, isDraft: args.includes('--undo') })
else if (args[0] === 'pr' && args[1] === 'comment') process.exit(0)
else if (args[0] === 'api' && args.includes('PATCH')) {
  const fields = args.filter((arg) => /^(body|title)=/.test(arg)).map((arg) => arg.split(/=(.*)/s))
  const next = { ...pr }
  for (const [key, text] of fields) next[key] = text.startsWith('@') && key === 'body' ? readFileSync(text.slice(1), 'utf8') : text
  save(next)
} else if (args[0] === 'api') {
  const sha = execFileSync('git', ['ls-remote', 'origin', 'refs/heads/' + branch], { encoding: 'utf8' }).split(/\\s/)[0]
  console.log(JSON.stringify({ state: 'open', head: { sha, ref: branch }, base: { ref: 'main' }, draft: pr.isDraft, body: pr.body }))
} else process.exit(2)
`

// A registry that answers each question once per run: a trial that asks again is refused.
const ONCE = `if (process.argv[1]?.endsWith('adopt-stack.mjs')) {
  const asked = new Set()
  const { fetch } = globalThis
  globalThis.fetch = async (url, init) => {
    if (asked.has(String(url))) return new Response('', { status: 503 })
    asked.add(String(url))
    return fetch(url, init)
  }
}
`

function consumer() {
  const root = mkdtempSync(join(tmpdir(), 'adopt-hold-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const [seed, remote] = [join(root, 'seed'), join(root, 'remote.git')]
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git(root, 'init', '-q', '-b', 'main', seed)
  const { packageManager } = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8'))
  writeFileSync(join(seed, 'package.json'), `${JSON.stringify({ name: 'adopt-hold', private: true, packageManager, dependencies: { ...OLD, react: '19.3.0' } }, null, 2)}\n`)
  writeFileSync(join(seed, 'pnpm-workspace.yaml'), 'packages: []\n')
  writeFileSync(join(seed, '.gitignore'), 'node_modules/\n')
  execFileSync('pnpm', ['install', '--no-frozen-lockfile'], { cwd: seed, stdio: 'pipe' })
  git(seed, 'add', '.')
  git(seed, 'commit', '-qm', 'Seed the consumer')
  git(root, 'clone', '-q', '--bare', seed, remote)
  const gh = join(root, 'gh')
  writeFileSync(gh, GH)
  chmodSync(gh, 0o755)
  const pull = join(root, 'pull.json')
  const once = join(root, 'once.mjs')
  writeFileSync(once, ONCE)
  let runs = 0
  return {
    adopt(gate, names = Object.keys(NEW)) {
      const dir = join(root, `run-${++runs}`)
      git(root, 'clone', '-q', `file://${remote}`, dir)
      const result = spawnSync(process.execPath, ['--import', once, join(here, 'adopt-stack.mjs'), '--dir', dir, '--gate', gate, '--packages', names.map((name) => `${name}@${NEW[name]}`).join(',')], { encoding: 'utf8', env: { ...env, ADOPT_STACK_GH: gh, FAKE_PR: pull }, maxBuffer: 64 * 1024 * 1024 })
      return { ...result, text: result.stdout + result.stderr }
    },
    pull: () => JSON.parse(readFileSync(pull, 'utf8')),
    pushed: (file = 'package.json') => git(remote, 'show', `refs/heads/chore/adopt-stack:${file}`),
    pins: () => JSON.parse(git(remote, 'show', 'refs/heads/chore/adopt-stack:package.json')).dependencies,
  }
}

/** A gate that fails whenever one of `names` is installed at its new version. */
const refuses = (...names) => `node -e "for (const [name, version] of ${JSON.stringify(names.map((name) => [name, NEW[name]])).replaceAll('"', "'")}) if (JSON.parse(require('node:fs').readFileSync('node_modules/' + name + '/package.json')).version === version) { console.error(name + ' breaks this app'); process.exit(1) }"`

test('holds the package that fails the gate, adopts the rest and frees a stuck draft', () => {
  const app = consumer()
  // Alone, a failing package still opens the draft that shows the failure.
  const alone = app.adopt(refuses(brand), [brand])
  expect(alone.status, alone.text).toBe(1)
  expect(app.pull()).toMatchObject({ isDraft: true, title: `chore(deps): adopt ${brand} ${NEW[brand]}` })
  expect(app.pins()[brand]).toBe(NEW[brand])

  const run = app.adopt(refuses(brand))
  expect(run.status, run.text).toBe(0)
  expect(app.pins()).toEqual({ ...NEW, [brand]: OLD[brand], react: '19.3.0' })
  expect(app.pushed('pnpm-lock.yaml')).toContain(`${trace}@${NEW[trace]}`)
  expect(app.pushed('pnpm-lock.yaml')).not.toContain(`${brand}@${NEW[brand]}`)
  expect(app.pull()).toMatchObject({ isDraft: false, title: `chore(deps): adopt 2 @tangle-network/* packages` })
  expect(app.pull().body).toContain(`Held back: \`${brand}@${NEW[brand]}\`, because its install or the gate fails with it.`)
  expect(run.stderr).toContain(`held back ${brand}@${NEW[brand]}`)
}, 300_000)

test('blames no package when the default branch fails its own gate', () => {
  const app = consumer()
  const run = app.adopt('echo the app is broken >&2; exit 1')
  expect(run.status, run.text).toBe(1)
  expect(run.stdout).toContain('fails the gate with nothing adopted, so no package is to blame')
  expect(app.pull()).toMatchObject({ isDraft: true, title: `chore(deps): adopt 3 @tangle-network/* packages` })
  expect(app.pull().body).not.toContain('Held back')
  expect(app.pins()).toEqual({ ...NEW, react: '19.3.0' })
}, 300_000)
