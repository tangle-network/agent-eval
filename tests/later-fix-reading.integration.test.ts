/**
 * Read-confirmed later fixes over recorded pairs from this repository's own
 * history. Each pair is two merged pull requests of tangle-network/agent-eval:
 * the fixture holds the shared files before the earlier merge and the real
 * diffs that took them through both merges, so the test replays them into a
 * real git repository and runs `readConfirmedFixes` there. The reading each
 * pair receives is the one a model returned for it when the confirmer was
 * measured, replayed as recorded; the two readers' labels sit beside it.
 *
 * Churn is planted on the same real history: a later merge under a fix-word
 * title that only reformats, or only renames an identifier in, the lines the
 * earlier merge added. Those pairs must be settled without a reading.
 */

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  type BlameFixChange,
  indexChangeOutcomes,
  readConfirmedFixes,
} from '../src/procedure-registry/change-outcome'
import {
  LATER_FIX_READING_INSTRUCTIONS,
  LATER_FIX_READING_SYSTEM,
} from '../src/real-work/later-fix'

interface RecordedPair {
  id: string
  repo: string
  paths: string[]
  base: Record<string, string | null>
  patches: { earlier: string; between: string; later: string }
  earlier: { ref: string; mergedAt: string; text: string }
  later: { ref: string; mergedAt: string; text: string }
  labels: { codex: boolean; claude: boolean }
  recorded: { model: string[]; reply: string; confirmed: boolean }
}

const fixture = JSON.parse(
  readFileSync(join(__dirname, 'fixtures/later-fix-reading/agent-eval-pairs.json'), 'utf8'),
) as { pairs: RecordedPair[] }
const OBSERVED = '2026-12-03T00:00:00Z'
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function git(
  repo: string,
  args: string[],
  options: { date?: string; input?: string } = {},
): string {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: repo,
    encoding: 'utf8',
    input: options.input,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Ada',
      GIT_AUTHOR_EMAIL: 'ada@example.com',
      GIT_COMMITTER_NAME: 'Ada',
      GIT_COMMITTER_EMAIL: 'ada@example.com',
      GIT_ALLOW_TEST_IDENTITY: '1',
      ...(options.date === undefined
        ? {}
        : { GIT_AUTHOR_DATE: options.date, GIT_COMMITTER_DATE: options.date }),
    },
  })
}

function commit(repo: string, message: string, date: string): string {
  git(repo, ['add', '-A'])
  git(repo, ['commit', '--no-gpg-sign', '--allow-empty', '-m', message], { date })
  return git(repo, ['rev-parse', 'HEAD']).trim()
}

function minutesBefore(at: string, minutes: number): string {
  return new Date(Date.parse(at) - minutes * 60_000).toISOString()
}

/** The recorded pair as real commits: base, the earlier merge, the branch before the later merge. */
function replayEarlier(pair: RecordedPair): {
  repo: string
  base: string
  earlier: string
  between: string
} {
  const repo = mkdtempSync(join(tmpdir(), 'later-fix-reading-'))
  roots.push(repo)
  git(repo, ['init', '-b', 'main'])
  for (const [path, content] of Object.entries(pair.base)) {
    if (content === null) continue
    mkdirSync(dirname(join(repo, path)), { recursive: true })
    writeFileSync(join(repo, path), content)
  }
  const base = commit(repo, 'base', minutesBefore(pair.earlier.mergedAt, 60))
  git(repo, ['apply', '--whitespace=nowarn'], { input: pair.patches.earlier })
  const earlier = commit(repo, pair.earlier.text, pair.earlier.mergedAt)
  git(repo, ['apply', '--whitespace=nowarn'], { input: pair.patches.between })
  const between = commit(repo, 'between', minutesBefore(pair.later.mergedAt, 1))
  return { repo, base, earlier, between }
}

function changesOf(
  pair: RecordedPair,
  commits: { base: string; earlier: string; between: string },
  later: { merge: string; text: string; mergedAt: string; ref: string },
): BlameFixChange[] {
  return [
    {
      ref: pair.earlier.ref,
      merge: commits.earlier,
      parent: commits.base,
      mergedAt: pair.earlier.mergedAt,
      text: pair.earlier.text,
    },
    {
      ref: later.ref,
      merge: later.merge,
      parent: commits.between,
      mergedAt: later.mergedAt,
      text: later.text,
    },
  ]
}

const byId = (id: string): RecordedPair => {
  const pair = fixture.pairs.find((row) => row.id === id)
  if (pair === undefined) throw new Error(`fixture has no ${id}`)
  return pair
}

describe('read-confirmed later fix on recorded agent-eval pairs', () => {
  it.each(fixture.pairs.map((pair) => [pair.id, pair] as const))(
    '%s: the recorded reading decides the blame pair as it did when measured',
    async (_id, pair) => {
      const commits = replayEarlier(pair)
      git(commits.repo, ['apply', '--whitespace=nowarn'], { input: pair.patches.later })
      const later = commit(commits.repo, pair.later.text, pair.later.mergedAt)
      const calls: { system: string; user: string }[] = []
      const result = await readConfirmedFixes(
        commits.repo,
        changesOf(pair, commits, { ...pair.later, merge: later }),
        {
          observedAt: OBSERVED,
          read: async (system, user) => {
            calls.push({ system, user })
            return pair.recorded.reply
          },
        },
      )
      expect(result.pairs.map(({ earlier, later: next }) => [earlier, next])).toEqual([
        [pair.earlier.ref, pair.later.ref],
      ])
      expect(calls).toHaveLength(1)
      expect(calls[0]?.system).toBe(LATER_FIX_READING_SYSTEM)
      expect(calls[0]?.user.startsWith(LATER_FIX_READING_INSTRUCTIONS)).toBe(true)
      expect(calls[0]?.user).toContain(pair.later.ref)
      const confirmation = result.pairs[0]?.confirmation
      expect(confirmation?.by).toBe('reading')
      expect(confirmation?.confirmed).toBe(pair.recorded.confirmed)
      expect(pair.labels.codex).toBe(pair.recorded.confirmed)
      expect(pair.labels.claude).toBe(pair.recorded.confirmed)
      const earlierOutcome = result.outcomes.find((row) => row.ref === pair.earlier.ref)
      expect(earlierOutcome).toMatchObject({
        hotfixed: pair.recorded.confirmed,
        hotfixMethod: 'blame-read-confirmed',
        hotfixWindowDays: 7,
      })
      expect(indexChangeOutcomes(result.outcomes).byRef.get(pair.earlier.ref)?.hotfixMethod).toBe(
        'blame-read-confirmed',
      )
    },
  )

  it('settles format-only and rename-only later merges without a reading', async () => {
    const pair = byId('p048')
    const target = 'scripts/adopt-stack.mjs'
    const rewrites: Array<[string, (line: string) => string]> = [
      [
        'fix: apply formatter to touched files',
        (line) => line.replace(/'/g, '"').replace(/;\s*$/, ''),
      ],
      [
        'fix: rename peerOnly to peerOnlyRange for consistency',
        (line) => line.replace(/\bpeerOnly\b/g, 'peerOnlyRange'),
      ],
    ]
    for (const [title, rewrite] of rewrites) {
      const commits = replayEarlier(pair)
      const added = git(commits.repo, ['diff', '-U0', commits.base, commits.earlier, '--', target])
        .split('\n')
        .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
        .map((line) => line.slice(1))
        .filter((line) => line.trim() !== '' && rewrite(line) !== line)
      expect(added.length).toBeGreaterThan(0)
      const chosen = new Set(added.slice(0, 5))
      const path = join(commits.repo, target)
      const lines = readFileSync(path, 'utf8').split('\n')
      writeFileSync(path, lines.map((line) => (chosen.has(line) ? rewrite(line) : line)).join('\n'))
      const at = pair.later.mergedAt
      const merge = commit(commits.repo, title, at)
      const result = await readConfirmedFixes(
        commits.repo,
        changesOf(pair, commits, {
          ref: 'tangle-network/agent-eval#90001',
          merge,
          text: title,
          mergedAt: at,
        }),
        {
          observedAt: OBSERVED,
          read: async () => {
            throw new Error('churn must not be read')
          },
        },
      )
      expect(result.pairs).toHaveLength(1)
      expect(result.pairs[0]?.confirmation).toMatchObject({ confirmed: false, by: 'churn' })
      expect(result.outcomes.find((row) => row.ref === pair.earlier.ref)?.hotfixed).toBe(false)
    }
  })

  it('reads a changed keyword or string value instead of calling it churn', async () => {
    const pair = byId('p048')
    const target = 'scripts/adopt-stack.mjs'
    // Substitutions inside lines the earlier merge added that are still present at the later merge.
    const rewrites: Array<[string, string, string]> = [
      ['fix: restore plans by default', 'restore = false) {', 'restore = true) {'],
      ['fix: join alternatives without spaces', "].join(' || ')", "].join('||')"],
      [
        'fix: show the bound message as written',
        `\`cannot widen "\${range}": its lower bound is above \${latest}\``,
        `'cannot widen "\${range}": its lower bound is above \${latest}'`,
      ],
    ]
    for (const [title, from, to] of rewrites) {
      const commits = replayEarlier(pair)
      const path = join(commits.repo, target)
      const lines = readFileSync(path, 'utf8').split('\n')
      const hits = lines.filter((line) => line.includes(from))
      expect(hits).toHaveLength(1)
      const original = (hits[0] as string).trim()
      writeFileSync(
        path,
        lines.map((line) => (line.includes(from) ? line.replace(from, to) : line)).join('\n'),
      )
      const merge = commit(commits.repo, title, pair.later.mergedAt)
      const calls: string[] = []
      const result = await readConfirmedFixes(
        commits.repo,
        changesOf(pair, commits, {
          ref: 'tangle-network/agent-eval#90002',
          merge,
          text: title,
          mergedAt: pair.later.mergedAt,
        }),
        {
          observedAt: OBSERVED,
          read: async (_system, user) => {
            calls.push(user)
            return JSON.stringify({
              verdict: 'fix',
              category: 'defect-fix',
              earlier_line: original,
              defect: 'the earlier value was wrong',
              correction: 'the later merge changes the value',
            })
          },
        },
      )
      expect(calls).toHaveLength(1)
      expect(result.pairs[0]?.confirmation).toMatchObject({ confirmed: true, by: 'reading' })
      expect(result.outcomes.find((row) => row.ref === pair.earlier.ref)?.hotfixed).toBe(true)
    }
  })

  it('keeps a fix reading without its defect or quoted line unknown', async () => {
    const pair = byId('p048')
    const commits = replayEarlier(pair)
    git(commits.repo, ['apply', '--whitespace=nowarn'], { input: pair.patches.later })
    const later = commit(commits.repo, pair.later.text, pair.later.mergedAt)
    for (const reply of [
      { verdict: 'fix', category: 'defect-fix' },
      { verdict: 'fix', category: 'defect-fix', defect: 'wrong range', earlier_line: 42 },
    ]) {
      const result = await readConfirmedFixes(
        commits.repo,
        changesOf(pair, commits, { ...pair.later, merge: later }),
        { observedAt: OBSERVED, read: async () => JSON.stringify(reply) },
      )
      expect(result.pairs[0]?.confirmation.by).toBe('unreadable')
      expect(result.outcomes.find((row) => row.ref === pair.earlier.ref)?.hotfixed).toBeNull()
    }
  })

  it('reads an unparseable reply as unknown, never as no fix', async () => {
    const pair = byId('p048')
    const commits = replayEarlier(pair)
    git(commits.repo, ['apply', '--whitespace=nowarn'], { input: pair.patches.later })
    const later = commit(commits.repo, pair.later.text, pair.later.mergedAt)
    const result = await readConfirmedFixes(
      commits.repo,
      changesOf(pair, commits, { ...pair.later, merge: later }),
      { observedAt: OBSERVED, read: async () => 'The model ran out of turns before answering.' },
    )
    expect(result.pairs[0]?.confirmation.by).toBe('unreadable')
    expect(result.outcomes.find((row) => row.ref === pair.earlier.ref)?.hotfixed).toBeNull()
  })
})
