/**
 * Blind comparison of retained work. A manifest names works and the pairs to compare; readers get a
 * folder that says nothing about where a work came from, and their votes are read back against the
 * private record of what each side was. People and judges vote on the same ballot.
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'
import { crc32 } from 'node:zlib'
import { z } from 'zod'
import { ballotPage, type ShownWork } from './blind-ballot-page'
import { readAttempts, readCheckpointArtifact } from './campaign/checkpoints'
import { readArmRoster } from './campaign/run-arms'
import { ValidationError } from './errors'
import { canonicalString, compareCodeUnits, hashCanonical } from './ledger-core/canonical'
import { type ContrastAgreement, contrastAgreement } from './meta-eval/contrast-agreement'
import { CONTRAST_PICKS, type Contrast, type ContrastPick, isSide } from './meta-eval/contrasts'
import type { DeploymentOutcome } from './meta-eval/outcome-store'
import { retainedPicture } from './retained-picture'

/** One work of a manifest. Nothing here but its content reaches a reader. */
export interface BallotWork {
  id: string
  /** Exactly one of the two. `file` is .txt, .md or .json; compare HTML as a captured PNG. */
  png?: string
  file?: string
  /** Lowercase SHA-256 of the file. A work without one is listed as unavailable. */
  sha256?: string
  /** The task or idea it belongs to, the independent unit of the comparison. Works without one
   *  count as a single unit together. */
  family?: string
  source?: string
  /** Null: unknown. */
  costUsd?: number | null
  /** Why there is no work to show. The pair stays in the record. */
  problem?: string
}

export interface BallotVotes {
  kind: 'human' | 'judge'
  reader: string
  votes: Array<{
    ballot: string
    pick: ContrastPick
    /** Stated probability that A is better. */
    pA?: number
    reason?: string
    /** When the reader decided, as ISO 8601. */
    at?: string
  }>
}

interface BallotPair {
  ballot: string
  question: string | null
  A: string
  B: string
  family: string
  /** The ballot this one asks again with its sides exchanged. */
  repeats: string | null
  ready: boolean
  problem: string | null
}

interface BallotArtifact {
  id: string
  sha256: string | null
  /** Digest and form of the copy readers get, null when there is none. */
  shown: { sha256: string; form: 'png' | 'text' } | null
  family: string | null
  source: string | null
  costUsd: number | null
  problem: string | null
}

interface BallotEvidence {
  repeat: number
  recordedAt: string
  artifacts: BallotArtifact[]
  pairs: BallotPair[]
  readings: BallotVotes[]
  agreement: {
    people: Pick<ContrastAgreement, 'betweenPeople' | 'withinPerson'> & {
      choseFirst: number | null
    }
    /** Each judge apart: judges are compared, never pooled. */
    judges: Record<string, ContrastAgreement>
  }
}

const text = z.string().trim().min(1)
const manifestSchema = z.object({
  /** Private: ballot IDs are drawn from it, so whoever guesses it can tell which side is which. */
  seed: text,
  /** Share of the ready pairs asked again at the end with their sides exchanged. */
  repeat: z.number().min(0).max(1).default(0),
  scenarios: z
    .array(
      z.object({
        id: text,
        png: text.nullish(),
        file: text.nullish(),
        sha256: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .nullish(),
        family: text.nullish(),
        source: text.nullish(),
        costUsd: z.number().nonnegative().nullish(),
        problem: text.nullish(),
      }),
    )
    .nonempty(),
  pairs: z.array(z.union([z.tuple([text, text]), z.tuple([text, text, text])])).nonempty(),
})
type ManifestWork = z.infer<typeof manifestSchema>['scenarios'][number]
const votesSchema = z.strictObject({
  kind: z.enum(['human', 'judge']),
  reader: text,
  votes: z.array(
    z.strictObject({
      ballot: text,
      pick: z.enum(CONTRAST_PICKS),
      pA: z.number().min(0).max(1).optional(),
      reason: text.optional(),
      at: z.iso.datetime({ offset: true }).optional(),
    }),
  ),
})
const readJson = (file: string) => JSON.parse(readFileSync(file, 'utf8'))
const digestOf = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

// Keep the original raster and colour information. Never forward text, EXIF, timestamps,
// custom chunks or trailing bytes. Visible signatures still require a curator's review.
function maskedPng(bytes: Buffer) {
  const signature = bytes.subarray(0, 8)
  if (signature.toString('hex') !== '89504e470d0a1a0a') return null
  const parts = [signature]
  let pixels = false
  for (let i = 8; i + 12 <= bytes.length; ) {
    const end = i + bytes.readUInt32BE(i) + 12
    if (end > bytes.length || crc32(bytes.subarray(i + 4, end - 4)) !== bytes.readUInt32BE(end - 4))
      return null
    const type = bytes.toString('latin1', i + 4, i + 8)
    if (i === 8 && (type !== 'IHDR' || end !== 33)) return null
    if (type === 'acTL') return null
    if (type === 'IDAT') pixels = true
    if (
      ['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'sRGB', 'cHRM', 'gAMA', 'iCCP', 'sBIT'].includes(
        type,
      )
    ) {
      parts.push(bytes.subarray(i, end))
    }
    if (type === 'IEND') return pixels && end === i + 12 ? Buffer.concat(parts) : null
    i = end
  }
  return null
}

/**
 * A text without the front matter it opens with, which is metadata as a PNG text chunk is. A text
 * may open with a rule instead, so the block has to start as a header does: with a key, or with
 * nothing but comments before one.
 */
function withoutFrontMatter(words: string): string {
  const lines = words.split(/\r\n|\r|\n/)
  const open = lines.findIndex((line) => line.trim())
  if (lines[open]?.trimEnd() !== '---') return words
  const close = lines.findIndex((line, at) => at > open && ['---', '...'].includes(line.trimEnd()))
  const header = lines
    .slice(open + 1, Math.max(close, 0))
    .map((line) => line.trim())
    .filter(Boolean)
  const first = header.find((line) => !line.startsWith('#')) ?? header[0]
  if (!first || !/^(?:#|[^-].*?:(?:\s|$))/.test(first)) return words
  return lines.slice(close + 1).join('\n')
}

/** The words of a text work. */
function shownText(file: string, bytes: Buffer): Buffer | string {
  const form = extname(file).toLowerCase()
  if (!['.txt', '.md', '.json'].includes(form)) return 'unsupported file; capture it as a PNG'
  let words: string
  try {
    words = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    if (form === '.json') words = JSON.stringify(JSON.parse(words), null, 2)
  } catch {
    return `invalid ${form} file`
  }
  if (form !== '.json') words = withoutFrontMatter(words)
  return words.trim() ? Buffer.from(words) : 'empty text'
}

/** The copy a reader may see, or why there is none. */
function shownCopy({ id, png, file, sha256, problem }: ManifestWork) {
  if (png && file) throw new Error(`Artifact ${id} names both a png and a file`)
  if (problem) return problem
  const path = png ?? file
  if (!path || !sha256) return 'missing path or digest'
  let bytes: Buffer | null
  try {
    bytes = retainedPicture({ png: path, sha256 })
  } catch {
    return 'unreadable'
  }
  if (!bytes) return 'digest mismatch'
  if (file) return shownText(file, bytes)
  return maskedPng(bytes) ?? 'invalid or unsupported PNG'
}

const UNDECLARED = 'undeclared'

/**
 * Works compared with each other, directly or through others, are one independent unit, and so are
 * works of one family or with the same content. Works without a declared family are one unit too:
 * nobody said they are independent, and an interval must not assume it.
 */
function familyNames(works: readonly BallotArtifact[], pairs: readonly (readonly string[])[]) {
  const unit = new Map(works.map(({ id }) => [id, new Set([id])]))
  const join = (one: string, two: string) => {
    const merged = new Set([...unit.get(one)!, ...unit.get(two)!])
    for (const id of merged) unit.set(id, merged)
  }
  const first = new Map<string, string>()
  for (const { id, family, shown } of works) {
    for (const key of [`family:${family ?? UNDECLARED}`, shown && `content:${shown.sha256}`]) {
      if (!key) continue
      if (first.has(key)) join(first.get(key)!, id)
      else first.set(key, id)
    }
  }
  for (const [one, two] of pairs) join(one!, two!)
  const names = new Map(works.map(({ id, family }) => [id, family ?? UNDECLARED]))
  return (id: string) =>
    [...new Set([...unit.get(id)!].map((member) => names.get(member)!))]
      .sort(compareCodeUnits)
      .join(' + ')
}

/** One person's answers as contrasts. A pair they skipped has no outcome, which is not a loss. */
function contrastsOf(
  { pairs, recordedAt }: Pick<BallotEvidence, 'pairs' | 'recordedAt'>,
  { reader, votes }: Pick<BallotVotes, 'reader' | 'votes'>,
  workOf: (pair: BallotPair, side: 'A' | 'B') => string,
): Contrast<string>[] {
  const made = new Map(votes.map((vote) => [vote.ballot, vote]))
  return pairs
    .filter(({ ready }) => ready)
    .map((pair) => ({
      id: pair.ballot,
      question: pair.question ?? 'Which is better?',
      family: pair.family,
      A: workOf(pair, 'A'),
      B: workOf(pair, 'B'),
      outcome: made.get(pair.ballot)?.pick ?? null,
      authority: { kind: 'human', id: reader },
      observedAt: made.get(pair.ballot)?.at ?? recordedAt,
    }))
}

const copyName = (ballot: string, side: 'A' | 'B', form: 'png' | 'text') =>
  `${ballot}-${side}.${form === 'png' ? 'png' : 'txt'}`

export function runBlindPairs([input, out, ...files]: string[]) {
  if (!input || !out) throw new Error('Expected a manifest and a new output folder')
  const { seed, repeat, scenarios, pairs: requested } = manifestSchema.parse(readJson(input))
  const copies = new Map<string, Buffer>()
  const works = new Map<string, BallotArtifact>()
  for (const work of scenarios) {
    const { id, sha256 = null, family = null, source = null, costUsd = null } = work
    if (works.has(id)) throw new Error('Duplicate artifact')
    const copy = shownCopy(work)
    const missing = typeof copy === 'string'
    if (!missing) copies.set(id, copy)
    works.set(id, {
      id,
      sha256,
      shown: missing ? null : { sha256: digestOf(copy), form: work.file ? 'text' : 'png' },
      family,
      source,
      costUsd,
      problem: missing ? copy : null,
    })
  }

  const seen = new Set<string>()
  for (const [one, two] of requested) {
    if (one === two || !works.has(one) || !works.has(two)) throw new Error('Invalid pair')
  }
  const familyOf = familyNames([...works.values()], requested)
  const drawn = requested
    .map(([one, two, question = null]): BallotPair => {
      const [first, second] = compareCodeUnits(one, two) < 0 ? [one, two] : [two, one]
      const digest = (id: string) => works.get(id)!.sha256
      const key = ['png-v1', seed, question, first, digest(first), second, digest(second)]
      const ballot = hashCanonical(['ballot', ...key]).slice(7)
      if (seen.has(ballot)) throw new Error('Repeated pair')
      seen.add(ballot)
      const swap = hashCanonical(['order', ...key]).at(-1)!
      const [A, B] = swap < '8' ? [first, second] : [second, first]
      const [left, right] = [works.get(A)!.shown, works.get(B)!.shown]
      const problem =
        !left || !right
          ? 'a work is unavailable'
          : left.sha256 === right.sha256
            ? 'both works are the same'
            : null
      const ready = problem === null
      return { ballot, question, A, B, family: familyOf(A), repeats: null, ready, problem }
    })
    .sort((a, b) => compareCodeUnits(a.ballot, b.ballot))
  // The order is already a random draw, so repeating its first pairs keeps the longest gap.
  const available = drawn.filter((pair) => pair.ready)
  const again = available.slice(0, Math.ceil(repeat * available.length)).map((pair) => ({
    ...pair,
    ballot: hashCanonical(['repeat', pair.ballot]).slice(7),
    A: pair.B,
    B: pair.A,
    repeats: pair.ballot,
  }))
  const pairs = [...drawn, ...again]
  const ready = [...available, ...again]

  const allowed = new Set(ready.map((pair) => pair.ballot))
  const readings: BallotVotes[] = []
  for (const file of files) {
    const reading = votesSchema.parse(readJson(file))
    if (readings.some(({ reader }) => reader === reading.reader)) {
      throw new Error(
        `Expected one file per reader, and '${reading.reader}' has two. They are not joined, since two people can share a name. Give two people different names. One person who uses two tabs should open the second after the first vote and choose Continue`,
      )
    }
    const remaining = new Set(allowed)
    for (const { ballot } of reading.votes) {
      if (!remaining.delete(ballot)) throw new Error('Unknown, unavailable or repeated ballot')
    }
    readings.push(reading)
  }

  const recordedAt = new Date().toISOString()
  const agreement = agreementOf({ pairs, recordedAt, readings }, works, copies)
  const review = join(out, 'review')
  mkdirSync(out, { mode: 0o700 })
  mkdirSync(review, { mode: 0o700 })
  const save = (path: string, content: string | Buffer) =>
    writeFileSync(path, content, { flag: 'wx', mode: 0o600 })
  const saveJson = (path: string, value: unknown) => save(path, JSON.stringify(value, null, 2))
  const sheet = ready.map(({ ballot, question, ...pair }) => {
    const sides = (['A', 'B'] as const).map((side): [string, ShownWork] => {
      const copy = copies.get(pair[side])!
      const { form } = works.get(pair[side])!.shown!
      const name = copyName(ballot, side, form)
      save(join(review, name), copy)
      return [name, form === 'png' ? { png: name } : { text: copy.toString('utf8') }]
    })
    const [[nameA, A], [nameB, B]] = sides as [[string, ShownWork], [string, ShownWork]]
    return { file: { ballot, question, A: nameA, B: nameB }, shown: { ballot, question, A, B } }
  })
  saveJson(
    join(review, 'ballot.json'),
    sheet.map(({ file }) => file),
  )
  const page = join(review, 'index.html')
  const id = hashCanonical([...allowed]).slice(7, 23)
  save(
    page,
    ballotPage(
      id,
      sheet.map(({ shown }) => shown),
    ),
  )
  const artifacts = [...works.values()]
  const evidence = { repeat, recordedAt, artifacts, pairs, readings, agreement }
  saveJson(join(out, 'evidence.json'), evidence satisfies BallotEvidence)

  const unavailable = drawn.length - available.length
  console.log(
    `${available.length}/${drawn.length} pairs ready${again.length ? `, ${again.length} asked again` : ''}${unavailable ? `; read each problem in ${join(out, 'evidence.json')}` : ''}`,
  )
  const undeclared = scenarios.filter(({ family }) => !family).length
  if (undeclared) {
    console.log(
      `works without a family: ${undeclared}, counted as one observation. Add each work's family to the manifest: the ballot and its votes stay valid.`,
    )
  }
  const met = new Map<string, Set<string>>()
  const contentOf = (id: string) => works.get(id)!.shown!.sha256
  for (const { A, B } of available) {
    const [one, two] = [contentOf(A), contentOf(B)]
    met.set(one, (met.get(one) ?? new Set<string>()).add(two))
    met.set(two, (met.get(two) ?? new Set<string>()).add(one))
  }
  const partners = [...met.values()].map(({ size }) => size)
  const [least, most] = [Math.min(...partners), Math.max(...partners)]
  if (least < most) {
    console.log(
      `not fully blind: some works meet ${most} others and some only ${least}. A reader can recognise a work that returns. If those come from one source, such as the baseline of a run with several arms, the reader knows its side.`,
    )
  }
  console.log(describe(readings, agreement) || `No votes yet. Open ${page} to vote.`)
  return 0
}

function agreementOf(
  { pairs, recordedAt, readings }: Pick<BallotEvidence, 'pairs' | 'recordedAt' | 'readings'>,
  works: ReadonlyMap<string, BallotArtifact>,
  copies: ReadonlyMap<string, Buffer>,
): BallotEvidence['agreement'] {
  // The digest of a copy stands for the work, so large pictures are hashed once.
  const workOf = (pair: BallotPair, side: 'A' | 'B') => works.get(pair[side])!.shown!.sha256
  const lengths = new Map(
    [...works.values()].flatMap(
      ({ id, shown }): Array<[string, number]> =>
        shown?.form === 'text' ? [[shown.sha256, copies.get(id)!.toString('utf8').length]] : [],
    ),
  )
  const people = readings.filter(({ kind }) => kind === 'human')
  // Without people the pairs still stand, unanswered, and show how a judge treats position.
  const contrasts = (people.length ? people : [{ reader: 'nobody', votes: [] }]).flatMap((person) =>
    contrastsOf({ pairs, recordedAt }, person, workOf),
  )
  const byBallot = new Map(pairs.map((pair) => [pair.ballot, pair]))
  const compare = (judge?: BallotVotes) =>
    contrastAgreement({
      contrasts,
      readings: (judge?.votes ?? []).map((vote) => ({
        contrastId: vote.ballot,
        reader: judge!.reader,
        shownAsA: workOf(byBallot.get(vote.ballot)!, 'A'),
        reading: { asShown: vote },
      })),
      lengthOf: (work) => lengths.get(work) ?? null,
    })
  const { betweenPeople, withinPerson, choseFirst } = compare()
  const judges = readings.filter(({ kind }) => kind === 'judge')
  return {
    people: { betweenPeople, withinPerson, choseFirst: choseFirst.people },
    judges: Object.fromEntries(judges.map((judge) => [judge.reader, compare(judge)])),
  }
}

function describe(readings: readonly BallotVotes[], agreement: BallotEvidence['agreement']) {
  const percent = (value: number) => `${Math.round(100 * value)}%`
  const range = ({ low, high, families }: NonNullable<ContrastAgreement['accuracy']>) =>
    `${percent(low)} to ${percent(high)}, independent families: ${families}`
  const { betweenPeople, withinPerson, choseFirst } = agreement.people
  return [
    ...readings.map(({ kind, reader, votes }) => `${kind} ${reader}: ${votes.length} votes`),
    betweenPeople &&
      `people agree with each other on ${percent(betweenPeople.estimate)} of ${betweenPeople.ballots} pairs (${range(betweenPeople)})`,
    choseFirst !== null &&
      `people take the side shown first ${percent(choseFirst)} of the time; far from 50%, habit can pass for agreement`,
    withinPerson &&
      `a person asked again gives the same answer on ${percent(withinPerson.estimate)} of ${withinPerson.ballots} pairs`,
    ...Object.entries(agreement.judges).flatMap(([judge, { accuracy, decisive, choseFirst }]) => [
      accuracy
        ? `${judge} agrees with people on ${percent(accuracy.estimate)} of ${decisive} decisive choices (${range(accuracy)})`
        : `${judge} shares no decisive choice with a person`,
      choseFirst.judge !== null &&
        `${judge} takes the side shown first ${percent(choseFirst.judge)} of the time`,
    ]),
    ...Object.entries(agreement.judges).map(([judge, { said }]) => withoutSide(judge, said)),
  ]
    .filter(Boolean)
    .join('\n')
}

/** What a judge said where people took no side. Agreement on sides cannot show it. */
function withoutSide(judge: string, said: ContrastAgreement['said']): string {
  const kinds = Object.entries(said).flatMap(([answer, row]) => {
    const given = Object.entries(row).filter(([, count]) => count > 0)
    if (answer === 'side' || given.length === 0) return []
    const all = given.reduce((sum, [, count]) => sum + count, 0)
    const told = given.map(([kind, count]) => `${kind === 'side' ? 'a side' : kind} ${count}`)
    return [`${Math.round(all)} ${answer} (${told.join(', ')})`]
  })
  return kinds.length ? `${judge} where a person took no side: ${kinds.join('; ')}` : ''
}

/**
 * One person's choices as contrasts, ready to test a judge or teach a rubric. A text work is its
 * text and a picture a PNG data URL, both exactly as that person saw them. A pair asked again is a
 * contrast of its own in the same family. A judge's votes are refused: they are readings, not
 * outcomes.
 */
export function contrastsFromBallot(evidencePath: string, reader: string): Contrast<string>[] {
  const evidence = readJson(evidencePath) as BallotEvidence
  const votes = evidence.readings.find((reading) => reading.reader === reader)
  if (!votes) throw new ValidationError(`${evidencePath} holds no votes of '${reader}'`)
  refuseJudge(votes)
  const works = new Map(evidence.artifacts.map((artifact) => [artifact.id, artifact]))
  return contrastsOf(evidence, votes, (pair, side) => {
    const { sha256, form } = works.get(pair[side])!.shown!
    const path = join(dirname(evidencePath), 'review', copyName(pair.ballot, side, form))
    const bytes = readFileSync(path)
    if (digestOf(bytes) !== sha256) throw new ValidationError(`${path} is not what was shown`)
    return form === 'text'
      ? bytes.toString('utf8')
      : `data:image/png;base64,${bytes.toString('base64')}`
  })
}

/**
 * One person's votes as outcome rows. The metric is `prefersA/<reader>`: everyone votes on the same
 * ballots, so under one name a study would keep whichever person came last. Only a pick of a side
 * is a preference; the other picks keep their label.
 */
export function votesToOutcomes(votes: BallotVotes, capturedAt: number): DeploymentOutcome[] {
  refuseJudge(votes)
  const { reader } = votes
  return votes.votes.map(
    ({ ballot, pick }): DeploymentOutcome => ({
      runId: ballot,
      capturedAt,
      metrics: isSide(pick) ? { [`prefersA/${reader}`]: Number(pick === 'A') } : {},
      labels: { reader, pick },
      source: 'human',
    }),
  )
}

function refuseJudge({ kind, reader }: BallotVotes) {
  if (kind !== 'human') {
    throw new ValidationError(`'${reader}' is a judge, and a judge's vote is not an outcome`)
  }
}

/**
 * A manifest from a `runArms` run: for every task and repetition, the work one arm submitted last
 * against the baseline's, so every work is in one pair. An arm that failed or left nothing to show keeps its pair, with the
 * reason, so a preference is never read from the attempts that happened to succeed. The manifest
 * gets a new random seed; keep the file, since reading the votes needs the same one.
 */
export function ballotFromRun(input: {
  runDir: string
  /** The arm to compare with the baseline. A run with only one needs no name here. Name several and
   *  the ballot is not fully blind: the baseline's work returns with each arm and every other work
   *  is in one pair, so a reader can recognise it and know its side. The same reader learns the
   *  same from the ballots of two arms. */
  arm?: string | readonly string[]
  /** What readers are asked, for the whole run or for each task. */
  question: string | ((taskId: string) => string)
  /** A new folder. It names the arms, so keep it from readers. */
  outDir: string
  /** The words or the retained picture a reader should see. */
  view: (artifact: unknown) => string | { png: string; sha256: string }
  /** Compare the last version with this checkpoint label, such as a concept before it was built.
   *  It is shown even when the attempt failed later; `source` in the manifest says how it ended. */
  label?: string
  repeat?: number
}): { manifestPath: string; unavailable: Array<{ cellId: string; reason: string }> } {
  const { runDir, arm: named, question, view, label, repeat } = input
  const roster = readArmRoster({ runDir })
  if (!roster) throw new ValidationError(`ballotFromRun: ${runDir} holds no runArms plan`)
  const others = Object.keys(roster.arms).filter((arm) => arm !== roster.baseline)
  const compared = typeof named === 'string' ? [named] : (named ?? others)
  if (!named && others.length > 1) {
    throw new ValidationError(
      `ballotFromRun: name the arm to compare with '${roster.baseline}', one of ${others.join(', ')}. A ballot of several shows readers which work is the baseline's`,
    )
  }
  if (!compared.length || compared.some((arm) => !others.includes(arm))) {
    throw new ValidationError(
      `ballotFromRun: '${compared.join(', ')}' is not among the arms to compare with '${roster.baseline}': ${others.join(', ')}`,
    )
  }
  const cells = roster.cells.filter(({ arm }) => arm === roster.baseline || compared.includes(arm))
  const outDir = resolve(input.outDir)
  mkdirSync(outDir, { mode: 0o700 })
  // Oldest first, so the entry that stays is each cell's latest attempt.
  const latest = new Map(readAttempts({ runDir }).map((attempt) => [attempt.cellId, attempt]))
  const unavailable: Array<{ cellId: string; reason: string }> = []
  const scenarios = cells.map(({ cellId, arm, unit }, index): BallotWork => {
    const attempt = latest.get(cellId)
    const work: BallotWork = {
      id: cellId,
      family: unit,
      source: canonicalString({
        arm,
        ref: roster.arms[arm]!.ref,
        attempt: attempt?.dir ?? null,
        ended: attempt?.ended ?? null,
      }),
      costUsd: null,
    }
    const missing = (reason: string): BallotWork => {
      unavailable.push({ cellId, reason })
      return { ...work, problem: reason }
    }
    if (!attempt) return missing('the cell never started')
    if (attempt.ended === 'unsettled') {
      return missing('the latest attempt has not settled: it still runs, or its process died')
    }
    // A draft from before a failure is not a final piece, although the arm offered it then.
    const lost =
      attempt.ended === 'dispatch-failed' ? attempt.error || 'it failed' : attempt.unretained
    if (label === undefined && lost) return missing(`the attempt left no final piece: ${lost}`)
    const offered = attempt.checkpoints.filter((version) =>
      label === undefined ? version.submitted : version.label === label,
    )
    const last = offered.at(-1)
    if (!last) {
      const nothing =
        label === undefined ? 'no work was submitted' : `nothing is labelled '${label}'`
      return missing(lost ? `${nothing}: ${lost}` : nothing)
    }
    work.costUsd = last.spend.usd
    const shown = view(readCheckpointArtifact(attempt, last.seq))
    if (typeof shown === 'string' && !shown.trim()) return missing('the work is empty')
    if (typeof shown !== 'string') return { ...work, ...shown, png: resolve(shown.png) }
    const file = join(outDir, `work-${index}.txt`)
    writeFileSync(file, shown, { flag: 'wx', mode: 0o600 })
    return { ...work, file, sha256: digestOf(Buffer.from(shown)) }
  })
  const baselines = new Map(
    cells.flatMap(
      ({ cellId, arm, taskId, rep }): Array<[string, string]> =>
        arm === roster.baseline ? [[canonicalString([taskId, rep]), cellId]] : [],
    ),
  )
  const pairs = cells
    .filter(({ arm }) => arm !== roster.baseline)
    .map(({ cellId, taskId, rep }) => [
      baselines.get(canonicalString([taskId, rep]))!,
      cellId,
      typeof question === 'string' ? question : question(taskId),
    ])
  const manifestPath = join(outDir, 'manifest.json')
  const manifest = { seed: randomUUID(), repeat, scenarios, pairs }
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), { flag: 'wx', mode: 0o600 })
  return { manifestPath, unavailable }
}
