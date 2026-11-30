import {
  type ControlCheck,
  checkControls,
  type GraderCalibration,
  PASS_ALL_K,
  passAllK,
} from './checks'
import { itemMeans } from './keep'
import { pathMeasures, pathOf } from './registry'
import type {
  ControlKind,
  GraderKind,
  MeasureDirection,
  MeasurementRow,
  StageRegistry,
} from './types'

/** A judge of a measure, with its calibration under the report's ruler when one was supplied. */
export interface JudgeStanding {
  judge: string
  calibration: {
    verdict: GraderCalibration['audit']['verdict']
    /** False acceptance: known-bad plants the judge passed. Null when unresolved. */
    falsePass: number | null
    /** False rejection: known-good plants the judge failed. Null when unresolved. */
    falseFail: number | null
  } | null
}

/** One declared measure of a path, and what the ledger holds for it for one candidate. */
export interface PathMeasureSummary {
  stage: string
  metric: string
  unit: string
  direction: MeasureDirection
  grader: GraderKind
  criteria: string[]
  needsReference: boolean
  pass: number | null
  floor: number | null
  rows: number
  items: number
  judges: JudgeStanding[]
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
  splits: string[]
  items: number
  /** The most trials any item had. */
  trials: number
  /** Every measure the path's stages declare, in stage order, measured or not. */
  measures: PathMeasureSummary[]
  /** The declared measures no row measured, as `stage.metric`. */
  unmeasured: string[]
}

/** A path under one ruler and one harness: rows under another never join these numbers. */
export interface PathReport {
  path: string
  description?: string
  stages: string[]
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
 * One report per path, ruler and harness, in registry order: every measure the path's stages declare for each
 * candidate, its mean and, for a check, its pass rate and pass^k; each judge's calibration; and the negative controls.
 */
export function summarizeLedger(
  registry: StageRegistry,
  rows: readonly MeasurementRow[],
  options: PathReportOptions = {},
): PathReport[] {
  if (options.path !== undefined) pathOf(registry, options.path)
  const k = options.k ?? PASS_ALL_K.default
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
    const scopes = unique(own.map((row) => JSON.stringify([row.ruler, row.harness])))
    for (const scope of scopes) {
      const [ruler, harness] = JSON.parse(scope) as [string, string]
      const scoped = own.filter((row) => row.ruler === ruler && row.harness === harness)
      const candidates = unique(scoped.map((row) => row.candidate)).map((candidate) => {
        const mine = scoped.filter((row) => row.candidate === candidate)
        const measures = pathMeasures(registry, path.id).map(({ stage, measure }) => {
          const measured = mine.filter(
            (row) => row.stage === stage && row.metric === measure.metric,
          )
          const means = [...itemMeans(measured).values()]
          const reliability =
            measure.pass === undefined || measured.length === 0
              ? null
              : passAllK(measured, measure, k)
          const judges = unique(
            measured.flatMap((row) => (row.judge === null ? [] : [row.judge])),
          ).map((judge) => {
            const found = options.calibrations?.find(
              (c) =>
                c.stage === stage &&
                c.metric === measure.metric &&
                c.judge === judge &&
                c.ruler === ruler,
            )
            return {
              judge,
              calibration: found
                ? {
                    verdict: found.audit.verdict,
                    falsePass: found.audit.falseAcceptance.errorRate,
                    falseFail: found.audit.falseRejection.errorRate,
                  }
                : null,
            }
          })
          return {
            stage,
            metric: measure.metric,
            unit: measure.unit,
            direction: measure.direction,
            grader: measure.grader,
            criteria: [...(measure.criteria ?? [])],
            needsReference: measure.needsReference,
            pass: measure.pass ?? null,
            floor: measure.floor ?? null,
            rows: measured.length,
            items: means.length,
            judges,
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
        const trials = new Map<string, Set<number>>()
        for (const row of mine)
          trials.set(row.item, (trials.get(row.item) ?? new Set()).add(row.trial))
        return {
          candidate,
          control: path.controls?.find((control) => control.candidate === candidate)?.kind ?? null,
          runs: unique(mine.map((row) => row.run)),
          splits: unique(mine.map((row) => row.split)),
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
        ruler,
        harness,
        k,
        controls: checkControls(registry, scoped, path.id),
        candidates,
      })
    }
  }
  return reports
}

/** The reports as Markdown: one section per path, ruler and harness, one table per candidate. */
export function renderLedgerReport(reports: readonly PathReport[]): string {
  const lines: string[] = []
  for (const report of reports) {
    lines.push(`## Path ${report.path}: ${report.stages.join(' → ')}`, '')
    if (report.description) lines.push(report.description, '')
    lines.push(
      `Ruler \`${report.ruler}\`, harness \`${report.harness}\`. Rows under another ruler or harness are reported apart and never compared with these.`,
      '',
      `Negative controls: ${report.controls.status}${report.controls.reasons.length === 0 ? '.' : `: ${report.controls.reasons.join('; ')}.`}`,
      '',
    )
    for (const candidate of report.candidates) {
      lines.push(
        `### ${candidate.control === null ? 'Candidate' : `Control (${candidate.control})`} ${candidate.candidate}`,
        '',
        `Runs: ${list(candidate.runs)}. Splits: ${list(candidate.splits)}. Items: ${candidate.items}, up to ${candidate.trials} trials each.`,
        '',
        `| Stage | Measure | Unit | Better | Grader | Floor | Pass | Items | Rows | Mean | Min | Max | Pass rate | Pass^${report.k} |`,
        '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
      )
      for (const m of candidate.measures) {
        const grader = m.grader === 'judge' ? `judge (${m.criteria.join(', ')})` : 'code'
        const passK =
          m.incompleteItems > 0
            ? `${number(m.passAllK)} (${m.incompleteItems} items under ${report.k} trials)`
            : number(m.passAllK)
        lines.push(
          `| ${m.stage} | ${m.metric} | ${m.unit} | ${m.direction} | ${grader}${m.needsReference ? ', reference' : ''} | ${number(m.floor)} | ${number(m.pass)} | ${m.items} | ${m.rows} | ${number(m.mean)} | ${number(m.min)} | ${number(m.max)} | ${number(m.passRate)} | ${passK} |`,
        )
      }
      const judged = candidate.measures.filter((m) => m.judges.length > 0)
      if (judged.length > 0) {
        lines.push('')
        for (const m of judged) {
          const standings = m.judges.map(({ judge, calibration }) =>
            calibration === null
              ? `${judge}: no calibration`
              : `${judge}: false pass ${number(calibration.falsePass)}, false fail ${number(calibration.falseFail)} (${calibration.verdict})`,
          )
          lines.push(`Judges of ${m.stage}.${m.metric}: ${standings.join('; ')}.`)
        }
      }
      lines.push(
        '',
        candidate.unmeasured.length === 0
          ? 'Every declared measure on this path has rows.'
          : `Not measured: ${candidate.unmeasured.join(', ')}.`,
        '',
      )
    }
  }
  return lines.join('\n')
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)].sort()
}

function list(values: readonly string[]): string {
  return values.length === 0 ? 'none' : values.join(', ')
}

function number(value: number | null): string {
  return value === null ? '-' : String(Number(value.toPrecision(4)))
}
