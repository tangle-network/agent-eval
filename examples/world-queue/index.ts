/**
 * Three ways to organize the same dispatch work on the same days, then a check
 * of the queue model against real waits it was not fitted to.
 *
 * Run: pnpm tsx examples/world-queue/index.ts
 *   OUT_DIR=<dir>   keep the runs and write replay.html (default: a new temporary directory)
 *   SEEDS=30        days per organization, from seed 101: the scripts were chosen on seeds 1 to 30
 */

// IN-REPO: relative imports so the example typechecks against the workspace.
// COPY-PASTE INTO YOUR OWN PROJECT: import from '@tangle-network/agent-eval/world'.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { playWorld, renderWorldReplay } from '../../src/world'
import { positiveIntegerEnv } from '../_shared/env'
import { compareWorldArms, printComparison, type WorldArm } from '../_shared/world-comparison'
import { checkAgainstRealWaits } from './calibrate'
import { desksOf } from './desks'
import { type QueueState, queueWorld } from './model'

const outDir = process.env.OUT_DIR?.trim() || mkdtempSync(join(tmpdir(), 'queues-'))
mkdirSync(outDir, { recursive: true })
const organizations = ['solo', 'manager', 'peers'] as const
const worlds = Object.fromEntries(
  organizations.map((organization) => [organization, queueWorld({ organization })]),
)

printComparison(
  'minutes saved per job',
  await compareWorldArms<QueueState>({
    runDir: join(outDir, 'organizations'),
    seeds: Array.from({ length: positiveIntegerEnv('SEEDS', 30) }, (_, index) => index + 101),
    baseline: 'solo',
    models: Object.values(worlds),
    measure: {
      name: 'minutesSaved',
      of: ({ meanMinutes }) =>
        meanMinutes === null || meanMinutes === undefined ? null : -meanMinutes,
    },
    arms: Object.fromEntries(
      organizations.map((organization): [string, WorldArm<QueueState>] => [
        organization,
        {
          ref: `${organization}@1`,
          play: (options) =>
            playWorld({ ...options, model: worlds[organization]!, actors: desksOf[organization] }),
        },
      ]),
    ),
  }),
)

const replay = await playWorld({ model: worlds.peers!, seed: 1, actors: desksOf.peers })
writeFileSync(
  join(outDir, 'replay.html'),
  await renderWorldReplay(worlds.peers!, replay, { title: 'Three peers, one day' }),
)

const check = await checkAgainstRealWaits()
console.log(`\nReal waits: ${check.source}`)
console.log(
  `Fitted on ${check.fit.jobs} jobs before ${check.split}: ${check.fit.servers} machines, ${check.fit.startup} s to start one.`,
)
console.log('seconds waited   median     90%     95%   share over a minute')
for (const { label, waits } of check.rows) {
  console.log(
    `${label.padEnd(34)}${[waits.median, waits.p90, waits.p95].map((value) => value.toFixed(0).padStart(7)).join('')}${`${(waits.overMinute * 100).toFixed(1)}%`.padStart(9)}`,
  )
}
console.log(check.verdict)
console.log(`\nWrote ${outDir}`)
