// One chat-completions tool loop, and the shared-world actor built on it.
// `chatWorldAgent` runs the same loop over a session of its own world.

import type { ChatClient } from '../analyst/chat-client'
import { ValidationError } from '../errors'
import type { LlmMessage, LlmToolDefinition } from '../llm-client'
import type { WorldActor, WorldTurn } from './shared'
import type { WorldToolDefinition } from './types'

/** What one model call returned, without its text. */
export interface ChatWorldResponse {
  /** Model id the provider echoed; null when it echoed none. */
  servedModel: string | null
  finishReason: string | null
  toolCalls: number
  contentChars: number
  completionTokens: number
  reasoningTokens: number | null
}

/** What one run of the loop said and did. */
export interface ChatToolLoopTranscript {
  /** Every message, the system prompt included. */
  messages: LlmMessage[]
  /** One entry per model call, empty completions included. */
  responses: ChatWorldResponse[]
  /** `answered`: the model replied in words without a tool call. `acted`: the
   *  caller stopped it after an accepted action. `turn_limit`: it was still
   *  calling tools at its last call. `empty`: its last reply held neither words
   *  nor a tool call. `failed`: it threw, and the driver records the error. */
  ended: 'answered' | 'acted' | 'turn_limit' | 'empty' | 'failed'
}

export interface ChatToolLoopOptions {
  client: ChatClient
  /** Default: the client's default model. */
  model?: string
  /** System prompt of the agent under test. */
  systemPrompt: string
  /** Model calls one loop may make. Default 16. */
  maxModelCalls?: number
  /** Times in a row an empty completion, neither words nor a tool call, is
   *  asked again before the loop ends as `empty`. Default 2. */
  emptyRetries?: number
  maxTokens?: number
  temperature?: number
}

/** Refuse unusable limits when the agent is made, before anything is paid for. */
export function assertChatLoopLimits(
  owner: string,
  callsName: string,
  maxModelCalls = 16,
  emptyRetries = 2,
): { maxModelCalls: number; emptyRetries: number } {
  if (!Number.isSafeInteger(maxModelCalls) || maxModelCalls < 1) {
    throw new ValidationError(`${owner}: ${callsName} must be a positive integer`)
  }
  if (!Number.isSafeInteger(emptyRetries) || emptyRetries < 0) {
    throw new ValidationError(`${owner}: emptyRetries must be a non-negative integer`)
  }
  return { maxModelCalls, emptyRetries }
}

/**
 * Let a model call tools until it answers in words. `transcript` is filled as
 * the loop runs, so a caller still holds it when a model call throws.
 */
export async function runChatToolLoop(
  options: ChatToolLoopOptions & {
    maxModelCalls: number
    emptyRetries: number
    prompt: string
    tools: readonly WorldToolDefinition[]
    /** Runs one tool call. `input` is the raw text when it is not JSON. */
    call: (name: string, input: unknown) => { result: unknown; stop?: boolean }
    signal?: AbortSignal
  },
  transcript: ChatToolLoopTranscript,
): Promise<void> {
  const { client, model, maxTokens, temperature, signal } = options
  const { messages, responses } = transcript
  const tools: LlmToolDefinition[] = options.tools.map((tool) => ({
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
  }))
  messages.push(
    { role: 'system', content: options.systemPrompt },
    { role: 'user', content: options.prompt },
  )
  let emptyInARow = 0
  try {
    while (responses.length < options.maxModelCalls) {
      signal?.throwIfAborted()
      const response = await client.chat(
        {
          ...(model ? { model } : {}),
          messages,
          tools,
          toolChoice: 'auto',
          ...(maxTokens !== undefined ? { maxTokens } : {}),
          ...(temperature !== undefined ? { temperature } : {}),
        },
        signal ? { signal } : undefined,
      )
      const calls = response.toolCalls ?? []
      responses.push({
        servedModel: response.servedModel ?? null,
        finishReason: response.finishReason ?? null,
        toolCalls: calls.length,
        contentChars: response.content.length,
        completionTokens: response.usage.completionTokens,
        reasoningTokens: response.usage.reasoningTokens ?? null,
      })
      if (calls.length === 0 && response.content.trim() === '') {
        // Neither an answer nor an action. Ending here would score a provider
        // hiccup as the agent choosing to do nothing.
        emptyInARow += 1
        if (emptyInARow > options.emptyRetries) break
        continue
      }
      emptyInARow = 0
      messages.push({
        role: 'assistant',
        content: response.content,
        ...(calls.length > 0 ? { toolCalls: calls } : {}),
      })
      if (calls.length === 0) {
        transcript.ended = 'answered'
        return
      }
      let stop = false
      for (const call of calls) {
        let input: unknown
        try {
          input = call.argumentsJson.trim() === '' ? {} : JSON.parse(call.argumentsJson)
        } catch {
          // Passed through as text, so the world refuses it and logs the attempt.
          input = call.argumentsJson
        }
        const answer = options.call(call.name, input)
        messages.push({
          role: 'tool',
          toolCallId: call.id,
          content: JSON.stringify(answer.result),
        })
        stop ||= answer.stop === true
      }
      if (stop) {
        transcript.ended = 'acted'
        return
      }
    }
    // The calls can run out before the retries do, so the last reply decides.
    transcript.ended = emptyInARow > 0 ? 'empty' : 'turn_limit'
  } catch (error) {
    transcript.ended = 'failed'
    throw error
  }
}

/** One turn of a model-backed actor, as its host may keep it. */
export interface ChatWorldTurnTranscript extends ChatToolLoopTranscript {
  actor: string
  at: number
}

export interface ChatWorldActorOptions<Action, View> extends ChatToolLoopOptions {
  tools: readonly WorldToolDefinition[]
  /** All the model is given this turn. Its memory is what this says of `turn.past`. */
  prompt: (turn: WorldTurn<Action, View>) => string
  toAction: (tool: string, input: unknown) => Action | { invalid: string }
  /** End the turn at the first accepted action instead of asking the model for
   *  a closing word. Halves the calls of an actor that moves once per turn. */
  oneActionPerTurn?: boolean
  /** Called with each turn's transcript, failed ones included. */
  onTranscript?: (transcript: ChatWorldTurnTranscript) => Promise<void> | void
}

/** Why a turn without an accepted action was not the model's choice; null when
 *  it chose to wait, which only a finished answer in words says. */
function whyNotAChoice({ ended, responses }: ChatToolLoopTranscript): string | null {
  const calls = `${responses.length} model call${responses.length === 1 ? '' : 's'}`
  if (ended === 'empty') return `the last of ${calls} returned neither words nor a tool call`
  if (ended !== 'answered') return `no action was accepted in ${calls}, and no answer was given`
  const finish = responses.at(-1)?.finishReason ?? 'stop'
  if (FINISHED.has(finish.toLowerCase())) return null
  return `the model's answer was cut off (finishReason=${finish})`
}

/** What providers call an answer that came to its own end. */
const FINISHED: ReadonlySet<string> = new Set([
  ...['stop', 'end_turn', 'stop_sequence', 'end_of_turn', 'eos', 'eos_token'],
  ...['complete', 'completed'],
])

/**
 * An actor that plays each of its turns as a tool loop against a chat model. A
 * turn that ends without an accepted action counts as failed unless the model
 * finished an answer in words.
 */
export function chatWorldActor<Action, View>(
  options: ChatWorldActorOptions<Action, View>,
): WorldActor<Action, View> {
  const { tools, prompt, toAction, oneActionPerTurn, onTranscript, ...loop } = options
  const names = new Set(tools.map(({ name }) => name))
  const limits = assertChatLoopLimits(
    'chatWorldActor',
    'maxModelCalls',
    options.maxModelCalls,
    options.emptyRetries,
  )
  return async (turn) => {
    const transcript: ChatWorldTurnTranscript = {
      actor: turn.actor,
      at: turn.at,
      messages: [],
      responses: [],
      ended: 'failed',
    }
    const refuse = (reason: string) => ({ result: { accepted: false, reason } })
    let acted = false
    try {
      await runChatToolLoop(
        {
          ...loop,
          ...limits,
          tools,
          prompt: prompt(turn),
          signal: turn.signal,
          call: (name, input) => {
            if (!names.has(name)) return refuse(`there is no tool '${name}'`)
            if (typeof input === 'string') return refuse('the arguments are not JSON')
            if (oneActionPerTurn && acted) return refuse('you have already acted this turn')
            const action = toAction(name, input)
            if (typeof action === 'object' && action !== null && 'invalid' in action) {
              return refuse(String(action.invalid))
            }
            const result = turn.act(action as Action)
            acted ||= result.accepted
            return { result, stop: oneActionPerTurn === true && result.accepted }
          },
        },
        transcript,
      )
      const reason = acted ? null : whyNotAChoice(transcript)
      if (reason !== null) throw new Error(reason)
    } finally {
      await onTranscript?.(transcript)
    }
  }
}
