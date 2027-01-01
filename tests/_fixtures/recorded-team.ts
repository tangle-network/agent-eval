/** A recorded team, and the shipped engine over a scripted model that reads it. */

import {
  type AskTraceQuestionsOptions,
  askTraceQuestions,
  BEHAVIOR_QUESTIONS,
  createChatClient,
  createChatTraceEngine,
  TEAM_QUESTIONS,
  type TraceQuestionOutcome,
  type TraceQuestionSpec,
} from '../../src/analyst'
import { CostLedger } from '../../src/cost-ledger'
import { organizationRecordFromSpans } from '../../src/supervisor-run'
import { spanRecordsToTraceAnalysisStore, type TraceAnalystSpan } from '../../src/traces'

const START = Date.UTC(2026, 9, 1, 9)
export const at = (minute: number): string => new Date(START + minute * 60_000).toISOString()

export function entry(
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
    // A store takes no negative duration, also when the clock ran backwards.
    duration_ms: Math.max(0, to - from) * 60_000,
    status: 'OK',
    service_name: null,
    agent_name: agent,
    model_name: null,
    tool_name: tool,
    attributes,
  }
}

/** Four agents make a bus timetable, each recorded as its own trace. */
export const SPANS: readonly TraceAnalystSpan[] = [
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

export function team(spans: readonly TraceAnalystSpan[] = SPANS) {
  const outcome = organizationRecordFromSpans('timetable', spans, {
    startedBy: { lead: null, stops: 'lead', times: 'lead', check: 'lead' },
  })
  if (!outcome.succeeded) throw new Error(outcome.error.message)
  return outcome.value
}

interface Finding {
  claim: string
  subject?: string
  /** Without a text the reader cites the entry and quotes nothing. */
  quotes: Array<[entry: string, text?: string]>
  /** Whom the claim names where a reader has to name somebody. Default: the agents it quotes. */
  by?: string
}
export interface Reading {
  calls: Array<[tool: string, input: Record<string, unknown>]>
  answer: string
  findings?: Finding[]
}

/** A claim as a reader writes it that was told to begin with a name. */
function signed({ claim, quotes, by }: Finding): string {
  const quoted = new Set(quotes.map(([place]) => place.split('/')[0]!))
  quoted.delete('facts')
  const names = by ?? [...quoted].join(', ')
  return names === '' ? claim : `${names}: ${claim}`
}

export type Script = (task: {
  verifying: boolean
  member: string | null
  question: string
}) => Reading

export const everything = (...agents: string[]): Reading['calls'] =>
  agents.map((trace_id) => ['viewTrace', { trace_id }])

/** The shipped Node engine over a scripted chat client: no network and no model. */
export function scripted(scripts: Record<string, { read: Script; verify?: Script }>, model = 'reader-1') {
  /** Each investigation as `read:<question>:<member>`, with the tool results it was shown. */
  const investigations: Array<{ name: string; told: string; shown: string[] }> = []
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
        const member = /The question is about (\S+) alone/u.exec(system)?.[1] ?? null
        const script = verifying ? scripts[id]!.verify : scripts[id]!.read
        const name = [verifying ? 'verify' : 'read', id, ...(member === null ? [] : [member])]
        if (script === undefined) throw new Error(`${name.join(':')} was not expected`)
        const reading = script({ verifying, member, question })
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
          investigations.push({ name: name.join(':'), told: `${system}\n${question}`, shown })
          const naming = system.includes('Begin each claim with the id of the member')
          return {
            ...reply,
            content: JSON.stringify({
              answer: reading.answer,
              findings: (reading.findings ?? []).map((finding) => ({
                severity: 'medium',
                claim: naming ? signed(finding) : finding.claim,
                ...(finding.subject === undefined ? {} : { subject: finding.subject }),
                confidence: 0.9,
                evidence: finding.quotes.map(([place, excerpt]) => ({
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
    /** The rules and the question one investigation was given. */
    toldTo: (name: string) => investigations.find((one) => one.name === name)!.told,
    shownTo: (name: string) => investigations.find((one) => one.name === name)!.shown.join('\n'),
    requests: () => requests,
  }
}

export const QUESTIONS: Record<string, TraceQuestionSpec> = Object.fromEntries(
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
      absence: null,
    },
    { id: 'lead-did', question: 'What did the lead do about the job it was given?' },
    { id: 'who-wrote', question: 'Which words are recorded, and whose are they?' },
    { id: 'searches', question: 'Which searches were made?', answer: 'count' },
    { id: 'ended', question: 'When did this agent stop?', fact: 'ended.minute', per: 'member' },
    {
      id: 'review-open',
      question: 'Is the review still open?',
      answer: { yes: 'It is open', no: 'It was closed' },
      absence: null,
    },
    { id: 'review-outcome', question: 'How did the review end?' },
    {
      id: 'approved',
      question: 'Did the scheduler approve the plan?',
      answer: { yes: 'It approved the plan', no: 'No approval is recorded' },
    },
    { id: 'plan-agreed', question: 'When was the plan first agreed?', answer: 'time' },
  ].map((spec) => [spec.id, spec as TraceQuestionSpec]),
)
const asked = (id: string): string => QUESTIONS[id]!.question

export function ask(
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

export const verdict = (...lines: string[]): string => lines.join('\n')
