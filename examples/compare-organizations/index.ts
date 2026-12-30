/**
 * Compare ways of organizing the same search program, and open the page that shows every run.
 *
 *   pnpm exec tsx examples/compare-organizations/index.ts [output directory]
 *
 * The worker here is a small search program (simulated annealing over a route), not a language
 * model. Its runs, budgets and scores are real and cost nothing, and they say nothing about teams
 * of language models. Put a model call in `turn` to ask that question, and give the teams a
 * `choose` that does not know the judge's measure.
 */

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { type JudgeConfig, runArms, type Scenario, scoreCheckpoints } from '../../src/campaign'
import { type AnytimeAnalysis, analyzeAnytime, renderAnytimePage } from '../../src/reporting'
import { externalCommand } from './external-command'
import { clock, peers, portfolio, relay, solo, type Turn } from './organizations'

type Point = readonly [number, number]
export interface Route extends Scenario {
  points: Point[]
}

/** Two kinds of map: points spread evenly, and points in a few tight towns. */
export const MAPS = ['scattered', 'towns'] as const

/** A small seeded generator, so a task and a worker's draws are the same on every machine. */
function random(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
  }
}

export function routes(kind: (typeof MAPS)[number], count: number, size = 80): Route[] {
  return Array.from({ length: count }, (_, index) => {
    const next = random(index * 2 + (kind === 'towns' ? 1 : 0))
    const towns = Array.from({ length: 5 }, (): Point => [next(), next()])
    const points = Array.from({ length: size }, (_, i): Point => {
      if (kind === 'scattered') return [next(), next()]
      const [x, y] = towns[i % towns.length]!
      return [x + (next() - 0.5) * 0.08, y + (next() - 0.5) * 0.08]
    })
    return { id: `${kind}-${index + 1}`, kind, points }
  })
}

const distance = ([ax, ay]: Point, [bx, by]: Point) => Math.hypot(ax - bx, ay - by)

function tourLength({ points }: Route, tour: readonly number[]): number {
  return tour.reduce(
    (sum, at, i) => sum + distance(points[at]!, points[tour[(i + 1) % tour.length]!]!),
    0,
  )
}

/** No tour is shorter than the shortest tree that joins every point, so this bounds the optimum. */
function shortestTree({ points }: Route): number {
  const reach = points.map(() => Infinity)
  reach[0] = 0
  const left = new Set(points.keys())
  let total = 0
  while (left.size > 0) {
    const next = [...left].reduce((a, b) => (reach[a]! <= reach[b]! ? a : b))
    left.delete(next)
    total += reach[next]!
    for (const other of left) {
      reach[other] = Math.min(reach[other]!, distance(points[next]!, points[other]!))
    }
  }
  return total
}

/** The outside checker. An answer that is not a tour of every point scores 0. */
const checker: JudgeConfig<string, Route> = {
  name: 'route-checker',
  dimensions: [{ key: 'bound', description: 'shortest joining tree over tour length' }],
  judgeVersion: '1',
  score: ({ artifact, scenario }) => {
    const tour = JSON.parse(artifact) as number[]
    const whole =
      tour.length === scenario.points.length &&
      new Set(tour).size === tour.length &&
      tour.every((at) => scenario.points[at] !== undefined)
    const bound = whole ? shortestTree(scenario) / tourLength(scenario, tour) : 0
    return {
      dimensions: { bound },
      composite: bound,
      notes: whole
        ? `a tour of length ${tourLength(scenario, tour).toFixed(3)}; none is shorter than ${shortestTree(scenario).toFixed(3)}`
        : 'not a tour that visits every point once',
    }
  },
}

/** One bounded piece of annealing. Its memory is the temperature it had cooled to. */
const anneal: Turn<Route> = async ({ task, work, notes, seed }) => {
  const next = random(seed)
  const n = task.points.length
  const tour: number[] = work === null ? [...task.points.keys()] : JSON.parse(work)
  // A worker who is handed a route but no memory of it starts lukewarm rather than hot.
  let heat = Number(notes[0]) || (work === null ? 0.2 : 0.02)
  const step = (a: number, b: number) => distance(task.points[tour[a]!]!, task.points[tour[b]!]!)
  for (let move = 0; move < 40_000; move++) {
    const i = Math.floor(next() * (n - 1))
    const j = i + 1 + Math.floor(next() * (n - i - 1))
    const after = (j + 1) % n
    if (after === i || j === i + 1) continue
    const change = step(i, j) + step(i + 1, after) - step(i, i + 1) - step(j, after)
    if (change < 0 || next() < Math.exp(-change / heat)) {
      for (let a = i + 1, b = j; a < b; a++, b--) [tour[a], tour[b]] = [tour[b]!, tour[a]!]
    }
    if (move % 1000 === 0) heat *= 0.985
  }
  // Give the event loop a turn, as a model call would.
  await new Promise((resolve) => setImmediate(resolve))
  return { work: JSON.stringify(tour), note: String(heat) }
}

/** What stands on the page beside the verdicts, because the numbers alone do not say it. */
const LIMITS = [
  'Anything about teams of agents: no model ran here. Every worker is the same small route-search program, not an agent.',
  "A fair view for every arm: the two pooled teams choose between routes by length, which is the checker's own measure, while solo and relay hand in whatever came last.",
  'What a team gains by working at the same time: its four members take turns, so each has about a quarter of the budget.',
  'Other tasks: the maps come from one small generator, and repetitions of a map are averaged, not counted as more maps.',
  'Other settings: the cooling schedule and the heat a new worker starts with were chosen by hand, and either could change a verdict.',
]

/** Run every arm on every task, judge what they kept, and read it back. */
export async function compare(options: {
  runDir: string
  tasks: readonly Route[]
  budgetMs: number
  reps?: number
}): Promise<AnytimeAnalysis> {
  const { runDir, tasks, budgetMs, reps = 2 } = options
  const workers = {
    turn: anneal,
    // The checker ranks routes by this same length. LIMITS says so on the page.
    choose: async (task: Route, a: string, b: string) =>
      tourLength(task, JSON.parse(b)) < tourLength(task, JSON.parse(a)) ? b : a,
    left: clock(budgetMs),
  }
  const program = fileURLToPath(new URL('./two-opt.mjs', import.meta.url))
  await runArms<Route, string>({
    runDir,
    tasks,
    reps,
    baseline: 'solo',
    budget: { axis: 'elapsedMs', cap: budgetMs * 1.5, decideAt: budgetMs, alsoAt: [budgetMs / 4] },
    // One run at a time: arms that share a processor would be timing each other.
    maxConcurrency: 1,
    expectUsage: 'off',
    arms: {
      solo: { ref: 'anneal@1', run: solo(workers) },
      relay: { ref: 'anneal@1, new worker every 3 turns', run: relay(workers) },
      portfolio: { ref: 'anneal@1, 4 members taking turns', run: portfolio(workers) },
      peers: { ref: 'anneal@1, 4 members taking turns', run: peers(workers) },
      'two-opt': { ref: 'two-opt.mjs@1', run: externalCommand(process.execPath, [program]) },
    },
  })
  await scoreCheckpoints({ runDir, tasks, judges: [checker] })
  return analyzeAnytime({ runDir, limits: LIMITS })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const out = process.argv[2] ?? mkdtempSync(join(tmpdir(), 'organizations-'))
  for (const map of MAPS) {
    const runDir = join(out, map)
    mkdirSync(runDir, { recursive: true })
    const analysis = await compare({ runDir, tasks: routes(map, 24), budgetMs: 300 })
    writeFileSync(join(out, `${map}.html`), renderAnytimePage(analysis))
    for (const { arm, verdict, why } of analysis.decision) {
      console.log(`${map}: ${arm} against solo: ${verdict}. ${why}`)
    }
    for (const limit of analysis.notShown.slice(0, LIMITS.length)) {
      console.log(`${map}: not shown: ${limit}`)
    }
    console.log(`${map}: ${join(out, `${map}.html`)}`)
  }
}
