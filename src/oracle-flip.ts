/**
 * The one rule an oracle-determinism reading applies, shared by the registered experiment gate
 * (`src/experiment/ast/validity.ts`) and trace-repair's oracle certification
 * (`src/trace-repair/oracle-determinism.ts`): how many replicates a state needs before a flip is
 * measurable at all, and how a unit's flip rate is counted.
 */

/** Replicates one state needs before a flip can be observed: one replicate cannot disagree. */
export const MIN_ORACLE_REPLICATES = 2

/** A unit's flip rate over its replicates: the minority share of passes and fails. */
export function oracleFlipRate(passes: number, replicates: number): number {
  return replicates === 0 ? 0 : Math.min(passes, replicates - passes) / replicates
}
