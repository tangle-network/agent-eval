/**
 * Does reuse improve a population or make it all alike? Four policies, several generations.
 *
 * Run with: pnpm exec tsx examples/creative-direction/population.ts [new folder]
 *
 * The unit is a population: its works share parents, so they are one observation, not many. Every
 * generation is a checkpoint, and a ballot shows one work drawn from each final population. Each
 * policy has its own ballot: in one of all three the work of `fresh` would return and give its side
 * away.
 */

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type DispatchContext,
  readArmRoster,
  readAttempts,
  readCheckpointArtifact,
  runArms,
  type Scenario,
} from '../../src/campaign'
import { hashCanonical } from '../../src/ledger-core'
import { ballotFromRun } from '../../src/meta-eval'
import { make, maker } from './maker'

interface Population extends Scenario {
  theme: string
  /** Strong work made elsewhere, with the right to use it. These are synthetic placeholders. */
  exemplars: string[]
}
interface Generation {
  works: string[]
  /** The works each one started from. Empty when it started fresh. */
  parents: string[][]
}

const SIZE = 4
const GENERATIONS = 3
const tasks: Population[] = ['harbours', 'clocks', 'maps'].map((theme) => ({
  id: theme,
  kind: 'population',
  theme,
  exemplars: [`[synthetic exemplar] ${theme}, plainly`, `[synthetic exemplar] ${theme}, at night`],
}))

/** What a member may start from. A member may also reject everything it is offered. */
type Policy = (prior: string[], task: Population, member: string) => Promise<string[]>
const draw = (from: string[], key: string) =>
  from.length ? [from[Number.parseInt(hashCanonical(key).slice(-6), 16) % from.length]!] : []

const policies: Record<string, Policy> = {
  fresh: async () => [],
  'free-reuse': async (prior, _task, member) => draw(prior, member),
  // Put an editor whose picks were tested against people here; this one has not been.
  'curated-reuse': async (prior) => {
    if (!prior.length) return []
    const answer = await make(`Which of these is worth building on? Copy it.\n${prior.join('\n')}`)
    return prior.filter((work) => answer.includes(work)).slice(0, 1)
  },
  'outside-exemplars': async (_prior, { exemplars }, member) => draw(exemplars, member),
}

const evolve = (choose: Policy) => async (task: Population, ctx: DispatchContext) => {
  let now: Generation = { works: [], parents: [] }
  for (let generation = 1; generation <= GENERATIONS; generation++) {
    const next: Generation = { works: [], parents: [] }
    for (let member = 0; member < SIZE; member++) {
      const parents = await choose(now.works, task, `${ctx.seed}/${generation}/${member}`)
      const from = parents.length ? `\nBuild on, or leave it:\n${parents.join('\n')}` : ''
      next.works.push(
        await make(`A line about ${task.theme}. Maker ${generation}.${member}.${from}`),
      )
      next.parents.push(parents)
    }
    now = next
    await ctx.checkpoint!(now, { label: `generation ${generation}` })
  }
  return now
}

const root = process.argv[2] ?? mkdtempSync(join(tmpdir(), 'creative-population-'))
const runDir = join(root, 'run')
await runArms({
  runDir,
  tasks,
  baseline: 'fresh',
  expectUsage: 'off',
  arms: Object.fromEntries(
    Object.entries(policies).map(([name, choose]) => [
      name,
      { ref: `${name}@1 ${maker}`, run: evolve(choose) },
    ]),
  ),
})

// A diagnostic only: it can show works growing alike, never that they got better or worse.
const words = (work: string) => new Set(work.toLowerCase().match(/[a-z]+/g) ?? [])
function alike(works: string[]) {
  const shares = works.flatMap((one, index) =>
    works.slice(index + 1).map((other) => {
      const [a, b] = [words(one), words(other)]
      const both = [...a].filter((word) => b.has(word)).length
      return both / Math.max(1, a.size + b.size - both)
    }),
  )
  return shares.reduce((sum, value) => sum + value, 0) / shares.length
}
const cells = new Map(readArmRoster({ runDir })!.cells.map((cell) => [cell.cellId, cell]))
for (const attempt of readAttempts({ runDir })) {
  const { arm, taskId } = cells.get(attempt.cellId)!
  const shares = attempt.checkpoints
    .filter(({ label }) => label?.startsWith('generation'))
    .map(({ seq }) => alike(readCheckpointArtifact<Generation>(attempt, seq).works).toFixed(2))
  console.log(`${arm} / ${taskId}: shared words by generation ${shares.join(' ')}`)
}

for (const arm of Object.keys(policies).filter((name) => name !== 'fresh')) {
  const { manifestPath } = ballotFromRun({
    runDir,
    arm,
    question: (theme) => `A line about ${theme}.\nWhich would you want to see more of?`,
    outDir: join(root, arm),
    view: (work) => {
      const { works } = work as Generation
      return draw(works, works.join())[0]!
    },
  })
  console.log(`pnpm exec tsx src/cli.ts blind-pairs ${manifestPath} ${join(root, `${arm}-ballot`)}`)
}
