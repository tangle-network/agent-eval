import type { SafetyCategory } from '../redact'

// ── Key classifier ───────────────────────────────────────────────────────

/**
 * Canonical snake_case form of a field name, so camelCase, kebab-case, dotted
 * and snake_case spellings match one list: `userPassword`, `user-password` and
 * `user.password` all become `user_password`.
 */
export function normalizeKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
}

/** Counts, limits and model vocabulary that contain the word "token" but are not credentials. */
const NON_CREDENTIAL_TOKEN_KEYS: ReadonlySet<string> = new Set([
  'tokens',
  'max_tokens',
  'min_tokens',
  'ls_max_tokens',
  'token_count',
  'token_limit',
  'token_budget',
  'input_tokens',
  'output_tokens',
  'total_tokens',
  'cached_tokens',
  'prompt_tokens',
  'completion_tokens',
  'reasoning_tokens',
  'bos_token',
  'eos_token',
  'pad_token',
  'unk_token',
  'sep_token',
  'cls_token',
  'mask_token',
  'stop_token',
  // Pagination cursors are opaque but not credentials.
  'page_token',
  'next_page_token',
  'prev_page_token',
  'next_token',
  'continuation_token',
  'cursor_token',
  'sync_token',
])

/** One of them or several: `api_key` stands for `api_keys` too. */
const CREDENTIAL_KEYS = [
  'authorization',
  'auth',
  'cookie',
  'api_key',
  'apikey',
  'api_token',
  'access_key',
  'secret_key',
  'private_key',
  'signing_key',
  'encryption_key',
  'master_key',
  'session_key',
  'client_secret',
  'secret',
  'password',
  'passwd',
  'passphrase',
  'credential',
  'bearer',
  'dsn',
  'database_url',
  'connection_string',
  'pat',
] as const

/** Email fields are personal data in every profile. */
const EMAIL_KEYS = ['email', 'email_address'] as const

/** Personal-data fields removed by the share and strict profiles. */
const SHARE_PERSONAL_KEYS = [
  'phone',
  'phone_number',
  'mobile',
  'ip',
  'ip_address',
  'remote_addr',
  'street_address',
  'postal_address',
  'home_address',
  'billing_address',
  'shipping_address',
  'mailing_address',
  'date_of_birth',
  'dob',
  'ssn',
] as const

/** Identifiers pseudonymized by the share and strict profiles. */
const IDENTIFIER_KEYS = [
  'user_id',
  'user_uuid',
  'account_id',
  'account_uuid',
  'customer_id',
  'tenant_id',
  'org_id',
  'organization_id',
  'organisation_id',
  'team_id',
  'enduser_id',
  'actor_id',
  'principal_id',
  'member_id',
  'session_id',
  'request_id',
  'correlation_id',
  'device_id',
  'installation_id',
] as const

/** Fields that carry prompts, model output, tool payloads or other free text. Removed by `strict`. */
const RAW_CONTENT_KEYS = [
  'prompt',
  'prompts',
  'system_prompt',
  'completion',
  'input',
  'output',
  'message',
  'messages',
  'content',
  'text',
  'thinking',
  'reasoning',
  'transcript',
  'context',
  'document',
  'documents',
  'chunk',
  'chunks',
  'retrieval',
  'query',
  'args',
  'arguments',
  'result',
  'body',
  'command',
  'full_command',
  'input_value',
  'output_value',
  'instructions',
  'system_instructions',
  'stdout',
  'stderr',
  'stacktrace',
  'status_description',
  'input_preview',
  'output_preview',
  'current_task',
  'user_input',
  'request_text',
] as const

/**
 * A key matches a list entry exactly or as a suffix (`openai_api_key`,
 * `db_password`, `tool_output`). Prefix compounds (`secret_name`,
 * `password_min_length`, `auth_type`, `content_type`) do not match: they name
 * or describe a value rather than hold it, and flagging them would make the
 * share verdict refuse ordinary traces. Value detectors still catch a
 * credential-shaped value under any key.
 */
function matchesKeyList(normalized: string, keys: readonly string[]): boolean {
  for (const key of keys) {
    if (normalized === key || normalized.endsWith(`_${key}`)) return true
  }
  return false
}

/**
 * Tokens somebody logs in with. More than one of them is a list of logins, never a count.
 * `x-ratelimit-reset-tokens` says when a limit ends, and a `preset` is no reset.
 */
const LOGIN_NAMES =
  'access|refresh|session|auth|bearer|api|(?<![a-z])id|github|(?<![a-z])gh|gitlab|slack|npm|csrf|xsrf|login|secret|(?<!p|limit[_-]?)reset|invite|bot'
const LOGIN_TOKENS = new RegExp(`(?:${LOGIN_NAMES})_?tokens$`)

/**
 * A `chatbot` or a `robot` may count its tokens as well as hold them, so there the value decides:
 * a text of digits is a count, and anything else in a text is not.
 */
const MAY_COUNT_TOKENS = '(?:chat|ro)[_-]?bot[_-]?tokens'
const COUNT = String.raw`(?:\d{1,15}|\d{1,3}(?:[,_ ]\d{3}){1,4})`
const COUNTING_KEY = new RegExp(`${MAY_COUNT_TOKENS}$`, 'i')
const COUNT_TEXT = new RegExp(`^${COUNT}$`)

export function mayCountTokens(key: string): boolean {
  return COUNTING_KEY.test(key)
}
export function isCountText(value: unknown): boolean {
  return typeof value === 'string' && COUNT_TEXT.test(value)
}

function isTokenCredentialKey(normalized: string): boolean {
  if (NON_CREDENTIAL_TOKEN_KEYS.has(normalized)) return false
  if (normalized === 'token') return true
  // access_token and accessTokens are credentials; max_tokens and input_tokens are counts.
  if (normalized.endsWith('tokens')) return LOGIN_TOKENS.test(normalized)
  return normalized.endsWith('token')
}

type KeyClass = 'credential' | 'email' | 'share-personal' | 'identifier' | 'raw-content'

/** Trace keys repeat on every span, so classifications are cached. */
const keyClassCache = new Map<string, KeyClass | null>()

export function classifyKeyName(key: string): KeyClass | undefined {
  const cached = keyClassCache.get(key)
  if (cached !== undefined) return cached ?? undefined
  const kind = classifyNormalizedKey(normalizeKey(key))
  if (keyClassCache.size >= 10_000) keyClassCache.clear()
  keyClassCache.set(key, kind ?? null)
  return kind
}

function classifyNormalizedKey(normalized: string): KeyClass | undefined {
  if (!normalized || NON_CREDENTIAL_TOKEN_KEYS.has(normalized)) return undefined
  if (isTokenCredentialKey(normalized)) return 'credential'
  if (matchesKeyList(normalized.replace(/s$/, ''), CREDENTIAL_KEYS)) return 'credential'
  if (matchesKeyList(normalized, EMAIL_KEYS)) return 'email'
  if (matchesKeyList(normalized, SHARE_PERSONAL_KEYS)) return 'share-personal'
  if (matchesKeyList(normalized, IDENTIFIER_KEYS)) return 'identifier'
  if (matchesKeyList(normalized, RAW_CONTENT_KEYS)) return 'raw-content'
  return undefined
}

const RENAMED_KEY = /^\[REDACTED:[\w-]+\](?:#\d+)?$/
/** `line1`, `address_line_2`: the name of a part, not a value. `LS1` could be a postcode. */
const NUMBERED_WORD = /^\p{Ll}\p{L}*(?:_\p{L}+)*[_-]?\d{1,2}$/u

/**
 * The key to show for one inside the object or list of a field of the kind `around`: the key
 * itself, or a marker when the key is private there. `requests_by_ip` holds its addresses as keys,
 * and an email field may hold its people that way. Give the outermost `share-personal` field's
 * kind, else the innermost field's, and the key as it was written: one that was already cleaned may
 * have lost what gives it away. A caller that shows several hidden keys numbers them.
 */
export function keyInGroup(key: string, around: KeyClass | undefined): string {
  if (around !== 'share-personal' && around !== 'email') return key
  const hidden =
    (around === 'share-personal' && /\p{N}/u.test(key) && !NUMBERED_WORD.test(key)) ||
    (around === 'email' && key.includes('@')) ||
    detectCredential(key) !== undefined ||
    detectPersonalData(key).length > 0
  return hidden && !RENAMED_KEY.test(key) ? '[REDACTED:personal-data-key]' : key
}

/**
 * The safety category a field name puts its value in, or undefined for an
 * ordinary field. Token counts and model limits (`inputTokens`, `max_tokens`,
 * `token_count`) and names such as `author` are not credentials.
 */
export function classifyKey(key: string): SafetyCategory | undefined {
  const kind = classifyKeyName(key)
  if (kind === undefined) return undefined
  if (kind === 'credential') return 'credential'
  if (kind === 'identifier') return 'identifier'
  if (kind === 'raw-content') return 'raw-content'
  return 'personal-data'
}

// ── Value detectors ──────────────────────────────────────────────────────

export interface ValueDetectorOptions {
  /** Conservative scanning treats untyped bare numbers as private; formatted preserves the core's existing policy. */
  numericPolicy?: 'formatted' | 'conservative'
}

export interface ValueDetector {
  readonly id: string
  readonly pattern: RegExp
  /**
   * Finds a secret by the text around it. One without this finds a key by its own shape, in exact
   * case and without capture groups, and then the release screen for rollouts uses it too.
   */
  readonly byContext?: true
  readonly requires?: string
  /** Part of every match and quick to look for: a text without it is not read any further. */
  readonly contains?: RegExp
  readonly substringPattern?: RegExp
  readonly conservativePattern?: RegExp
  readonly accept?: (match: string, options?: ValueDetectorOptions) => boolean
}

function mayMatch(text: string, { requires, contains }: ValueDetector): boolean {
  return (!requires || text.includes(requires)) && (!contains || contains.test(text))
}

/** A backslash and what it escapes, also in a JSON text inside another one. */
const ESCAPED = String.raw`\\(?:\\{6}|\\{2})["']|\\[^]`
const TEXT_OR_BRACKET = String.raw`(?<quote>\\{0,7}["'])(?<held>(?:(?!\k<quote>)(?:${ESCAPED}|[^\\]))*)\k<quote>(?<name>(?:\s|\\{1,7}[nrt])*:)?|(?<bracket>[[\]{}])`

/**
 * The texts in the list or object that opens at `start`, without the names of its fields. Those of
 * one plain list are one range, so that one marker stands for the list. Returns where it closes.
 */
function* textsIn(text: string, start: number): Generator<{ start: number; end: number }, number> {
  const tokens = new RegExp(TEXT_OR_BRACKET, 'gd')
  tokens.lastIndex = start
  let run: { start: number; end: number } | undefined
  let depth = 0
  let after = start
  for (let token = tokens.exec(text); token; token = tokens.exec(text)) {
    const { bracket, name } = token.groups!
    after = tokens.lastIndex
    if (!bracket && !name) {
      const [at, end] = token.indices!.groups!.held!
      if (run) run.end = end
      else run = { start: at, end }
      continue
    }
    if (run) yield run
    run = undefined
    if (bracket) depth += bracket === '[' || bracket === '{' ? 1 : -1
    if (depth === 0) return tokens.lastIndex
  }
  // A list cut short: what follows its last whole text may be the beginning of another.
  const from = run?.start ?? after
  if (from < text.length) yield { start: from, end: text.length }
  return text.length
}

/**
 * Stateless UTF-16 ranges for String.slice. Named `secret` groups preserve surrounding syntax, and
 * an empty group named `group` stands where a list or an object opens whose texts all go.
 */
export function* matchValueDetector(
  text: string,
  detector: ValueDetector,
  options: ValueDetectorOptions = {},
): Generator<{ start: number; end: number }> {
  if (!mayMatch(text, detector)) return
  const pattern =
    options.numericPolicy === 'conservative'
      ? (detector.conservativePattern ?? detector.substringPattern ?? detector.pattern)
      : (detector.substringPattern ?? detector.pattern)
  const flags = [...new Set(`${pattern.flags}gd`)].join('')
  // A credential shape inside a quoted secret must remove its entire value.
  // Reuse the quoted-value rule; advance one iterator so matches stay linear.
  const quoted =
    detector.id !== 'json-secret' && CREDENTIAL_DETECTORS.includes(detector)
      ? matchValueDetector(
          text,
          CREDENTIAL_DETECTORS.find((rule) => rule.id === 'json-secret')!,
          options,
        )
      : undefined
  let enclosing: { start: number; end: number } | undefined
  let coveredUntil = -1
  for (const match of text.matchAll(new RegExp(pattern.source, flags))) {
    if (detector.accept && !detector.accept(match[0], options)) continue
    let [start, end] = match.indices!.groups?.secret ?? match.indices![0]!
    if (start < coveredUntil) continue
    const group = match.indices!.groups?.group?.[0]
    if (group !== undefined) {
      coveredUntil = yield* textsIn(text, group)
      continue
    }
    if (quoted) {
      while (!enclosing || enclosing.end <= start) {
        const next = quoted.next()
        enclosing = next.value
        if (next.done) break
      }
      if (enclosing && enclosing.start <= start && enclosing.end >= end)
        ({ start, end } = enclosing)
    }
    if (start < coveredUntil) continue
    coveredUntil = end
    yield { start, end }
  }
}

/**
 * What a field of a text is called that holds a credential, without the `s` for several. A
 * `session_key` is the name of a session, such as `agent:main`.
 */
const CREDENTIAL_NAMES =
  '(?:api|access|secret|private|signing|encryption|master)[_-]?key|client[_-]?secret|secret|password|passwd|passphrase|credential'

const CREDENTIAL_ASSIGNMENT_KEY = new RegExp(
  `(?:(?:${CREDENTIAL_NAMES})s?|(?:${LOGIN_NAMES})[_-]?tokens|token)`,
)

const SECRET_ASSIGNMENT = new RegExp(
  CREDENTIAL_ASSIGNMENT_KEY.source +
    '["\']?[ \\t]*[:=][ \\t]*["\']?(?!encrypted:)(?![$`<[{(%])(?=[^\\s"\'`,;&|]{0,512}[0-9])(?=[^\\s"\'`,;&|]{0,512}[A-Za-z])(?<secret>[^\\s"\'`,;&|]{12,512})',
  'i',
)

/** A quote as JSON writes it, also inside a JSON text that is a text of another one. */
const QUOTE = String.raw`\\{0,7}["']`
const SPACE = String.raw`(?:\s|\\{1,7}[nrt])*`

const COLON = String.raw`[ \t]*:${SPACE}`

const listOf = (text: string): string =>
  String.raw`\[${SPACE}${QUOTE}${text}${QUOTE}(?:${SPACE},${SPACE}${QUOTE}${text}${QUOTE}){0,20}${SPACE}\]`
const quotedOrListOf = (text: string): string => `(?:${QUOTE}${text}${QUOTE}|${listOf(text)})`

const METHOD = '(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)'
const MODE = '(?:omit|include|same-origin)'
const RESULT =
  '(?:pass|passed|fail|failed|skipped|pending|added|modified|deleted|removed|renamed|unchanged|formatted)'
const VERSION = String.raw`(?:[~^]?\d{1,3}\.\d{1,3}\.\d{1,3}|workspace:[*~^])`

const SOURCE =
  '(?:src|apps?|pages|lib|dist|tests?|docs|routes|components|packages|examples|scripts)'
const SEGMENTS = String.raw`(?:/(?:\[(?:\.\.\.)?[a-z_-]{1,30}\]|[_(]?[a-z]{1,20}(?:[_-][a-z]{1,20}){0,5}\)?)){1,12}`
/** `pages/forgot`, `src/app/reset/[id]/page`: a page or a route, with or without the ending of its file. */
const ENDING = String.raw`(?:\.(?:test|spec|d|stories|config))?\.(?:[cm]?[jt]sx?|json|ya?ml|mdx?|py|go|rs|rb|vue|svelte|astro|css|html?)`
const PAGE = String.raw`(?:\./)?(?:src/)?(?:pages|app|routes)${SEGMENTS}(?:${ENDING})?`
const SOURCE_FILE = String.raw`(?:\./)?${SOURCE}${SEGMENTS}${ENDING}`

/** Folders that hold secrets, or settings of a machine, and no routes or sources. */
const HOLDS_SECRETS =
  '(?:run|etc|var|mnt|home|root|opt|usr|tmp|srv|data|workspace|prod|production|staging|config|vault|kv|secrets?|credentials?)'

/**
 * A quoted field that only looks like a credential:
 * - the field of a request that lists its modes: `"credentials": ["omit", "include"]`;
 * - a route with its methods or its page, such as `"/forgot-password": "pages/forgot"`. A path
 *   that starts with `/app/` is as likely a file of a container, so it has no page;
 * - a source file with a result, a version or another file, such as `"tests/api-key": "passed"`.
 * Any other text there counts as a credential, and so does everything in a folder that holds
 * secrets.
 */
const NO_CREDENTIAL = [
  `(?!["'](?!(?:[A-Za-z0-9_.-]{0,200}/){0,115}${HOLDS_SECRETS}/)(?:`,
  `(?:(?:fetch|request)[_.-]?)?credentials${QUOTE}${COLON}${listOf(MODE)}|`,
  `/[A-Za-z0-9_./-]{1,230}${QUOTE}${COLON}${quotedOrListOf(METHOD)}|`,
  `/(?!app/)[A-Za-z0-9_./-]{1,230}${QUOTE}${COLON}${quotedOrListOf(PAGE)}|`,
  `${SOURCE}/[A-Za-z0-9_./-]{1,230}${QUOTE}${COLON}`,
  `${quotedOrListOf(`(?:${[METHOD, RESULT, VERSION, PAGE, SOURCE_FILE].join('|')})`)}))`,
].join('')

const END_OF_CREDENTIAL_FIELD = [
  `(?:(?:${CREDENTIAL_NAMES})s?|(?:id|gh|bot|${LOGIN_NAMES})[_-]?token|(?:${LOGIN_NAMES})[_-]?tokens`,
  `(?!(?<=${MAY_COUNT_TOKENS})${QUOTE}${COLON}${QUOTE}${COUNT}${QUOTE}))${QUOTE}${COLON}`,
].join('')
/** Where such a field opens a list or an object. Its quote is looked for first, which is quick. */
const OPENS_CREDENTIAL_GROUP = new RegExp(
  `["']${COLON}[[{](?<=${END_OF_CREDENTIAL_FIELD}[[{])`,
  'i',
)
/** The name may be a path, as in `"/run/secrets/access_token"`, but not a module, `./token`. */
const QUOTED_CREDENTIAL_FIELD = String.raw`${NO_CREDENTIAL}["'](?!\.{1,2}/)[A-Za-z0-9_./-]{0,200}?${END_OF_CREDENTIAL_FIELD}`

/** A quoted text of `length`, which may hold the other kind of quote, as in `"it's"`. */
const quotedText = (length: string, unless = ''): string => {
  const inside = (quote: string) =>
    String.raw`${quote}${unless.replaceAll('QUOTE', quote)}[^${quote}\r\n]{${length}}${quote}`
  return String.raw`\\{0,7}(?:${inside('"')}|${inside("'")})`
}
/** One that is no placeholder and no prose. */
const SECRET_TEXT = quotedText(
  '3,',
  String.raw`(?!\[REDACTED|[$*{<])(?![^QUOTE\r\n]* [^QUOTE\r\n]* )`,
)

const SCHEMA_TYPE = '(?:string|number|integer|boolean|object|array|null)'
/** Fields that describe the others beside them, as in a schema, a list of names or a check. */
const DESCRIBING = String.raw`(?:type|description|title|format|name|secretName|kind|status|reason|source|\$ref|pattern|required|in|outcome|result|verdict)`
/** What they hold: a text, and for some only certain ones, or a list of types or of names. */
const DESCRIPTION = [
  `${QUOTE}type${QUOTE}${SPACE}:${SPACE}${listOf(SCHEMA_TYPE)}`,
  `${QUOTE}required${QUOTE}${SPACE}:${SPACE}${listOf('[A-Za-z0-9_.-]{0,80}')}`,
  `${QUOTE}in${QUOTE}${SPACE}:${SPACE}${QUOTE}(?:header|query|path|cookie|body)${QUOTE}`,
  `${QUOTE}(?:outcome|result|verdict)${QUOTE}${SPACE}:${SPACE}${QUOTE}(?:${RESULT}|ok|success|error|unknown)${QUOTE}`,
  String.raw`${QUOTE}pattern${QUOTE}${SPACE}:${SPACE}(?=\\{0,7}["'][^"'\r\n]{0,200}(?:[\^$[(|*]|\\[dDwWsS]|\{\d))${quotedText('0,500')}`,
  `${QUOTE}(?!(?:pattern|required|in|outcome|result|verdict)${QUOTE})${DESCRIBING}${QUOTE}${SPACE}:${SPACE}${quotedText('0,500')}`,
].join('|')

const NO_TEXT = String.raw`(?:-?\d[\d.eE+-]{0,40}|null|true|false)`
/** All the numbers in a row at once, however many: `[0, 1, 2, "abc"]`. */
const NUMBERS = `${NO_TEXT}${SPACE},(?:${SPACE}${NO_TEXT}${SPACE},)*(?!${SPACE}${NO_TEXT}${SPACE},)`
/** The end of a list with a secret: after openings, numbers and texts that hold none. */
const SECRET_IN_LIST = [
  String.raw`(?<group>(?=\[))(?:${SPACE}(?:\[|${NUMBERS}`,
  `${quotedText('0,200')}${SPACE},)){1,40}?${SPACE}${SECRET_TEXT}(?!${SPACE}:)`,
].join('|')
/** The same for an object, or a list of them, where the names of the fields hold none either. Only
 *  in a list does another object or list follow one that closed. */
const SECRET_IN_OBJECT = [
  String.raw`(?<group>(?=[\[{]))(?:${SPACE}(?:[\[{]|[\]}]${SPACE},(?=${SPACE}[\[{])|${NUMBERS}`,
  `(?:${DESCRIPTION})(?:${SPACE},)?`,
  `(?!(?:${DESCRIPTION}))${quotedText('0,200')}${SPACE}[,:])){1,60}?${SPACE}${SECRET_TEXT}(?!${SPACE}:)`,
].join('|')

/**
 * What must hold for `sk-` to open a key. Words such as `risk-…` and `task-…` end in those letters
 * too. So after a lower case letter it opens one only when
 * - that letter ends an escape or a terminal code: `\nsk-…`, `[32msk-…`, `[?25hsk-…`; or
 * - one of its parts is as long as a key's, 16 letters and digits without a break, and holds a digit.
 *   `task-1task-2` and `risk-assessment-2026-summary` have no such part; or
 * - it is exactly 22 characters long, as LiteLLM's are, with a digit and a capital; or
 * - it is a Tangle or a Langfuse key, 32 characters or more with a digit.
 * Not found there: a key of another length that `-` or `_` cuts into shorter parts, and one without
 * a digit or, at 22 characters, a capital. All bounds are fixed, so a long line full of `sk-` is not
 * read over and over.
 */
const BEFORE_SK = [
  '(?=sk-)(?:(?<![a-z])',
  String.raw`(?<=\\[abefnrtv]|\\u[\dA-Fa-f]{4}|\\x[\dA-Fa-f]{2}|%[\dA-Fa-f]{2}|\[[\d;]{0,12}m|\[\?\d{1,5}[a-z])`,
  '(?=sk-(?:[A-Za-z0-9]{0,64}[_-]){0,12}(?=[A-Za-z]{0,64}[0-9])[A-Za-z0-9]{16})',
  '(?=sk-(?=[A-Za-z_-]{0,21}[0-9])(?=[a-z0-9_-]{0,21}[A-Z])[A-Za-z0-9_-]{22}(?![A-Za-z0-9_-]))',
  '(?=sk-(?:tan|lf)-(?=[A-Za-z_-]{0,64}[0-9])[A-Za-z0-9_-]{32}))',
].join('|')

/**
 * High-confidence credential shapes. A hit replaces the whole string. Each
 * pattern is written without the `g` flag so `test` stays stateless.
 *
 * The provider-branded prefixes below (`sk-ant-`, `AIza`, `ghp_`, `xoxb-`,
 * `AKIA`, `hubcap_`, `eyJ`…) have no leading `\b`. A `\b` word-boundary
 * assertion does not fire between two word characters, so it silently passed
 * a real token when something else glued a word character directly in front
 * of it — a compound identifier like `env.GITHUB_TOKEN_ghp_<token>` (a `_`
 * before `ghp_`) or `BACKUP_AKIA<key>` (a `_` before `AKIA`). These prefixes
 * are distinctive enough on their own, so scanning without that boundary
 * catches the same real credential wherever it is glued, at the cost of no
 * meaningful new false positives (`scripts/redaction-corpus.json` covers
 * both). `sk-` is the exception, since words end that way.
 */
export const CREDENTIAL_DETECTORS: readonly ValueDetector[] = [
  {
    id: 'private-key',
    byContext: true,
    // A key with no END line (a truncated key in tool output) stops before the quote that closes its value, and before
    // any backslashes escaping that quote, so serialized JSON or SQL text keeps its `\"` and still parses.
    // The backslashes are counted from the first of them only, so a long run of them is read once.
    pattern:
      /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[^"'`]*?(?:-----END \1-----|(?=(?<!\\)\\*["'`]|$))/,
  },
  {
    id: 'jwt',
    // A first part can hold a second `eyJ`. Read on from every one of them, a long run without a dot took
    // time that grew with the square of its length. So a match starts at the first `eyJ` of a run and takes
    // all of the run, or at a later one with no other after it, for a caller that rules out the first.
    // The look ahead comes first: Safari would look back from every letter of a text otherwise.
    pattern:
      /(?=eyJ)(?<!eyJ[A-Za-z0-9_-]*?)eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|eyJ(?:(?!eyJ)[A-Za-z0-9_-]){8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  },
  { id: 'bearer', byContext: true, pattern: /\bbearer\s+[A-Za-z0-9._~+/=-]{12,}/i },
  {
    id: 'authorization-header',
    byContext: true,
    pattern: /^\s*(?:basic|digest|apikey)\s+[A-Za-z0-9._~+/=:-]{8,}\s*$/i,
  },
  { id: 'anthropic-key', pattern: new RegExp(`${BEFORE_SK}sk-ant-[A-Za-z0-9_-]{8,}`) },
  { id: 'tangle-key', pattern: new RegExp(`${BEFORE_SK}sk-tan-[A-Za-z0-9_-]{8,}`) },
  { id: 'gtm-operator-key', pattern: /gak_[A-Za-z0-9_-]{8,}/ },
  { id: 'agent-app-key', pattern: /lak_[A-Za-z0-9_-]{8,}/ },
  { id: 'platform-labs-key', pattern: /plabs_[A-Za-z0-9_-]{8,}/ },
  { id: 'stripe-webhook-secret', pattern: /whsec_[A-Za-z0-9]{8,}/ },
  {
    id: 'provider-key',
    pattern: new RegExp(`${BEFORE_SK}sk-(?:proj-|tan-)?[A-Za-z0-9_-]{16,}`),
  },
  { id: 'stripe-key', pattern: /(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9_]{8,}/ },
  { id: 'google-api-key', pattern: /AIza[0-9A-Za-z_-]{20,}/ },
  { id: 'github-token', pattern: /(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,})/ },
  { id: 'slack-token', pattern: /xox[abeoprs]-[A-Za-z0-9-]{10,}/ },
  { id: 'aws-access-key', pattern: /(?:AKIA|ASIA)[A-Z0-9]{16}\b/ },
  { id: 'tangle-capability', pattern: /(?:hubcap_|hct_)[A-Za-z0-9_=-]{8,}/ },
  {
    // Scheme, userinfo user and password each bounded (32/512/512 chars): the
    // unbounded `*`/`+` here made `detectCredential` catastrophically slow on
    // adversarial text with no `://` at all — 256 KiB of `"a."` took ~59s,
    // measured before this fix (scratchpad/rv/before.ts). A real URL's scheme
    // and userinfo are always far under these bounds.
    id: 'url-credentials',
    byContext: true,
    pattern: /\b[a-z][a-z0-9+.-]{0,31}:\/\/(?<secret>[^\s/:@]{1,512}:[^\s/@]{1,512})@/i,
  },
  {
    id: 'url-secret-param',
    byContext: true,
    pattern:
      /[?&](?:access_token|api_key|apikey|auth|token|secret|password|sig|signature|x-amz-signature|x-goog-signature)=(?<secret>[^&\s"'#)]{8,})/i,
  },
  {
    // `GH_TOKEN=…`, `--api-key=…`, `"client_secret": "…"`, `password: …` in free
    // text. The value must mix letters and digits and be at least 12
    // characters, so prose (`token: string`), variable references (`$TOKEN`)
    // and dotenvx ciphertext (`encrypted:…`) pass. The pattern starts at the
    // key word itself, with no identifier prefix, so it scans in linear time.
    // Detection and its mixed-content lookaheads are bounded to 512 chars:
    // unbounded, `'token='` repeated took ~20s at 256 KiB and
    // `'password:x'` repeated took ~12s at 256 KiB (measured before this fix,
    // scratchpad/rv/before.ts). Substring replacement consumes the complete
    // detected token so a long value cannot leave an unrecognized tail.
    id: 'secret-assignment',
    byContext: true,
    pattern: SECRET_ASSIGNMENT,
    // Only the consumed range is unbounded; detection lookaheads remain bounded.
    substringPattern: new RegExp(
      SECRET_ASSIGNMENT.source.replace('{12,512}', '{12,}'),
      SECRET_ASSIGNMENT.flags,
    ),
  },
  {
    // `{"password": "hunter2"}` or `'client_secret': '…'` inside serialized
    // JSON, YAML or a log line. A quoted credential field name followed by a
    // quoted value holds a secret whatever the value's shape or length. Bare
    // `"token"` is left out: model logprob output uses it for text tokens.
    // Placeholders (`[REDACTED…]`, `$VAR`, `{env:VAR}`, `***`, `<value>`) and
    // prose with two or more spaces (a field description) do not match.
    id: 'json-secret',
    byContext: true,
    pattern: new RegExp(QUOTED_CREDENTIAL_FIELD + SECRET_TEXT, 'i'),
    // Quoted fields and assignments cover spaces and escaped quotes in the whole value.
    substringPattern: new RegExp(
      String.raw`(?:${QUOTED_CREDENTIAL_FIELD}|${CREDENTIAL_ASSIGNMENT_KEY.source}[ \t]*[:=][ \t]*)(?<quote>${QUOTE})(?!\[REDACTED|[$*{<])(?<secret>(?:(?!\k<quote>)(?:${ESCAPED}|[^\\\r\n])){3,})\k<quote>`,
      'i',
    ),
  },
  {
    // `{"access_tokens": ["abc", "def"]}`: the same rule for a list, where any of the first texts
    // may be the secret. In place, all of the list goes, and its outer quotes stay.
    id: 'json-secret-list',
    byContext: true,
    requires: '[',
    contains: OPENS_CREDENTIAL_GROUP,
    pattern: new RegExp(QUOTED_CREDENTIAL_FIELD + SECRET_IN_LIST, 'i'),
  },
  {
    // `DB_PASSWORD=CorrectHorseBatteryStaple`, `PGPASSWORD=postgres`: unlike
    // `secret-assignment` above, the all-upper-case env-var name ending in a
    // credential word is itself the signal, so a letters-only or short real
    // password still matches (no digit-mixing or 12-char minimum). Requires
    // the name to be immediately followed by `=`, so `MAX_TOKENS=16` and
    // `TOKEN_EXPIRY=…` (the word isn't the end of the name) do not match, and a number or a
    // boolean under several, `MAX_SECRETS=1000`, is a setting.
    id: 'env-secret-assignment',
    byContext: true,
    pattern:
      /\b[A-Z][A-Z0-9_]*?(?:(?:PASSWORD|PASSWD|SECRET|PASSPHRASE|APIKEY|API_KEY|CREDENTIAL)(?:S(?![ \t]*=[ \t]*(?:\d+|true|false)(?:(?:\\{0,7}["'`]){1,3}(?!\\{0,7}["'`]|[,;:.)\]}]{0,9}\\{0,7}[^\s,;:.)\]}"'`{[\\])|[,;.)]?(?:\s|$))))?|TOKEN)[ \t]*=[ \t]*(?!\$|<|\*|\{|%|encrypted:)(?<secret>[^\s"'`,;&|]{4,})/,
  },
  // Bare-key shapes not covered above. Each requires a distinctive prefix so
  // it does not fire on ordinary identifiers — same reasoning as the
  // provider-branded block above, and the same leading-`\b` bug: a token
  // glued to preceding text by a digit or underscore (`1ghp_…`, `_sk_live_…`)
  // is invisible to an anchored detector.
  { id: 'huggingface-token', pattern: /hf_[A-Za-z0-9]{20,}/ },
  { id: 'npm-token', pattern: /npm_[A-Za-z0-9]{20,}/ },
  { id: 'gitlab-token', pattern: /glpat-[A-Za-z0-9_-]{16,}/ },
  { id: 'groq-key', pattern: /gsk_[A-Za-z0-9]{20,}/ },
  { id: 'xai-key', pattern: /xai-[A-Za-z0-9]{16,}/ },
  // ElevenLabs and similar bare `sk_<hex>` shapes — underscore, unlike the
  // hyphenated `sk-…` `provider-key` pattern above, so the two never overlap.
  { id: 'bare-sk-key', pattern: /sk_[A-Za-z0-9]{32,}\b/ },
  {
    // `Cookie: sessionid=…; csrftoken=…` in free text or a captured header.
    id: 'cookie-header',
    byContext: true,
    pattern: /\bcookie\s*:\s*[A-Za-z0-9_-]+=[^;\r\n]{3,}(?:;\s*[A-Za-z0-9_-]+=[^;\r\n]{3,})*/i,
    substringPattern:
      /\bcookie\s*:\s*(?<secret>[A-Za-z0-9_-]+=(?:(?<quote>\\?")[^\r\n]*?\k<quote>|[^;\s"'\r\n]{3,})(?:;\s*[A-Za-z0-9_-]+=(?:(?<quote2>\\?")[^\r\n]*?\k<quote2>|[^;\s"'\r\n]{3,}))*)/i,
  },
  {
    // `{"secrets": {"db": "abc"}}`, `{"secrets": [{"value": "abc"}]}`. In place, every text goes.
    // Last, because a page hides such a field by its name and keeps the text around it.
    id: 'json-secret-object',
    byContext: true,
    contains: OPENS_CREDENTIAL_GROUP,
    pattern: new RegExp(QUOTED_CREDENTIAL_FIELD + SECRET_IN_OBJECT, 'i'),
  },
]

const CARD_NUMBER =
  /(?<![\w-])(?:\d{13,19}|\d{4}([ -])\d{4}\1\d{4}\1\d{4}(?:\1\d{3})?|\d{4}([ -])\d{6}\2\d{5})(?![\w-])/g
const PHONE_NUMBER = /(?:\+1[-.\s]?)?(?:\(\d{3}\)\s?|\b\d{3}[-.\s])\d{3}[-.\s]\d{4}\b/g

// Whole UUIDs and decimals are exemptions, not prefixes of a neighboring value.
// Match independent values before the fallback for other grouped contact formats.
const NUMERIC_PRIVACY = new RegExp(
  String.raw`(?<![A-Za-z0-9_])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9_])|(?<![A-Za-z0-9_.-])\d+\.\d+(?![\w.])|${CARD_NUMBER.source}|${PHONE_NUMBER.source}|(?<![A-Za-z0-9_-])\+?\d{1,3}[ \t.-](?:\(\d{1,4}\)|\d{1,4})[ \t.-](?:\d{3,4}[ \t.-]\d{3,4}|\d{5,8})(?![\w-])|(?<![A-Za-z0-9_-])\+?\d[\d().-]{8,}\d(?![A-Za-z0-9_])|(?<![A-Za-z0-9_-])\+?\d[\d\s().-]{8,}\d(?![A-Za-z0-9_])`,
  'gi',
)

function numericPrivacyKind(
  value: string,
  options: ValueDetectorOptions = {},
): 'card-number' | 'phone' | undefined {
  if (
    /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(value) ||
    /^\d*\.\d+$/.test(value) ||
    /\d\.\d{5,}/.test(value)
  )
    return
  const digits = value.replace(/\D/g, '')
  const conservative = options.numericPolicy === 'conservative'
  if (
    digits.length >= 13 &&
    digits.length <= 19 &&
    (conservative || CARD_PREFIX.test(digits)) &&
    luhnValid(digits, conservative)
  )
    return 'card-number'
  if (digits.length >= 10 && digits.length <= 15) return 'phone'
}

/**
 * Number words as speech-to-text writes a number read aloud ("five five five oh one four three"), by language and
 * class. The languages are the ones voice agents commonly serve; a language missing here is covered only by its
 * numerals and by known values. `compound` matches one word that is a tens word and a ones word written together
 * ("dreiundzwanzig", "vierendertig", "ventitré", "veintitrés").
 */
const SPOKEN_NUMBER_WORDS: Readonly<
  Record<
    string,
    { zero: string; ones: string; teens: string; tens: string; repeat?: string; compound?: string }
  >
> = {
  en: {
    zero: 'zero oh',
    ones: 'one two three four five six seven eight nine',
    teens: 'ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen',
    tens: 'twenty thirty forty fifty sixty seventy eighty ninety',
    repeat: 'double triple',
  },
  es: {
    zero: 'cero',
    ones: 'uno una dos tres cuatro cinco seis siete ocho nueve',
    teens: 'diez once doce trece catorce quince dieciséis diecisiete dieciocho diecinueve',
    tens: 'veinte treinta cuarenta cincuenta sesenta setenta ochenta noventa',
    repeat: 'doble triple',
    compound: 'veinti(?:uno|ún|una|dós|dos|trés|tres|cuatro|cinco|séis|seis|siete|ocho|nueve)',
  },
  fr: {
    zero: 'zéro',
    ones: 'un une deux trois quatre cinq six sept huit neuf',
    teens: 'dix onze douze treize quatorze quinze seize',
    tens: 'vingt vingts trente quarante cinquante soixante',
  },
  de: {
    zero: 'null',
    ones: 'eins ein zwei zwo drei vier fünf sechs sieben acht neun',
    teens: 'zehn elf zwölf dreizehn vierzehn fünfzehn sechzehn siebzehn achtzehn neunzehn',
    tens: 'zwanzig dreißig vierzig fünfzig sechzig siebzig achtzig neunzig',
    compound:
      '(?:ein|zwei|drei|vier|fünf|sechs|sieben|acht|neun)und(?:zwanzig|dreißig|vierzig|fünfzig|sechzig|siebzig|achtzig|neunzig)',
  },
  it: {
    zero: 'zero',
    ones: 'uno una due tre quattro cinque sei sette otto nove',
    teens:
      'dieci undici dodici tredici quattordici quindici sedici diciassette diciotto diciannove',
    tens: 'venti trenta quaranta cinquanta sessanta settanta ottanta novanta',
    compound:
      '(?:vent|trent|quarant|cinquant|sessant|settant|ottant|novant)[ai]?(?:uno|due|tré|tre|quattro|cinque|sei|sette|otto|nove)',
  },
  pt: {
    zero: 'zero',
    // "meia" is six in Brazilian Portuguese phone reading.
    ones: 'um uma dois duas três quatro cinco seis meia sete oito nove',
    teens:
      'dez onze doze treze catorze quatorze quinze dezesseis dezasseis dezessete dezassete dezoito dezenove dezanove',
    tens: 'vinte trinta quarenta cinquenta sessenta setenta oitenta noventa',
  },
  nl: {
    zero: 'nul',
    ones: 'een één twee drie vier vijf zes zeven acht negen',
    teens: 'tien elf twaalf dertien veertien vijftien zestien zeventien achttien negentien',
    tens: 'twintig dertig veertig vijftig zestig zeventig tachtig negentig',
    compound:
      '(?:een|één|twee|drie|vier|vijf|zes|zeven|acht|negen)[eë]n(?:twintig|dertig|veertig|vijftig|zestig|zeventig|tachtig|negentig)',
  },
  he: {
    zero: 'אפס',
    ones: 'אחת אחד שתיים שתים שניים שנים שלוש שלושה ארבע ארבעה חמש חמישה שש שישה שבע שבעה שמונה תשע תשעה',
    teens: 'עשר עשרה',
    tens: 'עשרים שלושים ארבעים חמישים שישים שבעים שמונים תשעים',
  },
}

type SpokenClass = 'zero' | 'one' | 'teen' | 'ten' | 'repeat'

const SPOKEN_CLASS: ReadonlyMap<string, SpokenClass> = new Map(
  Object.values(SPOKEN_NUMBER_WORDS).flatMap((language) => [
    ...language.zero.split(' ').map((word) => [word, 'zero'] as const),
    ...language.ones.split(' ').map((word) => [word, 'one'] as const),
    ...language.teens.split(' ').map((word) => [word, 'teen'] as const),
    ...language.tens.split(' ').map((word) => [word, 'ten'] as const),
    ...(language.repeat ?? '')
      .split(' ')
      .filter(Boolean)
      .map((word) => [word, 'repeat'] as const),
  ]),
)

const SPOKEN_COMPOUNDS = Object.values(SPOKEN_NUMBER_WORDS)
  .map((language) => language.compound)
  .filter((compound): compound is string => compound !== undefined)
const SPOKEN_COMPOUND = new RegExp(`^(?:${SPOKEN_COMPOUNDS.join('|')})$`, 'u')

/** Hebrew writes "and" as a prefix on the next word ("ושלוש", "and three"). */
const HEBREW_AND = 'ו'

/** Words that join two number words ("cuarenta y tres", "vingt et un") and stand for no digit. */
const SPOKEN_JOINERS: ReadonlySet<string> = new Set(['and', 'y', 'e', 'et', 'und'])

/** Digit words that are also articles or fillers, so two of them in a row ("um um", "un un") are not a number. */
const SPOKEN_AMBIGUOUS: ReadonlySet<string> = new Set([
  'um',
  'uma',
  'un',
  'une',
  'una',
  'uno',
  'ein',
  'een',
  'one',
])

/** Fewest digits a spoken run must stand for to be redacted: a local phone number without its area code. */
const SPOKEN_NUMBER_MIN_DIGITS = 7

const SPOKEN_TOKEN = `(?:${[
  ...SPOKEN_COMPOUNDS,
  ...[...SPOKEN_CLASS.keys()].map((word) =>
    /^\p{Script=Hebrew}/u.test(word) ? `${HEBREW_AND}?${word}` : word,
  ),
]
  .sort((left, right) => right.length - left.length)
  .join('|')}|\\d+)`
// Between two tokens: punctuation or space, and at most one joining word.
const SPOKEN_SEPARATOR = `(?:[\\s,.;:/–—-]+(?:(?:${[...SPOKEN_JOINERS].join('|')})[\\s,]+)?)`
const SPOKEN_NUMBER = new RegExp(
  `(?<![\\p{L}\\p{N}])${SPOKEN_TOKEN}(?:${SPOKEN_SEPARATOR}${SPOKEN_TOKEN}){2,}(?![\\p{L}\\p{N}])`,
  'giu',
)

/** `paused`: a pause (a comma, a stop, a colon or a slash) comes before it; `afterJoiner`: a joining word does. */
type SpokenToken =
  | { kind: SpokenClass | 'compound'; word: string; paused: boolean; afterJoiner: boolean }
  /** Digits written as numerals; `joined` when two or more groups are joined by punctuation with no space (a date). */
  | { kind: 'numeral'; digits: number; joined: boolean; paused: boolean; afterJoiner: boolean }

/**
 * The run's tokens, each with whether a pause (a comma, a stop, a colon or a slash) comes before it. Numerals joined
 * by punctuation with no space ("2026-12-01", "192.168.1.5", "2,400,000") are one token; joining words are dropped.
 */
function spokenTokens(run: string): SpokenToken[] {
  const tokens: SpokenToken[] = []
  let separator = ''
  let afterJoiner = false
  for (const [index, part] of run
    .toLowerCase()
    .split(/([\s,.;:/–—-]+)/u)
    .entries()) {
    if (index % 2 === 1) {
      separator += part
      continue
    }
    if (part === '') continue
    if (SPOKEN_JOINERS.has(part)) {
      separator += ' '
      afterJoiner = true
      continue
    }
    const paused = /[,.;:/]/u.test(separator)
    const last = tokens.at(-1)
    if (/^\d+$/u.test(part)) {
      if (last?.kind === 'numeral' && separator !== '' && !/\s/u.test(separator)) {
        last.digits += part.length
        last.joined = true
      } else {
        tokens.push({ kind: 'numeral', digits: part.length, joined: false, paused, afterJoiner })
      }
    } else {
      const word =
        !SPOKEN_CLASS.has(part) && part.startsWith(HEBREW_AND)
          ? part.slice(HEBREW_AND.length)
          : part
      const kind = SPOKEN_COMPOUND.test(word) ? 'compound' : SPOKEN_CLASS.get(word)
      if (kind !== undefined) tokens.push({ kind, word, paused, afterJoiner })
    }
    separator = ''
    afterJoiner = false
  }
  return tokens
}

/** Zero words English speakers open a 24-hour time with ("oh nine thirty"); other languages do not say times so. */
const TIME_ZERO_WORDS: ReadonlySet<string> = new Set(['oh', 'zero'])

/**
 * Whether the stretch from `start` to the next pause or "and" reads as a 24-hour time: "oh" or "zero" and a digit
 * word for the hour, then minutes as a tens or teen word (with a ones word after a tens word) or as a zero word and a
 * digit word ("oh nine thirty", "zero eight forty-five", "oh nine oh five and ten fifteen").
 */
function readsAsTime(tokens: readonly SpokenToken[], start: number): boolean {
  const opening = tokens[start]
  if (opening?.kind === 'numeral' || !TIME_ZERO_WORDS.has(opening?.word ?? '')) return false
  let end = start + 1
  while (end < tokens.length && !tokens[end]?.paused && !tokens[end]?.afterJoiner) end += 1
  const kinds = tokens.slice(start + 2, end).map((token) => token.kind)
  const [minute, unit] = kinds
  if (kinds.length === 1) return minute === 'ten' || minute === 'teen'
  if (kinds.length === 2)
    return (minute === 'ten' && unit === 'one') || (minute === 'zero' && unit === 'one')
  return false
}

/**
 * The digits a run of number words and numerals stands for when it reads as a number someone dictated, else 0.
 *
 * A digit word or a numeral's digit counts once, a teen twice and a tens word twice, except where adjacent words compose
 * one two-digit number: a tens word before a ones word ("forty three", "vingt et un") or a teen ("soixante-dix"),
 * "quatre" before "vingt", and "dix" before a ones word ("dix-sept"); a compound word counts twice. "double" and
 * "triple" repeat the next digit. Words compose only across a space, a dash or a joining word, never across a pause
 * ("two thirty, three fifteen" is two times, not "thirty-three").
 *
 * A run is a dictated number when a stretch of it opens on a zero word and a digit word with no pause between them
 * ("zéro six", "cero seis"), or on one digit word said twice ("seis seis"), as a national number read in pairs does;
 * or else when its digits come mostly from digit words and numerals, as a number read digit by digit does. Times,
 * years and prices read aloud ("nine oh five, ten fifteen", "oh nine thirty", "nineteen eighty-five and nineteen
 * ninety-nine") come mostly from tens and teens and are left alone; so is a number read in pairs from its first digit
 * ("twelve thirty-four fifty-six seventy-eight", "cincuenta y cinco, doce, treinta y cuatro"), which reads the same as
 * a list of times or ages.
 *
 * It also needs a number word and two carriers: words other than a zero word, and numerals. Numerals joined by
 * punctuation (a date, an address, a thousands figure) carry only beside two such words, so "day one, 3/5/2026" is not
 * a number; and "null" beside a comma, with no other number word, is a code literal, so `[null, 1, 2, 3, 4, 5, 6]` is
 * not one.
 */
export function spokenDigitCount(run: string): number {
  const tokens = spokenTokens(run)
  const wordAt = (index: number): string | undefined => {
    const token = tokens[index]
    return token && token.kind !== 'numeral' ? token.word : undefined
  }
  const kindAt = (index: number) => tokens[index]?.kind
  const otherNumberWord = tokens.some((token) => token.kind !== 'numeral' && token.word !== 'null')
  // Numerals each after a comma, as a code literal lists them ("[null, 1, 2, 3]"); dictated groups are spaced.
  const commaList = tokens.every(
    (token, index) => index === 0 || token.kind !== 'numeral' || token.paused,
  )
  let digits = 0
  let unitDigits = 0
  let words = 0
  let carrierWords = 0
  let numerals = 0
  let joinedDigits = 0
  let joinedNumerals = 0
  for (const [index, token] of tokens.entries()) {
    if (token.kind === 'numeral') {
      if (token.joined) {
        joinedNumerals += 1
        joinedDigits += token.digits
      } else {
        numerals += 1
        digits += token.digits
        unitDigits += token.digits
      }
      continue
    }
    const nextPaused = tokens[index + 1]?.paused ?? false
    if (token.word === 'null' && !otherNumberWord && commaList && (token.paused || nextPaused))
      continue
    const next = nextPaused ? undefined : wordAt(index + 1)
    const nextKind = nextPaused ? undefined : kindAt(index + 1)
    words += 1
    if (token.kind !== 'zero') carrierWords += 1
    if (token.kind === 'zero' || token.kind === 'one') {
      // "quatre-vingt" is eighty: the "quatre" is part of the tens word.
      if (token.word === 'quatre' && (next === 'vingt' || next === 'vingts')) continue
      digits += 1
      unitDigits += 1
    } else if (token.kind === 'repeat') {
      const times = token.word === 'triple' ? 2 : 1
      digits += times
      unitDigits += times
    } else if (token.kind === 'compound') {
      digits += 2
      unitDigits += 1
    } else if (token.kind === 'teen') {
      // "dix-sept" is seventeen.
      digits += token.word === 'dix' && nextKind === 'one' ? 1 : 2
    } else if (nextKind === 'one') {
      digits += 1
    } else if (nextKind !== 'teen') {
      digits += 2
    }
  }
  const opensDictated = tokens.some((token, index) => {
    if ((index > 0 && !token.paused) || token.kind === 'numeral') return false
    const second = tokens[index + 1]
    if (!second || second.paused || second.kind !== 'one') return false
    if (token.kind === 'zero') return !readsAsTime(tokens, index)
    return token.word === second.word && !SPOKEN_AMBIGUOUS.has(token.word)
  })
  // Numerals joined by punctuation carry beside two number words, or after a dictated opening ("zéro six, 12-85-60-61").
  const joinedCarry = carrierWords >= 2 || opensDictated
  const carriers = carrierWords + numerals + (joinedCarry ? joinedNumerals : 0)
  if (joinedCarry) {
    digits += joinedDigits
    unitDigits += joinedDigits
  }
  if (words === 0 || carriers < 2 || (!opensDictated && unitDigits * 2 < digits)) return 0
  return digits
}

/**
 * What may stand between two digits of a known number: a space, dot, parenthesis, slash or dash (the non-breaking one
 * too), `+` as a query string writes a space, and the URL encodings of a space and of parentheses.
 */
const NUMBER_SEPARATORS = '(?:[\\s.()/–—‑-]|\\+|%20|%28|%29)*'

/**
 * Patterns for known values that are numbers (a caller's phone number, a member number): each matches the value's
 * digits with any separators between them, so "+1 202-555-0143" is found as "(202) 555 0143", "202.555.0143" or
 * "%2B1%20202%20555%200143". A value written with a leading `+` is also matched without its country code (one to three
 * digits) and with a national trunk `0`. Values with fewer than 7 digits, or with characters other than digits,
 * separators and `+`, are left to exact matching.
 */
export function knownNumberPatterns(values: readonly string[] | undefined): RegExp[] {
  const forms = new Set<string>()
  for (const value of values ?? []) {
    const trimmed = value.trim()
    if (!/^\+?[\d\s.()/–—‑-]+$/u.test(trimmed)) continue
    const digits = trimmed.replace(/\D/g, '')
    if (digits.length < SPOKEN_NUMBER_MIN_DIGITS) continue
    forms.add(digits)
    if (trimmed.startsWith('+')) {
      for (let code = 1; code <= 3 && digits.length - code >= SPOKEN_NUMBER_MIN_DIGITS; code += 1) {
        forms.add(digits.slice(code))
      }
    }
  }
  return [...forms]
    .sort((left, right) => right.length - left.length)
    .map(
      (form) =>
        new RegExp(
          `(?<!\\d)(?:(?:\\+|%2B)${NUMBER_SEPARATORS})?(?:\\(|%28)?(?:0${NUMBER_SEPARATORS})?${[...form].join(NUMBER_SEPARATORS)}(?!\\d)`,
          'giu',
        ),
    )
}

/** Whether `text` holds a known number in any separated form. */
export function containsKnownNumber(text: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => text.search(pattern) !== -1)
}

/** Ordered rules. Conservative numeric scanning is explicit; core patterns keep their existing defaults. */
export const PERSONAL_DATA_DETECTORS: readonly ValueDetector[] = [
  {
    id: 'email',
    requires: '@',
    pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    accept: isEmailAddress,
  },
  {
    id: 'card-number',
    pattern: CARD_NUMBER,
    conservativePattern: NUMERIC_PRIVACY,
    accept: (value, options) => numericPrivacyKind(value, options) === 'card-number',
  },
  { id: 'ssn', pattern: /\b\d{3}-\d{2}-\d{4}\b/g },
  {
    id: 'phone',
    pattern: PHONE_NUMBER,
    conservativePattern: NUMERIC_PRIVACY,
    accept: (value, options) => numericPrivacyKind(value, options) === 'phone',
  },
  {
    // A number read aloud: "five five five oh one four three", "cinco cinco cinco cero uno cuarenta y tres".
    id: 'spoken-number',
    pattern: SPOKEN_NUMBER,
    accept: (value) => spokenDigitCount(value) >= SPOKEN_NUMBER_MIN_DIGITS,
  },
]

const CARD_PREFIX = /^(?:4|5[1-5]|2[2-7]|3[04-9]|6(?:011|4[4-9]|5|2))/

/**
 * Top-level domains that are file extensions: `icon@2x.png`, `worker@3.service`
 * and `notes@AGENTS.md` are not addresses.
 */
const NON_EMAIL_TLDS: ReadonlySet<string> = new Set([
  'md',
  'mdx',
  'txt',
  'json',
  'jsonl',
  'yaml',
  'yml',
  'toml',
  'lock',
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'py',
  'rs',
  'go',
  'sh',
  'css',
  'html',
  'svg',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'service',
  'socket',
  'timer',
  'mount',
  'target',
])

function isEmailAddress(match: string): boolean {
  // `git@github.com:org/repo` is an SSH remote, not a person.
  if (match.toLowerCase().startsWith('git@')) return false
  const tld = match.slice(match.lastIndexOf('.') + 1).toLowerCase()
  return !NON_EMAIL_TLDS.has(tld)
}

function luhnValid(digits: string, allowRepeated = false): boolean {
  if (!allowRepeated && /^(\d)\1+$/.test(digits)) return false
  let sum = 0
  let double = false
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let digit = digits.charCodeAt(index) - 48
    if (double) {
      digit *= 2
      if (digit > 9) digit -= 9
    }
    sum += digit
    double = !double
  }
  return sum % 10 === 0
}

/** The first credential detector that matches, or undefined. */
export function detectCredential(text: string): string | undefined {
  for (const detector of CREDENTIAL_DETECTORS) {
    if (mayMatch(text, detector) && detector.pattern.test(text)) return detector.id
  }
  return undefined
}

/** Personal-data detector ids that match somewhere in `text`. */
export function detectPersonalData(text: string): string[] {
  return PERSONAL_DATA_DETECTORS.filter(
    (detector) => !matchValueDetector(text, detector).next().done,
  ).map((detector) => detector.id)
}

/**
 * Every form in which a known secret can appear in a trace: as written,
 * base64, base64url and URL-encoded. Values shorter than 4 characters are
 * ignored; they would match ordinary text.
 */
export function knownSecretForms(values: readonly string[] | undefined): string[] {
  const forms = new Set<string>()
  for (const value of values ?? []) {
    if (value.length < 4) continue
    const bytes = Buffer.from(value, 'utf8')
    forms.add(value)
    forms.add(bytes.toString('base64'))
    forms.add(bytes.toString('base64url'))
    forms.add(encodeURIComponent(value))
  }
  // Longest first, so a secret that contains another is reported as itself.
  return [...forms].sort((left, right) => right.length - left.length)
}

const BASE64_TEXT = /^[A-Za-z0-9+/_-]+={0,2}$/

// A base64 blob embedded in larger text — `Authorization: Basic <base64>` is
// the common case — can hold a known secret without the WHOLE string being
// base64. Bounded to 4096 chars per candidate: this scans in linear time (the
// sum of candidate lengths is at most `text.length`), so no ReDoS risk.
const EMBEDDED_BASE64 = /[A-Za-z0-9+/]{16,4096}={0,2}/g

function containsKnownSecret(text: string, forms: readonly string[]): boolean {
  if (forms.length === 0) return false
  if (forms.some((form) => text.includes(form))) return true
  // A whole-string base64 payload can hold a secret at any byte offset.
  if (text.length >= 8 && BASE64_TEXT.test(text)) {
    const decoded = Buffer.from(
      text,
      text.includes('-') || text.includes('_') ? 'base64url' : 'base64',
    ).toString('utf8')
    if (forms.some((form) => decoded.includes(form))) return true
  }
  // `Basic <base64(user:key)>` jointly encodes the userinfo, so the secret's
  // OWN base64 form (added to `forms` above) is generally not a substring of
  // it — 3-byte base64 group alignment shifts with whatever precedes the
  // secret in the original bytes. Decode any embedded base64-looking run and
  // check its plaintext directly instead of relying on aligned forms.
  for (const match of text.matchAll(EMBEDDED_BASE64)) {
    if (match[0] === text) continue // already checked above
    try {
      const decoded = Buffer.from(match[0], 'base64').toString('utf8')
      if (forms.some((form) => decoded.includes(form))) return true
    } catch {
      // Not valid base64 (e.g. wrong padding) — not a candidate.
    }
  }
  return false
}

/** Known secrets prepared for scanning: their written and encoded forms, and patterns for those that are numbers. */
export interface KnownValues {
  forms: readonly string[]
  numbers: readonly RegExp[]
}

export function knownValues(values: readonly string[] | undefined): KnownValues {
  return { forms: knownSecretForms(values), numbers: knownNumberPatterns(values) }
}

/** The detector that marks `text` as a credential: a known secret first, then the value shapes. */
export function credentialIn(text: string, known: KnownValues): string | undefined {
  return containsKnownSecret(text, known.forms) || containsKnownNumber(text, known.numbers)
    ? 'known-secret'
    : detectCredential(text)
}
