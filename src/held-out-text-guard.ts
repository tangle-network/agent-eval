/**
 * Held-out text guard: every run of N consecutive words a held-out text shares with a corpus.
 *
 * A held-out answer whose words reach a training corpus, a knowledge base, a prompt or a proposed change is no longer
 * held out: a candidate that repeats it recalls the answer instead of producing it. The guard banks every run of
 * `words` consecutive words of the held-out texts and scans corpus texts, one at a time or as a stream, for them. It
 * reports each shared run with where it sits on both sides, and names the held-out texts too short to guard.
 *
 * Text is normalized before it is split: invisible format characters are dropped, apostrophe forms are folded, and
 * each character is NFKC-normalized and lowercased, so case, smart quotes, soft hyphens, compatibility forms, spacing
 * and punctuation do not hide a copy. Words are then Unicode word segments in any script (`Intl.Segmenter`, root
 * locale), so a Hebrew, Arabic or Russian line is guarded as an English one is, and a Chinese, Japanese or Thai line,
 * written without spaces, is split by dictionary rather than left one word. Spans point into the text as given.
 * Detection is deterministic for a given ICU version and makes no model call. It finds copied text, not paraphrase;
 * docs/evaluation-integrity.md places it beside the canaries and the split rules.
 */

import { ValidationError } from './errors'
import { compareCodeUnits } from './ledger-core/canonical'

/** Default consecutive words a shared run must have, and the fewest a guard accepts. */
export const SHARED_RUN_WORDS = { default: 5, floor: 1 } as const

/**
 * Rare-run mode: default most corpus documents a shared run may appear in and still count as a leak, and the fewest
 * a guard accepts. A run in more documents is common wording, such as an idiom, not a copied answer.
 */
export const RARE_RUN_DOCUMENTS = { default: 3, floor: 1 } as const

/**
 * How `scanCorpus` decides which shared runs are leaks.
 *
 * - `exact`: every shared run is a leak.
 * - `rare`: a shared run is a leak only when it appears in at most `maxDocuments` distinct corpus documents; one in
 *   more is reported in `common` and does not leak. Use it for a person's corpus, where five-word idioms recur
 *   across hundreds of documents while a copied answer sits in a few.
 */
export type HeldOutGuardMode = 'exact' | 'rare'

/** A text the guard banks or scans, under an id unique within its side. */
export interface GuardedText {
  id: string
  text: string
}

/** Where a run sits in one text. */
export interface TextSpan {
  /** The text's id. */
  id: string
  /** Offsets of the run in the text as given, in UTF-16 code units: `text.slice(start, end)` is the run. */
  start: number
  end: number
  /** The index of the run's first word among the text's words. */
  word: number
}

/** One run of the guard's words a corpus text shares with held-out texts. */
export interface SharedWordRun {
  /** The shared words, normalized and joined by single spaces. */
  run: string
  corpus: TextSpan
  /** Every place the run occurs in the held-out texts. */
  heldOut: TextSpan[]
}

/** A shared run that rare-run mode does not count as a leak: it appears in more than `maxDocuments` corpus documents. */
export interface CommonWordRun {
  run: string
  /** Distinct corpus documents the run appears in. */
  documents: number
  /** Every place the run occurs in the held-out texts. */
  heldOut: TextSpan[]
}

export interface HeldOutLeakReport {
  words: number
  mode: HeldOutGuardMode
  /** The most corpus documents a leaking run may appear in, under `rare`; null under `exact`. */
  maxDocuments: number | null
  /** Corpus texts scanned. */
  scanned: number
  /**
   * Every shared run that leaks, in corpus order and then word order. Overlapping runs of one copied passage are each
   * listed.
   */
  runs: SharedWordRun[]
  /** Shared runs rare-run mode set aside as common wording, in run order; empty under `exact`. */
  common: CommonWordRun[]
  /** Held-out ids that share a leaking run with the corpus. */
  leaked: string[]
  /** Corpus ids that share a leaking run with the held-out texts. */
  contaminated: string[]
  /** Held-out ids with no run to guard: fewer than `words` words, or only exempt runs. They were not checked. */
  unguarded: string[]
  /** No leaking run was found. It says nothing about the `unguarded` texts. */
  clean: boolean
  /** `clean`, and every held-out text was checked: `unguarded` is empty. A build check reads this. */
  complete: boolean
}

export interface HeldOutTextGuard {
  words: number
  mode: HeldOutGuardMode
  maxDocuments: number | null
  /** Held-out ids with no run to guard: fewer than `words` words, or only exempt runs. */
  unguarded: readonly string[]
  /**
   * The held-out runs one text shares, every one of them: one text cannot say how common a run is, so `mode` does not
   * apply. Scan a set of texts with `scanCorpus` to apply it.
   */
  scan(text: GuardedText): SharedWordRun[]
  /** Scans a corpus, in memory or streamed, and reports every shared run under `mode`. Corpus ids must be unique. */
  scanCorpus(corpus: Iterable<GuardedText> | AsyncIterable<GuardedText>): Promise<HeldOutLeakReport>
}

export interface HeldOutTextGuardOptions {
  /** Consecutive words a shared run has. Default `SHARED_RUN_WORDS.default`. */
  words?: number
  /**
   * Texts whose runs are not leaks wherever they occur: wording the corpus may share by right, such as the question a
   * held-out answer replies to or a template's own vocabulary.
   */
  exempt?: Iterable<string>
  /** Default `exact`. */
  mode?: HeldOutGuardMode
  /** Under `rare`, the most distinct corpus documents a leaking run may appear in. Default `RARE_RUN_DOCUMENTS.default`. */
  maxDocuments?: number
}

const WORD_SEGMENTER = /* @__PURE__ */ new Intl.Segmenter('und', { granularity: 'word' })
const GRAPHEME_SEGMENTER = /* @__PURE__ */ new Intl.Segmenter('und', { granularity: 'grapheme' })

/** Invisible format characters (soft hyphen, zero-width space, word joiner, ...): a copy may carry them or drop them. */
const INVISIBLE = /\p{Default_Ignorable_Code_Point}/gu
/** Apostrophe forms NFKC keeps apart from U+0027: left and right single quotes, reversed quote, modifier letter. */
const APOSTROPHES = /[\u2018\u2019\u201B\u02BC]/g
const ASCII = /^\p{ASCII}*$/u

interface Word {
  word: string
  start: number
  end: number
}

/**
 * The text normalized for matching, with each normalized code unit's span in the original text. Each grapheme cluster
 * loses its invisible format characters, has its apostrophes folded to U+0027, and is NFKC-normalized and lowercased,
 * before the text is split into words, so `don’t` matches `don't`, `ex\u00ADample` matches `example` and `mc²`
 * matches `mc2`. Working per grapheme keeps every normalized character traceable to the original span it came from.
 */
function normalized(
  text: string,
): { text: string; from: Int32Array; to: Int32Array } | { text: string } {
  if (ASCII.test(text)) return { text: text.toLowerCase() }
  let out = ''
  const from: number[] = []
  const to: number[] = []
  for (const { segment, index } of GRAPHEME_SEGMENTER.segment(text)) {
    const piece = segment
      .replace(INVISIBLE, '')
      .replace(APOSTROPHES, "'")
      .normalize('NFKC')
      .toLowerCase()
    out += piece
    for (let i = 0; i < piece.length; i++) {
      from.push(index)
      to.push(index + segment.length)
    }
  }
  return { text: out, from: Int32Array.from(from), to: Int32Array.from(to) }
}

/** The text's words, normalized, with their offsets in the original text. */
function wordsOf(text: string): Word[] {
  const norm = normalized(text)
  const words: Word[] = []
  for (const segment of WORD_SEGMENTER.segment(norm.text)) {
    if (!segment.isWordLike) continue
    const first = segment.index
    const last = segment.index + segment.segment.length - 1
    words.push({
      word: segment.segment,
      start: 'from' in norm ? norm.from[first]! : first,
      end: 'to' in norm ? norm.to[last]! : last + 1,
    })
  }
  return words
}

/** Each run of `size` consecutive words of `text`, with its span. */
function* runsOf(
  id: string,
  text: string,
  size: number,
): Generator<{ run: string; span: TextSpan }> {
  const words = wordsOf(text)
  for (let i = 0; i + size <= words.length; i++) {
    yield {
      run: words
        .slice(i, i + size)
        .map((w) => w.word)
        .join(' '),
      span: { id, start: words[i]!.start, end: words[i + size - 1]!.end, word: i },
    }
  }
}

function checkText(entry: GuardedText, side: string): void {
  if (typeof entry !== 'object' || entry === null) {
    throw new ValidationError(`held-out text guard: a ${side} entry is not an { id, text } object`)
  }
  if (typeof entry.id !== 'string' || entry.id.length === 0) {
    throw new ValidationError(`held-out text guard: every ${side} text has a non-empty id`)
  }
  if (typeof entry.text !== 'string') {
    throw new ValidationError(`held-out text guard: ${side} text '${entry.id}' is not a string`)
  }
}

/**
 * A guard over `heldOut`: every run of `words` consecutive words of each held-out text, except runs of an exempt text.
 * Use it before a build, over the corpus the build reads, and per candidate, over what the candidate carries, as a
 * hard floor of the keep rule (docs/stages-and-paths.md). Over a person's corpus use `mode: 'rare'`, so idioms the
 * corpus repeats across many documents do not read as leaks.
 */
export function heldOutTextGuard(
  heldOut: Iterable<GuardedText>,
  options: HeldOutTextGuardOptions = {},
): HeldOutTextGuard {
  const words = options.words ?? SHARED_RUN_WORDS.default
  if (!Number.isSafeInteger(words) || words < SHARED_RUN_WORDS.floor) {
    throw new ValidationError(
      `held-out text guard: words must be an integer of at least ${SHARED_RUN_WORDS.floor}, got ${words}`,
    )
  }
  const mode = options.mode ?? 'exact'
  if (mode !== 'exact' && mode !== 'rare') {
    throw new ValidationError(
      `held-out text guard: mode must be 'exact' or 'rare', got '${String(mode)}'`,
    )
  }
  if (mode === 'exact' && options.maxDocuments !== undefined) {
    throw new ValidationError("held-out text guard: maxDocuments applies only to mode 'rare'")
  }
  const maxDocuments = mode === 'rare' ? (options.maxDocuments ?? RARE_RUN_DOCUMENTS.default) : null
  if (
    maxDocuments !== null &&
    (!Number.isSafeInteger(maxDocuments) || maxDocuments < RARE_RUN_DOCUMENTS.floor)
  ) {
    throw new ValidationError(
      `held-out text guard: maxDocuments must be an integer of at least ${RARE_RUN_DOCUMENTS.floor}, got ${maxDocuments}`,
    )
  }
  const exempt = new Set<string>()
  for (const text of options.exempt ?? []) {
    if (typeof text !== 'string')
      throw new ValidationError('held-out text guard: an exempt text is not a string')
    for (const { run } of runsOf('', text, words)) exempt.add(run)
  }
  const bank = new Map<string, TextSpan[]>()
  const ids = new Set<string>()
  const unguarded: string[] = []
  for (const entry of heldOut) {
    checkText(entry, 'held-out')
    if (ids.has(entry.id)) {
      throw new ValidationError(`held-out text guard: held-out id '${entry.id}' is listed twice`)
    }
    ids.add(entry.id)
    let guarded = false
    for (const { run, span } of runsOf(entry.id, entry.text, words)) {
      if (exempt.has(run)) continue
      guarded = true
      const spans = bank.get(run)
      if (spans) spans.push(span)
      else bank.set(run, [span])
    }
    if (!guarded) unguarded.push(entry.id)
  }
  if (ids.size === 0) throw new ValidationError('held-out text guard: no held-out text to guard')
  unguarded.sort(compareCodeUnits)

  const scan = (entry: GuardedText): SharedWordRun[] => {
    checkText(entry, 'corpus')
    const found: SharedWordRun[] = []
    for (const { run, span } of runsOf(entry.id, entry.text, words)) {
      const heldOutSpans = bank.get(run)
      if (heldOutSpans)
        found.push({ run, corpus: span, heldOut: heldOutSpans.map((s) => ({ ...s })) })
    }
    return found
  }

  return {
    words,
    mode,
    maxDocuments,
    unguarded: Object.freeze([...unguarded]),
    scan,
    async scanCorpus(corpus) {
      const seen = new Set<string>()
      const shared: SharedWordRun[] = []
      const documents = new Map<string, Set<string>>()
      for await (const entry of corpus) {
        checkText(entry, 'corpus')
        if (seen.has(entry.id)) {
          throw new ValidationError(`held-out text guard: corpus id '${entry.id}' is listed twice`)
        }
        seen.add(entry.id)
        for (const found of scan(entry)) {
          shared.push(found)
          const holders = documents.get(found.run)
          if (holders) holders.add(entry.id)
          else documents.set(found.run, new Set([entry.id]))
        }
      }
      const isCommon = (run: string) =>
        maxDocuments !== null && documents.get(run)!.size > maxDocuments
      const runs = shared.filter((r) => !isCommon(r.run))
      const common: CommonWordRun[] = [...documents.keys()]
        .filter(isCommon)
        .sort(compareCodeUnits)
        .map((run) => ({
          run,
          documents: documents.get(run)!.size,
          heldOut: bank.get(run)!.map((s) => ({ ...s })),
        }))
      const leaked = new Set(runs.flatMap((r) => r.heldOut.map((s) => s.id)))
      const contaminated = new Set(runs.map((r) => r.corpus.id))
      const clean = runs.length === 0
      return {
        words,
        mode,
        maxDocuments,
        scanned: seen.size,
        runs,
        common,
        leaked: [...leaked].sort(compareCodeUnits),
        contaminated: [...contaminated].sort(compareCodeUnits),
        unguarded: [...unguarded],
        clean,
        complete: clean && unguarded.length === 0,
      }
    },
  }
}
