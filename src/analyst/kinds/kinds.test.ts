import { describe, expect, it } from 'vitest'
import type { TraceAnalysisEngine } from '../engine'
import { createTraceAnalyst, type TraceAnalystDefinition } from '../kind-factory'
import { buildTraceToolsForGroup } from '../tool-groups'

describe('tool-groups filter the analyst tool surface narrowly', () => {
  it('unknown group name throws (silent-all would defeat cost control)', () => {
    expect(() => buildTraceToolsForGroup('weird' as never, stubStore())).toThrow(
      /unknown trace tool group/,
    )
  })
})

describe('createTraceAnalyst wires a definition into the Analyst contract', () => {
  const identityDefinition: TraceAnalystDefinition = {
    id: 'identity-kind',
    description: 'identity',
    area: 'identity',
    version: '1',
    instructions: 'inspect identity',
    toolGroup: 'all',
  }

  it('binds versioned engine identity into exact execution configuration', () => {
    const first = createTraceAnalyst(identityDefinition, { engine: stubEngine() })
    const second = createTraceAnalyst(identityDefinition, {
      engine: stubEngine({ version: '2.0.0' }),
    })

    expect(first.executionConfig.engine_identity).not.toEqual(
      second.executionConfig.engine_identity,
    )
  })

  it('separates engines that differ only by endpoint', () => {
    const first = createTraceAnalyst(identityDefinition, { engine: stubEngine() })
    const second = createTraceAnalyst(identityDefinition, {
      engine: stubEngine({ executionConfig: { base_url: 'https://two.test' } }),
    })

    expect(first.executionConfig.engine_identity).not.toEqual(
      second.executionConfig.engine_identity,
    )
  })

  it('separates definitions that differ only by instructions', () => {
    const first = createTraceAnalyst(identityDefinition, { engine: stubEngine() })
    const second = createTraceAnalyst(
      { ...identityDefinition, instructions: 'inspect identity differently' },
      { engine: stubEngine() },
    )

    expect(first.executionConfig.instructions_digest).not.toEqual(
      second.executionConfig.instructions_digest,
    )
  })
})

function stubStore() {
  return {} as never
}

function stubEngine(overrides: Partial<TraceAnalysisEngine> = {}): TraceAnalysisEngine {
  return {
    id: 'test-engine',
    description: 'test',
    model: 'test-model',
    version: '1.0.0',
    executionConfig: { base_url: 'https://one.test' },
    analyze: async () => {
      throw new Error('not called')
    },
    ...overrides,
  }
}
