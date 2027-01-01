/**
 * Does direction improve a maker? Five arms, one maker, and a ballot for people to answer it.
 *
 * Run with: pnpm exec tsx examples/creative-direction/index.ts [new folder]
 *
 * Every arm goes through the same three steps: a concept, a first build, a final piece. Only the
 * words the maker gets differ. Each step is a checkpoint, so one ballot can ask about the ideas
 * and another about the finished pieces.
 *
 * Every arm gets ballots of its own. In one ballot of all arms the baseline's work would return
 * four times per brief and every other work once, so a reader could tell which side it is.
 */

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type DispatchContext, runArms, type Scenario } from '../../src/campaign'
import { ballotFromRun } from '../../src/meta-eval'
import { make, maker } from './maker'

interface Brief extends Scenario {
  brief: string
  /** Works a person would show the maker. Replace these notes with your own references. */
  references: string[]
}

const tasks: Brief[] = [
  {
    id: 'night-ferry',
    kind: 'poster-line',
    brief: 'A poster line for the last ferry home.',
    references: ['A black field with one lit window.', 'A timetable set like a poem.'],
  },
  {
    id: 'seed-library',
    kind: 'poster-line',
    brief: 'A poster line for a library that lends seeds.',
    references: ['A due-date stamp on a leaf.', 'A catalogue drawer with soil in it.'],
  },
  {
    id: 'repair-cafe',
    kind: 'poster-line',
    brief: 'A poster line for a cafe that repairs things.',
    references: ['A mended cup shown from the broken side.', 'A receipt for nothing bought.'],
  },
]

type Direct = (task: Brief) => Promise<{
  /** What the maker is told before it starts. */
  brief: string
  /** What a director says about a step before the next one. */
  respond?: (work: string) => Promise<string>
}>

const directions: Record<string, Direct> = {
  // The baseline: a person's brief and no director.
  direct: async ({ brief }) => ({ brief }),
  rewritten: async ({ brief }) => ({
    brief: await make(`Rewrite this brief for a maker:\n${brief}`),
  }),
  'human-pack': async ({ brief, references }) => ({
    brief: `${brief}\nReferences:\n${references.join('\n')}`,
  }),
  'agent-pack': async ({ brief }) => ({
    brief: `${brief}\nReferences:\n${await make(`Name two works a maker should study for:\n${brief}`)}`,
  }),
  director: async ({ brief }) => ({
    brief,
    respond: (work) =>
      make(`You direct this piece.\nBrief: ${brief}\nWork: ${work}\nSay one thing.`),
  }),
}

const produce = (direct: Direct) => async (task: Brief, ctx: DispatchContext) => {
  const { brief, respond } = await direct(task)
  // Every step is a fresh command that remembers nothing, so it gets all that was made and said.
  let record = brief
  const step = async (request: string, label: string) => {
    const work = await make(`${record}\n${request}`)
    record += `\n${label}: ${work}`
    return work
  }
  const hear = async (work: string) => {
    if (respond) record += `\nDirector: ${await respond(work)}`
  }
  const concept = await step('State one concept.', 'Concept')
  // Kept to be judged as an idea. It is not offered as the piece.
  await ctx.checkpoint!({ text: concept }, { label: 'concept', submitted: false })
  await hear(concept)
  const build = await step('Make it.', 'Draft')
  await ctx.checkpoint!({ text: build }, { label: 'first build' })
  await hear(build)
  return { text: await step('Finish it.', 'Final piece') }
}

const root = process.argv[2] ?? mkdtempSync(join(tmpdir(), 'creative-direction-'))
const runDir = join(root, 'run')
await runArms({
  runDir,
  tasks,
  baseline: 'direct',
  // The maker is a command outside the run's spend account, so its cost reads as unknown.
  expectUsage: 'off',
  arms: Object.fromEntries(
    Object.entries(directions).map(([name, direct]) => [
      name,
      { ref: `${name}@2 ${maker}`, run: produce(direct) },
    ]),
  ),
})

const brief = new Map(tasks.map((task) => [task.id, task.brief]))
for (const arm of Object.keys(directions).filter((name) => name !== 'direct')) {
  for (const [step, label, question] of [
    ['idea', 'concept', 'Which idea would you build?'],
    ['piece', undefined, 'Which one would you put up?'],
  ] as const) {
    const name = `${arm}-${step}`
    const { manifestPath, unavailable } = ballotFromRun({
      runDir,
      arm,
      question: (taskId) => `${brief.get(taskId)}\n${question}`,
      outDir: join(root, name),
      view: (work) => (work as { text: string }).text,
      label,
      repeat: 0.25,
    })
    console.log(`${name}: ${unavailable.length} works unavailable`)
    console.log(
      `  pnpm exec tsx src/cli.ts blind-pairs ${manifestPath} ${join(root, `${name}-ballot`)}`,
    )
  }
}
