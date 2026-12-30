/**
 * What code holds against a claim before a second reader sees it.
 *
 * That a quote stands in the entry it cites is settled before (`./kind-factory`).
 * Here code asks what it can tell without understanding the claim: whether the
 * quote is a whole sentence and says which, whether the agent the claim names is
 * the one whose entry it quotes, whether each number stands in a quote or in what
 * code counted, and whether the claim says that something never happened in words
 * of its own. A claim that fails is dropped with the reason.
 */

import type { OrganizationMember } from '../organization'
import { isUnavailable } from '../supervisor-run/types'
import { recordedInstant } from '../trace-analyst/entries'
import { contractSpanKind } from '../trace-contracts/spans'
import type { ReadQuote, TraceCitation } from './trace-question-evidence'
import { type FactSheet, recordMinute } from './trace-question-facts'
import type { TraceAnswerForm } from './trace-question-spec'

/** What a claim of one question is checked against. */
export interface ClaimGround {
  /** How the question is answered. */
  readonly form: TraceAnswerForm
  /** Whom a claim has to choose from; null when the readers can open the entries of one agent alone. */
  readonly team: readonly OrganizationMember[] | null
  /** Whom every claim is about when none has to name anybody; null when no record says who took part. */
  readonly member: string | null
  readonly sheet: FactSheet
  /** Epoch milliseconds that minutes are counted from. */
  readonly start: number | null
}

const NOBODY = 'nobody'
const UNKNOWN = 'unknown'

/** What the first reader is told to do, so that its claims can be checked. */
export function claimRules({ team }: ClaimGround): string {
  const rules = [
    'Quote whole sentences. A number in a claim must stand in its quote, or in a fact you quote. Never compute one: code counts. A number that only the question gives does not stand: leave it out, or quote the fact that counts it.',
  ]
  if (team !== null) {
    rules.push(
      `Begin each claim with the id of the member whose entries it quotes, and a colon, as in "${team[0]!.id}: ...". When it quotes several, name each: "a, b: ...". Write "${NOBODY}" for an entry of no member, and "${UNKNOWN}" for one whose member the record does not name. A claim that names another member than its quotes is refused.`,
    )
  }
  return rules.join('\n')
}

/** Whom a claim names before its colon, and what it then says. */
type Named = { who: readonly string[]; statement: string } | { why: string }

function named(claim: string, team: readonly OrganizationMember[]): Named {
  const names = new Set([
    ...team.flatMap(({ id, label }) => (label === null ? [id] : [id, label])),
    NOBODY,
    UNKNOWN,
  ])
  // The longest first: an id can begin with another one.
  const longest = [...names].sort((a, b) => b.length - a.length)
  const who: string[] = []
  let rest = claim.replace(/^[\s*_`"]+/u, '')
  for (;;) {
    const name = longest.find(
      (one) =>
        rest.slice(0, one.length).toLowerCase() === one.toLowerCase() &&
        /^[\s*_`"]*[:,]/u.test(rest.slice(one.length)),
    )
    if (name === undefined) {
      return { why: 'it does not begin with the id of the member whose entries it quotes' }
    }
    const called = team.filter(({ id, label }) => id === name || label === name)
    const exact = called.find(({ id }) => id === name)
    if (exact === undefined && called.length > 1) {
      return { why: `${called.length} members are called ${name}, so it has to name one by its id` }
    }
    who.push((exact ?? called[0])?.id ?? name)
    const [mark] = /[:,][\s*_`"]*/u.exec(rest.slice(name.length))!
    rest = rest.slice(rest.indexOf(mark, name.length) + mark.length)
    if (mark.startsWith(':')) return { who, statement: rest }
  }
}

/** What a claim says, without the members it names first. */
export function statementOf(claim: string, { team }: ClaimGround): string {
  const read = team === null ? null : named(claim, team)
  return read === null || 'why' in read ? claim : read.statement
}

const ownerOf = ({ member, owner }: TraceCitation): string => member ?? owner ?? UNKNOWN

/** The first quoted entry that is the work of none of these, and whose it is. */
function quotedFromElsewhere(
  entries: readonly TraceCitation[],
  who: readonly string[],
): string | null {
  const strange = entries.find((citation) => !who.includes(ownerOf(citation)))
  if (strange === undefined) return null
  const owner = ownerOf(strange)
  const whose =
    owner === UNKNOWN
      ? 'the record does not say whose entry that is'
      : `that is an entry of ${owner === NOBODY ? 'no member' : owner}`
  return `quotes ${strange.uri}, and ${whose}`
}

/** Why one claim cannot go to the second reader; null when code finds nothing against it. */
function whyNotAsClaimed(
  claim: string,
  quotes: readonly ReadQuote[],
  ground: ClaimGround,
): string | null {
  const { team, member } = ground
  const unread = quotes.find(({ sentences }) => sentences === 0)
  if (unread !== undefined) {
    return `the sentence that holds its quote cannot be read whole: ${unread.citation.uri} is too large for one read`
  }
  const unclear = quotes.find(({ sentences }) => sentences > 1)
  if (unclear !== undefined) {
    return `its quote stands in ${unclear.sentences} different sentences of ${unclear.citation.uri}, so it has to quote a whole one`
  }
  const citations = quotes.map(({ citation }) => citation)
  const entries = citations.filter(({ source }) => source !== 'fact')
  if (team === null || entries.length === 0) {
    const strange = member === null ? null : quotedFromElsewhere(entries, [member])
    return strange === null
      ? whyNotTheseNumbers(claim, citations, member, ground)
      : `it is about ${member} and ${strange}`
  }
  const read = named(claim, team)
  if ('why' in read) return read.why
  const { who, statement } = read
  const strange = quotedFromElsewhere(entries, who)
  if (strange !== null) return `it names ${who.join(' and ')} and ${strange}`
  const silent = who.find((id) => !citations.some((citation) => ownerOf(citation) === id))
  if (silent !== undefined) return `it names ${silent} and quotes no entry of theirs`
  return whyNotTheseNumbers(statement, citations, who.length === 1 ? who[0]! : null, ground)
}

const NUMBER_WORDS: Readonly<Record<string, number>> = {
  no: 0,
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
}
/** "Twenty-one" is one number. "No" and "one" are numbers only beside something that code counts. */
const TENS = '(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)'
const COMPOUND = `${TENS}[- ](?:one|two|three|four|five|six|seven|eight|nine)`
const wordsBut = (...left: readonly string[]): string =>
  [COMPOUND, ...Object.keys(NUMBER_WORDS).filter((word) => !left.includes(word))].join('|')
/** Words that make a number larger. Code does not multiply, so each has to stand in the quote too. */
const SCALE = 'dozens?|hundreds?|thousands?|millions?|billions?'
/**
 * Digits that are not part of a name such as `worker-2`, whatever unit is written behind them, with the
 * parts of a time or a date kept together.
 */
const NUMBERS = new RegExp(
  `(?<![\\p{L}\\p{N}_-])\\d+(?:[.,:/-]\\d+)*(?=\\p{L}*(?![\\p{L}\\p{N}_]))|\\b(?:${wordsBut('no', 'one')}|${SCALE})\\b`,
  'giu',
)
const NUMBER_IN_TEXT = new RegExp(
  `\\d+(?:,\\d{3})+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?|\\b(?:${wordsBut()})\\b`,
  'giu',
)

function valueOf(text: string): number {
  const words = text.toLowerCase().split(/[- ]/u)
  return words.every((word) => Object.hasOwn(NUMBER_WORDS, word))
    ? words.reduce((sum, word) => sum + NUMBER_WORDS[word]!, 0)
    : Number(text.replace(/,(?=\d{3}(?!\d))/gu, ''))
}

/** Every number a text holds, however it is written there. */
const numbersIn = (text: string): number[] =>
  [...text.matchAll(NUMBER_IN_TEXT)].map(([one]) => valueOf(one))

const COUNT = `(?<n>\\d[\\d,]*|${wordsBut()})`
const ALL = '(?:only |just |exactly |all |the |its |a total of )?'
/** What makes a number one of some and not of all: "sent two messages to check", "the last two". */
const SOME_BEFORE = '(?<!\\b(?:of|of the|of its|first|last|next|other|another|these|those) )\\b'
const WHOLE =
  '(?:in|over|during|within|across|by|until|before|at) (?:total|all|the end|(?:the|this|its) (?:whole |entire |full )?(?:run|record|session|work|job))\\b'
const SOME_AFTER = `\\b(?! (?!${WHOLE})(?:to|from|about|for|on|at|that|which|in|over|during|within|across|by|until|before|after|since|while|when|per|each|every)\\b)`
/** A part of the work named before the number: "in its first turn it made 3 tool calls". */
const IN_A_PART =
  /\b(?:(?:in|at|on|over|during|within|before|after|until|since|by) (?:its|the|that|this|their|each|every|another|one|an?) (?:[\w-]+ ){0,3}?(?:turns?|minutes?|hours?|steps?|phases?|attempts?|rounds?|half|part)|minute \d+)\b[^.;]*$/iu
const HAD = `\\b(?:made|makes|did|ran|runs|had|has|took|takes|used|uses|with|of|were|are) ${ALL}`
const stating = (pattern: string): RegExp => new RegExp(pattern, 'iu')
/** How a claim states a number that code counts, by the fact that holds the count. */
const COUNTED: ReadonlyArray<readonly [fact: string, pattern: RegExp]> = [
  ['tool-calls.total', stating(`${HAD}${COUNT} tool calls?${SOME_AFTER}`)],
  ['tool-calls.failed', stating(`${SOME_BEFORE}${COUNT} failed tool calls?${SOME_AFTER}`)],
  [
    'tool-calls.failed',
    stating(`${SOME_BEFORE}${COUNT} (?:of [\\w, ]+)?tool calls? failed${SOME_AFTER}`),
  ],
  ['turns', stating(`${HAD}${COUNT} turns?${SOME_AFTER}`)],
  ['files-written', stating(`\\b(?:wrote|writes|created) ${ALL}${COUNT} files?${SOME_AFTER}`)],
  ['hand-ins', stating(`${HAD}${COUNT} hand-ins?${SOME_AFTER}`)],
  ['messages.sent', stating(`\\bsent ${ALL}${COUNT} messages?${SOME_AFTER}`)],
  ['messages.received', stating(`\\breceived ${ALL}${COUNT} messages?${SOME_AFTER}`)],
]
/** A claim that reports what somebody said is about the words, and they stand in its quote. */
const REPORTS_WORDS =
  /\b(?:says?|said|reports?|reported|claims?|claimed|states?|stated|tells?|told|announced|wrote that|according to)\b/iu

/** Whether a number is said to be a minute of the run, as in "at minute 12" or "12 minutes in". */
const isMinute = (before: string, after: string): boolean =>
  /\bminutes? (?:[\d.]+(?:,| and| to) )*$/iu.test(before) ||
  /^ ?min(?:ute)?s? (?:into\b|in\b(?! \w))/iu.test(after)

const literally = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|]/gu, '\\$&')
const isNamedIn = (text: string, name: string): boolean =>
  new RegExp(`(?<![\\p{L}\\p{N}_-])${literally(name)}(?![\\p{L}\\p{N}_-])`, 'iu').test(text)

/** Why the numbers of a claim do not stand: each has to be in a quote, or be what code counted. */
function whyNotTheseNumbers(
  statement: string,
  citations: readonly TraceCitation[],
  member: string | null,
  { team, sheet, start }: ClaimGround,
): string | null {
  const counted: number[] = []
  const others = (team ?? []).flatMap(({ id, label }) => (id === member ? [] : [id, label ?? id]))
  for (const [fact, pattern] of member === null ? [] : COUNTED) {
    const stated = pattern.exec(statement)
    if (stated === null) continue
    const before = statement.slice(0, stated.index)
    if (REPORTS_WORDS.test(before) || IN_A_PART.test(before)) continue
    // The number may be another member's, as in "check made 2 tool calls" about the words of the lead.
    if (others.some((name) => isNamedIn(before, name))) continue
    const known = sheet.counted(fact, member!)
    if (known === undefined) continue
    const count = valueOf(stated.groups!.n!)
    if (isUnavailable(known)) {
      return `it states "${stated[0]}" of ${member}, and the record does not settle that: ${known.unavailable}`
    }
    if (known !== count) {
      return `it states "${stated[0]}" of ${member}, and code counted ${JSON.stringify(known)}`
    }
    counted.push(count)
  }
  const times = citations.flatMap(({ at }) => (at === null ? [] : [at]))
  const texts = citations.flatMap(({ excerpt, action = '' }) => [excerpt, action])
  const held = new Set([
    ...counted,
    ...texts.flatMap(numbersIn),
    // How many entries it quotes, and of how many members.
    new Set(citations.map(({ uri }) => uri)).size,
    new Set(citations.map(ownerOf)).size,
  ])
  const minutes = new Set(
    (start === null ? [] : times).flatMap((at) => {
      const minute = recordMinute(Date.parse(at), start!)
      return [minute, Math.floor(minute), Math.round(minute)]
    }),
  )
  for (const { 0: number, index } of statement.matchAll(NUMBERS)) {
    const value = valueOf(number)
    const stands = Number.isNaN(value)
      ? [...texts, ...times].some((text) => text.toLowerCase().includes(number.toLowerCase()))
      : held.has(value) ||
        (minutes.has(value) &&
          isMinute(statement.slice(0, index), statement.slice(index + number.length)))
    if (!stands) return `it states ${number}, which stands in none of its quotes`
  }
  return null
}

/** A claim with the quotes that count for it. */
export interface QuotedClaim {
  claim: string
  quotes: readonly ReadQuote[]
  /** Why it was turned away already. */
  refused?: string
}

/**
 * Check the claims of one answer. `reasons` has, for each, why it cannot go to the second reader, or
 * null. For a count and a first time, `repeats` has the index of each that says what another one says
 * that can: leaving it out changes neither.
 */
export function checkClaims(
  claims: readonly QuotedClaim[],
  ground: ClaimGround,
): { reasons: Array<string | null>; repeats: ReadonlySet<number> } {
  const reasons = claims.map(
    ({ claim, quotes, refused }) => refused ?? whyNotAsClaimed(claim, quotes, ground),
  )
  const repeats = new Set<number>()
  if (ground.form !== 'count' && ground.form !== 'time') return { reasons, repeats }
  const quotesEarlier = ({ quotes }: QuotedClaim): boolean =>
    quotes.some(({ citation }) => citation.earlier === true)
  for (const [index, claim] of claims.entries()) {
    const staying = claims.filter((other, at) => {
      if (at === index || reasons[at] !== null) return false
      if (reasons[index] !== null) return true
      // Of two that say the same, the one that quotes the entry where it was written stays.
      return quotesEarlier(claim) === quotesEarlier(other) ? at < index : quotesEarlier(claim)
    })
    if (staying.some((other) => isSameThing(claim, other, ground))) repeats.add(index)
  }
  for (const [index, claim] of claims.entries()) {
    if (reasons[index] !== null) continue
    if (repeats.has(index)) reasons[index] = 'another claim says the same of the same moment'
    else if (quotesEarlier(claim)) {
      reasons[index] =
        'it quotes words from earlier in the conversation, so it has to quote the entry they were written in'
    }
  }
  return { reasons, repeats }
}

const words = (text: string): string => text.toLowerCase().match(/[\p{L}\p{N}]+/gu)?.join(' ') ?? ''

/**
 * Whether two claims are one thing said twice: the same words about the same event. A wrapper
 * repeats the last words of the call inside it, and a later call is given the earlier ones.
 */
function isSameThing(a: QuotedClaim, b: QuotedClaim, ground: ClaimGround): boolean {
  const said = ({ claim }: QuotedClaim): string => words(statementOf(claim, ground))
  if (said(a) !== said(b) || a.quotes.length !== b.quotes.length) return false
  return a.quotes.every((quote) => b.quotes.some((other) => isSameEvent(quote, other)))
}

function isSameEvent(a: ReadQuote, b: ReadQuote): boolean {
  if (a.citation.uri === b.citation.uri) return a.citation.excerpt === b.citation.excerpt
  return (
    ownerOf(a.citation) === ownerOf(b.citation) &&
    words(a.citation.excerpt) === words(b.citation.excerpt) &&
    (a.citation.earlier === true || b.citation.earlier === true || wraps(a, b) || wraps(b, a))
  )
}

function wraps({ span: outer }: ReadQuote, { span: inner }: ReadQuote): boolean {
  return (
    ['AGENT', 'CHAIN', 'UNKNOWN'].includes(contractSpanKind(outer)) &&
    outer.trace_id === inner.trace_id &&
    couldPrecede(outer.start_time, inner.start_time) &&
    couldPrecede(inner.end_time, outer.end_time)
  )
}

/** Whether one time is no later than another. One that is not known, as while a session is open, could be. */
function couldPrecede(one: string, other: string): boolean {
  const [from, to] = [recordedInstant(one), recordedInstant(other)]
  return from === null || to === null || from <= to
}

/** Words that speak of the whole record: a quote shows such a claim only when it says so itself. */
const ABSENCE = /\b(?:never|nobody|no[- ]one|none|nothing|nowhere)\b/iu
const IN_QUOTATION_MARKS = /"([^"]+)"|“([^”]+)”/gu

/**
 * Whether a claim says in words of its own that something never happened. It does not when what
 * says so is a whole sentence of a quote: the claim itself, or the part it sets in quotation marks.
 * A "nobody" elsewhere in the quote is about something else.
 */
export function guessesAbsence(statement: string, quotes: readonly TraceCitation[]): boolean {
  const parts = ABSENCE.test(statement.replace(IN_QUOTATION_MARKS, ' '))
    ? [statement]
    : [...statement.matchAll(IN_QUOTATION_MARKS)].map((match) => (match[1] ?? match[2])!)
  return parts
    .filter((part) => ABSENCE.test(part))
    .some((part) => !quotes.some(({ excerpt }) => isSentenceOf(part, excerpt)))
}

function isSentenceOf(sentence: string, text: string): boolean {
  const pattern = literally(sentence.trim().replace(/[.!]+$/u, '')).replace(/\s+/gu, '\\s+')
  const starts = '(?:(?:^|\\n|[.!?]\\s)[^\\p{L}\\p{N}]*|["“])'
  const ends = '(?:["”]|[\\s*_)]*(?:$|\\n|[.!](?![\\p{L}\\p{N}])))'
  return new RegExp(`${starts}${pattern}${ends}`, 'iu').test(text)
}
