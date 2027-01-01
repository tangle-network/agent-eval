# Redaction and share safety

`@tangle-network/agent-eval/redaction` publishes the redaction core and ordered detector catalog.
Existing `@tangle-network/agent-eval/traces` imports continue to use this same implementation.
agent-runtime, traces and run-capsule import it instead of keeping their own patterns.
The source is `src/trace/redact.ts`.

## Redact a value

```ts
import { redact, redactText } from '@tangle-network/agent-eval/traces'

const { value, report } = redact(spanAttributes, { profile: 'share' })
const message = redactText(error.message, { knownSecrets: [process.env.ROUTER_KEY ?? ''] })
```

`redact` returns a deep copy and a report.
It never mutates its input and never throws on the value's shape.
Cycles, binary data and nesting past 64 levels become markers.
The report lists the JSON Pointer, category and detector of each change, never the removed value.

| Profile | Removes | String cap |
|---|---|---|
| `default` | Credentials by field name and value shape; email, card, SSN and phone values, and numbers read aloud (seven or more digits written as number words, as speech-to-text writes them) | 1 MiB |
| `share` | Also phone, IP and postal-address fields; pseudonymizes user, account, tenant, session and request ids, alone or in a list | 64 KiB |
| `strict` | Also prompt, completion, message, tool payload and other raw-content fields, and `data:` media | 4 KiB |

A single value under an email field is removed in every profile. A phone, IP or postal-address field, or an email field, may also hold an object or a list. From `share` up its structure stays, and

- under a phone, IP or postal-address field every text, number and date in it is removed;
- under an email field every text in it is removed, at any depth. Numbers and `Date` values stay, because an address is never a number and a marketing channel is called `email` too. A field inside it that is personal or an identifier itself keeps its own rule.

Private values also stand as keys there. In the first group a key with a digit in it, such as an IP address, becomes a marker, except for a word that ends in a number of one or two digits, such as `line1` or `address_line_2`, in the second a key with an `@`, and in both one that a detector finds. The value of a key `type` stays when it is a word of JSON Schema, such as `string`.

The rule goes by name, so a tool called `send_email` loses its texts from `share` up. `default` reads such an object or list like any other, and removes the addresses it finds in the texts. An object under an identifier field is read like any other in every profile.

A string that holds a credential shape is replaced whole with `[REDACTED:<detector>]`.
Personal data inside prose is replaced in place.
Pass `knownSecrets` to remove exact values in any form: as written, base64, base64url or URL-encoded.
A known value that is a number of seven or more digits (a caller's phone number, a member number) is also removed with any spaces, dashes, dots, parentheses or URL-encoded separators between its digits, in strings, keys and decoded data URIs; written with a leading `+`, it is also found without its country code and with a national trunk `0`.
A number read aloud is redacted when it opens on a zero word and a digit word ("zéro six", "oh two") or one digit word said twice, as a national number read in pairs does, or when its digits come mostly from digit words and numerals, as a number read digit by digit does. Times, years and prices read aloud ("nine oh five, ten fifteen", "nineteen ninety-nine") are left alone, and so is a number read in pairs from its first digit ("twelve thirty-four fifty-six seventy-eight"), which reads the same as a list of times; a caller's own number is removed in that form too when it is passed in `knownSecrets` and read as numerals. Dates, addresses and code literals beside one number word ("day one, 3/5/2026", `[null, 1, 2]`) are not numbers. The words cover English, Spanish, French, German, Italian, Portuguese, Dutch and Hebrew, compounds such as "dreiundzwanzig" and "ventitré" included. `pnpm redaction:corpus` and `tests/redaction-corpus.integration.test.ts` hold the cases.
Each occurrence is cut out where it stands, so an error message that contains the key keeps the rest of its text.
A whole-string base64 payload that holds a known secret at any byte offset is replaced whole.

## Field names

`classifyKey` normalizes camelCase, kebab-case and dotted names to snake_case before it matches them.
`apiKey`, `x-api-key`, `client.secret`, `refreshToken` and `OPENAI_API_KEY` are credentials, and so are several tokens of one login kind, such as `accessTokens`, `session_tokens`, `reset_tokens` and `GITHUB_TOKENS`.
One and several are treated alike: `secrets`, `passwords` and `api_keys` are credentials as `secret` is, so a list of names, `"secrets": ["DB_PASSWORD"]`, is hidden too. A number or a boolean directly under such a name stays, as in `secrets: 3`, and so does one under several in an environment setting, `MAX_SECRETS=1000`.
In a text, a quoted credential field is found by its name too, whether its value is a text, a list or an object, also in JSON that is a text of other JSON: `"/run/secrets/access_token": ["…"]`. Texts under `type`, `description`, `name`, `pattern`, `required`, `in`, `outcome`, `result`, `verdict` and the like do not count there when they read like a schema or the result of a check, so a schema of a login form stays. One with a text under `default` or `example` is hidden. A bare `"token"` is not, because a model's output uses it for text tokens, and neither is a module such as `"./credentials"`. So `"password": ["required"]`, the message of a form, is hidden like `"password": "required"`. A route with its methods or its page stays, `"/v1/secret": ["GET", "PUT"]` and `"/forgot-password": "pages/forgot"`, and so does a path that starts with a source folder such as `src`, `app`, `tests` or `packages` with a result, a version or a source file: `"tests/api-key": "passed"`. Under any other path the value is hidden.
`chatbot_tokens` and `robotTokens` may be counts: numbers, texts of digits and records of counts, with at most a note such as `source`, stay, and anything else is hidden.
Token counts and model limits are not: `inputTokens`, `outputTokens`, `max_tokens`, `token_count`, `gen_ai.usage.input_tokens` and `next_page_token` survive.
An object or a list under any other name that ends in `tokens` is removed from `share` up unless it is a record of counts: numbers at any depth, `null` for an unknown one, a boolean such as `cacheBreakdownKnown`, and notes under names such as `status`, `reason` and `type`. `tokens: { input: 5, cache: { read: 2 } }` survives, and `tokens: { 'abc123…': true }` does not. Neither does a model's list of text tokens; `default` keeps it.
`author`, `auth_type`, `secret_name` and `content_type` also survive, because they name or describe a value instead of holding it.

agent-interface's `looksLikeCredential` stays the candidate schemas' refusal check, and the core does not call it.
On 629,707 strings from real sessions and VerticalBench runs, it flagged 280 strings the core passes, and all 280 were `Bearer ${token}`-style code or placeholders.
The core flagged 39 credentials that `looksLikeCredential` passes.
A number under a credential name survives, because it is a limit or a count.

## Share-safety verdict

`assessShareSafety(value, { profile })` reads a value without changing it.
`redactForShare(value, { profile })` redacts it and then assesses the redacted output, so a detector gap appears as UNSAFE instead of a leak.

| Status | Meaning | Share allowed |
|---|---|---|
| `SAFE` | No finding | Yes |
| `SAFE_WITH_WARNINGS` | Only warnings, such as raw content under `default` or identifiers under `share` | Yes |
| `UNSAFE` | A credential, or personal data under `share` or `strict`, remains | No |
| `UNKNOWN` | Part of the value could not be read: a cycle, binary data, or nesting past 64 levels | No |

`shareAllowed(verdict)` is the gate.
`traces verify-safe`, `traces upload` and run-capsule's opted-in upload refuse UNSAFE and UNKNOWN.

## A page for other people

`redactForPage(value, { directories, keep, named, knownSecrets })` is the one call for a page or an export that other people read. `value` is one text or a whole document, and the result has a `value` and a `verdict`, as that of `redactForShare` does, and `hiddenTexts`: how many texts are only a marker now, because a credential stood somewhere in them. Check `shareAllowed(verdict)` before you use it. It removes everything `share` removes, and

- local paths, as `[local path N]` with one number per path within a call. A path is local under the usual roots (`/home`, `/Users`, `/workspace`, `/tmp`, `/mnt` and the like), under the roots of the home and working directories and of `directories`, on a Windows drive, after `~/` or `~name/`, and in `file:` and editor links. Any other absolute path stays, because nothing tells it from a route such as `/api/users`, and so does the path of a web address;
- the host and user names of the machine that makes the page, as `[local name]`. A user may be called `claude` or `max`, so a user name goes only beside `@`, `/` or `~` and after a word such as `user`, `user.name`, `whoami` or `account`, and in a folder name such as `-Users-max-app`. A host name goes wherever it stands when it has a digit, a dash or a dot, and otherwise only where a machine is named. Names many machines share, such as `root` and `runner`, stay;
- terminal control codes;
- values by field name inside text that holds JSON: a whole document, JSON Lines, a fenced block or a log line. An object or list that is cut short is removed whole, numbers included;
- `password: Hunter2` and `PASSWORD="Hunter2"`, when the value has six or more characters and mixes letters and digits.

A place on a board stays under a key named exactly `token`: `token: { x: 3, y: 4 }`. Its keys must be coordinates, which are `x`, `y`, `z`, `q`, `r`, `row`, `col` and `column`, and its values numbers. Anything else there is hidden, as under `access_token` or `player_token`. The plain calls hide it, so read the `verdict` that comes with the result instead of assessing the result again.

Pass in `keep` the names the document gives its own parts, such as its actors: one that is also the name of this machine or its user then stays. Pass in `named` the objects whose keys somebody chose, such as scores by judge. Those keys are cleaned as texts, and a judge called `secret` or a dimension called `mobile` loses nothing.

It hides whatever `redact` hides under `share`, except for the names in `named` and a place on a board under `token`. Each text is searched for private values as it was written, on every layer of escapes, before a path or a name in it is replaced: `postgres://max:…@db` is no longer found once `max` is a marker. A text that holds JSON with a credential in it is therefore hidden whole, as `redact` does. One in which nothing was hidden stays as written.

It also looks behind escapes such as `\u000a`, `\/` and `%2F`. A text that hides something there is shown with its escapes read.

It does not know the names of other machines or people, a network share such as `\\server\share`, a raw key without a known prefix, such as 64 hex digits, or a field written without quotes (`ip_address=…`), a password of letters only included. A user name in plain prose ("built by max") stays. A letter, a colon and a backslash read as a Windows path, except in front of `\mathbb{…}` and the like, so another formula can become `[local path N]`. `redact`, `redactText` and `redactForShare` do not apply these further rules.

## Corpus

`scripts/redaction-corpus.json` holds the must-flag and must-not-flag cases.
`pnpm redaction:corpus` runs the core over every case and exits 1 on any miss.
Add a case whenever a real trace shows a false positive or a leak.
The corpus includes the agent-inspect safety corpus (MIT, commit 3c3cbeda) with its notice.

## Substring consumers

Import `CREDENTIAL_DETECTORS`, `PERSONAL_DATA_DETECTORS` and `matchValueDetector` from
`@tangle-network/agent-eval/redaction`. Visit the catalogs in order. For each detector,
match the current text with `{ numericPolicy: 'conservative' }`, replace its UTF-16 ranges
from right to left, then continue with the next
detector. The iterator clones regex state, honors the detector's shared accept callback,
and returns secret-only ranges for serialized credential fields. It never returns matched
values. A credential hit inside a quoted field or environment assignment covers its entire value,
including spaces and escaped quotes. Long detected assignment tokens are consumed
to their delimiter. This prevents a marker from hiding an unredacted suffix on rescan.
This preserves JSON syntax and citations; `redactText` keeps its conservative
whole-string credential behavior.

The catalog owns credential thresholds, numeric classification and Luhn validation.
Conservative scanning consumes UUIDs before scanning their gaps and preserves complete
decimal costs and ISO times. Formatted contact/card rules match independently of adjacent
numbers or costs. Every untyped bare number in the contact-number range is
private; a prefix alone is not evidence of an epoch. Core redaction keeps its existing
formatted-number defaults. Both policies use the same classification and Luhn owner. Local denylist loading, fuzzy matching, counters and post-redaction rescan/refusal
remain the consumer's responsibility. A catalog match alone is not a share-safety verdict.
