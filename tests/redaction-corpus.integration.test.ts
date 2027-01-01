import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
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
  type ShareSafetyVerdict,
} from '../src/trace/redact'
import { launchQuarterScenario } from '../src/world/launch-quarter'

/** The least processor time of three runs in ms. Unlike the clock, it leaves out other work. */
const cpuMs = (run: () => void): number => {
  const times = [0, 1, 2].map(() => {
    const start = process.cpuUsage()
    run()
    const { user, system } = process.cpuUsage(start)
    return (user + system) / 1_000
  })
  return Math.min(...times)
}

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

it('finds a token whose first part holds the start of another one', () => {
  // `{"alg":"HS256","kid":"a^Ȑ"}` in base64url, with a made-up second and third part.
  const header = Buffer.from('{"alg":"HS256","kid":"a^\u0210"}').toString('base64url')
  expect(header.lastIndexOf('eyJ')).toBeGreaterThan(0)
  const token = [header, 'Madeup0Madeup1', 'Madeup2Madeup3'].join('.')
  const detector = CREDENTIAL_DETECTORS.find((rule) => rule.id === 'jwt')!
  for (const before of ['got ', 'production', 'keyJson_']) {
    const [span, ...more] = matchValueDetector(`${before}${token} back`, detector)
    expect(more).toEqual([])
    expect(span!.start).toBeLessThanOrEqual(before.length)
    expect(span!.end).toBe(before.length + token.length)
    expect(redactText(`${before}${token} back`)).toBe('[REDACTED:jwt]')
  }
})

it('has no detector that looks back over a whole run of letters from every one of them', () => {
  // Safari does that unless the pattern first looks ahead for its own first letters. Node does not show it.
  const lookBehinds = CREDENTIAL_DETECTORS.flatMap(({ pattern, substringPattern }) =>
    [pattern, ...(substringPattern ? [substringPattern] : [])].flatMap(({ source }) => [
      ...source.matchAll(/(.{0,7})\(\?<[!=][^)]*[*+]/g),
    ]),
  )
  expect(lookBehinds.map(([, before]) => before)).toEqual(['(?=eyJ)'])
})

it('takes a private key to its end, or a cut one to the end of the text, whatever its lines hold', () => {
  const detector = CREDENTIAL_DETECTORS.find((rule) => rule.id === 'private-key')!
  const line = (start: string) => `${start}${'Madeup0Madeup1Madeup2'.repeat(4)}`.slice(0, 64)
  // The last ones cannot begin a line of a real key, and are hidden with it all the same.
  const starts = ['AKIA', 'AIza', 'eyJ', 'sk', 'ghp', 'hf', 'sk-', 'ghp_', 'hf_', 'npm_', 'xoxb-']
  for (const lineBreak of ['\n', '\r\n', '\\n', '\\r\\n']) {
    for (const start of starts) {
      const begin = ['-----BEGIN ', 'PRIVATE KEY-----'].join('')
      const cut = [begin, line(''), line(start), line('Q')].join(lineBreak)
      const whole = [cut, ['-----END ', 'PRIVATE KEY-----'].join('')].join(lineBreak)
      expect([...matchValueDetector(`a ${whole} b`, detector)]).toEqual([
        { start: 2, end: 2 + whole.length },
      ])
      expect([...matchValueDetector(`a ${cut}`, detector)]).toEqual([
        { start: 2, end: 2 + cut.length },
      ])
    }
  }
})

it('reads a cut-off key in a time that grows with its length, not with the square of it', () => {
  const detector = CREDENTIAL_DETECTORS.find((rule) => rule.id === 'private-key')!
  const time = (length: number) => {
    const text = `-----BEGIN RSA PRIVATE KEY-----${'\\'.repeat(length)}x`
    return cpuMs(() =>
      expect([...matchValueDetector(text, detector)]).toEqual([{ start: 0, end: text.length }]),
    )
  }
  time(4_000)
  // Eight times the text: about 8 times as long, and 64 times with the square.
  expect(time(32_000) / time(4_000)).toBeLessThan(25)
}, 240_000)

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

/** All that is found: a field that holds content, which is a warning and no private value. */
const onlyContent = (profile: ShareSafetyVerdict['profile'], ...paths: string[]) => ({
  status: 'SAFE_WITH_WARNINGS',
  profile,
  findings: [
    {
      category: 'raw-content',
      detector: 'raw-content-key',
      severity: 'warning',
      count: paths.length,
      paths,
    },
  ],
  unreadable: [],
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
  expect.soft(assessShareSafety(tool)).toEqual(onlyContent('default', '/send_email/args'))
  const { args, ...withoutArgs } = tool.send_email
  expect.soft(assessShareSafety({ send_email: withoutArgs }).status).toBe('SAFE')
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
    expect.soft(shared.verdict).toEqual(onlyContent('share', '/group/send_email/args'))
  }
  // The same without `args`, whose content now stands under a name that says nothing.
  const plain = { send_email: { ...withoutArgs, sent: args }, email: group.email }
  for (const shared of [
    redactForShare({ group: plain, lever: { email } }, { profile: 'share' }),
    redactForPage({ group: plain, lever: { email } }),
  ]) {
    expect.soft(shared.verdict).toMatchObject({ status: 'SAFE', findings: [] })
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

type Corpus = typeof import('../scripts/redaction-corpus.json')

it('hides on a page whatever `redact` hides, wherever a name of the machine stands', () => {
  onMachine('max', 'mac-7')
  const corpus = JSON.parse(
    readFileSync(new URL('../scripts/redaction-corpus.json', import.meta.url), 'utf8'),
  ) as Corpus
  const withoutMarkers = (text: string) =>
    text.replace(/\[(?:REDACTED|ID):[^\]]*\]|\[local (?:name|path \d+)\]/g, ' ')
  const leaks: string[] = []
  /** Every word that `redact` removes is gone from the page too. */
  const check = (value: unknown, knownSecrets: string[] = []) => {
    const written = (item: unknown) => (typeof item === 'string' ? item : JSON.stringify(item))
    const plain = withoutMarkers(written(redact(value, { profile: 'share', knownSecrets }).value))
    const page = withoutMarkers(written(redactForPage(value, { knownSecrets }).value))
    for (const word of written(value).match(/[\p{L}\p{N}]{4,}/gu) ?? []) {
      if (!plain.includes(word) && page.includes(word)) {
        leaks.push(`${word} of ${written(value).slice(0, 120)}`)
      }
    }
  }
  const withNames = (text: string) => {
    const words = [...text.matchAll(/[\p{L}\p{N}]{2,}/gu)].slice(0, 12)
    return ['max', 'mac-7'].flatMap((name) => [
      `${name} wrote ${text}`,
      ...words.map(
        ({ 0: word, index }) => text.slice(0, index) + name + text.slice(index + word.length),
      ),
    ])
  }
  const texts = [
    ...corpus.values.mustFlag.map(({ parts }) => parts.join('')),
    ...corpus.values.mustNotFlag,
    'postgres://max:Secret1@db',
    'ann@mac-7.example.com',
    'opened file:///home/ann@mail.example.com/key and /home/max/ann@mail.example.com/key',
    'https://files.example.com/x?file=/home/max/a.txt&token=abcd1234efgh',
    String.raw`{"to":"ann\u0040mac-7.example.com"} and ann%40mac-7.example.com`,
    'ann@\u001b[1mmac-7\u001b[0m.example.com',
    '{"card":4111111111111111,"user_id":"u-1"}',
  ]
  for (const text of texts) {
    for (const variant of [text, ...withNames(text)]) check(variant)
    check(JSON.stringify({ note: text, user_id: 'u-1' }))
    if (/^\d+$/.test(text)) check(`{"card":${text},"user_id":"u-1"}`)
  }
  const { secret, texts: secretTexts } = corpus.knownSecrets
  for (const { text } of secretTexts) check(text, [secret])
  for (const { text, value } of corpus.knownNumbers.cases) check(text, [value])
  for (const known of ['max-and-Leeds', 'Leeds on mac-7']) {
    check(`the word is ${known}, said once`, [known])
    check(JSON.stringify({ word: known, user_id: 'u-1' }), [known])
  }
  for (const { value } of [...corpus.agentInspect.cases, ...corpus.objectCases.cases]) {
    check(value)
    check(JSON.stringify(value))
  }
  const personal = ['shipping_address', 'phone', 'email', 'user_id']
  for (const key of [...corpus.keys.mustRedact.map((item) => item.key), ...personal]) {
    for (const where of ['', '/var/run/secrets/', '/home/max/', 'max/', 'mac-7 ']) {
      check({ [where + key]: 'opened in Leeds' })
      check({ [where + key]: { street: 'Leeds', by: ['Leeds'] } })
      check({ [where + key]: { 'Leeds@mac-7': 1 } })
    }
  }
  expect(leaks).toEqual([])

  // What `redact` cannot see behind an escape or a colour code goes as well.
  expect
    .soft(redactForPage(String.raw`to ann%40mac-7.example.com or ann\u0040mac-7.example.com`).value)
    .not.toContain('ann')
  expect(redactForPage('ann@\u001b[1mmac-7\u001b[0m.example.com').value).not.toContain('ann')
}, 120_000)

it('hides private values that stand as keys, and leaves the words of a schema', () => {
  const byKey = {
    requests_by_ip: { '203.0.113.7': 12 },
    mobile: { '5550109999': 'home', work: 'no' },
    email: { 'ann@intranet': { opens: 3 }, subject: { opens: 4 } },
  }
  for (const { value } of [redact(byKey, { profile: 'share' }), redactForPage(byKey)]) {
    const shown = JSON.stringify(value)
    for (const key of ['203.0.113.7', '5550109999', 'ann@intranet']) {
      expect.soft(shown).not.toContain(key)
    }
    expect.soft(shown).toContain('"subject":{"opens":4}')
    expect.soft(assessShareSafety(value, { profile: 'share' }).status).toBe('SAFE')
  }
  for (const [name, group] of Object.entries(byKey)) {
    const bare = { [name]: Object.fromEntries(Object.keys(group).map((key) => [key, true])) }
    expect.soft(assessShareSafety(bare, { profile: 'share' }).status, name).toBe('UNSAFE')
  }
  const { email } = byKey
  expect.soft(redact({ email }).value).toEqual({ email })
  const schema = { email: { type: 'string' }, phone: { type: 'object' } }
  expect.soft(redact(schema, { profile: 'share' }).value).toEqual(schema)
  expect(assessShareSafety(schema, { profile: 'share' }).status).toBe('SAFE')

  // The redaction and the check read the same thing in a text that is encoded.
  const encoded = Buffer.from('{"shipping_address":{"street":"Elm Road"}}').toString('base64')
  const uri = redactForShare(`data:application/json;base64,${encoded}`, { profile: 'share' })
  expect(uri).toMatchObject({ value: '[REDACTED:data-uri-payload]', verdict: { status: 'SAFE' } })
})

it('knows a private key by what was written, and leaves the numbered parts of an address', () => {
  onMachine('max', 'mac-7')
  const mail = redactForPage({ email: { 'ann@mac-7': { opens: 3 }, user_id: { 'bob@mac-7': 1 } } })
  expect.soft(JSON.stringify(mail.value)).not.toMatch(/ann|bob/)
  expect.soft(JSON.stringify(mail.value)).toContain('{"opens":3}')
  expect.soft(mail.verdict.status).toBe('SAFE')

  const address = { line1: '12 Elm Road', address_line_2: 'Flat 2', LS1: 'north', '203.0.113.7': 1 }
  const hidden = '[REDACTED:personal-data-key]'
  for (const { value } of [
    redact({ shipping_address: address }, { profile: 'share' }),
    redactForPage({ shipping_address: address }),
  ]) {
    expect.soft(value.shipping_address).toEqual({
      line1: hidden,
      address_line_2: hidden,
      [`${hidden}#1`]: hidden,
      [`${hidden}#2`]: hidden,
    })
  }
})

it('numbers many hidden keys in a time that grows with how many there are', () => {
  const time = (count: number) => {
    const people = Object.fromEntries(
      Array.from({ length: count }, (_, index) => [`a${index}@example.com`, index]),
    )
    let keys: string[] = []
    const spent = cpuMs(() => {
      keys = Object.keys(redactForPage(people).value)
    })
    expect(keys).toHaveLength(count)
    expect(keys.slice(0, 2)).toEqual(['[REDACTED:email]', '[REDACTED:email] (2)'])
    return spent
  }
  time(1_000)
  // Ten times the keys: about ten times as long, and a hundred times if each looked at all others.
  const few = time(3_000)
  expect(time(30_000) / few).toBeLessThan(25)
}, 240_000)

it('takes words that end in `sk-` for words, and counts the texts that are lost whole', () => {
  const plan = '{"name":"risk-assessment-summary","by":"desk-ant-colony-optimization"}'
  expect.soft(redactText(plan)).toBe(plan)
  expect.soft(redactForPage(plan)).toMatchObject({ value: plan, hiddenTexts: 0 })
  // Numbered tasks one after the other, a year, a date and an id make no key of them either.
  for (const words of [
    'task-1task-2task-3task-4',
    'risk-assessment-2026-summary',
    'desk-ant-colony-2026-optimization',
    'disk-usage-report-20260101',
    'task-550e8400-e29b-41d4-a716-446655440000',
  ]) {
    expect.soft(redactText(words)).toBe(words)
  }
  const key = ['sk-', 'proj-abcdEFGH1234ijklMNOP5678qrst'].join('')
  const codes = [`\u001b[32m${key}`, `\u001b[?25h${key}`, `\u001b[?2004l${key}`]
  for (const text of [key, `API key${key}`, String.raw`one\n${key}`, `%3a${key}`, ...codes]) {
    expect.soft(redactText(text), text.slice(0, 8)).toBe('[REDACTED:provider-key]')
  }
  // After an escape or a terminal code it needs no digit, and after a word these three no long part.
  const letters = ['sk-', 'abcdefghijklmnopqrst'].join('')
  for (const before of ['\u001b[32m', '\u001b[?25h', String.raw`one\n`]) {
    expect.soft(redactText(before + letters)).toBe('[REDACTED:provider-key]')
  }
  const broken = ['sk-', 'tan-', 'Madeup0Madeup1_Madeup2-Madeup3_Madeup4Made5'].join('')
  expect.soft(redactText(`the key${broken}`)).toBe('[REDACTED:tangle-key]')
  const uuid = ['sk-', 'lf-', '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d'].join('')
  expect.soft(redactText(`the key${uuid}`)).toBe('[REDACTED:provider-key]')
  const short = ['sk-', 'Madeup0_Made1-Madeup2x'].join('')
  expect.soft(redactText(`the key${short}`)).toBe('[REDACTED:provider-key]')
  // A field that goes by its name, and an address that was the whole text, took nothing else along.
  const page = redactForPage({
    log: `{"at":1,"said":"${key}"}`,
    said: [`it used ${key}`, 'nothing private'],
    from: 'synthetic.person@example.com',
    api_key: key,
  })
  expect(page).toMatchObject({
    value: { log: '[REDACTED:provider-key]', said: ['[REDACTED:provider-key]', 'nothing private'] },
    hiddenTexts: 2,
  })
})

it('reads a long line full of words that end in `sk-` in a time that grows with its length', () => {
  const keys = CREDENTIAL_DETECTORS.filter(({ pattern }) => pattern.source.includes('sk-'))
  expect(keys.map(({ id }) => id)).toEqual(['anthropic-key', 'tangle-key', 'provider-key'])
  const time = (length: number) => {
    const words = ['ask-', 'ask-ant-', 'ask-tan-', `ask-${'b'.repeat(63)}_`]
    const texts = words.map((word) => word.repeat(length / word.length))
    return cpuMs(() => {
      for (const text of texts) {
        for (const { id, pattern } of keys) expect(pattern.test(text), id).toBe(false)
      }
    })
  }
  time(16_000)
  // Eight times the text: about 8 times as long, and 64 times with the square.
  expect(time(160_000) / time(20_000)).toBeLessThan(25)
}, 240_000)

it('hides an object or a list of tokens from `share` up, and no record of how many there were', () => {
  const held = {
    session_tokens: { abc123def456: true },
    tokens: ['abc123def456'],
    refreshTokens: [{ value: 'abc123def456', uses: 3 }],
  }
  const text = JSON.stringify(held)
  const safe = { status: 'SAFE', profile: 'share', findings: [], unreadable: [] }
  for (const [{ value, verdict }, expected] of [
    [redactForShare(held, { profile: 'share' }), safe],
    [redactForPage(held), safe],
    [redactForPage(text), safe],
    [redactForPage({ said: `got ${text} back` }), safe],
    [redactForPage({ text }), onlyContent('share', '/text')],
    [redactForPage({ text: `got ${text} back` }), onlyContent('share', '/text')],
  ] as const) {
    expect.soft(JSON.stringify(value)).not.toContain('abc123def456')
    expect.soft(verdict).toEqual(expected)
  }
  expect.soft(assessShareSafety(held, { profile: 'share' }).status).toBe('UNSAFE')
  // A private trace keeps the text tokens that a model reports beside its probabilities, and hides
  // the tokens of logins as it hides one of them.
  const marker = '[REDACTED:credential-key]'
  const logins = { session_tokens: marker, refreshTokens: marker }
  expect.soft(redact(held).value).toEqual({ ...held, ...logins })
  expect
    .soft(assessShareSafety(held).findings)
    .toMatchObject([{ category: 'credential', count: 2 }])
  for (const name of [
    'accessToken',
    'session_token',
    'AUTH_TOKEN',
    'oauthToken',
    'GITHUB_TOKEN',
    'passwordResetToken',
    'invite_token',
    'bot-token',
    'telegramBotToken',
    'slackbot_token',
  ]) {
    for (const key of [name, name + (name.endsWith('N') ? 'S' : 's')]) {
      for (const value of ['abc,def', ['abc'], { 'some-name': 1 }]) {
        expect.soft(redact({ [key]: value }).value, key).toEqual({ [key]: marker })
      }
    }
  }
  expect.soft(redactText('{"access_tokens": "abcdef"}')).toBe('[REDACTED:json-secret]')
  expect.soft(redactText('AUTH_TOKENS=abc123def456ghi')).toBe('[REDACTED:secret-assignment]')

  const counts = {
    max_tokens: 4_096,
    inputTokens: 5,
    session_tokens: 5_000,
    reset_tokens: 5_000,
    'x-ratelimit-reset-tokens': '6ms',
    preset_tokens: 'none left',
    chatbotTokens: '1200',
    robot_tokens: { input: 5, output: 7 },
    paid_tokens: 'none left',
    total_tokens: null,
    top_tokens: [11, 12],
    // As OpenCode and Runtime write them.
    tokens: { input: 5, cache: { read: 2, write: null }, cacheBreakdownKnown: false },
    usage: { prompt_tokens: 9, prompt_tokens_details: { cached_tokens: 2 } },
    usageMetadata: { promptTokensDetails: [{ modality: 'TEXT', tokenCount: 5 }] },
    attempts: [{ tokens: { status: 'unknown', reason: 'the method did not return usage' } }],
    fields: { max_tokens: { type: 'integer', description: 'an upper limit' } },
  }
  const written = JSON.stringify(counts)
  for (const profile of ['default', 'share'] as const) {
    expect.soft(redact(counts, { profile }).value).toEqual(counts)
    expect.soft(assessShareSafety(counts, { profile }).status).toBe('SAFE')
  }
  expect.soft(redactText('MAX_SESSION_TOKENS=4096')).toBe('MAX_SESSION_TOKENS=4096')
  for (const value of [counts, written, `used ${written} so far`]) {
    expect.soft(redactForPage<unknown>(value).value).toEqual(value)
  }
})

it('finds a quoted field of a credential in a text by any name, and a list under it', () => {
  const gone = 'Madeup0Madeup1'
  for (const field of ['access_token', '/run/secrets/access_token', 'reset_tokens', 'api_key']) {
    for (const value of [`"${gone}"`, `["${gone}"]`, `[\n  "a b c d",\n  "${gone}"\n]`]) {
      const text = `got {"${field}": ${value}} back`
      expect.soft(redactText(text), text).toMatch(/^\[REDACTED:[\w-]+\]$/)
      expect.soft(redactForPage(text).value, text).not.toContain(gone)
    }
  }
  // What `redact` hides in an object, a page hides in a text: here by the last part of a path.
  const held = { '/run/secrets/access_token': { [gone]: 1 }, 'home/ann/phone': 'at the office' }
  const page = redactForPage(`got ${JSON.stringify(held)} back`).value
  expect.soft(page).toContain('credential-key')
  expect.soft(page).not.toMatch(/Madeup|office/)

  // In place, all of the list goes and the text can still be read.
  const list = CREDENTIAL_DETECTORS.find(({ id }) => id === 'json-secret-list')!
  const text = JSON.stringify({ access_tokens: [gone, 'Madeup2, "Madeup3"', 'x'], next: ['kept'] })
  const [{ start, end }, ...more] = [...matchValueDetector(text, list)] as [
    { start: number; end: number },
  ]
  expect.soft(more).toEqual([])
  expect
    .soft(JSON.parse(`${text.slice(0, start)}[gone]${text.slice(end)}`))
    .toEqual({ access_tokens: ['[gone]'], next: ['kept'] })

  for (const honest of [
    '{"token": ["the", " cat"], "access_token": [], "secret": [1, 2]}',
    '{"access_token": ["[REDACTED:credential-key]"], "password": ["$DB_PASSWORD"]}',
    '{"password": ["must not be left empty"]}',
    '{"exports": {"./credentials": "./dist/credentials.js", "./token": ["./dist/token.js"]}}',
    '{"src/main.ts": ["formatted"], "x-ratelimit-reset-tokens": "6ms"}',
    '{"chatbotTokens": "1200", "robot_tokens": {"input": 5}}',
    '{"/forgot-password": "pages/forgot", "app/password": ["app/reset/[id]/page.tsx"]}',
    '{"tests/api-key": "passed", "app/credentials": "^1.2.3", "packages/secret": "workspace:*"}',
    '{"/v1/secret": ["GET",\n "PUT"], "/login/password": "POST", "credentials": ["omit", "include"]}',
    '{"credentials":["same-origin"]}',
    '{"requestCredentials": ["omit", "include", "same-origin"]}',
  ]) {
    expect.soft(redactText(honest)).toBe(honest)
  }

  // The same words and places hide nothing else.
  for (const secret of [
    '{"password": "passed"}',
    '{"password": "pages/forgot"}',
    '{"/run/secrets/password": "passed"}',
    '{"secret/data/app/password": ["modified"]}',
    '{"/run/secrets/password":["same-origin"]}',
    '{"/run/secrets/password": ["GET", "PUT"]}',
    '{"password":["same-origin"]}',
    '{"api_keys": ["GET"]}',
    `{"/v1/secret": ["GET", "${gone}"]}`,
    `{"tests/api-key": ["passed",\n "${gone}"]}`,
    `{"app/password": "app/${gone}"}`,
    `{"/forgot-password": "pages/forgot", "password": "${gone}"}`,
    `{"chatbot_token": "${gone}", "chatbotTokens": "1200"}`,
    `{"telegramBotTokens": ["${gone}"]}`,
  ]) {
    expect.soft(redactText(secret), secret).toMatch(/^\[REDACTED:[\w-]+\]$/)
    expect.soft(assessShareSafety(secret).status, secret).toBe('UNSAFE')
  }
})

it('treats one credential and several alike, in an object, in a text and on a page', () => {
  const gone = 'Madeup0Madeup1'
  const values = [gone, [gone], { db: gone }, [1, gone], [null, gone], [[gone]], { a: { b: gone } }]
  for (const name of [
    'passwords',
    'secrets',
    'dbSecrets',
    'api_keys',
    'apiKeys',
    'private_keys',
    'accessKeys',
    'signing_key',
    'signingKeys',
    'encryption_key',
    'encryption_keys',
    'masterKey',
    'master_keys',
    'passphrases',
    'credentials',
    '/run/secrets/passwords',
  ]) {
    for (const value of values) {
      const held = { [name]: value, next: 'kept' }
      const text = JSON.stringify(held)
      expect
        .soft(redact(held).value, text)
        .toEqual({ ...held, [name]: '[REDACTED:credential-key]' })
      expect.soft(assessShareSafety(held).status, text).toBe('UNSAFE')
      expect.soft(redactForPage(held).value, text).toMatchObject({ next: 'kept' })
      expect.soft(JSON.stringify(redactForPage(held).value), text).not.toContain(gone)
      for (const said of [
        text,
        JSON.stringify({ log: text }),
        JSON.stringify({ log: JSON.stringify(held, null, 2) }),
      ]) {
        expect.soft(redactText(`got ${said}`), said).toMatch(/^\[REDACTED:[\w-]+\]$/)
        expect.soft(redactForPage(`got ${said}`).value, said).not.toContain(gone)
        // In place, the text can still be read, and the fields beside it stay.
        let shown = said
        let from = said.length
        const found = CREDENTIAL_DETECTORS.filter(({ id }) => id.startsWith('json-secret'))
          .flatMap((detector) => [...matchValueDetector(said, detector)])
          .sort((a, b) => b.start - a.start)
        for (const { start, end } of found) {
          if (end > from) continue
          shown = `${shown.slice(0, start)}[gone]${shown.slice(end)}`
          from = start
        }
        expect.soft(shown, said).not.toContain(gone)
        expect.soft(shown, said).toContain('kept')
        expect.soft(() => JSON.parse(shown), said).not.toThrow()
      }
    }
  }

  const counts = { secrets: 3, passwords: 0, apiKeys: true, private_keys: null }
  for (const profile of ['default', 'share'] as const) {
    expect.soft(redact(counts, { profile }).value).toEqual(counts)
  }
  expect.soft(redactForPage(counts).value).toEqual(counts)
  for (const honest of [
    JSON.stringify(counts),
    '{"secrets": {}, "passwords": [], "api_keys": [1, 2], "next": "abcdef"}',
    '{"properties": {"passwords": {"type": "array", "description": "The passwords"}}}',
    '{"secrets": [{"name": "DB_PASSWORD"}], "secret_names": ["DB_PASSWORD"]}',
    '{"/v1/secrets": ["GET", "POST"], "src/secrets": "src/secrets/index.ts"}',
    '{"tests/passwords": "passed", "app/credentials": "1.2.3"}',
    '{"session_key": "agent:main", "session_keys": ["agent:main", "agent:review"]}',
  ]) {
    expect.soft(redactText(honest), honest).toBe(honest)
  }

  // What stays for a route, a file or a check lets no other value through.
  for (const secret of [
    `{"/v1/secrets": ["GET", "${gone}"]}`,
    `{"/v1/secrets": {"GET": "${gone}"}}`,
    `{"secrets": ["include", "${gone}"]}`,
    `{"tests/passwords": ["passed", "${gone}"]}`,
    `{"app/api_keys": ["1.2.3", "${gone}"]}`,
    `{"src/passwords": "src/${gone}"}`,
    '{"passwords": "passed"}',
    '{"secrets": "GET"}',
    '{"api_keys": "1.2.3"}',
    '{"passwords": ["src/auth/index.ts"]}',
    '{"/run/secrets/passwords": ["passed"]}',
    '{"vault/app/api_keys": "modified"}',
  ]) {
    expect.soft(redactText(secret), secret).toMatch(/^\[REDACTED:[\w-]+\]$/)
  }
})

it('tells a credential in a text from a schema, a setting, a route and a count', () => {
  const gone = 'zebra-lamp'
  const many = [...Array(45).keys()]
  const places = ['/opt', '/usr/local', '/tmp', '/workspace', '/srv/app', '/app/config', 'aws/prod']
  for (const secret of [
    `{"secrets": ["db": "${gone}"]}`,
    JSON.stringify({ secrets: [...many, gone] }),
    JSON.stringify({ secrets: [...many, { db: gone }] }),
    `{"secrets": [{"name": "db"}, {"value": "${gone}"}]}`,
    // A field that describes lets no other value through.
    `{"secrets": {"type": ["string", "null"], "db": "${gone}"}}`,
    `{"secrets": {"type": ["${gone}"]}}`,
    `{"credentials": {"type": "object", "required": ["user"], "password": "${gone}"}}`,
    `{"api_key": {"in": "header", "value": "${gone}"}}`,
    `{"secrets": {"in": "${gone}"}}`,
    `{"secrets": {"result": "${gone}"}}`,
    `{"secrets": {"pattern": "${gone}"}}`,
    `{"password":{"pattern":"${gone}"}}`,
    `{"password": {"type": "string", "default": "${gone}"}}`,
    `{"password": {"type": "string", "example": "${gone}"}}`,
    // A path is a route or a source only where it starts like one.
    '{"/app/config/password": "examples/correct.horse.battery.staple"}',
    '{"prod/db/password": "4821.9377.1204"}',
    '{"app/password": "4821.9377.1204"}',
    '{"/prod/db/password":"app/zebra/lamp"}',
    '{"/production/password":"app/zebra/lamp"}',
    '{"/staging/password":["app/zebra/lamp"]}',
    '{"/config/password":"pages/zebra_lamp"}',
    '{"apps/prod/db/password":"lib/zebra-lamp.js"}',
    ...places.flatMap((place) => [
      `{"${place}/password": "src/zebra/lamp"}`,
      `{"${place}/password": ["src/zebra/lamp"]}`,
      `{"${place}/password": "482.937.120"}`,
    ]),
    `{"robot_tokens": "${gone}"}`,
    `{"chatbotTokens": ["${gone}"]}`,
    `{"chatbot_tokens": "12 ${gone}"}`,
    '{"robotTokens": "4821.9377.1204"}',
    `{"password": "it's-${gone}"}`,
    `{"passwords": ["it's-${gone}"]}`,
    `{"secrets":\n["${gone}"]}`,
    `{"password":\n  "${gone}"}`,
  ]) {
    expect.soft(redactText(secret), secret).toMatch(/^\[REDACTED:[\w-]+\]$/)
    const page = JSON.stringify(redactForPage({ log: secret }).value)
    expect.soft(page, secret).not.toMatch(/zebra|horse|4821|482\.937/)
  }
  for (const setting of [
    'DB_PASSWORDS=zebra-lamp',
    'MAX_SECRETS=1000zebra',
    'DB_SECRET=1000',
    'ADMIN_CREDENTIALS=1234.zebra',
    'DB_CREDENTIALS=482193;zebra-lamp',
    'DB_CREDENTIALS=482193|zebra-lamp',
    'DB_CREDENTIALS=482193&zebra-lamp',
    'ADMIN_CREDENTIALS=1234.zebra',
    "ADMIN_CREDENTIALS=1234''zebra-lamp'",
    String.raw`ADMIN_CREDENTIALS=1234\"zebra-lamp`,
    String.raw`ADMIN_CREDENTIALS=1234\"\"zebra-lamp`,
    'ADMIN_CREDENTIALS=1234.zebra',
    'ADMIN_CREDENTIALS=1234",zebra-lamp',
  ]) {
    expect.soft(redactText(setting), setting).toBe('[REDACTED:env-secret-assignment]')
  }

  for (const honest of [
    '{"password":{"type":["string","null"]}}',
    '{"password":{"type":"string","pattern":"^.{8,}$"}}',
    '{"credentials":{"type":"object","required":["user"]}}',
    '{"api_key":{"type":"string","in":"header"}}',
    '{"tests/api-key":{"outcome":"passed"}}',
    '{"tests/api-key":{"result":"passed"}}',
    '{"scores":{"credentials":{"score":0.4,"verdict":"pass"}}}',
    'MAX_SECRETS=1000',
    'NUM_PASSWORDS=12345',
    'TOTAL_API_KEYS=2000',
    'USE_SECRETS=true',
    'MAX_SECRETS=1000, next',
    '"USE_SECRETS=true"',
    'set `MAX_SECRETS=1000`. Then run it (with USE_SECRETS=true) again.',
    JSON.stringify({ log: JSON.stringify(['MAX_SECRETS=1000', 'next']) }),
    '{"env": ["MAX_SECRETS=1000", "USE_SECRETS=true"]}',
    '{"env":["MAX_SECRETS=1000","USE_SECRETS=true"]}',
    '{"password":{"type":"string","pattern":".{8,}"}}',
    String.raw`{"password":{"type":"string","pattern":"\\S+"}}`,
    String.raw`{"password":{"type":"string","pattern":"\\d{6}"}}`,
    '{"/forgot-password": "pages/forgot", "tests/api-key": "passed"}',
    '{"/forgot-password": "src/pages/forgot.tsx", "/login/password": "POST"}',
    '{"packages/secret": "workspace:*", "src/reset-password": ["app/reset/[id]/page.tsx"]}',
    '{"chatbotTokens": "1200", "robot_tokens": {"input": 5}}',
    '{"secrets":\n[1, 2]}',
  ]) {
    expect.soft(redactText(honest), honest).toBe(honest)
  }

  for (const held of [{ robot_tokens: gone }, { chatbotTokens: [gone] }]) {
    expect.soft(JSON.stringify(redact(held).value)).not.toContain(gone)
    expect.soft(JSON.stringify(redactForPage(held).value)).not.toContain(gone)
    expect.soft(assessShareSafety(held, { profile: 'share' }).status).toBe('UNSAFE')
  }
  const counted = { chatbotTokens: '1200', robot_tokens: { input: 5 } }
  expect(redact(counted, { profile: 'share' }).value).toEqual(counted)
  expect(redactForPage(counted).value).toEqual(counted)
})

it('reads a long text full of quoted names and lists in a time that grows with its length', () => {
  const fields = CREDENTIAL_DETECTORS.filter(({ id }) => id.startsWith('json-secret'))
  const path = `"${'a/'.repeat(99)}[`
  const units = [
    '"/a/b/[',
    '"a", [',
    path,
    '"secret": [1, ',
    '"secret": [ "a b c d", "$A", {',
    '"/a/b": ["GET", ',
    '"secrets": {"a": [1, null, ',
    `"secrets": [1,${' '.repeat(99)}`,
    String.raw`\"secrets\": [\n\"a b c d\", `,
    '"secrets":\n\n[{"type": ["string"], "required": ["a"], ',
    `"passwords":\n["$it's", `,
  ]
  const time = (length: number) => {
    const texts = units.map((unit) => unit.repeat(length / unit.length))
    return cpuMs(() => {
      for (const text of texts) {
        for (const detector of fields) expect([...matchValueDetector(text, detector)]).toEqual([])
      }
    })
  }
  time(16_000)
  expect(time(160_000) / time(20_000)).toBeLessThan(25)
}, 240_000)

it('takes no ordinary word on a page for a name or a path of the machine', () => {
  onMachine('claude', 'max')
  const ordinary = [
    'claude-opus-5-6 beat the arm claude, and max-width: 3 is the max',
    'about ~3/4 of tasks at ~100/s',
    String.raw`$f:\mathbb{R}\to\mathbb{R}$`,
    String.raw`{"prompt":"Q:\nWhat is 2+2?"}`,
    String.raw`Q:\nWhat is it?\nA:\nno idea`,
  ]
  for (const text of ordinary) expect.soft(redactForPage(text).value).toBe(text)
  const telling = [
    ['claude@max:~/notes.txt', '[local name]@[local name]:[local path 1]'],
    ['user: claude, host=max', 'user: [local name], host=[local name]'],
    ['github.example/claude/app', 'github.example/[local name]/app'],
    ['~claude/notes.txt', '[local path 1]'],
    ['in -Users-claude-app', 'in -Users-[local name]-app'],
    ['git config user.name claude', 'git config user.name [local name]'],
    ['$ whoami\nclaude', '$ whoami\n[local name]'],
    [String.raw`C:\new\x.txt`, '[local path 1]'],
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
    '{"token":{"pin":4321}}',
    '{"token":{"left":4321}}',
    '{"access_token":{"x":4321,"y":4321}}',
    'got {"GITHUB_TOKEN": {"x": 4321}} back',
    '{"player_token":{"x":4321}}',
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

  for (const text of [
    'DB_PASSWORD="Hunter22"',
    "{ password: 'Hunter22' }",
    '""password"":""Hunter22"",""plan"":""pro""',
  ]) {
    expect.soft(redactForPage(text).value).not.toContain('Hunter22')
  }
  // Keys that look like the marks this function sets while it works are only keys.
  const forged = { '\u0000key 0': 'an ordinary text', '\u0000json': 0, plan: 'pro' }
  expect(redactForPage(forged).value).toEqual(forged)
})
