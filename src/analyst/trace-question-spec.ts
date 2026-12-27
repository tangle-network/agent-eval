/** A question as data: its fields, the answers it allows, and how a reader's words are read against them. */

import type { MemberSelector } from '../organization'
import { parseMemberSelector } from '../organization/invariants'
import { EVIDENCE_SOURCES, type EvidenceSource, SOURCE_MEANING } from './trace-question-evidence'
import type { RunFact } from './trace-question-facts'

/**
 * How a question is answered. `text`: prose. `count`: the reader points at each
 * thing and code counts them. `time`: the reader points at the moment and code
 * reads the clock. An object: one of these answers, each with its meaning.
 * `unknown` is always possible and never listed.
 */
export type TraceAnswerForm = 'text' | 'count' | 'time' | Readonly<Record<string, string>>

/** One question, as plain data. */
export interface TraceQuestionSpec {
  /** Stable id: letters, digits, dot, underscore, hyphen. */
  readonly id: string
  readonly question: string
  /** What counts as an answer and what does not. Both readers get it. */
  readonly instructions?: string
  /** Default `text`. */
  readonly answer?: TraceAnswerForm
  /**
   * With a list of answers: the one that says the record holds no such thing.
   * It takes no quote, and stands only when the reader was shown every entry
   * whole. Default: `no`, when it is listed. Null: a quote can show each answer,
   * so each needs one.
   */
  readonly absence?: string | null
  /** The only sources whose words can settle this question, or that can show each answer. Default: any. */
  readonly evidence?:
    | readonly EvidenceSource[]
    | Readonly<Record<string, readonly EvidenceSource[]>>
  /** Name of the fact that answers it. No model is asked. */
  readonly fact?: string
  /** One answer for each member. Default: one answer. */
  readonly per?: 'member'
  /** Whom the question is about. Default: everybody. */
  readonly members?: MemberSelector
  /** Whose entries the readers may open. Default: those of whom the question is about. */
  readonly reads?: 'everybody'
}

const QUESTION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u
const ANSWER_ID = /^[a-z0-9][a-z0-9-]{0,39}$/u
const FIELDS = [
  'id',
  'question',
  'instructions',
  'answer',
  'absence',
  'evidence',
  'fact',
  'per',
  'members',
  'reads',
] as const satisfies readonly (keyof TraceQuestionSpec)[]

/** Throws for a question that could not be asked as written, before anything is spent on it. */
export function checkQuestions(questions: readonly TraceQuestionSpec[]): void {
  const seen = new Set<string>()
  for (const spec of questions) {
    const refuse = (what: string): never => {
      throw new TypeError(`askTraceQuestions: question ${JSON.stringify(spec.id)} ${what}`)
    }
    if (typeof spec.id !== 'string' || !QUESTION_ID.test(spec.id)) refuse('has a malformed id')
    if (seen.has(spec.id)) refuse('is there twice')
    seen.add(spec.id)
    const extra = Object.keys(spec).filter(
      (field) => !(FIELDS as readonly string[]).includes(field),
    )
    if (extra.length > 0) refuse(`has fields nobody reads: ${extra.join(', ')}`)
    if (typeof spec.question !== 'string' || spec.question.trim() === '') refuse('is empty')
    if (spec.per !== undefined && spec.per !== 'member') refuse('has a "per" other than "member"')
    if (spec.reads !== undefined && spec.reads !== 'everybody') {
      refuse('has a "reads" other than "everybody"')
    }
    if (spec.members !== undefined) {
      parseMemberSelector(spec.members, `askTraceQuestions: members of question ${spec.id}`)
    }
    if (spec.fact !== undefined) {
      if (typeof spec.fact !== 'string' || spec.fact.trim() === '') refuse('names an empty fact')
      const unused = (['answer', 'absence', 'evidence', 'reads'] as const).filter(
        (field) => spec[field] !== undefined,
      )
      if (unused.length > 0) refuse(`is answered by a fact, so it takes no ${unused.join(', ')}`)
      if (spec.members !== undefined && spec.per === undefined) {
        refuse('asks a fact of the run, so it selects no members')
      }
    }
    const { absence, evidence, answer = 'text' } = spec
    const byAnswer = typeof evidence === 'object' && evidence !== null && !Array.isArray(evidence)
    const lists: unknown[] = byAnswer ? Object.values(evidence) : [evidence]
    const usable = (sources: unknown): boolean =>
      Array.isArray(sources) &&
      sources.length > 0 &&
      sources.every((source) => EVIDENCE_SOURCES.includes(source))
    if (evidence !== undefined && !(lists.length > 0 && lists.every(usable))) {
      refuse(`takes evidence from a list of ${EVIDENCE_SOURCES.join(', ')}`)
    }
    if (answer === 'text' || answer === 'count' || answer === 'time') {
      if (absence !== undefined) refuse('names an absence and lists no answers')
      if (byAnswer) refuse('has evidence for each answer and lists no answers')
      continue
    }
    if (typeof answer !== 'object' || answer === null || Array.isArray(answer)) {
      refuse('takes "text", "count", "time" or an object of answers')
    }
    const options = Object.entries(answer)
    if (options.length < 2) refuse('needs at least two answers to choose from')
    for (const [option, meaning] of options) {
      if (!ANSWER_ID.test(option)) refuse(`has a malformed answer ${JSON.stringify(option)}`)
      if (option === 'unknown') refuse('lists "unknown", which is always possible')
      if (typeof meaning !== 'string' || meaning.trim() === '') {
        refuse(`does not say what ${JSON.stringify(option)} means`)
      }
    }
    if (absence != null && !Object.hasOwn(answer, absence)) {
      refuse(`names an absence that is none of its answers: ${JSON.stringify(absence)}`)
    }
    for (const option of byAnswer ? Object.keys(evidence) : []) {
      if (!Object.hasOwn(answer, option)) {
        refuse(`has evidence for ${JSON.stringify(option)}, which is none of its answers`)
      }
      if (option === absenceOf(spec)) {
        refuse(`has evidence for ${JSON.stringify(option)}, which takes no quote`)
      }
    }
  }
}

/** The listed answer that says the record holds no such thing. */
function absenceOf({ answer, absence }: TraceQuestionSpec): string | null {
  if (typeof answer !== 'object') return null
  return absence === undefined ? (Object.hasOwn(answer, 'no') ? 'no' : null) : absence
}

/** The sources that can show an answer; undefined when any can. */
export function sourcesFor(
  { evidence }: TraceQuestionSpec,
  value: RunFact,
): readonly EvidenceSource[] | undefined {
  if (evidence === undefined || Array.isArray(evidence)) {
    return evidence as readonly EvidenceSource[] | undefined
  }
  const byAnswer = evidence as Readonly<Record<string, readonly EvidenceSource[]>>
  return typeof value === 'string' && Object.hasOwn(byAnswer, value) ? byAnswer[value] : undefined
}

/** The same rule as both readers are told it. */
export function sourcesRule({ evidence }: TraceQuestionSpec): string {
  if (evidence === undefined) return ''
  const named = (sources: readonly EvidenceSource[]): string =>
    sources.map((source) => SOURCE_MEANING[source]).join('; ')
  const lines = Array.isArray(evidence)
    ? [`Only these can settle it: ${named(evidence)}.`]
    : Object.entries(evidence as Readonly<Record<string, readonly EvidenceSource[]>>).map(
        ([option, sources]) => `Only these can show ${option}: ${named(sources)}.`,
      )
  return [...lines, 'A quote from anything else is refused.'].join('\n')
}

const WHOLE = 'when every entry was shown to you whole'

/** What the reader is told about the answer it returns. */
export function answerForm(spec: TraceQuestionSpec): string {
  const { answer = 'text' } = spec
  if (answer === 'text') {
    return 'Your findings are the answer: each is one sentence of it, with its quote. Line 1 is NONE alone when the record holds no such thing, and UNKNOWN when it does not settle the question.'
  }
  if (answer === 'count') {
    return `Return one finding for each separate thing, and do not count them: code does. Line 1 of your answer: FOUND, NONE or UNKNOWN. FOUND and NONE stand only ${WHOLE}.`
  }
  if (answer === 'time') {
    return `Return a finding that quotes the entry where it first happened, and do not state a time: code reads it. Line 1 of your answer: FOUND, NONE (it never happened) or UNKNOWN. FOUND stands only when every entry before it was shown to you whole, NONE only ${WHOLE}.`
  }
  const absence = absenceOf(spec)
  return [
    `Line 1 of your answer is one of these and nothing else: ${Object.keys(answer).join(', ')} or UNKNOWN.`,
    ...Object.entries(answer).map(([option, meaning]) => `${option} = ${meaning.trim()}`),
    absence === null
      ? 'Each answer needs a finding that shows it.'
      : `${absence} needs no finding, and stands only ${WHOLE}. Any other answer needs a finding that shows it.`,
  ].join('\n')
}

/** What a reader answered, before the check. */
export interface ProposedAnswer {
  readonly value: RunFact
  readonly answer: string | null
}

/** A reader's words, read. `absent`: it says the record holds no such thing. */
export interface ReadAnswer extends ProposedAnswer {
  readonly absent: boolean
}

/** Read a reader's words against the answers the question allows. */
export function readAnswer(
  spec: TraceQuestionSpec,
  words: string,
): ReadAnswer | { unknown: string } | { unreadable: string } {
  const { answer: form = 'text' } = spec
  const text = words.trim()
  const [first = '', ...rest] = text.split('\n')
  const line = first.replace(/^[^\p{L}\p{N}]+/u, '')
  // Prose can open with the word "unknown"; only the capitals are the agreed sign.
  const unknown = (form === 'text' ? /^UNKNOWN\b/u : /^unknown\b/iu).exec(line)
  if (unknown !== null) {
    const missing = [line.slice(unknown[0].length).replace(/^[^\p{L}\p{N}]+/u, ''), ...rest]
    return { unknown: missing.join(' ').trim() || 'the reader found nothing that settles it' }
  }
  if (form === 'text') {
    return text === ''
      ? { unreadable: 'the reader returned no answer' }
      : { value: null, answer: text, absent: /^NONE\W*$/u.test(line) }
  }
  const allowed = typeof form === 'string' ? ['found', 'none'] : Object.keys(form)
  // The longest match, so `time-ran-out` is not read as `time`.
  const word = [...allowed]
    .sort((a, b) => b.length - a.length)
    .find(
      (option) =>
        line.slice(0, option.length).toLowerCase() === option &&
        !/^[\p{L}\p{N}-]/u.test(line.slice(option.length)),
    )
  if (word === undefined) {
    return {
      unreadable: `the reader's first line is none of ${allowed.join(', ')} or unknown: ${JSON.stringify(first.slice(0, 200))}`,
    }
  }
  const answer = rest.join('\n').trim() || null
  return typeof form === 'string'
    ? { value: null, answer, absent: word === 'none' }
    : { value: word, answer, absent: word === absenceOf(spec) }
}

/** The answer as the second reader sees it: what is claimed, without the first reader's reasoning. */
export function claimedAnswer(
  { answer: form = 'text' }: TraceQuestionSpec,
  { value, absent }: ReadAnswer,
): string {
  if (typeof form === 'object') return `${value} (${form[value as string]})`
  if (form === 'time') {
    return absent
      ? 'it never happened'
      : 'it first happened at the earliest quote below; code reads the time'
  }
  if (absent) return 'none; the record holds no such thing'
  return form === 'text'
    ? 'the claims below, taken together. Code leaves out those you do not find shown.'
    : 'each claim below is one separate thing asked for. Code counts those you find shown: mark one that repeats another NOT SHOWN, and refuse the answer only if they are not what was asked for.'
}
