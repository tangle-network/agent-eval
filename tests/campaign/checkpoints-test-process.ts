/**
 * Two synthetic arms over one synthetic task. As a process, `argv[2]` is the run directory: each
 * arm retains two versions and then waits on a paid call that never answers, and the process
 * reports `STALLED` once both do. Imported, `runDrafts(dir)` is the same plan with calls that
 * answer.
 */
import { pathToFileURL } from 'node:url'
import { type DispatchContext, runArms } from '../../src/campaign'

export const drafts = (arm: string) => [
  { synthetic: true, text: `${arm}: first draft` },
  { synthetic: true, text: `${arm}: second draft`, notes: ['naïve', '—'] },
]

export function runDrafts(runDir: string, stalled?: () => void) {
  const arm = (name: string) => ({
    ref: `${name}@1`,
    run: async (_task: unknown, ctx: DispatchContext) => {
      const [first, second] = drafts(name)
      await ctx.checkpoint!(first)
      await ctx.checkpoint!(second, { label: 'revision', member: 'editor' })
      const call = await ctx.cost.runPaidCall({
        actor: 'editor',
        model: 'gpt-4.1',
        execute: async () => {
          if (!stalled) return
          stalled()
          await new Promise(() => {})
        },
        receipt: () => ({
          model: 'gpt-4.1',
          inputTokens: 10,
          outputTokens: 0,
          actualCostUsd: 0.01,
        }),
      })
      if (!call.succeeded) throw call.error
      return { synthetic: true, text: `${name}: final` }
    },
  })
  return runArms({
    runDir,
    baseline: 'solo',
    arms: { solo: arm('solo'), relay: arm('relay') },
    tasks: [{ id: 'essay', kind: 'synthetic' }],
    budget: { axis: 'elapsedMs', cap: 60_000, decideAt: 30_000 },
    expectUsage: 'off',
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // A pending promise does not keep a process alive; this timer does.
  setInterval(() => {}, 1_000)
  let waiting = 2
  await runDrafts(process.argv[2]!, () => {
    waiting -= 1
    if (waiting === 0) process.stdout.write('STALLED\n')
  })
}
