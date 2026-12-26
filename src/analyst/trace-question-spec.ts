/** A question as data: its fields, the answers it allows, and how a reader's words are read against them. */

import type { MemberSelector } from '../organization'
import { parseMemberSelector } from '../organization/invariants'
import { EVIDENCE_SOURCES, type EvidenceSource } from './trace-question-evidence'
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
  /** The only sources whose words can settle this question. Default: any. */
  readonly evidence?: readonly EvidenceSource[]
  /** Name of the fact that answers it. No model is asked. */
  readonly fact?: string
  /** One answer for each member. Default: one answer. */
  readonly per?: 'member'
  /** Whose work to read. Default: everybody's. */
  readonly members?: MemberSelector
}

const QUESTION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u
const ANSWER_ID = /^[a-z0-9][a-z0-9-]{0,39}$/u
const FIELDS = [
  'id',
  'question',
  'instructions',
  'answer',
  'evidence',
  'fact',
  'per',
  'members',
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
    if (spec.members !== undefined) {
      parseMemberSelector(spec.members, `askTraceQuestions: members of question ${spec.id}`)
    }
    if (spec.fact !== undefined) {
      if (typeof spec.fact !== 'string' || spec.fact.trim() === '') refuse('names an empty fact')
      if (spec.answer !== undefined || spec.evidence !== undefined) {
        refuse('is answered by a fact, so it takes no answer form and no evidence')
      }
      if (spec.members !== undefined && spec.per === undefined) {
        refuse('asks a fact of the run, so it selects no members')
      }
    }
    const { evidence, answer = 'text' } = spec
    if (
      evidence !== undefined &&
      (!Array.isArray(evidence) ||
        evidence.length === 0 ||
        evidence.some((source) => !EVIDENCE_SOURCES.includes(source)))
    ) {
      refuse(`takes evidence from a list of ${EVIDENCE_SOURCES.join(', ')}`)
    }
    if (answer === 'text' || answer === 'count' || answer === 'time') continue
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
  }
}

/** What the reader is told about the answer it returns. */
export function answerForm({ answer = 'text' }: TraceQuestionSpec): string {
  if (answer === 'text') {
    return 'Answer in prose. Line 1 is UNKNOWN when the record does not settle it.'
  }
  if (answer === 'count') {
    return 'Return one finding for each separate thing, and do not count them: code does. Line 1 of your answer: FOUND, NONE or UNKNOWN.'
  }
  if (answer === 'time') {
    return 'Return a finding that quotes the entry where it first happened, and do not state a time: code reads it. Line 1 of your answer: FOUND, NONE (it never happened) or UNKNOWN.'
  }
  return [
    `Line 1 of your answer is one of these and nothing else: ${Object.keys(answer).join(', ')} or UNKNOWN.`,
    ...Object.entries(answer).map(([option, meaning]) => `${option} = ${meaning.trim()}`),
  ].join('\n')
}

/** What a reader said, before it is checked. */
export interface ProposedAnswer {
  readonly value: RunFact
  readonly answer: string | null
}

/** Read a reader's words against the answers the question allows. */
export function readAnswer(
  { answer: form = 'text' }: TraceQuestionSpec,
  words: string,
): { proposed: ProposedAnswer; found: boolean } | { unknown: string } | { unreadable: string } {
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
      : { proposed: { value: null, answer: text }, found: false }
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
    ? { proposed: { value: null, answer }, found: word === 'found' }
    : { proposed: { value: word, answer }, found: false }
}

/** The answer as the second reader sees it: what is claimed, without the first reader's reasoning. */
export function claimedAnswer(
  { answer: form = 'text' }: TraceQuestionSpec,
  { value, answer }: ProposedAnswer,
  claims: number,
): string {
  if (form === 'text') return answer!
  if (form === 'count') {
    return claims === 0
      ? 'none; the record holds no such thing'
      : 'each claim below is one separate thing asked for. Code counts those you find shown, so refuse the answer only if they are not what was asked for.'
  }
  if (form === 'time') {
    return claims === 0
      ? 'it never happened'
      : 'it first happened at the earliest quote below; code reads the time'
  }
  return `${value} (${form[value as string]})`
}
