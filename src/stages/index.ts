/**
 * Stages, paths, one measurement row, one ledger, one report and one keep rule.
 *
 * A product declares its stages with what each can measure and which grader decides it, and its paths over them with
 * the negative controls that must fail each path. Any run of a path writes `MeasurementRow`s to one ledger;
 * `summarizeLedger` reports every measure a path's stages declare per ruler, harness and candidate, with pass^k and
 * judge calibration; `decideKeep` applies the same keep rule to any path. See docs/stages-and-paths.md.
 */

export {
  type ControlCheck,
  type ControlCheckResult,
  calibrateGrader,
  checkControls,
  type GraderCalibration,
  PASS_ALL_K,
  type PassAllK,
  type Plant,
  passAllK,
  trialOutcomes,
} from './checks'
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
  passes,
  pathMeasures,
  pathOf,
  stageOf,
  TIME_METER,
} from './registry'
export {
  type CandidateReport,
  type JudgeStanding,
  type PathMeasureSummary,
  type PathReport,
  type PathReportOptions,
  renderLedgerReport,
  summarizeLedger,
} from './report'
export {
  type ControlKind,
  type GraderKind,
  MEASUREMENT_ROW_SCHEMA,
  type MeasureDirection,
  type MeasurementRow,
  type MeasureSpec,
  type NegativeControl,
  type PathSpec,
  type RegisteredStage,
  type StageRegistry,
  type StageSpec,
} from './types'
