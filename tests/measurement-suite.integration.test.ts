import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { fixtureHost, replayMeasurementSuite, runMeasurementSuite } from '../src/campaign'

const directories: string[] = []
function output() {
  const dir = mkdtempSync(join(tmpdir(), 'measurement-suite-'))
  directories.push(dir)
  return dir
}
function example() {
  return JSON.parse(
    readFileSync(new URL('../examples/plan-before-you-spend/suite.json', import.meta.url), 'utf8'),
  )
}
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it('replays the extraction example from its ledger and prices the observed free cells', async () => {
  const { dir, report } = await runMeasurementSuite(example(), output())
  expect(report.verdict).toBe('need_more_work')
  expect(report.complete).toBe(true)
  expect(report.costPerItemUsd).toBe(0)
  expect(report.controls[0]?.status).toBe('admitted')
  expect(replayMeasurementSuite(dir)).toEqual(report)
})

it.each(['empty', 'claim'])('refuses a passing %s control', async (id) => {
  const suite = example()
  suite.treatments.find((t: { id: string }) => t.id === id).definition.invoice.extract = '4417'
  const { report } = await runMeasurementSuite(suite, output())
  expect(report.controls[0]?.status).toBe('refused')
  expect(report.verdict).toBe('hold')
})

it('retains a failed assignment without a fabricated grade', async () => {
  const { report } = await runMeasurementSuite(example(), output(), {
    ...fixtureHost,
    async execute(item, treatment, context) {
      if (item.id === 'invoice' && treatment.id === 'candidate') throw new Error('host stopped')
      return fixtureHost.execute(item, treatment, context)
    },
  })
  expect(report.complete).toBe(false)
  expect(report.verdict).toBe('need_more_work')
})

it('refuses to replay a changed reference under the saved ruler', async () => {
  const { dir } = await runMeasurementSuite(example(), output())
  const suite = example()
  suite.items[0].references.extract = 'changed reference'
  writeFileSync(join(dir, 'suite.json'), JSON.stringify(suite))
  expect(() => replayMeasurementSuite(dir)).toThrow(/ruler/)
})
