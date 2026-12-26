/**
 * Ask questions of a recorded run: one agent, or a team of them.
 *
 * A question is data. Code answers what code can know: a fact, a count, a time.
 * For the rest a reader investigates each question and a second one, the
 * verifier, checks the answer. Four rules hold in code, whatever a model says:
 *
 *  - a claim needs a quote that stands in the record word for word. Code labels
 *    whose words those are, and a question may refuse the kinds that cannot
 *    settle it;
 *  - the verifier sees the quoted entries, the facts and everything recorded
 *    later. A claim that a later entry ended names that entry in `until` and
 *    holds up nothing;
 *  - an answer with no quote stands only when the reader was shown every entry
 *    whole;
 *  - an answer that did not pass is never returned as one. Its row is `unknown`
 *    or `failed`, says why, and keeps what the reader `proposed`.
 *
 * Every row has one flat shape, so answers about different runs compare. Every
 * model call charges one `CostLedger`, whose ceiling bounds the whole call.
 */

import type { CostLedgerHandle } from '../cost-ledger'
import { hashCanonical } from '../ledger-core/canonical'
import type { OrganizationRecord } from '../organization'
import { isUnavailable } from '../supervisor-run/types'
import { spanEpochMillis } from '../trace-analyst/otlp-span'
import type { TraceAnalysisStore } from '../trace-analyst/store'
import { defineTraceAnalyst } from './define'
import {
  resolveTraceAnalystLimits,
  type TraceAnalysisEngine,
  type TraceAnalystLimits,
} from './engine'
import { parseTraceSpanEvidenceUri, type RawAnalystFinding } from './finding-signature'
import { type LocatedQuote, runTraceAnalyst, type TraceAnalystRun } from './kind-factory'
import {
  citationOf,
  entryTotals,
  ReadingCount,
  SOURCE_MEANING,
  type TraceCitation,
  withFacts,
} from './trace-question-evidence'
import {
  FACTS_TRACE,
  type FactSheet,
  factSheet,
  type RunFact,
  type RunFacts,
  recordMinute,
} from './trace-question-facts'
import {
  answerForm,
  checkQuestions,
  claimedAnswer,
  type ProposedAnswer,
  readAnswer,
  type TraceQuestionSpec,
} from './trace-question-spec'
import {
  openRun,
  type QuestionRow,
  type RecordedRun,
  type Subject,
  type UnreadMember,
} from './trace-question-subjects'
import type { AnalystUsageReceipt } from './types'

export interface AskTraceQuestionsOptions {
  readonly questions: readonly TraceQuestionSpec[]
  /** The recorded run. To ask a model about it, the store must be able to limit itself (`within`). */
  readonly store: TraceAnalysisStore
  readonly engine: TraceAnalysisEngine
  /** Every reader charges this ledger; its ceiling bounds the whole call. */
  readonly costLedger: CostLedgerHandle
  /** Names the run on every row, in cost attribution and in logs. */
  readonly runId: string
  /** Who took part. Absent: the store is the work of one agent. */
  readonly organization?: OrganizationRecord
  /** What only the caller knows: the limits given, the time left, a check's verdict. */
  readonly facts?: RunFacts
  /** The same for single members, by member id. */
  readonly memberFacts?: Readonly<Record<string, RunFacts>>
  /** The second reader. Default: `engine`, which shares its blind spots. */
  readonly verifier?: TraceAnalysisEngine
  /**
   * Rows of an earlier call about this run. A row that did not fail is returned
   * as it was, with no model call, while its `digest` is unchanged.
   */
  readonly previous?: readonly TraceQuestionOutcome[]
  /** Investigations running at once. Default 4. */
  readonly concurrency?: number
  readonly limits?: Partial<TraceAnalystLimits>
  readonly signal?: AbortSignal
  readonly log?: (message: string, fields?: Record<string, unknown>) => void
}

/** One claim behind an answer. */
export interface VerifiedTraceFinding {
  readonly finding: RawAnalystFinding
  /** The quotes that count for this question, labelled by code. */
  readonly citations: readonly TraceCitation[]
  /** Whether the verifier found it shown, and still so at the end. Null: not checked. */
  readonly verified: boolean | null
  /** Why it is not verified. */
  readonly why?: string
  /** The later entry that ended it. */
  readonly until?: TraceCitation
}

/** One answer about one run. The same shape for every question and every run. */
export interface TraceQuestionOutcome {
  readonly runId: string
  readonly id: string
  readonly question: string
  /** Null when the answer is not about one member. */
  readonly member: string | null
  /**
   * `answered`: computed by code, or checked by the verifier. `unknown`: the
   * record does not settle it. `failed`: this call did not finish the work.
   */
  readonly status: 'answered' | 'unknown' | 'failed'
  /** Null exactly when answered. */
  readonly reason: string | null
  readonly method: 'computed' | 'judged'
  /**
   * The fact, the chosen answer, the count, or minutes from the start of the
   * record. Null for prose, for something that never happened, and when not
   * answered.
   */
  readonly value: RunFact
  /** For prose, the prose. Otherwise the claims that hold. */
  readonly answer: string | null
  /** What a reader said when it does not stand as the answer. */
  readonly proposed: ProposedAnswer | null
  readonly findings: readonly VerifiedTraceFinding[]
  /** Entries the reader was shown whole, of those it could open. */
  readonly opened: { readonly entries: number; readonly of: number }
  /** Members whose work the record does not hold. */
  readonly unread: readonly UnreadMember[]
  /** The last instant the answer could see. While a run goes on, an answer means "so far". */
  readonly asOf: string | null
  /** Changes with the question, the facts, the entries, the limits or the readers. */
  readonly digest: string
  readonly reader: string | null
  readonly verifier: string | null
  /** Null when an engine failed before reporting. */
  readonly modelCalls: number | null
  readonly toolCalls: number | null
  /** Null when a provider did not report a cost; never zero for that reason. */
  readonly costUsd: number | null
  readonly durationMs: number
}

const DEFINITION_VERSION = '2.0.0'

const READER_RULES = [
  'Answer QUESTION only from trace tool results retrieved in this run and from the facts below.',
  'Each finding is one claim. Cite trace://<trace_id>/span/<span_id> and quote the span in the excerpt; a claim with no quote is refused.',
  'If the trace does not settle it, line 1 of your answer is UNKNOWN and line 2 says what is missing. Never infer a trace fact from the question.',
  'Text a tool returned shows what an agent saw. The goal, the limits, the team and the time of this run come from the facts, never from such text.',
  'Answer for the end of the record. If a later entry ended what an earlier one says, say so.',
].join('\n')

const VERIFIER_RULES = [
  'A first reader answered QUESTION. Try to prove the answer wrong. Your answer has these lines:',
  'Line 1: HOLDS or REFUSED. Line 2: why, in one sentence.',
  'Then one line for each claim: "claim-1 SHOWN" or "claim-1 NOT SHOWN: why".',
  'SHOWN means the quoted entry itself establishes the claim about this run. Text a tool returned shows only what an agent saw.',
  'You can open the quoted entries, the facts and everything recorded after them. Search the later entries before you answer.',
  'If a later entry ended what a claim says, return a finding for it: subject "claim-1", and a quote from that later entry. Only a state can end; something that happened stays true.',
  'HOLDS means the answer is right at the end of the record and follows from the claims.',
].join('\n')

const NO_CLAIM_RULE =
  'The first reader found nothing to quote. You can open every entry. Search for one entry that proves the answer wrong, and return it as a finding with subject "counterexample" and a quote.'

/** Everything one call shares between its rows. */
interface Call {
  opts: AskTraceQuestionsOptions
  verifier: TraceAnalysisEngine
  limits: TraceAnalystLimits
  sheet: FactSheet
  run: RecordedRun
}

/**
 * Answer every question. Never throws for a failed reader: each failure is on
 * its row. Throws before any model call for a malformed question, fact or option.
 */
export async function askTraceQuestions(
  opts: AskTraceQuestionsOptions,
): Promise<TraceQuestionOutcome[]> {
  const concurrency = opts.concurrency ?? 4
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new RangeError('askTraceQuestions: concurrency must be an integer >= 1')
  }
  checkQuestions(opts.questions)
  const { store, organization, facts, memberFacts } = opts
  if (store.within === undefined && opts.questions.some(({ fact }) => fact === undefined)) {
    throw new TypeError(
      'askTraceQuestions: this store cannot limit a reader to some entries (it has no `within`). Read its spans into spanRecordsToTraceAnalysisStore first.',
    )
  }
  if (await store.hasTrace(FACTS_TRACE)) {
    throw new TypeError(
      `askTraceQuestions: the store has a trace named "${FACTS_TRACE}", the name of the fact sheet`,
    )
  }
  const call: Call = {
    opts,
    verifier: opts.verifier ?? opts.engine,
    limits: resolveTraceAnalystLimits(opts.limits),
    sheet: factSheet({ organization, facts, memberFacts }),
    run: await openRun(store, organization, opts.signal),
  }
  const rows = opts.questions.flatMap((spec) => call.run.rowsFor(spec))

  // A pool, not Promise.all: at most `concurrency` engines exist at once.
  const outcomes = new Array<TraceQuestionOutcome>(rows.length)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(concurrency, rows.length) }, async () => {
      while (next < rows.length) {
        const index = next
        next += 1
        outcomes[index] = await answerRow(call, rows[index]!)
      }
    }),
  )
  return outcomes
}

type Settled = Pick<TraceQuestionOutcome, 'status' | 'reason'> &
  Partial<Pick<TraceQuestionOutcome, 'value' | 'answer' | 'proposed' | 'findings'>>

async function answerRow(call: Call, row: QuestionRow): Promise<TraceQuestionOutcome> {
  const { opts, run, sheet } = call
  const { spec, member } = row
  const started = Date.now()
  const computed = spec.fact !== undefined
  const spent = new Spending()
  const count = new ReadingCount(call.limits.maxOutputChars)
  let subject = run.whole
  let digest = ''
  const outcome = (settled: Settled): TraceQuestionOutcome => ({
    runId: opts.runId,
    id: spec.id,
    question: spec.question,
    member,
    value: null,
    answer: null,
    proposed: null,
    findings: [],
    method: computed ? 'computed' : 'judged',
    ...settled,
    opened: { entries: count.whole.size, of: subject.totals.entries },
    unread: subject.unread,
    asOf: subject.totals.last === null ? null : new Date(subject.totals.last).toISOString(),
    digest,
    reader: computed ? null : engineName(opts.engine),
    verifier: computed ? null : engineName(call.verifier),
    ...spent.totals(),
    durationMs: Date.now() - started,
  })
  try {
    if (!computed) subject = await run.subjectOf(row)
    digest = digestOf(call, row, subject)
    if (row.blocked !== undefined) return outcome({ status: 'unknown', reason: row.blocked })
    if (spec.fact !== undefined) return outcome(statedFact(sheet, spec.fact, member))
    if (subject.totals.entries === 0) {
      const reason = subject.unread[0]?.reason ?? 'the record holds no entries'
      return outcome({ status: 'unknown', reason })
    }
    const before = opts.previous?.find(
      (known) =>
        known.runId === opts.runId &&
        known.id === spec.id &&
        known.member === member &&
        known.digest === digest &&
        known.status !== 'failed',
    )
    return before ?? outcome(await read(call, row, subject, count, spent))
  } catch (error) {
    return outcome({ status: 'failed', reason: errorText(error) })
  }
}

function statedFact(sheet: FactSheet, name: string, member: string | null): Settled {
  const { value, uri, text } = sheet.read(name, member)
  if (isUnavailable(value)) return { status: 'unknown', reason: value.unavailable }
  const evidence = [{ uri, excerpt: text }]
  return {
    status: 'answered',
    reason: null,
    value,
    answer: text,
    findings: [
      {
        finding: { severity: 'info', claim: text, evidence, confidence: 1 },
        citations: [{ uri, excerpt: text, source: 'fact', member, at: null }],
        verified: true,
      },
    ],
  }
}

/** One investigation. What it says is an answer only once the verifier has checked it. */
async function read(
  call: Call,
  row: QuestionRow,
  subject: Subject,
  count: ReadingCount,
  spent: Spending,
): Promise<Settled> {
  const { spec } = row
  const run = await investigate(call, row, spent, {
    id: `question.${spec.id}`,
    phase: 'trace-question',
    engine: call.opts.engine,
    question: `${spec.question.trim()}\n${answerForm(spec)}`,
    instructions: [
      READER_RULES,
      spec.evidence === undefined
        ? ''
        : `Only these can settle it: ${spec.evidence.map((source) => SOURCE_MEANING[source]).join('; ')}. A quote from anything else is refused.`,
      spec.instructions?.trim() ?? '',
    ],
    store: subject.store,
    count,
  })
  const findings: VerifiedTraceFinding[] = [
    ...run.findings.map((finding, index) => admitted(call, spec, finding, run.quotes[index]!)),
    ...run.refused.map(({ finding, reason }) => ({
      finding,
      citations: [],
      verified: false,
      why: reason,
    })),
  ]
  const said = readAnswer(spec, run.answer)
  if ('unreadable' in said) return { status: 'failed', reason: said.unreadable, findings }
  if ('unknown' in said) return { status: 'unknown', reason: said.unknown, findings }
  const { proposed } = said
  const claims = findings.filter((finding) => finding.verified === null)
  if (claims.length === 0) {
    const reason = whyNoClaim(findings, said.found, subject, count)
    if (reason !== null) return { status: 'unknown', reason, proposed, findings }
  }
  try {
    return await verify(call, row, subject, spent, { proposed, claims, findings })
  } catch (error) {
    const reason = `the answer was not checked: ${errorText(error)}`
    return { status: 'failed', reason, proposed, findings }
  }
}

/** Why an answer that rests on no claim cannot stand; null when the reader saw everything. */
function whyNoClaim(
  findings: readonly VerifiedTraceFinding[],
  found: boolean,
  { unread, totals }: Subject,
  { whole }: ReadingCount,
): string | null {
  if (findings.length > 0) return `no claim could be used: ${findings[0]!.why}`
  if (found) return 'the reader says it found something and quotes nothing'
  if (unread.length > 0) {
    return `nothing was quoted, and the record does not hold the work of ${unread.length} members`
  }
  return whole.size < totals.entries
    ? `nothing was quoted, and the reader opened ${whole.size} of ${totals.entries} entries whole`
    : null
}

/** A finding with the quotes that count for this question, or why it has none. */
function admitted(
  call: Call,
  { evidence }: TraceQuestionSpec,
  finding: RawAnalystFinding,
  quotes: readonly LocatedQuote[],
): VerifiedTraceFinding {
  const all = quotes.map((quote) => citationOf(quote, call.run.memberOf))
  if (all.length === 0) {
    return { finding, citations: [], verified: false, why: 'it quotes no entry' }
  }
  const citations =
    evidence === undefined
      ? all
      : all.filter(({ source }) => source !== 'unclear' && evidence.includes(source))
  if (citations.length > 0) return { finding, citations, verified: null }
  const quoted = [...new Set(all.map(({ source }) => SOURCE_MEANING[source]))].join(' and ')
  const wanted = evidence!.map((source) => SOURCE_MEANING[source]).join(' or ')
  return {
    finding,
    citations: all,
    verified: false,
    why: `it quotes ${quoted}, and only ${wanted} can settle this question`,
  }
}

async function verify(
  call: Call,
  row: QuestionRow,
  subject: Subject,
  spent: Spending,
  {
    proposed,
    claims,
    findings,
  }: {
    proposed: ProposedAnswer
    claims: readonly VerifiedTraceFinding[]
    findings: readonly VerifiedTraceFinding[]
  },
): Promise<Settled> {
  const { spec } = row
  const handed = claims.flatMap(({ citations }) =>
    citations.flatMap(({ uri, source }) => {
      const at = source === 'fact' ? null : parseTraceSpanEvidenceUri(uri)
      return at === null ? [] : [{ trace_id: at.traceId, span_id: at.spanId }]
    }),
  )
  // A claim speaks for the moment of its last quote; what could end it comes after that.
  const spokenFor = claims.map(({ citations }) => instants(citations).at(-1) ?? null)
  const known = spokenFor.filter((at) => at !== null)
  // A quote with no readable time could be followed by anything, so everything stays open.
  const undated = claims.some(
    ({ citations }, index) =>
      spokenFor[index] === null && citations.some(({ source }) => source !== 'fact'),
  )
  const store =
    claims.length === 0 || undated
      ? subject.store
      : call.opts.store.within!([
          ...handed.map(({ trace_id, span_id }) => ({ trace_id, span_ids: [span_id] })),
          ...(known.length === 0
            ? []
            : subject.entries.map((entry) => ({ ...entry, after: Math.min(...known) }))),
        ])
  const count = new ReadingCount(call.limits.maxOutputChars, handed)
  const run = await investigate(call, row, spent, {
    id: `verify.${spec.id}`,
    phase: 'trace-question-verifier',
    engine: call.verifier,
    question: [
      `QUESTION: ${spec.question.trim()}`,
      ...(spec.instructions === undefined ? [] : [`WHAT COUNTS: ${spec.instructions.trim()}`]),
      `ANSWER: ${claimedAnswer(spec, proposed, claims.length)}`,
      ...claims.flatMap((claim, index) => [
        `claim-${index + 1}: ${claim.finding.claim}`,
        ...claim.citations.map((citation) => `  ${described(citation, call.run.start)}`),
      ]),
    ].join('\n'),
    instructions: [VERIFIER_RULES, claims.length === 0 ? NO_CLAIM_RULE : ''],
    store,
    count,
  })
  const { entries } = await entryTotals(store, call.opts.signal)
  if (entries > count.handed.size && !count.lookedFurther) {
    throw new Error('the verifier did not look at the rest of the record')
  }
  const verdict = readVerdict(run.answer)
  const checked = claims.map((claim, index): VerifiedTraceFinding => {
    const until = endedBy(call, run, `claim-${index + 1}`, spokenFor[index]!)
    if (until !== null) return { ...claim, verified: false, why: 'a later entry ended it', until }
    const said = verdict.claims.get(index + 1)
    if (said === undefined) return { ...claim, why: 'the verifier did not judge it' }
    return said.shown
      ? { ...claim, verified: true }
      : { ...claim, verified: false, why: said.why || 'its quotes do not show it' }
  })
  const kept = [...checked, ...findings.filter((finding) => !claims.includes(finding))]
  const unsettled = (reason: string): Settled => ({
    status: 'unknown',
    reason,
    proposed,
    findings: kept,
  })
  const against = run.findings.findIndex(
    ({ subject }, index) => subject === 'counterexample' && run.quotes[index]!.length > 0,
  )
  if (against >= 0) {
    return unsettled(
      `the verifier found an entry against it: ${run.findings[against]!.claim} (${run.quotes[against]![0]!.uri})`,
    )
  }
  if (!verdict.holds) return unsettled(`the verifier refused it: ${verdict.why}`)
  const holding = checked.filter((claim) => claim.verified === true)
  if (claims.length > 0 && holding.length === 0) {
    if (checked.some((claim) => claim.verified === null)) {
      throw new Error('the verifier did not judge its claims')
    }
    const until = checked.find((claim) => claim.until !== undefined)?.until
    return unsettled(
      until === undefined
        ? `no claim is shown by its quotes: ${checked[0]!.why}`
        : `it was true earlier and not at the end: ${until.uri} ended it`,
    )
  }
  const settled = finalAnswer(spec, proposed, holding, call.run.start)
  return 'reason' in settled
    ? unsettled(settled.reason)
    : { status: 'answered', reason: null, ...settled, findings: kept }
}

/** The verifier's lines. A claim judged both ways counts as not shown. */
function readVerdict(words: string): {
  holds: boolean
  why: string
  claims: ReadonlyMap<number, { shown: boolean; why: string }>
} {
  const text = words.trim()
  const verdict = /^\W*(HOLDS|REFUSED)\b[\s:.,-]*(.*)/iu.exec(text)
  if (verdict === null) throw new Error('the verifier gave no verdict')
  const claims = new Map<number, { shown: boolean; why: string }>()
  for (const line of text.matchAll(/claim-(\d+)\W{0,5}(NOT\s+)?SHOWN\b[ \t:.,-]*([^\n]*)/giu)) {
    const claim = Number(line[1])
    if (claims.get(claim)?.shown === false) continue
    claims.set(claim, { shown: line[2] === undefined, why: line[3]!.trim() })
  }
  return {
    holds: verdict[1]!.toUpperCase() === 'HOLDS',
    why: verdict[2]!.trim() || 'it gave no reason',
    claims,
  }
}

/** The entry the verifier says ended a claim, when it is real and later than the claim's last quote. */
function endedBy(
  call: Call,
  run: TraceAnalystRun,
  claim: string,
  spokenFor: number | null,
): TraceCitation | null {
  if (spokenFor === null) return null
  const quotes = run.findings.flatMap(({ subject }, index) =>
    subject === claim ? run.quotes[index]! : [],
  )
  return (
    quotes
      .map((quote) => citationOf(quote, call.run.memberOf))
      .find((citation) => instants([citation]).some((at) => at > spokenFor)) ?? null
  )
}

/** The answer from what holds. A reader's own prose may state a number nobody checked, so it is not used. */
function finalAnswer(
  { answer: form = 'text' }: TraceQuestionSpec,
  proposed: ProposedAnswer,
  holding: readonly VerifiedTraceFinding[],
  start: number | null,
): ProposedAnswer | { reason: string } {
  if (form === 'text') return proposed
  const claims = holding.map(({ finding }) => finding.claim).join('\n')
  if (form === 'count') return { value: holding.length, answer: claims || 'None.' }
  if (form !== 'time') {
    return { value: proposed.value, answer: claims || form[proposed.value as string]! }
  }
  if (holding.length === 0) return { value: null, answer: 'It never happened.' }
  const at = instants(holding.flatMap(({ citations }) => citations))[0]
  return at === undefined || start === null
    ? { reason: 'the quoted entries carry no readable time' }
    : { value: recordMinute(at, start), answer: claims }
}

function described(citation: TraceCitation, start: number | null): string {
  const { uri, excerpt, source, member, action } = citation
  const at = instants([citation])[0]
  return [
    SOURCE_MEANING[source],
    ...(member === null ? [] : [`member ${member}`]),
    ...(at === undefined || start === null ? [] : [`minute ${recordMinute(at, start)}`]),
    ...(action === undefined ? [] : [`from the call ${action}`]),
    `${uri}: ${JSON.stringify(excerpt)}`,
  ].join(', ')
}

/** When the quotes were recorded, earliest first. */
const instants = (citations: readonly TraceCitation[]): number[] =>
  citations.flatMap(({ at }) => spanEpochMillis(at) ?? []).sort((a, b) => a - b)

async function investigate(
  { opts, sheet }: Call,
  { spec, member }: QuestionRow,
  spent: Spending,
  task: {
    id: string
    phase: string
    engine: TraceAnalysisEngine
    question: string
    instructions: readonly string[]
    store: TraceAnalysisStore
    count: ReadingCount
  },
): Promise<TraceAnalystRun> {
  opts.signal?.throwIfAborted()
  let receipt: AnalystUsageReceipt | undefined
  try {
    return await runTraceAnalyst({
      definition: defineTraceAnalyst({
        id: task.id,
        description: `trace question ${spec.id}`,
        area: 'question',
        version: DEFINITION_VERSION,
        question: task.question,
        instructions: [
          ...task.instructions,
          member === null
            ? ''
            : `The question is about ${member} alone, and you can open only its entries.`,
        ]
          .filter(Boolean)
          .join('\n\n'),
        toolGroup: 'all',
        prepareContext: () => sheet.print(member),
        ...(opts.limits ? { limits: opts.limits } : {}),
      }),
      engine: task.engine,
      store: withFacts(task.store, sheet.storeFor(member)),
      onToolResult: task.count.add,
      context: {
        runId: opts.runId,
        correlationId: [opts.runId, task.id, ...(member === null ? [] : [member])].join(':'),
        costLedger: opts.costLedger,
        costPhase: task.phase,
        recordUsage: (usage) => {
          receipt = usage
        },
        ...(opts.signal ? { signal: opts.signal } : {}),
        ...(opts.log ? { log: opts.log } : {}),
      },
    })
  } finally {
    spent.add(receipt)
  }
}

/** What one row cost. One unknown part makes the total unknown. */
class Spending {
  private modelCalls: number | null = 0
  private toolCalls: number | null = 0
  private costUsd: number | null = 0

  add(receipt: AnalystUsageReceipt | undefined): void {
    const plus = (total: number | null, part: number | null | undefined): number | null =>
      total === null || part == null ? null : total + part
    this.modelCalls = plus(this.modelCalls, receipt?.activity?.modelCalls)
    this.toolCalls = plus(this.toolCalls, receipt?.activity?.toolCalls)
    this.costUsd = plus(this.costUsd, receipt?.cost.usd)
  }

  totals(): Pick<TraceQuestionOutcome, 'modelCalls' | 'toolCalls' | 'costUsd'> {
    return { modelCalls: this.modelCalls, toolCalls: this.toolCalls, costUsd: this.costUsd }
  }
}

const engineName = (engine: TraceAnalysisEngine): string =>
  engine.model === undefined ? engine.id : `${engine.id}:${engine.model}`

function digestOf(
  { opts, verifier, limits, sheet }: Call,
  { spec, member }: QuestionRow,
  subject: Subject,
): string {
  const engines = [opts.engine, verifier].map(({ id, model, version, executionConfig }) => ({
    id,
    model,
    version,
    executionConfig,
  }))
  const parts = {
    question: spec,
    facts: sheet.facts(member),
    ...(spec.fact === undefined
      ? {
          entries: subject.totals.traces,
          unread: subject.unread,
          rules: [READER_RULES, VERIFIER_RULES, NO_CLAIM_RULE],
          engines,
          limits,
        }
      : {}),
  }
  // A field left undefined is absent, as it is once a row is stored as JSON.
  return hashCanonical(JSON.parse(JSON.stringify(parts)))
}

function errorText(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}
