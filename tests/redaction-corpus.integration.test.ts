import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { redactForShare, redactText } from '../src/trace/redact'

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

it('removes a truncated private key from a serialized record and leaves the record parseable', () => {
  // A tool output quoting a key cut off before its END line, stored the way archives keep it: a JSON event serialized
  // inside another JSON line, so its quotes arrive escaped as \" and its line breaks as \\n.
  const event = {
    tool: 'shell',
    output: 'cat deploy.pem\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAzTRUNCATED',
  }
  const line = JSON.stringify({ event: JSON.stringify(event), next: 'kept' })
  const redacted = redactText(line)
  expect(redacted).not.toContain('MIIEow')
  const outer = JSON.parse(redacted) as { event: string; next: string }
  expect(outer.next).toBe('kept')
  const inner = JSON.parse(outer.event) as { tool: string; output: string }
  expect(inner.tool).toBe('shell')
  expect(inner.output.startsWith('cat deploy.pem\n')).toBe(true)
  // A complete key is still removed through its END line, and the text after it survives.
  const complete = 'before -----BEGIN EC PRIVATE KEY-----\nAAAA\n-----END EC PRIVATE KEY----- after'
  const out = redactText(complete)
  expect(out).not.toContain('AAAA')
  expect(out.startsWith('before ')).toBe(true)
  expect(out.endsWith(' after')).toBe(true)
})
