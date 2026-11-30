import { itemMeans } from './keep'
import { pathMeasures, pathOf } from './registry'
import type { MeasureDirection, MeasurementRow, StageRegistry } from './types'

/** One declared measure of a path, and what the ledger holds for it. */
export interface PathMeasureSummary {
  stage: string
  metric: string
  unit: string
  direction: MeasureDirection
  needsReference: boolean
  needsJudge: boolean
  floor: number | null
  rows: number
  items: number
  judges: string[]
  /** Mean of the item means, or null when no row measured it. */
  mean: number | null
  min: number | null
  max: number | null
}

export interface PathReport {
  path: string
  description?: string
  stages: string[]
  runs: string[]
  candidates: string[]
  splits: string[]
  items: number
  /** Every measure the path's stages declare, in stage order, measured or not. */
  measures: PathMeasureSummary[]
  /** The declared measures no row measured, as `stage.metric`. */
  unmeasured: string[]
}

export interface PathReportFilter {
  path?: string
  run?: string
  candidate?: string
  split?: string
}

/**
 * One report per path: every measure its stages declare, with the rows the ledger holds for it. Paths come in
 * registry order; a path with no row appears only when the filter names it, so the report says it was not measured.
 */
export function summarizeLedger(
  registry: StageRegistry,
  rows: readonly MeasurementRow[],
  filter: PathReportFilter = {},
): PathReport[] {
  if (filter.path !== undefined) pathOf(registry, filter.path)
  const selected = rows.filter(
    (row) =>
      (filter.path === undefined || row.path === filter.path) &&
      (filter.run === undefined || row.run === filter.run) &&
      (filter.candidate === undefined || row.candidate === filter.candidate) &&
      (filter.split === undefined || row.split === filter.split),
  )
  return registry.paths
    .filter((path) =>
      filter.path === undefined ? selected.some((row) => row.path === path.id) : path.id === filter.path,
    )
    .map((path) => {
      const own = selected.filter((row) => row.path === path.id)
      const measures = pathMeasures(registry, path.id).map(({ stage, measure }) => {
        const measured = own.filter((row) => row.stage === stage && row.metric === measure.metric)
        const means = [...itemMeans(measured).values()]
        return {
          stage,
          metric: measure.metric,
          unit: measure.unit,
          direction: measure.direction,
          needsReference: measure.needsReference,
          needsJudge: measure.needsJudge,
          floor: measure.floor ?? null,
          rows: measured.length,
          items: means.length,
          judges: [...new Set(measured.flatMap((row) => (row.judge === null ? [] : [row.judge])))].sort(),
          mean: means.length === 0 ? null : means.reduce((sum, value) => sum + value, 0) / means.length,
          min: means.length === 0 ? null : Math.min(...means),
          max: means.length === 0 ? null : Math.max(...means),
        }
      })
      return {
        path: path.id,
        ...(path.description === undefined ? {} : { description: path.description }),
        stages: [...path.stages],
        runs: unique(own.map((row) => row.run)),
        candidates: unique(own.map((row) => row.candidate)),
        splits: unique(own.map((row) => row.split)),
        items: new Set(own.map((row) => row.item)).size,
        measures,
        unmeasured: measures.filter((m) => m.rows === 0).map((m) => `${m.stage}.${m.metric}`),
      }
    })
}

/** The reports as Markdown: one section per path, one table row per declared measure in stage order. */
export function renderLedgerReport(reports: readonly PathReport[]): string {
  const lines: string[] = []
  for (const report of reports) {
    lines.push(`## Path ${report.path}: ${report.stages.join(' → ')}`, '')
    if (report.description) lines.push(report.description, '')
    lines.push(
      `Runs: ${list(report.runs)}. Candidates: ${list(report.candidates)}. Splits: ${list(report.splits)}. Items: ${report.items}.`,
      '',
      '| Stage | Measure | Unit | Better | Needs | Floor | Items | Rows | Judges | Mean | Min | Max |',
      '|---|---|---|---|---|---|---|---|---|---|---|---|',
    )
    for (const m of report.measures) {
      const needs = [m.needsReference ? 'reference' : '', m.needsJudge ? 'judge' : '']
        .filter(Boolean)
        .join(', ')
      lines.push(
        `| ${m.stage} | ${m.metric} | ${m.unit} | ${m.direction} | ${needs || '-'} | ${number(m.floor)} | ${m.items} | ${m.rows} | ${m.judges.length === 0 ? '-' : m.judges.join(', ')} | ${number(m.mean)} | ${number(m.min)} | ${number(m.max)} |`,
      )
    }
    lines.push(
      '',
      report.unmeasured.length === 0
        ? 'Every declared measure on this path has rows.'
        : `Not measured: ${report.unmeasured.join(', ')}.`,
      '',
    )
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
