#!/usr/bin/env node
// Plan stable @tangle-network releases in the caller, verify their installed/locked versions,
// run its required acceptance gate and deliver one owned chore/adopt-stack proposal.
// Peer/dependency constraints may hold or raise sibling targets. Caller-owned protocols remain.
// Dependency ranges already admitting a target stay; newer stable majors become gated candidates.
// Peer ranges append only the tested new-major caret, never untested intervening majors.
// Existing 0.x widening preserves the last lower bound; prerelease latest is refused.
// Every open proposal is re-gated on the captured default, retaining its normally merged history.
// When the install or gate fails, the packages that cause it are held back and the rest is adopted.
// Only the exact gated head/base may merge. A gate nothing can pass and refused release evidence
// leave updater-owned drafts; manual holds, changed refs, unknown state, conflicts and hook edits
// prevent promotion or merge. Post-pin changes join the commit and plan hash. Cohort sources
// follow actual lock versions. No dependencies are installed to plan.
//
// usage: node scripts/adopt-stack.mjs [--dir PATH] [--consumer MEMBER] [--packages a,b@1.2.3] [--gate CMD]
//          [--post-pin CMD] [--deploy-workflow NAME] [--default-branch main]
//          [--merge] [--dry-run] [--json]
// Non-dry-run needs git, authenticated gh and the caller's package manager; deploy dispatch
// follows confirmed merge only, and the existing deploy workflow owns served-revision proof.
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, lstatSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { constraints, consumerMembers, dependencies, lockedVersion, manifests, readLocks, resolvedVersions, preparePlaywrightBrowsers } from './adopt-stack-workspace.mjs'

const SCOPE = '@tangle-network/'
export const ADOPTION_BRANCH = 'chore/adopt-stack'
const BRANCH = ADOPTION_BRANCH
const COHORT = 'release/cohort.json'
// A producer whose publication runs an `evidence` job: its versions adopt only once that job passed.
const RELEASE_EVIDENCE = new Map([['@tangle-network/agent-runtime', { repo: 'tangle-network/agent-runtime', publish: 'publish.yml', legacy: 'upstream-evidence.yml' }]])
const BOT_EMAIL = '41898282+github-actions[bot]@users.noreply.github.com'
const BOT = process.env.GITHUB_ACTIONS === 'true' ? ['-c', 'user.name=github-actions[bot]', '-c', `user.email=${BOT_EMAIL}`] : []
const REGISTRY = (process.env.npm_config_registry || process.env.NPM_CONFIG_REGISTRY || 'https://registry.npmjs.org').replace(/\/$/, '')
const EXACT = /^\d+\.\d+\.\d+$/
// gh's refusal when a required review (or check) is missing; reviewDecision tells which.
const POLICY = /base branch policy prohibits the merge/
const POLL_MS = Number(process.env.ADOPT_STACK_POLL_MS || 20_000)
const WAIT_MS = Number(process.env.ADOPT_STACK_WAIT_MS || 15 * 60_000)
const GH = process.env.ADOPT_STACK_GH || 'gh'
// The workflow job stops at 75 minutes; no new trial starts that would leave too little time to deliver.
const ISOLATE_MS = Number(process.env.ADOPT_STACK_ISOLATE_MS || 50 * 60_000)

// ---- semver: release versions and the range grammar package.json uses ----

/** Parse an exact release version; prereleases and build tags return null. */
function release(text) {
  const m = EXACT.exec(String(text).trim().replace(/^[=v]+/, ''))
  return m ? text.trim().replace(/^[=v]+/, '').split('.').map(Number) : null
}

const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
const format = (v) => v.join('.')

/** A partial version such as `1`, `1.2`, `1.2.x` as [major, minor|null, patch|null]. */
function partial(text) {
  const m = /^v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?$/.exec(text)
  if (!m) throw new Error(`unsupported version "${text}" in a range`)
  const part = (s) => (s === undefined || /^[xX*]$/.test(s) ? null : Number(s))
  const [major, minor, patch] = [part(m[1]), part(m[2]), part(m[3])]
  if (major === null) return [null, null, null]
  return [major, minor === null ? null : minor, minor === null ? null : patch]
}

/** One range alternative as [op, version] comparators with only >=, >, <, <=. */
function comparators(alternative) {
  const text = alternative.trim().replace(/(<=|>=|<|>|=|\^|~)\s+/g, '$1')
  if (text === '' || text === '*' || /^[xX]$/.test(text)) return []
  const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(text)
  if (hyphen) return [...comparators(`>=${hyphen[1]}`), ...comparators(`<=${hyphen[2]}`)]
  const out = []
  for (const token of text.split(/\s+/)) {
    const m = /^(\^|~|>=|<=|>|<|=)?(.+)$/.exec(token)
    if (!m || /-/.test(m[2])) throw new Error(`unsupported comparator "${token}"`)
    const op = m[1] ?? '='
    const [major, minor, patch] = partial(m[2])
    if (major === null) continue
    const low = [major, minor ?? 0, patch ?? 0]
    // The first version above a partial: 1.2 -> 1.3.0, 1 -> 2.0.0.
    const above = minor === null ? [major + 1, 0, 0] : patch === null ? [major, minor + 1, 0] : [major, minor, patch + 1]
    if (op === '^') {
      const upper = major > 0 || minor === null ? [major + 1, 0, 0]
        : minor > 0 || patch === null ? [0, minor + 1, 0] : [0, 0, patch + 1]
      out.push(['>=', low], ['<', upper])
    } else if (op === '~') out.push(['>=', low], ['<', minor === null ? [major + 1, 0, 0] : [major, minor + 1, 0]])
    else if (op === '=') out.push(['>=', low], ['<', above])
    else if (op === '>') out.push(['>=', above])
    else if (op === '<=') out.push(['<', above])
    else out.push([op, low])
  }
  return out
}

/** Whether every alternative of `range` is in the grammar above. */
function parses(range) {
  try {
    for (const alternative of range.split('||')) comparators(alternative)
    return true
  } catch {
    return false
  }
}

/** Whether release version `version` satisfies `range` (`||`, caret, tilde, x and hyphen ranges). */
export function satisfies(version, range) {
  const v = release(version)
  if (!v) return false
  return range.split('||').some((alternative) =>
    comparators(alternative).every(([op, bound]) => (op === '>=' ? compare(v, bound) >= 0 : compare(v, bound) < 0)))
}

/**
 * Admit the candidate without claiming skipped stable majors. Existing 0.x
 * ranges retain their last lower bound; stable majors append a target caret.
 */
export function widenRange(range, latest) {
  const v = release(latest)
  if (!v) throw new Error(`${latest} is not a release version`)
  if (satisfies(latest, range)) return range
  const alternatives = range.split('||').map((part) => part.trim())
  const lower = comparators(alternatives.at(-1)).filter(([op]) => op === '>=').map(([, bound]) => bound)
    .sort(compare).at(-1)
  if (lower && compare(lower, v) > 0) throw new Error(`cannot widen "${range}": its lower bound is above ${latest}`)
  if (v[0] > 0) return [...alternatives, `^${format(v)}`].join(' || ')
  if (!lower) throw new Error(`cannot widen "${range}": its last alternative has no lower bound`)
  alternatives[alternatives.length - 1] = `>=${format(lower)} <0.${v[1] + 1}.0`
  return alternatives.join(' || ')
}

/**
 * `range` narrowed so `version` is its lowest admitted release: an install
 * keeps a locked version its range still admits, so adopting a newer one means
 * raising the floor. It keeps only the alternative that admits `version` with
 * the highest lower bound: a lone caret or tilde keeps its operator, anything
 * else becomes `>=version` up to that alternative's upper bound. Throws when
 * no alternative admits `version` (widen the range first).
 */
export function raiseFloor(range, version) {
  const floor = (alternative) => comparators(alternative).filter(([op]) => op === '>=').map(([, bound]) => bound).sort(compare).at(-1) ?? [0, 0, 0]
  const alternative = range.split('||').map((part) => part.trim()).filter((part) => satisfies(version, part))
    .sort((a, b) => compare(floor(a), floor(b))).at(-1)
  if (alternative === undefined) throw new Error(`cannot raise "${range}" to ${version}: no alternative admits it`)
  const lone = /^([\^~])\d+\.\d+\.\d+$/.exec(alternative)
  if (lone) return `${lone[1]}${version}`
  const upper = comparators(alternative).filter(([op]) => op === '<').map(([, bound]) => bound).sort(compare)[0]
  return upper ? `>=${version} <${format(upper)}` : `>=${version}`
}

// ---- registry and release evidence ----

/** Public Actions evidence works anonymously or with a release job's scoped token. */
async function publicActions(repo, path) {
  const url = `https://api.github.com/repos/${repo}/actions/${path}`
  const token = process.env.ADOPT_STACK_ACTIONS_READ_TOKEN?.trim()
  const read = (credential) => fetch(url, {
    redirect: 'error',
    headers: {
      accept: 'application/vnd.github+json',
      'user-agent': 'agent-eval-adopt-stack',
      ...(credential && { authorization: `Bearer ${credential}` }),
    },
  })
  let response = await read(token)
  // A token scoped to a different repository may have fewer public reads than anonymous access.
  if (token && [401, 403, 404].includes(response.status)) {
    await response.body?.cancel()
    response = await read()
  }
  if (response.ok) return response.json()
  let detail = ''
  try {
    const body = await response.json()
    if (body?.message) detail = `: ${String(body.message).slice(0, 180)}`
  } catch { /* the status is the typed reason when the body is not JSON */ }
  const remaining = response.headers.get('x-ratelimit-remaining')
  const limit = response.headers.get('x-ratelimit-limit')
  const quota = remaining == null ? '' : `, remaining ${remaining}/${limit ?? '?'}`
  throw new Error(`public Actions read refused (${response.status}${quota})${detail}: GET ${url}`)
}

/**
 * The newest Publish run of tag v`version` (its push, or a retry titled `Publish v<version>`) that ran
 * `evidence` jobs; every one must have succeeded. A tag published before that job existed needs its
 * own upstream-evidence.yml push run to have succeeded. Refused when absent (never started or deleted),
 * unfinished or unsuccessful; null when the producer runs none. Public reads require no host credential.
 */
export async function releaseEvidence(name, version) {
  const source = RELEASE_EVIDENCE.get(name)
  if (!source) return null
  const tag = `v${version}`
  const get = (path) => publicActions(source.repo, path)
  const runs = async (workflow, query) => (await get(`workflows/${workflow}/runs?${query}&per_page=100`)).workflow_runs
  const published = (await Promise.all([`branch=${tag}`, 'event=workflow_dispatch'].map((query) => runs(source.publish, query)))).flat()
    .filter((run) => run.head_branch === tag || run.display_title === `Publish ${tag}`).sort((a, b) => b.id - a.id)
  for (const run of published) {
    const jobs = (await get(`runs/${run.id}/jobs?per_page=100`)).jobs.filter((job) => job.name === 'evidence' || job.name.startsWith('evidence / '))
    const bad = jobs.find((job) => job.conclusion !== 'success')
    if (jobs.length) return { name, version, run: run.html_url, refused: bad ? `its evidence job ${bad.name} ${bad.status === 'completed' ? `concluded ${bad.conclusion}` : `is ${bad.status}`}` : null }
  }
  // Legacy: dies when no consumer pins below the first Runtime version published with an `evidence` job.
  const run = (await runs(source.legacy, `branch=${tag}&event=push`)).filter((entry) => entry.head_branch === tag).sort((a, b) => b.id - a.id)[0]
  const refused = !run ? `no ${source.publish} evidence job or ${source.legacy} run exists for ${tag}: it never started or was deleted`
    : run.status !== 'completed' ? `its evidence run is ${run.status}` : run.conclusion !== 'success' ? `its evidence run concluded ${run.conclusion}` : null
  return { name, version, run: run?.html_url ?? null, refused }
}

async function packument(name) {
  const url = `${REGISTRY}/${name.replace('/', '%2f')}`
  const response = await fetch(url, { headers: { accept: 'application/vnd.npm.install-v1+json' } })
  if (!response.ok) throw new Error(`GET ${url} answered ${response.status}`)
  const doc = await response.json()
  const latest = doc['dist-tags']?.latest
  if (!release(latest ?? '')) throw new Error(`${name}: npm latest ${latest} is not a release version`)
  return { latest, versions: doc.versions }
}

const newestIn = (doc, ranges) => Object.keys(doc.versions)
  .filter((v) => release(v) && ranges.every((range) => satisfies(v, range)))
  .sort((a, b) => compare(release(a), release(b))).at(-1)

// ---- plan ----

const PROTOCOL = /^(workspace|catalog|npm|file|link|git|github|https?):/

// Admitting ranges stay; excluded targets widen for a stable major or forced cohort.
function respec(spec, target, locked, force = false) {
  if (EXACT.test(spec)) return { to: spec === target ? null : target, holds: target }
  // Protocols, git shorthands and dist-tags are the caller's choice, not a version.
  if (PROTOCOL.test(spec) || spec.includes('/') || /^[a-wyzA-WYZ]/.test(spec)) return { to: null, holds: locked ?? null }
  if (!locked) {
    // Nothing locked: the install resolves the newest version the range admits.
    const widened = widenRange(spec, target)
    return { to: widened === spec ? null : widened, holds: target }
  }
  const newerMajor = release(target)[0] > release(locked)[0]
  if (compare(release(locked), release(target)) < 0 && (force || newerMajor || satisfies(target, spec))) {
    if (satisfies(target, spec)) return { to: null, holds: target }
    const to = raiseFloor(widenRange(spec, target), target)
    if (!satisfies(target, to) || satisfies(locked, to)) throw new Error(`raising "${spec}" to ${target} gave "${to}", which does not move the locked ${locked} to it`)
    return { to, holds: target }
  }
  return { to: null, holds: locked }
}

const CATALOG_LINE = /^(\s+)(['"]?)(@tangle-network\/[\w.-]+)\2(\s*:\s*)(['"]?)([^'"#]+?)\5(\s*(?:#.*)?)$/

/** Visit the @tangle-network catalog entries of a pnpm-workspace.yaml text; `edit` returns a new spec or null. */
function catalogLines(text, edit) {
  let block = null
  return text.split('\n').map((line, index) => {
    const top = /^([A-Za-z][\w-]*):/.exec(line)
    if (top) block = top[1]
    if (block !== 'catalog' && block !== 'catalogs') return line
    const m = CATALOG_LINE.exec(line)
    const to = m && edit(m[3], m[6], `${block} line ${index + 1}`)
    return to ? `${m[1]}${m[2]}${m[3]}${m[2]}${m[4]}${m[5]}${to}${m[5]}${m[7]}` : line
  }).join('\n')
}

/** `reads` keeps what one run already fetched, so every trial plans from the same releases. */
export async function plan(dir, requested = [], { consumer, reads = new Map() } = {}) {
  const once = (key, read) => {
    if (!reads.has(key)) reads.set(key, read().catch((error) => { reads.delete(key); throw error }))
    return reads.get(key)
  }
  const allMembers = manifests(dir)
  const root = allMembers.find((member) => member.file === 'package.json')
  const members = consumerMembers(dir, allMembers, consumer)
  const { text: manifestText, pkg } = root
  const pins = dependencies(members)
  const found = new Set([...pins.map(({ name }) => name), ...members.flatMap(({ pkg }) => Object.keys(pkg.peerDependencies ?? {}).filter((name) => name.startsWith(SCOPE) && name !== pkg.name))])
  const callerOwned = new Set(pins.filter(({ spec }) => PROTOCOL.test(spec) && !spec.startsWith('catalog:')).map(({ name }) => name).filter((name) => !pins.some((pin) => pin.name === name && (!PROTOCOL.test(pin.spec) || pin.spec.startsWith('catalog:')))))
  // `name@1.2.3` asks for that release instead of npm latest.
  const asked = new Map(requested.map((entry) => /^(.+?)(?:@([^@]+))?$/.exec(entry).slice(1)))
  if (consumer !== undefined) for (const name of asked.keys()) if (!found.has(name)) throw new Error(`${name} is not declared by consumer ${consumer}`)
  const names = (asked.size ? [...asked.keys()] : [...found].sort()).filter((name) => !callerOwned.has(name))
  for (const name of names) if (!name.startsWith(SCOPE)) throw new Error(`${name} is not a ${SCOPE}* package`)

  const doc = (name) => once(name, () => packument(name))
  await Promise.all(names.map(doc))
  const targets = new Map()
  for (const name of names) {
    const { latest, versions } = await doc(name)
    const version = asked.get(name)
    if (version && !(release(version) && versions[version])) throw new Error(`${name}@${version} is not a published release`)
    targets.set(name, { latest, target: version ?? latest, why: version ? 'requested' : 'npm latest' })
  }

  const pinned = new Map()
  for (const { name, spec } of [...pins].sort((a, b) => (a.file === 'package.json' ? -1 : b.file === 'package.json' ? 1 : a.file.localeCompare(b.file)))) {
    if (!pinned.has(name)) pinned.set(name, spec)
  }
  const workspacePath = join(dir, 'pnpm-workspace.yaml')
  const workspaceText = existsSync(workspacePath) ? readFileSync(workspacePath, 'utf8') : null
  const catalogSpecs = new Map()
  if (workspaceText !== null) catalogLines(workspaceText, (name, spec) => void (catalogSpecs.has(name) || catalogSpecs.set(name, spec)))
  const locks = readLocks(dir)
  if (consumer === undefined) {
    for (const versions of locks.importers.values()) for (const [name, version] of versions) if (!locks.importer.has(name)) locks.importer.set(name, version)
  } else {
    if (!locks.format || locks.unread) throw new Error('consumer adoption requires a readable owning root lockfile')
    const context = new Map()
    for (const { file, section, name, spec } of dependencies(members, true)) {
      if (PROTOCOL.test(spec) && !spec.startsWith('catalog:')) continue
      const version = lockedVersion(locks, file, section, name)
      if (!version || !EXACT.test(version)) throw new Error(`${file} ${name}: selected consumer lock version is unknown`)
      context.set(name, version)
    }
    locks.importer = context
  }
  // Every hold, raise and cohort edit reads the lock; guessing it would publish edits no install backs.
  if (locks.unread && pinned.size) throw new Error(`${locks.unread}, so the versions it holds are unknown and no plan is made`)
  const warnings = []
  const warn = (text) => warnings.includes(text) || warnings.push(text)
  for (const name of callerOwned) warn(`${name}: caller-owned protocol is retained without a registry target; its effective version is unverified`)
  for (const { file, name, spec } of pins) if (targets.has(name) && PROTOCOL.test(spec) && !spec.startsWith('catalog:')) warn(`${file} ${name}: caller-owned ${spec} is retained; npm latest is not a verified effective version for this pin`)

  // The version the root lockfile holds before the plan (an exact pin, else the
  // locked version) and after it (what respec says the edit leaves locked).
  // Peer checks read these, never npm latest.
  const specOf = (name) => (/^catalog:/.test(pinned.get(name) ?? '') ? catalogSpecs.get(name) : pinned.get(name))
  const before = (name) => locks.importer.get(name) ?? (EXACT.test(specOf(name) ?? '') ? specOf(name) : null)
  const planned = (name) => {
    const entry = targets.get(name)
    if (!entry) return before(name)
    if (!specOf(name)) return entry.target
    return respec(specOf(name), entry.target, locks.importer.get(name), entry.force).holds
  }
  const parsed = (owner, kind, other, range) => {
    if (parses(range)) return true
    warn(`${owner} ${kind} ${other} "${range}", a range this script cannot read; that constraint is skipped`)
    return false
  }

  // Each pass rebuilds the targets from npm latest, then applies the current
  // raises and every hold so far, so a raise a later hold made unnecessary
  // drops out. Holds only accumulate, so the passes settle.
  const baseline = new Map(targets)
  const peerHolds = new Map()
  let raises = new Map()
  for (let pass = 0; ; pass++) {
    if (pass === 6) {
      warn('the peer and dependency holds did not settle after 6 passes; the plan uses the last pass')
      break
    }
    targets.clear()
    for (const [name, entry] of [...baseline, ...raises]) targets.set(name, entry)

    // Holds: each planned release's peer ranges constrain the caller's
    // @tangle-network pins, adopted or not, and its dependency ranges cap an
    // adopted target that would otherwise leave a second copy behind. A pin
    // below a dependency floor, exact or ranged, named or not, rises to the
    // newest release in range; a pin above it is left. A sibling's peer range
    // that no newer sibling meets holds the adopted package too (peerHolds).
    for (let round = 0; round < 6; round++) {
      const snapshot = JSON.stringify([...targets])
      const rules = new Map([...peerHolds].map(([name, list]) => [name, [...list]]))
      for (const name of [...targets.keys()]) {
        const at = planned(name) ?? targets.get(name).target
        const manifest = (await doc(name)).versions[at]
        for (const [kind, ranges] of [['peers', manifest?.peerDependencies], ['depends on', manifest?.dependencies]]) {
          for (const [other, range] of Object.entries(ranges ?? {})) {
            if (other === name || !pinned.has(other) || !other.startsWith(SCOPE)) continue
            if (kind === 'depends on') {
              if (!before(other) || !parsed(`${name}@${at}`, kind, other, range)) continue
              const fits = satisfies(before(other), range)
              const floor = fits ? null : newestIn(await doc(other), [range])
              if (fits ? !targets.has(other) : !floor || !release(before(other)) || compare(release(floor), release(before(other))) <= 0) continue
            }
            if (kind === 'peers' && !parsed(`${name}@${at}`, kind, other, range)) continue
            rules.set(other, [...(rules.get(other) ?? []), { by: `${name}@${at}`, kind, range }])
          }
        }
      }
      for (const [sibling, list] of rules) {
        const current = targets.get(sibling)?.target ?? before(sibling)
        if (!current || list.every(({ range }) => satisfies(current, range))) continue
        const peers = list.filter(({ kind }) => kind === 'peers')
        const siblingDoc = await doc(sibling)
        // Dependency caps that no release meets together with the peers are dropped: a second copy beats no install.
        const all = newestIn(siblingDoc, list.map(({ range }) => range))
        const used = all ? list : peers
        const allowed = all ?? newestIn(siblingDoc, peers.map(({ range }) => range))
        const reason = used.map(({ by, kind, range }) => `${by} ${kind} ${range}`).join('; ')
        if (!allowed) throw new Error(`no published ${sibling} satisfies every planned peer range (${reason})`)
        if (!all) warn(`no ${sibling} meets both its peer ranges and ${list.filter(({ kind }) => kind !== 'peers').map(({ by, range }) => `${by} depends on ${range}`).join('; ')}; held by the peer ranges only`)
        if (allowed !== current) targets.set(sibling, { latest: siblingDoc.latest, target: allowed, why: `${release(current) && compare(release(allowed), release(current)) > 0 ? 'raised' : 'held'} by ${used.every(({ kind }) => kind === 'peers') ? 'peer ranges' : 'peer and dependency ranges'}: ${reason}` })
      }
      if (JSON.stringify([...targets]) === snapshot) break
    }

    // Raises, recomputed against this pass's targets: a sibling whose version
    // without a raise peers a range that excludes a planned target rises to the
    // newest release of the same major whose peers admit every planned target,
    // even when its range already admits npm latest. Without one, the excluded
    // targets are held inside the sibling's peer ranges from the next pass on.
    const next = new Map()
    let held = false
    for (const sibling of [...pinned.keys()].sort()) {
      const raisedEntry = targets.get(sibling)
      if (raises.has(sibling)) baseline.has(sibling) ? targets.set(sibling, baseline.get(sibling)) : targets.delete(sibling)
      const current = planned(sibling)
      if (raisedEntry) targets.set(sibling, raisedEntry)
      if (!current) continue
      const siblingDoc = await doc(sibling)
      const excluded = (version) => Object.entries(siblingDoc.versions[version]?.peerDependencies ?? {})
        .filter(([peer, range]) => peer !== sibling && targets.has(peer) && parses(range) && !satisfies(planned(peer) ?? targets.get(peer).target, range))
      if (!siblingDoc.versions[current] || !excluded(current).length) continue
      const reason = excluded(current).map(([peer, range]) => `${sibling}@${current} peers ${peer} ${range}, excluding ${planned(peer) ?? targets.get(peer).target}`).join('; ')
      const raised = Object.keys(siblingDoc.versions)
        .filter((v) => release(v) && release(v)[0] === release(current)[0] && compare(release(v), release(current)) > 0 && !excluded(v).length)
        .sort((a, b) => compare(release(a), release(b))).at(-1)
      if (raised) {
        next.set(sibling, { latest: siblingDoc.latest, target: raised, force: true, why: `raised by peer range: ${reason}` })
        continue
      }
      for (const [peer, range] of excluded(current)) {
        const list = peerHolds.get(peer) ?? []
        if (list.some((rule) => rule.range === range && rule.by === `${sibling}@${current}`)) continue
        peerHolds.set(peer, [...list, { by: `${sibling}@${current}`, kind: 'peers', range }])
        held = true
      }
    }
    if (!held && JSON.stringify([...next]) === JSON.stringify([...raises])) break
    raises = next
  }

  const edits = []
  for (const { file, section, name, spec } of pins) {
    const entry = targets.get(name)
    if (!entry) continue
    const importer = file === 'package.json' ? '.' : file.slice(0, -'/package.json'.length)
    const locked = locks.importers.get(importer)?.get(name) ?? locks.importer.get(name)
    const next = respec(spec, entry.target, locked, entry.force || planned(name) === entry.target)
    if (next.to) edits.push({ file, section, name, from: spec, to: next.to, version: entry.target, why: entry.why })
    if (!PROTOCOL.test(spec) && next.holds !== planned(name)) throw new Error(`${file} ${name}: conflicting effective versions ${next.holds} and ${planned(name)}; reconcile the caller's ranges before adoption`)
  }
  for (const { file, pkg: member } of members) for (const [name, range] of Object.entries(member.peerDependencies ?? {})) {
    const entry = targets.get(name)
    if (!entry || !names.includes(name)) continue
    const to = widenRange(range, entry.target)
    const pinnedAt = entry.target === entry.latest ? `npm latest ${entry.target}` : `${entry.target}, the version pinned`
    if (to !== range) edits.push({ file, section: 'peerDependencies', name, from: range, to, version: entry.target, why: `peer range widened to include ${pinnedAt}` })
  }
  const workspace = { edits: [] }
  if (workspaceText !== null) {
    workspace.text = catalogLines(workspaceText, (name, spec, section) => {
      const entry = targets.get(name)
      // An unused catalog entry resolves nothing; a used one follows the root pin when that moves to the target.
      if (!entry || !locks.catalog.has(name)) return null
      const to = respec(spec, entry.target, locks.catalog.get(name), entry.force || planned(name) === entry.target).to
      if (to) workspace.edits.push({ file: 'pnpm-workspace.yaml', section, name, from: spec, to, version: entry.target, why: entry.why })
      return to
    })
  }
  edits.push(...workspace.edits)
  const expected = new Map([...targets.keys()].map((name) => [name, planned(name)]).filter(([, version]) => version))
  const acceptsReference = consumer === undefined ? undefined : (name, reference, section, spec) => {
    const effective = edits.find(edit => edit.file === 'package.json' && edit.section === section && edit.name === reference)?.to ?? spec
    const range = effective === 'catalog:' ? workspace.edits.find(edit => edit.name === reference)?.to ?? catalogSpecs.get(reference) : effective
    return typeof range === 'string' && parses(range) && satisfies(expected.get(name), range)
  }
  const policy = constraints(members.includes(root) ? members : [root, ...members], workspace.text ?? workspaceText, expected, (name, spec) => respec(spec, expected.get(name), locks.importer.get(name), true).to, acceptsReference)
  edits.push(...policy.edits)
  const installRequired = dependencies(members, true).some(({ file, section, name, spec }) => {
    if (!expected.has(name) || PROTOCOL.test(spec) && !spec.startsWith('catalog:')) return false
    return lockedVersion(locks, file, section, name) !== expected.get(name)
  })
  const cohort = await cohortEdits(dir, (name) => (targets.has(name) ? planned(name) : null), once)
  edits.push(...cohort.edits)
  const moved = [...expected].filter(([name, version]) => version !== before(name))

  return {
    packages: names.map((name) => ({ name, ...targets.get(name), locked: before(name), effective: expected.get(name) ?? null })),
    expected: [...expected],
    evidence: (await Promise.all(moved.map(([name, version]) => once(`${name}@${version} evidence`, () => releaseEvidence(name, version))))).filter(Boolean),
    unmanaged: [...callerOwned].map((name) => ({ name, verified: false, reason: 'caller-owned protocol retained; no registry target' })),
    installRequired,
    held: [...targets].filter(([name, entry]) => !names.includes(name) || entry.target !== entry.latest)
      .map(([name, entry]) => ({ name, ...entry })),
    edits,
    warnings,
    files: { manifestText, pkg, members, workspaceText: policy.text, cohortText: cohort.text },
  }
}

// Cohort entries follow changed lock versions and their published source commits.
async function cohortEdits(dir, plannedVersion, once) {
  const path = join(dir, COHORT)
  if (!existsSync(path)) return { edits: [] }
  const text = readFileSync(path, 'utf8')
  const cohort = JSON.parse(text)
  const edits = []
  for (const [key, entry] of Object.entries(cohort.packages ?? {})) {
    const planned = entry?.name && plannedVersion(entry.name)
    if (!planned || entry.version === planned) continue
    const ref = await once(`${entry.name}@${planned} source ${entry.repository}`, () => sourceRef(entry.name, planned, entry.repository))
    edits.push({ file: COHORT, section: `packages.${key}`, name: entry.name, from: `${entry.version} ${entry.ref}`, to: `${planned} ${ref}`, version: planned, why: `${entry.name}@${planned} and its source commit` })
    cohort.packages[key] = { ...entry, version: planned, ref }
  }
  const indent = /^([ \t]+)"/m.exec(text)?.[1] ?? '  '
  return { edits, text: `${JSON.stringify(cohort, null, indent)}\n` }
}

// Source identity comes from npm gitHead or the owner release tag.
async function sourceRef(name, version, repository) {
  const url = `${REGISTRY}/${name.replace('/', '%2f')}/${version}`
  const response = await fetch(url)
  if (!response.ok) throw new Error(`GET ${url} answered ${response.status}`)
  const gitHead = (await response.json()).gitHead
  if (/^[0-9a-f]{40}$/.test(gitHead ?? '')) return gitHead
  const tags = [`refs/tags/${name}@${version}`, `refs/tags/v${version}`]
  const remote = repository ? out('git', ['ls-remote', '--tags', `https://github.com/${repository}.git`, ...tags], process.cwd()) : ''
  const refs = new Map(remote.split('\n').filter(Boolean).map((line) => line.split('\t').reverse()))
  // An annotated tag's peeled (^{}) entry names the commit; a lightweight tag names it directly.
  const ref = tags.flatMap((tag) => [refs.get(`${tag}^{}`), refs.get(tag)]).find(Boolean)
  if (!ref) throw new Error(`${name}@${version}: npm records no gitHead and ${repository || 'its repository'} has no ${tags.map((tag) => tag.slice(10)).join(' or ')} tag, so ${COHORT} cannot name its source commit`)
  return ref
}

// The title labels a plan; planHash identifies it.
export function titleOf(edits) {
  if (!edits.length) return 'chore(deps): verify the existing adoption'
  const names = [...new Set(edits.map((edit) => edit.name))]
  if (names.length > 1) return `chore(deps): adopt ${names.length} ${SCOPE}* packages`
  const pin = edits.find((edit) => edit.section !== 'peerDependencies') ?? edits[0]
  return `chore(deps): adopt ${pin.name} ${pin.version}`
}


export function planHash(edits, postPin = '') {
  const rows = edits.map(({ file, section, name, from, to }) => [file, section, name, from, to]).map((row) => JSON.stringify(row)).sort()
  if (postPin) rows.push(JSON.stringify(['post-pin', postPin]))
  return createHash('sha256').update(rows.join('\n')).digest('hex').slice(0, 16)
}

// ---- effects ----

const out = (cmd, argv, cwd) => execFileSync(cmd, argv, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim()
const run = (cmd, argv, cwd, env = {}) => spawnSync(cmd, argv, { cwd, stdio: 'inherit', env: { ...process.env, ...env } }).status === 0
const log = (line) => console.log(`adopt-stack: ${line}`)

export function writePlan(dir, result, restore = false) {
  const { members, manifestText, workspaceText, cohortText } = result.files
  for (const member of members.some(({ file }) => file === 'package.json') ? members : [{ file: 'package.json', text: manifestText }, ...members]) {
    const edits = result.edits.filter((edit) => edit.file === member.file)
    if (!edits.length) {
      if (restore) writeFileSync(join(dir, member.file), member.text)
      continue
    }
    const pkg = JSON.parse(member.text)
    for (const edit of edits) {
      const path = edit.path ?? [edit.section, edit.name]
      const parent = path.slice(0, -1).reduce((obj, key) => obj[key] ??= {}, pkg)
      parent[path.at(-1)] = edit.to
    }
    const indent = /^([ \t]+)"/m.exec(member.text)?.[1] ?? '  '
    writeFileSync(join(dir, member.file), `${JSON.stringify(pkg, null, indent)}\n`)
  }
  if (result.edits.some((edit) => edit.file === 'pnpm-workspace.yaml')) writeFileSync(join(dir, 'pnpm-workspace.yaml'), workspaceText)
  if (result.edits.some((edit) => edit.file === COHORT)) writeFileSync(join(dir, COHORT), cohortText)
}

// Preserve planned ranges while installing only unresolved targets with exact temporary specs.
export function install(dir, result) {
  const expected = new Map(result.expected)
  const pins = dependencies(result.files.members, true).filter(({ name, spec }) => expected.has(name) && (!PROTOCOL.test(spec) || spec.startsWith('catalog:')))
  if (existsSync(join(dir, 'pnpm-lock.yaml'))) {
    const locks = readLocks(dir)
    const forced = pins.filter(({ file, section, name }) => lockedVersion(locks, file, section, name) !== expected.get(name)).map(pin => ({ ...pin, to: expected.get(pin.name) }))
    const peerOnly = forced.filter(pin => pin.section === 'peerDependencies' && !PROTOCOL.test(pin.spec) && !dependencies(result.files.members).some(direct => direct.file === pin.file && direct.name === pin.name))
    // Like --save-peer, stage a development pin for peer-only candidates, then restore every caller range.
    if (forced.length) writePlan(dir, { ...result, edits: [...result.edits, ...forced, ...peerOnly.map(pin => ({ ...pin, section: 'devDependencies' }))] })
    try {
      if (!run('pnpm', ['install', '--no-frozen-lockfile'], dir)) throw new Error('pnpm could not install the selected candidates')
    } finally {
      if (forced.length) writePlan(dir, result, true)
    }
    if (!run('pnpm', ['dedupe'], dir)) throw new Error('pnpm dedupe failed')
  } else if (existsSync(join(dir, 'package-lock.json'))) {
    const targets = new Map()
    for (const { file, name } of pins) targets.set(file, [...new Set([...(targets.get(file) ?? []), `${name}@${expected.get(name)}`])])
    if (!run('npm', ['install', '--prefer-online', ...[...targets.values()].flat()], dir)) throw new Error('npm install failed for the new pins')
    writePlan(dir, result, true)
    if (!run('npm', ['install', '--package-lock-only', '--prefer-online'], dir)) throw new Error('npm could not lock the planned ranges')
  } else throw new Error('no pnpm-lock.yaml or package-lock.json to update')
}

/** Files under `dir` that differ from the index or are untracked, with a digest of each (null when deleted). */
function dirty(dir) {
  const list = (argv) => out('git', argv, dir).split('\0').filter(Boolean)
  const paths = new Set([...list(['diff', '--name-only', '-z', '--relative']), ...list(['ls-files', '--others', '--exclude-standard', '-z'])])
  return new Map([...paths].map((path) => [path, digest(join(dir, path))]))
}

/** A file's content digest; a symlink (pnpm links directories) by its target, a nested repository as itself. */
function digest(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return null
  if (stat.isSymbolicLink()) return `link:${readlinkSync(path)}`
  if (!stat.isFile()) return 'directory'
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/** Fingerprint tracked working bytes around normal commit hooks, without logging content. */
function trackedDigest(dir) {
  const files = out('git', ['ls-files', '-z'], dir).split('\0').filter(Boolean).sort()
  return createHash('sha256').update(JSON.stringify(files.map((file) => [file, digest(join(dir, file))]))).digest('hex')
}

// Return files changed by post-pin, including edits to already dirty pins.
function postPin(dir, command) {
  const before = dirty(dir)
  // Everything goes to stderr, so a --json plan on stdout stays parseable.
  console.error(`adopt-stack: post-pin: ${command}`)
  const ran = spawnSync('bash', ['-c', command], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  process.stderr.write(ran.stdout + ran.stderr)
  if (ran.status !== 0) {
    throw new Error(`post-pin \`${command}\` ${ran.status === null ? `died (${ran.signal ?? ran.error?.message})` : `exited ${ran.status}`}; nothing was committed:\n${`${ran.stdout}${ran.stderr}`.trim()}`)
  }
  return [...dirty(dir)].filter(([path, digest]) => before.get(path) !== digest).map(([path]) => path).sort()
}

/** The files `postPin` would change, run in a throwaway copy of `dir` holding the pinned manifest; no install runs. */
function previewPostPin(dir, result, command) {
  const copy = mkdtempSync(join(tmpdir(), 'adopt-stack-post-pin-'))
  try {
    cpSync(dir, copy, { recursive: true, filter: (source) => !/(^|[\\/])(\.git|node_modules)$/.test(source) })
    // The copy's index records the tree before the pins, like the caller's checkout.
    if (!run('git', ['init', '-q'], copy) || !run('git', ['add', '-A'], copy)) throw new Error('could not prepare the post-pin preview copy')
    writePlan(copy, result)
    return postPin(copy, command)
  } finally {
    rmSync(copy, { recursive: true, force: true })
  }
}

function body(result, gate, hash, outcome, head, synced) {
  const rows = result.edits.map((e) => `| \`${e.name}\` | ${e.file} ${e.section} | \`${e.from}\` | \`${e.to}\` | ${e.why} |`)
  return [
    `Adopts the newest ${SCOPE}* releases (agent-eval scripts/adopt-stack.mjs, run by .github/workflows/adopt-stack.yml).`,
    '',
    '| package | where | from | to | why |', '|---|---|---|---|---|', ...rows, '',
    ...(result.resolved?.length ? ['| package | importer | expected | lock | installed |', '|---|---|---|---|---|', ...result.resolved.map((row) => `| ${row.name} | ${row.file} | ${row.expected ?? row.source} | ${row.locked ?? 'unverified'} | ${row.installed ?? row.reason} |`), ''] : []),
    ...(synced.command ? [`Post-pin: \`${synced.command}\` ${synced.files.length ? `changed ${synced.files.map((file) => `\`${file}\``).join(', ')}` : 'changed no files'}.`, ''] : []),
    `Gate: \`${gate}\` on ${head.slice(0, 12)}: ${outcome === 'gate-fail' ? 'failed' : 'passed'}.`,
    ...result.evidence.map((entry) => `${verdict(entry)}.`),
    ...(result.isolated ?? []).map(({ name, target, why }) => `Held back: \`${name}@${target}\`, ${why}.`),
    '',
    `<!-- adopt-stack:plan=${hash} result=${outcome} -->`,
  ].join('\n')
}

const verdict = ({ name, version, run, refused }) => `\`${name}@${version}\` release evidence${run ? ` ${run}` : ''}: ${refused ? `refused, ${refused}` : 'passed'}`

export const UPDATER_DRAFT_MARKER = '<!-- adopt-stack:draft=gate-fail -->'
const SETTLE_MS = 30_000
const MAX_READS = 6
const SETTLE_POLL_MS = 1_000

/** A failed legacy draft without explicit updater ownership remains held. */
export function isManuallyHeldDraft(open, previous) {
  return Boolean(previous?.isDraft && !(open?.isDraft && open.body.includes(UPDATER_DRAFT_MARKER) && previous.body.includes(UPDATER_DRAFT_MARKER)))
}

// Bracket HTTP PR reads with authoritative refs; never mutate an unsettled or moved proposal.
// Merge still requires its expected head and captured default.
export async function readPushedProposal(dir, number, expectedHead, defaultBranch, readProposal) {
  const deadline = Date.now() + SETTLE_MS
  const command = (cmd, argv) => {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new Error(`#${number} PR head settlement exceeded ${SETTLE_MS} ms; no metadata or merge attempted`)
    return execFileSync(cmd, argv, { cwd: dir, encoding: 'utf8', timeout: Math.min(10_000, remaining), stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  }
  const remoteHead = () => {
    const actual = command('git', ['ls-remote', 'origin', `refs/heads/${ADOPTION_BRANCH}`]).split(/\s/)[0]
    if (!/^[0-9a-f]{40}$/.test(actual)) throw new Error(`#${number} authoritative proposal ref is unknown (expected ${expectedHead}, observed ${actual || 'empty'}); no metadata or merge attempted`)
    if (actual !== expectedHead) throw new Error(`#${number} moved after the gate: authoritative branch expected ${expectedHead}, observed ${actual}; no metadata or merge attempted`)
  }
  const read = readProposal ?? (() => JSON.parse(command(GH, ['api', `repos/{owner}/{repo}/pulls/${number}`])))
  let observed = 'unknown'
  for (let attempt = 1; attempt <= MAX_READS; attempt += 1) {
    remoteHead()
    const controller = new AbortController()
    const remaining = deadline - Date.now()
    let timer
    let raw
    try {
      raw = await Promise.race([
        read({ signal: controller.signal }),
        new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error(`#${number} PR read deadline exceeded; no metadata or merge attempted`)) }, Math.max(1, remaining)) }),
      ])
    } finally {
      clearTimeout(timer)
      controller.abort()
    }
    remoteHead()
    const proposal = raw && { headRefOid: raw.head?.sha, headRefName: raw.head?.ref, baseRefName: raw.base?.ref, state: raw.state, isDraft: raw.draft, body: raw.body ?? '' }
    if (!proposal || !/^[0-9a-f]{40}$/.test(proposal.headRefOid ?? '') || typeof proposal.isDraft !== 'boolean' || typeof proposal.body !== 'string') throw new Error(`#${number} PR head/state response is unknown; no metadata or merge attempted`)
    if (proposal.state !== 'open' || proposal.headRefName !== ADOPTION_BRANCH || proposal.baseRefName !== defaultBranch) throw new Error(`#${number} proposal scope changed (state ${proposal.state}, head ${proposal.headRefName}, base ${proposal.baseRefName}); no metadata or merge attempted`)
    if (proposal.headRefOid === expectedHead) return proposal
    observed = proposal.headRefOid
    console.log(`adopt-stack: #${number} PR head ${observed} differs from stable pushed branch ${expectedHead}; settlement read ${attempt}/${MAX_READS}`)
    if (attempt < MAX_READS && Date.now() + SETTLE_POLL_MS < deadline) await new Promise((done) => setTimeout(done, SETTLE_POLL_MS))
    else break
  }
  throw new Error(`#${number} PR head did not settle (expected ${expectedHead}, last PR ${observed}, branch remained expected); no metadata or merge attempted`)
}

/** Whether this updater alone wrote every commit after `base`, so the branch may be rebuilt. */
const updaterWrote = (dir, base, head) => out('git', ['log', '--format=%ae', `${base}..${head}`], dir).split('\n').every((email) => !email || email === BOT_EMAIL)

/** Preserve an open proposal's history. Restart from the default (`replaces` leases the push) when no PR is open, since the branch outlived another's squash merge, or when an open proposal only this updater wrote no longer merges. */
export function prepareBranch(dir, defaultBranch, proposalOpen = true) {
  if (out('git', ['status', '--porcelain'], dir)) throw new Error('caller checkout is dirty; nothing was reset or discarded')
  if (out('git', ['rev-parse', '--is-shallow-repository'], dir) === 'true' && !run('git', ['fetch', '--unshallow', 'origin'], dir)) throw new Error('could not obtain complete proposal/default history; no merge was attempted')
  const base = out('git', ['rev-parse', 'HEAD'], dir)
  const current = out('git', ['ls-remote', 'origin', `refs/heads/${defaultBranch}`], dir).split(/\s/)[0]
  if (current !== base) throw new Error(`${defaultBranch} moved before planning; start from its fresh head`)
  const existing = out('git', ['ls-remote', 'origin', `refs/heads/${BRANCH}`], dir).split(/\s/)[0]
  const merged = existing && proposalOpen && run('git', ['fetch', '-q', 'origin', `refs/heads/${BRANCH}`], dir)
    && run('git', ['switch', '--detach', 'FETCH_HEAD'], dir) && run('git', [...BOT, 'merge', '--no-edit', base], dir)
  if (existing && proposalOpen && !merged) {
    run('git', ['merge', '--abort'], dir)
    if (!updaterWrote(dir, base, existing)) {
      throw new Error(`could not normally merge ${defaultBranch} into ${BRANCH}; resolve its retained conflicts before retrying, no history was rewritten`)
    }
  }
  if (!merged && !run('git', ['switch', '-C', BRANCH, base], dir)) throw new Error(`could not create ${BRANCH} from ${defaultBranch}`)
  return { base, proposal: Boolean(out('git', ['diff', '--name-only', base], dir)), replaces: merged ? '' : existing }
}

/** Write, install and commit one plan, then gate that commit. `error` says why it never reached the gate. */
function qualify(dir, result, { consumer, gate, postPin: command }) {
  const synced = { command, files: [] }
  try {
    writePlan(dir, result)
    install(dir, result)
    if (command) synced.files = postPin(dir, command)
    result.resolved = resolvedVersions(dir, new Map(result.expected), { consumer })
  } catch (error) {
    return { synced, gated: false, error }
  }
  for (const row of result.resolved) log(`resolved ${row.file} ${row.name}: ${row.verified ? `lock=${row.locked} installed=${row.installed}` : row.reason}`)
  preparePlaywrightBrowsers(dir)
  const files = [...result.files.members.map(({ file }) => file), 'pnpm-workspace.yaml', COHORT, 'pnpm-lock.yaml', 'package-lock.json'].filter((file) => existsSync(join(dir, file)))
  // -A stages a file the post-pin command deleted.
  if (!run('git', ['add', '-A', '--', ...new Set([...files, ...synced.files])], dir)) throw new Error('could not stage the adoption')
  const committedTree = trackedDigest(dir)
  if (out('git', ['diff', '--cached', '--name-only'], dir) && !run('git', [...BOT, 'commit', '-q', '-m', titleOf(result.edits)], dir)) throw new Error('commit failed')
  if (out('git', ['status', '--porcelain', '--untracked-files=no'], dir) || trackedDigest(dir) !== committedTree) throw new Error('commit hooks changed the planned tree; retained locally, no push or merge was attempted')
  const head = out('git', ['rev-parse', 'HEAD'], dir)
  log(`gate: ${gate}`)
  const gated = run('bash', ['-c', gate], dir)
  if (out('git', ['status', '--porcelain', '--untracked-files=no'], dir) || trackedDigest(dir) !== committedTree || out('git', ['rev-parse', 'HEAD'], dir) !== head) throw new Error('gate changed the committed head or tree; retained locally, no push or merge was attempted')
  if (gated) result.resolved = resolvedVersions(dir, new Map(result.expected), { consumer })
  return { synced, head, gated }
}

/**
 * Split `names`, which fail together, into those that work and those held back. A half that works is
 * kept and the next half is tried on top of it, so k bad names among n cost about k*log2(n) trials,
 * and a name that fails only beside a kept one is still held.
 */
async function split(names, works) {
  const held = []
  const add = async (kept, group, fails) => {
    if (!fails && await works([...kept, ...group])) return [...kept, ...group]
    if (group.length === 1) {
      held.push(group[0])
      return kept
    }
    const half = group.length >> 1
    const first = await add(kept, group.slice(0, half), false)
    return add(first, group.slice(half), first.length === kept.length + half)
  }
  await add([], names, true)
  return held
}

/**
 * The part of a failed plan that passes, committed and gated on `base`, or null when that is nothing.
 * The checkout was clean when the run began, so each trial may reset to `base`. A person's commits on
 * the proposal, or a base that fails its own gate, leave the whole plan as the caller found it.
 */
export async function adoptRest(dir, whole, { base, packages, consumer, gate, reads, postPin: command }, start) {
  // The run so far planned, installed and gated once, so it is the first estimate of one more trial.
  let longest = process.uptime() * 1000
  const noTime = () => process.uptime() * 1000 + longest > ISOLATE_MS
  if (!updaterWrote(dir, base, start)) return null
  const reset = (to) => {
    if (!run('git', ['reset', '-q', '--hard', to], dir) || !run('git', ['clean', '-fdq'], dir)) throw new Error(`could not reset the checkout to ${to}`)
  }
  const planned = async (names) => {
    try {
      return await plan(dir, names, { consumer, reads })
    } catch (error) {
      log(`${names.join(', ') || 'the whole adoption'}: could not be planned, ${error.message}`)
      return null
    }
  }
  reset(base)
  const plain = start === base ? whole : await planned(packages)
  if (!plain) return null
  const asked = new Map(packages.map((entry) => [entry.replace(/(?<=.)@[^@]+$/, ''), entry]))
  const candidates = plain.packages.filter(({ name, locked, effective }) => effective !== locked || plain.edits.some((edit) => edit.name === name))
  if (candidates.length < 2) return null
  if (noTime()) {
    log(`${candidates.length} packages fail together, and this run has no time to find which`)
    return null
  }
  log(`${candidates.length} packages fail together; finding which`)
  const frozen = existsSync(join(dir, 'pnpm-lock.yaml')) ? ['pnpm', ['install', '--frozen-lockfile']] : ['npm', ['ci']]
  if (!run(...frozen, dir) || !run('bash', ['-c', gate], dir)) {
    log(`${base.slice(0, 12)} fails the gate with nothing adopted, so no package is to blame`)
    return null
  }
  let best = null
  const untried = new Set()
  const works = async (names) => {
    const began = process.uptime() * 1000
    reset(base)
    const result = noTime() ? null : await planned(names.map((name) => asked.get(name) ?? name))
    if (!result) {
      names.forEach((name) => untried.add(name))
      return false
    }
    names.forEach((name) => untried.delete(name))
    if (!result.edits.length && !result.installRequired) return true
    const state = qualify(dir, result, { consumer, gate, postPin: command })
    longest = Math.max(longest, process.uptime() * 1000 - began)
    if (state.gated) best = { result, ...state }
    log(`${names.join(', ')}: ${state.gated ? 'passed' : state.error?.message ?? 'failed the gate'}`)
    return state.gated
  }
  const held = await split(candidates.map(({ name }) => name), works)
  if (!best) return null
  reset(best.head)
  best.result.isolated = candidates.filter(({ name }) => held.includes(name)).map(({ name, target }) => ({ name, target, why: untried.has(name) ? 'which this run could not try' : 'because its install or the gate fails with it' }))
  return best
}

async function deliver(dir, result, opts) {
  const { gate, postPin: command, defaultBranch, merge, base, deployWorkflow } = opts
  let { replaces } = opts
  const gh = (argv) => out(GH, argv, dir)
  const open = JSON.parse(gh(['pr', 'list', '--head', BRANCH, '--base', defaultBranch, '--state', 'open', '--json', 'number,body,isDraft']))[0]
  const start = out('git', ['rev-parse', 'HEAD'], dir)
  const remote = out('git', ['ls-remote', 'origin', `refs/heads/${BRANCH}`], dir).split(/\s/)[0]

  let tried = qualify(dir, result, opts)
  if (!tried.gated) {
    const rest = await adoptRest(dir, result, opts, start)
    if (rest) {
      tried = rest
      result = rest.result
      // Trials start from the default branch, so an open proposal is rebuilt under a lease.
      replaces = remote
      for (const { name, target, why } of result.isolated) console.error(`adopt-stack: warning: held back ${name}@${target}, ${why}`)
    } else if (tried.error) throw tried.error
    else if (!run('git', ['reset', '-q', '--hard', tried.head], dir)) throw new Error(`could not return to the failed candidate ${tried.head}`)
  }
  const { head, synced, gated } = tried
  const title = titleOf(result.edits)
  const hash = planHash(result.edits, command)
  // Refused release evidence holds a passing candidate as a draft, like a failed gate.
  const refused = result.evidence.filter((entry) => entry.refused)
  const green = gated && !refused.length
  const outcome = green ? 'pass' : gated ? 'evidence-refused' : 'gate-fail'

  if (!run('git', ['push', '-q', ...(replaces ? [`--force-with-lease=refs/heads/${BRANCH}:${replaces}`] : []), 'origin', `HEAD:refs/heads/${BRANCH}`], dir)) throw new Error('push failed')
  const bodyFile = join(mkdtempSync(join(tmpdir(), 'adopt-stack-body-')), 'body.md')
  const draftMarker = UPDATER_DRAFT_MARKER
  const previous = open ? await readPushedProposal(dir, open.number, head, defaultBranch) : null
  // Only drafts created by this updater are promoted. Preserve manual holds, including ones added while the gate ran.
  let manualDraft = isManuallyHeldDraft(open, previous)
  writeFileSync(bodyFile, body(result, gate, hash, outcome, head, synced)
    + (!green && !manualDraft ? `\n\n${draftMarker}\n` : ''))
  const promoteDraft = green && previous?.isDraft && !manualDraft
  let number = open?.number
  // Updating these two fields requires only the pull resource, including on CLI versions that still query Projects (classic).
  const updateBody = (...fields) => gh(['api', '--method', 'PATCH', `repos/{owner}/{repo}/pulls/${number}`, '--silent', '-F', `body=@${bodyFile}`, ...fields])
  const titleField = ['-f', `title=${title}`]
  if (number && !promoteDraft) updateBody(...titleField)
  else if (!number) {
    gh(['pr', 'create', '--head', BRANCH, '--base', defaultBranch, '--title', title, '--body-file', bodyFile, ...(!green ? ['--draft'] : [])])
    number = JSON.parse(gh(['pr', 'list', '--head', BRANCH, '--base', defaultBranch, '--state', 'open', '--json', 'number']))[0].number
  }
  const proposal = await readPushedProposal(dir, number, head, defaultBranch)
  const newlyHeldDraft = proposal.isDraft && (previous ? !previous.isDraft : green)
  if (newlyHeldDraft) {
    manualDraft = true
    // A hold observed after recording a failed gate belongs to its maintainer.
    // Do not leave our marker behind for the next green run to claim it.
    if (!green) {
      writeFileSync(bodyFile, body(result, gate, hash, outcome, head, synced))
      updateBody(...titleField)
    }
  }
  if (!manualDraft && proposal.isDraft !== !green) gh(['pr', 'ready', String(number), ...(!green ? ['--undo'] : [])])
  const current = await readPushedProposal(dir, number, head, defaultBranch)
  if (green && current.isDraft) manualDraft = true
  // Retain the failed-draft marker if readiness fails, so a later run can recover.
  if (promoteDraft && !manualDraft) updateBody(...titleField)
  log(`${open ? 'updated' : 'opened'} #${number}: ${title}`)

  const comment = (text) => gh(['pr', 'comment', String(number), '--body', text])
  if (!green) {
    const why = gated ? refused.map(verdict).join('; ') : `Gate \`${gate}\` failed on ${head.slice(0, 12)}`
    comment(`${why}. Left open; the next run re-checks it.`)
    throw new Error(`#${number} ${gated ? `is held: ${why}` : 'failed its gate'}`)
  }
  if (manualDraft) return log(`#${number} remains a manually held draft; no merge attempted`)
  if (!merge) return log('merge is off; left open')
  const merged = await mergeWhenApproved(dir, number, head, base, defaultBranch)
  if (merged.moved) {
    // Closed, so the next run does not mistake it for an in-flight proposal.
    gh(['pr', 'close', String(number), '--comment', `Gate passed, but ${defaultBranch} moved from ${base.slice(0, 12)} to ${merged.moved.slice(0, 12)}; the next run re-gates on the new head.`])
    return log(`${defaultBranch} moved after the gate; closed #${number} for a re-gate`)
  }
  if (merged.refusal) {
    writeFileSync(bodyFile, body(result, gate, hash, 'merge-refused', head, synced))
    updateBody()
    comment(`Gate passed on ${head.slice(0, 12)}, but ${merged.why}:\n\n\`\`\`\n${merged.refusal}\n\`\`\`\n\nNo admin merge or protection bypass was attempted.`)
    throw new Error(`merging #${number} failed: ${merged.why}`)
  }
  const state = JSON.parse(gh(['pr', 'view', String(number), '--json', 'mergedAt,mergeCommit']))
  if (!state.mergedAt || !/^[0-9a-f]{40}$/.test(state.mergeCommit?.oid ?? '')) throw new Error(`merge command returned success but #${number} has no confirmed merge commit`)
  log(`merged #${number} as ${state.mergeCommit.oid}`)
  if (deployWorkflow) {
    if (!run(GH, ['workflow', 'run', deployWorkflow, '--ref', defaultBranch], dir)) throw new Error(`#${number} merged as ${state.mergeCommit.oid}, but deploy dispatch ${deployWorkflow} failed; source merge succeeded, deployment is unconfirmed`)
    log(`dispatched existing deploy workflow ${deployWorkflow} on ${defaultBranch} after merge ${state.mergeCommit.oid}; served revision remains the deploy workflow's proof`)
  }
}

/**
 * Merge `head` while the default branch still sits at `base`, the tree the gate passed. A policy
 * refusal under REVIEW_REQUIRED waits for the approval bot (retried every POLL_MS up to WAIT_MS);
 * any other refusal, an unreadable decision or a moved head returns at once, and a moved base
 * closes the pull request for a re-gate. Returns {} when merged, { moved }, or { refusal, why }.
 */
export async function mergeWhenApproved(dir, number, head, base, defaultBranch) {
  const deadline = Date.now() + WAIT_MS
  for (;;) {
    const remote = out('git', ['ls-remote', 'origin', `refs/heads/${defaultBranch}`], dir).split(/\s/)[0]
    if (remote !== base) return { moved: remote }
    const merged = spawnSync(GH, ['pr', 'merge', String(number), '--squash', '--delete-branch', '--match-head-commit', head], { cwd: dir, encoding: 'utf8' })
    if (merged.status === 0) return {}
    const refusal = (merged.stderr || merged.stdout).trim()
    if (!POLICY.test(refusal) || reviewDecision(dir, number) !== 'REVIEW_REQUIRED') return { refusal, why: 'the merge was refused' }
    if (Date.now() + POLL_MS >= deadline) return { refusal, why: `the required approval had not landed after ${WAIT_MS / 60_000} min` }
    log(`#${number} awaits a required approval; retrying the merge in ${POLL_MS / 1000} s`)
    await new Promise((done) => setTimeout(done, POLL_MS))
  }
}

/** The pull request's review decision, or null when gh cannot read it. */
function reviewDecision(dir, number) {
  const viewed = spawnSync(GH, ['pr', 'view', String(number), '--json', 'reviewDecision'], { cwd: dir, encoding: 'utf8' })
  try {
    return viewed.status === 0 ? JSON.parse(viewed.stdout).reviewDecision : null
  } catch {
    return null
  }
}

function options(argv) {
  const value = (flag, fallback) => {
    const indices = argv.flatMap((arg, index) => arg === flag || arg.startsWith(`${flag}=`) ? [index] : [])
    if (indices.length > 1) throw new Error(`${flag} must be supplied only once`)
    if (!indices.length) return fallback
    const index = indices[0]
    return argv[index] === flag ? (argv[index + 1]?.startsWith('--') ? '' : argv[index + 1] ?? '') : argv[index].slice(flag.length + 1)
  }
  return {
    dir: resolve(value('--dir', '.')),
    consumer: value('--consumer', undefined),
    packages: value('--packages', '').split(/[\s,]+/).filter(Boolean),
    gate: value('--gate', '').trim(),
    postPin: value('--post-pin', '').trim(),
    deployWorkflow: value('--deploy-workflow', '').trim(),
    defaultBranch: value('--default-branch', 'main'),
    merge: argv.includes('--merge'),
    dryRun: argv.includes('--dry-run'),
    json: argv.includes('--json'),
  }
}

async function main() {
  const opts = options(process.argv.slice(2))
  if (!opts.dryRun && !opts.gate) throw new Error('--gate is required without --dry-run')
  if (!opts.dryRun) {
    const open = JSON.parse(out(GH, ['pr', 'list', '--head', BRANCH, '--base', opts.defaultBranch, '--state', 'open', '--limit', '1', '--json', 'number'], opts.dir)).length > 0
    Object.assign(opts, prepareBranch(opts.dir, opts.defaultBranch, open))
  }
  opts.reads = new Map()
  const result = await plan(opts.dir, opts.packages, opts)
  if (opts.dryRun && opts.postPin && (result.edits.length || result.installRequired)) {
    result.postPin = { command: opts.postPin, changed: previewPostPin(opts.dir, result, opts.postPin) }
  }
  const { files: _files, ...printable } = result
  if (opts.json) {
    console.log(JSON.stringify(printable, null, 2))
    if (opts.dryRun) return
  } else {
    for (const p of result.packages) log(`${p.name}: npm latest ${p.latest}${p.target !== p.latest ? `, held at ${p.target} (${p.why})` : ''}${p.effective !== p.target ? `, effective ${p.effective ?? 'unknown'} (caller-owned range/protocol retained)` : ''}`)
    for (const h of result.held) if (!result.packages.some((p) => p.name === h.name)) log(`${h.name}: sibling moves to ${h.target} (${h.why})`)
    for (const e of result.edits) log(`${e.file} ${e.section} ${e.name}: ${e.from} -> ${e.to} (${e.why})`)
    for (const entry of result.evidence) log(verdict(entry))
    if (result.postPin) log(`post-pin would change ${result.postPin.changed.join(', ') || 'no files'} (given the pinned manifest, without an install)`)
  }
  for (const warning of result.warnings) console.error(`adopt-stack: warning: ${warning}`)
  if (!result.edits.length && !result.installRequired && !opts.proposal) return log('nothing to adopt; effective lock versions match the plan')
  const held = result.evidence.some((entry) => entry.refused)
  if (opts.dryRun) return log(`dry run: would open "${titleOf(result.edits)}" (plan ${planHash(result.edits, opts.postPin)})${held ? ' as a draft held by its release evidence' : ''}${opts.gate ? `, gate it with \`${opts.gate}\`` : ''}${opts.merge && !held ? ' and merge it when green' : ''}; nothing was changed`)
  await deliver(opts.dir, result, opts)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`adopt-stack: ${error.message}`)
    process.exit(1)
  })
}
