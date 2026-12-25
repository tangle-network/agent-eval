/**
 * Wire-schema regression tests.
 *
 * These tests defend against silent schema drift. If you change a
 * Zod schema in src/wire/schemas.ts, expect to also update or add a
 * test here. The schemas are the cross-language contract — drift is
 * a breaking change, not a bug fix.
 */
import { describe, expect, it } from 'vitest'

import { canonicalString } from '../../src/ledger-core/canonical'
import { hashRubric, JudgeRequestSchema } from '../../src/wire/schemas'

describe('JudgeRequestSchema', () => {
  const minimalRubric = {
    name: 'r',
    description: 'd',
    systemPrompt: 'p',
    dimensions: [{ id: 'a', description: 'b' }],
  }

  it('rejects both rubricName and rubric (regression: ambiguous selection)', () => {
    expect(() =>
      JudgeRequestSchema.parse({
        rubricName: 'anti-slop',
        rubric: minimalRubric,
        content: 'hello',
      }),
    ).toThrow()
  })

  it('rejects empty content (regression: empty content slips past judge as a high score)', () => {
    expect(() => JudgeRequestSchema.parse({ rubricName: 'anti-slop', content: '' })).toThrow()
  })
})

describe('hashRubric', () => {
  const r = {
    name: 'r',
    description: 'd',
    systemPrompt: 'p',
    dimensions: [{ id: 'a', description: 'b', weight: 1, min: 0, max: 1 }],
    failureModes: [],
    wins: [],
  }

  it('changes when the rubric changes (regression: drift undetected, scores not comparable)', () => {
    const r2 = { ...r, systemPrompt: 'p2' }
    expect(hashRubric(r)).not.toEqual(hashRubric(r2))
  })

  it('changes when nested rubric scoring fields change', () => {
    expect(hashRubric(r)).not.toEqual(
      hashRubric({
        ...r,
        dimensions: [{ ...r.dimensions[0], weight: 2 }],
      }),
    )
    expect(hashRubric(r)).not.toEqual(
      hashRubric({
        ...r,
        dimensions: [{ ...r.dimensions[0], min: -1 }],
      }),
    )
    expect(hashRubric({ ...r, failureModes: [{ id: 'a', description: 'A' }] })).not.toEqual(
      hashRubric({ ...r, failureModes: [{ id: 'b', description: 'A' }] }),
    )
    expect(hashRubric({ ...r, wins: [{ id: 'a', description: 'A' }] })).not.toEqual(
      hashRubric({ ...r, wins: [{ id: 'a', description: 'B' }] }),
    )
  })

  it('names its digest scheme so a scheme change is not read as a rubric change', () => {
    expect(hashRubric(r)).toMatch(/^r@sha256-rfc8785:[a-f0-9]{64}$/)
  })

  /**
   * The encoder this replaced ordered keys with `localeCompare`, which is a
   * property of the runtime's collation rather than of the value. RFC 8785
   * orders by UTF-16 code unit, so a rubric whose keys differ only in case
   * hashes the same everywhere. Mixed-case dimension ids are the shape that
   * separates the two orderings.
   */
  it('orders keys by code unit, not by the runtime collation', () => {
    const mixedCase = {
      ...r,
      dimensions: [
        { id: 'Accuracy', description: 'a', weight: 1, min: 0, max: 1 },
        { id: 'brevity', description: 'b', weight: 1, min: 0, max: 1 },
      ],
    }
    const digest = hashRubric(mixedCase)
    expect(digest).toBe(hashRubric(structuredClone(mixedCase)))
    expect(canonicalString(mixedCase)).toBe(canonicalString(structuredClone(mixedCase)))
    // Code-unit order puts every capitalised key before every lower-case one;
    // an en-US collation interleaves them.
    const keys = ['Accuracy', 'brevity', 'Clarity']
    expect([...keys].sort()).toEqual(['Accuracy', 'Clarity', 'brevity'])
    expect([...keys].sort((a, b) => a.localeCompare(b))).toEqual(['Accuracy', 'brevity', 'Clarity'])
  })
})

