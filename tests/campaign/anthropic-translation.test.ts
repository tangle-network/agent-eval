import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ChatResponse } from '../../src/analyst/chat-client'
import {
  AnthropicRequestRefusal,
  encodeAnthropicMessage,
  renderAnthropicSseStream,
  translateAnthropicMessagesRequest,
} from '../../src/campaign/external-optimizer-anthropic'

const MODEL = 'model'
const MAX_OUTPUT_TOKENS = 100

function translate(body: Record<string, unknown>) {
  return translateAnthropicMessagesRequest(
    new TextEncoder().encode(JSON.stringify(body)),
    MODEL,
    MAX_OUTPUT_TOKENS,
  )
}

function baseRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: MODEL,
    max_tokens: 20,
    messages: [{ role: 'user', content: 'improve the candidate' }],
    ...overrides,
  }
}

interface WireFixtureBody {
  model: string
  max_tokens: number
  messages: { role: string; content: unknown }[]
}

function translateWireFixture(name: string) {
  const raw = readFileSync(join(__dirname, '../fixtures', name))
  const body = JSON.parse(raw.toString('utf8')) as WireFixtureBody
  return {
    body,
    translated: translateAnthropicMessagesRequest(raw, body.model, body.max_tokens),
  }
}

/**
 * Prove the system-role acceptance changed nothing else: dropping the wire
 * body's system turns must reproduce the translation minus exactly the inline
 * canonical system messages. Index 0 stays — it comes from the top-level
 * `system` field, not from a system-role turn.
 */
function expectOnlySystemTurnsAdded(
  body: WireFixtureBody,
  messages: readonly { role: string; content: string }[],
): void {
  const withoutSystemTurns = {
    ...body,
    messages: body.messages.filter((message) => message.role !== 'system'),
  }
  const baseline = translateAnthropicMessagesRequest(
    new TextEncoder().encode(JSON.stringify(withoutSystemTurns)),
    body.model,
    body.max_tokens,
  )
  expect(messages.filter((message, index) => !(message.role === 'system' && index > 0))).toEqual(
    baseline.request.messages,
  )
}

function chatResponse(overrides: Partial<ChatResponse> = {}): ChatResponse {
  return {
    content: 'better',
    usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    costUsd: 0.00002,
    model: MODEL,
    durationMs: 12,
    finishReason: 'stop',
    raw: {},
    ...overrides,
  }
}

describe('translateAnthropicMessagesRequest', () => {
  it('translates system, turns, max_tokens, temperature, and stream', () => {
    const translated = translate(
      baseRequest({
        system: 'You improve candidates.',
        temperature: 0.5,
        stream: true,
        metadata: { user_id: 'session-1' },
        messages: [
          { role: 'user', content: 'improve the candidate' },
          { role: 'assistant', content: [{ type: 'text', text: 'draft one' }] },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'go further', cache_control: { type: 'ephemeral' } },
              { type: 'text', text: 'and keep it short' },
            ],
          },
        ],
      }),
    )
    expect(translated).toEqual({
      request: {
        model: MODEL,
        maxTokens: 20,
        temperature: 0.5,
        messages: [
          { role: 'system', content: 'You improve candidates.' },
          { role: 'user', content: 'improve the candidate' },
          { role: 'assistant', content: 'draft one' },
          { role: 'user', content: 'go further\n\nand keep it short' },
        ],
      },
      maxOutputTokens: 20,
      stream: true,
      strippedFields: [],
    })
  })

  it('translates tools into canonical function definitions', () => {
    const translated = translate(
      baseRequest({
        tools: [
          {
            name: 'Bash',
            description: 'Run a command',
            input_schema: { type: 'object', properties: { command: { type: 'string' } } },
            cache_control: { type: 'ephemeral' },
          },
          { type: 'custom', name: 'Read', input_schema: { type: 'object' } },
        ],
      }),
    )
    expect(translated.request.tools).toEqual([
      {
        type: 'function',
        function: {
          name: 'Bash',
          description: 'Run a command',
          parameters: { type: 'object', properties: { command: { type: 'string' } } },
        },
      },
      { type: 'function', function: { name: 'Read', parameters: { type: 'object' } } },
    ])
    expect(translated.strippedFields).toEqual([])
  })

  it.each([
    [{ type: 'auto' }, 'auto'],
    [{ type: 'none' }, 'none'],
    [{ type: 'any' }, 'required'],
    [
      { type: 'tool', name: 'Bash' },
      { type: 'function', function: { name: 'Bash' } },
    ],
  ])('maps tool_choice %j to %j', (toolChoice, expected) => {
    const translated = translate(baseRequest({ tool_choice: toolChoice }))
    expect(translated.request.toolChoice).toEqual(expected)
  })

  it('translates assistant tool_use blocks into canonical tool calls', () => {
    const translated = translate(
      baseRequest({
        messages: [
          { role: 'user', content: 'improve' },
          {
            role: 'assistant',
            content: [
              { type: 'text', text: 'running the eval' },
              { type: 'thinking', thinking: '', signature: 'sig' },
              { type: 'tool_use', id: 'toolu_1', name: 'run_eval', input: { case: 'a' } },
            ],
          },
        ],
      }),
    )
    expect(translated.request.messages).toEqual([
      { role: 'user', content: 'improve' },
      {
        role: 'assistant',
        content: 'running the eval',
        toolCalls: [{ id: 'toolu_1', name: 'run_eval', argumentsJson: '{"case":"a"}' }],
      },
    ])
    expect(translated.strippedFields).toEqual(['messages.thinking'])
  })

  it('translates user tool_result blocks into canonical tool messages in block order', () => {
    const translated = translate(
      baseRequest({
        messages: [
          {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'toolu_1', content: 'score 1' },
              {
                type: 'tool_result',
                tool_use_id: 'toolu_2',
                content: [{ type: 'text', text: 'exit 1' }],
                is_error: true,
              },
              { type: 'text', text: 'keep going' },
            ],
          },
        ],
      }),
    )
    expect(translated.request.messages).toEqual([
      { role: 'tool', content: 'score 1', toolCallId: 'toolu_1' },
      { role: 'tool', content: 'exit 1', toolCallId: 'toolu_2' },
      { role: 'user', content: 'keep going' },
    ])
    expect(translated.strippedFields).toEqual(['messages.tool_result.is_error'])
  })

  it('translates the captured claude CLI wire request instead of refusing it', () => {
    // Ground truth: the wire capture of claude CLI 2.1.232 POSTing the shim
    // (scratchpad proof against published 0.150.0). The capture retains the
    // exact top-level keys and control-field values; message and tool bodies
    // are reconstructed minimally.
    const capture = JSON.parse(
      readFileSync(join(__dirname, '../fixtures/claude-cli-messages-request.json'), 'utf8'),
    ) as {
      keys: string[]
      thinking: Record<string, unknown>
      context_management: Record<string, unknown>
      output_config: Record<string, unknown>
      stream: boolean
      max_tokens: number
      model: string
      toolNames: string[]
    }
    const body: Record<string, unknown> = {
      model: capture.model,
      messages: [{ role: 'user', content: 'improve the candidate' }],
      system: [{ type: 'text', text: 'You are Claude Code.' }],
      tools: capture.toolNames.map((name) => ({
        name,
        description: `${name} tool`,
        input_schema: { type: 'object', properties: {} },
      })),
      metadata: { user_id: 'session-1' },
      max_tokens: capture.max_tokens,
      thinking: capture.thinking,
      context_management: capture.context_management,
      output_config: capture.output_config,
      stream: capture.stream,
    }
    // The reconstructed body carries exactly the captured key set.
    expect(Object.keys(body).sort()).toEqual([...capture.keys].sort())

    const translated = translateAnthropicMessagesRequest(
      new TextEncoder().encode(JSON.stringify(body)),
      capture.model,
      capture.max_tokens,
    )
    expect(translated.stream).toBe(true)
    expect(translated.maxOutputTokens).toBe(capture.max_tokens)
    expect(translated.strippedFields).toEqual(['context_management', 'output_config', 'thinking'])
    expect(translated.request.tools).toHaveLength(capture.toolNames.length)
    expect(translated.request.tools?.map((tool) => tool.function.name)).toEqual(capture.toolNames)
    expect(translated.request.tools?.every((tool) => tool.type === 'function')).toBe(true)
  })

  // Both fixtures are verbatim claude CLI 2.1.232 wire bodies captured against
  // the published shim (scratchpad shim-proof-2). Each carries an injected
  // system-role turn the shim previously refused with a 400.
  it('translates the captured engine run whose budget status line is a system turn', () => {
    const { body, translated } = translateWireFixture('claude-cli-engine-system-role-budget.json')
    expect(body.messages.map((message) => message.role)).toEqual(['user', 'system'])

    const messages = translated.request.messages
    expect(messages[0]?.role).toBe('system')
    expect(messages[messages.length - 1]).toEqual({
      role: 'system',
      content: 'USD budget: $0/$1; $1 remaining',
    })
    expect(messages.filter((message) => message.role === 'system')).toHaveLength(2)
    expect(translated.stream).toBe(true)
    expect(translated.maxOutputTokens).toBe(16000)
    expect(translated.request.tools).toHaveLength(20)
    expect(translated.strippedFields).toEqual(['context_management', 'output_config', 'thinking'])
    expectOnlySystemTurnsAdded(body, translated.request.messages)
  })

  it('translates the captured mid-session body whose task reminder is a system turn', () => {
    const { body, translated } = translateWireFixture('claude-cli-midsession-task-reminder.json')
    expect(body.messages[body.messages.length - 1]?.role).toBe('system')

    const messages = translated.request.messages
    const last = messages[messages.length - 1]
    expect(last?.role).toBe('system')
    expect(last?.content).toContain("The task tools haven't been used recently.")
    expect(messages.filter((message) => message.role === 'system')).toHaveLength(2)
    expect(messages.filter((message) => message.role === 'tool')).toHaveLength(9)
    expect(translated.strippedFields).toEqual([
      'context_management',
      'messages.tool_result.is_error',
      'output_config',
      'thinking',
    ])
    expectOnlySystemTurnsAdded(body, translated.request.messages)
  })

  it('refuses image blocks, unknown fields, and unknown roles', () => {
    expect(() =>
      translate(
        baseRequest({
          messages: [
            { role: 'user', content: [{ type: 'image', source: { type: 'base64', data: '' } }] },
          ],
        }),
      ),
    ).toThrow("content block type 'image' has no metered translation")
    expect(() => translate(baseRequest({ service_tier: 'auto' }))).toThrow(
      "request field 'service_tier' has no metered translation",
    )
    expect(() =>
      translate(baseRequest({ messages: [{ role: 'developer', content: 'no developer turns' }] })),
    ).toThrow("message role must be 'system', 'user', or 'assistant'")
  })

  it('requires the configured model and a bounded max_tokens', () => {
    expect(() => translate(baseRequest({ model: 'claude-sonnet-4-6' }))).toThrow(
      `request must use configured model '${MODEL}'`,
    )
    expect(() => translate(baseRequest({ max_tokens: undefined }))).toThrow(
      'request requires a positive integer max_tokens',
    )
    expect(() => translate(baseRequest({ max_tokens: MAX_OUTPUT_TOKENS + 1 }))).toThrow(
      'request max_tokens exceeds maxOutputTokensPerRequest',
    )
  })
})

describe('encodeAnthropicMessage', () => {
  it('encodes text, stop_reason, and usage with cache reads separated', () => {
    const message = encodeAnthropicMessage(
      chatResponse({
        usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15, cachedPromptTokens: 4 },
      }),
      'call-1',
    )
    expect(message).toEqual({
      id: 'msg_call-1',
      type: 'message',
      role: 'assistant',
      model: MODEL,
      content: [{ type: 'text', text: 'better' }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: {
        input_tokens: 6,
        cache_read_input_tokens: 4,
        cache_creation_input_tokens: 0,
        output_tokens: 5,
      },
    })
  })

  it.each([
    ['stop', 'end_turn'],
    ['length', 'max_tokens'],
    ['content_filter', 'refusal'],
    ['tool_calls', 'tool_use'],
    ['tool_use', 'tool_use'],
    [null, 'end_turn'],
  ])('maps finish reason %s to %s', (finishReason, stopReason) => {
    const message = encodeAnthropicMessage(chatResponse({ finishReason }), 'call-2')
    expect(message.stop_reason).toBe(stopReason)
  })

  it('encodes tool calls as tool_use blocks after the text block', () => {
    const message = encodeAnthropicMessage(
      chatResponse({
        finishReason: 'tool_use',
        toolCalls: [
          { id: 'call_1', name: 'Bash', argumentsJson: '{"command":"ls"}' },
          { id: 'call_2', name: 'Read', argumentsJson: '' },
        ],
      }),
      'call-6',
    )
    expect(message.stop_reason).toBe('tool_use')
    expect(message.content).toEqual([
      { type: 'text', text: 'better' },
      { type: 'tool_use', id: 'call_1', name: 'Bash', input: { command: 'ls' } },
      { type: 'tool_use', id: 'call_2', name: 'Read', input: {} },
    ])
  })

  it('rejects tool-call arguments that do not encode a JSON object', () => {
    for (const argumentsJson of ['not json', '[1,2]']) {
      let caught: unknown
      try {
        encodeAnthropicMessage(
          chatResponse({
            finishReason: 'tool_use',
            toolCalls: [{ id: 'call_1', name: 'Bash', argumentsJson }],
          }),
          'call-7',
        )
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(AnthropicRequestRefusal)
      expect((caught as AnthropicRequestRefusal).status).toBe(502)
    }
  })
})

describe('renderAnthropicSseStream', () => {
  it('streams tool_use blocks as start, input_json_delta, and stop events', () => {
    const message = encodeAnthropicMessage(
      chatResponse({
        finishReason: 'tool_use',
        toolCalls: [{ id: 'call_1', name: 'Bash', argumentsJson: '{"command":"ls"}' }],
      }),
      'call-8',
    )
    const stream = renderAnthropicSseStream(message)
    const events = [...stream.matchAll(/^event: (.+)$/gm)].map((match) => match[1])
    expect(events).toEqual([
      'message_start',
      'content_block_start',
      'content_block_delta',
      'content_block_stop',
      'content_block_start',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ])
    expect(stream).toContain(
      '"content_block":{"type":"tool_use","id":"call_1","name":"Bash","input":{}}',
    )
    expect(stream).toContain(
      '"delta":{"type":"input_json_delta","partial_json":"{\\"command\\":\\"ls\\"}"}',
    )
    const delta = /event: message_delta\ndata: (.+)\n/.exec(stream)
    expect(JSON.parse(delta![1]!)).toMatchObject({
      delta: { stop_reason: 'tool_use', stop_sequence: null },
    })
  })
})
