/**
 * Any program as an arm. It reads the task as JSON on stdin and prints one version of its work
 * per line; each line becomes a retained version, so a program that dies still shows what it had.
 */

import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { DispatchFn, Scenario } from '../../src/campaign'

export const externalCommand =
  <S extends Scenario>(command: string, args: readonly string[]): DispatchFn<S, string> =>
  async (task, ctx) => {
    const child = spawn(command, args, {
      signal: ctx.signal,
      stdio: ['pipe', 'pipe', 'inherit'],
    })
    const ended = new Promise<number | null>((resolve, reject) => {
      child.on('error', reject)
      child.on('close', resolve)
    })
    // A program that never started reports through `ended`, not through its closed stdin.
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(task))
    let work: string | undefined
    for await (const line of createInterface({ input: child.stdout })) {
      work = line
      await ctx.checkpoint?.(work)
    }
    const code = await ended
    if (code !== 0) throw new Error(`${command} exited with ${code}`)
    if (work === undefined) throw new Error(`${command} printed no version of its work`)
    return work
  }
