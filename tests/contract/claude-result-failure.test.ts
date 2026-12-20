import { describe, expect, it } from 'vitest'
import { fromClaudeCodeSession } from '../../src/contract'

// A `claude -p` stream reports its own end in a `result` record. An `is_error: true` result is a
// failed run even when the process exits 0 and the reader closes the conversation.
const base = { sessionId: 'cc-err', cwd: '/work/app', version: '2.0.14' }
const user = { ...base, type: 'user', message: { role: 'user', content: 'fix the bug' } }
const result = (subtype: string) => ({ ...base, type: 'result', subtype, is_error: true, num_turns: 3 })

describe('a Claude result that reports an error', () => {
  it('scores a session the reader leaves open as failed', () => {
    const toolUse = {
      ...base,
      type: 'assistant',
      message: {
        model: 'claude-sonnet-4-5-20250929',
        stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'ls' } }],
      },
    }
    const run = fromClaudeCodeSession({
      entries: [user, toolUse, result('error_max_turns')],
      execution: { exitCode: 0 },
    }).runs[0]!
    expect(run.terminalOutcome).toBe('failed')
  })

  it('scores a session the reader closes as failed', () => {
    const answered = {
      ...base,
      type: 'assistant',
      message: {
        model: 'claude-sonnet-4-5-20250929',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'done' }],
      },
    }
    const run = fromClaudeCodeSession({
      entries: [user, answered, result('error_during_execution')],
      execution: { exitCode: 0 },
    }).runs[0]!
    expect(run.terminalOutcome).toBe('failed')
  })
})
