import { hashCanonical, type LedgerHash } from '../ledger-core/canonical'
import type { CalibrationPlant } from './checks'
import type { PathSpec, StageSpec } from './types'

/** The content identity of the instrument shared by every split of an evaluation. */
export type Ruler = LedgerHash & { readonly __ruler: unique symbol }

export interface RulerInputs {
  items: readonly { id: string; split: string; input: unknown }[]
  calibrationPlants: readonly CalibrationPlant[]
  references: Readonly<Record<string, unknown>>
  graderCode: Readonly<Record<string, string>>
  judgePrompts: Readonly<Record<string, string>>
  stages: readonly StageSpec[]
  path: PathSpec
}

export function rulerDigest(inputs: RulerInputs): Ruler {
  return hashCanonical({ schema: 'agent-eval/ruler/v1', ...inputs }) as Ruler
}
