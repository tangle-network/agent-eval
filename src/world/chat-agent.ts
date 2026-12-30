// A model-backed agent for the world: one chat-completions tool loop per
// session. The system prompt is the agent under test's own; the first user
// message is the scenario brief, the date and the notes the agent saved.
// Nothing from an earlier session's conversation is replayed.

import {
  assertChatLoopLimits,
  type ChatToolLoopOptions,
  type ChatToolLoopTranscript,
  runChatToolLoop,
} from './chat-actor'
import type { WorldAgent, WorldSession } from './types'

export interface ChatWorldSessionTranscript extends ChatToolLoopTranscript {
  session: number
  day: number
}

export interface ChatWorldAgentOptions extends Omit<ChatToolLoopOptions, 'maxModelCalls'> {
  /** The first user message of a session. Default: `worldSessionPrompt`. A
   *  binding that adds its product's own per-turn context wraps that. */
  sessionPrompt?: (session: WorldSession) => string
  /** Model calls one session may make. Default 16. */
  maxTurnsPerSession?: number
  /** Called with each finished session's transcript. */
  onSession?: (transcript: ChatWorldSessionTranscript) => Promise<void> | void
}

/** The first user message of a session: all the agent is given. */
export function worldSessionPrompt(session: WorldSession): string {
  const notes = Object.entries(session.notes)
  return [
    session.brief,
    '',
    `Today is ${session.date}: day ${session.day}, review ${session.index + 1}. ${session.daysLeft} days are left.`,
    notes.length === 0
      ? 'You have saved no notes.'
      : `Notes you saved earlier:\n${notes.map(([key, text]) => `[${key}]\n${text}`).join('\n\n')}`,
    '',
    'Read the state with the tools, act if the evidence supports it, and save what you will need next time. When you are done for this review, reply in plain text with what you did and why.',
  ].join('\n')
}

/** An agent that plays each session as a tool loop against a chat model. */
export function chatWorldAgent(opts: ChatWorldAgentOptions): WorldAgent {
  const limits = assertChatLoopLimits(
    'chatWorldAgent',
    'maxTurnsPerSession',
    opts.maxTurnsPerSession,
    opts.emptyRetries,
  )
  return async (session) => {
    const transcript: ChatWorldSessionTranscript = {
      session: session.index,
      day: session.day,
      messages: [],
      responses: [],
      ended: 'turn_limit',
    }
    const prompt = (opts.sessionPrompt ?? worldSessionPrompt)(session)
    try {
      await runChatToolLoop(
        {
          ...opts,
          ...limits,
          prompt,
          tools: session.tools,
          call: (name, input) => ({ result: session.call(name, input) }),
        },
        transcript,
      )
    } finally {
      await opts.onSession?.(transcript)
    }
  }
}
