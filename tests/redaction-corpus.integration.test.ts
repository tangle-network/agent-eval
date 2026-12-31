import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { expect, it, onTestFinished, vi } from 'vitest'
import {
  assessShareSafety,
  CREDENTIAL_DETECTORS,
  matchValueDetector,
  redact,
  redactForPage,
  redactForShare,
  redactText,
} from '../src/trace/redact'
import { launchQuarterScenario } from '../src/world/launch-quarter'

it('holds every corpus case: credentials, personal data, numbers read aloud, known secrets and known numbers', () => {
  // The corpus command itself, as `pnpm redaction:corpus` runs it: it exits 1 on any miss and prints each one.
  const script = fileURLToPath(new URL('../scripts/redaction-corpus.ts', import.meta.url))
  const output = execFileSync(process.execPath, ['--import', 'tsx', script], {
    encoding: 'utf8',
    timeout: 60000,
  })
  const [, held, total] = /^(\d+)\/(\d+) checks hold$/m.exec(output) ?? []
  expect(output).not.toContain('MISS')
  expect(Number(held)).toBe(Number(total))
  expect(Number(total)).toBeGreaterThan(400)
}, 65000)

it("removes a caller's number from a call record however the call wrote it, before the record is shared", () => {
  // One caller's turns as a voice call records them: the number typed, read in groups, read aloud digit by digit, and
  // sent to a tool in a query string.
  const caller = '+12025550143'
  const record = {
    turns: [
      { role: 'user', text: 'my number is two oh two, five five five, oh one four three' },
      { role: 'assistant', text: 'Thanks, I have (202) 555-0143. Is that right?' },
      { role: 'user', text: 'yes, 202.555.0143' },
    ],
    toolCalls: [
      { name: 'lookup', url: 'https://crm.example.test/find?phone=%2B1%20202%20555%200143' },
    ],
  }
  const shared = redactForShare(record, { profile: 'share', knownSecrets: [caller] })
  expect(shared.verdict.status).not.toBe('UNSAFE')
  const text = JSON.stringify(shared.value)
  for (const leak of ['555', '0143', 'oh one four three', '202']) expect(text).not.toContain(leak)
  expect(shared.report.byDetector['known-secret']).toBe(3)
  expect(shared.report.byDetector['spoken-number']).toBe(1)
  // The words around the number survive, so a judge still reads the conversation.
  expect(text).toContain('Is that right?')
  expect(redactText('the price was nineteen ninety-nine', { knownSecrets: [caller] })).toBe(
    'the price was nineteen ninety-nine',
  )
})

it('a truncated private key span in serialized text leaves the text parseable when replaced in place', () => {
  // A tool output quoting a key cut off before its END line, stored the way archives keep it: a JSON event serialized
  // inside another JSON line, so its quotes arrive escaped as \" and its line breaks as \\n. A consumer that redacts in
  // place slices the spans `matchValueDetector` returns, so each span must end before the escape of the closing quote.
  const event = {
    tool: 'shell',
    output: 'cat deploy.pem\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAzTRUNCATED',
  }
  const line = JSON.stringify({ event: JSON.stringify(event), next: 'kept' })
  const inPlace = (text: string): string => {
    const detector = CREDENTIAL_DETECTORS.find((rule) => rule.id === 'private-key')
    if (!detector) throw new Error('private-key detector missing')
    const spans = [...matchValueDetector(text, detector)]
    expect(spans).toHaveLength(1)
    return spans.reduceRight(
      (out, { start, end }) => `${out.slice(0, start)}[REDACTED:private-key]${out.slice(end)}`,
      text,
    )
  }
  const redacted = inPlace(line)
  expect(redacted).not.toContain('MIIEow')
  const outer = JSON.parse(redacted) as { event: string; next: string }
  expect(outer.next).toBe('kept')
  const inner = JSON.parse(outer.event) as { tool: string; output: string }
  expect(inner).toEqual({ tool: 'shell', output: 'cat deploy.pem\n[REDACTED:private-key]' })
  // A complete key is still removed through its END line, and the text after it survives.
  expect(
    inPlace('before -----BEGIN EC PRIVATE KEY-----\nAAAA\n-----END EC PRIVATE KEY----- after'),
  ).toBe('before [REDACTED:private-key] after')
  // Whole-value redaction is unchanged: a string holding a credential is replaced whole.
  expect(redactText(line)).toBe('[REDACTED:private-key]')
})

it('hides a whole object or list under a personal field, and the scan finds one left there', () => {
  const personal = {
    shipping_address: { street: '12 Elm Road', city: 'Leeds', floor: 3, lines: ['Flat 2'] },
    date_of_birth: new Date(0),
  }
  const ids = { user_id: ['u-77', 78, { plan: 'pro' }], account_id: { plan: 'pro' } }
  const hidden = '[REDACTED:personal-data-key]'
  const alias = expect.stringMatching(/^\[ID:[0-9a-f]{12}\]$/)
  for (const cleared of [
    redact({ ...personal, ...ids }, { profile: 'share' }),
    redactForPage({ ...personal, ...ids }),
  ]) {
    expect.soft(cleared.value).toEqual({
      shipping_address: { street: hidden, city: hidden, floor: hidden, lines: [hidden] },
      date_of_birth: hidden,
      user_id: [alias, alias, { plan: 'pro' }],
      account_id: { plan: 'pro' },
    })
    expect.soft(assessShareSafety(cleared.value, { profile: 'share' }).status).toBe('SAFE')
  }
  expect.soft(assessShareSafety(personal, { profile: 'share' }).status).toBe('UNSAFE')
  expect.soft(assessShareSafety(ids, { profile: 'share' })).toMatchObject({
    status: 'SAFE_WITH_WARNINGS',
    findings: [{ category: 'identifier', paths: ['/user_id/0', '/user_id/1'] }],
  })
  expect(redact(personal).value).toEqual(personal)
})

it('takes the texts and no numbers from a group under an email field, and only to share it', () => {
  const hidden = '[REDACTED:personal-data-key]'
  const tool = {
    send_email: {
      description: 'Sends one message',
      args: { to: ['the whole office'], retries: 3 },
      addedAt: new Date(0),
    },
  }
  // A private trace keeps what a tool of that name did, and still loses a real address.
  expect.soft(redact(tool).value).toEqual(tool)
  expect.soft(assessShareSafety(tool).status).toBe('SAFE')
  expect
    .soft(redact({ send_email: { said: 'wrote to synthetic.person@example.com today' } }).value)
    .toEqual({ send_email: { said: 'wrote to [REDACTED:email] today' } })
  expect.soft(redact({ email: 'at the office' }).value).toEqual({ email: hidden })

  const { email } = launchQuarterScenario.key.levers
  const alias = expect.stringMatching(/^\[ID:[0-9a-f]{12}\]$/)
  const group = { ...tool, email: { phone: 5550143, account_id: 78, opens: 40 } }
  for (const shared of [
    redactForShare({ group, lever: { email } }, { profile: 'share' }),
    redactForPage({ group, lever: { email } }),
  ]) {
    expect.soft(shared.value).toEqual({
      group: {
        send_email: {
          description: hidden,
          args: { to: [hidden], retries: 3 },
          addedAt: new Date(0),
        },
        email: { phone: hidden, account_id: alias, opens: 40 },
      },
      lever: { email },
    })
    expect.soft(shared.verdict.status).toBe('SAFE')
  }
  expect.soft(assessShareSafety(tool, { profile: 'share' }).status).toBe('UNSAFE')
  expect.soft(assessShareSafety({ email }, { profile: 'share' }).status).toBe('SAFE')

  // The same inside a line of text, and whole when the JSON is cut short.
  const line = redactForPage('sent {"email": {"to": "the whole office", "opens": 40}} on').value
  expect.soft(line).toBe(`sent {"email": {"to":"${hidden}","opens":40}} on`)
  const cut = redactForPage('sent {"email": {"opens": 40, "to": "the whole off').value
  expect(cut).toBe(`sent {"email": "${hidden}"`)
})

it('clears a text or a whole document for a page with one call, and leaves other callers alone', () => {
  const line = 'read \u001b[31m/workspace/customer/a.txt\u001b[0m, then GET /api/v1/users'
  expect(redactForPage(line)).toMatchObject({
    value: 'read [local path 1], then GET /api/v1/users',
    verdict: { status: 'SAFE' },
  })
  const step: Record<string, unknown> = { said: line, 'at /workspace/customer/a.txt': 1 }
  step.self = step
  expect(redactForPage({ step, api_key: 'planted' }).value).toEqual({
    step: {
      said: 'read [local path 1], then GET /api/v1/users',
      'at [local path 1]': 1,
      self: '[REDACTED:circular]',
    },
    api_key: '[REDACTED:credential-key]',
  })
  // Code keeps its colour codes and escaped slashes when nothing private is behind them.
  const code = String.raw`print("\x1b[31mred", /a\/b/)`
  expect(redactForPage(code).value).toBe(code)
  expect(redactForShare(line, { profile: 'share' }).value).toBe(line)
})

/** The names a machine has are its own, so a test gives it some. */
function onMachine(username: string, hostname: string): void {
  const builtin = process.getBuiltinModule
  const named = vi.spyOn(process, 'getBuiltinModule').mockImplementation(((id: string) =>
    id === 'node:os'
      ? {
          ...builtin.call(process, 'node:os'),
          homedir: () => `/home/${username}`,
          hostname: () => hostname,
          userInfo: () => ({ username }),
        }
      : builtin.call(process, id)) as typeof process.getBuiltinModule)
  onTestFinished(() => named.mockRestore())
}

it('takes no ordinary word on a page for a name or a path of the machine', () => {
  onMachine('claude', 'max')
  const ordinary = [
    'claude-opus-5-6 beat the arm claude, and max-width: 3 is the max',
    'about ~3/4 of tasks at ~100/s',
    String.raw`$f:\mathbb{R}\to\mathbb{R}$`,
  ]
  for (const text of ordinary) expect.soft(redactForPage(text).value).toBe(text)
  const telling = [
    ['claude@max:~/notes.txt', '[local name]@[local name]:[local path 1]'],
    ['user: claude, host=max', 'user: [local name], host=[local name]'],
    ['github.example/claude/app', 'github.example/[local name]/app'],
    ['~claude/notes.txt', '[local path 1]'],
  ]
  for (const [text, shown] of telling) expect.soft(redactForPage(text).value).toBe(shown)
})

it('keeps a name its caller declares, though the machine has the same one', () => {
  onMachine('ada', 'relay-7')
  const said = 'relay-7 passed the turn to user ada'
  expect(redactForPage(said).value).toBe('[local name] passed the turn to user [local name]')
  expect(redactForPage(said, { keep: ['Ada', 'relay-7'] }).value).toBe(said)
})

it('keeps a place on a board under `token`, and no other object of numbers under a credential', () => {
  for (const text of ['{"token":{"x":3,"y":4}}', 'moved {"token": {"x": 3, "y": 4}} to the edge']) {
    expect.soft(redactForPage(text).value).toBe(text)
  }
  for (const text of [
    '{"credentials":{"pin":4321}}',
    'got {"password": {"pin": 4321}} back',
    '{"token":{"0":4321,"1":4321}}',
    '{"token":{"pin":"4321"}}',
  ]) {
    expect.soft(redactForPage(text).value).not.toContain('4321')
  }
})

it('hides a text that holds JSON under a personal field whole', () => {
  const page = redactForPage({
    shipping_address: '{"street":"12 Elm Road","city":"Leeds"}',
    user_id: '["u-77"]',
    contact: '{"email":["at the office"],"plan":"pro"}',
    log: 'sent {"shipping_address": {"street": "12 Elm Road"}, "user_id": ["u-77"]} on',
    login: 'password: Hunter2 opened it, and password: string is a type',
  })
  const shown = JSON.stringify(page.value)
  for (const value of ['Elm Road', 'Leeds', 'u-77', 'at the office', 'Hunter2']) {
    expect.soft(shown).not.toContain(value)
  }
  expect.soft(shown).toContain('pro')
  expect.soft(page.value.login).toContain('password: string is a type')
  expect(page.verdict.status).toBe('SAFE')
})
