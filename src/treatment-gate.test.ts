import { describe, expect, it } from 'vitest'

import { gateTreatmentApplied } from './treatment-gate'

// A generic, NON-search matcher proves the gate has no domain coupling: here
// the "treatment" is a browser tool. A search A/B would pass its own matcher.
const matchesBrowser = (name: string) => /browser|navigate|click/i.test(name)

describe('gateTreatmentApplied', () => {
  it('applies when a matching tool fired (telemetry present)', () => {
    const g = gateTreatmentApplied({
      toolHistogram: { Read: 3, browser_navigate: 2, Bash: 1 },
      matches: matchesBrowser,
    })
    expect(g.applied).toBe(true)
    expect(g.gated).toBe(false)
    expect(g.matchedCalls).toBe(2)
    expect(g.observedTools).toBe(6)
  })

  it('gates (treatment-not-applied) when tools fired but none match', () => {
    const g = gateTreatmentApplied({
      toolHistogram: { Read: 4, Bash: 2 },
      matches: matchesBrowser,
    })
    expect(g.applied).toBe(false)
    expect(g.gated).toBe(true)
    expect(g.matchedCalls).toBe(0)
    expect(g.observedTools).toBe(6)
    expect(g.reason).toMatch(/never fired/)
  })

  it('fails OPEN on empty telemetry — a gap is never quarantined', () => {
    const g = gateTreatmentApplied({ toolHistogram: {}, matches: matchesBrowser })
    expect(g.applied).toBe(true)
    expect(g.gated).toBe(false)
    expect(g.observedTools).toBe(0)
    expect(g.reason).toMatch(/fail-open/)
  })

  it('fails CLOSED on empty telemetry when opted in', () => {
    const g = gateTreatmentApplied(
      { toolHistogram: {}, matches: matchesBrowser },
      { failOpenWhenNoTelemetry: false },
    )
    expect(g.applied).toBe(false)
    expect(g.gated).toBe(true)
    expect(g.reason).toMatch(/fail-closed/)
  })
})
