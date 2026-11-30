/**
 * Stages, paths, one measurement row, one ledger, one keep rule and one report.
 *
 * A product declares its stages with what each can measure, and its paths over them. Any run of a path writes
 * `MeasurementRow`s to one ledger; `summarizeLedger` reports every measure a path's stages declare, measured or not;
 * `decideKeep` applies the same keep rule to any path. See docs/stages-and-paths.md.
 */

export {
  decideKeep,
  itemMeans,
  KEEP_RULE_JUDGES,
  KEEP_RULE_RESAMPLES,
  type KeepDecision,
  type KeepFloorCheck,
  type KeepJudgeVerdict,
  type KeepRuleSettings,
} from './keep'
export {
  type MeasurementLedger,
  type MeasurementLedgerRead,
  openMeasurementLedger,
  readMeasurementLedger,
} from './ledger'
export {
  COST_METER,
  checkMeasurementRow,
  defineStageRegistry,
  measurementRow,
  type PathMeasure,
  pathMeasures,
  pathOf,
  stageOf,
  TIME_METER,
} from './registry'
export {
  type PathMeasureSummary,
  type PathReport,
  type PathReportFilter,
  renderLedgerReport,
  summarizeLedger,
} from './report'
export {
  MEASUREMENT_ROW_SCHEMA,
  type MeasureDirection,
  type MeasurementRow,
  type MeasureSpec,
  type PathSpec,
  type RegisteredStage,
  type StageRegistry,
  type StageSpec,
} from './types'
