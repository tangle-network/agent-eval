/**
 * `fuzzAgent` — explore a behavior space to budget and return the capsule.
 *
 * Low scores are interesting unless the caller passes its own `objective`.
 */

import { BehaviorExplorer } from './explorer'
import { adversarialObjective } from './policies'
import type { CapsuleData, ExploreOptions } from './types'

export type FuzzAgentOptions<S> = ExploreOptions<S> & {
  /** A score at or below this is a candidate failure. Default 0.5. Not used with an `objective`. */
  failureThreshold?: number
}

export async function fuzzAgent<S>(
  opts: FuzzAgentOptions<S>,
): Promise<{ capsule: CapsuleData<S> }> {
  const { failureThreshold = 0.5, objective, ...rest } = opts
  const explorer = new BehaviorExplorer<S>({
    ...rest,
    // Interest is one minus the score, so the threshold turns around with it.
    objective: objective ?? adversarialObjective(1 - failureThreshold),
  })
  return { capsule: await explorer.run() }
}
