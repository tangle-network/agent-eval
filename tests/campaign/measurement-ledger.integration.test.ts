import { join } from 'node:path'
import { expect, it } from 'vitest'
import { inMemoryCampaignStorage, runCampaign } from '../../src/campaign'
import type { MeasurementRow } from '../../src/stages'

it('writes the settled trial after retry and preserves its identity when resumed', async () => {
  const storage = inMemoryCampaignStorage()
  const runDir = '/campaign-measurement'
  let attempts = 0
  const options = {
    storage,
    runDir,
    expectUsage: 'off' as const,
    scenarios: [{ id: 'lookup', kind: 'read' }],
    cellRetry: { attempts: 2, retryable: () => true },
    dispatch: async () => {
      if (++attempts === 1) throw new Error('temporary failure')
      return 'result'
    },
  }
  const first = await runCampaign(options)
  const cached = await runCampaign(options)
  function read(result: typeof first): MeasurementRow[] {
    return storage
      .read(result.artifactsByPath['measurements/rows.jsonl']!)!
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
  }
  expect(attempts).toBe(2)
  expect(cached.cells[0]?.cached).toBe(true)
  const [original] = read(first)
  expect(original?.metric).toBe('time')
  expect(original?.treatmentDigest).toMatch(/^sha256:/)
  const receipt = JSON.parse(storage.read(join(runDir, original!.conditionsRef!))!)
  expect(receipt.attempt.number).toBe(2)
  expect(read(cached)[0]?.run).toBe(original!.run)
  expect(
    Object.keys(first.artifactsByPath).some((key) => key.endsWith('failure-receipt.json')),
  ).toBe(true)
})

it('retains failure receipts without giving failed cells a value', async () => {
  const storage = inMemoryCampaignStorage()
  const result = await runCampaign({
    storage,
    runDir: '/campaign-failures',
    expectUsage: 'off',
    scenarios: [
      { id: 'a', kind: 'read' },
      { id: 'b', kind: 'read' },
    ],
    dispatch: async () => {
      throw new Error('unavailable')
    },
  })
  expect(storage.read(result.artifactsByPath['measurements/rows.jsonl']!)).toBe('')
  expect(
    Object.keys(result.artifactsByPath).filter((k) => k.endsWith('failure-receipt.json')),
  ).toHaveLength(2)
})

it('keeps the execution ruler fixed across dispatch treatments', async () => {
  const storage = inMemoryCampaignStorage()
  async function measure(dispatchRef: string) {
    const result = await runCampaign({
      dispatchRef,
      storage,
      expectUsage: 'off',
      runDir: `/meters/${dispatchRef}`,
      scenarios: [{ id: 'lookup', kind: 'read' }],
      dispatch: async () => 'value',
    })
    return JSON.parse(
      storage.read(result.artifactsByPath['measurements/rows.jsonl']!)!.split('\n')[0]!,
    ) as MeasurementRow
  }
  const a = await measure('baseline')
  const b = await measure('candidate')
  expect(a.ruler).toMatch(/^sha256:/)
  expect(b.ruler).toBe(a.ruler)
  expect(b.treatmentDigest).not.toBe(a.treatmentDigest)
})
