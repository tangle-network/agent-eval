import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { repeatReliability } from '../src/campaign/repeat-reliability'
import { runCampaign } from '../src/campaign/run-campaign'
import { inMemoryCampaignStorage } from '../src/campaign/storage'

// pass^k over a real campaign's repeats: four repeats of three scenarios, where one repeat of
// one scenario hangs past the dispatch deadline and one repeat of another fails once with a
// transient 503 and passes on the retry the cell policy allows.

const roots: string[] = []
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

type Scenario = { id: string; kind: string }
type Artifact = { ok: boolean }

describe('repeatReliability over a campaign with a hung and a retried repeat', () => {
  it('keeps pass^k over scored repeats, and reports the lower bound, the blame and the retry', async () => {
    const runDir = mkdtempSync(join(tmpdir(), 'repeat-reliability-'))
    roots.push(runDir)
    const failedOnce = new Set<string>()
    const result = await runCampaign<Scenario, Artifact>({
      scenarios: [
        { id: 'steady', kind: 'task' },
        { id: 'hangs-once', kind: 'task' },
        { id: 'retried-once', kind: 'task' },
      ],
      reps: 4,
      seed: 7,
      dispatchTimeoutMs: 300,
      cellRetry: {
        attempts: 2,
        retryable: (failure) => /HTTP 503/.test(failure.error.message),
      },
      dispatch: async (scenario, ctx) => {
        // A repeat that hangs until the deadline aborts it (a dispatch must honour cancellation).
        if (scenario.id === 'hangs-once' && ctx.rep === 1) {
          return new Promise<Artifact>((_, reject) => {
            ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true })
          })
        }
        if (scenario.id === 'retried-once' && ctx.rep === 2 && !failedOnce.has(ctx.cellId)) {
          failedOnce.add(ctx.cellId)
          throw new Error('HTTP 503 Service Unavailable')
        }
        return { ok: true }
      },
      judges: [],
      runDir,
      storage: inMemoryCampaignStorage(),
      expectUsage: 'off',
    })

    const hung = result.cells.filter((cell) => cell.scenarioId === 'hangs-once' && cell.error)
    expect(hung).toHaveLength(1)
    expect(hung[0]!.error).toMatch(/dispatch exceeded 300ms/)
    expect(result.cells.filter((cell) => (cell.retryAttempts ?? 0) > 0)).toHaveLength(1)

    const reliability = repeatReliability(result.cells, { k: 3, success: (a) => a.ok })
    // Over scored repeats every scenario passes every time: the hang left 3 of 4 scored.
    expect(reliability.passAllK).toBe(1)
    const hangs = reliability.scenarios.find((s) => s.scenarioId === 'hangs-once')!
    expect(hangs).toMatchObject({ repeats: 3, successes: 3, passAllK: 1, consistency: 'allPass' })
    // Counting the hang as the agent's failed repeat: pass^3 of 3/4 is 0.25 for that scenario.
    expect(reliability.passAllKLowerBound).toBeCloseTo((1 + 0.25 + 1) / 3, 12)
    // The deadline message names no machine fault, so its blame is unknown, not machine.
    expect(reliability.erroredCells).toEqual({ dispatch: { unknown: 1 }, judge: 0 })
    expect(reliability.failedCells).toBe(1)
    // The retried repeat passed on its second attempt; counted at its first, it failed.
    expect(reliability.retriedCells).toBe(1)
    expect(reliability.passAllKFirstAttempt).toBeCloseTo((1 + 0.25 + 0.25) / 3, 12)
    expect(reliability.meanSuccessComplete).toBe(1)
    expect(reliability.incompleteScenarios).toEqual([])
  })
})
