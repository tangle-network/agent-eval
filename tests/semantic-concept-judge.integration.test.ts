import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createChatClient } from '../src/analyst/chat-client'
import { gradeSemanticStatus } from '../src/multi-layer-verifier'
import {
  runSemanticConceptJudge,
  SEMANTIC_CONCEPT_JUDGE_VERSION,
} from '../src/semantic-concept-judge'

// The only fake is the provider: a local OpenAI-compatible server answering with the judge
// outputs below. The real HTTP transport, structured-output request, JSON parsing and scoring run.

const expected = [
  { name: 'Wallet connect' },
  { name: 'Mint button' },
  { name: 'Token gallery' },
  { name: 'Transaction history' },
]
const finding = (concept: string, score: number) => ({
  concept,
  present: score >= 7,
  score,
  evidence: `src/app.tsx: ${concept} implementation`,
  severity: score >= 7 ? 'info' : 'major',
})

const replies: unknown[] = []
const requests: Array<{ model: string; schema: unknown }> = []
let server: Server
let baseUrl: string

beforeAll(async () => {
  server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const request = JSON.parse(body) as {
      model: string
      response_format?: { json_schema?: { schema?: unknown } }
    }
    requests.push({ model: request.model, schema: request.response_format?.json_schema?.schema })
    res.setHeader('content-type', 'application/json')
    res.setHeader('connection', 'close')
    res.end(
      JSON.stringify({
        model: 'provider/judge-model',
        choices: [{ message: { content: JSON.stringify(replies.shift()) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
      }),
    )
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
})
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))

async function judge(reply: unknown) {
  replies.push(reply)
  const chat = createChatClient({
    transport: 'openai-compatible',
    apiKey: 'fixture-only',
    baseUrl,
    maximumAttempts: 1,
    minIntervalMs: 0,
  })
  return runSemanticConceptJudge(
    {
      userRequest: 'Build an NFT minting site with wallet connect, minting, a gallery and history.',
      sourceFiles: [{ path: 'src/app.tsx', content: 'export function App() { return null }' }],
      expectedConcepts: expected,
    },
    { chat, model: 'judge-model' },
  )
}

const summary = 'The build implements part of the request and stubs the rest of it.'

describe('the semantic concept judge scores every expected concept', () => {
  it('asks for exactly one finding per expected concept, named from the expected list', async () => {
    await judge({ summary, concepts: expected.map((c) => finding(c.name, 7)) })
    const schema = requests.at(-1)!.schema as {
      properties: {
        concepts: {
          minItems: number
          maxItems: number
          items: { properties: { concept: { enum: string[] } } }
        }
      }
    }
    expect(schema.properties.concepts.minItems).toBe(4)
    expect(schema.properties.concepts.maxItems).toBe(4)
    expect(schema.properties.concepts.items.properties.concept.enum).toEqual(
      expected.map((c) => c.name),
    )
  })

  it('reads two of four concepts returned at 10/10 as unavailable, never as a passing 1.0', async () => {
    const result = await judge({
      summary,
      concepts: [finding('Wallet connect', 10), finding('Mint button', 10)],
    })
    expect(result.available).toBe(false)
    expect(result.omittedConcepts).toEqual(['Token gallery', 'Transaction history'])
    expect(result.error).toMatch(/2 of 4 expected concept\(s\) ungraded/)
    expect(gradeSemanticStatus(result)).toBe('error')
  })

  it('matches names trimmed and case-folded, and drops an invented concept instead of averaging it in', async () => {
    const result = await judge({
      summary,
      concepts: [
        finding(' wallet CONNECT ', 4),
        finding('mint button', 4),
        finding('Token Gallery', 4),
        finding('transaction history', 4),
        finding('Animated confetti', 10),
      ],
    })
    expect(result.available).toBe(true)
    expect(result.findings.map((f) => f.concept)).toEqual(expected.map((c) => c.name))
    expect(result.droppedConcepts).toEqual(['Animated confetti'])
    expect(result.score).toBe(0.4)
    expect(gradeSemanticStatus(result)).toBe('fail')
  })

  it('refuses expected concepts whose names collide once case-folded, before any call', async () => {
    const before = requests.length
    const chat = createChatClient({
      transport: 'openai-compatible',
      apiKey: 'fixture-only',
      baseUrl,
      maximumAttempts: 1,
      minIntervalMs: 0,
    })
    const result = await runSemanticConceptJudge(
      {
        userRequest: 'Build a wallet page.',
        sourceFiles: [{ path: 'src/app.tsx', content: 'export function App() { return null }' }],
        expectedConcepts: [
          { name: 'Wallet connect' },
          { name: 'wallet connect ' },
          { name: 'Mint' },
        ],
      },
      { chat, model: 'judge-model' },
    )
    expect(result.available).toBe(false)
    expect(result.error).toMatch(/collide/)
    expect(requests.length).toBe(before)
  })

  it('names the served model and the judge version whose scores changed', async () => {
    const result = await judge({ summary, concepts: expected.map((c) => finding(c.name, 8)) })
    expect(result.servedModel).toBe('provider/judge-model')
    expect(result.version).toBe(SEMANTIC_CONCEPT_JUDGE_VERSION)
    expect(SEMANTIC_CONCEPT_JUDGE_VERSION).not.toBe('semantic-concept-judge-v1-2026-04-24')
  })
})
