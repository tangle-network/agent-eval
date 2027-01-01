/**
 * The redaction core: the one place that decides what must not leave a
 * process or a machine. Every trace writer, exporter, uploader and share path
 * calls it.
 *
 * Three profiles, each a superset of the one before:
 *   - `default` removes credentials, found by key name and by value shape, and
 *     personal data (email addresses, card numbers, SSNs, phone numbers).
 *     Content is kept. Strings are capped at 1 MiB.
 *   - `share` also removes phone, IP and postal-address fields, replaces
 *     account, user, tenant, session and request identifiers with pseudonyms
 *     that stay consistent within one call, and caps strings at 64 KiB.
 *   - `strict` also removes prompt, completion, message, tool payload and other
 *     raw-content fields and embedded media, and caps strings at 4 KiB.
 *
 * A string that holds a credential is replaced whole with
 * `[REDACTED:<detector>]`. Replacing only the matched span can leave part of a
 * secret behind when a pattern's boundary is wrong. Personal data inside prose
 * is replaced in place, so the rest of the text stays readable.
 *
 * `assessShareSafety` reads a value without changing it and returns SAFE,
 * SAFE_WITH_WARNINGS, UNSAFE or UNKNOWN. UNKNOWN means the scanner could not
 * read part of the value (a cycle, binary data, nesting past the depth limit);
 * it is never reported as safe. `redactForShare` redacts and then assesses the
 * redacted output, so a detector gap shows up as UNSAFE instead of a leak.
 * `redactForPage` is the call for a page or an export other people will read: it
 * also removes local paths, terminal codes and this machine's names.
 *
 * Reports and findings carry paths, categories and detector ids, never the
 * values they matched.
 *
 * The key classifier and the credential detector list are adapted from
 * agent-inspect (MIT, commit 3c3cbeda). `scripts/redaction-corpus.json` holds
 * the must-flag and must-not-flag cases, including the copied agent-inspect
 * safety corpus with its MIT notice; `pnpm redaction:corpus` runs this module
 * over every case.
 */

import { createHmac, randomBytes } from 'node:crypto'
import {
  classifyKey,
  classifyKeyName,
  credentialIn,
  detectPersonalData,
  isCountText,
  type KnownValues,
  keyInGroup,
  knownValues,
  mayCountTokens,
  PERSONAL_DATA_DETECTORS,
} from './redaction/detectors'

export {
  CREDENTIAL_DETECTORS,
  matchValueDetector,
  PERSONAL_DATA_DETECTORS,
  type ValueDetector,
  type ValueDetectorOptions,
} from './redaction/detectors'

export type RedactionProfile = 'default' | 'share' | 'strict'

export const REDACTION_PROFILES: readonly RedactionProfile[] = ['default', 'share', 'strict']

/** What a finding is about. `media` is embedded binary content (a `data:` URI) no text detector can read. */
export type SafetyCategory = 'credential' | 'personal-data' | 'identifier' | 'raw-content' | 'media'

/**
 * Version of the detector set and profile rules. Stored work that depends on
 * redaction behavior (saved optimizer inputs, per-span redaction stamps) keys
 * on it, so bump it whenever a detector, key list, cap or marker changes.
 */
export const REDACTION_VERSION = '2.7.0'

export interface RedactionFinding {
  /** JSON Pointer (RFC 6901) to the value or key that was changed. */
  path: string
  category: SafetyCategory
  detector: string
  action: 'redacted' | 'pseudonymized' | 'truncated'
}

export interface RedactionReport {
  version: string
  profile: RedactionProfile
  /** Values and keys replaced, pseudonymized or truncated. */
  redactionCount: number
  byDetector: Record<string, number>
  truncatedCount: number
  findings: RedactionFinding[]
}

export interface RedactOptions {
  /** Default `default`. */
  profile?: RedactionProfile
  /** Lower the profile's per-string cap. A value above the profile cap is ignored. */
  maxStringBytes?: number
  /**
   * Exact values the caller knows are secret (an API key the run was given, a
   * password from the environment, a caller's phone number), whatever shape
   * they have. Each occurrence in a string, as written or base64, base64url or
   * URL-encoded, becomes `[REDACTED:known-secret]` and the text around it is
   * kept. A value that is a number of 7 or more digits is also found with any
   * spaces, dashes, dots or parentheses between its digits, and, when written
   * with a leading `+`, without its country code. A key that contains one, and
   * a whole-string base64 payload that holds one at any byte offset, is
   * replaced whole.
   */
  knownSecrets?: readonly string[]
  /** Add this call's findings to an existing report instead of a new one. */
  report?: RedactionReport
}

export interface AssessOptions {
  /** Default `default`. */
  profile?: RedactionProfile
  /** As in `RedactOptions`: any surviving occurrence makes the verdict UNSAFE. */
  knownSecrets?: readonly string[]
}

export type ShareSafetyStatus = 'SAFE' | 'SAFE_WITH_WARNINGS' | 'UNSAFE' | 'UNKNOWN'

export interface ShareSafetyFinding {
  category: SafetyCategory
  detector: string
  severity: 'error' | 'warning'
  count: number
  /** Up to five JSON Pointers where the detector fired. */
  paths: string[]
}

export interface ShareSafetyVerdict {
  status: ShareSafetyStatus
  profile: RedactionProfile
  findings: ShareSafetyFinding[]
  /** Parts the scanner could not read, as `<path>: <reason>`. Any entry makes the status UNKNOWN. */
  unreadable: string[]
}

// ── Profiles ─────────────────────────────────────────────────────────────

interface ProfileRules {
  maxStringBytes: number
  /** Key categories whose values are removed or pseudonymized. */
  redactKeys: ReadonlySet<'share-personal' | 'identifier' | 'raw-content'>
  redactMedia: boolean
  severity: Record<SafetyCategory, 'error' | 'warning' | undefined>
}

const KIB = 1024

const PROFILE_RULES: Record<RedactionProfile, ProfileRules> = {
  default: {
    maxStringBytes: 1024 * KIB,
    redactKeys: new Set(),
    redactMedia: false,
    severity: {
      credential: 'error',
      'personal-data': 'warning',
      identifier: undefined,
      'raw-content': 'warning',
      media: 'warning',
    },
  },
  share: {
    maxStringBytes: 64 * KIB,
    redactKeys: new Set(['share-personal', 'identifier']),
    redactMedia: false,
    severity: {
      credential: 'error',
      'personal-data': 'error',
      identifier: 'warning',
      'raw-content': 'warning',
      media: 'warning',
    },
  },
  strict: {
    maxStringBytes: 4 * KIB,
    redactKeys: new Set(['share-personal', 'identifier', 'raw-content']),
    redactMedia: true,
    severity: {
      credential: 'error',
      'personal-data': 'error',
      identifier: 'warning',
      'raw-content': 'error',
      media: 'error',
    },
  },
}

const MARKER_PREFIX = '[REDACTED:'

function marker(detector: string): string {
  return `${MARKER_PREFIX}${detector}]`
}

/**
 * Placeholders other tools write for a removed value. A credential field that
 * holds one of these is already redacted and is not flagged again.
 */
const REDACTED_PLACEHOLDER =
  /^(?:\[(?:REDACTED|redacted)(?::[^\]]*)?\]|\[ID:[0-9a-f]{12}\]|\*{3,}|<redacted>|«redacted»|\[HASH:[0-9a-f]{8,}\])$/

function isPlaceholder(value: string): boolean {
  return value === '' || REDACTED_PLACEHOLDER.test(value)
}

// The whole string must be the data URI — `$` at the end, not just a `^`
// prefix check. A prefix-only check let `data:text/plain;base64,…\n` PLUS
// arbitrary trailing text through as unread "media", when the trailing text
// (or, for text/json mimes, the payload itself once decoded) is exactly the
// kind of prose a credential or personal-data detector should see.
const DATA_URI = /^data:([\w.+-]+\/[\w.+-]+)(?:;[\w.+-]+=[\w.+-]+)*;base64,([A-Za-z0-9+/=\s]*)$/i

/** A data: URI's mime type and base64 payload, only when the whole string is the URI. */
function matchDataUri(text: string): { mime: string; payload: string } | undefined {
  const m = DATA_URI.exec(text)
  if (!m) return undefined
  return { mime: (m[1] ?? '').toLowerCase(), payload: m[2] ?? '' }
}

/** Decodes a data: URI's base64 payload to text, or undefined if it is not valid base64. */
function decodeDataUriPayload(payload: string): string | undefined {
  const cleaned = payload.replace(/\s+/g, '')
  if (cleaned.length === 0) return ''
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned) || cleaned.length % 4 !== 0) return undefined
  try {
    return Buffer.from(cleaned, 'base64').toString('utf8')
  } catch {
    return undefined
  }
}

const READABLE_IMAGE_MIME = /^image\//

/** Mimes whose payload is text a detector can read once decoded. */
const DECODABLE_TEXT_MIME = /^text\/|^application\/json$/

/** Whether a decoded data: URI payload holds a credential or personal data,
 *  by key name (for application/json) or by value shape (for any text). */
function decodedPayloadIsUnsafe(decoded: string, mime: string, state: WalkState): boolean {
  const { known } = state
  if (mime === 'application/json') {
    try {
      const value: unknown = JSON.parse(decoded)
      return jsonValueIsUnsafe(value, known) || leavesPersonal(value, state)
    } catch {
      // Not actually valid JSON despite the mime type — fall through to plain text.
    }
  }
  if (credentialIn(decoded, known)) return true
  return detectPersonalData(decoded).length > 0
}

/** Whether the share check would refuse this decoded value, so that both agree on it. */
function leavesPersonal(value: unknown, { rules, known, report }: WalkState): boolean {
  if (!rules.redactKeys.has('share-personal')) return false
  const state: ScanState = {
    profile: report.profile,
    rules,
    known,
    findings: new Map(),
    unreadable: [],
    personal: undefined,
    seen: new WeakSet(),
  }
  scan(value, '', 0, state)
  const { status } = verdictFrom(report.profile, [...state.findings.values()], state.unreadable)
  return status === 'UNSAFE' || status === 'UNKNOWN'
}

function jsonValueIsUnsafe(value: unknown, known: KnownValues): boolean {
  if (value === null || value === undefined) return false
  if (typeof value === 'string')
    return credentialIn(value, known) !== undefined || detectPersonalData(value).length > 0
  if (typeof value !== 'object') return false
  if (Array.isArray(value)) return value.some((item) => jsonValueIsUnsafe(item, known))
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const category = classifyKey(key)
    if (category === 'credential' && !countsTokens(key, item)) return true
    if (category === 'personal-data' && (typeof item === 'string' || typeof item === 'number'))
      return true
    if (jsonValueIsUnsafe(item, known)) return true
  }
  return false
}

// ── Redaction ────────────────────────────────────────────────────────────

const MAX_DEPTH = 64

interface WalkState {
  rules: ProfileRules
  maxStringBytes: number
  known: KnownValues
  report: RedactionReport
  /** The caller hides the fields of a text by their names next. */
  hidesFields?: true
  /** Created on first use: most calls pseudonymize nothing. */
  pseudonymKey?: Buffer
  personal: PersonalGroup
  seen: WeakSet<object>
}

function record(
  state: WalkState,
  path: string,
  category: SafetyCategory,
  detector: string,
  action: RedactionFinding['action'],
): void {
  const report = state.report
  if (action === 'truncated') report.truncatedCount += 1
  report.redactionCount += 1
  report.byDetector[detector] = (report.byDetector[detector] ?? 0) + 1
  report.findings.push({ path, category, detector, action })
}

function pointer(parent: string, key: string | number): string {
  return `${parent}/${String(key).replace(/~/g, '~0').replace(/\//g, '~1')}`
}

function truncateUtf8(text: string, maxBytes: number): string | undefined {
  if (text.length <= maxBytes / 4) return undefined
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= maxBytes) return undefined
  // Step back to the first byte of a UTF-8 sequence so no character is split.
  let cut = maxBytes
  while (cut > 0 && ((bytes[cut] ?? 0) & 0xc0) === 0x80) cut -= 1
  return `${bytes.subarray(0, cut).toString('utf8')}…[truncated ${bytes.length - cut} bytes]`
}

function redactStringAt(text: string, path: string, state: WalkState): string {
  if (isPlaceholder(text)) return text
  // A known secret is an exact value, so it is cut out where it stands and the
  // text around it survives: an error message keeps its diagnosis.
  let output = text
  for (const form of state.known.forms) {
    if (!output.includes(form)) continue
    output = output.split(form).join(marker('known-secret'))
    record(state, path, 'credential', 'known-secret', 'redacted')
  }
  for (const pattern of state.known.numbers) {
    if (output.search(pattern) === -1) continue
    output = output.replace(pattern, marker('known-secret'))
    record(state, path, 'credential', 'known-secret', 'redacted')
  }
  const dataUri = matchDataUri(output)
  if (dataUri) {
    if (DECODABLE_TEXT_MIME.test(dataUri.mime)) {
      const decoded = decodeDataUriPayload(dataUri.payload)
      if (decoded === undefined) {
        // Can't verify what an undecodable payload holds — fail closed rather
        // than pass it through as if it were opaque, harmless media.
        record(state, path, 'credential', 'data-uri-payload', 'redacted')
        return marker('data-uri-payload')
      }
      if (decodedPayloadIsUnsafe(decoded, dataUri.mime, state)) {
        record(state, path, 'credential', 'data-uri-payload', 'redacted')
        return marker('data-uri-payload')
      }
      // Decoded clean: still opaque bytes to a downstream reader once
      // embedded, so it's subject to the ordinary media rule below, same as
      // any other data URI.
    }
    if (!state.rules.redactMedia) return output
    record(state, path, 'media', 'media', 'redacted')
    return marker('media')
  }
  // A value shape, or a whole-string base64 payload that holds a known secret
  // at any byte offset, replaces the whole string. The detectors themselves
  // only ever see a bounded prefix (`boundForScan`): a credential that lives
  // entirely beyond `maxStringBytes` would be truncated out of the output
  // below anyway, so scanning past the bound costs time without changing
  // what can leak. The untouched tail is reattached after the personal-data
  // pass so later truncation still sees (and cuts) the full length.
  const boundLen = Math.min(output.length, state.maxStringBytes)
  let scanTarget = output.slice(0, boundLen)
  const tail = output.slice(boundLen)
  const credential = credentialIn(scanTarget, state.known)
  if (credential && !(state.hidesFields && credential === 'json-secret-object')) {
    record(state, path, 'credential', credential, 'redacted')
    return marker(credential)
  }
  for (const detector of PERSONAL_DATA_DETECTORS) {
    if (detector.requires && !scanTarget.includes(detector.requires)) continue
    scanTarget = scanTarget.replace(detector.pattern, (match) => {
      if (detector.accept && !detector.accept(match)) return match
      record(state, path, 'personal-data', detector.id, 'redacted')
      return marker(detector.id)
    })
  }
  output = scanTarget + tail
  const truncated = truncateUtf8(output, state.maxStringBytes)
  if (truncated === undefined) return output
  record(state, path, 'raw-content', 'size-cap', 'truncated')
  return truncated
}

function pseudonym(value: string | number, state: WalkState): string {
  state.pseudonymKey ??= randomBytes(32)
  const digest = createHmac('sha256', state.pseudonymKey).update(String(value)).digest('hex')
  return `[ID:${digest.slice(0, 12)}]`
}

/**
 * What is personal inside the object or list around a value. An address is never a number, and a
 * marketing channel is called `email` too, so under an email field only the texts are.
 */
type PersonalGroup = 'email' | 'share-personal' | undefined

/** What is personal inside an object or a list under a key of this kind. */
function groupUnder(
  kind: ReturnType<typeof classifyKeyName>,
  { rules, personal }: { rules: ProfileRules; personal: PersonalGroup },
): PersonalGroup {
  // `default` reads a group by the names and shapes inside it, whatever stands above it.
  if (personal === 'share-personal' || !rules.redactKeys.has('share-personal')) return personal
  return kind === 'share-personal' || kind === 'email' ? kind : personal
}

/** Runs `of` inside such a group. */
function inGroup<R>(state: { personal: PersonalGroup }, group: PersonalGroup, of: () => R): R {
  const outer = state.personal
  state.personal = group
  try {
    return of()
  } finally {
    state.personal = outer
  }
}

/** Whether the group around a value makes it personal. A date is written out as a text. */
function isPersonal(value: unknown, group: PersonalGroup): boolean {
  if (group === undefined) return false
  if (typeof value === 'string') return !isPlaceholder(value)
  return group === 'share-personal' && (typeof value === 'number' || value instanceof Date)
}

const SCHEMA_TYPES = new Set('string number integer boolean object array null'.split(' '))

/** `email: { type: 'string' }` describes a field of a tool and holds no address. */
function isSchemaType(key: string, value: unknown, { personal }: { personal: PersonalGroup }) {
  return personal !== undefined && key === 'type' && SCHEMA_TYPES.has(value as string)
}

/** What a record of token counts says about them: `{ status: 'unknown', reason: '…' }`. */
const COUNT_NOTES = new Set(
  'basis cause description dtype reason source status store title type unavailable unit'.split(' '),
)

/**
 * `tokens: { 'abc123…': true }` and `tokens: ['abc123…']` hold tokens, while a record of how many
 * there were holds numbers, null for an unknown one, and at most a note on them. This rule starts at
 * `share`: `default` keeps the text tokens a model reports beside its probabilities.
 */
function holdsTokens(key: string, value: unknown): boolean {
  if (!/tokens\W*$/i.test(key) || !isContainer(value)) return false
  const above = new Set<unknown>()
  const counts = (item: unknown): boolean => {
    if (item === null || item === undefined || typeof item === 'number') return true
    if (!isContainer(item) || above.has(item) || above.size > MAX_DEPTH) return false
    above.add(item)
    const all = Array.isArray(item)
      ? item.every(counts)
      : Object.entries(item).every(
          ([name, child]) =>
            (typeof child === 'string' && COUNT_NOTES.has(name)) ||
            (typeof child === 'boolean' && /known$/i.test(name)) ||
            counts(child),
        )
    above.delete(item)
    return all
  }
  return !counts(value)
}

/** `chatbotTokens: '1200'` and `robot_tokens: { input: 5 }` count tokens, and hold none. */
function countsTokens(key: string, value: unknown): boolean {
  if (!mayCountTokens(key)) return false
  return isContainer(value) ? !holdsTokens(key, value) : isCountText(value)
}

function redactKeyed(
  key: string,
  value: unknown,
  path: string,
  depth: number,
  state: WalkState,
): unknown {
  const kind = classifyKeyName(key)
  if (value === null || value === undefined || typeof value === 'boolean') {
    return value
  }
  if (typeof value === 'string' && isPlaceholder(value)) return value
  if (isSchemaType(key, value, state)) return value
  if (countsTokens(key, value)) return walk(value, path, depth + 1, state)
  // Numbers under a credential name are limits and counts (`password_max_age`), not secrets.
  if (
    (kind === 'credential' && typeof value !== 'number') ||
    (state.rules.redactKeys.has('identifier') && holdsTokens(key, value))
  ) {
    record(state, path, 'credential', 'credential-key', 'redacted')
    return marker('credential-key')
  }
  if (kind === 'email' && (typeof value === 'string' || typeof value === 'number')) {
    record(state, path, 'personal-data', 'personal-data-key', 'redacted')
    return marker('personal-data-key')
  }
  const group = groupUnder(kind, state)
  if (group === 'share-personal')
    return inGroup(state, group, () => walk(value, path, depth + 1, state))
  if (kind === 'identifier' && state.rules.redactKeys.has('identifier')) {
    const alias = (id: unknown, at: string): string | undefined => {
      if (typeof id !== 'string' && typeof id !== 'number') return undefined
      if (isPersonal(id, group)) return undefined
      if (typeof id === 'string' && isPlaceholder(id)) return id
      record(state, at, 'identifier', 'identifier-key', 'pseudonymized')
      return pseudonym(id, state)
    }
    const own = alias(value, path)
    if (own !== undefined) return own
    if (Array.isArray(value)) {
      const aliases = value.map((id, index) => alias(id, pointer(path, index)) ?? id)
      return walk(aliases, path, depth + 1, state)
    }
  }
  if (
    kind === 'raw-content' &&
    state.rules.redactKeys.has('raw-content') &&
    typeof value !== 'number'
  ) {
    record(state, path, 'raw-content', 'raw-content-key', 'redacted')
    return marker('raw-content-key')
  }
  return inGroup(state, group, () => walk(value, path, depth + 1, state))
}

function walk(value: unknown, path: string, depth: number, state: WalkState): unknown {
  if (isPersonal(value, state.personal)) {
    record(state, path, 'personal-data', 'personal-data-key', 'redacted')
    return marker('personal-data-key')
  }
  if (typeof value === 'string') return redactStringAt(value, path, state)
  if (value === null || typeof value !== 'object') return value
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    record(state, path, 'media', 'binary', 'redacted')
    return marker('binary')
  }
  if (value instanceof Date) return value
  if (depth > MAX_DEPTH) {
    record(state, path, 'raw-content', 'depth-limit', 'truncated')
    return marker('depth-limit')
  }
  if (state.seen.has(value)) {
    record(state, path, 'raw-content', 'circular', 'redacted')
    return marker('circular')
  }
  state.seen.add(value)
  try {
    if (Array.isArray(value)) {
      return value.map((item, index) => walk(item, pointer(path, index), depth + 1, state))
    }
    const out: Record<string, unknown> = {}
    let renamed = 0
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      let outKey = key
      const keyCredential = credentialIn(key, state.known)
      // A personal-data value used AS a key (an email or card number mapping
      // to something) is just as reachable as one in a value — walk() only
      // ever inspects keys for a credential shape, so `{'alice@x.com': 3}`
      // passed through unchanged with verdict SAFE.
      const keyPersonalData = keyCredential ? undefined : detectPersonalData(key)[0]
      if (keyCredential) {
        renamed += 1
        outKey = `${marker(keyCredential)}#${renamed}`
        record(state, pointer(path, outKey), 'credential', keyCredential, 'redacted')
      } else if (keyPersonalData) {
        renamed += 1
        outKey = `${marker(keyPersonalData)}#${renamed}`
        record(state, pointer(path, outKey), 'personal-data', keyPersonalData, 'redacted')
      } else if (keyInGroup(key, state.personal) !== key) {
        renamed += 1
        outKey = `${keyInGroup(key, state.personal)}#${renamed}`
        record(state, pointer(path, outKey), 'personal-data', 'personal-data-key', 'redacted')
      }
      out[outKey] = redactKeyed(key, item, pointer(path, outKey), depth, state)
    }
    return out
  } finally {
    state.seen.delete(value)
  }
}

/** An empty report to accumulate `redactText` calls into. */
export function emptyRedactionReport(profile: RedactionProfile = 'default'): RedactionReport {
  return {
    version: REDACTION_VERSION,
    profile,
    redactionCount: 0,
    byDetector: {},
    truncatedCount: 0,
    findings: [],
  }
}

function newState(options: RedactOptions, report?: RedactionReport): WalkState {
  const profile = options.profile ?? 'default'
  const rules = PROFILE_RULES[profile]
  if (!rules) throw new Error(`unknown redaction profile: ${String(profile)}`)
  const requested = options.maxStringBytes
  const maxStringBytes =
    typeof requested === 'number' && Number.isFinite(requested) && requested >= 0
      ? Math.min(Math.floor(requested), rules.maxStringBytes)
      : rules.maxStringBytes
  return {
    rules,
    maxStringBytes,
    known: knownValues(options.knownSecrets),
    report: report ?? emptyRedactionReport(profile),
    personal: undefined,
    seen: new WeakSet(),
  }
}

/**
 * Return a redacted deep copy of `value` and a report of what changed. Pure:
 * the input is not mutated. Never throws on the value's shape; cycles, binary
 * data and nesting past 64 levels are replaced with markers.
 */
export function redact<T>(
  value: T,
  options: RedactOptions = {},
): { value: T; report: RedactionReport } {
  const state = newState(options, options.report)
  const out = walk(value, '', 0, state) as T
  return { value: out, report: state.report }
}

/**
 * Redact one free-text string with the value detectors (no field name is
 * known). Pass `report` to accumulate counts across calls.
 */
export function redactText(text: string, options: RedactOptions = {}): string {
  const state = newState(options, options.report)
  return redactStringAt(text, '', state)
}

// ── Share-safety assessment ──────────────────────────────────────────────

interface ScanState {
  profile: RedactionProfile
  rules: ProfileRules
  known: KnownValues
  findings: Map<string, ShareSafetyFinding>
  unreadable: string[]
  personal: PersonalGroup
  seen: WeakSet<object>
}

function flag(state: ScanState, path: string, category: SafetyCategory, detector: string): void {
  const severity = state.rules.severity[category]
  if (!severity) return
  const id = `${category}\u0000${detector}`
  const existing = state.findings.get(id)
  if (existing) {
    existing.count += 1
    if (existing.paths.length < 5) existing.paths.push(path)
    return
  }
  state.findings.set(id, { category, detector, severity, count: 1, paths: [path] })
}

function scanString(text: string, path: string, state: ScanState): void {
  if (isPlaceholder(text)) return
  const dataUri = matchDataUri(text)
  if (dataUri) {
    scanDataUri(dataUri, path, state)
    return
  }
  const credential = credentialIn(text, state.known)
  if (credential) {
    flag(state, path, 'credential', credential)
    return
  }
  for (const detector of detectPersonalData(text)) flag(state, path, 'personal-data', detector)
}

function scanDataUri(
  dataUri: { mime: string; payload: string },
  path: string,
  state: ScanState,
): void {
  if (READABLE_IMAGE_MIME.test(dataUri.mime)) {
    flag(state, path, 'media', 'media')
    return
  }
  if (DECODABLE_TEXT_MIME.test(dataUri.mime)) {
    const decoded = decodeDataUriPayload(dataUri.payload)
    if (decoded === undefined) {
      state.unreadable.push(`${path || '/'}: data URI payload is not valid base64`)
      return
    }
    if (dataUri.mime === 'application/json') {
      try {
        scan(JSON.parse(decoded), path, 0, state)
        return
      } catch {
        // Not actually valid JSON despite the mime type — fall through to plain text.
      }
    }
    scanString(decoded, path, state)
    return
  }
  // audio/video/octet-stream/etc: bytes no text detector can read. A warning
  // under `default` (matches the existing image rule); under `share` and
  // `strict` — the profiles that actually gate whether something may be sent
  // off the machine — treat it as unreadable so the verdict is UNKNOWN
  // instead of silently allowing it through.
  if (state.profile === 'default') {
    flag(state, path, 'media', 'media')
  } else {
    state.unreadable.push(`${path || '/'}: ${dataUri.mime} data URI cannot be read`)
  }
}

function scanKeyed(
  key: string,
  value: unknown,
  path: string,
  depth: number,
  state: ScanState,
): void {
  if (value === null || value === undefined || typeof value === 'boolean') return
  if (typeof value === 'string' && isPlaceholder(value)) return
  if (isSchemaType(key, value, state)) return
  if (countsTokens(key, value)) {
    scan(value, path, depth + 1, state)
    return
  }
  const category = classifyKey(key)
  if (
    (category === 'credential' && typeof value !== 'number') ||
    (state.rules.redactKeys.has('identifier') && holdsTokens(key, value))
  ) {
    flag(state, path, 'credential', 'credential-key')
    return
  }
  // An email field is flagged in every profile; phone, IP and address fields from `share` up.
  const kind = classifyKeyName(key)
  if (kind === 'email' && (typeof value === 'string' || typeof value === 'number')) {
    flag(state, path, 'personal-data', 'personal-data-key')
    return
  }
  const group = groupUnder(kind, state)
  if (group === 'share-personal') {
    inGroup(state, group, () => scan(value, path, depth + 1, state))
    return
  }
  if (category === 'identifier') {
    const flagId = (id: unknown, at: string) => {
      if (typeof id !== 'number' && (typeof id !== 'string' || isPlaceholder(id))) return
      if (isPersonal(id, group)) return
      flag(state, at, 'identifier', 'identifier-key')
    }
    if (Array.isArray(value)) {
      value.forEach((id, index) => {
        flagId(id, pointer(path, index))
      })
    } else flagId(value, path)
  }
  if (category === 'raw-content' && typeof value !== 'number')
    flag(state, path, 'raw-content', 'raw-content-key')
  inGroup(state, group, () => scan(value, path, depth + 1, state))
}

function scan(value: unknown, path: string, depth: number, state: ScanState): void {
  if (isPersonal(value, state.personal)) {
    flag(state, path, 'personal-data', 'personal-data-key')
    return
  }
  if (typeof value === 'string') {
    scanString(value, path, state)
    return
  }
  if (value === null || typeof value !== 'object') return
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    state.unreadable.push(`${path || '/'}: binary data`)
    return
  }
  if (value instanceof Date) return
  if (depth > MAX_DEPTH) {
    state.unreadable.push(`${path || '/'}: nested deeper than ${MAX_DEPTH} levels`)
    return
  }
  if (state.seen.has(value)) {
    state.unreadable.push(`${path || '/'}: circular reference`)
    return
  }
  state.seen.add(value)
  try {
    if (Array.isArray(value)) {
      for (const [index, item] of value.entries())
        scan(item, pointer(path, index), depth + 1, state)
      return
    }
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      // A credential or personal-data value used as a key must not reach the
      // finding paths.
      const keyCredential = credentialIn(key, state.known)
      const keyPersonalData = keyCredential ? undefined : detectPersonalData(key)[0]
      const keyDetector = keyCredential ?? keyPersonalData
      const shown = keyInGroup(key, state.personal)
      const segment = keyDetector ? marker(keyDetector) : shown
      if (keyCredential) flag(state, pointer(path, segment), 'credential', keyCredential)
      else if (keyPersonalData)
        flag(state, pointer(path, segment), 'personal-data', keyPersonalData)
      else if (shown !== key)
        flag(state, pointer(path, segment), 'personal-data', 'personal-data-key')
      scanKeyed(key, item, pointer(path, segment), depth, state)
    }
  } finally {
    state.seen.delete(value)
  }
}

/**
 * Read `value` without changing it and say whether it is safe to share under
 * `profile`. UNKNOWN when any part could not be read; UNSAFE when any
 * error-severity finding remains; SAFE_WITH_WARNINGS when only warnings
 * remain (raw content, embedded media, identifiers under `share`).
 */
export function assessShareSafety(value: unknown, options: AssessOptions = {}): ShareSafetyVerdict {
  const profile = options.profile ?? 'default'
  const rules = PROFILE_RULES[profile]
  if (!rules) throw new Error(`unknown redaction profile: ${String(profile)}`)
  const state: ScanState = {
    profile,
    rules,
    known: knownValues(options.knownSecrets),
    findings: new Map(),
    unreadable: [],
    personal: undefined,
    seen: new WeakSet(),
  }
  scan(value, '', 0, state)
  return verdictFrom(profile, [...state.findings.values()], state.unreadable)
}

/**
 * One verdict over several parts (files in a directory, spans in a bundle).
 * Callers prefix each part's paths with its source before combining.
 */
export function combineVerdicts(
  profile: RedactionProfile,
  verdicts: readonly ShareSafetyVerdict[],
  unreadable: readonly string[] = [],
): ShareSafetyVerdict {
  const findings = new Map<string, ShareSafetyFinding>()
  for (const verdict of verdicts) {
    for (const finding of verdict.findings) {
      const id = `${finding.category}\u0000${finding.detector}`
      const existing = findings.get(id)
      if (!existing) {
        findings.set(id, { ...finding, paths: [...finding.paths] })
        continue
      }
      existing.count += finding.count
      for (const path of finding.paths) if (existing.paths.length < 5) existing.paths.push(path)
    }
  }
  return verdictFrom(
    profile,
    [...findings.values()],
    [...verdicts.flatMap((verdict) => verdict.unreadable), ...unreadable],
  )
}

function verdictFrom(
  profile: RedactionProfile,
  findings: readonly ShareSafetyFinding[],
  unreadable: readonly string[],
): ShareSafetyVerdict {
  const status: ShareSafetyStatus =
    unreadable.length > 0
      ? 'UNKNOWN'
      : findings.some((finding) => finding.severity === 'error')
        ? 'UNSAFE'
        : findings.length > 0
          ? 'SAFE_WITH_WARNINGS'
          : 'SAFE'
  return { status, profile, findings: [...findings], unreadable: [...unreadable] }
}

/** Whether a verdict allows sharing: SAFE or SAFE_WITH_WARNINGS. UNSAFE and UNKNOWN refuse. */
export function shareAllowed(verdict: ShareSafetyVerdict): boolean {
  return verdict.status === 'SAFE' || verdict.status === 'SAFE_WITH_WARNINGS'
}

/**
 * Redact `value` under `profile`, then assess the redacted output. The
 * verdict describes what would actually be shared: a detector that failed to
 * remove something shows up as UNSAFE here.
 */
export function redactForShare<T>(
  value: T,
  options: RedactOptions = {},
): { value: T; report: RedactionReport; verdict: ShareSafetyVerdict } {
  const redacted = redact(value, options)
  const verdict = assessShareSafety(redacted.value, {
    profile: options.profile,
    knownSecrets: options.knownSecrets,
  })
  return { value: redacted.value, report: redacted.report, verdict }
}

// ── Pages meant to be shared ─────────────────────────────────────────────

export interface PageRedactOptions extends Pick<RedactOptions, 'knownSecrets' | 'maxStringBytes'> {
  /** Paths under the roots of these count as local, as do those under the home and working
   *  directories, and under the usual roots such as `/home`, `/workspace` and a Windows drive. */
  directories?: readonly string[]
  /** Names the document gives its own parts, such as its actors. One that happens to be the name
   *  of this host or its user stays. */
  keep?: readonly string[]
  /** Objects inside `value` whose keys are names somebody chose, such as scores by judge. Such a
   *  key is cleaned like any text and never read as the name of a field. */
  named?: readonly object[]
}

/**
 * `redactForShare` under `share`, for what a page or an export shows to other people. It also
 * removes what tells of the machine: local paths, terminal control codes, and the names of this
 * host and its user. Rules by field name also see inside text that holds JSON. A text that hides
 * a private value behind escapes is shown with the escapes read. Takes one string or a whole
 * document; one call gives one path the same number everywhere.
 *
 * It hides whatever `redact` hides under `share`, except by the names in `named` and for the place
 * of a piece under `token`. Each text therefore meets the value detectors as it was written, before
 * anything else changes it: a marker inside a private value would keep the rest from being found.
 *
 * `hiddenTexts` counts the texts of which nothing but a marker is left, because a credential stood
 * somewhere in them. What a field name hides is not counted.
 */
export function redactForPage<T>(
  value: T,
  options: PageRedactOptions = {},
): { value: T; verdict: ShareSafetyVerdict; hiddenTexts: number } {
  const { directories = [], keep = [], named = [], knownSecrets = [], maxStringBytes } = options
  const { home, users, hosts } = thisMachine()
  const kept = new Set(keep.map((name) => name.toLowerCase()))
  const others = (names: string[]) => names.filter((name) => !kept.has(name.toLowerCase()))
  const cwd = globalThis.process?.cwd?.() ?? ''
  const values = privateValues({ profile: 'share', knownSecrets, maxStringBytes })
  const clean = pageText(
    values,
    localPaths([home, cwd, ...directories]),
    machineNames(others(users), others(hosts)),
  )
  const { opened, close } = openForPage(value, values, clean, new Set(named))
  // The home directory is a secret only here: cut out of a path any earlier, it would leave the
  // rest of that path standing.
  const shared = redactForShare(opened, {
    profile: 'share',
    knownSecrets: [...knownSecrets, ...(home.length > 3 ? [home] : [])],
    maxStringBytes,
  })
  const page = close(shared.value)
  return { value: page.value as T, verdict: shared.verdict, hiddenTexts: page.hiddenTexts }
}

/** What `redact` does to one text, any number of times: a text cut to the limit is not cut again. */
function privateValues(options: RedactOptions): (text: string) => string {
  const state: WalkState = { ...newState(options), hidesFields: true }
  const limit = state.maxStringBytes
  // Room for the note that says how much was cut.
  const cutting = { ...state, maxStringBytes: Math.max(0, limit - 64) }
  const whole = { ...state, maxStringBytes: Number.POSITIVE_INFINITY }
  return (text) => {
    const long = text.length > limit / 4 && Buffer.byteLength(text) > limit
    return redactStringAt(text, '', long ? cutting : whole)
  }
}

/** Names many machines share. They tell nothing of whose machine it is. */
const COMMON_NAMES = new Set(
  (
    'admin administrator agent app build builder ci debian desktop dev docker guest home host ' +
    'laptop local localhost mac mac-mini macbook macbook-air macbook-pro nobody node root runner ' +
    'sandbox server test ubuntu user vscode worker workspace'
  ).split(' '),
)

/** Resolved on use, so a bundle that never draws a page needs no `node:os`. */
function thisMachine(): { home: string; users: string[]; hosts: string[] } {
  const os = globalThis.process?.getBuiltinModule?.('node:os') as
    | typeof import('node:os')
    | undefined
  const read = (of: () => string | undefined) => {
    try {
      return of() ?? ''
    } catch {
      // A user without an entry in the password file has no name to read.
      return ''
    }
  }
  const telling = (names: string[]) =>
    [...new Set(names)].filter(
      (name) => /\D/.test(name) && name.length > 2 && !COMMON_NAMES.has(name.toLowerCase()),
    )
  const home = read(() => os?.homedir())
  const host = read(() => os?.hostname())
  return {
    home,
    users: telling([read(() => os?.userInfo().username), home.split(/[\\/]/).at(-1) ?? '']),
    // The full name first: its first part alone would leave the domain behind.
    hosts: telling([host, host.split('.')[0]!]),
  }
}

/**
 * This machine's names as `[local name]`. A user, and a host whose name is an ordinary word, may
 * be called `claude` or `max`, so such a name goes only where it stands for an account or a
 * machine: `max@host`, `max/app`, `user: max`. A host name with a digit, a dash or a dot goes
 * wherever it stands.
 */
function machineNames(
  users: readonly string[],
  hosts: readonly string[],
): (text: string) => string {
  const oneOf = (names: readonly string[]) =>
    `(?:${names.map((name) => name.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')).join('|')})`
  // A whole word, so `max-width` and `claude-opus-5-6` are other words.
  const word = (names: readonly string[]) =>
    String.raw`(?<![\p{L}\p{N}_-])${oneOf(names)}(?![\p{L}\p{N}_-])`
  const after = (words: string) =>
    String.raw`(?<=(?<![\p{L}\p{N}])(?:${words})["'\x60]?[ \t]{0,3}[:=]?[ \t]{0,3}["'\x60]?)`
  // As a tool writes the path of a home directory in one name: `-Users-max-app`.
  const dashed = users.map((name) => name.replace(/[^\p{L}\p{N}]/gu, '-'))
  const telling = hosts.filter((name) => /[\d.-]/.test(name))
  const plain = hosts.filter((name) => !/[\d.-]/.test(name))
  const rules = [
    ...(telling.length > 0 ? [String.raw`(?<![\p{L}\p{N}])${oneOf(telling)}(?![\p{L}\p{N}])`] : []),
    ...(plain.length > 0
      ? [
          String.raw`(?<=@|:\/\/)${word(plain)}`,
          String.raw`${word(plain)}(?=:[~\/])`,
          after('host(?:[ _-]?name)?|machine|server|computer') + word(plain),
        ]
      : []),
    ...(users.length > 0
      ? [
          String.raw`(?<=[@~\/]|uid=\d{1,10}\()${word(users)}`,
          String.raw`${word(users)}(?=[@\/])`,
          after('user(?:[ ._-]?name)?|login|logname|logged in as|account|owner') + word(users),
          String.raw`(?<=whoami[^\p{L}\p{N}]{1,8})${word(users)}`,
          String.raw`(?<=-(?:Users|home)-)${oneOf(dashed)}(?![\p{L}\p{N}])`,
        ]
      : []),
  ]
  if (rules.length === 0) return (text) => text
  const pattern = new RegExp(rules.join('|'), 'giu')
  return (text) => text.replace(pattern, '[local name]')
}

/** Key of the stand-in for a text that holds JSON. */
const OPENED = '\u0000json'
/** Start of the stand-in for a key that is shown changed, or must meet no rule by field name. */
const RENAMED = '\u0000key '

type KeyKind = ReturnType<typeof classifyKeyName>
/** Strictest first, with a field name that stands for the kind in a stand-in key. */
const KIND_NAMES: ReadonlyArray<[NonNullable<KeyKind>, string]> = [
  ['credential', 'password'],
  ['share-personal', 'phone'],
  ['email', 'email'],
  ['identifier', 'user_id'],
]

/** The kind of a field by its name as written and as shown, whichever is stricter. */
function kindOf(name: string, cleaned: string): KeyKind {
  // `[REDACTED:email]` in the place of an address names no email field.
  const shown = cleaned.replace(/\[REDACTED:[\w-]+\]/g, '')
  const kinds = [classifyKeyName(name), classifyKeyName(shown)]
  return KIND_NAMES.find(([kind]) => kinds.includes(kind))?.[0]
}

/**
 * A copy with every text cleaned, in which the parsed form stands for a text that is itself a JSON
 * object or array, so that rules by field name see inside it. `close` writes those texts again and
 * gives renamed keys their names.
 */
function openForPage(
  value: unknown,
  values: (text: string) => string,
  clean: (text: string) => string,
  named: ReadonlySet<unknown>,
): { opened: unknown; close: (redacted: unknown) => { value: unknown; hiddenTexts: number } } {
  let hiddenTexts = 0
  /** Counts a text that is lost whole. One that was personal data and no more lost nothing else. */
  const counted = (text: string, shown: string) => {
    const lost = !isPlaceholder(text) && isPlaceholder(shown)
    if (lost && !PERSONAL_DATA_DETECTORS.some(({ id }) => shown === marker(id))) hiddenTexts += 1
    return shown
  }
  const originals: Array<{ text: string; compact: string }> = []
  const renamed: string[] = []
  const ancestors = new Set<unknown>()
  const rename = (shown: string, kind?: KeyKind) => {
    const name = KIND_NAMES.find(([other]) => other === kind)?.[1] ?? ''
    return `${RENAMED}${renamed.push(shown) - 1} ${name}`
  }
  // `shut` leaves a text that holds JSON as one text. The rules by field name hide texts, and a
  // text opened under a personal key would be an object to them.
  const open = (item: unknown, depth: number, shut = false, around?: PersonalGroup): unknown => {
    if (typeof item === 'string') {
      const parsed = shut ? undefined : jsonWithout(values, item)
      if (parsed === undefined) return counted(item, clean(item))
      originals.push(parsed)
      const opened = open(parsed.value, depth + 1, false, around)
      return { [OPENED]: originals.length - 1, parsed: opened }
    }
    if (!isContainer(item)) return item
    if (ancestors.has(item)) return marker('circular')
    if (depth > MAX_DEPTH) return marker('depth-limit')
    ancestors.add(item)
    const copy = Array.isArray(item)
      ? item.map((child) => open(child, depth + 1, shut, around))
      : Object.fromEntries(
          Object.entries(item).map(([name, child]) =>
            named.has(item)
              ? [rename(clean(name)), open(child, depth + 1, false, around)]
              : field(name, child, depth + 1, shut, around),
          ),
        )
    ancestors.delete(item)
    return copy
  }
  const field = (
    name: string,
    child: unknown,
    depth: number,
    shut: boolean,
    around: PersonalGroup,
  ): [string, unknown] => {
    const cleaned = clean(name)
    const inside = typeof child === 'string' ? jsonIn(child)?.value : child
    if (holdsPlace(name, inside) || countsTokens(name, inside ?? child))
      return [rename(cleaned), open(child, depth, true)]
    const tokens = holdsTokens(name, inside)
    const kind = tokens ? 'credential' : kindOf(name, cleaned)
    // A key that starts like a stand-in gets one, so that no input can forge it. Whether the key is
    // private shows only before it is cleaned: `ann@[local name]` is no address.
    const key =
      cleaned === name && !tokens && !name.startsWith('\u0000')
        ? name
        : rename(keyInGroup(name, around) === name ? cleaned : marker('personal-data-key'), kind)
    const group = groupUnder(kind, { rules: PROFILE_RULES.share, personal: around })
    if (kind === undefined) return [key, open(child, depth, shut, group)]
    if (kind === 'credential') {
      // The name hides all of it, so no text in it is lost to anything else.
      const before = hiddenTexts
      const opened = open(child, depth, true, group)
      hiddenTexts = before
      return [key, opened]
    }
    if (kind === 'identifier' && Array.isArray(child)) {
      return [key, child.map((id) => open(id, depth + 1, shut || typeof id === 'string', group))]
    }
    const walked = kind === 'identifier' && isContainer(child)
    return [key, open(child, depth, shut || !walked, group)]
  }
  const written = (item: unknown): unknown => {
    if (!isContainer(item)) return item
    if (Array.isArray(item)) return item.map(written)
    if (Object.hasOwn(item, OPENED)) {
      const { parsed, [OPENED]: index } = item as Record<string, unknown>
      const { text, compact } = originals[index as number]!
      const now = JSON.stringify(written(parsed))
      // Nothing was lost, so the text stays as written, unless its strings have escapes that JSON
      // does not need or it names a key twice: those are not in the parsed form.
      if (now === compact) return withoutSpaces(text) === compact ? text : compact
      return counted(
        text,
        values(text.includes('\n') ? JSON.stringify(JSON.parse(now), null, 2) : now),
      )
    }
    const used = new Set<string>()
    const next = new Map<string, number>()
    return Object.fromEntries(
      Object.entries(item).map(([key, child]) => {
        const index = key.startsWith(RENAMED) ? Number.parseInt(key.slice(RENAMED.length), 10) : -1
        const name = renamed[index] ?? key
        // Two names may read alike without their private parts, and stay two.
        let shown = name
        while (used.has(shown)) {
          const n = next.get(name) ?? 2
          next.set(name, n + 1)
          shown = `${name} (${n})`
        }
        used.add(shown)
        return [shown, written(child)]
      }),
    )
  }
  const opened = open(value, 0)
  return { opened, close: (redacted) => ({ value: written(redacted), hiddenTexts }) }
}

interface JsonText {
  value: unknown
  text: string
  compact: string
}

/** The JSON a text holds once it is free of private values, if it still holds any. */
function jsonWithout(values: (text: string) => string, text: string): JsonText | undefined {
  if (!/^\s*[[{]/.test(text)) return undefined
  const safe = values(text)
  // A number that became a marker is no JSON until it stands in quotes.
  return (
    jsonIn(safe) ??
    (safe === text
      ? undefined
      : jsonIn(safe.replace(/(?<=[:,[]\s{0,20})\[REDACTED:[\w-]+\](?=\s*[,}\]])/g, '"$&"')))
  )
}

/** JSON without the spaces between its parts. */
function withoutSpaces(json: string): string {
  return json.replace(/("(?:\\.|[^"\\])*")|\s+/g, '$1')
}

/** `redact` has its own answer for bytes and dates. */
function isContainer(item: unknown): item is object {
  return (
    item !== null &&
    typeof item === 'object' &&
    !(item instanceof Date || ArrayBuffer.isView(item) || item instanceof ArrayBuffer)
  )
}

function jsonIn(text: string): JsonText | undefined {
  if (!/^\s*[[{]/.test(text)) return undefined
  try {
    const value: unknown = JSON.parse(text)
    return { value, text, compact: JSON.stringify(value) }
  } catch {
    // Not JSON after all, or nested too deep to write again: it is read as text.
    return undefined
  }
}

const PLACE_KEYS = new Set('x y z q r row col column'.split(' '))

/**
 * `token: { x: 3, y: 4 }` is the place of a piece on a board, not a credential. Only the bare name
 * gets this, since `access_token` and `GITHUB_TOKEN` are logins, and only with the names of
 * coordinates, since a key can itself be private: `{ 'ann@example.com': 1 }`.
 */
function holdsPlace(name: string, value: unknown): boolean {
  return (
    name === 'token' &&
    isContainer(value) &&
    !Array.isArray(value) &&
    Object.entries(value).every(([key, item]) => typeof item === 'number' && PLACE_KEYS.has(key))
  )
}

function keyDetector(kind: KeyKind): string {
  return kind === 'credential' || kind === 'identifier' ? `${kind}-key` : 'personal-data-key'
}

/** Where machines usually keep people's and customers' files. */
const LOCAL_ROOTS =
  'Users home root workspace workspaces tmp private var opt srv mnt media data Volumes'.split(' ')

/**
 * Local paths in a text. One right after a letter or a `/` belongs to a longer route, so it stays,
 * and so does the path of a web address. Any other absolute path stays too, since nothing tells it
 * from a route such as `/api/users`.
 */
function localPaths(directories: readonly string[]): RegExp {
  const roots = new Set([
    ...LOCAL_ROOTS,
    ...directories.flatMap((dir) => (dir.startsWith('/') ? dir.split('/')[1] || [] : [])),
  ])
  const names = [...roots].map((name) => name.replace(/[^\w-]/g, '\\$&')).join('|')
  const root = String.raw`\/(?:${names})(?=\/)`
  // A marker for a private value inside a path belongs to the path.
  const rest = String.raw`(?:\\ |\[(?:REDACTED|ID):[^\]\n]{1,80}\]|[^\s"'\x60<>|;,)\]}])`
  // What may stand right before a path besides a space or a mark: an escaped line break, the
  // remains of a colour code that lost its first character.
  const before = String.raw`\\[nrt]|\[[\d;]{1,12}m`
  // `file://localhost/…`, `vscode://file/…` and the like name a file; web addresses do not.
  const scheme = String.raw`(?<!\w)(?!(?:https?|wss?|ftps?):)[A-Za-z][\w+.-]{0,30}:\/\/[^\s"'\x60<>]{0,200}`
  // `f:\mathbb{R}` and `f:\Omega \to Y` are formulas, not drives.
  const arrow = String.raw`\\{1,2}(?:to|rightarrow|mapsto|times)(?:\s|\\{1,2}[A-Za-z]+\{|$)`
  const formula = String.raw`[A-Za-z]:\\{1,2}(?:math(?:bb|cal|rm|bf|frak|scr|sf|it)(?![A-Za-z])|[A-Za-z]+(?:\{|\s?${arrow}))`
  // Nor is `Q:\nWhat is it`: a line break or a tab, when no folder or file name follows.
  const more = String.raw`\\(?![nrt](?:[A-Z\\]|$))|\/|\.\w`
  const lineBreak = String.raw`[A-Za-z]:\\{1,2}[nrt](?:[\s\\"'\x60-]|$|(?![^\s"'\x60?*]{0,200}(?:${more})))`
  return new RegExp(
    [
      // Quoted, as in most system errors: up to the closing quote, spaces included.
      String.raw`(?<=(["'\x60]))${root}[^\n]*?(?=\1)`,
      // Bare: up to a space or closing mark, also after a flag such as `-I` without a space.
      String.raw`(?=${root})(?<=^|[^\w./-]|${before}|(?:^|\s)-[A-Za-z]|${scheme})${root}${rest}*`,
      String.raw`(?<=^|\W|${before})(?!${formula}|${lineBreak})[A-Za-z]:(?:\\{1,2}|\/(?!\/))${rest}+`,
      // `~/x` and `~name/x`, but not `~3/4` or `~100/s`.
      String.raw`(?<![\w/~])~(?:[A-Za-z][\w.-]+)?\/${rest}+`,
    ].join('|'),
    'g',
  )
}

/** Terminal control codes: titles and links, colours and cursor moves, and the short ones. */
const TERMINAL_CODES = new RegExp(
  [
    String.raw`\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)`,
    String.raw`(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]`,
    String.raw`\x1b[ -/]*[0-~]`,
  ].join('|'),
  'g',
)
/** Stands where a control code was, so that a path right after one still starts there. */
const GAP = '\ufdd0'

/** A quoted field name in any text: JSON Lines, a fenced block, a log line, JSON cut short. It may
 *  be a path, and the last part of it then says what the field holds. */
const JSON_KEY = /(["'])([\w ./-]{1,200})\1\s*:\s*/g
/** `password: Hunter2` and `PASSWORD="Hunter 2"`, also with the doubled quotes of CSV. The value
 *  mixes letters and digits, so `password: string` stays. */
const PASSWORD_TEXT =
  /((?:password|passwd|passphrase)s?["'`]{0,2}\s{0,3}[:=]\s{0,3})(?:(["'`]{1,2})(?=[^"'`\n]{0,200}\d)(?=[^"'`\n]{0,200}[A-Za-z])[^"'`\n]{6,200}(?=\2)|(?=[^\s"'`,;<>]{0,200}\d)(?=[^\s"'`,;<>]{0,200}[A-Za-z])[^\s"'`,;<>]{6,})/gi

/** The rule `openForPage` applies to a field, for fields that are still text. */
function redactTextFields(text: string): string {
  let shown = ''
  let from = 0
  let countsUntil = 0
  for (const match of text.matchAll(JSON_KEY)) {
    const name = match[2]!
    const start = match.index! + match[0].length
    if (start <= from) continue
    const byName = classifyKeyName(name)
    // Token counts mostly end here, and are read once to know them from tokens.
    const opens = text[start] === '{' || text[start] === '['
    const counted = byName === undefined && opens && /tokens\W*$/i.test(name)
    if (counted && start < countsUntil) continue
    const kind = counted ? 'credential' : byName
    if (kind === undefined || kind === 'raw-content') continue
    // `redact` reads an object under an identifier key like any other.
    if (kind === 'identifier' && text[start] === '{') continue
    const end = endOfJsonValue(text, start)
    const value = text.slice(start, end)
    // No number is a credential.
    if (value === '' || (kind === 'credential' && /^[-\d]/.test(value))) continue
    if (isPlaceholder(value.replace(/^["']|["']$/g, ''))) continue
    const inside = jsonIn(value)?.value
    if (holdsPlace(name, inside)) continue
    if (countsTokens(name, inside ?? value.replace(/^["']|["']$/g, ''))) continue
    if (counted && inside !== undefined && !holdsTokens(name, inside)) {
      countsUntil = end
      continue
    }
    let hidden = JSON.stringify(marker(keyDetector(kind)))
    if (kind === 'email' && inside !== undefined) {
      // Only its texts go. JSON cut short cannot be read that way, so it goes whole.
      hidden = JSON.stringify(redact({ email: inside }, { profile: 'share' }).value.email)
      if (hidden === JSON.stringify(inside)) continue
    }
    shown += text.slice(from, start) + hidden
    from = end
  }
  return (shown + text.slice(from)).replace(
    PASSWORD_TEXT,
    (_whole, before: string, quote = '') => before + quote + marker('credential-key'),
  )
}

/**
 * Where the JSON value at `start` ends, or `start` when none is there. A text cut short ends with
 * its line, and an object or list cut short with everything after it.
 */
function endOfJsonValue(text: string, start: number): number {
  const string = /(["'])(?:\\.|(?!\1)[^\\\n])*\1?/y
  const number = /-?\d[\d.eE+-]*/y
  for (const simple of [string, number]) {
    simple.lastIndex = start
    if (simple.test(text)) return simple.lastIndex
  }
  if (text[start] !== '{' && text[start] !== '[') return start
  let depth = 0
  for (let at = start; at < text.length; at++) {
    const mark = text[at]!
    if (mark === '"' || mark === "'") {
      string.lastIndex = at
      if (string.test(text)) at = string.lastIndex - 1
    } else if (mark === '{' || mark === '[') depth += 1
    else if (mark === '}' || mark === ']') {
      depth -= 1
      if (depth === 0) return at + 1
    }
  }
  return text.length
}

const ESCAPED =
  /\\u\{([\da-f]{1,6})\}|\\u([\da-f]{4})|\\x([\da-f]{2})|&#x([\da-f]{1,6});|%([0-7][\da-f])|\\([0-3][0-7]{2})|&#(\d{1,7});|\\(?!(?:to|times|rightarrow)(?![a-z]))([\\/"'abefnrtv])/gi
const LETTERS: Readonly<Record<string, string>> = {
  a: '\u0007',
  b: '\b',
  e: '\u001b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
}

/**
 * One layer of escapes read. An escaped space stays, or it would end the path it is in, and so do
 * the arrows of a formula, which would no longer look like one.
 */
function unescaped(text: string): string {
  return text.replace(ESCAPED, (sequence: string, ...found: Array<string | undefined>) => {
    const [braced, unicode, byte, entity, percent, octal, decimal, letter] = found
    if (letter !== undefined) return LETTERS[letter.toLowerCase()] ?? letter
    const hex = braced ?? unicode ?? byte ?? entity ?? percent
    const code =
      hex !== undefined
        ? Number.parseInt(hex, 16)
        : octal !== undefined
          ? Number.parseInt(octal, 8)
          : Number(decimal)
    return code === 0x20 || code > 0x10ffff ? sequence : String.fromCodePoint(code)
  })
}

/** Texts are rarely escaped more than twice. The bound only keeps a hostile one from looping. */
const MAX_ESCAPES = 8

type TextRule = (text: string) => string

/** `rule` for a text with gaps, and once more without them, for what a code cuts in two. */
function acrossGaps(rule: TextRule): TextRule {
  return (text) => {
    const first = rule(text)
    if (!first.includes(GAP)) return first
    const whole = first.replaceAll(GAP, '')
    const cut = rule(whole)
    return cut === whole ? first : cut
  }
}

/** `rule` for a text and for what stands behind its escapes, one layer after the other. */
function behindEscapes(rule: TextRule): TextRule {
  return (text) => {
    let shown = rule(text)
    let read = shown
    for (let layer = 0; layer < MAX_ESCAPES; layer++) {
      const next = unescaped(read).replace(TERMINAL_CODES, GAP)
      if (next === read) break
      read = rule(next)
      // The text stays as it was written unless reading its escapes uncovered something.
      if (read !== next) shown = read
    }
    return shown
  }
}

/**
 * The rules for one text, private values first and on every layer, and the names of the machine
 * last: a name may stand inside a value, such as an address, that is only found whole. Each path
 * becomes `[local path N]`, one number per path, so two tasks named by path stay two tasks.
 */
function pageText(values: TextRule, paths: RegExp, withoutNames: TextRule): TextRule {
  const numbers = new Map<string, number>()
  const withoutPaths = (text: string) =>
    text.replace(paths, (found) => {
      const path = found.replaceAll(GAP, '')
      const number = numbers.get(path) ?? numbers.size + 1
      numbers.set(path, number)
      return `[local path ${number}]`
    })
  const first = behindEscapes(acrossGaps((text) => withoutPaths(redactTextFields(values(text)))))
  const last = behindEscapes(acrossGaps(withoutNames))
  // Most texts of a run, such as the names of its arms, stand in it many times.
  const done = new Map<string, string>()
  return (text) => {
    const before = done.get(text)
    if (before !== undefined) return before
    const gapped = text.replace(TERMINAL_CODES, GAP)
    const start = gapped === text ? text : values(text).replace(TERMINAL_CODES, GAP)
    const shown = last(first(start)).replaceAll(GAP, '')
    done.set(text, shown)
    return shown
  }
}
