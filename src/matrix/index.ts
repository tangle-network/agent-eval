/**
 * The cell scheduler behind `runMultishotMatrix`: the cartesian product of its
 * axes, a cost ceiling that reads what each cell reports it spent, and per-axis
 * summaries. `/multishot` exports its result types and `withCellSpend`. Any
 * other grid is a campaign: `runArms`, `runProfileMatrix` or `runCampaign`.
 */

export { type CellSpend, withCellSpend } from './cell-spend'
export { runAgentMatrix } from './runner'
export type {
  AxisSummary,
  CellResult,
  CostProvenance,
  DefaultVerdict,
  MatrixAxis,
  MatrixCell,
  MatrixResult,
  RunAgentMatrixOptions,
} from './types'
