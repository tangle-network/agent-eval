// What a replay page may show to someone else. The record and the states are
// redacted before anything is phrased or drawn, because a layout can cut one
// private value into lines, cells or frames that no detector knows any more.
// What a drawing still shows is then read once more across its cuts, and a
// drawing that cannot be cleared is left out.

import { ValidationError } from '../errors'
import { escapeHtml } from '../reporting-html'
import {
  assessShareSafety,
  CREDENTIAL_DETECTORS,
  matchValueDetector,
  PERSONAL_DATA_DETECTORS,
  redact,
  redactText,
  shareAllowed,
} from '../trace/redact'

const SHARE = { profile: 'share' } as const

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

/** A redacted copy, in which a value told over several turns or fields is gone too. */
export function shareSource<T extends { steps: readonly Told[] }>(source: T): T {
  const once = redact(source, SHARE).value
  const pieces = toldInPieces(once.steps)
  if (pieces.length === 0) return once
  // As known secrets, so the states that repeat these texts lose them as well.
  const twice = redact(once, { ...SHARE, knownSecrets: pieces }).value
  if (toldInPieces(twice.steps).length > 0) {
    throw notShareable(['a private value told over several turns'])
  }
  return twice
}

/** The texts that only together hold a private value: fields of one entry, or
 *  one field of one actor over the whole run. */
function toldInPieces(steps: readonly Told[]): string[] {
  const tellings = new Map<string, string[]>()
  const add = (telling: string, text: string) => {
    const told = tellings.get(telling)
    if (told) told.push(text)
    else tellings.set(telling, [text])
  }
  for (const [index, { actions, refused, failed }] of steps.entries()) {
    for (const [place, { actor, ...entry }] of [...actions, ...refused, ...failed].entries()) {
      for (const [field, text] of textsIn(entry)) {
        add(`${actor}\n${field}`, text)
        add(`${index}\n${place}`, text)
      }
    }
  }
  return [...tellings.values()].flatMap((told) =>
    cutValues(told)
      .map((cut) => cut.map((index) => told[index]!))
      // Moves of a character or two, such as squares of a board, add up to any number.
      .filter((texts) => texts.some((text) => text.length > 2))
      .flat(),
  )
}

function* textsIn(value: unknown, field = ''): Generator<[field: string, text: string]> {
  if (typeof value === 'string') yield [field, value]
  else if (value !== null && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) yield* textsIn(entry, `${field}/${key}`)
  }
}

/** Which pieces form a private value when read in a row. Each piece must
 *  already be clean by itself, so whatever is found here was cut. */
function cutValues(pieces: readonly string[]): number[][] {
  const cuts: number[][] = []
  // With a space for a line that was wrapped, without one for a word broken off.
  for (const gap of [' ', '']) {
    const text = pieces.join(gap)
    let from = 0
    const spans = pieces.map((piece) => {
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

/** The drawings without private words. Null: one that could not be cleared. */
export function shareDrawings(drawings: ReadonlyArray<string | null>): Array<string | null> {
  const frames = drawings.map((svg) => (svg === null ? null : shareDrawing(svg)))
  // One place in the drawing may tell a value frame by frame, as a ticker does.
  const places: Array<Array<{ text: string; frames: number[] }>> = []
  for (const [index, frame] of frames.entries()) {
    for (const [place, text] of (frame?.words ?? []).entries()) {
      const shown = places[place] ?? []
      places[place] = shown
      const last = shown.at(-1)
      if (last?.text === text) last.frames.push(index)
      else shown.push({ text, frames: [index] })
    }
  }
  const unclear = new Set<number>()
  for (const shown of places) {
    for (const cut of cutValues(shown.map(({ text }) => text))) {
      // A counter that passes 1000 looks like a phone number.
      if (cut.every((index) => /^(?:0|[1-9]\d*)$/.test(shown[index]!.text))) continue
      for (const index of cut) for (const frame of shown[index]!.frames) unclear.add(frame)
    }
  }
  return frames.map((frame, index) => (frame && !unclear.has(index) ? frame.svg : null))
}

function shareDrawing(svg: string): { svg: string; words: string[] } | null {
  // A comment draws nothing. Words stand at the even places, tags at the odd ones.
  const parts = svg.replace(/<!--[\s\S]*?-->/g, '').split(/(<[^>]*>)/)
  const tags = parts.filter((_, index) => index % 2 === 1)
  if (!isClean(readAsText(tags.join('\n').replace(GEOMETRY, '')))) return null
  const words: string[] = []
  for (let index = 0; index < parts.length; index += 2) {
    const text = readAsText(parts[index]!)
    if (text === '') continue
    const shared = redactText(text, SHARE)
    if (!isClean(shared)) return null
    if (shared !== text) parts[index] = escapeHtml(shared)
    words.push(shared)
  }
  const cut = cutValues(words).some((places) => !isScale(places.map((place) => words[place]!)))
  return cut ? null : { svg: parts.join(''), words }
}

/** Attributes that hold only coordinates, which look like phone numbers. */
const GEOMETRY =
  /\s(?:d|[xy]\d?|d[xy]|rotate|points|path|\w*[tT]ransform|viewBox|values|keyTimes|keySplines|stroke-dasharray)\s*=\s*(?:"[^"]*"|'[^']*')/g

/** Evenly spaced numbers, as on the axis of a chart. */
function isScale(texts: readonly string[]): boolean {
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
