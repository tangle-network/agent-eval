/**
 * Four ways to organize the same worker, each a short function over one `turn`. None knows what
 * the worker is or what score its last version got. A team's `choose` is only as independent of
 * the judge as you make it.
 *
 * Every arm stops by the same rule. Members of a team take turns, so a team of four spends the
 * same compute as one worker, and its elapsed time says so.
 */

import type { DispatchContext, DispatchFn, Scenario } from '../../src/campaign'

/** One bounded piece of work: from nothing, or from an earlier version and what came with it. */
export type Turn<S extends Scenario> = (input: {
  task: S
  /** The version to continue. Null: start. */
  work: string | null
  /** What the worker's own past, a predecessor or a peer passed on. */
  notes: readonly string[]
  seed: number
  /** Pay for a model call through `ctx.cost`, so its tokens and dollars are measured. */
  ctx: DispatchContext
}) => Promise<{ work: string; note: string }>

export interface Workers<S extends Scenario> {
  turn: Turn<S>
  /** The team's own choice between two versions. Pay for a model's choice through `ctx.cost`, as
   *  for a turn. Choose by something other than the final judge's measure, or the teams pick with
   *  its eyes while a single worker cannot. */
  choose: (task: S, a: string, b: string, ctx: DispatchContext) => Promise<string>
  /** Called once as a run starts; the result says before each turn whether budget is left. */
  left: (ctx: DispatchContext) => () => boolean
}

type Arm = <S extends Scenario>(workers: Workers<S>) => DispatchFn<S, string>

/** A budget in elapsed time. For tokens or dollars, add up the receipts your turns are given. */
export const clock = (budgetMs: number) => () => {
  const end = Date.now() + budgetMs
  return () => Date.now() < end
}
/** A different draw for every turn of every member, the same in every arm. */
const draw = (ctx: DispatchContext, turn: number, member = 0) =>
  ctx.seed + turn * 7919 + member * 104729

/** One worker that keeps its memory. */
export const solo: Arm =
  ({ turn, left: begin }) =>
  async (task, ctx) => {
    const left = begin(ctx)
    let state = { work: null as string | null, note: '' }
    for (let i = 0; left() || state.work === null; i++) {
      state = await turn({ task, work: state.work, notes: [state.note], seed: draw(ctx, i), ctx })
      await ctx.checkpoint?.(state.work)
    }
    return state.work!
  }

/** Fresh workers in turn: each gets the work so far and starts without its predecessor's memory. */
export const relay: Arm =
  ({ turn, left: begin }) =>
  async (task, ctx) => {
    const left = begin(ctx)
    let state = { work: null as string | null, note: '' }
    for (let i = 0; left() || state.work === null; i++) {
      const member = `leg ${Math.floor(i / 3) + 1}`
      const handoff = i % 3 === 0 && i > 0
      if (handoff) ctx.trace.span('mark.handoff', { label: `to ${member}` }).end()
      const notes = handoff ? [] : [state.note]
      state = await turn({ task, work: state.work, notes, seed: draw(ctx, i), ctx })
      await ctx.checkpoint?.(state.work, { member })
    }
    return state.work!
  }

/** Independent workers who never talk; the team hands in the version it likes best. */
export const portfolio: Arm = team(false)

/** The same workers, who read each other's work after every round and continue from the best. */
export const peers: Arm = team(true)

function team(talk: boolean, size = 4): Arm {
  return ({ turn, choose, left: begin }) =>
    async (task, ctx) => {
      const left = begin(ctx)
      const members = Array.from({ length: size }, () => ({
        work: null as string | null,
        note: '',
      }))
      let best: string | undefined
      for (let i = 0; left() || best === undefined; i++) {
        const index = i % size
        const { work, note } = members[index]!
        const state = await turn({ task, work, notes: [note], seed: draw(ctx, i, index), ctx })
        members[index] = state
        const chosen = best === undefined ? state.work : await choose(task, best, state.work, ctx)
        const member = `member ${index + 1}`
        if (chosen === best) await ctx.checkpoint?.(state.work, { member, submitted: false })
        else await ctx.checkpoint?.(chosen, { member })
        best = chosen
        if (talk && index === size - 1) {
          ctx.trace.span('mark.message', { label: 'everyone reads the best version' }).end()
          for (const each of members) each.work = best
        }
      }
      return best
    }
}
