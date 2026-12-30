import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { crc32 } from 'node:zlib'
import { z } from 'zod'
import { calibrateJudge } from './judge-calibration'
import { compareCodeUnits, hashCanonical } from './ledger-core/canonical'
import { CONTRAST_PICKS } from './meta-eval/contrasts'
import { retainedPicture } from './retained-picture'

const text = z.string().trim().min(1)
const manifest = z.object({
  seed: text,
  scenarios: z
    .array(
      z.object({
        id: text,
        png: text.nullish(),
        sha256: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .nullish(),
        source: text.nullish(),
        costUsd: z.number().nonnegative().nullish(),
      }),
    )
    .nonempty(),
  pairs: z.array(z.union([z.tuple([text, text]), z.tuple([text, text, text])])).nonempty(),
})
const responses = z.strictObject({
  kind: z.enum(['human', 'judge']),
  reader: text,
  votes: z.array(
    z.strictObject({
      ballot: text,
      pick: z.enum(CONTRAST_PICKS),
      reason: text.optional(),
    }),
  ),
})
type Reading = z.infer<typeof responses>
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'))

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

function picture({ png, sha256 }: z.infer<typeof manifest>['scenarios'][number]) {
  if (!png || !sha256) return 'missing path or digest'
  let bytes: Buffer | null
  try {
    bytes = retainedPicture({ png, sha256 })
  } catch {
    return 'unreadable'
  }
  if (!bytes) return 'digest mismatch'
  return maskedPng(bytes) ?? 'invalid or unsupported PNG'
}

export function runBlindPairs([input, out, ...files]: string[]) {
  if (!input || !out) throw new Error('Expected a manifest and a new output folder')
  const { seed, scenarios, pairs: requested } = manifest.parse(read(input))
  const pictures = new Map<string, Buffer>()
  const ids = new Map<string, string | null>()
  const artifacts = scenarios.map((scenario) => {
    const { id, sha256 = null, source = null, costUsd = null } = scenario
    if (ids.has(id)) throw new Error('Duplicate artifact')
    ids.set(id, sha256)
    const result = picture(scenario)
    if (typeof result !== 'string') pictures.set(id, result)
    return { id, sha256, source, costUsd, problem: typeof result === 'string' ? result : null }
  })

  const seen = new Set<string>()
  const pairs = requested
    .map(([one, two, question = null]) => {
      if (one === two || !ids.has(one) || !ids.has(two)) throw new Error('Invalid pair')
      const [first, second] = compareCodeUnits(one, two) < 0 ? [one, two] : [two, one]
      const key = ['png-v1', seed, question, first, ids.get(first), second, ids.get(second)]
      const ballot = hashCanonical(['ballot', ...key]).slice(7)
      if (seen.has(ballot)) throw new Error('Repeated pair')
      seen.add(ballot)
      const swap = hashCanonical(['order', ...key]).at(-1)!
      const [A, B] = swap < '8' ? [first, second] : [second, first]
      return { ballot, question, A, B, ready: pictures.has(A) && pictures.has(B) }
    })
    .sort((a, b) => compareCodeUnits(a.ballot, b.ballot))

  const ready = pairs.filter((pair) => pair.ready)
  const allowed = new Set(ready.map((pair) => pair.ballot))
  const readings = new Map<Reading['kind'], Reading>()
  for (const file of files) {
    const reading = responses.parse(read(file))
    if (readings.has(reading.kind)) throw new Error('Expected one file per reader kind')
    const remaining = new Set(allowed)
    for (const { ballot } of reading.votes) {
      if (!remaining.delete(ballot)) throw new Error('Unknown, unavailable or repeated ballot')
    }
    readings.set(reading.kind, reading)
  }
  const human = readings.get('human') ?? null
  const judge = readings.get('judge') ?? null
  // Match within a reader pair only. Non-directional choices remain in the evidence.
  const decisive = (reading: Reading | null) =>
    (reading?.votes ?? []).filter(({ pick }) => pick === 'A' || pick === 'B')
  const golden = decisive(human).map(({ ballot, pick }) => ({
    itemId: ballot,
    humanScore: Number(pick === 'A'),
  }))
  const scores = decisive(judge).map(({ ballot, pick }) => ({
    itemId: ballot,
    score: Number(pick === 'A'),
  }))
  const result = calibrateJudge(golden, scores)
  const calibration = result.n >= 2 ? result : null
  const review = join(out, 'review')
  mkdirSync(out, { mode: 0o700 })
  mkdirSync(review, { mode: 0o700 })
  const sheet = ready.map(({ ballot, question, A, B }) => {
    const save = (side: string, id: string) => {
      const name = `${ballot}-${side}.png`
      writeFileSync(join(review, name), pictures.get(id)!, { flag: 'wx', mode: 0o600 })
      return name
    }
    return { ballot, question, A: save('A', A), B: save('B', B) }
  })
  const evidence = { seed, artifacts, pairs, human, judge, matched: result.n, calibration }
  const save = (path: string, value: unknown) =>
    writeFileSync(path, JSON.stringify(value, null, 2), { flag: 'wx', mode: 0o600 })
  save(join(review, 'ballot.json'), sheet)
  const pages = sheet.map(
    ({ ballot, question, A, B }) =>
      `## ${ballot}\n\n${question ? '    ' + question.replace(/\r\n?|\n/g, '\n    ') + '\n\n' : ''}| A | B |\n| --- | --- |\n| [![A](${A})](${A}) | [![B](${B})](${B}) |`,
  )
  writeFileSync(join(review, 'README.md'), pages.join('\n\n'), { flag: 'wx', mode: 0o600 })
  save(join(out, 'evidence.json'), evidence)
  console.log(`${ready.length}/${pairs.length} pairs ready, ${result.n} matched decisive choices`)
  return 0
}
