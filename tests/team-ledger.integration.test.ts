/** What code counts of a recorded team, and what it refuses to count. */

import { describe, expect, it } from 'vitest'
import {
  type LedgerMember,
  type OrganizationRecord,
  type OrganizationSpansOptions,
  organizationRecordFromSpans,
  type ToolEffect,
  teamLedger,
} from '../src/supervisor-run'
import type { TraceAnalystSpan } from '../src/traces'
import { at, entry, SPANS, team } from './_fixtures/recorded-team'

const minute = (count: number): number => count * 60_000
const instant = (count: number): number => Date.parse(at(count))
const call = (
  agent: string,
  id: string,
  [from, to]: [number, number],
  tool: string,
  input: Record<string, unknown>,
) =>
  entry(agent, id, 'TOOL', [from, to], {
    'tool.name': tool,
    'input.value': JSON.stringify(input),
    'output.value': 'Done.',
  })

const TOOLS: Readonly<Record<string, ToolEffect>> = {
  fetch_page: {},
  search: {},
  open_timetable: {},
  write_file: { writes: 'path' },
  submit: { handsIn: true },
  message: { tells: 'to' },
}
/** The timetable team, with what the times agent wrote, sent and handed in. */
const WORK: readonly TraceAnalystSpan[] = [
  ...SPANS,
  call('times', 'draft', [12, 13], 'write_file', { path: 'times.csv', text: 'Stop 1, 09:00' }),
  call('times', 'final', [14, 15], 'write_file', { path: './times.csv', text: 'Stop 1, 09:05' }),
  {
    ...call('times', 'denied', [15, 16], 'write_file', { path: '/etc/times.csv' }),
    status: 'ERROR',
  },
  call('times', 'tell', [17, 18], 'message', { to: 'lead', text: 'The times are in times.csv.' }),
  call('times', 'submit', [18, 19], 'submit', { file: 'times.csv' }),
]

const recordOf = (
  spans: readonly TraceAnalystSpan[],
  options?: OrganizationSpansOptions,
): OrganizationRecord => {
  const record = organizationRecordFromSpans('run', spans, options)
  if (!record.succeeded) throw new Error(record.error.message)
  return record.value
}
const rowOf = async (
  id: string,
  spans: readonly TraceAnalystSpan[],
  organization: OrganizationRecord = team(spans),
  tools = TOOLS,
): Promise<LedgerMember> => {
  const { members } = await teamLedger({ organization, spans, tools })
  return members.find((member) => member.id === id)!
}
const unavailable = (reason: string) => ({ unavailable: expect.stringContaining(reason) })

describe('the ledger of a recorded team', () => {
  it('counts what each agent did, turn by turn', async () => {
    const { members, caveat, runRecordId } = await teamLedger({
      organization: team(WORK),
      spans: WORK,
      tools: TOOLS,
    })
    expect([runRecordId, caveat]).toEqual(['timetable', null])
    expect(members.map(({ id }) => id)).toEqual(['check', 'lead', 'stops', 'times'])
    const none = { filesWritten: 0, handIns: 0, messagesSent: 0, messagesReceived: 0 }
    const turn = (id: string, measures: Record<string, number>) => ({
      entry: { trace_id: 'lead', span_id: id },
      toolCalls: 0,
      ...none,
      ...measures,
    })
    expect(members[1]).toEqual({
      id: 'lead',
      label: 'lead',
      startedAt: instant(0),
      lastEventAt: instant(41),
      toolCalls: 1,
      ...none,
      messagesReceived: 1,
      // Minutes 0 to 1, 2 to 3, 4 to 20 and 21 to 40.
      idleMs: minute(37),
      longestIdleMs: minute(19),
      turns: [
        turn('plan', {
          startedAt: instant(3),
          lastEventAt: instant(4),
          messagesReceived: 1,
          idleMs: minute(16),
          longestIdleMs: minute(16),
        }),
        turn('back', {
          startedAt: instant(20),
          lastEventAt: instant(21),
          idleMs: minute(19),
          longestIdleMs: minute(19),
        }),
        turn('end', {
          startedAt: instant(40),
          lastEventAt: instant(41),
          idleMs: 0,
          longestIdleMs: 0,
        }),
      ],
    })
    // One file under two spellings, and a write that was denied.
    expect(members[3]).toMatchObject({
      toolCalls: 5,
      filesWritten: 1,
      handIns: 1,
      messagesSent: 1,
      messagesReceived: 0,
      idleMs: 0,
      turns: [{ entry: { span_id: 'reply' }, toolCalls: 5, filesWritten: 1, messagesSent: 1 }],
    })
  })

  it('gives the same bytes for the same record, in whatever order its entries arrive', async () => {
    // Two entries that start at once are told apart by what they are, not by their place.
    const tied = [...WORK, call('lead', 'a', [3, 4], 'search', {}), call('lead', 'b', [3, 4], 'search', {})]
    const bytes = async (spans: readonly TraceAnalystSpan[]) =>
      JSON.stringify(await teamLedger({ organization: team(spans), spans, tools: TOOLS }))
    const first = await bytes(tied)
    expect(await bytes([...tied].reverse())).toBe(first)
    const inside = tied.filter((_, index) => index % 2 === 0)
    expect(await bytes([...inside, ...tied.filter((one) => !inside.includes(one))])).toBe(first)
    expect(JSON.parse(first).members[1].turns[0].toolCalls).toBe(2)
    // An exporter that retried wrote one entry twice.
    await expect(
      teamLedger({ organization: team(WORK), spans: [...WORK, WORK[1]!], tools: TOOLS }),
    ).rejects.toThrow('counting one twice')
  })

  it('never gives 0 for what a tool could have done unseen', async () => {
    const { open_timetable: _undescribed, ...known } = TOOLS
    const check = await rowOf('check', WORK, team(WORK), known)
    const unseen = '1 calls of open_timetable could'
    expect(check).toMatchObject({
      toolCalls: 1,
      filesWritten: unavailable(`at least 0: ${unseen} have written a file`),
      handIns: unavailable(`at least 0: ${unseen} have handed in a result`),
      messagesSent: unavailable(`at least 0: ${unseen} have sent a message`),
    })
    // Its message could have gone to anybody.
    const lead = await rowOf('lead', WORK, team(WORK), known)
    expect(lead).toMatchObject({ messagesSent: 0, messagesReceived: unavailable('at least 1') })

    const shell = [...WORK, call('times', 'shell', [16, 17], 'bash', { command: 'cat a > b' })]
    const times = await rowOf('times', shell, team(shell), { ...TOOLS, bash: { may: ['writes'] } })
    expect(times).toMatchObject({
      filesWritten: unavailable('at least 1: 1 calls of bash could have written a file'),
      handIns: 1,
      messagesSent: 1,
    })
  })

  /** What a model put out, in the forms that recorders give it: it asked for the tool `name`. */
  const asking: ReadonlyArray<readonly [form: string, request: (name: string) => Record<string, unknown>]> = [
    [
      'a chat completion',
      (name) => ({
        'output.value': JSON.stringify({
          choices: [{ message: { content: '', tool_calls: [{ id: '1', function: { name, arguments: '{}' } }] } }],
        }),
      }),
    ],
    [
      'content blocks',
      (name) => ({
        'gen_ai.output.messages': [
          { role: 'assistant', content: [{ type: 'tool_use', id: '1', name, input: {} }] },
        ],
      }),
    ],
    [
      'message parts',
      (name) => ({
        'gen_ai.output.messages': JSON.stringify([
          { role: 'assistant', parts: [{ type: 'tool_call', id: '1', name, arguments: {} }] },
        ]),
      }),
    ],
    [
      'fields of a list',
      (name) => ({
        'llm.output_messages.0.message.role': 'assistant',
        'llm.output_messages.0.message.tool_calls.0.tool_call.function.name': name,
      }),
    ],
    ['a list of calls', (name) => ({ 'ai.response.toolCalls': JSON.stringify([{ toolName: name, args: {} }]) })],
    [
      'a list of calls as text in a field of a list',
      (name) => ({ 'gen_ai.completion.0.tool_calls': JSON.stringify([{ name, arguments: '{}' }]) }),
    ],
    [
      'a list of messages that are each text',
      (name) => ({
        'gen_ai.output.messages': [
          JSON.stringify({ role: 'assistant', parts: [{ type: 'tool_call', name, input: {} }] }),
        ],
      }),
    ],
    [
      'an event',
      (name) => ({
        'span.events': [
          { name: 'gen_ai.choice', attributes: { tool_calls: JSON.stringify([{ function: { name } }]) } },
        ],
      }),
    ],
  ]

  it.each(asking)('never gives 0 for a call that only %s shows', async (_form, request) => {
    const turn = (name: string) => entry('times', 'ask', 'LLM', [20, 21], request(name))
    const spans = [...SPANS, turn('write_file')]
    const times = await rowOf('times', spans)
    const why = 'at least 0: a model asked for write_file, and no tool entry shows whether it was called'
    expect(times).toMatchObject({
      toolCalls: { unavailable: why },
      filesWritten: { unavailable: why },
      // This tool hands nothing in and sends nothing.
      handIns: 0,
      messagesSent: 0,
      turns: [
        { entry: { span_id: 'reply' }, toolCalls: 0 },
        { entry: { span_id: 'ask' }, toolCalls: { unavailable: why } },
      ],
    })
    // The record of the team says the same: one function counts for both.
    const callsOf = (held: readonly TraceAnalystSpan[]) =>
      team(held).members.find(({ id }) => id === 'times')!.toolCalls
    expect(callsOf(spans)).toEqual({ unavailable: why })
    // A message nobody recorded could have gone to anybody.
    const told = [...SPANS, turn('message')]
    expect(await rowOf('times', told)).toMatchObject({ messagesSent: unavailable('asked for message') })
    expect(await rowOf('lead', told)).toMatchObject({ messagesReceived: unavailable('asked for message') })
    // With the entry of the call there is nothing left to guess.
    const both = [...spans, call('times', 'draft', [22, 23], 'write_file', { path: 'times.csv' })]
    expect(await rowOf('times', both)).toMatchObject({ toolCalls: 1, filesWritten: 1 })
    expect(callsOf(both)).toEqual({ total: 1, failed: 0, repeated: 0 })
  })

  it('takes a stop for a tool for a call, and what a model was given or could use for none', async () => {
    const counted = async (attributes: Record<string, unknown>) =>
      (await rowOf('times', [...SPANS, entry('times', 'ask', 'LLM', [20, 21], attributes)])).toolCalls
    expect(await counted({ 'gen_ai.response.finish_reasons': ['tool_calls'] })).toEqual(
      unavailable('a model asked for a tool'),
    )
    const history = [{ role: 'assistant', tool_calls: [{ function: { name: 'search', arguments: '{}' } }] }]
    for (const attributes of [
      { 'input.value': JSON.stringify({ messages: history }) },
      { 'gen_ai.input.messages': history },
      { 'output.value': JSON.stringify({ usage: { server_tool_use: { web_search_requests: 0 } } }) },
      { 'gen_ai.request.parallel_tool_calls': true, 'gen_ai.response.finish_reasons': ['stop'] },
      { 'output.value': JSON.stringify({ type: 'phone_call', date: 'Friday' }) },
    ]) {
      expect(await counted(attributes)).toBe(0)
    }
  })

  /** A model turn that asked for calls, each by its tool and, where recorded, its id. */
  const asks = (id: string, span: [number, number], ...calls: Array<[tool: string, id?: string]>) =>
    entry('times', id, 'LLM', span, {
      'gen_ai.output.messages': [
        {
          role: 'assistant',
          parts: calls.map(([name, callId]) => ({ type: 'tool_call', name, id: callId, arguments: {} })),
        },
      ],
    })
  const write = (id: string, minute: number, callId?: string, tool = 'write_file') => {
    const one = call('times', id, [minute, minute + 1], tool, { path: `${id}.csv` })
    return { ...one, attributes: { ...one.attributes, ...(callId && { 'gen_ai.tool.call.id': callId }) } }
  }
  /** The tool calls of the times agent, which the ledger and the record have to agree on. */
  const counted = async (...added: TraceAnalystSpan[]) => {
    const spans = [...SPANS, ...added]
    const { toolCalls } = await rowOf('times', spans)
    const { toolCalls: held } = team(spans).members.find(({ id }) => id === 'times')!
    expect('total' in held ? held.total : held).toEqual(toolCalls)
    return toolCalls
  }

  it('matches each request with one entry, by its id or by its tool', async () => {
    const open = (count: number, tool = 'write_file') =>
      unavailable(`at least ${count}: a model asked for ${tool}, and no tool entry shows`)
    const three = asks('ask', [20, 21], ['write_file', 'a'], ['write_file', 'b'], ['write_file', 'c'])
    expect(await counted(three, write('one', 22, 'a'), write('two', 24, 'b'))).toEqual(open(2))
    // An entry with an id of its own answers no other request.
    expect(await counted(three, write('one', 22, 'a'), write('two', 24, 'b'), write('x', 26, 'd'))).toEqual(
      open(3),
    )
    expect(
      await counted(three, write('one', 22, 'c'), write('two', 24, 'b'), write('three', 26, 'a')),
    ).toBe(3)
    // Without ids the number decides, and a name can leave out the server before it.
    const two = asks('ask', [20, 21], ['mcp__files__write_file'], ['mcp__files__write_file'])
    expect(await counted(two, write('one', 22))).toEqual(open(1, 'mcp__files__write_file'))
    expect(await counted(two, write('one', 22), write('two', 24))).toBe(2)
    expect(await counted(asks('ask', [20, 21], ['notes.write']), write('one', 22, undefined, 'files.write'))).toEqual(
      open(1, 'notes.write'),
    )
    // Each turn numbers its calls anew.
    const turns = [asks('ask', [20, 21], ['write_file', '0']), asks('more', [30, 31], ['write_file', '0'])]
    expect(await counted(...turns, write('one', 22, '0'))).toEqual(open(1))
    expect(await counted(...turns, write('one', 22, '0'), write('two', 32, '0'))).toBe(2)
    // Five turns stopped for a tool that they do not name.
    const stops = [20, 22, 24, 26, 28].map((minute) =>
      entry('times', `stop-${minute}`, 'LLM', [minute, minute + 1], {
        'gen_ai.response.finish_reasons': ['tool_calls'],
      }),
    )
    expect(await counted(...stops, write('one', 21))).toEqual(open(1, 'a tool'))
    // One request that an exporter recorded in three fields is one.
    const raw = { choices: [{ message: { tool_calls: [{ id: 'a', function: { name: 'write_file' } }] } }] }
    const often = entry('times', 'ask', 'LLM', [20, 21], {
      'output.value': JSON.stringify(raw),
      'llm.output_messages.0.message.tool_calls.0.tool_call.id': 'a',
      'llm.output_messages.0.message.tool_calls.0.tool_call.function.name': 'write_file',
      'llm.finish_reason': 'tool_calls',
    })
    expect(await counted(often, write('one', 22))).toBe(1)
  })

  it('leaves the number open when what a model put out is cut off', async () => {
    const output = JSON.stringify({ role: 'assistant', content: 'Now the file.', tool_calls: [] })
    const ask = (attributes: Record<string, unknown>) => entry('times', 'ask', 'LLM', [20, 21], attributes)
    const cut = { 'output.value': output.slice(0, 40) }
    expect(await counted(ask(cut))).toEqual(unavailable('at least 0: what a model put out is cut off'))
    // Its own words, a whole output, and a model that says why it stopped leave nothing open.
    expect(await counted(ask({ 'output.value': '[Done] {all of it}' }))).toBe(0)
    expect(await counted(ask({ 'output.value': output }))).toBe(0)
    expect(await counted(ask({ ...cut, 'gen_ai.response.finish_reasons': ['stop'] }))).toBe(0)

    // The same deep in an output, where a recorder shortened one text of several.
    const message = '{"role":"assistant","parts":[{"type":"tool_c'
    for (const attributes of [
      { 'gen_ai.completion.0.tool_calls': '[{"name":"wri' },
      { 'gen_ai.completion.0.content': '[{"type":"text","text":"Now the file."},{"type":"tool_u' },
      { 'gen_ai.output.messages': [message] },
    ]) {
      expect(await counted(ask(attributes))).toEqual(unavailable('what a model put out'))
    }
    for (const attributes of [
      { 'gen_ai.completion.0.content': '[[Stop 1]] leaves at 9.' },
      { 'gen_ai.completion.0.content': '{"stops": 12} is all I have.' },
      { 'gen_ai.output.messages': [{ parts: [{ type: 'text', content: message }] }] },
      { 'gen_ai.output.messages': [{ parts: [{ text: message }] }] },
      { 'gen_ai.output.messages': [{ role: 'tool', content: '[{"id":7,"stop":"Har' }] },
      {
        'gen_ai.completion.0.tool_calls': '[{"name":"wri',
        'gen_ai.completion.0.finish_reason': 'stop',
      },
    ]) {
      expect(await counted(ask(attributes))).toBe(0)
    }
    // One call that is whole does not vouch for the one after it.
    const whole = JSON.stringify({ parts: [{ type: 'tool_call', name: 'write_file', input: {} }] })
    const both = ask({ 'gen_ai.output.messages': [whole, message] })
    expect(await counted(both, write('wrote', 22))).toEqual(
      unavailable('at least 1: what a model put out is cut off'),
    )
  })

  it('settles a request for a call that never ran', async () => {
    const ask = asks('ask', [20, 21], ['write_file', 'a'], ['final_answer', 'b'])
    const next = (content: string) =>
      entry('times', 'next', 'LLM', [22, 23], {
        'gen_ai.input.messages': JSON.stringify([
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content }] },
        ]),
      })
    const refused = 'Permission to use write_file has been denied.'
    for (const [content, reason] of [
      [refused, 'asked for final_answer, and'],
      ["The user doesn't want to proceed with this tool use.", 'asked for final_answer, and'],
      // A tool that ran can say this too.
      ['Tool execution failed: permission denied', 'asked for final_answer and 1 more tools'],
    ] as const) {
      expect(await counted(ask, next(content))).toEqual(unavailable(reason))
    }
    // The caller says which tools the recorder gives no entry.
    const spans = [...SPANS, ask, next(refused)]
    const organization = organizationRecordFromSpans('timetable', spans, {
      startedBy: { lead: null, stops: 'lead', times: 'lead', check: 'lead' },
      withoutEntry: ['final_answer'],
    })
    if (!organization.succeeded) throw new Error(organization.error.message)
    expect(organization.value.members.find(({ id }) => id === 'times')).toMatchObject({
      toolCalls: { total: 0 },
    })
    const tools = { ...TOOLS, final_answer: { withoutEntry: true } } as const
    expect(await rowOf('times', spans, organization.value, tools)).toMatchObject({
      toolCalls: 0,
      filesWritten: 0,
      messagesSent: 0,
    })
  })

  it('takes what an entry around model calls repeats for no request of its own', async () => {
    const state = JSON.stringify({
      messages: [{ type: 'ai', tool_calls: [{ name: 'write_file', args: {}, id: 'a' }] }],
    })
    const within = (parent_span_id: string, span: TraceAnalystSpan) => ({ ...span, trace_id: 'one', parent_span_id })
    const root = {
      ...entry('one', 'root', 'AGENT', [0, 9], { 'output.value': state }),
      agent_name: 'lead',
    }
    const step = within('worker', entry('worker', 'step', 'CHAIN', [3, 5], { 'output.value': state }))
    const worker = within('root', entry('worker', 'worker', 'AGENT', [1, 8], { 'output.value': state }))
    const ask = within('worker', { ...asks('ask', [1, 2], ['write_file', 'a']), agent_name: 'worker' })
    const wrote = within('step', { ...write('wrote', 3, 'a'), agent_name: 'worker' })
    const spans = [root, worker, ask, step, wrote]
    const record = recordOf(spans)
    expect(await rowOf('root', spans, record)).toMatchObject({ toolCalls: 0, messagesReceived: 0 })
    expect(await rowOf('worker', spans, record)).toMatchObject({ toolCalls: 1, filesWritten: 1 })
    expect(record.members).toMatchObject([{ toolCalls: { total: 0 } }, { toolCalls: { total: 1 } }])
    // With no model call beneath it, what the agent put out is all there is.
    const only = [root, worker]
    expect((await rowOf('worker', only, recordOf(only))).toolCalls).toEqual(unavailable('write_file'))
  })

  it('counts an entry inside another one of the same call once', async () => {
    const inside = (attributes: Record<string, unknown>) => {
      const { 'input.value': _input, ...rest } = write('server', 23).attributes
      const span = { ...write('server', 23), start_time: at(22), end_time: at(23), parent_span_id: 'client' }
      return { ...span, attributes: { ...rest, ...attributes } }
    }
    const client = write('client', 22, 'a')
    const same = client.attributes['input.value']
    expect(await counted(client, inside({ 'input.value': same }))).toBe(1)
    // The server says that it failed, and the agent's own entry does not.
    const failed = { ...inside({ 'input.value': same }), status: 'ERROR' as const }
    const spans = [...SPANS, client, failed]
    expect(await rowOf('times', spans)).toMatchObject({ toolCalls: 1, filesWritten: 0 })
    expect(team(spans).members.find(({ id }) => id === 'times')).toMatchObject({
      toolCalls: { total: 1, failed: 1, repeated: 0 },
    })
    // Of several attempts the last one decides, and without their order nothing does.
    const attempt = (id: string, from: string, to: string, status: 'OK' | 'ERROR') => ({
      ...inside({ 'input.value': same }),
      span_id: id,
      start_time: from,
      end_time: to,
      status,
    })
    const open = unavailable('how the last attempt ended in 1 of 1 calls')
    for (const [first, second, failures, files] of [
      [attempt('1', at(22), at(23), 'ERROR'), attempt('2', at(24), at(25), 'OK'), 0, 1],
      [attempt('1', at(22), at(23), 'OK'), attempt('2', at(24), at(25), 'ERROR'), 1, 0],
      [attempt('1', at(22), at(24), 'ERROR'), attempt('2', at(23), at(25), 'OK'), open, null],
      [attempt('1', at(22), at(23), 'ERROR'), attempt('2', at(24), '', 'OK'), open, null],
    ] as const) {
      const tried = [...SPANS, { ...client, end_time: at(26) }, second, first]
      expect(await rowOf('times', tried)).toMatchObject({
        toolCalls: 1,
        filesWritten: files ?? unavailable('at least 0: 1 calls of write_file could have written'),
      })
      expect(team(tried).members.find(({ id }) => id === 'times')).toMatchObject({
        toolCalls: { total: 1, failed: failures, repeated: 0 },
      })
    }
    expect(await counted(client, inside({ 'input.value': '{"path":"other.csv"}' }))).toBe(2)
    expect(await counted(client, inside({}))).toEqual(
      unavailable('at least 1: an entry of write_file stands inside another one'),
    )
  })

  it('reads the entries that the Vercel AI SDK writes', async () => {
    const input = { path: 'times.csv' }
    const model = entry('times', 'ask', 'LLM', [20, 21], {
      'ai.response.toolCalls': JSON.stringify([{ toolCallId: 'a', toolName: 'write_file', input }]),
    })
    const tool = {
      ...entry('times', 'tool', 'UNKNOWN', [22, 23], {
        'operation.name': 'ai.toolCall',
        'ai.toolCall.name': 'write_file',
        'ai.toolCall.id': 'a',
        'ai.toolCall.args': JSON.stringify(input),
      }),
      name: 'ai.toolCall',
    }
    expect(await counted(model, tool)).toBe(1)
    expect(await rowOf('times', [...SPANS, model, tool])).toMatchObject({ filesWritten: 1 })
  })

  it('counts a call once that two sides recorded, only when a shared id proves it', async () => {
    const side = (
      id: string,
      span: [number, number],
      callId: string | undefined,
      input: Record<string, unknown> = { path: 'times.csv' },
    ) => {
      const one = call('times', id, span, 'write_file', input)
      const attributes = { ...one.attributes, ...(callId && { 'gen_ai.tool.call.id': callId }) }
      return { ...one, attributes }
    }
    const agent = side('agent', [20, 24], 'c1')
    const count = async (...sides: TraceAnalystSpan[]) => {
      const spans = [...SPANS, ...sides]
      const { toolCalls } = team(spans).members.find(({ id }) => id === 'times')!
      return [(await rowOf('times', spans)).toolCalls, toolCalls]
    }
    const one = [1, { total: 1, failed: 0, repeated: 0 }]
    expect(await count(agent, side('server', [21, 23], 'c1'))).toEqual(one)
    expect(await count(side('server', [21, 23], 'c1'), agent)).toEqual(one)
    // A failure that one side saw is a failure.
    const failed = { ...side('server', [21, 23], 'c1'), status: 'ERROR' as const }
    expect(await count(agent, failed)).toEqual([1, { total: 1, failed: 1, repeated: 0 }])
    for (const [other, repeated] of [
      [side('server', [21, 23], undefined), 1],
      [side('server', [21, 23], 'c2'), 1],
      [side('server', [21, 23], 'c1', { path: 'stops.csv' }), 0],
      // An exporter that numbers the calls of each turn anew gives a later call the same id.
      [side('server', [30, 31], 'c1'), 1],
    ] as const) {
      expect(await count(agent, other)).toEqual([2, { total: 2, failed: 0, repeated }])
    }
  })

  it('counts a message for its sender when the record does not know whom it went to', async () => {
    const spans = [...WORK, call('lead', 'shout', [5, 6], 'message', { to: 'everybody' })]
    expect(await rowOf('lead', spans)).toMatchObject({
      messagesSent: 1,
      messagesReceived: unavailable('at least 1: 1 messages do not name one member'),
    })
    // A journal records messages itself.
    const messages = [{ from: 'lead', to: 'stops', at: instant(2), kind: 'steer' }]
    const recorded = { ...team(SPANS), messages }
    const { message: _untold, ...tools } = TOOLS
    expect(await rowOf('lead', SPANS, recorded, tools)).toMatchObject({ messagesSent: 1 })
    expect(await rowOf('stops', SPANS, recorded, tools)).toMatchObject({ messagesReceived: 1 })
  })

  it('counts nothing for an agent while an entry could be its own', async () => {
    const unnamed = { agent_name: null }
    const spans = [
      { ...entry('one', 'job', 'CHAIN', [0, 10], { content: 'Review it.' }), ...unnamed },
      {
        ...entry('one', 'worker', 'AGENT', [1, 9], { 'output.value': 'Reviewed.' }),
        parent_span_id: 'job',
      },
      { ...call('one', 'search', [4, 5], 'search', {}), ...unnamed, parent_span_id: 'lost' },
    ]
    const lost = await rowOf('worker', spans, recordOf(spans))
    const reason = 'the record shows 0, but the work of worker was not all there to read'
    expect(lost).toMatchObject({
      toolCalls: unavailable(reason),
      filesWritten: unavailable(reason),
      idleMs: unavailable('the record names no owner for 2 of its entries'),
    })
    const whole = spans.slice(0, 2)
    expect(await rowOf('worker', whole, recordOf(whole))).toMatchObject({ toolCalls: 0, idleMs: 0 })

    // Two members state the same entry as theirs.
    const both = team(SPANS)
    const contested = {
      ...both,
      members: both.members.map((member) =>
        member.id === 'times'
          ? { ...member, entries: [{ trace_id: 'times' }, { trace_id: 'stops', span_ids: ['reply'] }] }
          : member,
      ),
    }
    for (const id of ['stops', 'times']) {
      expect(await rowOf(id, SPANS, contested)).toMatchObject({
        toolCalls: unavailable('the record names no owner for 1 of its entries'),
      })
    }
  })

  it('trusts no time of an agent whose clock runs backwards or was not recorded', async () => {
    const back = entry('check', 'later', 'LLM', [34, 29], { 'output.value': 'Checked again.' })
    const child = {
      ...call('check', 'inner', [31, 32], 'search', {}),
      parent_span_id: 'reply',
    }
    const untimed = { ...entry('check', 'later', 'LLM', [34, 35], {}), start_time: '' }
    // What an exporter writes for a time it does not know.
    const unset = { ...untimed, start_time: '1970-01-01T00:00:00.000Z' }
    for (const [odd, reason, calls] of [
      [unset, '1 of its 3 entries carry no readable time', 1],
      [back, 'the clock runs backwards in entry later of trace check', 1],
      [child, 'entry inner of trace check starts before the entry that holds it', 2],
      [untimed, '1 of its 3 entries carry no readable time', 1],
    ] as const) {
      const spans = [...SPANS, odd]
      const row = await rowOf('check', spans)
      for (const time of ['startedAt', 'lastEventAt', 'idleMs', 'longestIdleMs', 'turns'] as const) {
        expect(row[time]).toEqual(unavailable(reason))
      }
      expect(row.toolCalls).toBe(calls)
      // The others keep their own clock.
      expect(await rowOf('stops', spans)).toMatchObject({ idleMs: minute(2) })
    }
  })

  it('keeps an agent apart from the one that replaced it under the same name', async () => {
    const again = SPANS.filter(({ trace_id }) => trace_id === 'check').map((span) => ({
      ...span,
      trace_id: 'check-2',
      start_time: at(35),
      end_time: at(36),
    }))
    const spans = [...SPANS, ...again]
    const startedBy = { lead: null, stops: 'lead', times: 'lead', check: 'lead', 'check-2': 'lead' }
    const { members } = await teamLedger({
      organization: recordOf(spans, { startedBy }),
      spans,
      tools: TOOLS,
    })
    expect(
      members.filter(({ label }) => label === 'check').map(({ id, toolCalls }) => [id, toolCalls]),
    ).toEqual([
      ['check', 1],
      ['check-2', 1],
    ])
    // In one trace nothing says whether two of one name are one agent.
    const named = (id: string, from: number) => ({
      ...entry('one', id, 'AGENT', [from, from + 1], {}),
      agent_name: 'worker',
    })
    const alike = [named('first', 0), named('second', 5)]
    const ledger = await teamLedger({ organization: recordOf(alike), spans: alike, tools: {} })
    expect(ledger.members.map(({ id }) => id)).toEqual(['first', 'second'])
    expect(ledger.caveat).toContain('does not say whether they are one member or several')
  })

  it('counts a turn in which nothing happened, and does not make one up', async () => {
    const spans = [...SPANS, entry('times', 'empty', 'LLM', [25, 25], {})]
    const times = await rowOf('times', spans)
    expect(times.turns).toMatchObject([
      { entry: { span_id: 'reply' }, idleMs: minute(6) },
      {
        entry: { span_id: 'empty' },
        startedAt: instant(25),
        lastEventAt: instant(25),
        toolCalls: 0,
        idleMs: 0,
      },
    ])
    const silent = [...SPANS.filter(({ span_id }) => span_id !== 'reply')]
    const startedBy = { lead: null, stops: 'lead', check: 'lead' }
    const stops = await rowOf('stops', silent, recordOf(silent, { startedBy }))
    expect(stops).toMatchObject({
      toolCalls: 2,
      turns: unavailable('the record holds no model call of it'),
    })
  })
})
