import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterAll, expect, it } from 'vitest'

/**
 * `@tangle-network/agent-eval/errors` exists so a consumer that only needs the
 * error taxonomy (agent-runtime's `durable.js`) can bind `AgentEvalError`
 * without paying for the root entry. Both halves are asserted on the built
 * package: importing the subpath loads no `dist/index.js`, and the classes it
 * publishes are the very objects the root entry publishes, so `instanceof`
 * holds across the two import sites.
 */

const execFileAsync = promisify(execFile)
const repoRoot = fileURLToPath(new URL('..', import.meta.url))
// Inside the package, so Node's self-reference resolves the specifier through
// this package's own `exports` map instead of a relative path.
const scratch = mkdtempSync(join(repoRoot, '.tmp-errors-subpath-'))

afterAll(() => rmSync(scratch, { recursive: true, force: true }))

async function runProbe(name: string, source: string, env: Record<string, string> = {}) {
  const script = join(scratch, `${name}.mjs`)
  writeFileSync(script, source)
  const { stdout, stderr } = await execFileAsync(process.execPath, [script], {
    cwd: repoRoot,
    env: { ...process.env, ...env },
  })
  expect(stderr).toBe('')
  return stdout
}

it('resolves ./errors through the exports map without loading the root entry', async () => {
  const log = join(scratch, 'loads.txt')
  writeFileSync(log, '')
  await runProbe(
    'errors-only',
    `import { registerHooks } from 'node:module'
import { appendFileSync } from 'node:fs'
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context)
    appendFileSync(process.env.AGENT_EVAL_LOAD_LOG, resolved.url + '\\n')
    return resolved
  },
})
const errors = await import('@tangle-network/agent-eval/errors')
for (const name of ['AgentEvalError', 'ConfigError', 'JudgeError', 'NotFoundError', 'ValidationError']) {
  if (typeof errors[name] !== 'function') throw new Error('missing ' + name)
}
`,
    { AGENT_EVAL_LOAD_LOG: log },
  )
  const loads = readFileSync(log, 'utf8')
  expect(loads).toContain('/dist/errors.js')
  expect(loads).not.toContain('/dist/index.js')
})

it('publishes the root entry\u2019s own error classes', async () => {
  const stdout = await runProbe(
    'identity',
    `const names = ['AgentEvalError', 'ConfigError', 'JudgeError', 'NotFoundError', 'ValidationError']
const [errors, root] = await Promise.all([
  import('@tangle-network/agent-eval/errors'),
  import('@tangle-network/agent-eval'),
])
const sameClass = names.every((name) => errors[name] === root[name])
const crossInstanceof =
  new errors.ValidationError('probe') instanceof root.AgentEvalError &&
  new root.NotFoundError('probe') instanceof errors.AgentEvalError
process.stdout.write(JSON.stringify({ sameClass, crossInstanceof }))
`,
  )
  expect(JSON.parse(stdout)).toEqual({ sameClass: true, crossInstanceof: true })
})
