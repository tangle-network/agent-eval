import { describe, expect, it } from 'vitest'
import { epochMillisToIso, spanStatusToOtlp } from './otlp-flat'

describe('OTLP flat projection', () => {
  it('rejects non-finite and out-of-range epoch values without throwing', () => {
    expect(epochMillisToIso(Number.NaN)).toBeUndefined()
    expect(epochMillisToIso(Number.POSITIVE_INFINITY)).toBeUndefined()
    expect(epochMillisToIso(9e15)).toBeUndefined()
    expect(epochMillisToIso(0)).toBe('1970-01-01T00:00:00.000Z')
  })

  it('maps status, errors, and caller defaults deterministically', () => {
    expect(spanStatusToOtlp('error', undefined, 'STATUS_CODE_UNSET')).toBe('STATUS_CODE_ERROR')
    expect(spanStatusToOtlp('ok', 'captured error', 'STATUS_CODE_UNSET')).toBe('STATUS_CODE_ERROR')
    expect(spanStatusToOtlp('ok', undefined, 'STATUS_CODE_UNSET')).toBe('STATUS_CODE_OK')
    expect(spanStatusToOtlp(undefined, undefined, 'STATUS_CODE_UNSET')).toBe('STATUS_CODE_UNSET')
  })
})
