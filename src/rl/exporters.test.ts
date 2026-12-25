import { describe, expect, it } from 'vitest'
import { fixtureRolloutLine } from '../rollout/fixtures'
import {
  assertMinted,
  type MintedRolloutLine,
  type RolloutLine,
  type RolloutStep,
} from '../rollout/schema'
import { toPrmRows } from './exporters'
import type { PrmTrainingTriple } from './process-reward'

// ── PRM ──────────────────────────────────────────────────────────────────

const STEP: RolloutStep = { kind: 'tool', name: 'compile', status: 'ok' }

function prmLine(overrides: Partial<RolloutLine> & { run_id: string }): MintedRolloutLine {
  return fixtureRolloutLine({ steps: [STEP, STEP, STEP], ...overrides })
}

const prmTriple: PrmTrainingTriple = {
  contextDigest: `sha256:${'0'.repeat(64)}`,
  prefixRunId: 'chosen-run',
  prefixStepIndex: 1,
  chosenSpanId: 'chosen-step',
  chosenReward: 0.9,
  chosenStepCount: 1,
  chosenRunIds: ['chosen-run'],
  rejectedSpanId: 'rejected-step',
  rejectedReward: 0.3,
  rejectedStepCount: 1,
  rejectedRunIds: ['rejected-run'],
  rejectedRunId: 'rejected-run',
  marginScore: 0.6,
}

const prmLookups = {
  promptOf: (id: string) => `p:${id}`,
  stepTextOf: (rid: string, sid: string) => `step:${rid}/${sid}`,
}

describe('toPrmRows — fail loud on a trajectory that was never fully captured', () => {
  const ok = [prmLine({ run_id: 'chosen-run' }), prmLine({ run_id: 'rejected-run' })]

  it('exports when every referenced line carries complete steps', async () => {
    const rows = await toPrmRows([prmTriple], prmLookups, { lines: ok })
    expect(rows).toHaveLength(1)
    expect(rows[0]?.chosenStep).toBe('step:chosen-run/chosen-step')
  })

  it('throws when a line carries no steps', async () => {
    const lines = [prmLine({ run_id: 'chosen-run', steps: [] }), ok[1]!]
    await expect(toPrmRows([prmTriple], prmLookups, { lines })).rejects.toThrow(/carries no steps/)
  })

  it('throws on a gap line (no trajectory was captured at all)', async () => {
    const lines = [
      prmLine({
        run_id: 'chosen-run',
        provenance: {
          captured_at: '2026-07-23T00:00:00.000Z',
          capture: 'mint',
          gap: 'no trace spans recorded for this runId',
        },
      }),
      ok[1]!,
    ]
    await expect(toPrmRows([prmTriple], prmLookups, { lines })).rejects.toThrow(/is a gap line/)
  })

  it('throws when the steps may have been capped by mint (silent middle drop)', async () => {
    await expect(
      toPrmRows([prmTriple], prmLookups, { lines: ok, mintedWithMaxSteps: 3 }),
    ).rejects.toThrow(/at the mint cap of 3/)
    // One under the cap is provably intact.
    await expect(
      toPrmRows([prmTriple], prmLookups, { lines: ok, mintedWithMaxSteps: 4 }),
    ).resolves.toHaveLength(1)
  })

  it('throws on a truncated trajectory', async () => {
    const truncated = prmLine({ run_id: 'chosen-run' })
    const lines = [
      assertMinted({ ...truncated, outcome: { ...truncated.outcome, is_truncated: true } }),
      ok[1]!,
    ]
    await expect(toPrmRows([prmTriple], prmLookups, { lines })).rejects.toThrow(/marked truncated/)
  })

  it('throws when a referenced run has no line (gate status unknown)', async () => {
    await expect(toPrmRows([prmTriple], prmLookups, { lines: [ok[0]!] })).rejects.toThrow(
      /no rollout line supplied for run rejected-run/,
    )
  })

  it('drops a triple whose evidence is realness-gated', async () => {
    const gamed = prmLine({ run_id: 'chosen-run' })
    // reward 0 alongside `realness_gated: true`: the fixture's reward of 1 is
    // now an invalid line, and `assertMinted` says so rather than letting the
    // impossible combination sit in a test as if it were reachable.
    const lines = [
      assertMinted({
        ...gamed,
        outcome: { ...gamed.outcome, reward: 0, realness_gated: true },
      }),
      ok[1]!,
    ]
    expect(await toPrmRows([prmTriple], prmLookups, { lines })).toEqual([])
  })

  it('refuses to export without a line context — it cannot see the gate there', async () => {
    // The two-argument form used to emit rows with NO gate applied: a
    // `PrmTrainingTriple` carries a bare `chosenReward` number and no way to
    // learn that the step it came from belongs to a run that faked its success,
    // so a process-reward model was trained to prefer the gaming move at the
    // exact step the gaming happened. The overload is gone (TypeScript callers
    // now fail to compile); the cast models the JavaScript caller the runtime
    // throw exists for.
    const untyped = toPrmRows as unknown as (
      triples: PrmTrainingTriple[],
      lookups: typeof prmLookups,
    ) => Promise<unknown>
    await expect(untyped([prmTriple], prmLookups)).rejects.toThrow(/a PrmLineContext is required/)
  })
})
