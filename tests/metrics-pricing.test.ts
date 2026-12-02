import { describe, expect, it } from 'vitest'
import { estimateCost, isModelPriced, resolveModelPricing } from '../src/metrics'

// Regression: real harness/router model ids once priced to a silent $0, blanking every cost/Pareto axis.
describe('estimateCost — real harness/router model ids price non-zero', () => {
  const realIds = [
    'claude-code/sonnet',
    'anthropic/claude-sonnet-4-6',
    'opencode/zai-coding-plan/glm-5.1',
    'opencode/zai-coding-plan/glm-5-turbo',
    'kimi-code/kimi-k2.6',
    'deepseek-v4-pro',
    'google/gemini-2.5-flash-lite',
  ]
  for (const id of realIds) {
    it(`prices ${id}`, () => {
      expect(isModelPriced(id)).toBe(true)
      expect(estimateCost(1000, 1000, id)).toBeGreaterThan(0)
    })
  }

  it('prices OpenRouter stealth previews as a real $0, not unpriced', () => {
    expect(isModelPriced('stealth/union-alpha')).toBe(true)
    expect(resolveModelPricing('stealth/union-alpha')).toEqual({ input: 0, output: 0 })
    expect(estimateCost(1000, 1000, 'stealth/union-alpha')).toBe(0)
    expect(isModelPriced('union-alpha')).toBe(false)
  })

  it('prices gpt-6-luna at the router rate, harness-qualified or not', () => {
    for (const id of ['gpt-6-luna', 'openai-compat/gpt-6-luna', 'opencode/gpt-6-luna']) {
      expect(resolveModelPricing(id)).toEqual({ input: 0.0001, output: 0.0005 })
    }
    expect(estimateCost(1_000_000, 1_000_000, 'gpt-6-luna')).toBeCloseTo(0.6, 6)
  })

  it('prices the served Codex id gpt-6.2-astra and leaves the alias unpriced', () => {
    const published = {
      input: 0.008,
      output: 0.04,
      cacheRead: 0.0004,
      cacheWrite: 0.01,
      longPrompt: {
        aboveTokens: 272_000,
        input: 0.016,
        output: 0.06,
        cacheRead: 0.0008,
        cacheWrite: 0.02,
      },
    }
    for (const id of ['gpt-6.2-astra', 'codex/gpt-6.2-astra']) {
      expect(resolveModelPricing(id)).toEqual(published)
    }
    expect(estimateCost(1_000_000, 1_000_000, 'gpt-6.2-astra')).toBeCloseTo(48, 6)
    expect(isModelPriced('codex/default')).toBe(false)
    expect(resolveModelPricing('codex/default')).toBeNull()
  })

  it('prices gpt-5-mini at the router receipt rate, dated-snapshot id or not', () => {
    // Six Pi receipts charged $0.052225 for 64,596 in + 18,038 out (#795).
    const servedId = 'pi/tangle-router/gpt-5-mini-2025-08-07'
    for (const id of ['gpt-5-mini', servedId]) {
      expect(resolveModelPricing(id)).toEqual({ input: 0.00025, output: 0.002 })
    }
    expect(estimateCost(64_596, 18_038, servedId)).toBeCloseTo(0.052225, 6)
  })

  it('prices the exact legacy table and router-observed glm-5.3 rates', () => {
    expect(resolveModelPricing('glm-5.3')).toEqual({ input: 0.00168, output: 0.00528 })
    expect(estimateCost(1000, 1000, 'glm-5.3')).toBeCloseTo(0.00696, 8)
    expect(estimateCost(1000, 1000, 'gpt-4o')).toBeCloseTo(0.0125, 6)
  })

  it('uses an exact served-model row through harness prefixes and snapshot suffixes', () => {
    expect(resolveModelPricing('opencode/zai-coding-plan/glm-5.3')).toEqual({
      input: 0.00168,
      output: 0.00528,
    })
    expect(resolveModelPricing('opencode/zai-coding-plan/glm-5.3@router-snapshot')).toEqual({
      input: 0.00168,
      output: 0.00528,
    })
    expect(estimateCost(1000, 1000, 'deepseek-v4-pro@2026-05-28')).toBe(
      estimateCost(1000, 1000, 'deepseek-v4-pro'),
    )
  })

  it('keeps the coarse glm family fallback and family ordering for other versions', () => {
    expect(resolveModelPricing('opencode/zai-coding-plan/glm-5.1')).toEqual({
      input: 0.0006,
      output: 0.0022,
    })
    expect(estimateCost(1000, 1000, 'claude-code/opus')).toBeGreaterThan(
      estimateCost(1000, 1000, 'claude-haiku-4-5'),
    )
  })

  it('truly unknown model is detectable (not a silent-priced 0)', () => {
    expect(isModelPriced('totally-made-up-model-xyz')).toBe(false)
    expect(resolveModelPricing('totally-made-up-model-xyz')).toBeNull()
    expect(estimateCost(1000, 1000, 'totally-made-up-model-xyz')).toBe(0)
  })
})

describe('Anthropic rows carry the published cache rates', () => {
  it('prices the served Fable, Opus, Sonnet and Haiku ids', () => {
    for (const id of [
      'claude-fable-5-2',
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
    ]) {
      const price = resolveModelPricing(id)
      expect(price?.cacheRead).toBeGreaterThan(0)
      expect(price?.cacheWrite).toBeGreaterThan(price?.input ?? 0)
    }
    expect(resolveModelPricing('claude-fable-5-2')).toMatchObject({
      input: 0.008,
      cacheRead: 0.0002,
    })
  })
})
