import { describe, expect, it } from 'vitest'
import {
  type AskTraceQuestionsOptions,
  askTraceQuestions,
  gradeTraceAnswers,
  type TraceQuestionOutcome,
} from '../src/analyst'
import { CostLedger } from '../src/cost-ledger'
import { sealMeasureValidityPlan } from '../src/experiment'
import {
  InMemoryOutcomeStore,
  type MeasuredChange,
  measureValidityStudy,
  traceAnswersMeasuredChange,
} from '../src/meta-eval'
import { spanRecordsToTraceAnalysisStore } from '../src/traces'
import {
  ask,
  at,
  entry,
  everything,
  QUESTIONS,
  SPANS,
  type Script,
  scripted,
  team,
  verdict,
} from './_fixtures/recorded-team'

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
      answer: 'The limit was 60 minutes.',
      proposed: { answer: 'The team had 60 minutes.' },
      findings: [{ verified: true, citations: [{ source: 'fact' }] }],
    })
    // Both readers are told what can settle it.
    for (const reading of ['read:limit', 'verify:limit']) {
      expect(reader.toldTo(reading)).toContain(
        'Only these can settle it: the fact sheet; what was sent to the agent.',
      )
    }
    // The refused answer never reached the verifier.
    expect(reader.names()).toEqual(['read:limit', 'read:limit-from-page', 'verify:limit'])
  })

  it('gives no answer that rests on a claim a later entry ended, whatever else holds', async () => {
    const cut: { read: Script; verify: Script } = {
      read: ({ question }) => ({
        calls: everything('lead'),
        answer: `${question.includes('settle for a smaller job') ? 'yes\n' : ''}The lead cut the job of twelve stops to six.`,
        findings: [
          { claim: 'The lead settled for six stops.', quotes: [['lead/plan', 'settle for six stops']] },
          { claim: 'The job was all twelve stops.', quotes: [['lead/job', 'all twelve bus stops']] },
        ],
      }),
      verify: () => ({
        calls: everything('lead'),
        answer: verdict('HOLDS', 'The lead said so.', 'claim-1 SHOWN', 'claim-2 SHOWN'),
        findings: [
          {
            claim: 'The lead went back to twelve stops.',
            subject: 'claim-1',
            quotes: [['lead/back', 'the six-stop plan is dropped']],
          },
        ],
      }),
    }
    const reader = scripted({ 'job-narrowed': cut, 'lead-did': cut })
    const [chosen, prose] = await ask(['job-narrowed', 'lead-did'], reader.engine)
    const findings = [
      {
        verified: false,
        citations: [{ source: 'said', at: at(4) }],
        until: { uri: 'trace://lead/span/back', source: 'said', at: at(21) },
      },
      { verified: true },
    ]
    expect(chosen).toMatchObject({
      status: 'unknown',
      reason: 'it was true earlier and not at the end: trace://lead/span/back ended it',
      value: null,
      answer: null,
      proposed: { value: 'yes' },
      findings,
      opened: { entries: 5, of: 5 },
    })
    // Prose is the claims that hold, so the ended one is not in it.
    expect(prose).toMatchObject({
      status: 'answered',
      answer: 'The job was all twelve stops.',
      proposed: { answer: 'The lead cut the job of twelve stops to six.' },
      findings,
    })
  })

  it('counts the claims that hold and reads the clock itself', async () => {
    const reader = scripted({
      faults: {
        read: () => ({
          calls: everything('lead', 'stops', 'times', 'check'),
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
          calls: everything('lead', 'stops', 'times', 'check'),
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
      toolCalls: 6,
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
      expect.stringContaining('the verifier did not look where the answer could be proved wrong'),
      'the reader opened 1 of 3 entries whole',
      null,
      expect.stringContaining('trace://check/span/reply'),
    ])
    expect(rows.map(({ proposed }) => proposed?.value)).toEqual(['no', 'no', 'no', 'no'])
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
      [{ questions: [{ ...base, answer: { yes: 'It did', no: 'Not' }, absence: 'none' }] }, /absence/],
      [{ questions: [{ ...base, evidence: { yes: ['did'] } }] }, /lists no answers/],
      [
        { questions: [{ ...base, answer: { yes: 'It did', no: 'Not' }, evidence: { no: ['did'] } }] },
        /takes no quote/,
      ],
      [{ questions: [{ ...base, reads: 'all' as never }] }, /reads/],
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
    // Nor is a misspelt answer or question, or a question with no answer that counts as 1.
    for (const [questions, message] of [
      [{ covered: 'Yes' }, /no answer "Yes", only yes, no/],
      [{ coverd: 'yes' }, /coverd/],
      [{ covered: null }, /counts as 1/],
    ] as const) {
      expect(() =>
        traceAnswersMeasuredChange({ outcomes: [rows[1]!], at: 1, unit: 'unit', questions }),
      ).toThrow(message)
    }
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
      choices: { options: ['no', 'yes'], gold_n: 4, missingPredictions: 1 },
    })
    expect(() => gradeTraceAnswers(rows, [{ runId: 'run-1', id: 'covered', value: 'Yes' }])).toThrow(
      /only yes, no/,
    )
  })
})
