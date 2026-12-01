import type { AgentProfileHarness } from '../agent-profile-cell'
import { ValidationError } from '../errors'

/** Declare a harness change as part of the treatment; each arm must run this exact build. */
export interface HarnessTreatment {
  baseline: AgentProfileHarness
  candidate: AgentProfileHarness
}

export interface HarnessComparisonPair {
  id: string
  baseline: readonly AgentProfileHarness[]
  candidate: readonly AgentProfileHarness[]
}

export interface HarnessComparison {
  policy: 'matched' | 'treatment'
  treatment?: HarnessTreatment
  eligible: boolean
  checkedPairs: number
  /** Pairs no harness check could decide: an arm reported no harness, or both arms ran the same
   *  harnesses and some record names no version. */
  unreportedPairs: number
  issues: Array<HarnessComparisonPair & { reason: string }>
}

/** Capture a declared treatment before analysis; an unversioned harness cannot name an arm. */
export function captureHarnessTreatment(
  treatment: HarnessTreatment | undefined,
): HarnessTreatment | undefined {
  if (treatment === undefined) return undefined
  for (const arm of [treatment.baseline, treatment.candidate]) {
    if (!arm?.id?.trim() || !arm.version?.trim())
      throw new ValidationError('harness treatment requires an id and a version for each arm')
  }
  return Object.freeze({
    baseline: { ...treatment.baseline },
    candidate: { ...treatment.candidate },
  })
}

function distinct(harnesses: readonly AgentProfileHarness[]): AgentProfileHarness[] {
  const seen = new Map<string, AgentProfileHarness>()
  for (const harness of harnesses) {
    const key = JSON.stringify([harness.id, harness.version ?? null, harness.hash ?? null])
    if (!seen.has(key)) seen.set(key, harness)
  }
  return [...seen.values()]
}

const sameSet = (a: readonly string[], b: readonly string[]) =>
  [...new Set(a)].sort().join('\n') === [...new Set(b)].sort().join('\n')

/**
 * Compare the harness each arm ran, `{id, version, hash}`, without dropping confounded pairs.
 * A missing harness is unreported. The comparison is ineligible when the arms ran different
 * harnesses or builds without a declared treatment, when they differ from a declared treatment,
 * or, under `requireReported`, when an arm reports no single versioned harness.
 */
export function compareHarnessIdentities(
  pairs: readonly HarnessComparisonPair[],
  treatment?: HarnessTreatment,
  requireReported = false,
): HarnessComparison {
  treatment = captureHarnessTreatment(treatment)
  const strict = treatment !== undefined || requireReported
  const issues: HarnessComparison['issues'] = []
  let unreportedPairs = 0
  for (const pair of pairs) {
    const baseline = distinct(pair.baseline)
    const candidate = distinct(pair.candidate)
    const arms = [baseline, candidate]
    let reason: string | undefined
    if (arms.some((arm) => arm.length === 0)) {
      if (!strict) {
        unreportedPairs++
        continue
      }
      reason = 'each arm needs a reported harness'
    } else if (strict && arms.some((arm) => arm.length !== 1)) {
      reason = 'each arm needs one harness'
    } else if (requireReported && arms.some((arm) => !arm[0]!.version)) {
      reason = 'each harness needs a version'
    } else if (treatment !== undefined) {
      const matches = (ran: AgentProfileHarness, declared: AgentProfileHarness) =>
        ran.id === declared.id &&
        ran.version === declared.version &&
        (declared.hash === undefined || ran.hash === declared.hash)
      if (
        !matches(baseline[0]!, treatment.baseline) ||
        !matches(candidate[0]!, treatment.candidate)
      )
        reason = 'harnesses differ from the declared harness treatment'
    } else if (
      !sameSet(
        baseline.map((h) => h.id),
        candidate.map((h) => h.id),
      )
    ) {
      reason = 'baseline and candidate ran different harnesses'
    } else {
      // The build decides only when every record on both sides reports its version; a hash
      // decides when every record reports one too.
      const key = (h: AgentProfileHarness, withHash: boolean) =>
        JSON.stringify([h.id, h.version, ...(withHash ? [h.hash] : [])])
      const all = (field: 'version' | 'hash') => arms.every((arm) => arm.every((h) => h[field]))
      if (!all('version')) {
        unreportedPairs++
        continue
      }
      if (
        !sameSet(
          baseline.map((h) => key(h, false)),
          candidate.map((h) => key(h, false)),
        )
      )
        reason = 'baseline and candidate ran different harness versions'
      else if (
        all('hash') &&
        !sameSet(
          baseline.map((h) => key(h, true)),
          candidate.map((h) => key(h, true)),
        )
      )
        reason = 'baseline and candidate ran different harness hashes'
    }
    if (reason !== undefined) issues.push({ ...pair, reason })
  }
  return {
    policy: treatment === undefined ? 'matched' : 'treatment',
    ...(treatment === undefined ? {} : { treatment }),
    eligible: issues.length === 0,
    checkedPairs: pairs.length - unreportedPairs,
    unreportedPairs,
    issues,
  }
}
