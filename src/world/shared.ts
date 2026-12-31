// A world several actors share. One authoritative state, resolved one instant
// at a time: everyone due at an instant acts on the same frozen state, and the
// world settles all of their actions together. An actor whose moves should take
// effect at once, inside its own session, belongs in `runWorldEpisode` instead.
//
// Every state, view and action crosses a boundary as canonical JSON, so no
// actor can reach into the world and a stored replay re-derives exactly.

import { combineAbortSignals } from '../abort-signal'
import { mapConcurrent } from '../concurrency'
import { ValidationError } from '../errors'
import {
  canonicalString,
  compareCodeUnits,
  hashCanonical,
  jsonDocument,
} from '../ledger-core/canonical'
import { makeRng } from '../statistics/internal'

/** A random stream named by the caller, so luck never depends on who looked or when. */
export type WorldDraw = (...name: ReadonlyArray<string | number>) => () => number

export interface WorldModel<State, Action, View> {
  id: string
  /** Changes whenever the rules do: a replay is only read by the version that made it. */
  version: string
  /** What is simplified, and what it was fitted to. Shown in every replay. */
  assumptions: readonly string[]
  /** The opening state, as plain JSON. */
  start(draw: WorldDraw): State
  /** The next instant, later than the last, and who may act in it. An actor
   *  left out costs no inference. Null ends the world. */
  next(state: State): { at: number; actors: readonly string[] } | null
  /** All this actor may know. */
  view(state: State, actor: string): View
  /** Why an action is illegal now, or null. `earlier` holds what the actor has
   *  already had accepted this instant. */
  refuse?(state: State, actor: string, action: Action, earlier: readonly Action[]): string | null
  /** Every action of one instant together, in an order drawn from the seed.
   *  Contention is settled here. `state` is the caller's own copy to change.
   *  Async allows an external simulator. */
  step(
    state: State,
    turn: {
      at: number
      actions: ReadonlyArray<{ actor: string; action: Action }>
      draw: WorldDraw
    },
  ): State | Promise<State>
  /** For the evaluator; never given to an actor. Null: not observed. */
  outcome(state: State): Record<string, number | null>
  /** SVG of the state the actors act on, and of nothing else. A shared replay
   *  page shows it to everyone, drawn from a copy without private data. */
  draw?(state: State): string
}

/** One earlier turn of one actor: what it saw and what it did about it. */
export interface WorldPastTurn<Action, View> {
  at: number
  view: View
  actions: readonly Action[]
}

export type WorldActResult = { accepted: true } | { accepted: false; reason: string }

export interface WorldTurn<Action, View> {
  actor: string
  at: number
  view: View
  /** This actor's own earlier turns, enough to rebuild its memory after a fork. */
  past: ReadonlyArray<WorldPastTurn<Action, View>>
  /** `accepted` means the action is legal now. Whether it won a contest shows
   *  in the actor's next view. */
  act(action: Action): WorldActResult
  /** Aborts when the turn closes, times out or the run is cancelled. */
  signal: AbortSignal
}

export type WorldActor<Action, View> = (turn: WorldTurn<Action, View>) => void | Promise<void>

export interface WorldReplayTurn<Action> {
  at: number
  /** What the world resolved, in the order it resolved it. */
  actions: ReadonlyArray<{ actor: string; action: Action }>
  refused: ReadonlyArray<{ actor: string; action: Action; reason: string }>
  /** Actors that threw, ran out of time or got no usable answer from their
   *  model. What they had done by then stands. */
  failed: ReadonlyArray<{ actor: string; error: string }>
  /** Digest of the state this instant left behind. */
  stateSha256: string
}

/** Where a replay left the one it came from. */
export interface WorldFork<State> {
  /** Digest of the replay it was forked from. */
  replaySha256: string
  /** How many turns the two share. */
  turn: number
  /** The seed that names luck from here on. */
  seed: number
  /** The state play continued from, when the fork changed it. */
  state?: State
}

/** Everything needed to re-derive a run without its actors. */
export interface WorldReplay<State, Action> {
  model: { id: string; version: string; assumptions: readonly string[] }
  seed: number
  /** Oldest first; absent when the run was never forked. */
  forks?: ReadonlyArray<WorldFork<State>>
  /** From the first instant, turns shared with an earlier run included. */
  turns: ReadonlyArray<WorldReplayTurn<Action>>
  ended: 'finished' | 'paused'
  outcome: Record<string, number | null>
}

export interface PlayWorldOptions<State, Action, View> {
  model: WorldModel<State, Action, View>
  /** Names all luck. Needed for a new run. With `from` it defaults to the seed
   *  in force where play goes on, which after a fork is not the replay's `seed`. */
  seed?: number
  actors: Readonly<Record<string, WorldActor<Action, View>>>
  /** Continue a replay: from its end, or from `turn` as a fork. `change`
   *  alters the world there, and any other `seed` gives it other luck. */
  from?: { replay: WorldReplay<State, Action>; turn?: number; change?: (state: State) => State }
  /** Pause before the first instant later than this. */
  until?: number
  /** Longest one actor may take over one turn. Default: no limit. */
  turnTimeoutMs?: number
  /** Actors deciding at once. Default: everyone who is due. */
  maxConcurrency?: number
  /** Cancels the run, which then rejects. The last `onTurn` holds what was played. */
  signal?: AbortSignal
  onTurn?: (progress: { state: State; replay: WorldReplay<State, Action> }) => void | Promise<void>
}

/** Play a world until it ends or pauses. Actors may be scripts, models or people. */
export async function playWorld<State, Action, View>(
  options: PlayWorldOptions<State, Action, View>,
): Promise<WorldReplay<State, Action>> {
  const { model, actors, from, until, turnTimeoutMs } = options
  if (options.seed === undefined ? !from : !Number.isSafeInteger(options.seed)) {
    throw new ValidationError('playWorld: seed must be a safe integer')
  }
  if (until !== undefined && Number.isNaN(until)) {
    throw new ValidationError('playWorld: until must be a number')
  }
  if (turnTimeoutMs !== undefined && !(turnTimeoutMs > 0 && turnTimeoutMs <= 2_147_483_647)) {
    throw new ValidationError('playWorld: turnTimeoutMs must be positive and below 2^31')
  }

  const past = new Map<string, Array<WorldPastTurn<Action, View>>>()
  const turns: Array<WorldReplayTurn<Action>> = []
  const forks: Array<WorldFork<State>> = []
  let state: State
  let seed: number
  if (from) {
    const { change } = from
    // Its own frozen copy: an actor reads its past out of these very turns.
    const replay = settle(from.replay, model.id, 'the replay')
    const keep = from.turn ?? replay.turns.length
    if (!Number.isSafeInteger(keep) || keep < 0 || keep > replay.turns.length) {
      throw new ValidationError(
        `playWorld: this replay has ${replay.turns.length} turns, so it cannot continue from ${keep}`,
      )
    }
    const traced = await retraceWorld(model, replay, keep, (step) => remember(past, model, step))
    if (!traced.verified) {
      throw new ValidationError(
        `playWorld: the replay does not follow from this world at turn ${traced.turn}: ${traced.reason}`,
      )
    }
    state = traced.state
    seed = options.seed ?? traced.seed
    turns.push(...replay.turns.slice(0, keep))
    forks.push(...(replay.forks ?? []).filter((fork) => fork.turn <= keep))
    if (from.turn !== undefined || change || seed !== traced.seed) {
      if (change) state = settle(change(structuredClone(state)), model.id, 'the changed state')
      forks.push({
        replaySha256: hashCanonical(jsonDocument(replay)),
        turn: keep,
        seed,
        ...(change ? { state } : {}),
      })
    }
  } else {
    seed = options.seed!
    state = opening(model, seed)
  }

  const upNext = () => upcoming(model, state, turns.at(-1)?.at)
  const replayNow = (): WorldReplay<State, Action> => ({
    model: { id: model.id, version: model.version, assumptions: [...model.assumptions] },
    seed: from?.replay.seed ?? seed,
    ...(forks.length > 0 ? { forks: [...forks] } : {}),
    turns: [...turns],
    ended: upNext() ? 'paused' : 'finished',
    outcome: settle(model.outcome(state), model.id, 'the outcome'),
  })

  for (;;) {
    const next = upNext()
    if (!next || (until !== undefined && next.at > until)) return replayNow()
    options.signal?.throwIfAborted()

    const { at } = next
    // Sorted first, so the order a model lists its actors in decides nothing.
    const order = turnOrder(next.actors, seed, at)
    const current = state
    const seats = order.map((actor) => {
      const play = Object.hasOwn(actors, actor) ? actors[actor] : undefined
      if (!play) throw new ValidationError(`playWorld: nobody plays '${actor}'`)
      return { actor, play, view: settle(model.view(current, actor), model.id, 'a view') }
    })
    const taken = await mapConcurrent(
      seats,
      Math.min(options.maxConcurrency ?? Number.MAX_SAFE_INTEGER, Math.max(1, seats.length)),
      (seat, _index, signal) =>
        takeTurn(model, current, at, seat, past.get(seat.actor) ?? [], turnTimeoutMs, signal),
      options.signal,
    )
    const actions = taken.flatMap(({ actor, done }) => done.map((action) => ({ actor, action })))
    state = await advance(model, current, at, actions, seed)
    const turn: WorldReplayTurn<Action> = {
      at,
      actions,
      refused: taken.flatMap(({ actor, refused }) =>
        refused.map(({ action, reason }) => ({ actor, action, reason })),
      ),
      failed: taken.flatMap(({ actor, error }) => (error === undefined ? [] : [{ actor, error }])),
      stateSha256: hashCanonical(state),
    }
    turns.push(freeze(turn))
    for (const [index, { actor, view }] of seats.entries()) {
      keepPast(past, actor, { at, view, actions: taken[index]!.done })
    }
    await options.onTurn?.({ state, replay: replayNow() })
  }
}

/** One actor's turn. Its failure is recorded; only a cancelled run or a fault
 *  in the world's own rules stops the others. */
async function takeTurn<State, Action, View>(
  model: WorldModel<State, Action, View>,
  state: State,
  at: number,
  seat: { actor: string; play: WorldActor<Action, View>; view: View },
  past: ReadonlyArray<WorldPastTurn<Action, View>>,
  timeoutMs: number | undefined,
  runSignal: AbortSignal,
): Promise<{
  actor: string
  done: Action[]
  refused: Array<{ action: Action; reason: string }>
  error?: string
}> {
  const { actor, play, view } = seat
  const done: Action[] = []
  const refused: Array<{ action: Action; reason: string }> = []
  const closing = new AbortController()
  const signal = combineAbortSignals(runSignal, closing.signal)!
  let open = true
  let fault: { error: unknown } | undefined
  let error: string | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  const act = (given: Action): WorldActResult => {
    if (!open) return { accepted: false, reason: 'this turn has closed' }
    let action: Action
    try {
      action = settle(given, model.id, 'an action')
    } catch (cause) {
      // It has no JSON form, so there is nothing a replay could record.
      return { accepted: false, reason: messageOf(cause) }
    }
    let reason: string | null
    try {
      reason = model.refuse?.(state, actor, action, [...done]) ?? null
    } catch (cause) {
      // Closes the turn now: an actor that swallows this would keep the others waiting.
      fault ??= { error: cause }
      closing.abort(cause)
      throw cause
    }
    if (reason === null) {
      done.push(action)
      return { accepted: true }
    }
    refused.push({ action, reason: wellFormed(reason) })
    return { accepted: false, reason }
  }

  try {
    await new Promise<void>((resolve, reject) => {
      // Shut here, before the actor's own abort listeners run and could still act.
      const shut = () => {
        open = false
        reject(signal.reason)
      }
      signal.addEventListener('abort', shut, { once: true })
      if (timeoutMs !== undefined) {
        timer = setTimeout(
          () => closing.abort(new Error(`no answer within ${timeoutMs} ms`)),
          timeoutMs,
        )
      }
      Promise.resolve()
        .then(() => play({ actor, at, view, past: Object.freeze([...past]), act, signal }))
        .then(resolve, reject)
    })
  } catch (cause) {
    runSignal.throwIfAborted()
    error = messageOf(cause)
  } finally {
    open = false
    clearTimeout(timer)
    closing.abort(new Error('this turn has closed'))
  }
  if (fault) throw fault.error
  return { actor, done, refused, ...(error === undefined ? {} : { error }) }
}

export interface RetracedStep<State, Action> {
  index: number
  turn: WorldReplayTurn<Action>
  /** The state the actors acted on, and the one their actions left. */
  before: State
  after: State
  actors: readonly string[]
}

type Retraced<State> =
  | { verified: true; state: State; seed: number }
  | { verified: false; turn: number; reason: string }

/** Reapply the recorded actions of the first `count` turns, checking each. */
export async function retraceWorld<State, Action, View>(
  model: WorldModel<State, Action, View>,
  replay: WorldReplay<State, Action>,
  count: number,
  visit: (step: RetracedStep<State, Action>) => void = () => {},
): Promise<Retraced<State>> {
  if (replay.model.id !== model.id || replay.model.version !== model.version) {
    const made = `${replay.model.id}@${replay.model.version}`
    return { verified: false, turn: 0, reason: `it was made by ${made}, another world` }
  }
  const { length } = replay.turns
  for (const { turn } of replay.forks ?? []) {
    if (Number.isSafeInteger(turn) && turn >= 0 && turn <= length) continue
    return { verified: false, turn: length, reason: `it has no turn ${turn} to fork at` }
  }
  let seed = replay.seed
  let state = opening(model, seed)
  const continueFork = (index: number) => {
    for (const fork of replay.forks ?? []) {
      if (fork.turn !== index) continue
      seed = fork.seed
      if (fork.state !== undefined) state = settle(fork.state, model.id, 'a forked state')
    }
  }
  for (const [index, recorded] of replay.turns.slice(0, count).entries()) {
    const wrong = (reason: string): Retraced<State> => ({ verified: false, turn: index, reason })
    try {
      // A store may have reordered its keys, which a rule that walks them would notice.
      const turn = settle(recorded, model.id, 'a recorded turn')
      continueFork(index)
      const next = upcoming(model, state, replay.turns[index - 1]?.at)
      if (next?.at !== turn.at) {
        return wrong(`the world's next instant is ${next?.at ?? 'none'}, not ${turn.at}`)
      }
      const order = turnOrder(next.actors, seed, turn.at)
      const absent = [...turn.actions, ...turn.refused, ...turn.failed].find(
        ({ actor }) => !order.includes(actor),
      )
      if (absent) return wrong(`'${absent.actor}' was not due`)
      const earlier = new Map<string, Action[]>()
      let place = 0
      for (const { actor, action } of turn.actions) {
        if (order.indexOf(actor) < place) return wrong(`'${actor}' is out of the drawn order`)
        place = order.indexOf(actor)
        const own = earlier.get(actor) ?? []
        const reason = model.refuse?.(state, actor, action, [...own]) ?? null
        if (reason !== null) return wrong(`'${actor}' could not do that: ${reason}`)
        earlier.set(actor, [...own, action])
      }
      const before = state
      state = await advance(model, before, turn.at, turn.actions, seed)
      if (hashCanonical(state) !== turn.stateSha256) {
        return wrong('the recorded actions lead to another state')
      }
      visit({ index, turn, before, after: state, actors: order })
    } catch (error) {
      return wrong(messageOf(error))
    }
  }
  continueFork(count)
  return { verified: true, state, seed }
}

/**
 * Reapply a replay's recorded actions and check the digest of every state, then
 * how the run ended and what it came to. This proves the record follows from
 * the world's rules; it does not re-sample a model or show who chose an action.
 */
export async function verifyWorldReplay<State, Action, View>(
  model: WorldModel<State, Action, View>,
  replay: WorldReplay<State, Action>,
): Promise<{ verified: true } | { verified: false; turn: number; reason: string }> {
  const traced = await retraceToEnd(model, replay)
  return traced.verified ? { verified: true } : traced
}

/** Retrace every turn, then check how the run ended and what it came to. */
export async function retraceToEnd<State, Action, View>(
  model: WorldModel<State, Action, View>,
  replay: WorldReplay<State, Action>,
  visit?: (step: RetracedStep<State, Action>) => void,
): Promise<Retraced<State>> {
  const { length } = replay.turns
  const traced = await retraceWorld(model, replay, length, visit)
  if (!traced.verified) return traced
  const ended = upcoming(model, traced.state, replay.turns.at(-1)?.at) ? 'paused' : 'finished'
  if (ended !== replay.ended) {
    return { verified: false, turn: length, reason: `the world is ${ended}, not ${replay.ended}` }
  }
  const outcome = hashCanonical(jsonDocument(model.outcome(traced.state)))
  return outcome === hashCanonical(jsonDocument(replay.outcome))
    ? traced
    : { verified: false, turn: length, reason: 'the recorded outcome is not what the state gives' }
}

function opening<State, Action, View>(model: WorldModel<State, Action, View>, seed: number): State {
  return settle(model.start(worldDraw(seed)), model.id, 'the opening state')
}

async function advance<State, Action, View>(
  model: WorldModel<State, Action, View>,
  state: State,
  at: number,
  actions: ReadonlyArray<{ actor: string; action: Action }>,
  seed: number,
): Promise<State> {
  const draw = worldDraw(seed)
  const next = await model.step(structuredClone(state), {
    at,
    actions: structuredClone(actions),
    draw,
  })
  return settle(next, model.id, 'the state')
}

function upcoming<State, Action, View>(
  model: WorldModel<State, Action, View>,
  state: State,
  last: number | undefined,
): { at: number; actors: readonly string[] } | null {
  const next = model.next(state)
  if (!next) return null
  if (!Number.isFinite(next.at) || (last !== undefined && next.at <= last)) {
    throw new ValidationError(
      `world '${model.id}': the next instant must come after ${last ?? 'the start'}, got ${next.at}`,
    )
  }
  if (new Set(next.actors).size !== next.actors.length) {
    throw new ValidationError(`world '${model.id}': an actor is listed twice at ${next.at}`)
  }
  return next
}

/** Neither who answered first nor how anyone is called decides a contest. */
function turnOrder(actors: readonly string[], seed: number, at: number): string[] {
  const order = [...actors].sort(compareCodeUnits)
  const random = stream(seed, 'order', at)
  for (let last = order.length - 1; last > 0; last--) {
    const pick = Math.floor(random() * (last + 1))
    ;[order[last], order[pick]] = [order[pick]!, order[last]!]
  }
  return order
}

function worldDraw(seed: number): WorldDraw {
  return (...name) => stream(seed, 'world', ...name)
}

function stream(seed: number, ...name: ReadonlyArray<string | number>): () => number {
  return makeRng(Number.parseInt(hashCanonical([seed, ...name]).slice('sha256:'.length, 15), 16))
}

function remember<State, Action, View>(
  past: Map<string, Array<WorldPastTurn<Action, View>>>,
  model: WorldModel<State, Action, View>,
  { before, actors, turn }: RetracedStep<State, Action>,
): void {
  for (const actor of actors) {
    const own = turn.actions.filter((entry) => entry.actor === actor)
    const view = settle(model.view(before, actor), model.id, 'a view')
    keepPast(past, actor, { at: turn.at, view, actions: own.map(({ action }) => action) })
  }
}

function keepPast<Action, View>(
  past: Map<string, Array<WorldPastTurn<Action, View>>>,
  actor: string,
  turn: WorldPastTurn<Action, View>,
): void {
  const own = past.get(actor)
  if (own) own.push(freeze(turn))
  else past.set(actor, [freeze(turn)])
}

/**
 * The value as canonical JSON gives it back, frozen. Keys come out in one
 * order, so a rule that walks them acts the same on a live state and on one
 * read from disk.
 */
function settle<T>(value: T, world: string, what: string): T {
  try {
    return freeze(JSON.parse(canonicalString(jsonDocument(value))))
  } catch (cause) {
    throw new ValidationError(`world '${world}': ${what} is not plain JSON: ${messageOf(cause)}`, {
      cause,
    })
  }
}

function freeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const entry of Object.values(value)) freeze(entry)
    Object.freeze(value)
  }
  return value
}

function messageOf(error: unknown): string {
  return wellFormed(error instanceof Error ? error.message : String(error))
}

/** Text cut through an emoji has no canonical form, so one such error message
 *  would leave the whole run impossible to hash or keep. */
function wellFormed(text: string): string {
  return new TextDecoder().decode(new TextEncoder().encode(text))
}
