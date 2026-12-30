/**
 * Two synthetic arms over one synthetic task. As a process, `argv[2]` is the run directory: each
 * arm retains two versions and never returns, and the process reports `STALLED` once both have.
 * Imported, `runDrafts(dir)` is the same plan with arms that finish.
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
      if (stalled) {
        stalled()
        await new Promise(() => {})
      }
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
