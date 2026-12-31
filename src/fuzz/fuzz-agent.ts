/**
 * `fuzzAgent` — explore a behavior space to budget and return the capsule.
 *
 * Low scores are interesting unless the caller passes its own `objective`.
 */

import { BehaviorExplorer } from './explorer'
import { adversarialObjective } from './policies'
import type { CapsuleData, ExploreOptions } from './types'

export type FuzzAgentOptions<S> = ExploreOptions<S> & {
  /** Score strictly below this is a candidate failure. Default 0.5. Not used with an `objective`. */
  failureThreshold?: number
}

export async function fuzzAgent<S>(
  opts: FuzzAgentOptions<S>,
): Promise<{ capsule: CapsuleData<S> }> {
  const { failureThreshold, objective = adversarialObjective(failureThreshold), ...rest } = opts
  const explorer = new BehaviorExplorer<S>({ ...rest, objective })
  return { capsule: await explorer.run() }
}
