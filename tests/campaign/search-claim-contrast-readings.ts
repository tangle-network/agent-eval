import { expect } from 'vitest'
import type { SearchClaim } from '../../src/campaign'
import { ALPHA, rate, simulationError, type World } from './search-claim-forms-world'

/** What every contrast of one replicate decided. */
export const readContrasts = (claim: SearchClaim, world: World) => {
  const [first] = world.nodes as [string]
  const pairs = (claim.contrasts ?? []).flatMap((contrast) =>
    contrast.kind === 'pairwise' ? [contrast] : [],
  )
  const set = claim.contrasts?.find((contrast) => contrast.kind === 'set')
  return {
    first,
    rootPromoted: claim.finalists.some((finalist) => finalist.promote),
    firstPromoted: claim.finalists.find((finalist) => finalist.nodeId === first)?.promote === true,
    pairDecided: pairs.some((pair) => pair.better !== null),
    /** The first world arm declared better than the finalist it was paired with. */
    firstBetter: pairs.some((pair) => pair.better === first),
    /** Any finalist declared better than the first world arm. */
    firstWorse: pairs.some(
      (pair) =>
        pair.better !== null &&
        pair.better !== first &&
        [pair.nodeId, pair.against].includes(first),
    ),
    setPromoted: set?.kind === 'set' && set.promote,
    shipped: claim.decision === 'ship',
  }
}
type Reading = ReturnType<typeof readContrasts>

/**
 * Under a true null, no kind of contrast decides falsely more often than its
 * share of the family's alpha, and the family as a whole stays at alpha.
 */
export function expectNullLevel(
  readings: Reading[],
  shares: { root: number; pairwise: number; set: number },
  label: string,
) {
  const replicates = readings.length
  const root = rate(readings.map((reading) => reading.rootPromoted))
  const pairwise = rate(readings.map((reading) => reading.pairDecided))
  const set = rate(readings.map((reading) => reading.setPromoted))
  const any = rate(
    readings.map((reading) => reading.rootPromoted || reading.pairDecided || reading.setPromoted),
  )
  console.log(
    `${label} null: root ${root}, pairwise ${pairwise}, set ${set}, family-wise ${any} over ${replicates} replicates`,
  )
  const bound = (share: number) => share + simulationError(share, replicates)
  expect(root).toBeLessThanOrEqual(bound(shares.root))
  expect(pairwise).toBeLessThanOrEqual(bound(shares.pairwise))
  expect(set).toBeLessThanOrEqual(bound(shares.set))
  expect(any).toBeLessThanOrEqual(bound(ALPHA))
}
