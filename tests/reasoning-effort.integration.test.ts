import { once } from 'node:events'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createChatTraceEngine } from '../src/analyst'
import { analyzeProfileMatrix, runProfileMatrix } from '../src/campaign'
import { inMemoryCampaignStorage } from '../src/campaign/storage'
import {
  type AgentProfile,
  agentProfileId,
  ConfigError,
  costReceiptFromLlmError,
  createChatClient,
  expandProfileAxes,
  harnessAxisOf,
  LlmReasoningEffortError,
  llmJudge,
  profileAxisFactors,
  ValidationError,
} from '../src/index'

// One local OpenAI-compatible endpoint stands in for the provider. The agent model answers
// right only at high effort, so a sweep over effort has an effect the analysis must read off
// the axis; the judge model grades that answer. Two more models answer the way providers do
// when an effort is not theirs to run: one rejects the rung, one runs `none` with reasoning.

const AGENT = 'fixture/agent@2026-12-01'
const JUDGE = 'fixture/judge@2026-12-01'
const REJECTS = 'fixture/rejects-effort@2026-12-01'
const IGNORES_NONE = 'fixture/ignores-none@2026-12-01'

interface Seen {
  model: string
  reasoningEffort: unknown
  responseFormat: unknown
}
const seen: Seen[] = []
let server: Server
let baseUrl = ''

async function bodyOf(request: IncomingMessage): Promise<Record<string, unknown>> {
  let text = ''
  for await (const chunk of request) text += chunk
  return JSON.parse(text) as Record<string, unknown>
}

function completion(model: string, content: string, reasoningTokens?: number) {
  return {
    model,
    choices: [{ message: { content }, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: 10,
      completion_tokens: 20 + (reasoningTokens ?? 0),
      ...(reasoningTokens === undefined
        ? {}
        : { completion_tokens_details: { reasoning_tokens: reasoningTokens } }),
    },
  }
}

beforeAll(async () => {
  server = createServer(async (request, response) => {
    const body = await bodyOf(request)
    const model = String(body.model)
    seen.push({
      model,
      reasoningEffort: body.reasoning_effort,
      responseFormat: body.response_format,
    })
    response.setHeader('content-type', 'application/json')
    if (model === REJECTS && body.reasoning_effort !== undefined) {
      response.statusCode = 400
      response.end(
        JSON.stringify({
          error: {
            message: `reasoning_effort '${String(body.reasoning_effort)}' is not supported with this model`,
            type: 'invalid_request_error',
          },
        }),
      )
      return
    }
    if (model === AGENT) {
      const answer = body.reasoning_effort === 'high' ? 'right' : 'wrong'
      response.end(JSON.stringify(completion(model, answer)))
      return
    }
    if (model === IGNORES_NONE) {
      response.end(JSON.stringify(completion(model, '{"dimensions":{"correct":1}}', 40)))
      return
    }
    const messages = body.messages as Array<{ content: string }>
    const correct = messages.at(-1)?.content.includes('"right"') ? 1 : 0
    response.end(
      JSON.stringify(completion(model, `{"dimensions":{"correct":${correct}},"notes":"graded"}`)),
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
})

afterAll(async () => {
  server.closeAllConnections()
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  )
})

const client = () =>
  createChatClient({
    transport: 'openai-compatible',
    apiKey: 'fixture-only',
    baseUrl,
    maximumAttempts: 1,
  })

const scenarios = ['q1', 'q2', 'q3'].map((id) => ({ id, kind: 'fixture' }))
const scoreInput = {
  artifact: 'right',
  scenario: { id: 'q1', kind: 'fixture' },
}

describe('reasoning effort as a measured axis', () => {
  it('sweeps effort through the matrix, sends each rung on the wire, and reads its effect', async () => {
    seen.length = 0
    const base: AgentProfile = { name: 'answerer', model: { default: AGENT } }
    const profiles = expandProfileAxes({
      base,
      harnesses: ['opencode'],
      efforts: ['low', 'high'],
    })
    expect(profiles.map((profile) => profile.model?.reasoningEffort)).toEqual(['low', 'high'])
    expect(profiles.map((profile) => harnessAxisOf(profile))).toEqual([
      { harness: 'opencode', model: AGENT, reasoningEffort: 'low' },
      { harness: 'opencode', model: AGENT, reasoningEffort: 'high' },
    ])
    const [low, high] = profiles.map(agentProfileId) as [string, string]
    expect(low).not.toBe(high)

    const chat = client()
    const judge = llmJudge('grader', 'Grade whether the answer is right.', {
      chat,
      model: JUDGE,
      dimensions: ['correct'],
      scale: 'binary',
      reasoningEffort: 'ultracode',
    })
    const matrix = await runProfileMatrix({
      profiles,
      scenarios,
      storage: inMemoryCampaignStorage(),
      runDir: 'mem://reasoning-effort-matrix',
      commitSha: 'fixture',
      integrity: 'off',
      judges: [judge],
      dispatch: async (profile) => {
        const response = await chat.chat({
          model: profile.model!.default!,
          messages: [{ role: 'user', content: 'Answer the question.' }],
          maxTokens: 64,
          ...(profile.model?.reasoningEffort
            ? { reasoningEffort: profile.model.reasoningEffort }
            : {}),
        })
        return response.content
      },
    })

    const agentEfforts = seen
      .filter((call) => call.model === AGENT)
      .map((call) => call.reasoningEffort)
    expect(agentEfforts.sort()).toEqual(['high', 'high', 'high', 'low', 'low', 'low'])
    // `ultracode`, the top of the portable ladder, goes out as the providers' top rung. The
    // served-model probe a resume makes is not a score and carries no format or effort.
    expect(
      seen
        .filter((call) => call.model === JUDGE && call.responseFormat !== undefined)
        .map((call) => call.reasoningEffort),
    ).toEqual(Array(6).fill('max'))

    const analysis = analyzeProfileMatrix({
      source: matrix,
      baseline: low,
      factors: profileAxisFactors(profiles),
    })
    const effort = analysis.factorEffects.find((entry) => entry.factor === 'effort')
    expect(effort).toMatchObject({ level: 'high', reference: 'low', matchedPairs: 1, n: 3 })
    expect(effort?.effect?.estimate).toBe(1)
  })

  it('names the effort in the judge version, and leaves an effort-less judge as it was', () => {
    const versionAt = (reasoningEffort?: 'low' | 'high') =>
      llmJudge('grader', 'Grade it.', {
        chat: client(),
        model: JUDGE,
        ...(reasoningEffort ? { reasoningEffort } : {}),
      }).judgeVersion
    const versions = [versionAt(), versionAt('low'), versionAt('high')]
    expect(new Set(versions).size).toBe(3)
    expect(versionAt()).toBe(versions[0])
  })

  it('fails a rung the provider rejects, once, without a schema fallback resend', async () => {
    seen.length = 0
    const judge = llmJudge('grader', 'Grade it.', {
      chat: client(),
      model: REJECTS,
      dimensions: ['correct'],
      reasoningEffort: 'xhigh',
      responseSchema: {
        name: 'grade',
        schema: z.object({ dimensions: z.object({ correct: z.number() }) }),
      },
    })
    const error = await judge.score(scoreInput).then(
      () => undefined,
      (caught: unknown) => caught,
    )
    expect(error).toBeInstanceOf(LlmReasoningEffortError)
    expect(error).toMatchObject({ refusal: 'provider-rejected', effort: 'xhigh', model: REJECTS })
    expect(seen).toHaveLength(1)
    expect(seen[0]?.responseFormat).toMatchObject({ type: 'json_schema' })
  })

  it('fails `none` that the provider ran with reasoning, and keeps the billed receipt', async () => {
    const judge = llmJudge('grader', 'Grade it.', {
      chat: client(),
      model: IGNORES_NONE,
      dimensions: ['correct'],
      reasoningEffort: 'none',
    })
    const error = await judge.score(scoreInput).then(
      () => undefined,
      (caught: unknown) => caught,
    )
    expect(error).toBeInstanceOf(LlmReasoningEffortError)
    expect(error).toMatchObject({ refusal: 'not-honored', effort: 'none' })
    expect(costReceiptFromLlmError(error as Error)).toMatchObject({
      model: IGNORES_NONE,
      outputTokens: 60,
      reasoningTokens: 40,
    })
  })

  it('refuses an effort that contradicts the thinking mode before any call', async () => {
    seen.length = 0
    const judge = llmJudge('grader', 'Grade it.', {
      chat: client(),
      model: JUDGE,
      thinking: 'disabled',
      reasoningEffort: 'high',
    })
    await expect(judge.score(scoreInput)).rejects.toMatchObject({
      refusal: 'contradicts-thinking',
    })
    expect(seen).toHaveLength(0)
  })

  it('refuses an effort on a client that does not apply it', () => {
    const custom = createChatClient({
      transport: 'custom',
      defaultModel: JUDGE,
      chat: async () => {
        throw new Error('not called')
      },
    })
    expect(() => llmJudge('grader', 'Grade it.', { chat: custom, reasoningEffort: 'low' })).toThrow(
      ConfigError,
    )
    expect(() => createChatTraceEngine({ chat: custom, reasoningEffort: 'low' })).toThrow(
      ConfigError,
    )
    const declared = createChatClient({
      transport: 'custom',
      defaultModel: JUDGE,
      appliesReasoningEffort: true,
      chat: async () => {
        throw new Error('not called')
      },
    })
    expect(
      llmJudge('grader', 'Grade it.', { chat: declared, reasoningEffort: 'low' }).judgeVersion,
    ).toBeTruthy()
    expect(
      createChatTraceEngine({ chat: client(), model: JUDGE, reasoningEffort: 'low' })
        .executionConfig,
    ).toMatchObject({ reasoning_effort: 'low' })
  })

  it('refuses an effort sweep over a harness that cannot run every rung as asked', () => {
    const base: AgentProfile = { name: 'answerer', model: { default: AGENT } }
    expect(() =>
      expandProfileAxes({ base, harnesses: ['claude-code'], efforts: ['none', 'low'] }),
    ).toThrow(ValidationError)
    expect(() =>
      expandProfileAxes({ base, harnesses: ['claude-code'], efforts: ['none', 'low'] }),
    ).toThrow(/claude-code cannot express none/)
    expect(() => expandProfileAxes({ base, harnesses: ['amp'], efforts: ['low'] })).toThrow(
      /amp drops the reasoning-effort control/,
    )
    expect(
      expandProfileAxes({
        base,
        harnesses: ['claude-code'],
        efforts: ['none', 'low'],
        keepIncompatible: true,
      }).map((profile) => profile.model?.reasoningEffort),
    ).toEqual(['none', 'low'])
  })
})
