/** Who plays the guests: two scripts, and a chat model given one guest's own view. */
import type { ChatClient } from '../../src/analyst/chat-client'
import {
  type ChatWorldTurnTranscript,
  chatWorldActor,
  type WorldActor,
  type WorldToolDefinition,
} from '../../src/world'
import type { Felt, GuestAction, GuestView, PoolId } from './model'

export type GuestActor = WorldActor<GuestAction, GuestView>

const WORTH: Record<Felt, number> = { lovely: 1, fine: 0.55, poor: 0 }

/** Goes by experience: its own, then what it was told, then the board. */
export const rememberingGuest: GuestActor = ({ actor, view, past, act }) => {
  if (view.place === 'home') {
    const last = view.memories.at(-1)
    if (last && view.day - last.day === 1 && last.felt !== 'poor') inviteSomeone(view, past, act)
    const rest = !last ? 0 : { lovely: 1, fine: 2, poor: 6 }[last.felt]
    if (!last || view.day - last.day >= rest) act({ do: 'visit' })
    return
  }
  const tonight = view.memories.filter((memory) => memory.day === view.day)
  const last = tonight.at(-1)
  const listener = view
    .inside!.find(({ place }) => place === view.place)!
    .people.find((name) => name !== actor && !spokeTo(past, name, view.day))
  if (last && listener) {
    act({
      do: 'say',
      to: listener,
      text: `The ${last.pool} was ${last.felt} tonight; ${last.because}.`,
      about: last.pool,
      felt: last.felt,
    })
  }
  if (view.waitingFor) return
  const tried = new Set(tonight.map(({ pool }) => pool))
  const best = rank(view).find(({ pool }) => !tried.has(pool))
  act(
    tonight.length >= 2 || !best || best.score < 0.4
      ? { do: 'leave' }
      : { do: 'soak', pool: best.pool },
  )
}

/** The control: same tastes, but it trusts the board every time and never writes. */
export const forgetfulGuest: GuestActor = ({ view, act }) => {
  if (view.place === 'home') {
    if (view.day % 3 === 0 || view.letters.length > 0) act({ do: 'visit' })
    return
  }
  if (view.waitingFor) return
  const tonight = view.memories.filter((memory) => memory.day === view.day)
  const board = rank({ ...view, memories: [], heard: [] })
  act(tonight.length >= 2 ? { do: 'leave' } : { do: 'soak', pool: board[tonight.length]!.pool })
}

function rank(view: GuestView): Array<{ pool: PoolId; score: number }> {
  return view.board
    .map(({ pool, posted }) => {
      const board = Math.max(0, 1 - Math.abs(posted - view.likes.water) / 12)
      const own = view.memories.filter((memory) => memory.pool === pool).slice(-2)
      const told = view.heard.filter(({ about, felt }) => about === pool && felt)
      const evidence = [
        ...own.flatMap(({ felt }) => [WORTH[felt], WORTH[felt]]),
        ...told.map(({ felt }) => WORTH[felt!]),
      ]
      const sum = evidence.reduce((total, worth) => total + worth, board)
      return { pool, score: sum / (evidence.length + 1) }
    })
    .sort((a, b) => b.score - a.score)
}

type Past = Parameters<GuestActor>[0]['past']

function inviteSomeone(view: GuestView, past: Past, act: (action: GuestAction) => unknown): void {
  const written = new Set(
    past.flatMap(({ actions }) =>
      actions.flatMap((action) => (action.do === 'invite' ? [action.friend] : [])),
    ),
  )
  const friend = view.friends.find(({ name }) => !written.has(name))
  const best = view.memories.filter(({ felt }) => felt !== 'poor').at(-1)!
  if (friend) {
    act({
      do: 'invite',
      friend: friend.name,
      text: `The ${best.pool} was ${best.felt} last night; ${best.because}. Come with me?`,
    })
  }
}

function spokeTo(past: Past, name: string, today: number): boolean {
  return past.some(
    ({ view, actions }) =>
      view.day === today && actions.some((action) => action.do === 'say' && action.to === name),
  )
}

const text = { type: 'string', maxLength: 240 }
const pool = { type: 'string', enum: ['cedar', 'stone', 'salt', 'plunge'] }
const felt = { type: 'string', enum: ['lovely', 'fine', 'poor'] }
const tool = (
  name: GuestAction['do'],
  description: string,
  properties: Record<string, unknown> = {},
  required = Object.keys(properties),
): WorldToolDefinition => ({
  name,
  description,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
})

const TOOLS = [
  tool('visit', 'From home in the morning: go to the bathhouse this evening.'),
  tool('invite', 'Write to a friend. The letter takes a day or two and can get lost.', {
    friend: { type: 'string' },
    text,
  }),
  tool('soak', 'Go to a pool, or join its queue when it is full.', { pool }),
  tool(
    'say',
    'Say something to someone in the same room. Everyone there hears it.',
    { to: { type: 'string' }, text, about: pool, felt },
    ['to', 'text'],
  ),
  tool('leave', 'Go home for the night.'),
]

const TEMPERS = [
  'You are curious and talk to strangers easily.',
  'You are shy, loyal to old friends and slow to trust a new place.',
  'You are blunt, practical and hate wasting an evening.',
  'You are generous and like bringing people together.',
  'You are a creature of habit who notices small changes.',
]

/** A guest played by a chat model. It gets one guest's view and that guest's own memory. */
export function modelGuest(
  name: string,
  index: number,
  client: ChatClient,
  onTranscript?: (transcript: ChatWorldTurnTranscript) => void,
): GuestActor {
  return chatWorldActor<GuestAction, GuestView>({
    client,
    systemPrompt: `You are ${name}, who lives in a small town with a bathhouse. ${TEMPERS[index % TEMPERS.length]} Live your own life: go when you want to, leave when you have had enough, and stay home if nothing draws you. Act only through the tools, and answer in one short sentence when you are done.`,
    tools: TOOLS,
    maxModelCalls: 3,
    prompt: ({ view, past }) =>
      [
        `It is ${view.time} on day ${view.day + 1}. You are ${view.place === 'home' ? 'at home' : `in the ${view.place}`}.`,
        `You like water near ${view.likes.water} degrees and ${view.likes.company} company.`,
        `The board says: ${view.board.map(({ pool: id, posted, places }) => `${id} ${posted} degrees, ${places} places`).join('; ')}.`,
        view.inside
          ? `Now: ${view.inside.map(({ place, people, queue }) => `${place}: ${people.join(', ') || 'nobody'}${queue ? ` (${queue} queueing)` : ''}`).join('; ')}.`
          : '',
        view.waitingFor ? `You are queueing for the ${view.waitingFor}.` : '',
        `You know ${view.friends.map(({ name: friend, know }) => `${friend} (${know})`).join(', ')}.`,
        lines(
          'You remember',
          view.memories.map((m) => `day ${m.day + 1}, ${m.pool}: ${m.felt}, ${m.because}`),
        ),
        lines(
          'Letters you have',
          view.letters.map((letter) => `${letter.from}: ${letter.text}`),
        ),
        lines(
          'You heard',
          view.heard.map((saying) => `${saying.from} to ${saying.to}: ${saying.text}`),
        ),
        lines(
          'You have written to',
          past.flatMap(({ at, actions }) =>
            actions.flatMap((action) =>
              action.do === 'invite'
                ? [`${action.friend} on day ${Math.floor(at / 1440) + 1}`]
                : [],
            ),
          ),
        ),
        view.place === 'home'
          ? 'Do you visit this evening, write to anyone, or stay home?'
          : 'What do you do now?',
      ]
        .filter(Boolean)
        .join('\n'),
    toAction: (kind, input) => ({ ...(input as object), do: kind }) as GuestAction,
    ...(onTranscript ? { onTranscript } : {}),
  })
}

const lines = (title: string, entries: readonly string[]) =>
  entries.length === 0 ? '' : `${title}:\n${entries.map((entry) => `- ${entry}`).join('\n')}`
