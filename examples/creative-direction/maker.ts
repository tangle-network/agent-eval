/** The one maker every arm in this example uses, so an arm differs only in what the maker is told. */

import { spawnSync } from 'node:child_process'
import { hashCanonical } from '../../src/ledger-core'

/** The command that answers a prompt on stdin with work on stdout. Unset: a synthetic stand-in. */
export const command = process.env.MAKER_COMMAND
/** Names the maker's exact revision in the run's plan. */
export const maker = command ? `maker:${hashCanonical(command).slice(7, 15)}` : 'synthetic-maker@1'

const OPENINGS = ['At low water', 'Before the bell', 'Nobody tells you that', 'Once a night']
const TURNS = [
  'the light goes out',
  'a chair is missing',
  'the map is wrong',
  'someone counts twice',
]

/** The stand-in writes a labelled line that depends on its prompt. It has no taste to measure. */
export async function make(prompt: string): Promise<string> {
  if (!command) {
    const draw = Number.parseInt(hashCanonical(prompt).slice(7, 15), 16)
    return `[synthetic] ${OPENINGS[draw % 4]}, ${TURNS[(draw >>> 4) % 4]}. (${draw % 1000})`
  }
  const { status, stdout, stderr } = spawnSync(command, {
    shell: true,
    input: prompt,
    encoding: 'utf8',
  })
  if (status !== 0) throw new Error(`the maker failed: ${stderr.slice(-300)}`)
  return stdout.trim()
}
