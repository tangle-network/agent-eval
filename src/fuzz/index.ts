/**
 * `@tangle-network/agent-eval/fuzz` — behavior-space exploration.
 *
 * Search a target's behavior space for verified findings: tile the input plan,
 * spread the budget evenly over its cells, mutate (or skill-generate) scenarios,
 * bin a quality-diversity archive by measured behavior, and admit only findings
 * that pass the validity gates. Every run emits a `CapsuleData` artifact —
 * coverage heat-map + minimized verified findings.
 *
 * `fuzzAgent` is the entry point, and by default it looks for low scores. To look
 * for tasks that an agent passes only sometimes, let `evaluate` return the share
 * passed over a few runs as `score`, and make a share of one half interesting:
 *
 *     objective: { kind: 'mixed', interest: ({ score: p }) => 4 * p * (1 - p) }
 *
 * Tasks found here were chosen by looking at the agent. They may guide its
 * improvement, and stay out of the evaluation that has to judge it.
 *
 * Evaluations ARE `DefaultVerdict`s — the same spine as judges and verifiers.
 */

export type { BuildCapsuleInput, RenderCapsuleOptions } from './capsule'
export { renderCapsuleHtml } from './capsule'
export type { EvalRecord } from './cube'
export { buildCoverage, cellId, enumerateCells } from './cube'

export type { FuzzAgentOptions } from './fuzz-agent'
export { fuzzAgent } from './fuzz-agent'
export { composeGates, perturbationStabilityGate, severityFloorGate } from './gates'
export { mutationProposer } from './policies'

export type {
  ArchiveEntry,
  BehaviorSpace,
  CapsuleData,
  Cell,
  CoverageCell,
  Evaluation,
  Evaluator,
  ExploreEvent,
  ExploreOptions,
  FuzzFinding,
  FuzzObjective,
  FuzzProposeContext,
  MutationProposer,
  ObjectiveContext,
  RunCost,
  SpaceAxis,
  ValidityGates,
} from './types'
