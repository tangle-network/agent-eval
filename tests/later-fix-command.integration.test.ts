/**
 * `agent-eval later-fix`, the public entry a scheduler calls once a day: a git
 * directory, the merged changes in it, and a reader command the caller
 * supplies, out to ChangeOutcome JSONL. The repository here is real git; the
 * reader is a real process that answers from the pair it is shown.
 *
 * What a daily rate depends on: a change whose 7-day window is still open is
 * unknown, never a measured "no fix"; a reading that fails or cannot be parsed
 * is unknown; a reading cap leaves the rest unknown without a call.
 */

import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const OBSERVED = '2026-11-20T00:00:00Z'
const REPO = 'acme/widgets'

function git(repo: string, args: string[], date?: string): string {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: repo,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Ada',
      GIT_AUTHOR_EMAIL: 'ada@example.com',
      GIT_COMMITTER_NAME: 'Ada',
      GIT_COMMITTER_EMAIL: 'ada@example.com',
      ...(date === undefined ? {} : { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }),
    },
  })
}

interface Change {
  ref: string
  merge: string
  parent: string
  mergedAt: string
  text: string
}

/**
 * One file per pair, so pairs never share lines. Each earlier change adds a
 * line; each later change, under a fix title, replaces it.
 */
function history(): { repo: string; changes: Change[]; line: Record<string, string> } {
  const repo = mkdtempSync(join(tmpdir(), 'later-fix-command-'))
  roots.push(repo)
  git(repo, ['init', '-q', '-b', 'main'])
  const files = ['limit', 'open', 'garbled', 'capped', 'quiet']
  for (const name of files) writeFileSync(join(repo, `${name}.ts`), `export const ${name} = 0\n`)
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '--no-gpg-sign', '-m', 'base'], '2026-11-01T00:00:00Z')
  const changes: Change[] = []
  const line: Record<string, string> = {}
  let number = 0
  const land = (file: string, content: string, text: string, at: string): Change => {
    const parent = git(repo, ['rev-parse', 'HEAD']).trim()
    writeFileSync(join(repo, `${file}.ts`), content)
    git(repo, ['add', '-A'])
    git(repo, ['commit', '-q', '--no-gpg-sign', '-m', text], at)
    number += 1
    const change = {
      ref: `${REPO}#${number}`,
      merge: git(repo, ['rev-parse', 'HEAD']).trim(),
      parent,
      mergedAt: at,
      text,
    }
    changes.push(change)
    return change
  }
  const pair = (file: string, earlierAt: string, laterAt: string | null) => {
    const added = `export const ${file}Index = items.length`
    line[file] = added
    const earlier = land(
      file,
      `export const ${file} = 0\n${added}\n`,
      `feat: ${file} index`,
      earlierAt,
    )
    if (laterAt !== null) {
      land(
        file,
        `export const ${file} = 0\nexport const ${file}Index = items.length - 1\n`,
        `fix: ${file} index is one past the end (${earlier.ref.slice(REPO.length)})`,
        laterAt,
      )
    }
  }
  pair('limit', '2026-11-02T00:00:00Z', '2026-11-03T00:00:00Z') // #1 fixed by #2, window closed
  pair('open', '2026-11-17T00:00:00Z', '2026-11-18T00:00:00Z') // #3 fixed-looking by #4, window open
  pair('garbled', '2026-11-04T00:00:00Z', '2026-11-05T00:00:00Z') // #5, #6: the reader garbles
  pair('capped', '2026-11-06T00:00:00Z', '2026-11-07T00:00:00Z') // #7, #8
  pair('quiet', '2026-11-18T12:00:00Z', null) // #9: window open, no later change
  return { repo, changes, line }
}

/**
 * The reader: reads {system, user} on stdin, logs the later ref it was shown,
 * and answers by file. `limit` is a fix; `open` is not; `garbled` exits 3.
 */
function reader(dir: string): { command: string; calls: () => string[] } {
  const script = join(dir, 'reader.mjs')
  const log = join(dir, 'calls.log')
  writeFileSync(log, '')
  writeFileSync(
    script,
    `import { appendFileSync, readFileSync } from 'node:fs'
const input = JSON.parse(readFileSync(0, 'utf8'))
if (typeof input.system !== 'string' || typeof input.user !== 'string') process.exit(9)
const pair = JSON.parse(input.user.slice(input.user.indexOf('PAIR:') + 5))
appendFileSync(${JSON.stringify(log)}, pair.later.ref + '\\n')
const removed = pair.removed_lines_the_earlier_change_added[0].replace(/^[^:]+: /, '')
if (removed.includes('garbled')) { process.stdout.write('ran out of turns'); process.exit(3) }
const fix = removed.includes('limit')
process.stdout.write(JSON.stringify({
  verdict: fix ? 'fix' : 'not-fix',
  category: fix ? 'defect-fix' : 'follow-up',
  earlier_line: removed,
  defect: fix ? 'the index is one past the last item' : '',
  correction: fix ? 'subtracts one' : '',
}))
`,
  )
  return {
    command: `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`,
    calls: () => readFileSync(log, 'utf8').split('\n').filter(Boolean),
  }
}

// The scheduler's entry: `agent-eval later-fix ...` as a process, through the CLI's dispatch and exit.
const CLI = process.env.AGENT_EVAL_CLI
  ? [process.env.AGENT_EVAL_CLI]
  : ['--import', 'tsx', 'src/cli.ts']

async function run(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [...CLI, 'later-fix', ...argv], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => {
    stdout += chunk
  })
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  const code = await new Promise<number>((resolve) =>
    child.on('close', (status) => resolve(status ?? -1)),
  )
  return { code, stdout, stderr }
}

function rows(stdout: string): Array<Record<string, unknown>> {
  return stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

function changesFile(dir: string, changes: Change[]): string {
  const path = join(dir, 'changes.jsonl')
  writeFileSync(path, changes.map((change) => JSON.stringify(change)).join('\n'))
  return path
}

describe('agent-eval later-fix', () => {
  it('without a reader, emits blame-confirmed outcomes and keeps open windows unknown', async () => {
    const { repo, changes } = history()
    const result = await run([
      repo,
      '--changes',
      changesFile(repo, changes),
      '--observed-at',
      OBSERVED,
    ])
    expect(result.code).toBe(0)
    const byRef = new Map(rows(result.stdout).map((row) => [row.ref, row]))
    expect(byRef.size).toBe(changes.length)
    expect(byRef.get(`${REPO}#1`)).toMatchObject({
      hotfixed: true,
      hotfixMethod: 'blame-confirmed',
      hotfixWindowDays: 7,
      merged: true,
    })
    expect(byRef.get(`${REPO}#3`)?.hotfixed).toBe(true)
    expect(byRef.get(`${REPO}#9`)?.hotfixed).toBeNull()
    expect(byRef.get(`${REPO}#2`)?.hotfixed).toBe(false)
  })

  it('with a reader: confirms the fix, keeps an open window and an unreadable reading unknown, never false', async () => {
    const { repo, changes } = history()
    const read = reader(repo)
    const pairsPath = join(repo, 'pairs.jsonl')
    const result = await run([
      repo,
      '--changes',
      changesFile(repo, changes),
      '--observed-at',
      OBSERVED,
      '--reader',
      read.command,
      '--pairs',
      pairsPath,
    ])
    expect(result.code).toBe(0)
    const byRef = new Map(rows(result.stdout).map((row) => [row.ref, row]))
    expect(byRef.get(`${REPO}#1`)).toMatchObject({
      hotfixed: true,
      hotfixMethod: 'blame-read-confirmed',
    })
    // #3 is inside its window: a "not a fix" reading leaves it open, not false.
    expect(byRef.get(`${REPO}#3`)?.hotfixed).toBeNull()
    expect(byRef.get(`${REPO}#9`)?.hotfixed).toBeNull()
    // #5's reader exited 3 with no reading.
    expect(byRef.get(`${REPO}#5`)?.hotfixed).toBeNull()
    expect(byRef.get(`${REPO}#2`)?.hotfixed).toBe(false)
    expect(read.calls().sort()).toEqual([`${REPO}#2`, `${REPO}#4`, `${REPO}#6`, `${REPO}#8`])
    const pairs = rows(readFileSync(pairsPath, 'utf8'))
    expect(pairs.find((pair) => pair.earlier === `${REPO}#5`)).toMatchObject({
      later: `${REPO}#6`,
      confirmation: { confirmed: null, by: 'unreadable' },
    })
    const summary = JSON.parse(result.stderr.trim().split('\n').at(-1) as string)
    expect(summary).toMatchObject({ changes: 9, outcomes: 9, pairs: 4, readings: 4, failed: 1 })
  })

  it('reads only the requested changes and stops reading at the cap', async () => {
    const { repo, changes } = history()
    const read = reader(repo)
    const refsPath = join(repo, 'read.txt')
    writeFileSync(refsPath, `${REPO}#1\n${REPO}#7\n${REPO}#9\n`)
    const result = await run([
      repo,
      '--changes',
      changesFile(repo, changes),
      '--observed-at',
      OBSERVED,
      '--reader',
      read.command,
      '--read-refs',
      refsPath,
      '--max-readings',
      '1',
    ])
    expect(result.code).toBe(0)
    const out = rows(result.stdout)
    expect(out.map((row) => row.ref).sort()).toEqual([`${REPO}#1`, `${REPO}#7`, `${REPO}#9`])
    expect(read.calls()).toEqual([`${REPO}#2`])
    const byRef = new Map(out.map((row) => [row.ref, row]))
    expect(byRef.get(`${REPO}#1`)?.hotfixed).toBe(true)
    // #7 has a candidate fix the cap left unread: unknown, not false.
    expect(byRef.get(`${REPO}#7`)?.hotfixed).toBeNull()
    const summary = JSON.parse(result.stderr.trim().split('\n').at(-1) as string)
    expect(summary).toMatchObject({ outcomes: 3, pairs: 2, readings: 1, capped: 1 })
  })

  it('refuses a change row with a missing field instead of reading it as unknown', async () => {
    const { repo, changes } = history()
    const path = join(repo, 'bad.jsonl')
    const { mergedAt: _dropped, ...broken } = changes[0] as Change
    writeFileSync(path, `${JSON.stringify(broken)}\n`)
    const result = await run([repo, '--changes', path, '--observed-at', OBSERVED])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('mergedAt')
    expect(result.stdout).toBe('')
  })
})
