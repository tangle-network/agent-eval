import { describe, expect, it, vi } from 'vitest'
import type { DefaultVerdict, VerdictCertification } from './verdict'
import type {
  EquivalenceArm,
  EquivalenceChecker,
  EquivalenceCheckSpec,
} from './verification-strategy'
import {
  defineEquivalenceCheck,
  EquivalenceProtocolError,
  runEquivalenceCheck,
} from './verification-strategy'

// The BCWW pilot's kernel certification, verbatim shape: lean4 + Mathlib
// pin, the one prose-argued assumption, the evidence digest.
const kernelCertification: VerdictCertification = {
  strategy: 'proof-kernel',
  checker: { name: 'lean4', version: '4.33.0', pins: { mathlib: 'db584cd6d46c' } },
  assumptions: ['diagonal embedding (classical → quantum) argued in prose, not formalized'],
  evidenceDigest: 'sha256:1f4c9d2ab0e6c3a5d7f80b1e2c4a6d8f0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e',
}

const judgeCertification: VerdictCertification = {
  strategy: 'judge',
  checker: { name: 'claude-fable-5', version: '2026-08' },
  assumptions: ['judge shares the graded policy model family'],
  evidenceDigest: 'sha256:9e8d7c6b5a493827161504f3e2d1c0b9a8f7e6d5c4b3a2918070605040302010',
}

describe('verdict certification', () => {
  it('a kernel-certified and a judge-certified verdict are distinguishable by a consumer that cares', () => {
    const kernelVerdict: DefaultVerdict = {
      valid: true,
      score: 1,
      certification: kernelCertification,
    }
    const judgeVerdict: DefaultVerdict = {
      valid: true,
      score: 1,
      certification: judgeCertification,
    }

    // Identical on the pre-epistemics surface…
    expect(kernelVerdict.valid).toBe(judgeVerdict.valid)
    expect(kernelVerdict.score).toBe(judgeVerdict.score)

    // …separable on the certification, down to the checker identity.
    const weight = (v: DefaultVerdict): 'kernel-grade' | 'judge-grade' | 'uncertified' => {
      if (v.certification === undefined) return 'uncertified'
      return v.certification.strategy === 'proof-kernel' ? 'kernel-grade' : 'judge-grade'
    }
    expect(weight(kernelVerdict)).toBe('kernel-grade')
    expect(weight(judgeVerdict)).toBe('judge-grade')
    expect(weight({ valid: true, score: 1 })).toBe('uncertified')
    expect(kernelVerdict.certification?.checker.name).not.toBe(
      judgeVerdict.certification?.checker.name,
    )
  })
})

// The BCWW pilot shape: arm A from the paper's LaTeX, arm B from the
// campaign's artifacts, both blind, kernel-checked equivalent.
const spec: EquivalenceCheckSpec = {
  source: 'proof-kernel',
  artifact: 'arXiv:1507.05650 inequality (4.6) + five-atom counterexample record',
  arms: 2,
  blind: true,
}

const armA: EquivalenceArm = {
  armId: 'A-paper',
  statement: 'theorem Ineq46 (v : Finset Party → ℝ) : ... -- from arXiv LaTeX display eqn:cd2',
  derivedFrom: 'arXiv:1507.05650 LaTeX source, display eqn:cd2',
  blindness: { toOtherArms: true, toOutcome: true },
}

const armB: EquivalenceArm = {
  armId: 'B-campaign',
  statement: 'def CampaignTestedInequality : Prop := ∀ p, IsPMF p → bcwwL p ≤ 0',
  derivedFrom: 'discovery-lab KB pages + standalone verifier source',
  blindness: { toOtherArms: true, toOutcome: true },
}

const kernelEvidenceDigest =
  'sha256:aa11bb22cc33dd44ee55ff667788990011223344556677889900aabbccddeeff'

const kernelChecker = (
  outcome: Awaited<ReturnType<EquivalenceChecker['check']>>,
): EquivalenceChecker => ({
  strategy: 'proof-kernel',
  identity: { name: 'lean4', version: '4.33.0', pins: { mathlib: 'db584cd6d46c' } },
  determinism: 'deterministic',
  check: vi.fn(async () => outcome),
})

const expectRefusal = (fn: () => unknown, code: EquivalenceProtocolError['code']): void => {
  let thrown: unknown
  try {
    fn()
  } catch (error) {
    thrown = error
  }
  expect(thrown).toBeInstanceOf(EquivalenceProtocolError)
  expect((thrown as EquivalenceProtocolError).code).toBe(code)
}

describe('defineEquivalenceCheck', () => {
  it('accepts and freezes the two-arm blind spec', () => {
    const definition = defineEquivalenceCheck(spec)
    expect(definition.spec).toEqual(spec)
    expect(Object.isFrozen(definition.spec)).toBe(true)
  })

  it('refuses any arm count other than 2 — an N-arm design is a different protocol', () => {
    expectRefusal(() => defineEquivalenceCheck({ ...spec, arms: 3 as unknown as 2 }), 'arm-count')
  })

  it('refuses blind: false — a non-blind run is no check at all', () => {
    expectRefusal(
      () => defineEquivalenceCheck({ ...spec, blind: false as unknown as true }),
      'not-blind',
    )
  })
})

describe('runEquivalenceCheck — execution binds through the strategy-checker port', () => {
  it('discharges a proved obligation from a succeeded checker outcome', async () => {
    const definition = defineEquivalenceCheck(spec)
    const checker = kernelChecker({
      succeeded: true,
      value: { status: 'proved', evidenceDigest: kernelEvidenceDigest },
    })
    const record = await runEquivalenceCheck(definition, [armA, armB], checker)
    expect(record.obligation.status).toBe('proved')
    expect(record.obligation.checker.name).toBe('lean4')
    expect(checker.check).toHaveBeenCalledWith({
      artifact: spec.artifact,
      statements: [armA.statement, armB.statement],
    })
  })

  it('records a checker failure as unresolved WITH the full error text — never a silent verdict', async () => {
    const definition = defineEquivalenceCheck(spec)
    const checker = kernelChecker({
      succeeded: false,
      error: 'lake build failed: unknown package store path',
    })
    const record = await runEquivalenceCheck(definition, [armA, armB], checker)
    expect(record.obligation.status).toBe('unresolved')
    expect(record.obligation.unresolvedReason).toContain('lake build failed')
  })

  it('refuses a checker whose strategy differs from the spec source, before the checker runs', async () => {
    const definition = defineEquivalenceCheck(spec)
    const judge: EquivalenceChecker = {
      ...kernelChecker({
        succeeded: true,
        value: { status: 'proved', evidenceDigest: kernelEvidenceDigest },
      }),
      strategy: 'judge',
    }
    await expect(runEquivalenceCheck(definition, [armA, armB], judge)).rejects.toMatchObject({
      code: 'checker-strategy-mismatch',
    })
    expect(judge.check).not.toHaveBeenCalled()
  })

  it('refuses a non-blind arm before spending anything on the checker', async () => {
    const definition = defineEquivalenceCheck(spec)
    const checker = kernelChecker({
      succeeded: true,
      value: { status: 'proved', evidenceDigest: kernelEvidenceDigest },
    })
    const peeked: EquivalenceArm = { ...armB, blindness: { toOtherArms: false, toOutcome: true } }
    await expect(runEquivalenceCheck(definition, [armA, peeked], checker)).rejects.toMatchObject({
      code: 'arm-saw-other',
    })
    expect(checker.check).not.toHaveBeenCalled()
  })
})
