import { compareCodeUnits } from '../ledger-core/canonical'
import {
  type ControlCheck,
  calibrationOf,
  checkPassAllK,
  controlsOn,
  type GraderCalibration,
  PASS_ALL_K,
  passAllK,
} from './checks'
import { itemStats } from './keep'
import { checkRows, pathMeasures, pathOf } from './registry'
import type {
  ControlKind,
  GraderKind,
  MeasureDirection,
  MeasurementRow,
  StageRegistry,
} from './types'

/** A judge's calibration on a measure of the path under the report's ruler. */
export interface JudgeCalibrationStanding {
  verdict: GraderCalibration['audit']['verdict']
  /** False acceptance: known-bad plants the judge passed. Null when unresolved. */
  falsePass: number | null
  /** False rejection: known-good plants the judge failed. Null when unresolved. */
  falseFail: number | null
  /** When the calibration was made. */
  at: string
}

/**
 * One declared measure of a path as one grader measured it for one candidate: a code check once, a judged measure
 * once per judge, since judges are separate graders and are never averaged together.
 */
export interface PathMeasureSummary {
  stage: string
  metric: string
  unit: string
  direction: MeasureDirection
  grader: GraderKind
  criteria: string[]
  needsReference: boolean
  /** The judge of these rows; null for a code check, and for a judged measure no judge measured. */
  judge: string | null
  /** The judge's calibration under the report's ruler, or null without one or for a code check. */
  calibration: JudgeCalibrationStanding | null
  pass: number | null
  floor: number | null
  rows: number
  items: number
  /** Mean of the item means, or null when no row measured it. */
  mean: number | null
  min: number | null
  max: number | null
  /** For a check: the mean share of trials that passed, and pass^k beside it. Null for a measure without a pass. */
  passRate: number | null
  passAllK: number | null
  /** Items with fewer than k trials, which pass^k leaves out. */
  incompleteItems: number
}

export interface CandidateReport {
  candidate: string
  /** The negative control this candidate is, or null for a real candidate. */
  control: ControlKind | null
  runs: string[]
  items: number
  /** The most trials any item had; a trial is a run and a trial number. */
  trials: number
  /** Every measure the path's stages declare, in stage order, once per grader, measured or not. */
  measures: PathMeasureSummary[]
  /** The declared measures no row measured, as `stage.metric`. */
  unmeasured: string[]
}

/** A path on one split under one ruler and one harness: rows under another never join these numbers. */
export interface PathReport {
  path: string
  description?: string
  stages: string[]
  split: string
  ruler: string
  harness: string
  /** k for every pass^k in this report. */
  k: number
  /** Whether the path is admitted as a ruler on these rows, and which check let a control through. */
  controls: ControlCheck
  candidates: CandidateReport[]
}

export interface PathReportOptions {
  path?: string
  run?: string
  candidate?: string
  split?: string
  ruler?: string
  harness?: string
  /** k for pass^k. Default 3, at least 1. */
  k?: number
  calibrations?: readonly GraderCalibration[]
}

/**
 * One report per path, split, ruler and harness, in registry order: every measure the path's stages declare for each
 * candidate and each of its graders, its mean and, for a check, its pass rate and pass^k; each judge's calibration;
 * and the negative controls.
 */
export function summarizeLedger(
  registry: StageRegistry,
  rows: readonly MeasurementRow[],
  options: PathReportOptions = {},
): PathReport[] {
  checkRows(registry, rows)
  if (options.path !== undefined) pathOf(registry, options.path)
  const k = options.k ?? PASS_ALL_K.default
  checkPassAllK(k, 'report')
  const selected = rows.filter(
    (row) =>
      (options.path === undefined || row.path === options.path) &&
      (options.run === undefined || row.run === options.run) &&
      (options.candidate === undefined || row.candidate === options.candidate) &&
      (options.split === undefined || row.split === options.split) &&
      (options.ruler === undefined || row.ruler === options.ruler) &&
      (options.harness === undefined || row.harness === options.harness),
  )
  const reports: PathReport[] = []
  for (const path of registry.paths) {
    const own = selected.filter((row) => row.path === path.id)
    const scopes = unique(own.map((row) => JSON.stringify([row.split, row.ruler, row.harness])))
    for (const scope of scopes) {
      const [split, ruler, harness] = JSON.parse(scope) as [string, string, string]
      const scoped = own.filter(
        (row) => row.split === split && row.ruler === ruler && row.harness === harness,
      )
      const candidates = unique(scoped.map((row) => row.candidate)).map((candidate) => {
        const mine = scoped.filter((row) => row.candidate === candidate)
        const measures = pathMeasures(registry, path.id).flatMap(({ stage, measure }) => {
          const measured = mine.filter(
            (row) => row.stage === stage && row.metric === measure.metric,
          )
          const graders: Array<string | null> =
            measured.length === 0
              ? [null]
              : [...new Set(measured.map((row) => row.judge))].sort((a, b) =>
                  compareCodeUnits(a ?? '', b ?? ''),
                )
          return graders.map((judge): PathMeasureSummary => {
            const graded = measured.filter((row) => row.judge === judge)
            const means = [...itemStats(graded).values()].map((stat) => stat.mean)
            const reliability =
              measure.pass === undefined || graded.length === 0
                ? null
                : passAllK(graded, measure, k)
            const found =
              judge === null
                ? undefined
                : calibrationOf(options.calibrations, {
                    path: path.id,
                    stage,
                    metric: measure.metric,
                    judge,
                    ruler,
                  })
            return {
              stage,
              metric: measure.metric,
              unit: measure.unit,
              direction: measure.direction,
              grader: measure.grader,
              criteria: [...(measure.criteria ?? [])],
              needsReference: measure.needsReference,
              judge,
              calibration: found
                ? {
                    verdict: found.audit.verdict,
                    falsePass: found.audit.falseAcceptance.errorRate,
                    falseFail: found.audit.falseRejection.errorRate,
                    at: found.at,
                  }
                : null,
              pass: measure.pass ?? null,
              floor: measure.floor ?? null,
              rows: graded.length,
              items: means.length,
              mean:
                means.length === 0
                  ? null
                  : means.reduce((sum, value) => sum + value, 0) / means.length,
              min: means.length === 0 ? null : Math.min(...means),
              max: means.length === 0 ? null : Math.max(...means),
              passRate: reliability?.passRate ?? null,
              passAllK: reliability?.value ?? null,
              incompleteItems: reliability?.incomplete.length ?? 0,
            }
          })
        })
        const trials = new Map<string, Set<string>>()
        for (const row of mine) {
          const set = trials.get(row.item) ?? new Set<string>()
          set.add(JSON.stringify([row.run, row.trial]))
          trials.set(row.item, set)
        }
        return {
          candidate,
          control: path.controls?.find((control) => control.candidate === candidate)?.kind ?? null,
          runs: unique(mine.map((row) => row.run)),
          items: trials.size,
          trials: Math.max(0, ...[...trials.values()].map((set) => set.size)),
          measures,
          unmeasured: measures.filter((m) => m.rows === 0).map((m) => `${m.stage}.${m.metric}`),
        }
      })
      reports.push({
        path: path.id,
        ...(path.description === undefined ? {} : { description: path.description }),
        stages: [...path.stages],
        split,
        ruler,
        harness,
        k,
        controls: controlsOn(registry, scoped, path.id),
        candidates,
      })
    }
  }
  return reports
}

/** The reports as Markdown: one section per path, split, ruler and harness, one table per candidate. */
export function renderLedgerReport(reports: readonly PathReport[]): string {
  const lines: string[] = []
  for (const report of reports) {
    lines.push(`## Path ${report.path}: ${report.stages.join(' → ')}`, '')
    if (report.description) lines.push(report.description, '')
    lines.push(
      `Split \`${report.split}\`, ruler \`${report.ruler}\`, harness \`${report.harness}\`. Rows on another split or under another ruler or harness are reported apart and never compared with these.`,
      '',
      `Negative controls: ${report.controls.status}${report.controls.reasons.length === 0 ? '.' : `: ${report.controls.reasons.join('; ')}.`}`,
      '',
    )
    const criteria = new Map<string, string[]>()
    for (const candidate of report.candidates) {
      lines.push(
        `### ${candidate.control === null ? 'Candidate' : `Control (${candidate.control})`} ${candidate.candidate}`,
        '',
        `Runs: ${list(candidate.runs)}. Items: ${candidate.items}, up to ${candidate.trials} trials each.`,
        '',
        `| Stage | Measure | Unit | Better | Grader | Judge | Judge calibration | Floor | Pass | Items | Rows | Mean | Min | Max | Pass rate | Pass^${report.k} |`,
        '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
      )
      for (const m of candidate.measures) {
        if (m.grader === 'judge') criteria.set(`${m.stage}.${m.metric}`, m.criteria)
        const calibration =
          m.grader === 'code'
            ? '-'
            : m.calibration === null
              ? 'none'
              : `false pass ${number(m.calibration.falsePass)}, false fail ${number(m.calibration.falseFail)} (${m.calibration.verdict})`
        const passK =
          m.incompleteItems > 0
            ? `${number(m.passAllK)} (${m.incompleteItems} items under ${report.k} trials)`
            : number(m.passAllK)
        const cells = [
          m.stage,
          m.metric,
          m.unit,
          m.direction,
          `${m.grader}${m.needsReference ? ', reference' : ''}`,
          m.judge ?? '-',
          calibration,
          number(m.floor),
          number(m.pass),
          String(m.items),
          String(m.rows),
          number(m.mean),
          number(m.min),
          number(m.max),
          number(m.passRate),
          passK,
        ]
        lines.push(`| ${cells.map(cell).join(' | ')} |`)
      }
      lines.push(
        '',
        candidate.unmeasured.length === 0
          ? 'Every declared measure on this path has rows.'
          : `Not measured: ${candidate.unmeasured.join(', ')}.`,
        '',
      )
    }
    for (const [measure, applied] of criteria) {
      lines.push(`Judges of ${measure} apply: ${applied.join('; ')}.`)
    }
    if (criteria.size > 0) lines.push('')
  }
  return lines.join('\n')
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)].sort(compareCodeUnits)
}

function list(values: readonly string[]): string {
  return values.length === 0 ? 'none' : values.join(', ')
}

function number(value: number | null): string {
  return value === null ? '-' : String(Number(value.toPrecision(4)))
}

/** A table cell: a pipe or a line break would end the cell or the row. */
function cell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}
