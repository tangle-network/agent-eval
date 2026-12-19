// Off-branch proof: the intake on main (harness-sessions 1.0.17, hand-written projections) against
// the intake on this commit, over every recorded native session in tests/fixtures.
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import * as after from '../src/contract/intake/code-agent-session'
import * as before from '../src/contract/intake-old/code-agent-session'

const fixture = (path: string) => new URL(`./fixtures/${path}`, import.meta.url)
const jsonl = (path: string) =>
  readFileSync(fixture(path), 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line))

function openCodeEntries(): unknown[] {
  const db = new DatabaseSync(fixture('harness-sessions/opencode.db').pathname, { readOnly: true })
  const entries: unknown[] = []
  const messages = db
    .prepare('select id, session_id, data from message order by time_created, id')
    .all() as { id: string; session_id: string; data: string }[]
  for (const message of messages) {
    entries.push({ id: message.id, sessionID: message.session_id, ...JSON.parse(message.data) })
    const parts = db
      .prepare('select id, data from part where message_id = ? order by time_created, id')
      .all(message.id) as { id: string; data: string }[]
    for (const part of parts)
      entries.push({ id: part.id, messageID: message.id, sessionID: message.session_id, ...JSON.parse(part.data) })
  }
  db.close()
  return entries
}

const sessions = [
  ['codex', 'fromCodexSession', 'codex-exec-0.144.1.jsonl'],
  ['codex', 'fromCodexSession', 'harness-sessions/codex-rollout/rollout-2026-10-04T21-50-21-01a108e5-81d9-71b0-9cec-e5d33586604f.jsonl'],
  ['claude-code', 'fromClaudeCodeSession', 'harness-sessions/claude-code.jsonl'],
  ['kimi-code', 'fromKimiCodeSession', 'harness-sessions/kimi/parent/wire.jsonl'],
  ['opencode', 'fromOpenCodeSession', 'harness-sessions/opencode.db'],
  ['pi', 'fromPiSession', 'harness-sessions/pi.jsonl'],
] as const

function diff(a: unknown, b: unknown, path: string, out: string[]): void {
  if (typeof a === 'object' && a !== null && typeof b === 'object' && b !== null) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)]))
      diff((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], `${path}.${key}`, out)
    return
  }
  if (!Object.is(a, b)) out.push(`${path}: before ${JSON.stringify(a)} after ${JSON.stringify(b)}`)
}

describe('intake runs and metrics are equal before and after on recorded sessions', () => {
  for (const [source, entry, path] of sessions) {
    it(`${source} ${path}`, () => {
      const entries = path.endsWith('.db') ? openCodeEntries() : jsonl(path)
      const options = { entries, sourcePath: path }
      const old = before[entry](options)
      const now = after[entry](options)
      const differences: string[] = []
      diff({ runs: old.runs, metrics: old.metrics, diagnostics: old.diagnostics }, { runs: now.runs, metrics: now.metrics, diagnostics: now.diagnostics }, '', differences)
      console.log(`E1 ${source} ${path}: ${entries.length} entries, ${differences.length} differences${differences.length ? `\n  ${differences.join('\n  ')}` : ''}`)
      console.log(`E1 ${source} metrics ${JSON.stringify(now.metrics[0])}`)
      expect(differences).toEqual([])
    })
  }
})
