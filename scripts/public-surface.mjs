/**
 * The public surface of one source tree of this package: every name each `package.json#exports`
 * subpath publishes, read from the sources with `export *` followed through the barrels. The census
 * joins it with consumers; release preparation compares it with the last published commit.
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseSync } from 'oxc-parser'

/** Subpath -> entry module, from `package.json#exports` and the build map. */
function subpathEntries(root) {
  const packageJson = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const buildEntries = readFileSync(join(root, 'scripts/build-entries.mjs'), 'utf8')
  const buildMap = new Map()
  for (const match of buildEntries.matchAll(/'?([\w./-]+)'?\s*:\s*'([^']+)'/g)) {
    buildMap.set(match[1], match[2])
  }
  const entries = new Map()
  for (const [subpath, target] of Object.entries(packageJson.exports ?? {})) {
    if (subpath.endsWith('.json')) continue
    // The build entry is named by the published file, which need not spell
    // the subpath: `./systemone/protocol` publishes `dist/systemone-protocol.js`.
    const published = typeof target === 'string' ? target : (target.import ?? target.default)
    const key = published.replace(/^\.\/dist\//, '').replace(/\.js$/, '')
    const source = buildMap.get(key)
    if (source === undefined) {
      throw new Error(`public surface: no build entry for subpath '${subpath}'`)
    }
    entries.set(subpath, source)
  }
  return entries
}

function resolveModule(fromFile, specifier) {
  const base = resolve(dirname(fromFile), specifier)
  for (const candidate of [`${base}.ts`, `${base}.tsx`, join(base, 'index.ts')]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  throw new Error(`public surface: cannot resolve '${specifier}' from ${fromFile}`)
}

function bindingNames(pattern, out = []) {
  switch (pattern.type) {
    case 'Identifier':
      out.push(pattern.name)
      break
    case 'ObjectPattern':
      for (const property of pattern.properties) bindingNames(property.value ?? property.argument, out)
      break
    case 'ArrayPattern':
      for (const element of pattern.elements) if (element) bindingNames(element, out)
      break
    case 'AssignmentPattern':
      bindingNames(pattern.left, out)
      break
    case 'RestElement':
      bindingNames(pattern.argument, out)
      break
    default:
      throw new Error(`public surface: unhandled binding pattern ${pattern.type}`)
  }
  return out
}

const moduleExportCache = new Map()

/** Named exports of one module, `export *` resolved. name -> 'value' | 'type'. */
function moduleExports(file, visiting = new Set()) {
  const cached = moduleExportCache.get(file)
  if (cached) return cached
  if (visiting.has(file)) return new Map()
  visiting.add(file)
  const parsed = parseSync(file, readFileSync(file, 'utf8'))
  if (parsed.errors.length > 0) {
    throw new Error(`public surface: parse error in ${file}: ${parsed.errors[0].message}`)
  }
  const exports = new Map()
  const add = (name, kind) => {
    const existing = exports.get(name)
    if (existing === undefined || (existing === 'type' && kind === 'value')) exports.set(name, kind)
  }
  for (const node of parsed.program.body) {
    if (node.type === 'ExportNamedDeclaration') {
      const declaration = node.declaration
      if (declaration) {
        const kind =
          declaration.type === 'TSTypeAliasDeclaration' || declaration.type === 'TSInterfaceDeclaration'
            ? 'type'
            : 'value'
        if (declaration.type === 'VariableDeclaration') {
          for (const declarator of declaration.declarations) {
            for (const name of bindingNames(declarator.id)) add(name, 'value')
          }
        } else if (declaration.id) {
          add(declaration.id.name, kind)
        }
      }
      for (const specifier of node.specifiers ?? []) {
        const kind = node.exportKind === 'type' || specifier.exportKind === 'type' ? 'type' : 'value'
        add(specifier.exported.name ?? specifier.exported.value, kind)
      }
    } else if (node.type === 'ExportAllDeclaration') {
      // A caller reaches a namespace's members through it, so each is public as `namespace.member`.
      const prefix = node.exported ? `${node.exported.name}.` : ''
      if (node.exported) add(node.exported.name, node.exportKind === 'type' ? 'type' : 'value')
      for (const [name, kind] of moduleExports(resolveModule(file, node.source.value), visiting)) {
        add(prefix + name, node.exportKind === 'type' ? 'type' : kind)
      }
    } else if (node.type === 'ExportDefaultDeclaration') {
      add('default', 'value')
    }
  }
  moduleExportCache.set(file, exports)
  return exports
}

/** Every published export of the package at `root` as { subpath, name, kind }, sorted. */
export function publicSurface(root) {
  const rows = []
  for (const [subpath, entry] of subpathEntries(root)) {
    for (const [name, kind] of moduleExports(join(root, entry))) rows.push({ subpath, name, kind })
  }
  return rows.sort((a, b) => a.subpath.localeCompare(b.subpath) || a.name.localeCompare(b.name))
}
