/**
 * A small bathhouse and the town around it. Guests hear of it from each other,
 * choose evenings, share a few pools with too few places, and remember. Nobody
 * is scripted to arrive: a guest who has not heard of the place is never asked.
 */
import type { WorldDraw, WorldModel } from '../../src/world'
import { drawBathhouse } from './draw'

export type PoolId = 'cedar' | 'stone' | 'salt' | 'plunge'

export interface Pool {
  label: string
  places: number
  /** Degrees on the board at the door. */
  posted: number
  /** Degrees in the water. A failed boiler makes the board wrong. */
  water: number
}

export type Felt = 'lovely' | 'fine' | 'poor'

export interface Memory {
  day: number
  pool: PoolId
  felt: Felt
  /** What the guest would say decided it. */
  because: string
  with: string[]
  waitedMinutes: number
}

export interface Letter {
  from: string
  to: string
  text: string
  sentOn: number
  arrivesOn: number
  /** The sender's latest own visit when writing; null when it had none. */
  remembers: number | null
}

export interface Saying {
  at: number
  from: string
  to: string
  text: string
  about?: PoolId
  felt?: Felt
}

export interface Guest {
  /** Degrees and share of company this guest enjoys most. Private. */
  likes: { water: number; company: number }
  heard: boolean
  /** How well this guest knows others, 0 to 1. */
  ties: Record<string, number>
  where: 'home' | 'lounge' | PoolId
  /** Set while queueing for a pool. */
  waiting: { pool: PoolId; since: number } | null
  /** When a visit begins, or the current soak ends. */
  until: number | null
  soak: { waitedMinutes: number; with: string[] } | null
  idle: number
  memories: Memory[]
  letters: Letter[]
  sayings: Saying[]
}

/** What the evaluator reads and no guest is told. */
export interface BathhouseRecord {
  boiler: { pool: PoolId; failsOn: number }
  evenings: Array<{ guest: string; day: number; trail: string[]; invitedBy: Letter | null }>
  enjoyed: number[]
  waits: number[]
  sayings: number
  letters: { sent: number; lost: number }
  met: string[]
}

export interface BathhouseState {
  /** Minutes since midnight of day 0. */
  now: number
  days: number
  pools: Record<PoolId, Pool>
  guests: Record<string, Guest>
  queue: Array<{ guest: string; pool: PoolId }>
  post: Letter[]
  /** What was said a moment ago, for the drawing. */
  latest: Saying[]
  record: BathhouseRecord
}

export type GuestAction =
  | { do: 'visit' }
  | { do: 'invite'; friend: string; text: string }
  | { do: 'soak'; pool: PoolId }
  | { do: 'say'; to: string; text: string; about?: PoolId; felt?: Felt }
  | { do: 'leave' }

export interface GuestView {
  day: number
  time: string
  place: 'home' | 'lounge' | PoolId
  likes: { water: number; company: string }
  board: Array<{ pool: PoolId; label: string; posted: number; places: number }>
  /** Only inside: who is where now. */
  inside: Array<{ place: string; people: string[]; queue: number }> | null
  waitingFor: PoolId | null
  friends: Array<{ name: string; know: 'a little' | 'well' }>
  memories: Memory[]
  letters: Array<{ from: string; arrivedOn: number; text: string }>
  /** Said to this guest, or overheard. */
  heard: Saying[]
}

const DAY = 1440
const MORNING = 9 * 60
const OPENS = 18 * 60
const CLOSES = 21 * 60
const TICK = 20
const SOAK = 40
const LOST_LETTER = 0.12
const LATE_LETTER = 0.25
const NAMES = [
  ...['Ada', 'Bo', 'Chidi', 'Dara', 'Emre', 'Fern', 'Goro', 'Hana', 'Ines', 'Jun', 'Kofi'],
  ...['Lena', 'Mats', 'Noor', 'Otis', 'Priya', 'Quill', 'Rosa'],
]

export const day = (now: number) => Math.floor(now / DAY)
export const clock = (now: number) => {
  const minute = now % DAY
  return `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`
}
export const guestNames = (count: number): readonly string[] => NAMES.slice(0, count)
const isPool = (place: unknown): place is PoolId =>
  typeof place === 'string' && Object.hasOwn(OPENING_POOLS, place)
const inside = (guest: Guest) => guest.where !== 'home'

const OPENING_POOLS: Record<PoolId, Pool> = {
  cedar: { label: 'Cedar bath', places: 2, posted: 40, water: 40 },
  stone: { label: 'Stone bath', places: 3, posted: 37, water: 37 },
  salt: { label: 'Salt pool', places: 2, posted: 34, water: 34 },
  plunge: { label: 'Cold plunge', places: 1, posted: 14, water: 14 },
}

export function bathhouse(size: { guests: number; days: number } = { guests: 16, days: 14 }) {
  const names = guestNames(size.guests)
  const model: WorldModel<BathhouseState, GuestAction, GuestView> = {
    id: 'bathhouse',
    version: `1, ${names.length} guests, ${size.days} days`,
    assumptions: [
      'Invented for this example and fitted to nothing. A score here says nothing about real guests.',
      'Pleasure is one number: water near the taste, company near the taste, a friend in the pool, less for waiting.',
      'An evening moves in 20-minute steps, and a soak lasts 40 minutes.',
      `A letter is lost ${LOST_LETTER * 100}% of the time and a day late ${LATE_LETTER * 100}% of the time.`,
      'One boiler fails on a day drawn from the seed. The board at the door keeps its old temperature.',
      'Everyone in a room hears what is said there.',
    ],
    start: (draw) => openTown(names, size.days, draw),

    next(state) {
      if (day(state.now) >= state.days) return null
      return { at: state.now, actors: names.filter((name) => isDue(state, name)) }
    },

    view(state, name) {
      const me = state.guests[name]!
      const rooms = ['lounge', ...Object.keys(state.pools)]
      return {
        day: day(state.now),
        time: clock(state.now),
        place: me.where,
        likes: {
          water: me.likes.water,
          company: me.likes.company > 0.6 ? 'lively' : me.likes.company < 0.35 ? 'quiet' : 'some',
        },
        board: poolList(state).map(([pool, { label, posted, places }]) => ({
          pool,
          label,
          posted,
          places,
        })),
        inside: inside(me)
          ? rooms.map((place) => ({
              place,
              people: names.filter((other) => state.guests[other]!.where === place),
              queue: state.queue.filter(({ pool }) => pool === place).length,
            }))
          : null,
        waitingFor: me.waiting?.pool ?? null,
        friends: Object.entries(me.ties).map(([friend, tie]) => ({
          name: friend,
          know: tie >= 0.5 ? 'well' : 'a little',
        })),
        memories: me.memories.slice(-8),
        letters: me.letters
          .slice(-4)
          .map(({ from, arrivesOn, text }) => ({ from, arrivedOn: arrivesOn, text })),
        heard: me.sayings.slice(-6),
      }
    },

    refuse(state, name, action, earlier) {
      const me = state.guests[name]!
      const moves = (kind: GuestAction['do']) =>
        kind === 'visit' || kind === 'soak' || kind === 'leave'
      if (moves(action.do) && earlier.some((made) => moves(made.do)))
        return 'you have already moved'
      if (earlier.some((made) => made.do === action.do)) return `you have already done that`
      switch (action.do) {
        case 'visit':
          return inside(me) ? 'you are already here' : null
        case 'leave':
          return inside(me) ? null : 'you are at home'
        case 'soak':
          if (!inside(me)) return 'you are at home; visit first'
          if (!isPool(action.pool)) return `there is no pool '${action.pool}'`
          return me.where === action.pool ? 'you are in it' : null
        case 'say':
          if (!wellSaid(action.text)) return 'say something, in under 240 characters'
          if (action.about !== undefined && !isPool(action.about))
            return `there is no pool '${action.about}'`
          if (action.felt !== undefined && !['lovely', 'fine', 'poor'].includes(action.felt)) {
            return 'felt is lovely, fine or poor'
          }
          if (action.to === name || state.guests[action.to]?.where !== me.where || !inside(me)) {
            return `'${action.to}' is not here`
          }
          return null
        case 'invite':
          if (!wellSaid(action.text)) return 'write something, in under 240 characters'
          return Object.hasOwn(me.ties, action.friend) ? null : `you do not know '${action.friend}'`
        default:
          return 'nobody can do that here'
      }
    },

    step(state, { actions, draw }) {
      state.latest = []
      const moved = new Set<string>()
      for (const { actor, action } of actions) {
        const me = state.guests[actor]!
        if (action.do === 'invite') post(state, actor, action, draw)
        if (action.do === 'say') speak(state, actor, action)
        if (action.do === 'visit') {
          moved.add(actor)
          me.until =
            day(state.now) * DAY +
            OPENS +
            TICK * Math.floor(draw('arrives', actor, state.now)() * 4)
        }
        if (action.do === 'leave' || action.do === 'soak') {
          moved.add(actor)
          finishSoak(state, actor)
          me.waiting = null
          state.queue = state.queue.filter(({ guest }) => guest !== actor)
          if (action.do === 'leave') me.where = 'home'
          else {
            me.where = 'lounge'
            me.waiting = { pool: action.pool, since: state.now }
            state.queue.push({ guest: actor, pool: action.pool })
          }
        }
      }
      for (const name of names) {
        const me = state.guests[name]!
        if (moved.has(name) || !inside(me)) continue
        // A guest with nothing to do drifts off.
        if (me.where === 'lounge' && !me.waiting) me.idle += 1
        if (me.idle >= 3) me.where = 'home'
      }
      admit(state)
      advanceClock(state)
      // Places freed by soaks that just ended go to whoever is queueing.
      admit(state)
      return state
    },

    outcome(state) {
      const { evenings, enjoyed, waits, met, letters, sayings } = state.record
      const visitors = new Set(evenings.map(({ guest }) => guest))
      const again = [...visitors].filter(
        (name) => evenings.filter(({ guest }) => guest === name).length > 1,
      )
      const invited = evenings.filter(({ invitedBy }) => invitedBy)
      const trails = new Set(evenings.map(({ trail }) => trail.join('>')))
      return {
        guestsReached: visitors.size,
        visits: evenings.length,
        shareReturning: ratio(again.length, visitors.size),
        meanPleasure: mean(enjoyed),
        meanWaitMinutes: mean(waits),
        // Of the first visits a letter led to, how many came from someone who had been there.
        invitedFromMemory: ratio(
          invited.filter(({ invitedBy }) => invitedBy!.remembers !== null).length,
          invited.length,
        ),
        distinctEvenings: ratio(trails.size, evenings.length),
        friendshipsMade: met.length,
        lettersSent: letters.sent,
        lettersLost: letters.lost,
        sayings,
      }
    },

    draw: drawBathhouse,
  }
  return model
}

function openTown(names: readonly string[], days: number, draw: WorldDraw): BathhouseState {
  const luck = draw('town')
  const guests = Object.fromEntries(
    names.map((name): [string, Guest] => [
      name,
      {
        // One in six comes for the cold.
        likes: { water: luck() < 1 / 6 ? 15 : Math.round(33 + luck() * 8), company: luck() },
        heard: false,
        ties: {},
        where: 'home',
        waiting: null,
        until: null,
        soak: null,
        idle: 0,
        memories: [],
        letters: [],
        sayings: [],
      },
    ]),
  )
  // Everyone knows the next in the ring and one other, so word can reach anyone.
  for (const [index, name] of names.entries()) {
    for (const step of [1, 2 + Math.floor(luck() * Math.max(1, names.length - 3))]) {
      const other = names[(index + step) % names.length]!
      if (other === name) continue
      guests[name]!.ties[other] = 0.4
      guests[other]!.ties[name] = 0.4
    }
  }
  const first = Math.floor(luck() * names.length)
  for (const share of [0, 1 / 3, 2 / 3]) {
    guests[names[(first + Math.floor(share * names.length)) % names.length]!]!.heard = true
  }
  return {
    now: MORNING,
    days,
    pools: structuredClone(OPENING_POOLS),
    guests,
    queue: [],
    post: [],
    latest: [],
    record: {
      boiler: {
        pool: luck() < 0.5 ? 'cedar' : 'stone',
        failsOn: Math.floor(days * (0.3 + luck() * 0.3)),
      },
      evenings: [],
      enjoyed: [],
      waits: [],
      sayings: 0,
      letters: { sent: 0, lost: 0 },
      met: [],
    },
  }
}

function isDue(state: BathhouseState, name: string): boolean {
  const guest = state.guests[name]!
  if (state.now % DAY === MORNING) return guest.heard
  if (guest.where === 'home') return false
  if (guest.waiting) return state.now - guest.waiting.since >= 2 * TICK
  return guest.where === 'lounge'
}

function post(
  state: BathhouseState,
  from: string,
  { friend, text }: { friend: string; text: string },
  draw: WorldDraw,
): void {
  const luck = draw('letter', from, state.now)
  state.record.letters.sent += 1
  if (luck() < LOST_LETTER) {
    state.record.letters.lost += 1
    return
  }
  const today = day(state.now)
  state.post.push({
    from,
    to: friend,
    text,
    sentOn: today,
    arrivesOn: today + 1 + (luck() < LATE_LETTER ? 1 : 0),
    remembers: state.guests[from]!.memories.at(-1)?.day ?? null,
  })
}

function speak(
  state: BathhouseState,
  from: string,
  { to, text, about, felt }: Extract<GuestAction, { do: 'say' }>,
): void {
  const saying = {
    at: state.now,
    from,
    to,
    text,
    ...(about ? { about } : {}),
    ...(felt ? { felt } : {}),
  }
  const here = state.guests[from]!.where
  for (const [name, guest] of Object.entries(state.guests)) {
    if (name === from || guest.where !== here) continue
    guest.sayings = [...guest.sayings, saying].slice(-12)
  }
  closer(state, from, to, 0.2)
  state.latest.push(saying)
  state.record.sayings += 1
}

function closer(state: BathhouseState, a: string, b: string, by: number): void {
  const before = state.guests[a]!.ties[b]
  const tie = Math.min(1, Math.round(((before ?? 0) + by) * 100) / 100)
  state.guests[a]!.ties[b] = tie
  state.guests[b]!.ties[a] = tie
  if (before === undefined) state.record.met.push(`${a} and ${b}`)
}

function finishSoak(state: BathhouseState, name: string): void {
  const guest = state.guests[name]!
  if (!isPool(guest.where) || !guest.soak) return
  const pool = state.pools[guest.where]
  const { waitedMinutes, with: company } = guest.soak
  const off = pool.water - guest.likes.water
  const crowd = company.length / Math.max(1, pool.places - 1)
  const friends = company.filter((other) => (guest.ties[other] ?? 0) >= 0.4).length
  const pleasure =
    1.1 -
    Math.min(0.7, Math.abs(off) / 12) -
    0.35 * Math.abs(crowd - guest.likes.company) +
    (friends > 0 ? 0.15 : 0) -
    Math.min(0.3, waitedMinutes / 200)
  const because =
    Math.abs(off) > 4
      ? off > 0
        ? 'the water was too hot for me'
        : 'the water was too cool for me'
      : waitedMinutes >= 40
        ? 'I waited too long'
        : crowd - guest.likes.company > 0.4
          ? 'it was too crowded'
          : friends > 0
            ? 'I had a friend with me'
            : 'the water was right'
  const felt: Felt = pleasure > 0.7 ? 'lovely' : pleasure > 0.45 ? 'fine' : 'poor'
  guest.memories.push({
    day: day(state.now),
    pool: guest.where,
    felt,
    because,
    with: company,
    waitedMinutes,
  })
  state.record.enjoyed.push(Math.round(Math.max(0, Math.min(1, pleasure)) * 1000) / 1000)
  for (const other of company) if (other > name) closer(state, name, other, 0.05)
  guest.where = 'lounge'
  guest.soak = null
  guest.until = null
  guest.idle = 0
}

/** The queue is served in the order its members joined it. */
function admit(state: BathhouseState): void {
  state.queue = state.queue.filter(({ guest: name, pool }) => {
    const others = Object.keys(state.guests).filter((other) => state.guests[other]!.where === pool)
    if (others.length >= state.pools[pool].places) return true
    const guest = state.guests[name]!
    const waitedMinutes = state.now - guest.waiting!.since
    state.record.waits.push(waitedMinutes)
    state.record.evenings
      .filter((evening) => evening.guest === name)
      .at(-1)
      ?.trail.push(pool)
    guest.where = pool
    guest.waiting = null
    guest.idle = 0
    guest.until = state.now + SOAK
    guest.soak = { waitedMinutes, with: others }
    for (const other of others) state.guests[other]!.soak?.with.push(name)
    return false
  })
}

function advanceClock(state: BathhouseState): void {
  const today = day(state.now)
  const people = Object.entries(state.guests)
  const evening = today * DAY + OPENS
  const expected = people.some(([, guest]) => inside(guest) || guest.until !== null)
  const next = Math.max(evening, state.now + TICK)
  if (expected && next <= today * DAY + CLOSES) {
    state.now = next
    for (const [name, guest] of people) {
      if (isPool(guest.where) && guest.until! <= next) finishSoak(state, name)
      if (guest.where !== 'home' || guest.until === null || guest.until > next) continue
      const first = !state.record.evenings.some((visit) => visit.guest === name)
      state.record.evenings.push({
        guest: name,
        day: today,
        trail: [],
        invitedBy: first ? (guest.letters[0] ?? null) : null,
      })
      guest.where = 'lounge'
      guest.until = null
      guest.idle = 0
    }
    return
  }
  for (const [name, guest] of people) {
    finishSoak(state, name)
    Object.assign(guest, { where: 'home', waiting: null, until: null, soak: null, idle: 0 })
  }
  state.queue = []
  state.now = (today + 1) * DAY + MORNING
  const { boiler } = state.record
  if (today + 1 === boiler.failsOn) state.pools[boiler.pool].water -= 12
  state.post = state.post.filter((letter) => {
    if (letter.arrivesOn > today + 1) return true
    const reader = state.guests[letter.to]!
    reader.letters.push(letter)
    reader.heard = true
    return false
  })
}

export function poolList(state: BathhouseState): Array<[PoolId, Pool]> {
  return Object.entries(state.pools) as Array<[PoolId, Pool]>
}

const wellSaid = (text: unknown) =>
  typeof text === 'string' && text.trim().length > 0 && text.length <= 240
const ratio = (part: number, whole: number) => (whole === 0 ? null : part / whole)
const mean = (values: readonly number[]) =>
  ratio(
    values.reduce((sum, value) => sum + value, 0),
    values.length,
  )
