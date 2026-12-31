// What a replay page may show to someone else. It hides private data and never
// shows a false picture; where both cannot be had, the drawing is left out.
//
// The record and the states are redacted before anything is phrased or drawn,
// because a layout can cut one private value into lines, cells or frames that no
// detector knows any more. What a drawing still shows is then read once more
// across its cuts. In a state, private characters are masked, one for one, so an
// honest picture keeps its layout: one that differs from the true picture in
// more than masked words was changed by the redaction and is not shown.

import { ValidationError } from '../errors'
import { escapeHtml } from '../reporting-html'
import {
  assessShareSafety,
  CREDENTIAL_DETECTORS,
  matchValueDetector,
  PERSONAL_DATA_DETECTORS,
  redact,
  redactForPage,
  shareAllowed,
} from '../trace/redact'
import { classifyKeyName, keyInGroup } from '../trace/redaction/detectors'

const SHARE = { profile: 'share' } as const
const REMOVED = '[REDACTED]'
const WHOLE_NUMBER = /^(?:0|[1-9]\d*)$/

// Number words are left to each text on its own: cards called 'seven' and
// 'three', played one after the other, would read as a dictated number.
const DETECTORS = [
  ...CREDENTIAL_DETECTORS,
  ...PERSONAL_DATA_DETECTORS.filter(({ id }) => id !== 'spoken-number'),
]

interface Told {
  actions: ReadonlyArray<{ actor: string }>
  refused: ReadonlyArray<{ actor: string }>
  failed: ReadonlyArray<{ actor: string }>
}

export function notShareable(where: readonly string[]): ValidationError {
  return new ValidationError(
    `renderWorldReplay: this replay is not safe to share (${where.join(', ')}); pass private: true for your own copy`,
  )
}

/** The head and the steps without private data, and a drawing of each state, or
 *  null where one could not be cleared or would be false. `people` names the actors. */
export function shareRun<Head, S extends Told, State>(
  head: Head,
  steps: readonly S[],
  states: readonly State[],
  people: ReadonlySet<string>,
  draw: (state: State) => string,
): { head: Head; steps: S[]; frames: Array<string | null>; hiddenTexts: number } {
  // A run repeats itself at every step, so each distinct text is read once.
  const read = remembered((text, kind) => (kind === 'key' ? shareKey(text) : readText(text, kind)))
  const told = steps.map((step) => copyOf(step, read, people).value)
  let clean = read
  const pieces = toldInPieces(told)
  if (pieces.length > 0) {
    const hide = hiding(pieces)
    clean = remembered((text, kind) => (kind === 'key' ? read(text, kind) : hide(read(text, kind))))
    if (toldInPieces(steps.map((step) => copyOf(step, clean, people).value)).length > 0) {
      throw notShareable(['a private value told over several turns'])
    }
  }
  const forPage = readForPage([head, steps, states], clean, people)
  const mask = remembered((text, kind) => masked(text, forPage(text, kind)))
  const copies = states.map((state) => copyOf(state, mask, people))
  return {
    head: copyOf(head, forPage, people).value,
    steps: steps.map((step) => copyOf(step, forPage, people).value),
    frames: clearLocal(shareDrawings(drawTruly(states, copies, draw), read), people),
    hiddenTexts: hiddenTextsOf([head, steps], people),
  }
}

// ── The record and the states ────────────────────────────────────────────

type KeyKind = ReturnType<typeof classifyKeyName>
/** `key` for a text that is the name of a field. */
type Reader = (text: string, kind: KeyKind | 'key') => string

const KEY_OF: Partial<Record<NonNullable<KeyKind>, string>> = {
  credential: 'token',
  email: 'email',
  'share-personal': 'phone',
  identifier: 'user_id',
}

/** One text as the share profile leaves it, given what kind of field holds it. */
const readText = (text: string, kind: KeyKind): string => {
  const key = (kind && KEY_OF[kind]) ?? 'said'
  // Below the cap of a line, or the line around it would be cut again and count wrong.
  return String(redact({ [key]: text }, { ...SHARE, maxStringBytes: 60_000 }).value[key])
}

/** Reads each distinct text once, so an identifier also keeps one pseudonym. */
function remembered(read: Reader): Reader {
  const known = new Map<string, string>()
  return (text, kind) => {
    const key = `${kind}\n${text}`
    const found = known.get(key)
    if (found !== undefined) return found
    const now = read(text, kind)
    known.set(key, now)
    return now
  }
}

const keyNames = new Map<string, string>()

/** A key as it may be shown: a private value can stand in it too. */
function shareKey(key: string): string {
  const found = keyNames.get(key)
  if (found !== undefined) return found
  const now = Object.keys(redact({ [key]: null }, SHARE).value)[0]!
  if (keyNames.size >= 10_000) keyNames.clear()
  keyNames.set(key, now)
  return now
}

/**
 * What `redactForPage` leaves of each text that `read` gives for a source: local
 * paths and the names of this machine go too. `read` comes first, so this can
 * only hide more: alone, that call shows a `token` that is a text of numbers.
 * One call for the whole source, so a path has the same number everywhere in it.
 */
function readForPage(source: unknown, read: Reader, people: ReadonlySet<string>): Reader {
  const idOf: Reader = (text, kind) => `${kind}\n${text}`
  const texts = new Map<string, string>()
  const collect: Reader = (text, kind) => {
    texts.set(idOf(text, kind), read(text, kind))
    return text
  }
  copyOf(source, collect, people)
  const { value, verdict } = redactForPage([...texts.values()], { keep: [...people] })
  const isAllowed = shareAllowed(verdict)
  for (const [index, id] of [...texts.keys()].entries()) {
    const text = value[index]!
    texts.set(id, isAllowed || isClean(text) ? text : REMOVED)
  }
  return (text, kind) => texts.get(idOf(text, kind)) ?? REMOVED
}

/** How many different texts of the log go whole, because a credential stands in them. */
function hiddenTextsOf(source: unknown, people: ReadonlySet<string>): number {
  const texts = new Set<string>()
  const collect: Reader = (text, kind) => {
    if (kind === undefined || kind === 'raw-content') texts.add(text)
    return text
  }
  copyOf(source, collect, people)
  return redactForPage([...texts], { keep: [...people] }).hiddenTexts
}

interface Copy<T> {
  value: T
  changed: boolean
  /** A key or a number changed, so whatever is counted, placed or looked up may too. */
  misleads: boolean
}

/** Whether a number under `key`, or below it, is private. A `token` may be a
 *  piece on a board, and `email` a channel with what it cost and brought. */
function hidesNumbers(key: string, kind: KeyKind, value: unknown): boolean {
  if (kind === 'credential') return !/token$/i.test(key)
  if (kind === 'email') return typeof value === 'number'
  return kind !== undefined && kind !== 'raw-content'
}

/** Kinds whose texts are private below the key too, as a `street` in an address. */
const GROUPS = new Set<KeyKind>(['email', 'share-personal'])

/** Whether what stands under `key` goes whole, names and all, for the name of the key:
 *  a group under `auth`, or `tokens` that are no counts. `redactForPage` decides. */
function hidesGroup(key: string, kind: KeyKind, value: unknown): boolean {
  const isGroup = value !== null && typeof value === 'object'
  const isTokens = /tokens\W*$/i.test(key) && (isGroup || typeof value === 'string')
  if (!isTokens && !(isGroup && kind === 'credential')) return false
  const [shown] = Object.values(redactForPage({ [key]: value }).value)
  return shown === '[REDACTED:credential-key]'
}

/**
 * A redacted copy. One rule differs from `redactForPage`, or honest worlds could
 * not be drawn: an object or a number under an actor's name is about that person,
 * also when the name is Pat. Every text inside is still read.
 */
function copyOf<T>(source: T, read: Reader, people: ReadonlySet<string>): Copy<T> {
  let changed = false
  let misleads = false
  /** `around` is the group whose keys can be private too, as in `requests_by_ip`. */
  const walk = (value: unknown, kind: KeyKind, isHidden: boolean, around?: KeyKind): unknown => {
    if (typeof value === 'number') {
      if (!isHidden) return value
      misleads = true
      return read(String(value), kind)
    }
    if (typeof value === 'string') {
      const text = read(value, kind)
      changed ||= text !== value
      return text
    }
    if (value === null || typeof value !== 'object') return value
    if (Array.isArray(value)) return value.map((item) => walk(item, kind, isHidden, around))
    const inside = GROUPS.has(kind) ? kind : undefined
    let renamed = 0
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => {
        const isPerson = people.has(key)
        // The key as written: `ann@[local name]` no longer looks like an address.
        const inGroup = isPerson ? key : keyInGroup(key, around)
        const shown = inGroup === key ? read(key, 'key') : inGroup
        if (shown !== key) {
          misleads = true
          renamed += 1
        }
        const own = isPerson && typeof item !== 'string' ? undefined : classifyKeyName(key)
        const isGroup = own === 'share-personal' || (own === 'email' && around === undefined)
        // Numbered, so two keys that read alike without their private parts stay two.
        const label = shown === key ? key : `${shown.replace(/#\d+$/, '')}#${renamed}`
        if (!isPerson && hidesGroup(key, own, item)) {
          misleads = true
          return [label, REMOVED]
        }
        const isPrivate = (inside && isHidden) || hidesNumbers(key, own, item)
        return [label, walk(item, inside ?? own, isPrivate, isGroup ? own : around)]
      }),
    )
  }
  const value = walk(source, undefined, false) as T
  return { value, changed, misleads }
}

/** The texts that only together hold a private value: fields of one entry, or
 *  one field of one actor in consecutive entries. */
function toldInPieces(steps: readonly Told[]): string[] {
  const fields = new Map<string, string[]>()
  const entries: string[][] = []
  for (const { actions, refused, failed } of steps) {
    for (const { actor, ...entry } of [...actions, ...refused, ...failed]) {
      const texts = [...textsIn(entry)]
      entries.push(texts.map(([, text]) => text))
      for (const [field, text] of texts) {
        const place = `${actor}\n${field}`
        const told = fields.get(place)
        if (told) told.push(text)
        else fields.set(place, [text])
      }
    }
  }
  const cutsOf = (told: readonly string[]) =>
    cutValues(told)
      .map((cut) => cut.map((index) => told[index]!))
      // Moves of a character or two, such as squares of a board, add up to any number.
      .filter((texts) => texts.some((text) => text.length > 2))
  return [
    ...entries.flatMap(cutsOf),
    // One bid after the other, 600, 800 and 1000 look like a phone number.
    ...[...fields.values()].flatMap(cutsOf).filter((texts) => !areCounts(texts)),
  ].flat()
}

const areCounts = (texts: readonly string[]) => texts.every((text) => WHOLE_NUMBER.test(text))

function* textsIn(value: unknown, field = ''): Generator<[field: string, text: string]> {
  if (typeof value === 'string') yield [field, value]
  else if (value !== null && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) yield* textsIn(entry, `${field}/${key}`)
  }
}

/** Removes the pieces wherever they are the whole text, and the longer ones
 *  also where a world repeats them inside another text. */
function hiding(pieces: readonly string[]): (text: string) => string {
  const whole = new Set(pieces)
  const quoted = [...whole]
    .filter((piece) => piece.length > 3 && !WHOLE_NUMBER.test(piece))
    .sort((a, b) => b.length - a.length)
    .map((piece) => piece.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'))
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])(?:${quoted.join('|')})(?![\\p{L}\\p{N}])`, 'gu')
  return (text) => {
    if (whole.has(text)) return REMOVED
    return quoted.length > 0 ? text.replace(pattern, REMOVED) : text
  }
}

/** Which pieces form a private value when read in a row. Each piece must
 *  already be clean by itself, so whatever is found here was cut. */
function cutValues(pieces: readonly string[]): number[][] {
  // `sk-` after a letter ends a word such as 'task-1', but not where two pieces meet.
  const read = pieces.map((piece, index) =>
    pieces[index + 1]?.startsWith('sk-') ? piece.replace(/[a-z]$/, '~') : piece,
  )
  const cuts: number[][] = []
  // With a space for a line that was wrapped, without one for a word broken off.
  for (const gap of [' ', '']) {
    const text = read.join(gap)
    let from = 0
    const spans = read.map((piece) => {
      const start = from
      from += piece.length + gap.length
      return { start, end: start + piece.length }
    })
    for (const detector of DETECTORS) {
      for (const { start, end } of matchValueDetector(text, detector)) {
        cuts.push(
          spans.flatMap((span, index) => (span.start < end && span.end > start ? [index] : [])),
        )
      }
    }
  }
  return cuts
}

// ── The drawings ─────────────────────────────────────────────────────────

const DOT = '•'
/** Stands for a private character while a copy is drawn, and is shown as a dot.
 *  No world draws it by itself, as one may do with a dot for an empty square. */
const MASK = '\ue123'
const DRAWN_MASK = /\ue123|&#(?:57635|x0*e123);/gi
const MARKERS = /\[(?:(?:REDACTED|ID)(?::[^\]]*)?|local (?:path \d+|name))\]/

/** `text` with a mask for every character that is gone from its redacted form. */
function masked(text: string, shared: string): string {
  if (shared === text) return text
  const mask = (part: string) => part.replace(/\S/g, MASK)
  const kept = shared.split(new RegExp(MARKERS, 'g'))
  let out = ''
  for (const [index, part] of kept.entries()) {
    const isLast = index === kept.length - 1
    const at = isLast ? text.length - part.length : text.indexOf(part, out.length)
    if (at < out.length || !text.startsWith(part, at)) return mask(text)
    out += mask(text.slice(out.length, at)) + part
  }
  // Only a marker says what went. A text cut short, for one, has none.
  return MARKERS.test(shared) ? out : mask(text)
}

/** The drawing of each redacted copy, or null where that picture could be false. */
function drawTruly<State>(
  states: readonly State[],
  copies: ReadonlyArray<Copy<State>>,
  draw: (state: State) => string,
): Array<string | null> {
  // The copies first: a `draw` that remembers what it drew then has no true
  // picture to hand out for one of them.
  const redrawn = copies.map(({ value, changed, misleads }) => {
    if (!changed || misleads) return null
    try {
      return draw(value)
    } catch {
      return null
    }
  })
  return states.map((state, index) => {
    const { changed, misleads } = copies[index]!
    const svg = redrawn[index] ?? null
    if (misleads || (changed && svg === null)) return null
    const truth = draw(state)
    // A mask in the true picture is that of a copy, so `draw` mixes up its states.
    if (readAsText(truth).includes(MASK)) return null
    if (svg === null) return truth
    // A colour, a place or a count that depends on a private value shows here.
    return differsOnlyInWords(truth, svg) ? svg.replace(DRAWN_MASK, DOT) : null
  })
}

/** Whether `after` is `before` with some characters of its visible words masked. */
function differsOnlyInWords(before: string, after: string): boolean {
  const old = partsOf(before)
  const now = partsOf(after)
  const code = codeIn(now)
  return (
    old.length === now.length &&
    now.every((part, index) => {
      if (index % 2 === 1 || code.has(index)) return part === old[index]
      const was = readAsText(old[index]!)
      const shown = readAsText(part)
      if (shown.length !== was.length) return false
      for (let at = 0; at < shown.length; at++) {
        if (shown[at] !== was[at] && shown[at] !== MASK) return false
      }
      return true
    })
  )
}

/** The parts that are a style sheet or a script: no visible text, they shape the drawing. */
function codeIn(parts: readonly string[]): Set<number> {
  const code = new Set<number>()
  let isCode = false
  for (const [index, part] of parts.entries()) {
    if (index % 2 === 0) {
      if (isCode) code.add(index)
    } else if (/^<\/?(?:[\w-]+:)?(?:style|script)\b/i.test(part)) {
      isCode = !part.startsWith('</') && !part.endsWith('/>')
    }
  }
  return code
}

/** Markup cut at its tags: words stand at the even places, tags at the odd
 *  ones, also with a `>` in an attribute. A comment draws nothing and is dropped. */
const partsOf = (svg: string) =>
  svg.replace(/<!--[\s\S]*?-->/g, '').split(/(<(?:"[^"]*"|'[^']*'|[^"'>])*>)/)

interface Drawing {
  parts: string[]
  /** What a reader sees, and which part each of these words stands in. */
  words: string[]
  places: number[]
}

/** The drawings without private words. Null: one that could not be cleared. */
function shareDrawings(
  drawings: ReadonlyArray<string | null>,
  read: Reader,
): Array<string | null> {
  const known = new Map<string, boolean>()
  const tagIsClean = (tag: string) => {
    const clean = known.get(tag) ?? isClean(readAsText(tag.replace(GEOMETRY, '')))
    known.set(tag, clean)
    return clean
  }
  const frames = drawings.map((svg) => (svg === null ? null : shareDrawing(svg, read, tagIsClean)))
  // One place in the drawing may tell a value frame by frame, as a ticker does.
  const tickers: Array<Array<{ text: string; frames: number[] }>> = []
  for (const [index, frame] of frames.entries()) {
    for (const [place, text] of (frame?.words ?? []).entries()) {
      const shown = tickers[place] ?? []
      tickers[place] = shown
      const last = shown.at(-1)
      if (last?.text === text) last.frames.push(index)
      else shown.push({ text, frames: [index] })
    }
  }
  const unclear = new Set<number>()
  for (const [place, shown] of tickers.entries()) {
    const texts = shown.map(({ text }) => text)
    // A counter that passes 1000 looks like a phone number.
    const left = removeCuts(texts, areCounts, (index) => {
      for (const frame of shown[index]!.frames) removeWord(frames[frame]!, place)
    })
    for (const index of left) for (const frame of shown[index]!.frames) unclear.add(frame)
  }
  return frames.map((frame, index) => (frame && !unclear.has(index) ? frame.parts.join('') : null))
}

/** The drawings without the local paths and names that `draw` itself put in. One
 *  in a tag or a style sheet costs the drawing. */
function clearLocal(
  drawings: ReadonlyArray<string | null>,
  people: ReadonlySet<string>,
): Array<string | null> {
  const cut = drawings.map((svg) =>
    partsOf(svg ?? '').map((part, index) => ({
      part,
      text: readAsText(index % 2 === 1 ? part.replace(GEOMETRY, '') : part),
    })),
  )
  const texts = cut.map((parts) => parts.map(({ text }) => text))
  const read = readForPage(texts, (text) => text, people)
  return drawings.map((svg, frame) => {
    if (svg === null) return null
    const code = codeIn(cut[frame]!.map(({ part }) => part))
    const parts: string[] = []
    for (const [index, { part, text }] of cut[frame]!.entries()) {
      const shared = read(text, undefined)
      if (shared !== text && (index % 2 === 1 || code.has(index))) return null
      // Numbered apart from the record, where the same number is another path.
      const shown = shared.replace(/\[local path \d+\]/g, '[local path]')
      parts.push(shared === text ? part : escapeHtml(shown))
    }
    return parts.join('')
  })
}

function shareDrawing(
  svg: string,
  read: Reader,
  tagIsClean: (tag: string) => boolean,
): Drawing | null {
  const drawing: Drawing = { parts: partsOf(svg), words: [], places: [] }
  const code = codeIn(drawing.parts)
  for (const [index, part] of drawing.parts.entries()) {
    if (index % 2 === 1) {
      if (!tagIsClean(part)) return null
      continue
    }
    const text = readAsText(part)
    if (text === '') continue
    const shared = read(text, undefined)
    if (!isClean(shared)) return null
    if (code.has(index)) {
      if (shared !== text) return null
      continue
    }
    if (shared !== text) drawing.parts[index] = escapeHtml(shared)
    drawing.words.push(shared)
    drawing.places.push(index)
  }
  const words = [...drawing.words]
  const left = removeCuts(words, areScale, (index) => removeWord(drawing, index))
  return left.length === 0 ? drawing : null
}

function removeWord({ parts, words, places }: Drawing, index: number): void {
  words[index] = REMOVED
  parts[places[index]!] = REMOVED
}

/** Removes the texts a cut value runs over, and returns those that still hold one. */
function removeCuts(
  texts: string[],
  isHarmless: (texts: readonly string[]) => boolean,
  remove: (index: number) => void,
): number[] {
  const touched = () =>
    cutValues(texts)
      .filter((cut) => !isHarmless(cut.map((index) => texts[index]!)))
      .flat()
  for (const index of new Set(touched())) {
    texts[index] = REMOVED
    remove(index)
  }
  return touched()
}

/** Attributes that hold only coordinates, which look like phone numbers. */
const GEOMETRY =
  /\s(?:d|[xy]\d?|d[xy]|rotate|points|path|\w*[tT]ransform|viewBox|values|keyTimes|keySplines|stroke-dasharray)\s*=\s*(?:"[^"]*"|'[^']*')/g

/** Evenly spaced numbers, as on the axis of a chart. */
function areScale(texts: readonly string[]): boolean {
  const values = texts.map(Number)
  const step = values[1]! - values[0]!
  return values.length > 2 && values.slice(1).every((value, i) => value - values[i]! === step)
}

const isClean = (text: string) => shareAllowed(assessShareSafety(text, SHARE))

const NAMED: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

/** Markup as a reader sees it: characters written out, runs of white space as one. */
function readAsText(markup: string): string {
  return markup
    .replace(/&#(x[\da-f]+|\d+);/gi, (_whole, code: string) =>
      String.fromCodePoint(Math.min(0x10ffff, Number(`0${code}`))),
    )
    .replace(/&(amp|lt|gt|quot|apos);/g, (_whole, name: string) => NAMED[name]!)
    .replace(/\s+/g, ' ')
    .trim()
}
