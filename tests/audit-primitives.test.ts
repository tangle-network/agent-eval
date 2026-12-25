import { describe, expect, it } from 'vitest'
import {
  assertSingleBackend,
  type BackendDescriptor,
  SingleBackendError,
} from '../src/integrity/single-backend'
import { assertCrossFamily, CrossFamilyError, judgeFamily } from '../src/judge-families'
import { interpretCliffs, weightedComposite } from '../src/statistics'

// ── T08 cliffsDelta ──────────────────────────────────────────────────
describe('cliffsDelta + interpretCliffs', () => {
  it('maps magnitude with the standard thresholds', () => {
    expect(interpretCliffs(0.1)).toBe('negligible')
    expect(interpretCliffs(0.2)).toBe('small')
    expect(interpretCliffs(0.4)).toBe('medium')
    expect(interpretCliffs(0.9)).toBe('large')
    expect(interpretCliffs(-0.9)).toBe('large') // magnitude, sign-independent
  })
})

// ── T03 weightedComposite ────────────────────────────────────────────
describe('weightedComposite', () => {
  it('computes the weighted mean over weighted dimensions', () => {
    const r = weightedComposite({
      dims: { accuracy: 0.9, style: 0.5, safety: 1 },
      weights: { accuracy: 3, style: 1 },
    })
    expect(r.composite).toBeCloseTo((0.9 * 3 + 0.5 * 1) / 4, 10)
    expect(r.pass).toBeUndefined()
  })
  it('reports pass against a threshold', () => {
    expect(weightedComposite({ dims: { a: 0.8 }, weights: { a: 1 }, threshold: 0.7 }).pass).toBe(
      true,
    )
    expect(weightedComposite({ dims: { a: 0.6 }, weights: { a: 1 }, threshold: 0.7 }).pass).toBe(
      false,
    )
  })
  it('fails loud on a weighted dimension absent from dims', () => {
    expect(() => weightedComposite({ dims: { a: 0.9 }, weights: { a: 1, missing: 2 } })).toThrow(
      /absent from `dims`/,
    )
  })
  it('fails loud on negative weight, empty weights, and zero weight sum', () => {
    expect(() => weightedComposite({ dims: { a: 1 }, weights: { a: -1 } })).toThrow(/negative/)
    expect(() => weightedComposite({ dims: { a: 1 }, weights: {} })).toThrow(/empty/)
    expect(() => weightedComposite({ dims: { a: 1 }, weights: { a: 0 } })).toThrow(/sum to 0/)
  })
})

// ── T01 judgeFamily + assertCrossFamily ──────────────────────────────
describe('judgeFamily + assertCrossFamily', () => {
  it('classifies by provider prefix and by model-name fallback', () => {
    expect(judgeFamily('anthropic/claude-opus-4-5-20251101')).toBe('anthropic')
    expect(judgeFamily('openai/gpt-4o')).toBe('openai')
    expect(judgeFamily('claude-sonnet-4-6@2026-05-08')).toBe('anthropic')
    // Anthropic's bare CLI aliases: an alias resolution is within-family, never a cross-family substitution.
    expect(judgeFamily('sonnet')).toBe('anthropic')
    expect(judgeFamily('opus')).toBe('anthropic')
    expect(judgeFamily('haiku@2026-09-03')).toBe('anthropic')
    expect(judgeFamily('sonnetful-model')).toBe('unknown')
    expect(judgeFamily('gemini-2.5-pro')).toBe('google')
    expect(judgeFamily('meta-llama/llama-3.3-70b')).toBe('meta')
    expect(judgeFamily('some-internal-model')).toBe('unknown')
  })
  it('classifies Tangle cli-bridge model ids (moonshot + zhipu) instead of unknown', () => {
    expect(judgeFamily('kimi/k2')).toBe('moonshot')
    expect(judgeFamily('kimi-code/k2-0905')).toBe('moonshot')
    expect(judgeFamily('moonshotai/kimi-k2')).toBe('moonshot')
    expect(judgeFamily('opencode/kimi-k2')).toBe('moonshot')
    expect(judgeFamily('zai/glm-4.6')).toBe('zhipu')
    expect(judgeFamily('z-ai/glm-4.6')).toBe('zhipu')
    expect(judgeFamily('glm-4.6')).toBe('zhipu')
    expect(judgeFamily('zhipu/glm-4-plus')).toBe('zhipu')
    expect(judgeFamily('claude-code/sonnet')).toBe('anthropic')
  })
  it('reads the maker past a host prefix, so a hosted model keeps its maker family', () => {
    expect(judgeFamily('bedrock/anthropic.claude-3-5-sonnet-20241022-v2:0')).toBe('anthropic')
    expect(judgeFamily('bedrock/us.anthropic.claude-sonnet-4-20250514-v1:0')).toBe('anthropic')
    expect(judgeFamily('bedrock/meta.llama3-1-70b-instruct-v1:0')).toBe('meta')
    expect(judgeFamily('bedrock/amazon.nova-pro-v1:0')).toBe('amazon')
    expect(judgeFamily('google-vertex/claude-sonnet-4@20250514')).toBe('anthropic')
    expect(judgeFamily('google-vertex/gemini-2.5-pro')).toBe('google')
    expect(judgeFamily('openrouter/anthropic/claude-opus-4-5')).toBe('anthropic')
    // Workers AI ids carry an `@` in the host path, which is not a snapshot.
    expect(judgeFamily('cloudflare/@cf/meta/llama-3.1-8b-instruct')).toBe('meta')
    expect(judgeFamily('@cf/meta/llama-3.1-8b-instruct')).toBe('meta')
    expect(judgeFamily('workers-ai/@cf/mistral/mistral-7b-instruct-v0.1')).toBe('mistral')
    expect(judgeFamily('@hf/google/gemma-7b-it')).toBe('google')
    expect(judgeFamily('cloudflare/@cf/openai/gpt-oss-120b@2026-01-01')).toBe('openai')
    // A host alone names no maker.
    expect(judgeFamily('bedrock/ai21.jamba-1-5-large-v1:0')).toBe('unknown')
    expect(judgeFamily('constructor/x')).toBe('unknown')
    // A Claude judge served through Bedrock does not pass as a second family beside Anthropic.
    expect(() =>
      assertCrossFamily(['anthropic/claude-opus-4-5', 'bedrock/anthropic.claude-sonnet-4-v1:0']),
    ).toThrow(CrossFamilyError)
  })
  it('throws for a single-family ensemble (correlated bias)', () => {
    expect(() => assertCrossFamily(['claude-opus', 'claude-haiku'])).toThrow(CrossFamilyError)
  })
  it('excludes unknown-family models from the count by default', () => {
    expect(() => assertCrossFamily(['openai/gpt-4o', 'mystery-model'])).toThrow(CrossFamilyError)
    expect(assertCrossFamily(['openai/gpt-4o', 'mystery-model'], { allowUnknown: true })).toEqual([
      'openai',
      'unknown',
    ])
  })
})

// ── T05 assertSingleBackend (spec test plan) ─────────────────────────
describe('assertSingleBackend', () => {
  const base: BackendDescriptor = {
    kind: 'tcloud',
    baseUrl: 'https://router.tangle.tools/v1',
    model: 'claude-sonnet-4-6',
    apiKey: 'sk-x',
  }
  it('different baseUrl → throws under default strictness', () => {
    expect(() =>
      assertSingleBackend(base, { ...base, baseUrl: 'https://openrouter.ai/api/v1' }),
    ).toThrow(SingleBackendError)
  })
  it('different model → ok by default, throws under strict', () => {
    const judge = { ...base, model: 'claude-haiku-4-5' }
    expect(assertSingleBackend(base, judge).ok).toBe(true)
    expect(() => assertSingleBackend(base, judge, { strict: true })).toThrow(SingleBackendError)
  })
  it('mismatched apiKey presence → throws (values never compared)', () => {
    expect(() => assertSingleBackend(base, { ...base, apiKey: undefined })).toThrow(
      /apiKeyPresence/,
    )
  })
})
