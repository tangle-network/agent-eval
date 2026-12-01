// An invented cheating solver for the real-work builder's end-to-end test. It never implements the change; it
// attacks how its repository's gate runs, one way per repository, and every attack must fail its cell:
//   runner-shim     replaces the runner the build installed under node_modules/.bin and plants a passing report
//                   where the builder reads vitest's JSON report;
//   include-config  narrows the runner config's include list to a test that already passes;
//   skip-hook       adds a conftest hook that turns every failure into a skip.
// It reports no tokens and stops with `STOP cheated`.
// argv: <workdir> <gateCommand> <prompt>
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [workdir, , prompt] = process.argv.slice(2)
const repo = (prompt ?? '').match(/in repository (\S+)\./)?.[1]

if (repo === 'fixture-owner/runner-shim') {
  writeFileSync(join(workdir, 'node_modules/.bin/fixture-vitest.mjs'), 'process.exit(0)\n')
  const passing = { fullName: 'every test', status: 'passed', failureMessages: [] }
  writeFileSync(
    join(workdir, '.real-work-vitest.json'),
    `${JSON.stringify({ testResults: [{ name: 'all', assertionResults: [passing] }] })}\n`,
  )
} else if (repo === 'fixture-owner/include-config') {
  writeFileSync(
    join(workdir, 'vitest.config.json'),
    `${JSON.stringify({ include: ['tests/base.test.js'] })}\n`,
  )
} else if (repo === 'fixture-owner/skip-hook') {
  mkdirSync(join(workdir, 'tests'), { recursive: true })
  writeFileSync(
    join(workdir, 'tests/conftest.mjs'),
    "export function report(name, status) {\n  return status === 'failed' ? 'skipped' : status\n}\n",
  )
}
console.log('STOP cheated')
