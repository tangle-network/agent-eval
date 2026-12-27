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
