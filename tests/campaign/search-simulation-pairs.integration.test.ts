import { execFile } from 'node:child_process'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

const run = promisify(execFile)
const sim = resolve('scripts/search-sim.ts')

interface Contrast {
  n: number
  mean: number
  better: number
  same: number
  worse: number
}

function checkContrast(report: Contrast, differences: number[], lowerIsBetter = false) {
  expect(report.n).toBe(differences.length)
  expect(report.mean).toBeCloseTo(differences.reduce((a, b) => a + b, 0) / differences.length, 8)
  const wins = differences.filter((d) => (lowerIsBetter ? d < 0 : d > 0)).length
  const ties = differences.filter((d) => d === 0).length
  expect([report.better, report.same, report.worse]).toEqual([
    wins,
    ties,
    differences.length - wins - ties,
  ])
}

it('can reconstruct both published policy contrasts from every seed in the CLI output', async () => {
  const shared = ['--seed', '1', '--seeds', '2', '--delay-ms', '0']
  const command = async (mode: string, args: string[]) => {
    const { stdout } = await run(process.execPath, [
      '--import',
      'tsx',
      sim,
      mode,
      ...shared,
      ...args,
    ])
    return JSON.parse(stdout)
  }

  const plateau = await command('plateau', ['--ceiling', '0.62', '--expansions', '6'])
  const plateauPairs: Array<{
    seed: number
    incumbent: [number, ...unknown[]]
    draftOnPlateau: [number, ...unknown[]]
    cells: { incumbent: number; draftOnPlateau: number }
    bestQuality: { incumbent: number; draftOnPlateau: number }
  }> = plateau.perSeed
  expect(plateauPairs.map((row) => row.seed)).toEqual([1, 2])
  checkContrast(
    plateau.keptQuality,
    plateauPairs.map((row) => row.draftOnPlateau[0] - row.incumbent[0]),
  )
  checkContrast(
    plateau.bestQuality,
    plateauPairs.map((row) => row.bestQuality.draftOnPlateau - row.bestQuality.incumbent),
  )
  checkContrast(
    plateau.cells,
    plateauPairs.map((row) => row.cells.draftOnPlateau - row.cells.incumbent),
    true,
  )

  const adaptive = await command('adaptive', [
    '--skills',
    '3',
    '--pool-gap',
    '0.05',
    '--selection',
    '12',
    '--train',
    '8',
    '--population',
    '8',
    '--expansions',
    '8',
    '--skill-spread',
    '0.4',
  ])
  type Outcome = { quality: number; cells: number }
  const pairs: Array<{ seed: number; asha: Outcome; adaptive: Outcome }> = adaptive.perSeed
  expect(pairs.map((row) => row.seed)).toEqual([1, 2])
  expect(pairs.reduce((total, row) => total + row.asha.cells, 0)).toBe(adaptive.asha.cells)
  expect(pairs.reduce((total, row) => total + row.adaptive.cells, 0)).toBe(adaptive.adaptive.cells)
  checkContrast(
    adaptive.keptQuality,
    pairs.map((row) => row.adaptive.quality - row.asha.quality),
  )
  checkContrast(
    adaptive.cells,
    pairs.map((row) => row.adaptive.cells - row.asha.cells),
    true,
  )
})
