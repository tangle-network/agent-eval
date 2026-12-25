import { describe, expect, it } from 'vitest'
import {
  type AgentProfileSection,
  applyDomainPatch,
  baselineProfile,
  prodProfile,
  renderProfile,
  sectionHash,
} from '../src/profile/index'

const baseline = baselineProfile({ role: 'You are a tax-return preparation agent.' })

const taxRules: AgentProfileSection = {
  id: 'filing-status',
  title: 'Filing status selection',
  body: 'Choose MFJ when both spouses agree and it minimizes total tax.',
  evolvable: true,
}

const fixedPreamble: AgentProfileSection = {
  id: 'compliance',
  title: 'Compliance preamble',
  body: 'Never fabricate a figure absent from the source documents.',
  evolvable: false,
}

const prod = prodProfile(baseline, [taxRules, fixedPreamble])

describe('applyDomainPatch', () => {
  it('changes the hash of the patched evolvable section', () => {
    const before = sectionHash(taxRules)
    const patched = applyDomainPatch(
      prod,
      'filing-status',
      'Choose MFS when one spouse has large deductions.',
    )
    const after = sectionHash(patched.domain.find((s) => s.id === 'filing-status')!)
    expect(after).not.toBe(before)
  })

  it('leaves every non-targeted section byte-identical (hash unchanged)', () => {
    const patched = applyDomainPatch(prod, 'filing-status', 'A different body.')
    expect(sectionHash(patched.domain.find((s) => s.id === 'compliance')!)).toBe(
      sectionHash(fixedPreamble),
    )
  })

  it('refuses to patch a non-evolvable section — fails loud', () => {
    expect(() => applyDomainPatch(prod, 'compliance', 'tampered')).toThrow(/not evolvable/)
  })

  it('throws on an unknown section id rather than silently no-op', () => {
    expect(() => applyDomainPatch(prod, 'does-not-exist', 'x')).toThrow(/no domain section/)
  })

  it('only the patched section moves; the rendered prompt differs only in that body', () => {
    const patched = applyDomainPatch(prod, 'filing-status', 'Patched filing-status guidance.')
    const before = renderProfile(prod)
    const after = renderProfile(patched)
    expect(after).not.toBe(before)
    expect(after).toContain('Patched filing-status guidance.')
    // every other zone is carried through unchanged
    expect(after.slice(0, after.indexOf('### Filing status selection'))).toBe(
      before.slice(0, before.indexOf('### Filing status selection')),
    )
  })
})

describe('sectionHash', () => {
  it('is content-identity: same title+body share a hash, id is excluded', () => {
    const a: AgentProfileSection = { id: 'x', title: 'T', body: 'B', evolvable: true }
    const b: AgentProfileSection = { id: 'y', title: 'T', body: 'B', evolvable: false }
    expect(sectionHash(a)).toBe(sectionHash(b))
  })

  it('emits the sha256:-prefixed form the provenance record carries', () => {
    expect(sectionHash(taxRules)).toMatch(/^sha256:[0-9a-f]{64}$/)
  })
})

