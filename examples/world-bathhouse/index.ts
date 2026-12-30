/**
 * Play the bathhouse: guests with memory against guests without, one run you
 * can watch, and the same evening forked with the boiler mended.
 *
 * Run: pnpm tsx examples/world-bathhouse/index.ts
 *   OUT_DIR=<dir>   keep the runs and write replay.html, mended.html and
 *                   model-replay.html (default: a new temporary directory)
 *   SEEDS=24        worlds per comparison, from seed 101, on which no script was chosen
 *
 * To let a model play every guest of a smaller world, also set:
 *   LLM_BASE_URL=<OpenAI-compatible endpoint, up to its API prefix>
 *   LLM_API_KEY=<key>   AGENT_MODEL=<model id>   MODEL_SEEDS=2
 */

// IN-REPO: relative imports so the example typechecks against the workspace.
// COPY-PASTE INTO YOUR OWN PROJECT: import from '@tangle-network/agent-eval/world'.
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createChatClient } from '../../src/analyst/chat-client'
import { playWorld, renderWorldReplay } from '../../src/world'
import { positiveIntegerEnv } from '../_shared/env'
import { compareWorldArms, printComparison } from '../_shared/world-comparison'
import { forgetfulGuest, type GuestActor, modelGuest, rememberingGuest } from './guests'
import { type BathhouseState, bathhouse, guestNames } from './model'

const outDir = process.env.OUT_DIR?.trim() || mkdtempSync(join(tmpdir(), 'bathhouse-'))
mkdirSync(outDir, { recursive: true })
const seeds = (count: number) => Array.from({ length: count }, (_, index) => index + 101)
const town = (size: { guests: number }, play: (name: string, index: number) => GuestActor) =>
  Object.fromEntries(guestNames(size.guests).map((name, index) => [name, play(name, index)]))
const pleasure = {
  name: 'meanPleasure',
  of: (outcome: Record<string, number | null>) => outcome.meanPleasure ?? null,
}

// ── Scripted guests, with and without memory ────────────────────────────
const size = { guests: 16, days: 14 }
const model = bathhouse(size)
const remembering = town(size, () => rememberingGuest)
printComparison(
  'pleasure',
  await compareWorldArms<BathhouseState>({
    runDir: join(outDir, 'scripted'),
    seeds: seeds(positiveIntegerEnv('SEEDS', 24)),
    baseline: 'forgetful',
    models: [model],
    measure: pleasure,
    arms: {
      forgetful: {
        ref: 'forgetful@1',
        play: (options) =>
          playWorld({ ...options, model, actors: town(size, () => forgetfulGuest) }),
      },
      remembering: {
        ref: 'remembering@1',
        play: (options) => playWorld({ ...options, model, actors: remembering }),
      },
    },
  }),
)

// ── One run to watch, and the same town with the boiler mended ──────────
let failed: number | undefined
const replay = await playWorld({
  model,
  seed: 1,
  actors: remembering,
  onTurn: ({ state, replay: { turns } }) => {
    const wrong = Object.values(state.pools).some(({ water, posted }) => water !== posted)
    if (wrong) failed ??= turns.length
  },
})
writeFileSync(
  join(outDir, 'replay.html'),
  await renderWorldReplay(model, replay, { title: 'Two weeks at the bathhouse' }),
)
if (failed !== undefined) {
  const mended = await playWorld({
    model,
    seed: 1,
    actors: remembering,
    from: {
      replay,
      turn: failed,
      change: (state) => {
        for (const pool of Object.values(state.pools)) pool.water = pool.posted
        return state
      },
    },
  })
  writeFileSync(
    join(outDir, 'mended.html'),
    await renderWorldReplay(model, mended, { title: 'The same town, boiler mended' }),
  )
  console.log(
    `\nThe boiler failed after instant ${failed}. Same town and guests from there, boiler mended:`,
  )
  for (const [key, value] of Object.entries(replay.outcome)) {
    const other = mended.outcome[key]
    if (other !== value)
      console.log(`  ${key}: ${value?.toFixed(2)} with it broken, ${other?.toFixed(2)} mended`)
  }
}

// ── Guests played by a model, in a smaller world ────────────────────────
const baseUrl = process.env.LLM_BASE_URL?.trim()
const defaultModel = process.env.AGENT_MODEL?.trim()
if (baseUrl && defaultModel) {
  const apiKey = process.env.LLM_API_KEY?.trim()
  if (!apiKey) throw new Error('LLM_API_KEY is required with LLM_BASE_URL')
  const client = createChatClient({
    transport: 'openai-compatible',
    baseUrl,
    apiKey,
    defaultModel,
    defaultTimeoutMs: 90_000,
  })
  const small = { guests: 6, days: 4 }
  const village = bathhouse(small)
  const served = new Map<string, number>()
  const failures = new Set<string>()
  console.log(`\n${defaultModel} plays all ${small.guests} guests for ${small.days} days:`)
  printComparison(
    'pleasure',
    await compareWorldArms<BathhouseState>({
      runDir: join(outDir, 'model'),
      seeds: seeds(positiveIntegerEnv('MODEL_SEEDS', 2)),
      baseline: 'remembering',
      models: [village],
      measure: pleasure,
      maxConcurrency: 1,
      arms: {
        remembering: {
          ref: 'remembering@1',
          play: (options) =>
            playWorld({ ...options, model: village, actors: town(small, () => rememberingGuest) }),
        },
        model: {
          ref: `chat@1:${defaultModel}`,
          play: async (options) => {
            const played = await playWorld({
              ...options,
              model: village,
              actors: town(small, (name, index) =>
                modelGuest(name, index, client, (transcript) => {
                  appendFileSync(
                    join(outDir, 'transcripts.jsonl'),
                    `${JSON.stringify({ seed: options.seed, ...transcript })}\n`,
                  )
                  for (const { servedModel } of transcript.responses) {
                    const id = servedModel ?? 'model not named'
                    served.set(id, (served.get(id) ?? 0) + 1)
                  }
                }),
              ),
              turnTimeoutMs: 180_000,
              maxConcurrency: 2,
            })
            for (const { error } of played.turns.flatMap((turn) => turn.failed)) failures.add(error)
            const acted = played.turns.flatMap(({ actions }) => actions).length
            // A model that never answered is an outage, not a guest who stayed home.
            if (failures.size > 0 && acted === 0)
              throw new Error(`no guest could act: ${[...failures].join('; ')}`)
            writeFileSync(
              join(outDir, `model-replay-${options.seed}.html`),
              await renderWorldReplay(village, played, {
                title: `Guests played by ${defaultModel}`,
              }),
            )
            const said = played.turns
              .flatMap(({ actions }) => actions)
              .filter(({ action }) => action.do === 'say' || action.do === 'invite')
            for (const { actor, action } of said.slice(0, 8)) {
              if ('text' in action) console.log(`  ${actor} (${action.do}): ${action.text}`)
            }
            return played
          },
        },
      },
    }),
  )
  console.log(
    `model calls: ${[...served].map(([id, calls]) => `${id} ${calls}`).join(', ') || 'none answered'}`,
  )
  for (const failure of failures) console.log(`a turn failed: ${failure}`)
}
console.log(`\nWrote ${outDir}`)
