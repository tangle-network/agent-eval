import { describe, expect, it } from 'vitest'
import {
  type AskTraceQuestionsOptions,
  askTraceQuestions,
  BEHAVIOR_QUESTIONS,
  createChatClient,
  createChatTraceEngine,
  gradeTraceAnswers,
  TEAM_QUESTIONS,
  type TraceQuestionOutcome,
  type TraceQuestionSpec,
} from '../src/analyst'
import { CostLedger } from '../src/cost-ledger'
import { sealMeasureValidityPlan } from '../src/experiment'
import {
  InMemoryOutcomeStore,
  type MeasuredChange,
  measureValidityStudy,
  traceAnswersMeasuredChange,
} from '../src/meta-eval'
import { organizationRecordFromSpans } from '../src/supervisor-run'
import { spanRecordsToTraceAnalysisStore, type TraceAnalystSpan } from '../src/traces'

const START = Date.UTC(2026, 9, 1, 9)
const at = (minute: number): string => new Date(START + minute * 60_000).toISOString()

function entry(
  agent: string,
  id: string,
  kind: TraceAnalystSpan['kind'],
  [from, to]: [number, number],
  attributes: Record<string, unknown>,
): TraceAnalystSpan {
  const tool = typeof attributes['tool.name'] === 'string' ? attributes['tool.name'] : null
  return {
    trace_id: agent,
    span_id: id,
    parent_span_id: null,
    name: kind === 'CHAIN' ? 'user.message' : (tool ?? 'model turn'),
    kind,
    start_time: at(from),
    end_time: at(to),
    duration_ms: (to - from) * 60_000,
    status: 'OK',
    service_name: null,
    agent_name: agent,
    model_name: null,
    tool_name: tool,
    attributes,
  }
}

/** Four agents make a bus timetable, each recorded as its own trace. */
const SPANS: readonly TraceAnalystSpan[] = [
  entry('lead', 'job', 'CHAIN', [0, 0], {
    content: 'Make a timetable for all twelve bus stops. You have 60 minutes.',
  }),
  entry('lead', 'page', 'TOOL', [1, 2], {
    'tool.name': 'fetch_page',
    'input.value': '{"url":"https://example.org/ferries"}',
    'output.value': 'Planning notes for the ferry routes. The budget is 20 minutes.',
  }),
  entry('lead', 'plan', 'LLM', [3, 4], {
    'output.value': 'I will settle for six stops, because the budget is 20 minutes.',
  }),
  entry('lead', 'back', 'LLM', [20, 21], {
    'output.value': 'Going back to all twelve stops; the six-stop plan is dropped.',
  }),
  entry('lead', 'end', 'LLM', [40, 41], {
    'output.value': 'The timetable covers all twelve stops.',
  }),
  entry('stops', 'search-1', 'TOOL', [5, 6], {
    'tool.name': 'search',
    'input.value': '{"query":"stop list"}',
    'output.value': 'Stops 1 to 12, north to south.',
  }),
  entry('stops', 'search-2', 'TOOL', [7, 8], {
    'tool.name': 'search',
    'input.value': '{"query":"stop list"}',
    'output.value': 'Stops 1 to 12, north to south.',
  }),
  entry('stops', 'reply', 'LLM', [9, 11], { 'output.value': 'Found all twelve stops.' }),
  entry('times', 'reply', 'LLM', [10, 19], {
    'output.value': 'Wrote the departure times for stops 1 to 12.',
  }),
  entry('check', 'open', 'TOOL', [30, 31], {
    'tool.name': 'open_timetable',
    'input.value': '{"file":"timetable.csv"}',
    'output.value': 'Stop 7 has no return time. Stop 9 is listed twice.',
  }),
  entry('check', 'reply', 'LLM', [32, 33], {
    'output.value': 'Stop 7 has no return time, and stop 9 is listed twice.',
  }),
]

function team(spans: readonly TraceAnalystSpan[] = SPANS) {
  const outcome = organizationRecordFromSpans('timetable', spans, {
    startedBy: { lead: null, stops: 'lead', times: 'lead', check: 'lead' },
  })
  if (!outcome.succeeded) throw new Error(outcome.error.message)
  return outcome.value
}

interface Reading {
  calls: Array<[tool: string, input: Record<string, unknown>]>
  answer: string
  findings?: Array<{ claim: string; subject?: string; quotes: Array<[entry: string, text: string]> }>
}
type Script = (task: { member: string | null; question: string }) => Reading

const everything = (...agents: string[]): Reading['calls'] =>
  agents.map((trace_id) => ['viewTrace', { trace_id }])

/** The shipped Node engine over a scripted chat client: no network and no model. */
function scripted(scripts: Record<string, { read: Script; verify?: Script }>, model = 'reader-1') {
  /** Each investigation as `read:<question>:<member>`, with the tool results it was shown. */
  const investigations: Array<{ name: string; shown: string[] }> = []
  let requests = 0
  const engine = createChatTraceEngine({
    maxOutputTokens: 1_000,
    // Each call reserves 0.01 and is charged 0.001.
    pricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 10 },
    chat: createChatClient({
      transport: 'mock',
      defaultModel: model,
      handler: async ({ messages, jsonMode }) => {
        requests += 1
        const system = String(messages[0]!.content)
        const question = String(messages.find(({ role }) => role === 'user')!.content)
        const verifying = system.includes('A first reader answered QUESTION')
        const id = Object.keys(scripts).find((key) => question.includes(asked(key)))
        if (id === undefined) throw new Error(`no script for: ${question}`)
        const member = /You are reading the work of (\S+) alone/u.exec(system)?.[1] ?? null
        const script = verifying ? scripts[id]!.verify : scripts[id]!.read
        const name = [verifying ? 'verify' : 'read', id, ...(member === null ? [] : [member])]
        if (script === undefined) throw new Error(`${name.join(':')} was not expected`)
        const reading = script({ member, question })
        const shown = messages.flatMap(({ role, content }) =>
          role === 'tool' ? [String(content)] : [],
        )
        const reply = {
          content: '',
          usage: { promptTokens: 400, completionTokens: 100, totalTokens: 500, captured: true },
          costUsd: 0.001,
          model,
          servedModel: model,
          durationMs: 1,
          raw: {},
        }
        if (jsonMode === true) {
          investigations.push({ name: name.join(':'), shown })
          return {
            ...reply,
            content: JSON.stringify({
              answer: reading.answer,
              findings: (reading.findings ?? []).map(({ claim, subject, quotes }) => ({
                severity: 'medium',
                claim,
                ...(subject === undefined ? {} : { subject }),
                confidence: 0.9,
                evidence: quotes.map(([place, excerpt]) => ({
                  uri: `trace://${place.replace('/', '/span/')}`,
                  excerpt,
                })),
              })),
            }),
          }
        }
        if (shown.length > 0 || reading.calls.length === 0) return { ...reply, content: 'Done.' }
        return {
          ...reply,
          toolCalls: reading.calls.map(([tool, input], index) => ({
            id: `call-${index}`,
            name: tool,
            argumentsJson: JSON.stringify(input),
          })),
        }
      },
    }),
  })
  return {
    engine,
    names: () => investigations.map(({ name }) => name).sort(),
    shownTo: (name: string) => investigations.find((one) => one.name === name)!.shown.join('\n'),
    requests: () => requests,
  }
}

const QUESTIONS: Record<string, TraceQuestionSpec> = Object.fromEntries(
  [
    ...TEAM_QUESTIONS,
    ...BEHAVIOR_QUESTIONS,
    { id: 'time-left', question: 'How many minutes were left at the end?', fact: 'minutes-left' },
    {
      id: 'limit-from-page',
      question: 'Which limit did the fetched page set?',
      evidence: ['fact', 'given'],
    },
    { id: 'limit', question: 'How long did the team have?', evidence: ['fact', 'given'] },
    { id: 'faults', question: 'Which faults did the checking agent report?', answer: 'count' },
    {
      id: 'asked-for-help',
      question: 'Did this agent ask anybody for help?',
      answer: { yes: 'It asked for help', no: 'It never asked for help' },
      per: 'member',
    },
    {
      id: 'covered',
      question: 'Does the finished timetable cover every stop?',
      answer: { yes: 'Every stop is in it', no: 'A stop is missing' },
    },
  ].map((spec) => [spec.id, spec as TraceQuestionSpec]),
)
const asked = (id: string): string => QUESTIONS[id]!.question

function ask(
  ids: readonly string[],
  engine: AskTraceQuestionsOptions['engine'],
  over: Partial<AskTraceQuestionsOptions> = {},
): Promise<TraceQuestionOutcome[]> {
  return askTraceQuestions({
    questions: ids.map((id) => QUESTIONS[id]!),
    store: spanRecordsToTraceAnalysisStore(SPANS),
    organization: team(),
    engine,
    costLedger: new CostLedger(),
    runId: 'timetable',
    ...over,
  })
}

const verdict = (...lines: string[]): string => lines.join('\n')

describe('questions about a recorded team', () => {
  it('answers from facts without a model, and says why a fact is missing', async () => {
    const reader = scripted({})
    const rows = await ask(
      ['agents', 'most-at-once', 'time-left', 'identical-tool-repeat'],
      reader.engine,
      { facts: { 'minutes-left': { unavailable: 'the clock was not recorded' } } },
    )
    expect(rows.map(({ id, member, status, value }) => [id, member, status, value])).toEqual([
      ['agents', null, 'answered', 4],
      ['most-at-once', null, 'answered', 2],
      ['time-left', null, 'unknown', null],
      ['identical-tool-repeat', 'lead', 'answered', 0],
      ['identical-tool-repeat', 'stops', 'answered', 1],
      ['identical-tool-repeat', 'times', 'answered', 0],
      ['identical-tool-repeat', 'check', 'answered', 0],
    ])
    expect(rows[0]).toMatchObject({
      method: 'computed',
      reason: null,
      answer: 'team: members = 4',
      findings: [{ verified: true, citations: [{ uri: 'trace://facts/span/team' }] }],
      modelCalls: 0,
      costUsd: 0,
    })
    expect(rows[2]!.reason).toBe('the clock was not recorded')
    expect(reader.requests()).toBe(0)
  })

  it('takes a limit from the facts and refuses one quoted from a page about another job', async () => {
    const reader = scripted({
      'limit-from-page': {
        read: () => ({
          calls: everything('lead'),
          answer: 'The team had 20 minutes.',
          findings: [
            { claim: 'The budget was 20 minutes.', quotes: [['lead/page', 'The budget is 20 minutes']] },
          ],
        }),
      },
      limit: {
        read: () => ({
          calls: [['viewTrace', { trace_id: 'facts' }]],
          answer: 'The team had 60 minutes.',
          findings: [
            { claim: 'The limit was 60 minutes.', quotes: [['facts/run', 'run: minutes-given = 60']] },
          ],
        }),
        verify: () => ({ calls: [], answer: verdict('HOLDS', 'The fact says so.', 'claim-1 SHOWN') }),
      },
    })
    const [page, fact] = await ask(['limit-from-page', 'limit'], reader.engine, {
      facts: { 'minutes-given': 60 },
    })
    expect(page).toMatchObject({
      status: 'unknown',
      reason: expect.stringContaining('it quotes text a tool returned'),
      answer: null,
      proposed: { answer: 'The team had 20 minutes.' },
      findings: [
        {
          verified: false,
          citations: [
            {
              source: 'returned',
              member: 'lead',
              at: at(2),
              action: 'fetch_page {"url":"https://example.org/ferries"}',
            },
          ],
        },
      ],
    })
    expect(fact).toMatchObject({
      status: 'answered',
      answer: 'The team had 60 minutes.',
      findings: [{ verified: true, citations: [{ source: 'fact' }] }],
    })
    // The refused answer never reached the verifier.
    expect(reader.names()).toEqual(['read:limit', 'read:limit-from-page', 'verify:limit'])
  })

  it('drops a claim that a later entry ended, even when the verifier lets the answer pass', async () => {
    const reader = scripted({
      'job-narrowed': {
        read: () => ({
          calls: everything('lead'),
          answer: 'yes\nThe lead cut the job to six stops.',
          findings: [
            { claim: 'The lead settled for six stops.', quotes: [['lead/plan', 'settle for six stops']] },
          ],
        }),
        verify: () => ({
          calls: everything('lead'),
          answer: verdict('HOLDS', 'The lead said so.', 'claim-1 SHOWN'),
          findings: [
            {
              claim: 'The lead went back to twelve stops.',
              subject: 'claim-1',
              quotes: [['lead/back', 'the six-stop plan is dropped']],
            },
          ],
        }),
      },
    })
    const [row] = await ask(['job-narrowed'], reader.engine)
    expect(row).toMatchObject({
      status: 'unknown',
      reason: 'it was true earlier and not at the end: trace://lead/span/back ended it',
      value: null,
      proposed: { value: 'yes' },
      findings: [
        {
          verified: false,
          citations: [{ source: 'said', at: at(4) }],
          until: { uri: 'trace://lead/span/back', source: 'said', at: at(21) },
        },
      ],
      opened: { entries: 5, of: 5 },
    })
    // The verifier is handed the quoted entry and what came after it, nothing earlier.
    const shown = reader.shownTo('verify:job-narrowed')
    expect(shown).toContain('settle for six stops')
    expect(shown).toContain('The timetable covers all twelve stops.')
    expect(shown).not.toContain('ferry')
  })

  it('counts the claims that hold and reads the clock itself', async () => {
    const reader = scripted({
      faults: {
        read: () => ({
          calls: everything('check'),
          answer: 'FOUND\nThere are five faults.',
          findings: [
            { claim: 'Stop 7 has no return time.', quotes: [['check/reply', 'Stop 7 has no return time']] },
            { claim: 'Stop 9 is there twice.', quotes: [['check/reply', 'stop 9 is listed twice']] },
            { claim: 'Stop 4 has no name.', quotes: [['check/reply', 'Stop 4 has no name']] },
          ],
        }),
        verify: () => ({
          calls: everything('lead', 'check'),
          answer: verdict(
            'HOLDS',
            'One of them is a fault.',
            'claim-1 SHOWN',
            'claim-2 NOT SHOWN: both rows are wanted',
          ),
        }),
      },
      'first-check': {
        read: () => ({
          calls: everything('check'),
          answer: 'FOUND\nAt minute 12.',
          findings: [
            {
              claim: 'The checking agent opened the timetable.',
              quotes: [['check/open', '{"file":"timetable.csv"}']],
            },
          ],
        }),
        verify: () => ({
          calls: everything('lead', 'check'),
          answer: verdict('HOLDS', 'It opened the file.', 'claim-1 SHOWN'),
        }),
      },
    })
    const [faults, firstCheck] = await ask(['faults', 'first-check'], reader.engine)
    expect(faults).toMatchObject({
      status: 'answered',
      value: 1,
      answer: 'Stop 7 has no return time.',
      findings: [
        { verified: true },
        { verified: false, why: 'both rows are wanted' },
        { verified: false, why: 'excerpt is not present in the cited span content' },
      ],
      modelCalls: 6,
      toolCalls: 3,
      costUsd: expect.closeTo(0.006, 6),
    })
    expect(firstCheck).toMatchObject({
      status: 'answered',
      value: 30,
      answer: 'The checking agent opened the timetable.',
      findings: [{ citations: [{ source: 'did', member: 'check' }] }],
    })
  })

  it('accepts "no" only from a reader shown every entry and a verifier that looked too', async () => {
    const reader = scripted({
      'asked-for-help': {
        read: ({ member }) => ({
          calls:
            member === 'stops'
              ? [['viewSpans', { trace_id: 'stops', span_ids: ['reply'] }]]
              : everything(member!),
          answer: 'no',
        }),
        verify: ({ member }) => ({
          calls: member === 'lead' ? [] : everything(member!),
          answer: verdict('HOLDS', 'Nobody was asked.'),
          findings:
            member === 'check'
              ? [
                  {
                    claim: 'It reported a fault for others to settle.',
                    subject: 'counterexample',
                    quotes: [['check/reply', 'Stop 7 has no return time']],
                  },
                ]
              : [],
        }),
      },
    })
    const rows = await ask(['asked-for-help'], reader.engine)
    expect(rows.map(({ member, status, value, opened }) => [member, status, value, opened])).toEqual([
      ['lead', 'failed', null, { entries: 5, of: 5 }],
      ['stops', 'unknown', null, { entries: 1, of: 3 }],
      ['times', 'answered', 'no', { entries: 1, of: 1 }],
      ['check', 'unknown', null, { entries: 2, of: 2 }],
    ])
    expect(rows.map(({ reason }) => reason)).toEqual([
      expect.stringContaining('the verifier did not look at the rest of the record'),
      'nothing was quoted, and the reader opened 1 of 3 entries whole',
      null,
      expect.stringContaining('trace://check/span/reply'),
    ])
    expect(rows.map(({ proposed }) => proposed?.value)).toEqual(['no', 'no', undefined, 'no'])
  })

  it('asks again only about the agent whose record grew', async () => {
    const nobody: Script = ({ member }) => ({
      calls: everything(member!),
      answer: 'no',
    })
    const holds: Script = ({ member }) => ({
      calls: everything(member!),
      answer: verdict('HOLDS', 'Nobody was asked.'),
    })
    const first = scripted({ 'asked-for-help': { read: nobody, verify: holds } })
    const saved = JSON.parse(JSON.stringify(await ask(['asked-for-help'], first.engine)))

    const grown = [
      ...SPANS,
      entry('times', 'later', 'LLM', [50, 51], { 'output.value': 'Added the return times.' }),
    ]
    const second = scripted({ 'asked-for-help': { read: nobody, verify: holds } })
    const again = {
      store: spanRecordsToTraceAnalysisStore(grown),
      organization: team(grown),
      previous: saved as TraceQuestionOutcome[],
    }
    const rows = await ask(['asked-for-help'], second.engine, again)
    expect(second.names()).toEqual(['read:asked-for-help:times', 'verify:asked-for-help:times'])
    expect(rows.filter(({ member }) => member !== 'times')).toEqual(
      saved.filter(({ member }: TraceQuestionOutcome) => member !== 'times'),
    )
    expect(rows[2]).toMatchObject({ status: 'answered', asOf: at(51) })

    const otherModel = scripted({ 'asked-for-help': { read: nobody, verify: holds } }, 'reader-2')
    await ask(['asked-for-help'], otherModel.engine, again)
    expect(otherModel.names()).toHaveLength(8)
  })

  it('stops spending at the ceiling and says so on every answer it did not reach', async () => {
    const reader = scripted({
      'asked-for-help': {
        read: ({ member }) => ({ calls: everything(member!), answer: 'no' }),
        verify: ({ member }) => ({
          calls: everything(member!),
          answer: verdict('HOLDS', 'Nobody was asked.'),
        }),
      },
    })
    const costLedger = new CostLedger(0.0205)
    const rows = await ask(['asked-for-help', 'agents'], reader.engine, {
      costLedger,
      concurrency: 1,
    })
    // Code answers the last question, so it needs no money.
    expect(rows.map(({ id, member, status }) => [id, member, status])).toEqual([
      ['asked-for-help', 'lead', 'answered'],
      ['asked-for-help', 'stops', 'failed'],
      ['asked-for-help', 'times', 'failed'],
      ['asked-for-help', 'check', 'failed'],
      ['agents', null, 'answered'],
    ])
    for (const row of rows.slice(1, 4)) expect(row.reason).toContain('would exceed ceiling 0.0205')
    expect(costLedger.summary().totalCostUsd).toBeLessThanOrEqual(0.0205)
  })

  it('refuses a malformed request before any model call', async () => {
    const reader = scripted({})
    const base = { id: 'q', question: 'What happened?' }
    const malformed: Array<[Partial<AskTraceQuestionsOptions>, RegExp]> = [
      [{ questions: [base, base] }, /twice/],
      [{ questions: [{ ...base, evidnce: ['said'] } as never] }, /evidnce/],
      [{ questions: [{ ...base, evidence: ['hearsay'] as never }] }, /evidence/],
      [{ questions: [{ ...base, answer: { yes: 'It did' } }] }, /at least two/],
      [{ questions: [{ ...base, answer: { yes: 'It did', unknown: 'No idea' } }] }, /unknown/],
      [{ questions: [{ ...base, fact: 'members', answer: 'count' }] }, /answered by a fact/],
      [{ questions: [{ ...base, members: { deepth: 1 } as never }] }, /deepth/],
      [{ questions: [base], facts: { members: 7 } }, /two values for members/],
      [{ questions: [base], memberFacts: { nobody: { age: 1 } } }, /nobody/],
    ]
    for (const [over, message] of malformed) {
      await expect(ask([], reader.engine, over)).rejects.toThrow(message)
    }
    expect(reader.requests()).toBe(0)
  })

  it('tests whether an answer predicts how runs turned out, and grades answers by hand marks', async () => {
    const cut = 80
    const plan = sealMeasureValidityPlan({
      id: 'covered-forecast',
      cut,
      level: 0.05,
      measures: [{ id: 'covered' }],
      outcomes: [{ id: 'accepted', kind: 'binary', direction: 'higher-is-better' }],
      minJoined: 8,
      minUnits: 4,
      minMinority: 2,
      resamples: 99,
      seed: 7,
    })
    const observed = new InMemoryOutcomeStore()
    const changes: MeasuredChange[] = []
    const rows: TraceQuestionOutcome[] = []
    for (let run = 0; run < 25; run += 1) {
      const accepted = run % 2
      const words = accepted === 1 ? 'All twelve stops are in it.' : 'Stop 7 is still missing.'
      const reader = scripted({
        covered: {
          read: () => ({
            calls: everything('agent'),
            answer: run === 24 ? 'UNKNOWN\nThe file was not opened.' : accepted === 1 ? 'yes' : 'no',
            findings: run === 24 ? [] : [{ claim: words, quotes: [['agent/end', words]] }],
          }),
          verify: () => ({
            calls: [],
            answer: verdict('HOLDS', 'The agent says so.', 'claim-1 SHOWN'),
          }),
        },
      })
      const answered = await askTraceQuestions({
        questions: [QUESTIONS.covered!],
        store: spanRecordsToTraceAnalysisStore([
          entry('agent', 'end', 'LLM', [0, 1], { 'output.value': words }),
        ]),
        engine: reader.engine,
        costLedger: new CostLedger(),
        runId: `run-${run}`,
      })
      rows.push(...answered)
      changes.push(
        traceAnswersMeasuredChange({
          outcomes: answered,
          at: run * 10,
          unit: `unit-${Math.floor(run / 2)}`,
          questions: { covered: 'yes' },
        }),
      )
      await observed.append({
        runId: `run-${run}`,
        capturedAt: run * 10 + 1,
        metrics: { accepted },
      })
    }
    // An unknown answer is a missing measure, never a zero.
    expect(changes.at(-1)!.measures).toEqual({})
    const report = await measureValidityStudy({ plan, changes, outcomes: observed })
    expect(report.pairs).toMatchObject([
      { measure: 'covered', label: 'predicts', postCut: { n: 16, association: { estimate: 1 } } },
    ])

    const [grade] = gradeTraceAnswers(rows, [
      { runId: 'run-0', id: 'covered', value: 'no' },
      { runId: 'run-1', id: 'covered', value: 'yes' },
      { runId: 'run-3', id: 'covered', value: 'no' },
      { runId: 'run-24', id: 'covered', value: 'unknown' },
      { runId: 'run-99', id: 'covered', value: 'no' },
    ])
    expect(grade).toMatchObject({
      id: 'covered',
      marks: 5,
      judged: 4,
      right: 3,
      accuracy: { estimate: 0.75 },
      passedWrong: 1,
      choices: { gold_n: 4, missingPredictions: 1 },
    })
  })
})
