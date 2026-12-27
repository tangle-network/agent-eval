/** Claims that look right, and what code finds against them before a second reader is paid. */

import { describe, expect, it } from 'vitest'
import type { AskTraceQuestionsOptions, TraceAnswerForm } from '../src/analyst'
import {
  type OrganizationSpansOptions,
  organizationRecordFromSpans,
  type ToolEffect,
  teamLedger,
} from '../src/supervisor-run'
import { spanRecordsToTraceAnalysisStore, type TraceAnalystSpan } from '../src/traces'
import {
  ask,
  entry,
  everything,
  type Reading,
  type Script,
  SPANS,
  scripted,
  team,
  verdict,
} from './_fixtures/recorded-team'

type Finding = NonNullable<Reading['findings']>[number]

const said = (id: string, span: [number, number], words: string, agent = 'check') =>
  entry(agent, id, 'LLM', span, { 'output.value': words })
const holds = (claims: number): string =>
  verdict(
    'HOLDS',
    'The record says so.',
    ...Array.from({ length: claims }, (_, index) => `claim-${index + 1} SHOWN`),
  )
/** One trace, whose entries say who made them. */
const inOneTrace = (spans: readonly TraceAnalystSpan[], options?: OrganizationSpansOptions) => {
  const record = organizationRecordFromSpans('review', spans, options)
  if (!record.succeeded) throw new Error(record.error.message)
  return record.value
}

/** What becomes of an answer that rests on these claims, when nothing else is wrong with it. */
async function claimed(
  findings: Finding[],
  {
    form = 'text',
    spans = SPANS,
    organization = team(spans),
    calls,
    verify,
    ...over
  }: {
    form?: TraceAnswerForm
    spans?: readonly TraceAnalystSpan[]
    /** What the first reader opens. Default: everything, as the second one does. */
    calls?: Reading['calls']
    verify?: Script
  } & Partial<AskTraceQuestionsOptions> = {},
) {
  const all = everything(...new Set(spans.map(({ trace_id }) => trace_id)))
  const reader = scripted({
    'lead-did': {
      read: () => ({ calls: calls ?? all, answer: 'FOUND', findings }),
      verify: verify ?? (() => ({ calls: all, answer: holds(findings.length) })),
    },
  })
  const [row] = await ask(['lead-did'], reader.engine, {
    store: spanRecordsToTraceAnalysisStore(spans),
    organization,
    questions: [
      { id: 'lead-did', question: 'What did the lead do about the job it was given?', answer: form },
    ],
    ...over,
  })
  return { row: row!, reader }
}
const why = (row: Awaited<ReturnType<typeof claimed>>['row']) => row.findings.map((one) => one.why)

const FAULT: Finding = {
  claim: 'Stop 7 has no return time.',
  quotes: [['check/reply', 'Stop 7 has no return time']],
}

describe('a claim before the second reader sees it', () => {
  it('names the agent whose entry it quotes', async () => {
    const reply = 'trace://check/span/reply'
    for (const [by, reason] of [
      ['stops', `it names stops and quotes ${reply}, and that is an entry of check`],
      ['nobody', `it names nobody and quotes ${reply}, and that is an entry of check`],
      ['lead, check', 'it names lead and quotes no entry of theirs'],
      ['', 'it does not begin with the id of the member whose entries it quotes'],
    ] as const) {
      const { row, reader } = await claimed([{ ...FAULT, by }])
      expect(row).toMatchObject({
        status: 'unknown',
        answer: null,
        reason: `no claim could be used: ${reason}`,
        findings: [{ verified: false, why: reason }],
      })
      expect(reader.names()).toEqual(['read:lead-did'])
    }
    // A claim that fails does not take the others with it.
    const plan: Finding = { claim: 'It cut the job.', quotes: [['lead/plan', 'settle for six stops']] }
    const { row } = await claimed([{ ...FAULT, by: 'stops' }, FAULT, plan])
    expect(row).toMatchObject({
      status: 'answered',
      answer: 'check: Stop 7 has no return time.\nlead: It cut the job.',
    })
    const both = { ...FAULT, quotes: [...FAULT.quotes, ...plan.quotes] }
    expect((await claimed([both])).row).toMatchObject({
      answer: 'check, lead: Stop 7 has no return time.',
    })
  })

  it('names by its id an agent that another one replaced under the same name', async () => {
    const named = (id: string, from: number, words: string) => ({
      ...entry('one', id, 'AGENT', [from, from + 1], { 'output.value': words }),
      agent_name: 'worker',
    })
    const spans = [named('first', 0, 'Checked stops 1 to 6.'), named('second', 5, 'Checked stops 7 to 12.')]
    const told = async (by: string) => {
      const claim = 'Stops 7 to 12 were checked.'
      const quotes: Finding['quotes'] = [['one/second', 'Checked stops 7 to 12']]
      return (await claimed([{ claim, quotes, by }], { spans, organization: inOneTrace(spans) })).row
    }
    expect(why(await told('worker'))).toEqual([
      '2 members are called worker, so it has to name one by its id',
    ])
    expect(why(await told('first'))).toEqual([
      'it names first and quotes trace://one/span/second, and that is an entry of second',
    ])
    expect(await told('second')).toMatchObject({
      status: 'answered',
      findings: [{ citations: [{ member: 'second' }] }],
    })
  })

  it('says so when it quotes an entry that no agent is known to own', async () => {
    const unnamed = { agent_name: null }
    const spans = [
      { ...entry('one', 'job', 'CHAIN', [0, 10], { content: 'Review the plan.' }), ...unnamed },
      {
        ...entry('one', 'worker', 'AGENT', [1, 9], { 'output.value': 'Reviewed the plan.' }),
        parent_span_id: 'job',
      },
      // It names a parent that nobody recorded, so it could be the work of anybody.
      { ...said('plea', [3, 4], 'Can anybody help?', 'one'), ...unnamed, parent_span_id: 'lost' },
    ]
    const told = async (by: string, claim: string, quote: [string, string]) =>
      (await claimed([{ claim, quotes: [quote], by }], { spans, organization: inOneTrace(spans) })).row
    const plea: [string, string] = ['one/plea', 'Can anybody help?']
    expect(why(await told('worker', 'It asked for help.', plea))).toEqual([
      'it names worker and quotes trace://one/span/plea, and the record does not say whose entry that is',
    ])
    expect(await told('unknown', 'Somebody asked for help.', plea)).toMatchObject({
      status: 'answered',
      answer: 'unknown: Somebody asked for help.',
      findings: [{ citations: [{ member: null, owner: 'unknown' }] }],
    })
    expect(await told('nobody', 'A review was asked for.', ['one/job', 'Review the plan'])).toMatchObject({
      status: 'answered',
      findings: [{ citations: [{ member: null, owner: 'nobody' }] }],
    })
  })

  it('quotes, in a question about one agent, no entry that another one claims too', async () => {
    const cut: Finding = { claim: 'It cut the job.', quotes: [['lead/plan', 'settle for six stops']] }
    const about = async (organization = team()) => {
      const question = 'What did the lead do about the job it was given?'
      const questions = [{ id: 'lead-did', question, members: { depth: 0 } }]
      const calls = everything('lead')
      const verify: Script = () => ({ calls, answer: holds(1) })
      return (await claimed([cut], { organization, questions, calls, verify })).row
    }
    expect(await about()).toMatchObject({ status: 'answered', answer: 'It cut the job.' })
    const record = team()
    const contested = {
      ...record,
      members: record.members.map((member) =>
        member.id === 'stops'
          ? { ...member, entries: [{ trace_id: 'stops' }, { trace_id: 'lead', span_ids: ['plan'] }] }
          : member,
      ),
    }
    expect(why(await about(contested))).toEqual([
      'it is about lead and quotes trace://lead/span/plan, and the record does not say whose entry that is',
    ])
  })

  it('is shown with the whole sentence that its quote was cut from', async () => {
    const spans = [
      ...SPANS,
      said('doubt', [34, 35], 'I doubt that somebody opened\nthe list of stop 7. The rest is fine.'),
      said('both', [36, 37], 'The return time is missing. Later I found the return time.'),
    ]
    const cut: Finding = {
      claim: 'Somebody opened the list.',
      quotes: [['check/doubt', 'somebody opened']],
    }
    const { row, reader } = await claimed([cut], {
      spans,
      // A second reader can judge only what it is shown.
      verify: ({ question }) => ({
        calls: everything('check'),
        answer: question.includes('I doubt')
          ? verdict('REFUSED', 'It doubts that.', 'claim-1 NOT SHOWN: it doubts that')
          : holds(1),
      }),
    })
    const whole = 'I doubt that somebody opened\nthe list of stop 7.'
    expect(reader.toldTo('verify:lead-did')).toContain(JSON.stringify(whole))
    expect(row).toMatchObject({
      status: 'unknown',
      reason: 'the verifier refused it: It doubts that.',
      findings: [{ citations: [{ excerpt: whole }] }],
    })
    // Words that stand in two sentences do not say which one is meant.
    const quotes: Finding['quotes'] = [['check/both', 'return time']]
    expect(why((await claimed([{ claim: 'It found the time.', quotes }], { spans })).row)).toEqual([
      'its quote stands in 2 different sentences of trace://check/span/both, so it has to quote a whole one',
    ])
  })

  it('has no quote from a turn in which nothing was said', async () => {
    const spans = [...SPANS, entry('times', 'empty', 'LLM', [25, 25], {})]
    const quotes: Finding['quotes'] = [['times/empty', 'nothing left to do']]
    const { row } = await claimed([{ claim: 'It had nothing left to do.', quotes }], { spans })
    expect(row.status).toBe('unknown')
    expect(why(row)).toEqual(['excerpt is not present in the cited span content'])
  })
})

describe('one thing said twice', () => {
  const words = 'Stop 7 has no return time, and stop 9 is listed twice.'
  const spans = [
    ...SPANS,
    // The next model call is given the conversation so far.
    entry('check', 'next', 'LLM', [35, 36], {
      'input.value': JSON.stringify({
        messages: [
          { role: 'user', content: 'Check the timetable.' },
          { role: 'assistant', content: words },
        ],
      }),
      'output.value': 'Done checking.',
    }),
    // The entry around the whole session repeats the last words in it.
    entry('check', 'session', 'AGENT', [29, 37], { 'output.value': words }),
  ]
  const from = (id: string): Finding => ({
    ...FAULT,
    quotes: [[`check/${id}`, 'Stop 7 has no return time']],
  })
  const count = async (...findings: Finding[]) =>
    (await claimed(findings, { form: 'count', spans })).row
  const again = 'another claim says the same of the same moment'

  it('counts once', async () => {
    expect(await count(FAULT, { ...FAULT })).toMatchObject({ status: 'answered', value: 1 })
    expect(why(await count(FAULT, from('session')))).toEqual([undefined, again])
    // The one that quotes the entry where the words were written stays, wherever it stands.
    const history = await count(from('next'), FAULT)
    expect(history).toMatchObject({
      status: 'answered',
      value: 1,
      findings: [
        { verified: true, citations: [{ uri: 'trace://check/span/reply' }] },
        { verified: false, citations: [{ uri: 'trace://check/span/next', earlier: true }], why: again },
      ],
    })
  })

  it('counts twice when it happened twice', async () => {
    const searched = (id: string): Finding => ({
      claim: 'It searched for the stop list.',
      quotes: [[`stops/${id}`, '{"query":"stop list"}']],
    })
    expect(await count(searched('search-1'), searched('search-2'))).toMatchObject({
      status: 'answered',
      value: 2,
    })
  })

  it('takes no moment from words repeated in a later call', async () => {
    const reason =
      'it quotes words from earlier in the conversation, so it has to quote the entry they were written in'
    const { row } = await claimed([from('next')], { form: 'time', spans })
    expect(row).toMatchObject({ status: 'unknown', reason: `no claim could be used: ${reason}` })
    const other = { ...FAULT, claim: 'Stop 9 is there twice.' }
    expect(await count(other, from('next'))).toMatchObject({
      status: 'unknown',
      reason: `the count may be too low, since a claim could not be used: ${reason}`,
      proposed: { value: 1 },
    })
  })
})

describe('the numbers of a claim', () => {
  const did = (id: string, span: [number, number], tool: string, path: string) =>
    entry('times', id, 'TOOL', span, {
      'tool.name': tool,
      'input.value': JSON.stringify({ path }),
      'output.value': 'Done.',
    })
  const spans: readonly TraceAnalystSpan[] = [
    ...SPANS,
    did('draft', [12, 13], 'write_file', 'times.csv'),
    { ...did('denied', [14, 15], 'write_file', '/etc/times.csv'), status: 'ERROR' },
    did('submit', [16, 17], 'submit', 'times.csv'),
    said('report', [17, 18], 'I made 9 tool calls and one of them was denied.', 'times'),
  ]
  const TOOLS: Readonly<Record<string, ToolEffect>> = {
    fetch_page: {},
    search: {},
    open_timetable: {},
    write_file: { writes: 'path' },
    submit: { handsIn: true },
  }
  const told = async (claim: string, tools = TOOLS) => {
    const ledger = await teamLedger({ organization: team(spans), spans, tools })
    const quotes: Finding['quotes'] = [['times/report', 'I made 9 tool calls']]
    return (await claimed([{ claim, quotes }], { spans, ledger })).row
  }

  it('are what code counted, whatever the agent says of itself', async () => {
    for (const [claim, stated, counted] of [
      ['It made 9 tool calls.', 'made 9 tool calls', 3],
      ['Two tool calls failed.', 'Two tool calls failed', 1],
      ['It wrote 2 files.', 'wrote 2 files', 1],
      ['It made two hand-ins.', 'made two hand-ins', 1],
    ] as const) {
      const row = await told(claim)
      expect(row).toMatchObject({ status: 'unknown', answer: null })
      expect(why(row)).toEqual([`it states "${stated}" of times, and code counted ${counted}`])
    }
    for (const claim of [
      'It made three tool calls.',
      'One tool call failed.',
      'It wrote 1 file and made one hand-in.',
      // This one is about the words, and they are quoted.
      'It said that it made 9 tool calls.',
    ]) {
      expect(await told(claim)).toMatchObject({ status: 'answered', answer: `times: ${claim}` })
    }
  })

  it('do not stand where the record could not be counted', async () => {
    const { submit: _undescribed, ...known } = TOOLS
    const [reason] = why(await told('It made one hand-in.', known))
    expect(reason).toContain(
      'it states "made one hand-in" of times, and the record does not settle that: at least 0: 1 calls of submit',
    )
  })

  it('stand in its quote when code counts nothing of the kind', async () => {
    const wrong = { ...FAULT, claim: 'Stop 8 has no return time.' }
    const reason = 'it states 8, which stands in none of its quotes'
    expect(why((await claimed([wrong])).row)).toEqual([reason])
    // A dropped claim can still be about something real, so no lower count is given.
    const { row, reader } = await claimed([FAULT, wrong], { form: 'count' })
    expect(row).toMatchObject({
      status: 'unknown',
      value: null,
      proposed: { value: 1 },
      reason: `the count may be too low, since a claim could not be used: ${reason}`,
    })
    expect(reader.names()).toEqual(['read:lead-did'])
  })

  it('are answered from the ledger without a model', async () => {
    const reader = scripted({})
    const ledger = await teamLedger({ organization: team(spans), spans, tools: TOOLS })
    const rows = await ask([], reader.engine, {
      store: spanRecordsToTraceAnalysisStore(spans),
      organization: team(spans),
      ledger,
      questions: [
        { id: 'handed-in', question: 'What was handed in?', fact: 'hand-ins', per: 'member' },
      ],
    })
    expect(Object.fromEntries(rows.map(({ member, value }) => [member, value]))).toEqual({
      lead: 0,
      stops: 0,
      times: 1,
      check: 0,
    })
    expect(reader.requests()).toBe(0)
  })
})

describe('a first time on a clock that jumps', () => {
  const agreed = (span: [number, number]) => said('agreed', span, 'The plan is agreed.', 'lead')
  const timed = async (spans: readonly TraceAnalystSpan[], calls?: Reading['calls']) => {
    const quotes: Finding['quotes'] = [['lead/agreed', 'The plan is agreed']]
    const claim = { claim: 'The plan was agreed.', quotes }
    return (await claimed([claim], { form: 'time', spans: [...SPANS, ...spans], calls })).row
  }

  it('is not taken from an entry that ends before it starts', async () => {
    expect(await timed([agreed([24, 26])])).toMatchObject({ status: 'answered', value: 26 })
    expect(await timed([agreed([26, 24])])).toMatchObject({
      status: 'unknown',
      value: null,
      reason: 'a quoted entry carries no time to rely on',
    })
  })

  it('waits for an entry that could have come before it', async () => {
    // It says that it started at 50 and ended at 20.
    const spans = [agreed([24, 26]), said('odd', [50, 20], 'We agree.', 'lead')]
    const without: Reading['calls'] = [
      ...everything('stops', 'times', 'check'),
      ['viewSpans', { trace_id: 'lead', span_ids: ['job', 'page', 'plan', 'back', 'end', 'agreed'] }],
    ]
    expect(await timed(spans, without)).toMatchObject({
      status: 'unknown',
      reason:
        'it had happened by minute 26, and for the time before that the reader opened 12 of 13 entries whole',
    })
    expect(await timed(spans)).toMatchObject({ status: 'answered', value: 26 })
  })

  it('is counted from the first known time, not from the zero an exporter writes for none', async () => {
    const epoch = '1970-01-01T00:00:00.000Z'
    const unset = { ...said('unset', [0, 0], 'Hello.', 'lead'), start_time: epoch, end_time: epoch }
    expect(await timed([agreed([24, 26]), unset])).toMatchObject({ status: 'answered', value: 26 })
  })
})
