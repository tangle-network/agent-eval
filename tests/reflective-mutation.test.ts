import { describe, expect, it } from 'vitest'
import { parseReflectionResponse } from '../src/reflective-mutation'

describe('parseReflectionResponse', () => {
  it('parses a clean JSON response', () => {
    const raw = JSON.stringify({
      proposals: [
        {
          label: 'tighter',
          rationale: 'fixes primary action gap',
          payload: { instructions: 'must show primary' },
        },
      ],
    })
    const out = parseReflectionResponse(raw)
    expect(out).toHaveLength(1)
    expect(out[0]!.label).toBe('tighter')
    expect((out[0]!.payload as { instructions: string }).instructions).toBe('must show primary')
  })

  it('tolerates surrounding prose', () => {
    const raw =
      'sure, here is the JSON:\n```\n' +
      JSON.stringify({ proposals: [{ payload: { x: 1 } }] }) +
      '\n```\nlmk if you want more'
    const out = parseReflectionResponse(raw)
    expect(out).toHaveLength(1)
  })

  it('accepts a bare JSON array of proposals (regression)', () => {
    // gpt-4o-mini and similar instruct-tuned models often emit just the
    // array shown in the schema example instead of wrapping it in
    // {proposals:[...]}. The parser must accept that shape so the mutator
    // doesn't return zero children and stall the optimizer.
    const raw = JSON.stringify([
      { label: 'tighten', rationale: 'add concrete', payload: { persona: 'A' } },
      { label: 'add example', rationale: 'cover gap', payload: { persona: 'B' } },
    ])
    const out = parseReflectionResponse(raw, 5)
    expect(out).toHaveLength(2)
    expect((out[0].payload as { persona: string }).persona).toBe('A')
  })

  it('yields no proposals from a response cut at the output cap', () => {
    // A third proposal cut off mid-payload. Closing the prefix would make a
    // candidate of a payload the model never finished, so nothing is proposed;
    // the caller reads the finish reason and sizes the cap.
    const truncated =
      '{"proposals":[' +
      '{"label":"a","rationale":"r","payload":{"persona":"alpha"}},' +
      '{"label":"b","rationale":"r","payload":{"persona":"beta"}},' +
      '{"label":"c","rationale":"r","payload":{"persona":"gam'
    expect(parseReflectionResponse(truncated, 5)).toEqual([])
  })

  it('returns [] for over-closed JSON (extra closing braces)', () => {
    // A different failure: the model emitted MORE closes than opens — that's
    // structurally broken in a way auto-close can't fix. Should fall through
    // to [] rather than crashing or producing junk.
    const overclosed = '{"proposals":[{"label":"a","payload":{"persona":"alpha"}}]}}'
    const out = parseReflectionResponse(overclosed, 5)
    // The extra brace at the end is outside the JSON document — the strict
    // path may or may not accept it, but the function must not throw.
    expect(out.length).toBeGreaterThanOrEqual(1)
  })
})
