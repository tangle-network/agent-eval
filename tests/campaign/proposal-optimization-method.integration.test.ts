import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import {
  compareOptimizationMethods,
  inMemoryCampaignStorage,
  type MutableSurface,
  type OptimizationMethod,
  proposalOptimizationMethod,
  scopedOptimizationMethod,
  sequentialOptimizationMethod,
} from '../../src/campaign'

const execute = promisify(execFile)
const program =
  'console.log(JSON.stringify([Number(process.argv[1]) * Number(process.argv[3]), Number(process.argv[2])]))'
const baseline = { kind: 'components', components: { input: '1', offset: '0' } } as const
const expected = { kind: 'components', components: { input: '2', offset: '1' } } as const
const quantities = {
  train: [1, 2, 3],
  dev: [4, 5, 6],
  final: [7, 8, 9],
}
const scenarios = (split: keyof typeof quantities) =>
  quantities[split].map((quantity) => ({ id: `${split}-${quantity}`, kind: split, quantity }))
type Case = ReturnType<typeof scenarios>[number]

function components(surface: MutableSurface) {
  if (typeof surface === 'string' || surface.kind !== 'components')
    throw new Error('Expected the complete program arguments')
  return surface.components
}

it('composes native proposals over the complete program before opening final cases', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'native-optimization-method-'))
  const proposals: string[] = []
  const stage = (name: string, component: keyof typeof baseline.components) =>
    scopedOptimizationMethod<Case, string>({
      name,
      project: (surface) => {
        const value = components(surface)[component]
        if (value === undefined) throw new Error('Missing program argument')
        return value
      },
      merge: (surface, selected) => {
        if (typeof selected !== 'string') throw new Error('Expected one program argument')
        return { kind: 'components', components: { ...components(surface), [component]: selected } }
      },
      method: proposalOptimizationMethod({
        name: `propose-${name}`,
        executionRef: `argument-edit-v1:${component}`,
        maxGenerations: 1,
        populationSize: 1,
        proposer: {
          kind: 'native-program-argument',
          async propose({ parentOutcome }) {
            const scored = parentOutcome?.scenarios ?? []
            expect(scored.map(({ scenarioId }) => scenarioId)).toEqual(
              scenarios('train').map(({ id }) => id),
            )
            if (component === 'offset' && name === 'offset')
              expect(scored.map(({ composite }) => composite)).toEqual([0.5, 0.5, 0.5])
            proposals.push(name)
            return [expected.components[component]]
          },
        },
      }),
    })

  try {
    const compare = () => compareOptimizationMethods<Case, string>({
      baselineSurface: baseline,
      methods: [
        sequentialOptimizationMethod({
          name: 'combined',
          methods: [stage('input', 'input'), stage('offset', 'offset')],
        }),
        stage('offset-alone', 'offset'),
      ],
      optimizationConcurrency: 2,
      trainScenarios: scenarios('train'),
      selectionScenarios: scenarios('dev'),
      testScenarios: scenarios('final'),
      runDir: directory,
      costCeiling: 0,
      expectUsage: 'off',
      async dispatchWithSurface(surface, scenario, ctx) {
        const { input, offset } = components(surface)
        if (input === undefined || offset === undefined) throw new Error('Missing program argument')
        const result = await ctx.cost.runPaidCall({
          actor: 'local-program',
          model: `node@${process.versions.node}`,
          maximumCharge: { externallyEnforcedMaximumUsd: 0 },
          execute: async (signal) =>
            (await execute(process.execPath, ['-e', program, input, offset, String(scenario.quantity)], { signal })).stdout,
          receipt: () => ({
            model: `node@${process.versions.node}`,
            inputTokens: 0,
            outputTokens: 0,
            actualCostUsd: 0,
          }),
        })
        if (!result.succeeded) throw result.error
        return result.value
      },
      judges: [{
        name: 'program-output',
        dimensions: [{ key: 'value', description: 'expected transformed input and offset' }],
        score({ artifact, scenario }) {
          const [input, offset] = JSON.parse(artifact)
          const score = (Number(input === scenario.quantity * 2) + Number(offset === 1)) / 2
          return { composite: score, dimensions: { value: score }, notes: '' }
        },
      }],
    })
    const result = await compare()
    const combined = result.scores.find(({ name }) => name === 'combined')
    const alone = result.scores.find(({ name }) => name === 'offset-alone')
    expect(combined?.winnerSurface).toEqual(expected)
    expect(combined?.winnerComposite).toBe(1)
    expect(alone?.winnerComposite).toBe(0.5)
    expect(combined?.optimizationCost).toMatchObject({ totalCostUsd: 0, accountingComplete: true })
    expect(combined?.composition?.stages.map(({ result }) =>
      result.composition?.stages[0]?.result.searchHistory,
    )).toMatchObject([
      { producerId: 'propose-input', complete: true },
      { producerId: 'propose-offset', complete: true },
    ])
    const resumed = await compare()
    expect(resumed.scores.map(({ winnerSurface }) => winnerSurface)).toEqual(
      result.scores.map(({ winnerSurface }) => winnerSurface),
    )
    expect(proposals.sort()).toEqual(['input', 'offset', 'offset-alone'])
  } finally {
    await rm(directory, { force: true, recursive: true })
  }
})

it('adds up the cost of nested compositions without losing a cent to rounding', async () => {
  const pays = (name: string, amounts: number[]): OptimizationMethod<Case, number> => ({
    name,
    async optimize({ baselineSurface, costLedger }) {
      for (const usd of amounts) {
        await costLedger.runPaidCall({
          channel: 'driver',
          phase: 'search',
          actor: name,
          model: 'synthetic@1',
          maximumCharge: { externallyEnforcedMaximumUsd: usd },
          execute: async () => name,
          receipt: () => ({
            model: 'synthetic@1',
            inputTokens: 1,
            outputTokens: 1,
            actualCostUsd: usd,
          }),
        })
      }
      const totalCostUsd = amounts.reduce((sum, usd) => sum + usd, 0)
      return {
        winnerSurface: baselineSurface,
        cost: {
          totalCostUsd,
          costProvenance: { kind: 'observed', usd: totalCostUsd },
          accountingComplete: true,
          incompleteReasons: [],
        },
      }
    },
  })
  // 0.1 + (0.2 + 0.3) and (0.1 + 0.2) + 0.3 are different numbers.
  const inner = sequentialOptimizationMethod({
    name: 'inner',
    methods: [pays('first', [0.1]), pays('second', [0.2, 0.3])],
  })
  const { optimizationCost } = await compareOptimizationMethods<Case, number>({
    baselineSurface: 'baseline',
    methods: [sequentialOptimizationMethod({ name: 'outer', methods: [inner] })],
    trainScenarios: scenarios('train'),
    selectionScenarios: scenarios('dev'),
    testScenarios: scenarios('final'),
    storage: inMemoryCampaignStorage(),
    runDir: 'nested-composition-cost',
    expectUsage: 'off',
    dispatchRef: 'synthetic/1',
    dispatchWithSurface: async (_surface, { quantity }) => quantity,
    judges: [
      {
        name: 'constant',
        dimensions: [{ key: 'value', description: 'always the same' }],
        score: () => ({ composite: 1, dimensions: { value: 1 }, notes: '' }),
      },
    ],
  })
  expect(optimizationCost).toMatchObject({ accountingComplete: true })
  expect(optimizationCost.totalCostUsd).toBeCloseTo(0.6, 12)
})
