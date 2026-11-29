/**
 * User messages a harness or caller injected, through the published session reader. A brief that a
 * CLI Bridge delivers to Claude Code is written with `entrypoint: "sdk-cli"`: it is not a person's
 * turn, so it stays out of `turns`, but a consumer that matches a line the sender put in the brief
 * (a canary's assignment line, for one) must still read it. Every id and text below is invented;
 * the record fields are those Claude Code 2.1 writes for an SDK-delivered prompt.
 *
 * | Record | Expected |
 * |---|---|
 * | the brief, `entrypoint: "sdk-cli"`, `promptSource: "sdk"` | one injected turn, actor `injected`, its text whole |
 * | a reply, then a turn typed in the terminal | one human turn; the brief is not in `turns` |
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// The published `./analyst` entry, so a field it does not carry fails here.
import { claudeCodeSkillSessions, type SkillSessionRecord } from '../src/analyst'

const SESSION = 'brief-0000-4000-8000-000000000001'
const BRIEF =
  'Invented brief: make the status page load faster.\n\n' +
  'Put this exact line in the body of every pull request this task opens:\n' +
  'Braid-Assignment: ba-0123456789abcdef\n\nKeep your status file current.'
const TYPED = 'Invented follow-up: also check the cache headers.'

let root: string

type Line = Record<string, unknown>

function line(n: number, fields: Line): Line {
  return {
    parentUuid: n === 1 ? null : `${SESSION}-${n - 1}`,
    isSidechain: false,
    userType: 'external',
    cwd: '/work/app',
    sessionId: SESSION,
    version: '2.1.332',
    uuid: `${SESSION}-${n}`,
    timestamp: new Date(Date.parse('2026-11-29T04:37:12Z') + n * 1000).toISOString(),
    ...fields,
  }
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'injected-turns-'))
  const project = join(root, 'claude', '-work-app')
  mkdirSync(project, { recursive: true })
  const lines: Line[] = [
    line(1, {
      type: 'user',
      entrypoint: 'sdk-cli',
      promptSource: 'sdk',
      turnOrigin: 'sdk',
      message: { role: 'user', content: BRIEF },
    }),
    line(2, {
      type: 'assistant',
      message: {
        id: 'msg-brief-1',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-20250514',
        content: [{ type: 'text', text: 'Working on it.' }],
        usage: { input_tokens: 10, output_tokens: 3 },
      },
    }),
    line(3, { type: 'user', entrypoint: 'cli', message: { role: 'user', content: TYPED } }),
  ]
  writeFileSync(
    join(project, `${SESSION}.jsonl`),
    `${lines.map((entry) => JSON.stringify(entry)).join('\n')}\n`,
  )
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

async function sessions(
  source: AsyncIterable<{ succeeded: boolean }>,
): Promise<SkillSessionRecord[]> {
  const records: SkillSessionRecord[] = []
  for await (const read of source) {
    expect(read.succeeded).toBe(true)
    if (read.succeeded) records.push((read as { value: SkillSessionRecord }).value)
  }
  return records
}

describe('user messages a caller injected', () => {
  it('keeps an SDK-delivered brief out of the typed turns and carries it, labelled, as an injected turn', async () => {
    const [session] = await sessions(claudeCodeSkillSessions(join(root, 'claude')))
    expect(session?.turns?.map((turn) => turn.text)).toEqual([TYPED])
    expect(session?.injectedTurns?.map(({ actor, text, at }) => ({ actor, text, at }))).toEqual([
      { actor: 'injected', text: BRIEF, at: '2026-11-29T04:37:13.000Z' },
    ])
    expect(session?.injectedTurns?.[0]?.text).toMatch(/^Braid-Assignment: ba-0123456789abcdef$/mu)
  })
})
