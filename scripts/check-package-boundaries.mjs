import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'

const consumers = [
  '@tangle-network/agent-runtime',
  '@tangle-network/agent-knowledge',
  '@tangle-network/sandbox',
]
const sections = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']
const violations = []

function isConsumer(specifier) {
  return consumers.some((name) => specifier === name || specifier.startsWith(name + '/'))
}

const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
for (const section of sections) {
  for (const [name, version] of Object.entries(manifest[section] ?? {})) {
    const alias = typeof version === 'string' && version.startsWith('npm:')
      ? version.slice(4).replace(/@[^@/]*$/, '')
      : ''
    if (isConsumer(name) || isConsumer(alias)) violations.push(`package.json ${section}.${name}: ${version}`)
  }
}

function scan(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== 'dist' && !entry.name.startsWith('.')) scan(path)
    } else if (entry.isFile() && /\.[cm]?[jt]sx?$/.test(path)) {
      const source = readFileSync(path, 'utf8')
      const { importedFiles, typeReferenceDirectives } = ts.preProcessFile(source, true, true)
      for (const { fileName } of [...importedFiles, ...typeReferenceDirectives]) {
        if (isConsumer(fileName)) violations.push(`${path}: ${fileName}`)
      }
    }
  }
}

for (const directory of ['src', 'tests', 'scripts', 'examples']) scan(directory)
if (violations.length) {
  console.error('agent-eval cannot depend on its consumers:\n' + violations.join('\n'))
  process.exitCode = 1
}
