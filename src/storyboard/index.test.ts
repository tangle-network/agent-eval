import { describe, expect, it } from 'vitest'

import type { Span } from '../trace/schema'
import type { SemanticKind } from './index'
import { classifyTool, compileStoryboard, extractVisual, reduceToSemanticEvents } from './index'

function llm(spanId: string, ts: number): Span {
  return {
    spanId,
    runId: 'r1',
    kind: 'llm',
    name: 'chat',
    model: 'gpt-4o-mini',
    messages: [],
    startedAt: ts,
    endedAt: ts + 50,
    status: 'ok',
  }
}
function tool(spanId: string, ts: number, toolName: string, over: Partial<Span> = {}): Span {
  return {
    spanId,
    runId: 'r1',
    kind: 'tool',
    name: toolName,
    toolName,
    startedAt: ts,
    endedAt: ts + 30,
    status: 'ok',
    ...over,
  } as Span
}

// A realistic little run: reason → read 3 files → edit → run tests (fail) → fix → done.
const SPANS: Span[] = [
  llm('s1', 1000),
  tool('s2', 1100, 'read_file', { args: { path: 'a.ts' } }),
  tool('s3', 1200, 'read_file', { args: { path: 'b.ts' } }),
  tool('s4', 1300, 'read_file', { args: { path: 'c.ts' } }),
  tool('s5', 1400, 'str_replace_editor', { args: { path: 'a.ts' } }),
  tool('s6', 1500, 'shell.exec', {
    args: 'npm test',
    status: 'error',
    error: 'redirect_uri_mismatch',
  }),
  tool('s7', 1600, 'str_replace_editor', { args: { path: '.env' } }),
  tool('s8', 1700, 'shell.exec', { args: 'npm test' }),
]

describe('reduceToSemanticEvents', () => {
  it('classifies spans by kind/toolName and a failed span always stands alone', () => {
    const evs = reduceToSemanticEvents(SPANS)
    const kinds = evs.map((e) => e.kind)
    // 3 reads collapse to one; the failure is never folded into neighbours.
    expect(kinds).toEqual([
      'reasoned',
      'read_file',
      'edited_code',
      'observed_failure',
      'edited_code',
      'ran_command',
    ])
    const reads = evs.find((e) => e.kind === 'read_file')!
    expect(reads.evidenceSpanIds).toEqual(['s2', 's3', 's4'])
    expect(reads.title).toContain('(3×)')
    const fail = evs.find((e) => e.kind === 'observed_failure')!
    expect(fail.importance).toBe(5)
    expect(fail.evidenceSpanIds).toEqual(['s6'])
  })
})

describe('compileStoryboard', () => {
  it('frames with a title + summary card and always keeps failures/edits', () => {
    const sb = compileStoryboard(reduceToSemanticEvents(SPANS), {
      title: 'Fix OAuth',
      maxScenes: 3,
    })
    expect(sb.scenes[0]!.sceneType).toBe('title_card')
    expect(sb.scenes[sb.scenes.length - 1]!.sceneType).toBe('summary')
    const types = sb.scenes.map((s) => s.sceneType)
    // even at maxScenes:3, both edits + the error survive (importance >= 4 / 5)
    expect(types.filter((t) => t === 'diff')).toHaveLength(2)
    expect(types).toContain('error')
    expect(sb.totalMs).toBe(sb.scenes.reduce((s, sc) => s + sc.durationMs, 0))
  })
})

// Every modality the agent can act in must be contextualized into a viewable
// visual — a browser/computer screenshot, a code diff, a terminal command, an
// API request/response — not just narrated.
const MODAL: Span[] = [
  tool('m1', 2000, 'browser.navigate', {
    args: { url: 'https://example.com/login' },
    attributes: { screenshot: 'data:image/png;base64,AAAABBBB' },
  }),
  tool('m2', 2100, 'computer.click', { args: { action: 'click', target: 'Submit' } }),
  tool('m3', 2200, 'apply_patch', {
    args: { path: 'src/auth.ts', diff: '@@ -1 +1 @@\n-old\n+new' },
  }),
  tool('m4', 2300, 'shell.exec', { args: 'pnpm test', attributes: { output: 'PASS 12/12' } }),
  tool('m5', 2400, 'http.request', {
    args: { url: 'https://api.stripe.com/v1/charges', method: 'POST' },
    attributes: { status: 200, response: '{"id":"ch_1"}' },
  }),
]

describe('modality visuals', () => {
  const evs = reduceToSemanticEvents(MODAL)
  const byKind = (k: string) => evs.find((e) => e.kind === k)!

  it('classifies each modality and extracts its typed visual', () => {
    expect(evs.map((e) => e.kind)).toEqual([
      'used_browser',
      'used_computer',
      'edited_code',
      'ran_command',
      'called_api',
    ])

    expect(byKind('used_browser').visual).toEqual({
      type: 'browser',
      url: 'https://example.com/login',
      action: 'browser.navigate',
      screenshot: 'data:image/png;base64,AAAABBBB',
    })
    expect(byKind('used_computer').visual).toMatchObject({
      type: 'browser',
      action: 'click',
      url: 'Submit',
    })
    expect(byKind('edited_code').visual).toEqual({
      type: 'diff',
      path: 'src/auth.ts',
      patch: '@@ -1 +1 @@\n-old\n+new',
    })
    expect(byKind('ran_command').visual).toEqual({
      type: 'terminal',
      command: 'pnpm test',
      output: 'PASS 12/12',
    })
    expect(byKind('called_api').visual).toEqual({
      type: 'api',
      method: 'POST',
      url: 'https://api.stripe.com/v1/charges',
      status: 200,
      request: expect.stringContaining('stripe.com'),
      response: '{"id":"ch_1"}',
    })
  })

  it('lifts the conversation (user asks / agent replies) out of llm spans, deduped', () => {
    // The history repeats across llm spans — the first user turn appears in
    // both s1 and s2's messages; it must surface exactly once (as the task).
    const convSpans: Span[] = [
      {
        spanId: 'c1',
        runId: 'r',
        kind: 'llm',
        name: 'turn1',
        model: 'claude',
        messages: [{ role: 'user', content: 'Fix the failing checkout test' }],
        output: 'Looking into it now.',
        startedAt: 1000,
        endedAt: 1100,
        status: 'ok',
      } as Span,
      tool('w1', 1200, 'apply_patch', { args: { path: 'a.ts', diff: '+fix' } }),
      {
        spanId: 'c2',
        runId: 'r',
        kind: 'llm',
        name: 'turn2',
        model: 'claude',
        messages: [
          { role: 'user', content: 'Fix the failing checkout test' }, // repeat
          { role: 'assistant', content: 'Looking into it now.' }, // repeat
          { role: 'user', content: 'Also add a regression test' }, // new follow-up
        ],
        output: 'Done — added the test and it passes.',
        startedAt: 1300,
        endedAt: 1400,
        status: 'ok',
      } as Span,
    ]
    const evs = reduceToSemanticEvents(convSpans)
    expect(evs.map((e) => e.kind)).toEqual([
      'understood_task', // first user turn
      'agent_reply', // "Looking into it now."
      'edited_code', // the work span between turns
      'user_message', // the follow-up (not re-emitting the repeated first turn/reply)
      'agent_reply', // "Done — added the test…"
    ])
    expect(evs[0]!.summary).toBe('Fix the failing checkout test')
    expect(evs[0]!.visual).toEqual({ type: 'prose', text: 'Fix the failing checkout test' })
    expect(evs[3]!.summary).toBe('Also add a regression test')
    // the repeated user turn + repeated reply are deduped to one occurrence each
    expect(evs.filter((e) => e.summary === 'Fix the failing checkout test')).toHaveLength(1)
    expect(evs.filter((e) => e.summary === 'Looking into it now.')).toHaveLength(1)
  })
})

// One classifier for every consumer (run-capsule's run view, terminal and screen
// capsules): a tool name maps to one class, and the class picks the scene kind
// and the visual. Shell programs are terminal steps, never API cards.
describe('tool classification conformance', () => {
  const cases: Array<[string, string, SemanticKind, string]> = [
    ['git', 'shell', 'ran_command', 'terminal'],
    ['git_diff', 'shell', 'ran_command', 'terminal'],
    ['npm', 'shell', 'ran_command', 'terminal'],
    ['pnpm', 'shell', 'ran_command', 'terminal'],
    ['yarn', 'shell', 'ran_command', 'terminal'],
    ['cargo', 'shell', 'ran_command', 'terminal'],
    ['forge', 'shell', 'ran_command', 'terminal'],
    ['python3', 'shell', 'ran_command', 'terminal'],
    ['openscad', 'shell', 'ran_command', 'terminal'],
    ['Bash', 'shell', 'ran_command', 'terminal'],
    ['run_tests', 'shell', 'ran_command', 'terminal'],
    ['browser.scroll', 'browser', 'used_browser', 'browser'],
    ['hover', 'browser', 'used_browser', 'browser'],
    ['computer_use', 'computer', 'used_computer', 'browser'],
    ['str_replace_editor', 'edit', 'edited_code', 'diff'],
    ['write_file', 'write', 'edited_code', 'diff'],
    ['Read', 'read', 'read_file', 'code'],
    ['grep', 'grep', 'searched', 'terminal'],
    ['list_files', 'glob', 'searched', 'terminal'],
    ['web_fetch', 'api', 'called_api', 'api'],
    ['mystery', 'other', 'called_tool', 'api'],
  ]
  it.each(cases)('%s is %s', (toolName, cls, kind, visual) => {
    const span = tool('t1', 1000, toolName, { args: { command: 'git status' } })
    expect(classifyTool(span)).toBe(cls)
    expect(reduceToSemanticEvents([span])[0]?.kind).toBe(kind)
    expect(extractVisual(span).type).toBe(visual)
  })
})
