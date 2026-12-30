#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OWN_VERSION_FIELDS, withOwnVersion } from './release-version-fields.mjs'

const version = process.argv[2]
if (!version || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('usage: node scripts/prepare-release.mjs <x.y.z>')
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const { name, version: current } = JSON.parse(readFileSync('package.json', 'utf8'))
if (typeof name !== 'string' || !name || !/^\d+\.\d+\.\d+$/.test(current)) {
  throw new Error('package.json must name the current release version')
}

// uv.lock is rewritten in place, not re-resolved: `uv lock` also rewrites
// markers and the lock revision whenever uv itself has moved on, which is a
// dependency change no release should carry.
// Build every edit before writing: a missing field, bad boundary or changelog
// must not leave only part of the npm/Python version cohort bumped.
const edits = OWN_VERSION_FIELDS.map(({ path }) => {
  const text = readFileSync(path, 'utf8')
  if (withOwnVersion(path, text, current) !== text) {
    throw new Error(`${path}: own version does not match package.json ${current}`)
  }
  return { path, text: withOwnVersion(path, text, version) }
})
const old = readFileSync('CHANGELOG.md', 'utf8')
const unreleased = [...old.matchAll(/^## Unreleased$/gm)].length
if (unreleased > 1 || (unreleased === 0 && !/^---$/m.test(old))) {
  throw new Error('CHANGELOG.md needs one Unreleased heading or a release-section separator')
}
if (new RegExp(`^## \\[${version.replaceAll('.', '\\.')}\\]`, 'm').test(old)) {
  throw new Error(`CHANGELOG.md already contains ${version}`)
}

// npm's exact-version gitHead identifies what shipped even when publication
// included commits beyond the version bump. A 404 means the current bump has
// not published. In that case use the registry's last published stable version.
const registry = (process.env.npm_config_registry || process.env.NPM_CONFIG_REGISTRY || 'https://registry.npmjs.org').replace(/\/$/, '')
const metadata = (release) => fetch(`${registry}/${encodeURIComponent(name)}/${encodeURIComponent(release)}`, {
  signal: AbortSignal.timeout(15_000),
})
const exact = await metadata(current)
const response = exact.status === 404 ? await metadata('latest') : exact
if (!response.ok) throw new Error(`cannot identify published ${name}@${current}: registry answered ${response.status}`)
const published = await response.json()
const lastPublished = published.version
if (published.name !== name || (exact.status === 404
  ? !isEarlierVersion(lastPublished, current)
  : lastPublished !== current)) {
  throw new Error(`registry identity does not match a published version of ${name} at or before ${current}`)
}
// The exact published version tag is allowed only when npm omitted gitHead.
let source = published.gitHead
if (source === undefined) {
  source = git('rev-parse', '--verify', `refs/tags/v${lastPublished}^{commit}`)
} else if (typeof source !== 'string' || !/^[0-9a-f]{40}$/.test(source)) {
  throw new Error(`published ${name}@${lastPublished} has an invalid gitHead`)
}
git('merge-base', '--is-ancestor', source, 'HEAD')
const previous = JSON.parse(git('show', `${source}:package.json`))
if (previous.name !== name || previous.version !== lastPublished) {
  throw new Error(`published source ${source} does not contain ${name}@${lastPublished}`)
}
if (previous.exports && version.split('.')[0] === lastPublished.split('.')[0]) await refuseRemovedExports(source)
const subjects = git('log', '--no-merges', '--format=%s', `${source}..HEAD`).split('\n').filter(Boolean)
if (!subjects.length) throw new Error(`no commits since published ${lastPublished} (${source})`)
const date = new Date().toISOString().slice(0, 10)
const section = `## [${version}] — ${date}\n\n${subjects.map((subject) => `- ${subject}`).join('\n')}`
edits.push({
  path: 'CHANGELOG.md',
  text: unreleased ? old.replace(/^## Unreleased$/m, section) : old.replace(/^---$/m, `---\n\n${section}`),
})

for (const { path, text } of edits) writeFileSync(path, text)
console.log(`Prepared ${version} from ${subjects.length} commits since published ${lastPublished} (${source})`)

/** Consumers take a patch without reading it, so only a major may drop a name they can import. */
async function refuseRemovedExports(source) {
  const { publicSurface } = await import('./public-surface.mjs')
  const before = mkdtempSync(join(tmpdir(), 'published-surface-'))
  try {
    execFileSync('tar', ['-x', '-C', before], {
      input: execFileSync('git', ['archive', source, 'package.json', 'src', 'scripts/build-entries.mjs'], { maxBuffer: 256 * 1024 * 1024 }),
    })
    const now = new Map(publicSurface('.').map(({ subpath, name, kind }) => [`${subpath} ${name}`, kind]))
    const removed = publicSurface(before)
      .map(({ subpath, name, kind }) => ({ entry: `${subpath} ${name}`, kind }))
      .filter(({ entry, kind }) => !now.has(entry) || (kind === 'value' && now.get(entry) === 'type'))
      .map(({ entry }) => `  ${entry}`)
    if (removed.length) {
      throw new Error(`${version} would drop ${removed.length} export(s) that ${lastPublished} publishes; restore them or release a major:\n${removed.join('\n')}`)
    }
  } finally {
    rmSync(before, { recursive: true, force: true })
  }
}

function isEarlierVersion(left, right) {
  if (typeof left !== 'string' || !/^\d+\.\d+\.\d+$/.test(left)) return false
  const a = left.split('.').map(BigInt)
  const b = right.split('.').map(BigInt)
  const differing = a.findIndex((value, index) => value !== b[index])
  return differing >= 0 && a[differing] < b[differing]
}
