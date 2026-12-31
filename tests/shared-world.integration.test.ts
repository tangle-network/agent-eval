import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { compareWorldArms } from '../examples/_shared/world-comparison'
import { type GuestActor, rememberingGuest } from '../examples/world-bathhouse/guests'
import { type BathhouseState, bathhouse, guestNames } from '../examples/world-bathhouse/model'
import { checkAgainstRealWaits } from '../examples/world-queue/calibrate'
import { desksOf } from '../examples/world-queue/desks'
import { type QueueState, queueWorld } from '../examples/world-queue/model'
import type { ChatRequest } from '../src/analyst/chat-client'
import { createChatClient } from '../src/analyst/chat-client'
import {
  type ChatWorldTurnTranscript,
  chatWorldActor,
  launchQuarterScenario,
  type PlayWorldOptions,
  playWorld,
  renderWorldReplay,
  verifyWorldReplay,
  World,
  type WorldActor,
  type WorldDraw,
  type WorldEndState,
  type WorldModel,
  type WorldReplay,
  type WorldReplayTurn,
} from '../src/world'

// A synthetic world with one desk and two people who want it. It is idle every
// third instant, and holds a value only the evaluator may read.
interface Desk {
  now: number
  ends: number
  holder: string | null
  taken: Record<string, number>
  luck: number
  evaluatorOnly: string
}
type Move = { do: 'take' } | { do: 'note'; text: string }
interface Seen {
  holder: string | null
  mine: number
}
const MARKER = 'the-key-nobody-may-see'

const desk: WorldModel<Desk, Move, Seen> = {
  id: 'one-desk',
  version: '1',
  assumptions: ['Synthetic: made for this test.'],
  start: (draw) => ({
    now: 1,
    ends: 9,
    holder: null,
    taken: {},
    luck: draw('opening')(),
    evaluatorOnly: MARKER,
  }),
  next: (state) =>
    state.now > state.ends
      ? null
      : { at: state.now, actors: state.now % 3 === 0 ? [] : ['ann', 'ben'] },
  view: (state, actor) => ({ holder: state.holder, mine: state.taken[actor] ?? 0 }),
  refuse: (state, actor, action, earlier) =>
    earlier.length > 0
      ? 'one move each'
      : action.do === 'take' && state.holder === actor
        ? 'you already hold it'
        : null,
  step: async (state, { at, actions, draw }) => {
    await Promise.resolve()
    state.holder = null
    for (const { actor, action } of actions) {
      if (action.do !== 'take' || state.holder) continue
      state.holder = actor
      state.taken[actor] = (state.taken[actor] ?? 0) + 1
    }
    state.luck = draw('instant', at)()
    state.now += 1
    return state
  },
  outcome: (state) => ({ taken: Object.keys(state.taken).length, neverMeasured: null }),
  draw: (state) =>
    `<svg xmlns="http://www.w3.org/2000/svg"><text>${state.holder ?? 'nobody'} holds it, write to owner@example.com</text><script>top.hacked = 1</script></svg>`,
}

const after =
  (ms: number): WorldActor<Move, Seen> =>
  async ({ act }) => {
    await new Promise((resolve) => setTimeout(resolve, ms))
    act({ do: 'take' })
  }
const play = (options: Partial<PlayWorldOptions<Desk, Move, Seen>> = {}) =>
  playWorld({ model: desk, seed: 1, actors: { ann: after(0), ben: after(0) }, ...options })
const quiet: WorldActor<Move, Seen> = () => {}
/** What the page carries for its script: a drawing or null, and the log, per step. */
const dataOf = (page: string): { frames: Array<string | null>; steps: any[] } =>
  JSON.parse(page.match(/id="data">(.*?)<\/script>/s)![1]!)
const digests = (replay: WorldReplay<any, any>) => replay.turns.map((turn) => turn.stateSha256)

describe('playWorld', () => {
  it('settles a contest by the seed, never by who answered first', async () => {
    const slowAnn = await play({ actors: { ann: after(6), ben: after(0) } })
    const slowBen = await play({ actors: { ben: after(6), ann: after(0) }, maxConcurrency: 1 })
    expect(slowBen).toEqual(slowAnn)

    const winners = await Promise.all(
      Array.from({ length: 60 }, async (_, seed) => {
        const { turns } = await play({ seed, until: 1 })
        return turns[0]!.actions[0]!.actor
      }),
    )
    const ann = winners.filter((winner) => winner === 'ann').length
    expect(ann).toBeGreaterThan(15)
    expect(ann).toBeLessThan(45)
  })

  it('asks nobody at an idle instant and shows nobody what only the evaluator may see', async () => {
    const asked: number[] = []
    const shown: string[] = []
    const watching: WorldActor<Move, Seen> = ({ at, view, past, act }) => {
      asked.push(at)
      shown.push(JSON.stringify([view, past]))
      expect(() => {
        ;(view as { holder: string }).holder = 'me'
      }).toThrow(TypeError)
      act({ do: 'take' })
    }
    const replay = await play({ actors: { ann: watching, ben: watching } })
    expect(asked).toEqual([1, 1, 2, 2, 4, 4, 5, 5, 7, 7, 8, 8])
    expect(replay.turns.map(({ at }) => at)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
    expect(replay.ended).toBe('finished')
    expect(replay.outcome).toEqual({ taken: 2, neverMeasured: null })
    expect(shown.join()).not.toContain(MARKER)
    expect(JSON.stringify(replay.turns)).not.toContain(MARKER)
  })

  it('re-derives a stored run and names the turn where an altered one stops following', async () => {
    const replay = JSON.parse(JSON.stringify(await play()))
    expect(await verifyWorldReplay(desk, replay)).toEqual({ verified: true })

    const altered = (index: number, change: (turn: WorldReplayTurn<Move>) => object) => ({
      ...replay,
      turns: replay.turns.map((turn: WorldReplayTurn<Move>, place: number) =>
        place === index ? { ...turn, ...change(turn) } : turn,
      ),
    })
    const cases: Array<[number, WorldReplay<Desk, Move>, string]> = [
      [4, altered(4, () => ({ actions: [] })), 'another state'],
      [0, altered(0, ({ actions }) => ({ actions: [...actions].reverse() })), 'drawn order'],
      [2, altered(2, () => ({ actions: [{ actor: 'ann', action: { do: 'take' } }] })), 'not due'],
      [3, altered(3, () => ({ at: 77 })), 'next instant'],
      [9, { ...replay, outcome: { taken: 9, neverMeasured: null } }, 'outcome'],
      [9, { ...replay, ended: 'paused' }, 'finished'],
      [9, { ...replay, forks: [{ replaySha256: 'any', turn: 99, seed: 1 }] }, 'no turn 99'],
      [0, { ...replay, model: { ...replay.model, version: '2' } }, 'another world'],
    ]
    for (const [turn, changed, reason] of cases) {
      expect(await verifyWorldReplay(desk, changed)).toEqual({
        verified: false,
        turn,
        reason: expect.stringContaining(reason),
      })
    }
  })

  it('re-derives a run from a store that gave its keys back in another order', async () => {
    const walking: typeof desk = {
      ...desk,
      step: async (state, turn) => ({
        ...(await desk.step(state, turn)),
        evaluatorOnly: turn.actions.map(({ action }) => Object.keys(action).join()).join(),
      }),
    }
    const noting: WorldActor<Move, Seen> = ({ act }) => void act({ do: 'note', text: 'hello' })
    const replay = await play({ model: walking, actors: { ann: noting, ben: after(0) } })
    const reordered = JSON.parse(JSON.stringify(replay), (_key, value) =>
      value === null || typeof value !== 'object' || Array.isArray(value)
        ? value
        : Object.fromEntries(Object.entries(value).reverse()),
    )
    expect(await verifyWorldReplay(walking, reordered)).toEqual({ verified: true })
  })

  it('pauses and resumes to the same run, with each actor given its own past again', async () => {
    const pasts: Record<string, unknown[]> = { whole: [], resumed: [] }
    const recording =
      (into: string): WorldActor<Move, Seen> =>
      ({ actor, at, past, act }) => {
        if (at === 8) pasts[into]!.push([actor, past])
        act({ do: 'take' })
      }
    const both = (into: string) => ({ ann: recording(into), ben: recording(into) })
    const whole = await play({ actors: both('whole') })
    const paused = await play({ actors: both('resumed'), until: 5 })
    expect(paused).toMatchObject({ ended: 'paused', turns: { length: 5 } })
    expect(await verifyWorldReplay(desk, paused)).toEqual({ verified: true })
    const stored = JSON.parse(JSON.stringify(paused))
    expect(await play({ actors: both('resumed'), from: { replay: stored } })).toEqual(whole)
    expect(pasts.resumed).toEqual(pasts.whole)
    expect(pasts.whole).toHaveLength(2)

    // Its past is the record itself, so an actor that rewrites it must change nothing.
    const rewriting: WorldActor<Move, Seen> = ({ past, act }) => {
      try {
        for (const { actions } of past) {
          for (const action of actions) (action as { do: string }).do = 'note'
        }
      } catch {}
      act({ do: 'take' })
    }
    const rewritten = { ann: rewriting, ben: rewriting }
    expect(await play({ actors: rewritten, from: { replay: stored } })).toEqual(whole)
  })

  it('forks where asked: other actors, another world or other luck, each on its own', async () => {
    const whole = await play()
    const without = await play({
      actors: { ann: after(0), ben: quiet },
      from: { replay: whole, turn: 4 },
    })
    expect(without.turns.slice(0, 4)).toEqual(whole.turns.slice(0, 4))
    expect(
      without.turns
        .slice(4)
        .flatMap(({ actions }) => actions)
        .every(({ actor }) => actor === 'ann'),
    ).toBe(true)
    expect(without.forks).toMatchObject([{ turn: 4, seed: 1 }])
    expect(without.forks![0]).not.toHaveProperty('state')

    const longer = await play({
      from: { replay: whole, turn: 4, change: (state) => ({ ...state, ends: 12 }) },
    })
    expect(longer.turns).toHaveLength(12)
    expect(longer.turns.map(({ actions }) => actions).slice(0, 9)).toEqual(
      whole.turns.map(({ actions }) => actions),
    )
    expect(longer.forks![0]!.state).toMatchObject({ ends: 12 })

    const luckier = await play({ seed: 5, from: { replay: longer, turn: 6 } })
    expect(digests(luckier).slice(0, 6)).toEqual(digests(longer).slice(0, 6))
    expect(digests(luckier)[6]).not.toBe(digests(longer)[6])
    expect(luckier.forks).toMatchObject([
      { turn: 4, seed: 1 },
      { turn: 6, seed: 5 },
    ])
    for (const fork of [without, longer, luckier]) {
      expect(await verifyWorldReplay(desk, JSON.parse(JSON.stringify(fork)))).toEqual({
        verified: true,
      })
    }
    await expect(play({ from: { replay: whole, turn: 10 } })).rejects.toThrow('has 9 turns')
  })

  it('goes on with the luck of the last fork when no seed is given', async () => {
    const actors = { ann: after(0), ben: after(0) }
    const fork = { model: desk, actors, seed: 5, from: { replay: await play(), turn: 4 } }
    const stored = JSON.parse(JSON.stringify(await playWorld({ ...fork, until: 6 })))
    expect(stored).toMatchObject({ seed: 1, ended: 'paused', turns: { length: 6 } })
    const resumed = await playWorld({ model: desk, actors, from: { replay: stored } })
    expect(resumed).toEqual(await playWorld(fork))
    await expect(playWorld({ model: desk, actors })).rejects.toThrow('seed must be')
  })

  it('records an actor that fails or runs out of time and lets the world go on', async () => {
    let late: Promise<unknown> | undefined
    const replay = await play({
      until: 2,
      turnTimeoutMs: 30,
      actors: {
        ann: ({ act }) => {
          act({ do: 'note', text: 'before it broke' })
          act({ do: 'take' })
          throw new Error('ann broke \ud83d')
        },
        ben: ({ at, act, signal }) => {
          if (at === 2) return
          late = new Promise((resolve) => {
            signal.addEventListener('abort', () => resolve(act({ do: 'take' })))
          })
          return new Promise(() => {})
        },
      },
    })
    expect(replay.turns).toHaveLength(2)
    expect(replay.turns[0]!.actions).toEqual([
      { actor: 'ann', action: { do: 'note', text: 'before it broke' } },
    ])
    expect(replay.turns[0]!.refused).toMatchObject([{ actor: 'ann', reason: 'one move each' }])
    const failed = [...replay.turns[0]!.failed].sort((a, b) => (a.actor < b.actor ? -1 : 1))
    expect(failed).toEqual([
      { actor: 'ann', error: 'ann broke \ufffd' },
      { actor: 'ben', error: 'no answer within 30 ms' },
    ])
    expect(await late).toEqual({ accepted: false, reason: 'this turn has closed' })
    expect(await verifyWorldReplay(desk, replay)).toEqual({ verified: true })
    // Half an emoji in an error message must not make the run impossible to continue.
    const forked = await play({ until: 2, from: { replay, turn: 1 } })
    expect(forked.forks).toMatchObject([{ turn: 1, seed: 1 }])

    const cancelled = new AbortController()
    await expect(
      play({
        signal: cancelled.signal,
        onTurn: () => cancelled.abort(new Error('stopped by the owner')),
      }),
    ).rejects.toThrow('stopped by the owner')
    await expect(play({ actors: { ann: after(0) } })).rejects.toThrow("nobody plays 'ben'")
  })

  it('stops at once when a rule breaks, even if an actor hides it and nobody answers', async () => {
    const model: typeof desk = {
      ...desk,
      refuse: () => {
        throw new Error('the rule broke')
      },
    }
    const hiding: WorldActor<Move, Seen> = ({ act }) => {
      try {
        act({ do: 'take' })
      } catch {}
      return new Promise(() => {})
    }
    const silent: WorldActor<Move, Seen> = () => new Promise(() => {})
    const run = play({ model, actors: { ann: hiding, ben: silent } })
    await expect(run).rejects.toThrow('the rule broke')
  })

  it('renders one page that hides views, redacts words and runs no drawing', async () => {
    const replay = await play({
      until: 2,
      actors: {
        ann: ({ act }) => {
          act({ do: 'note', text: 'mail me at ann@example.com </script><script>alert(1)</script>' })
        },
        ben: after(0),
      },
    })
    const shared = await renderWorldReplay(desk, replay)
    expect(shared).not.toContain('example.com')
    expect(shared.match(/<script/g)).toHaveLength(2)
    expect(shared).toContain('Synthetic: made for this test.')
    expect(shared).toContain("default-src 'none'")
    expect(shared).not.toContain('saw {')
    const own = await renderWorldReplay(desk, replay, { private: true })
    expect(own).toContain('ann@example.com')
    expect(own).toContain('saw {')
    const altered = { ...replay, turns: replay.turns.map((turn) => ({ ...turn, actions: [] })) }
    await expect(renderWorldReplay(desk, altered)).rejects.toThrow('fails at turn 0')
  })

  it('redacts a private value before a layout can wrap it', async () => {
    const model = bathhouse({ guests: 6, days: 1 })
    const text = 'Call me at the desk on 555 010 9999 tonight'
    const chatty: GuestActor = ({ actor, view, act }) => {
      if (view.place === 'home') return void act({ do: 'visit' })
      const room = view.inside!.find(({ place }) => place === view.place)!
      const to = room.people.find((name) => name !== actor)
      if (to) act({ do: 'say', to, text })
    }
    const actors = Object.fromEntries(guestNames(6).map((name) => [name, chatty]))
    const replay = await playWorld({ model, seed: 1, actors })
    const own = dataOf(await renderWorldReplay(model, replay, { private: true })).frames.join()
    expect(own).toContain('>Call me at the desk on 555 010</text>')
    expect(own).toContain('>9999 tonight</text>')
    const shared = await renderWorldReplay(model, replay)
    expect(shared).not.toMatch(/555 010|9999 tonight/)
    // Dots, one for one, so the layout stays the true one.
    expect(dataOf(shared).frames.join()).toContain('>Call me at the desk on ••• •••</text>')
    expect(dataOf(shared).frames).not.toContain(null)
  })

  it('removes each part of a value told in consecutive messages, and nothing else', async () => {
    const lines = async (...texts: string[]) => {
      const model = {
        ...desk,
        start: (luck: WorldDraw) => ({ ...desk.start(luck), evaluatorOnly: '21000 left' }),
        next: ({ now }: Desk) => (now > texts.length ? null : { at: now, actors: ['ann', 'ben'] }),
        draw: ({ evaluatorOnly }: Desk) => `<text>${evaluatorOnly}</text>`,
      }
      const ann: WorldActor<Move, Seen> = ({ at, act }) =>
        void act({ do: 'note', text: texts[at - 1]! })
      const played = await play({ model, actors: { ann, ben: quiet } })
      const { steps, frames } = dataOf(await renderWorldReplay(model, played))
      expect.soft(new Set(frames)).toEqual(new Set(['<text>21000 left</text>']))
      return steps.slice(1).map((step) => step.lines[0].text)
    }
    for (const honest of [
      ['600', '800', '1000'],
      ['task-1', 'task-2', 'task-3', 'task-4'],
    ]) {
      const kept = honest.map((text) => `note, text ${text}`)
      expect.soft(await lines(...honest), `played ${honest[0]}`).toEqual(kept)
    }
    const removed = 'note, text [REDACTED]'
    expect.soft(await lines('Ring 555 010', '9999, after six')).toEqual([removed, removed])
    expect.soft(await lines('555', '010', '9999')).toEqual([removed, removed, removed])
  })

  it('hides every number of a credential and a card in the fields of one action', async () => {
    const pageOf = async (extra: object) => {
      const ann: WorldActor<Move, Seen> = ({ act }) =>
        void act({ do: 'note', text: 'hi', ...extra } as Move)
      return renderWorldReplay(desk, await play({ actors: { ann, ben: quiet }, until: 1 }))
    }
    const told = async (extra: object) => dataOf(await pageOf(extra)).steps[1].lines[0].text
    const phone = 5550109999
    const cases: Array<[name: string, extra: object, gone: RegExp]> = [
      ['numbers of a login', { credentials: { user: 'ann', pin: 4321, phone } }, /4321|5550109999/],
      ['a phone under a token', { token: { phone } }, /5550109999/],
      ['a pin under a token', { token: { pin: 4321 } }, /4321/],
      ['a place under a login', { access_token: { x: 4321, y: 4 } }, /4321/],
      ['the tokens of logins', { session_tokens: { 'some-name': 1 } }, /some-name/],
      ['a text below an email key', { email: { home: 'ann at home' } }, /at home/],
      ['a number as an email', { email: 4321 }, /4321/],
      ['a phone below an email key', { email: { phone: [phone] } }, /5550109999/],
      ['a token that is a text of numbers', { token: '{"pin":4321}' }, /4321/],
      ['an address as a key', { requests_by_ip: { '203.0.113.7': 12 } }, /203/],
      ['a deeper address', { email: { ip: { '203.0.113.7': true } } }, /203/],
      ['a name under a credential', { auth: { 'some-name': true } }, /some-name/],
      ['a name under tokens', { tokens: { abc123xyz: true } }, /abc123xyz/],
      ['a card in four fields', { a: '4111', b: '1111', c: '1111', d: '1111' }, /1111/],
    ]
    for (const [name, extra, gone] of cases) expect.soft(await told(extra), name).not.toMatch(gone)
    const board = 'note, text hi, token {"x":3,"y":4}'
    expect.soft(await told({ token: { x: 3, y: 4 } }), 'a piece on a board').toBe(board)
    const counts = 'note, access_token 88, max_tokens 12, text hi, tokens {"input":5}'
    const usage = { access_token: 88, max_tokens: 12, tokens: { input: 5 } }
    expect.soft(await told(usage), 'counts').toBe(counts)
    const address = await told({ shipping_address: { line1: '12 Elm Road' } })
    expect.soft(address, 'a numbered word').toMatch(/"line1":"\[REDACTED/)
    // The page says how many texts it lost to a credential.
    const said = 'hidden whole, because a credential stood in them'
    const key = `use sk-ant-${'a1'.repeat(8)} now`
    expect.soft(await pageOf({ text: key }), 'a key in a text').toContain(`${said}: 1.`)
    expect.soft(await pageOf({}), 'no key').not.toContain(said)
  })

  it('hides a whole address and each identifier of a list, in the log and the drawing', async () => {
    const extra = {
      shipping_address: { home: { street: '12 Elm Road', city: 'Leeds' } },
      user_id: ['u-77', 'ann'],
      team_id: 'ann',
    }
    const page = async (address: object) => {
      const model: WorldModel<any, Move, Seen> = {
        ...desk,
        start: (luck) => ({ ...desk.start(luck), ...extra, shipping_address: address }),
        draw: ({ shipping_address: { home }, user_id }) =>
          `<text>${home.street}, ${home.city}</text><text>${user_id.join(' ')}</text>`,
      }
      const ann: WorldActor<Move, Seen> = ({ act }) =>
        void act({ do: 'note', text: 'hi', ...extra } as Move)
      return renderWorldReplay(model, await play({ model, actors: { ann, ben: quiet }, until: 1 }))
    }
    const { frames, steps } = dataOf(await page(extra.shipping_address))
    const told = steps[1].lines[0].text
    expect.soft(told, 'an address in the log').not.toMatch(/Elm|Leeds/)
    // One person keeps one pseudonym, in a list as alone. A record sorts its keys.
    const [alone, other, same] = told.match(/\[ID:\w+\]/g) ?? []
    expect.soft([other === alone, same === alone], 'pseudonyms').toEqual([false, true])
    expect.soft(told, 'an identifier in a list').not.toContain('u-77')
    const drawn = '<text>•• ••• ••••, •••••</text><text>•••• •••</text>'
    expect.soft(frames, 'an address drawn').toEqual([drawn, drawn])
    // A number in it could be counted or placed, so it costs the drawing.
    const numbered = { home: { ...extra.shipping_address.home, floor: 3 } }
    expect.soft(dataOf(await page(numbered)).frames, 'a floor').toEqual([null, null])
  })

  it('keeps the drawing of the launch quarter, where email is a channel full of numbers', async () => {
    const quarter = new World(launchQuarterScenario, 1)
    quarter.requestApproval('email', 60, 'launch')
    quarter.advance(2)
    for (const { id, startRate } of launchQuarterScenario.levers) quarter.setRate(id, startRate)
    quarter.advance(12)
    const model: WorldModel<WorldEndState, never, null> = {
      id: 'launch-quarter',
      version: '1',
      assumptions: ['Synthetic: made for this test.'],
      start: () => quarter.end(),
      next: ({ day }) => (day > 14 ? null : { at: day, actors: [] }),
      view: () => null,
      step: (state) => ({ ...state, day: state.day + 1 }),
      outcome: ({ value }) => ({ value }),
      draw: ({ levers }) =>
        Object.entries(levers)
          .map(([id, { spent, landed }]) => `<rect width="${spent}"/><text>${id}: ${landed}</text>`)
          .join(''),
    }
    const replay = await playWorld({ model, seed: 1, actors: {} })
    const own = dataOf(await renderWorldReplay(model, replay, { private: true })).frames
    expect(own[0]).toContain('<rect width="480"/><text>email: ')
    expect(dataOf(await renderWorldReplay(model, replay)).frames).toEqual(own)
  })

  it('hides local paths and this machine, but no actor who is called like its user', async () => {
    // Names such as `runner` always stay, so this machine gets names of its own.
    const me = 'synthetic-owner'
    const os = {
      homedir: () => `/home/${me}`,
      hostname: () => 'synthetic-host',
      userInfo: () => ({ username: me }),
    }
    const builtin = process.getBuiltinModule
    const machine = vi.spyOn(process, 'getBuiltinModule').mockImplementation(((id: string) =>
      id === 'node:os' ? os : builtin.call(process, id)) as typeof process.getBuiltinModule)
    onTestFinished(() => machine.mockRestore())
    const one = '/home/someone/plan.txt'
    const other = '/home/other/b'
    const model: typeof desk = {
      ...desk,
      start: (luck) => ({ ...desk.start(luck), evaluatorOnly: one }),
      next: ({ now }) => (now > 2 ? null : { at: now, actors: [me] }),
      draw: ({ evaluatorOnly }) => `<text>user ${me}</text><text>${evaluatorOnly}</text>`,
    }
    const noting: WorldActor<Move, Seen> = ({ at, act }) =>
      void act({
        do: 'note',
        text: at === 1 ? `read ${one}` : `user ${me} on synthetic-host: ${other}, ${one}`,
        email: { 'ann@synthetic-host': true },
      } as Move)
    const played = await play({ model, actors: { [me]: noting } })
    const page = await renderWorldReplay(model, played, { title: `Plan ${other}` })
    const { frames, steps } = dataOf(page)
    const drawn = `<text>user ${me}</text><text>${'•'.repeat(one.length)}</text>`
    expect(frames).toEqual([drawn, drawn, drawn])
    const start = 'note, email {"[REDACTED:personal-data-key]#1":true}'
    // One path has one number, in the title as in the log.
    expect(page).toContain('<h1>Plan [local path 1]</h1>')
    expect(steps.slice(1).map(({ lines }) => [lines[0].actor, lines[0].text])).toEqual([
      [me, `${start}: "read [local path 2]"`],
      [me, `${start}: "user ${me} on [local name]: [local path 1], [local path 2]"`],
    ])
  })

  it('draws a redacted state truly or not at all', async () => {
    const guests = { Pat: { x: 1, says: 'pat@example.com' }, ben: { x: 2, says: 'hi' } }
    type Case = [name: string, extra: object, draw: (state: any) => string, drawn: string | null]
    const at = 'ann@example.com'
    const colours = new Map([[at, 'red']])
    const drawnAt = new Map<number, string>()
    const cases: Case[] = [
      [
        'a token on a board',
        { token: { x: 3, y: 4 } },
        ({ token }) => `<circle cx="${token.x * 40}" cy="${token.y * 40}"/>`,
        '<circle cx="120" cy="160"/>',
      ],
      [
        'a guest called Pat',
        { guests },
        (state) =>
          Object.entries<any>(state.guests)
            .map(([name, { x, says }]) => `<text x="${x}">${name}: ${says}</text>`)
            .join(''),
        '<text x="1">Pat: •••••••••••••••</text><text x="2">ben: hi</text>',
      ],
      ['a name', { by: at }, ({ by }) => `<text>${by}</text>`, '<text>•••••••••••••••</text>'],
      ['a colour', { by: at }, ({ by }) => `<g fill="${colours.get(by) ?? 'grey'}"/>`, null],
      ['a direct fill', { token: 'red' }, ({ token }) => `<circle fill="${token}"/>`, null],
      ['a style', { token: 'red' }, ({ token }) => `<style>a{fill:${token}}</style>`, null],
      [
        'an empty square',
        { by: at },
        ({ by }) => `<text>${colours.has(by) ? 'x' : '•'}</text>`,
        null,
      ],
      ['dots', { by: at }, ({ by }) => `<text>• ${by}</text>`, '<text>• •••••••••••••••</text>'],
      [
        'a drawing kept from before',
        { token: 'red' },
        ({ now, token }) => {
          if (!drawnAt.has(now)) drawnAt.set(now, `<text>${token}</text>`)
          return drawnAt.get(now)!
        },
        null,
      ],
      [
        'a pin',
        { credentials: { pin: 4321 } },
        ({ credentials }) => `<text>${credentials.pin}</text>`,
        null,
      ],
      ['a count', { by: at }, ({ by }) => `<text>${colours.has(by) ? 1 : 0} here</text>`, null],
      ['a number', { team_id: 3 }, (state) => `<rect width="${state.team_id * 9}"/>`, null],
      [
        'a key',
        { seats: { [at]: 1, 'ben@example.com': 2 } },
        ({ seats }) => `<text>${Object.keys(seats).length} seats</text>`,
        null,
      ],
    ]
    for (const [name, extra, draw, drawn] of cases) {
      const model: typeof desk = {
        ...desk,
        start: (luck) => ({ ...desk.start(luck), ...extra }),
        next: ({ now }) => (now > 2 ? null : { at: now, actors: ['Pat', 'ben'] }),
        draw,
      }
      const played = await play({ model, actors: { Pat: after(0), ben: quiet } })
      const page = await renderWorldReplay(model, played)
      expect.soft(dataOf(page).frames, name).toEqual([drawn, drawn, drawn])
      expect.soft(page.includes('3 of 3 drawings are left out'), name).toBe(drawn === null)
    }
  })

  it('clears what only the drawing shows, across its cuts, and keeps a harmless one', async () => {
    const drawn = (...texts: string[]) => texts.map((text) => `<text>${text}</text>`).join('')
    const ticker: Record<number, string> = { 2: 'Ring 555 010', 3: '9999 at six' }
    const gone = '[REDACTED]'
    const labels = drawn('task-1', 'task-2', 'task-3', 'task-4')
    const axis = `${drawn('600', '800', '1000')}<path d="M120 340 1200"/>`
    const four = (frame: string | null) => [frame, frame, frame, frame]
    const cases: Array<[draw: (state: Desk) => string, frames: Array<string | null>]> = [
      [() => drawn('at', '555', '010', '9999'), four(drawn('at', gone, gone, gone))],
      [() => drawn('ann@exa', 'mple.com'), four(drawn(gone, gone))],
      [() => drawn('waits', '120', '340', '1200'), four(drawn('waits', gone, gone, gone))],
      [
        ({ now }) => drawn(ticker[now] ?? 'quiet'),
        [drawn('quiet'), drawn(gone), drawn(gone), drawn('quiet')],
      ],
      [() => drawn('ann&#64;example.com'), four(drawn('[REDACTED:email]'))],
      [() => '<g aria-label="ann@example.com"/>', four(null)],
      [() => '<style>.r{stroke-dasharray:120 340 1200}</style><path class="r"/>', four(null)],
      [() => '<style>text{src:url(/home/someone/a.ttf)}</style>', four(null)],
      [() => labels, four(labels)],
      [() => axis, four(axis)],
    ]
    for (const [draw, frames] of cases) {
      const model = { ...desk, draw }
      const page = await renderWorldReplay(model, await play({ model, until: 3 }))
      expect.soft(dataOf(page).frames, String(frames[1])).toEqual(frames)
      expect.soft(page.includes('4 of 4 drawings are left out')).toBe(frames[0] === null)
    }
  })

  it('refuses to render what does not verify and escapes what the replay says', async () => {
    const replay = await play()
    for (const change of [{ ended: 'paused' }, { outcome: { taken: 9, neverMeasured: null } }]) {
      const altered = { ...replay, ...change } as typeof replay
      await expect(renderWorldReplay(desk, altered)).rejects.toThrow('fails at turn 9')
    }
    // No luck and one actor, so any seed verifies, also one that is markup.
    const calm: typeof desk = {
      ...desk,
      start: () => ({ ...desk.start(() => () => 0), ends: 2 }),
      next: ({ now, ends }) => (now > ends ? null : { at: now, actors: ['ann'] }),
      step: (state) => ({ ...state, now: state.now + 1 }),
    }
    const played = await playWorld({ model: calm, seed: 7, actors: { ann: quiet } })
    const marked = { ...played, seed: '7<img src=x>' } as never
    expect(await verifyWorldReplay(calm, marked)).toEqual({ verified: true })
    const page = await renderWorldReplay(calm, marked)
    expect(page).toContain('seed 7&lt;img src=x&gt;,')
    expect(page).not.toContain('<img src=x>')
  })

  it('shows a world a fork changed, also when no instant follows the change', async () => {
    const whole = await play()
    const labels = async (turn: number) => {
      const change = (state: Desk) => ({ ...state, holder: 'cleo', taken: { cleo: 1 } })
      const forked = await play({ from: { replay: whole, turn, change } })
      const { steps, frames } = dataOf(await renderWorldReplay(desk, forked))
      expect(steps).toHaveLength(11)
      expect(frames[turn + 1]).toContain('cleo holds it')
      expect(steps[turn + 1]).toMatchObject({ lines: [], outcome: { taken: 1 } })
      return steps.map(({ when }: { when: string }) => when)
    }
    expect((await labels(9)).slice(-2)).toEqual([
      'Instant 9 of 9, at 9',
      'The world was changed after instant 9',
    ])
    expect((await labels(4)).slice(4, 7)).toEqual([
      'Instant 4 of 9, at 4',
      'The world was changed after instant 4',
      'Instant 5 of 9, at 5',
    ])
  })
})

/** Ann, played by synthetic replies, one per model call: words, or tool calls. */
function chatAnn(
  replies: ReadonlyArray<string | ReadonlyArray<readonly [name: string, args: string]>>,
  options: { oneActionPerTurn?: boolean; maxModelCalls?: number; finishReason?: string } = {},
) {
  const { finishReason, ...limits } = options
  const requests: ChatRequest[] = []
  const transcripts: ChatWorldTurnTranscript[] = []
  const client = createChatClient({
    transport: 'custom',
    defaultModel: 'synthetic',
    chat: async (request) => {
      requests.push(structuredClone(request))
      const reply = replies[requests.length - 1]!
      const calls = typeof reply === 'string' ? [] : reply
      return {
        content: typeof reply === 'string' ? reply : '',
        toolCalls: calls.map(([name, argumentsJson], index) => ({
          id: `call-${requests.length}-${index}`,
          name,
          argumentsJson,
        })),
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        model: 'synthetic',
        servedModel: 'synthetic',
        finishReason,
      } as never
    },
  })
  const tool = (name: string) => ({ name, description: name, inputSchema: { type: 'object' } })
  const ann = chatWorldActor<Move, Seen>({
    client,
    systemPrompt: 'You are Ann.',
    tools: [tool('take'), tool('note')],
    prompt: ({ view, past }) => `Held by ${view.holder}. You have had ${past.length} turns.`,
    toAction: (name, input) => ({ ...(input as object), do: name }) as Move,
    ...limits,
    onTranscript: (transcript) => void transcripts.push(transcript),
  })
  return { ann, requests, transcripts }
}

it('lets a chat model act only through legal moves, and stops asking once it has moved', async () => {
  const { ann, requests, transcripts } = chatAnn(
    [
      [['fly', '{}']],
      [['take', '{"do":']],
      [
        ['take', '{}'],
        ['note', '{"text":"too late"}'],
      ],
      'I will wait.',
    ],
    { oneActionPerTurn: true },
  )
  const replay = await play({ actors: { ann, ben: quiet }, until: 2 })
  expect(replay.turns.map(({ actions }) => actions)).toEqual([
    [{ actor: 'ann', action: { do: 'take' } }],
    [],
  ])
  expect(transcripts.map(({ at, ended, responses }) => [at, ended, responses.length])).toEqual([
    [1, 'acted', 3],
    [2, 'answered', 1],
  ])
  const told = transcripts[0]!.messages
    .filter(({ role }) => role === 'tool')
    .map(({ content }) => content)
  expect(told).toEqual([
    expect.stringContaining("no tool 'fly'"),
    expect.stringContaining('not JSON'),
    '{"accepted":true}',
    expect.stringContaining('already acted'),
  ])
  expect(requests[3]!.messages.at(-1)!.content).toBe('Held by ann. You have had 1 turns.')
})

it('records a chat model that returns nothing as a failure, unless it had already acted', async () => {
  const { ann, transcripts } = chatAnn(['', '', '', [['take', '{}']], '', '', ''])
  const replay = await play({ actors: { ann, ben: () => {} }, until: 2 })
  expect(replay.turns.map(({ actions, failed }) => ({ actions, failed }))).toEqual([
    {
      actions: [],
      failed: [{ actor: 'ann', error: expect.stringContaining('neither words nor a tool call') }],
    },
    { actions: [{ actor: 'ann', action: { do: 'take' } }], failed: [] },
  ])
  expect(transcripts.map(({ ended, responses }) => [ended, responses.length])).toEqual([
    ['empty', 3],
    ['empty', 4],
  ])
})

it('counts a turn as waiting only when the model finished an answer', async () => {
  type Replies = Parameters<typeof chatAnn>[0]
  const cases: Array<[Replies, string, string | null]> = [
    [['', ''], 'stop', 'the last of 2 model calls returned neither words nor a tool call'],
    [[[['fly', '{}']], [['take', '{"do":']]], 'tool_calls', 'no action was accepted in 2 model'],
    [['I think that I'], 'length', 'cut off (finishReason=length)'],
    [['I will wait.'], 'stop', null],
    [['I will wait.'], 'end_turn', null],
    [[[['take', '{}']], ''], 'stop', null],
  ]
  for (const [replies, finishReason, failed] of cases) {
    const { ann } = chatAnn(replies, { maxModelCalls: 2, finishReason })
    const { turns } = await play({ actors: { ann, ben: quiet }, until: 1 })
    expect(turns[0]!.failed).toEqual(
      failed === null ? [] : [{ actor: 'ann', error: expect.stringContaining(failed) }],
    )
  }
})

describe('worlds built on it', () => {
  it('fills a bathhouse only by word of mouth that can be traced back', async () => {
    const model = bathhouse({ guests: 12, days: 8 })
    const actors = Object.fromEntries(guestNames(12).map((name) => [name, rememberingGuest]))
    let last: BathhouseState | undefined
    let invitedFrom = 0
    for (const seed of [1, 2, 3]) {
      let opening: BathhouseState | undefined
      const replay = await playWorld({
        model,
        seed,
        actors,
        onTurn: ({ state }) => {
          opening ??= state
          last = state
          for (const [pool, { places }] of Object.entries(state.pools)) {
            const bathers = Object.values(state.guests).filter(({ where }) => where === pool)
            expect(bathers.length).toBeLessThanOrEqual(places)
          }
        },
      })
      expect(await verifyWorldReplay(model, JSON.parse(JSON.stringify(replay)))).toEqual({
        verified: true,
      })
      const seen = new Set<string>()
      for (const { guest, day, invitedBy } of last!.record.evenings) {
        if (!seen.has(guest) && !opening!.guests[guest]!.heard) {
          // Nobody who had not heard arrives without a letter, sent earlier by an earlier visitor.
          expect(invitedBy).toMatchObject({ to: guest })
          expect(invitedBy!.arrivesOn).toBeLessThanOrEqual(day)
          expect(invitedBy!.remembers).toBeLessThan(invitedBy!.sentOn)
          expect(seen.has(invitedBy!.from)).toBe(true)
          invitedFrom += 1
        }
        seen.add(guest)
      }
    }
    expect(invitedFrom).toBeGreaterThan(3)
  })

  it('compares organizations on the same days, judged from the replays, and refuses a verdict on three', async () => {
    const runDir = mkdtempSync(join(tmpdir(), 'shared-world-'))
    onTestFinished(() => rmSync(runDir, { recursive: true, force: true }))
    const solo = queueWorld({ organization: 'solo' })
    const peers = queueWorld({ organization: 'peers' })
    // Breaks off after each move, so its moves stand and its failures are counted.
    const lead: (typeof desksOf.solo)[string] = async (turn) => {
      await desksOf.solo.lead!(turn)
      throw new Error('broke off')
    }
    const { arms, decisions, unscored } = await compareWorldArms<QueueState>({
      runDir,
      seeds: [1, 2, 3],
      baseline: 'solo',
      models: [solo, peers],
      measure: { name: 'minutesSaved', of: ({ meanMinutes }) => -meanMinutes! },
      arms: {
        solo: {
          ref: 'solo@1',
          play: (options) => playWorld({ ...options, model: solo, actors: { lead } }),
        },
        peers: {
          ref: 'peers@1',
          play: (options) => playWorld({ ...options, model: peers, actors: desksOf.peers }),
        },
      },
    })
    expect(unscored).toEqual([])
    expect(arms.map(({ arm, played, outcome }) => [arm, played, outcome.messages! > 0])).toEqual([
      ['solo', 3, false],
      ['peers', 3, true],
    ])
    expect(arms[0]!.failedTurns).toBe(Math.round(arms[0]!.outcome.turns! * 3))
    expect(arms.map(({ failedTurns }) => failedTurns > 0)).toEqual([true, false])
    expect(decisions).toMatchObject([{ arm: 'peers', n: 3, verdict: 'not enough seeds: 3 of 20' }])
    expect(existsSync(join(runDir, 'arms.json'))).toBe(true)
  })

  it('gives no verdict while an arm has lost seeds, and names them', async () => {
    const runDir = mkdtempSync(join(tmpdir(), 'shared-world-'))
    onTestFinished(() => rmSync(runDir, { recursive: true, force: true }))
    const paying: typeof desk = {
      ...desk,
      outcome: ({ taken, luck }) => ({ pay: (taken.ann ?? 0) * (1 + luck) }),
    }
    const { arms, decisions } = await compareWorldArms<Desk>({
      runDir,
      seeds: Array.from({ length: 24 }, (_, index) => index + 101),
      baseline: 'idle',
      models: [paying],
      measure: { name: 'pay', of: ({ pay }) => pay ?? null },
      arms: {
        idle: {
          ref: 'idle@1',
          play: (options) =>
            playWorld({ ...options, model: paying, actors: { ann: quiet, ben: quiet } }),
        },
        busy: {
          ref: 'busy@1',
          play: async (options) => {
            if (options.seed > 120) throw new Error('the box died')
            return playWorld({ ...options, model: paying, actors: { ann: after(0), ben: quiet } })
          },
        },
      },
    })
    expect(decisions).toMatchObject([{ n: 20, verdict: 'undecided: 4 of 24 seeds lost' }])
    // On the seeds that are left alone it would have been 'better'.
    expect(decisions[0]!.low).toBeGreaterThan(0)
    expect(arms.map(({ arm, played, lost }) => [arm, played, lost])).toEqual([
      ['idle', 24, []],
      [
        'busy',
        20,
        [121, 122, 123, 124].map((seed) => ({
          seed,
          reason: expect.stringContaining('the box died'),
        })),
      ],
    ])
  })

  it('reports how far the queue model misses waits it was not fitted to', async () => {
    const { rows, missed, fit, verdict } = await checkAgainstRealWaits()
    expect(fit.jobs).toBeGreaterThan(100)
    const [, , observed, predicted] = rows
    expect(missed).toBe(
      Math.abs(predicted!.waits.p95 - observed!.waits.p95) > 0.5 * observed!.waits.p95,
    )
    expect(verdict).toContain(missed ? 'misses' : 'within')
  })
})
