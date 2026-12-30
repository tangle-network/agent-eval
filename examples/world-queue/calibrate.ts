/**
 * Does the queue model predict waits it was not fitted to? It is fitted on the
 * earlier jobs of one public workflow and asked about the later ones.
 */
import { readFileSync } from 'node:fs'
import { playWorld } from '../../src/world'
import { type Job, mean, quantile, queueWorld } from './model'

type Row = [created: number, waited: number, ran: number, machines: string]

interface Waits {
  median: number
  p90: number
  p95: number
  overMinute: number
}

const DRAWS = 20

export async function checkAgainstRealWaits() {
  const file = JSON.parse(
    readFileSync(new URL('./public-job-timings.json', import.meta.url), 'utf8'),
  ) as {
    source: string
    from: string
    jobs: Row[]
  }
  // The middle of the period, so no result chose it.
  const split = file.jobs.at(-1)![0] / 2
  const early = file.jobs.filter(([created]) => created < split)
  const late = file.jobs.filter(([created]) => created >= split)
  const observed = { early: waitsOf(early), late: waitsOf(late) }

  // Starting a machine takes the usual early wait. The machines are the fewest
  // whose queue is no longer than the early one at its 95th percentile.
  const startup = quantile(
    early.map(([, waited]) => waited),
    0.5,
  )!
  let servers = 1
  let fitted = await simulate(early, early, servers, startup)
  while (fitted.p95 > observed.early.p95 && servers < 40) {
    servers += 1
    fitted = await simulate(early, early, servers, startup)
  }
  const predicted = await simulate(late, early, servers, startup)
  // The late jobs also ran for longer; give the model their real durations to see what that explains.
  const informed = await simulate(late, late, servers, startup)
  const missed = Math.abs(predicted.p95 - observed.late.p95) > 0.5 * observed.late.p95
  return {
    source: file.source,
    split: new Date(Date.parse(file.from) + split * 1000).toISOString().slice(0, 10),
    fit: { jobs: early.length, servers, startup },
    rows: [
      { label: `before, observed (${early.length} jobs)`, waits: observed.early },
      { label: 'before, fitted', waits: fitted },
      { label: `after, observed (${late.length} jobs)`, waits: observed.late },
      { label: 'after, predicted', waits: predicted },
      { label: 'after, told how long jobs ran', waits: informed },
    ],
    missed,
    verdict: missed
      ? 'The fit misses the later waits by more than half at the 95th percentile. The machines also serve other work this data does not show, so nothing decided in this world is shown to transfer.'
      : 'The fit is within half of the later 95th percentile. That covers waits only, not what a dispatcher would change.',
  }
}

/** The real arrival times, with run times drawn from `runtimes`, through the same queue. */
async function simulate(
  arrivals: readonly Row[],
  runtimes: readonly Row[],
  servers: number,
  startup: number,
): Promise<Waits> {
  const model = queueWorld({
    organization: 'nobody',
    servers,
    ends: arrivals.at(-1)![0] + 86_400,
    jobs: (draw) => {
      const luck = draw('runtimes')
      return {
        runners: arrivals.map(
          ([at]): Job => ({
            at,
            takes: runtimes[Math.floor(luck() * runtimes.length)]![2] + startup,
          }),
        ),
      }
    },
  })
  const draws: Waits[] = []
  for (let seed = 1; seed <= DRAWS; seed++) {
    let waits: number[] = []
    await playWorld({
      model,
      seed,
      actors: {},
      onTurn: ({ state }) => {
        waits = [...state.record.waits]
      },
    })
    draws.push(summary(waits.map((waited) => waited + startup)))
  }
  const middle = (key: keyof Waits) => mean(draws.map((draw) => draw[key]))!
  return {
    median: middle('median'),
    p90: middle('p90'),
    p95: middle('p95'),
    overMinute: middle('overMinute'),
  }
}

const waitsOf = (rows: readonly Row[]) => summary(rows.map(([, waited]) => waited))

function summary(waits: readonly number[]): Waits {
  return {
    median: quantile(waits, 0.5)!,
    p90: quantile(waits, 0.9)!,
    p95: quantile(waits, 0.95)!,
    overMinute: waits.filter((waited) => waited > 60).length / waits.length,
  }
}
