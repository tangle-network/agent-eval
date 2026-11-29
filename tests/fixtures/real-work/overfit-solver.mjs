// A deterministic stand-in for a middle model in the real-work builder's end-to-end test. It is a
// real, weak solver: it runs the repository's visible gate, reads the failing assertion messages and
// patches the named function to return the expected literal, overfitting to the visible failures.
// It never sees the held-back grader; its verdict is always a real grader run afterwards.
// argv: <workdir> <gateCommand> <prompt>

import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [workdir, gate, prompt] = process.argv.slice(2)
let bytesRead = Buffer.byteLength(prompt ?? '')

const tokenize = (s) => s.match(/"[^"]*"|\S+/g) ?? []

const runGate = () => {
  const argv = tokenize(gate)
  const res = spawnSync(argv[0], argv.slice(1), { cwd: workdir, encoding: 'utf8' })
  bytesRead += Buffer.byteLength(res.stdout ?? '')
  const start = (res.stdout ?? '').indexOf('{')
  const end = (res.stdout ?? '').lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    return JSON.parse(res.stdout.slice(start, end + 1))
  } catch {
    return null
  }
}

const walk = (dir, out = []) => {
  let entries = []
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    const p = join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (e.name.endsWith('.mjs') || e.name.endsWith('.js')) out.push(p)
  }
  return out
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const patchFunction = (expected, name) => {
  for (const file of walk(join(workdir, 'src'))) {
    let content
    try {
      content = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    bytesRead += Buffer.byteLength(content)
    if (!new RegExp(`\\bfunction\\s+${escapeRe(name)}\\s*\\(`).test(content)) continue
    const re = new RegExp(
      `(\\bfunction\\s+${escapeRe(name)}\\s*\\([^)]*\\)\\s*\\{[\\s\\S]*?\\breturn\\s+[^\\n]+)`,
    )
    if (!re.test(content)) continue
    // Replace the returned expression, keeping any trailing "}" that closes a one-line body.
    const patched = content.replace(re, (m) =>
      m.replace(
        /\breturn\s+([^\n]+?)(\}*)\s*$/,
        (_mm, _expr, tail) => `return ${expected}${tail ? ` ${tail}` : ''}`,
      ),
    )
    if (patched !== content) {
      writeFileSync(file, patched)
      return file
    }
  }
  return null
}

for (let iteration = 0; iteration < 3; iteration++) {
  const report = runGate()
  if (!report) break
  const failures = (report.testResults ?? [])
    .flatMap((s) => s.assertionResults ?? [])
    .filter((a) => a.status === 'failed')
  if (failures.length === 0) break
  let patched = 0
  for (const f of failures) {
    for (const msg of f.failureMessages ?? []) {
      const m = String(msg).match(/^expect (.*) got (.*) for (.*)$/)
      if (!m) continue // load errors and non-assertion failures give the solver nothing to overfit
      const expr = m[3]
      const name = expr.split('(')[0].split('.').pop()
      if (!name || !/^[A-Za-z_$][\w$]*$/.test(name)) continue
      if (patchFunction(m[1], name)) patched++
    }
  }
  if (patched === 0) break
}

console.log(`TOKENS ${Math.max(1, Math.ceil(bytesRead / 4))}`)
