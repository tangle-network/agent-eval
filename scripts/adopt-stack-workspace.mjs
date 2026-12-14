// The caller's existing workspace manifests, install constraints and resolutions.
// No dependency is installed to plan: pnpm itself enumerates its workspaces.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pnpmLockDocuments } from './pnpm-lock-walk.mjs'

const SCOPE = '@tangle-network/'
const SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies']
const exact = /^\d+\.\d+\.\d+$/
const protocol = /^(workspace|catalog|npm|file|link|git|github|https?):/

export function manifests(dir) {
  const paths = new Set(['package.json'])
  if (existsSync(join(dir, 'pnpm-workspace.yaml'))) {
    const listed = execFileSync('pnpm', ['--recursive', 'list', '--depth', '-1', '--json'], { cwd: dir, encoding: 'utf8' })
    for (const member of JSON.parse(listed)) {
      const path = relative(resolve(dir), resolve(member.path))
      if (path.startsWith('..') || path.startsWith('/')) throw new Error(`workspace outside caller: ${member.path}`)
      paths.add(join(path, 'package.json'))
    }
  } else if (existsSync(join(dir, 'package-lock.json'))) {
    const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'))
    for (const path of Object.keys(lock.packages ?? {})) {
      if (path && !path.split('/').includes('node_modules') && existsSync(join(dir, path, 'package.json'))) paths.add(join(path, 'package.json'))
    }
  }
  return [...paths].sort().map((file) => {
    const text = readFileSync(join(dir, file), 'utf8')
    return { file, text, pkg: JSON.parse(text) }
  })
}

/** Select one real workspace member without replacing its owning workspace. */
export function consumerMembers(dir, members, consumer) {
  if (consumer === undefined) return members
  if (typeof consumer !== 'string' || !consumer || isAbsolute(consumer)) throw new Error('consumer must be a directory relative to the workspace root')
  const path = relative(resolve(dir), resolve(dir, consumer))
  const member = members.find(({ file }) => file === join(path, 'package.json'))
  if (!member || path === '..' || path.startsWith(`..${sep}`)) throw new Error(`unknown workspace consumer: ${consumer}`)
  const actual = relative(realpathSync(dir), realpathSync(join(dir, dirname(member.file))))
  if (isAbsolute(actual) || actual === '..' || actual.startsWith(`..${sep}`)) throw new Error(`consumer is outside the workspace: ${consumer}`)
  return [member]
}

export function dependencies(members, includePeers = false) {
  return members.flatMap(({ file, pkg }) => (includePeers ? [...SECTIONS, 'peerDependencies'] : SECTIONS).flatMap((section) =>
    Object.entries(pkg[section] ?? {}).filter(([name]) => name.startsWith(SCOPE) && name !== pkg.name)
      .map(([name, spec]) => ({ file, section, name, spec }))))
}

/** Every pnpm importer, including leaves; keep root/catalog maps for callers. */
export function readLocks(dir) {
  const importers = new Map()
  const catalog = new Map()
  const importer = new Map()
  const rows = []
  let format = null
  const record = (map, name, raw) => {
    const version = String(raw).replace(/^['"]|['"]$/g, '').replace(/\(.*$/, '')
    if (exact.test(version)) map.set(name, version)
    return version
  }
  if (existsSync(join(dir, 'pnpm-lock.yaml'))) {
    format = 'pnpm'
    const entries = pnpmLockDocuments(readFileSync(join(dir, 'pnpm-lock.yaml'), 'utf8')).flat()
    for (const { path, value } of entries) {
      const depth = path.length - 1
      if (path[depth] !== 'version' || !value) continue
      if (path[0] === 'catalogs' && depth === 3) {
        const version = value.replace(/\(.*$/, '')
        const old = catalog.get(path[2])
        if (exact.test(version) && (!old || version.localeCompare(old, undefined, { numeric: true }) < 0)) catalog.set(path[2], version)
      } else if (path[0] === 'importers' && depth === 4 && SECTIONS.includes(path[2])) {
        const versions = importers.get(path[1]) ?? new Map()
        const version = record(versions, path[3], value)
        importers.set(path[1], versions)
        rows.push({ importer: path[1], section: path[2], name: path[3], version })
      }
    }
    for (const [name, version] of importers.get('.') ?? []) importer.set(name, version)
  } else if (existsSync(join(dir, 'package-lock.json'))) {
    format = 'npm'
    const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'))
    for (const [key, entry] of Object.entries(lock.packages ?? {})) {
      const match = /^(?:(.*?)\/)?node_modules\/((?:@[^/]+\/)?[^/]+)$/.exec(key)
      if (!match || !entry?.version) continue
      const versions = importers.get(match[1] || '.') ?? new Map()
      record(versions, match[2], entry.version)
      importers.set(match[1] || '.', versions)
    }
    for (const [name, version] of importers.get('.') ?? []) importer.set(name, version)
  }
  const other = ['yarn.lock', 'bun.lock', 'bun.lockb'].find((file) => existsSync(join(dir, file)))
  const present = existsSync(join(dir, 'pnpm-lock.yaml')) || existsSync(join(dir, 'package-lock.json'))
  const unread = present ? (!importer.size && !catalog.size && !rows.length ? 'the lockfile records no dependency version this script can read' : null)
    : other ? `${other} is a lockfile this script cannot read` : null
  return { importer, importers, catalog, rows, unread, format }
}

export function lockedVersion(locks, file, section, name) {
  const importer = dirname(file) === '.' ? '.' : dirname(file)
  return locks.format === 'pnpm' ? locks.rows.find((row) => row.importer === importer && (section === 'peerDependencies' || row.section === section) && row.name === name)?.version
    : locks.importers.get(importer)?.get(name) ?? locks.importer.get(name)
}

const packageOf = (key) => /^(@tangle-network\/[\w.-]+)$/.exec(key)?.[1]

/** Rewrite direct pins only. A separately pinned parent can keep its own resolution. */
export function constraints(members, workspaceText, targets, edit, acceptsReference) {
  const edits = []
  const change = (file, section, name, spec, path) => {
    const target = targets.get(name)
    const to = target && edit(name, spec)
    if (to && to !== spec) edits.push({ file, section, name, from: spec, to, version: target, why: 'follows the effective workspace pin', path })
    return to
  }
  const override = (key, value, file, section, path) => {
    // pnpm's $ references follow an existing direct spec, including parent>child selectors.
    if (typeof value === 'string' && value.startsWith('$')) {
      const reference = value.slice(1)
      const root = members.find(({ file }) => file === 'package.json').pkg
      const specs = SECTIONS.filter(section => Object.hasOwn(root[section] ?? {}, reference))
      if (!specs.length) throw new Error(`${file} ${section}: override ${key} references missing root direct dependency ${reference}`)
      if (acceptsReference && [...targets.keys()].some(name => key.includes(name) && specs.some(section => !acceptsReference(name, reference, section, root[section][reference])))) {
        throw new Error(`${file} ${section}: override ${key} root reference ${value} does not admit the selected target; reconcile the root policy explicitly`)
      }
      return null
    }
    const name = packageOf(key)
    if (!name) {
      // An exact override for one external release is independent of the importer.
      // Changing it would also upgrade that parent's private dependency.
      const [, parent, child] = /^((?:@[\w.-]+\/)?[\w.-]+)@\d+\.\d+\.\d+>(@tangle-network\/[\w.-]+)$/.exec(key) ?? []
      if (parent && typeof value === 'string' && exact.test(value) && targets.has(child)
        && !targets.has(parent) && !members.some(({ pkg }) => pkg.name === parent)) return null
      if ([...targets.keys()].some((n) => key.includes(n))) throw new Error(`${file} ${section} override selector ${key} needs explicit reconciliation; no green plan is possible`)
      return null
    }
    if (typeof value !== 'string') throw new Error(`${file} ${section} ${key}: nested overrides are unsupported`)
    return change(file, section, name, value, path)
  }
  const age = (value, file, section, path) => {
    if (typeof value !== 'string') throw new Error(`${file} ${section}: expected release-age string`)
    for (const [name, target] of targets) {
      if (!value.startsWith(`${name}@`)) continue
      const qualifier = value.slice(name.length + 1)
      if (!exact.test(qualifier)) throw new Error(`${file} ${section}: release-age qualifier ${value} needs explicit reconciliation`)
      const to = `${name}@${target}`
      if (to !== value) edits.push({ file, section, name, from: value, to, version: target, why: 'moves the existing version-qualified release-age exemption', path })
      return to
    }
    return null
  }
  for (const { file, pkg } of members) {
    for (const [key, value] of Object.entries(pkg.pnpm?.overrides ?? {})) override(key, value, file, 'pnpm.overrides', ['pnpm', 'overrides', key])
    for (const field of ['minimumReleaseAgeExclude', 'minimumReleaseAgeExcludes']) {
      for (const [i, value] of (pkg.pnpm?.[field] ?? []).entries()) age(value, file, `pnpm.${field}`, ['pnpm', field, i])
    }
  }
  let block = null
  const yaml = (workspaceText ?? '').split('\n').map((line, index) => {
    const top = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line)
    if (top) {
      block = top[1]
      if (['overrides', 'minimumReleaseAgeExclude', 'minimumReleaseAgeExcludes'].includes(block) && top[2] && !top[2].startsWith('#')) throw new Error(`pnpm-workspace.yaml ${block}: use block syntax so existing pins can be reconciled`)
      return line
    }
    if (block === 'overrides') {
      const m = /^(  )(['"]?)([^'"#]+?)\2(\s*:\s*)(['"]?)([^'"#]+?)\5(\s*(?:#.*)?)$/.exec(line)
      if (!m) {
        if (line.includes(SCOPE)) throw new Error(`pnpm-workspace.yaml overrides line ${index + 1}: unsupported selector syntax`)
        return line
      }
      const to = override(m[3], m[6], 'pnpm-workspace.yaml', `overrides line ${index + 1}`)
      return to ? `${m[1]}${m[2]}${m[3]}${m[2]}${m[4]}${m[5]}${to}${m[5]}${m[7]}` : line
    }
    if (block === 'minimumReleaseAgeExclude' || block === 'minimumReleaseAgeExcludes') {
      const m = /^(\s+-\s*)(['"]?)([^'"#]+?)\2(\s*(?:#.*)?)$/.exec(line)
      const to = m && age(m[3], 'pnpm-workspace.yaml', `${block} line ${index + 1}`)
      return to ? `${m[1]}${m[2]}${to}${m[2]}${m[4]}` : line
    }
    return line
  }).join('\n')
  return { edits, text: workspaceText === null ? null : yaml }
}

function installedPackage(dir, file, name) {
  let path = dirname(resolve(dir, file))
  for (;;) {
    const manifest = join(path, 'node_modules', ...name.split('/'), 'package.json')
    if (existsSync(manifest)) {
      const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
      if (pkg.name !== name) throw new Error(`${file}: ${name} resolves to ${pkg.name}`)
      return { pkg, manifest: realpathSync(manifest) }
    }
    if (path === resolve(dir)) return null
    const parent = dirname(path)
    if (parent === path) return null
    path = parent
  }
}

export function installedVersion(dir, file, name) {
  return installedPackage(dir, file, name)?.pkg.version ?? null
}

/** Prepare only the browsers declared by the installed caller, in its current
 * cache/HOME. The package lock and each importer, not the host CLI, own the
 * Playwright revision. No dependency or browser is installed when absent. */
export function preparePlaywrightBrowsers(dir) {
  const names = ['playwright', '@playwright/test', 'playwright-core']
  const declared = manifests(dir).flatMap(({ file, pkg }) => SECTIONS.flatMap(section =>
    names.filter(name => pkg[section]?.[name]).map(name => ({ file, section, name }))))
  if (!declared.length) return []
  const manager = existsSync(join(dir, 'pnpm-lock.yaml')) ? 'pnpm' : 'npm'
  if (manager === 'npm' && !existsSync(join(dir, 'package-lock.json'))) throw new Error('Playwright preparation requires the callers existing lockfile')
  execFileSync(manager, manager === 'pnpm' ? ['install', '--frozen-lockfile'] : ['ci'], { cwd: dir, stdio: 'inherit' })
  const locks = readLocks(dir)
  const seen = new Set()
  const prepared = []
  for (const { file, section, name } of declared) {
    const installed = installedPackage(dir, file, name)
    if (!installed && section === 'optionalDependencies') continue
    const locked = lockedVersion(locks, file, section, name)
    if (!installed || installed.pkg.version !== locked) throw new Error(`${file} ${name}: Playwright lock ${locked ?? 'missing'} differs from installed ${installed?.pkg.version ?? 'missing'}`)
    const { pkg, manifest } = installed
    const bin = typeof pkg.bin === 'string' ? { [pkg.name]: pkg.bin } : pkg.bin
    const command = bin?.playwright ? 'playwright' : bin?.['playwright-core'] ? 'playwright-core' : null
    if (!command) throw new Error(`${file} ${name}: installed Playwright has no supported CLI`)
    const cli = realpathSync(resolve(dirname(manifest), bin[command]))
    const cwd = dirname(resolve(dir, file))
    // Distinct installed packages may expose the same bin name at different
    // versions. The resolved package path, not .bin selection, owns this CLI.
    const version = execFileSync(process.execPath, [cli, '--version'], { cwd, encoding: 'utf8' }).trim()
    if (version !== `Version ${pkg.version}`) throw new Error(`${file} ${name}: expected Playwright ${pkg.version}, CLI reported ${version}`)
    const key = `${cli}@${pkg.version}`
    if (seen.has(key)) continue
    console.error(`adopt-stack: preparing ${file} ${name}@${pkg.version} Chromium headless shell`)
    execFileSync(process.execPath, [cli, 'install', '--only-shell', 'chromium'], { cwd, stdio: 'inherit' })
    seen.add(key)
    prepared.push({ file, name, version: pkg.version, cli })
  }
  return prepared
}

/** Compare the actual post-install/post-sync boundary to the plan, not its labels. */
export function resolvedVersions(dir, expected, { consumer } = {}) {
  const locks = readLocks(dir)
  const rows = []
  for (const { file, section, name, spec } of dependencies(consumerMembers(dir, manifests(dir), consumer), true)) {
    if (!expected.has(name)) continue
    if (protocol.test(spec) && !spec.startsWith('catalog:')) {
      rows.push({ file, name, source: spec, verified: false, reason: 'caller-owned protocol retained' })
      continue
    }
    const target = expected.get(name)
    const locked = lockedVersion(locks, file, section, name)
    const installed = installedVersion(dir, file, name)
    if (section === 'optionalDependencies' && !installed && locked === target) {
      rows.push({ file, name, expected: target, locked, installed, verified: false, reason: 'optional dependency is not installed on this platform' })
      continue
    }
    if (!target || locked !== target || installed !== target) throw new Error(`${file} ${name}: expected ${target ?? 'unknown'}, lock ${locked ?? 'missing'}, installed ${installed ?? 'missing'}; effective resolution differs, so adoption cannot pass`)
    rows.push({ file, name, expected: target, locked, installed, verified: true })
  }
  return rows
}
