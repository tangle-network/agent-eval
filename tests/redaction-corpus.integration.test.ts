import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import {
  CREDENTIAL_DETECTORS,
  matchValueDetector,
  redactForPage,
  redactForShare,
  redactText,
} from '../src/trace/redact'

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
